/**
 * Merchant prep-time prediction.
 *
 * The previous approach blended each actual into a single per-merchant number
 * (0.85 × old + 0.15 × new). Two things are wrong with that:
 *
 *  - Prep time depends heavily on when. A kitchen that takes 12 minutes at 3pm
 *    takes 28 at 7:30pm on a Saturday. One number per merchant is wrong at
 *    exactly the moments it matters most, and a courier dispatched against it
 *    either idles at the counter or arrives to cold food.
 *  - A new merchant has no data, so it inherited a global constant that knows
 *    nothing about whether it is a pizzeria or a pharmacy.
 *
 * Hierarchical empirical Bayes solves both. Estimates live at three levels —
 * vertical, merchant, merchant × time bucket — and each level is shrunk toward
 * its parent by an amount that depends on how much data it has. A cell with two
 * observations is mostly its parent; a cell with two hundred is mostly itself.
 *
 * Everything is computed in log space. Prep times are right-skewed: most orders
 * take about the usual time and a few take far longer. Averaging raw minutes lets
 * one disaster drag the estimate; averaging logs gives the geometric mean, which
 * is what "how long does it usually take" actually means.
 */

export type TimeBucket =
  | "WEEKDAY_MORNING" | "WEEKDAY_LUNCH" | "WEEKDAY_AFTERNOON" | "WEEKDAY_DINNER" | "WEEKDAY_LATE"
  | "WEEKEND_MORNING" | "WEEKEND_LUNCH" | "WEEKEND_AFTERNOON" | "WEEKEND_DINNER" | "WEEKEND_LATE";

export function bucketFor(at: Date): TimeBucket {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "numeric",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(at);

  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const prefix = weekday === "Sat" || weekday === "Sun" ? "WEEKEND" : "WEEKDAY";

  const slot =
    hour < 11 ? "MORNING" : hour < 14 ? "LUNCH" : hour < 17 ? "AFTERNOON" : hour < 21 ? "DINNER" : "LATE";

  return `${prefix}_${slot}` as TimeBucket;
}

/** Sufficient statistics in log-seconds. Enough to recover mean and variance. */
export interface LogStats {
  n: number;
  sumLog: number;
  sumSqLog: number;
}

export const EMPTY_STATS: LogStats = { n: 0, sumLog: 0, sumSqLog: 0 };

export function addObservation(stats: LogStats, seconds: number): LogStats {
  // Clamp before logging: a zero-second prep is a data error, and log(0) is −∞.
  const value = Math.log(Math.max(30, seconds));
  return {
    n: stats.n + 1,
    sumLog: stats.sumLog + value,
    sumSqLog: stats.sumSqLog + value * value,
  };
}

export function mergeStats(a: LogStats, b: LogStats): LogStats {
  return { n: a.n + b.n, sumLog: a.sumLog + b.sumLog, sumSqLog: a.sumSqLog + b.sumSqLog };
}

function meanOf(stats: LogStats): number {
  return stats.n > 0 ? stats.sumLog / stats.n : 0;
}

function varianceOf(stats: LogStats): number {
  if (stats.n < 2) return 0;
  const mean = stats.sumLog / stats.n;
  // Unbiased, floored at zero against rounding.
  return Math.max(0, (stats.sumSqLog - stats.n * mean * mean) / (stats.n - 1));
}

/** Shrink an estimate toward its parent according to how much evidence it has. */
export function shrink(localMean: number, n: number, parentMean: number, strength: number): number {
  if (n <= 0) return parentMean;
  return (n * localMean + strength * parentMean) / (n + strength);
}

/** Priors per vertical, used when even the vertical has no data yet. */
export const VERTICAL_PRIOR_SECONDS: Record<string, number> = {
  RESTAURANT: 18 * 60,
  CAFE: 7 * 60,
  GROCERY: 12 * 60,
  PHARMACY: 8 * 60,
  RETAIL: 10 * 60,
  CONVENIENCE: 6 * 60,
  DARK_STORE: 5 * 60,
};

export interface PrepInputs {
  vertical: string;
  verticalStats: LogStats;
  merchantStats: LogStats;
  cellStats: LogStats;
}

export interface PrepEstimate {
  /** Typical prep, seconds (geometric mean). */
  medianSeconds: number;
  /** 80th percentile, seconds. Dispatch plans courier arrival against this. */
  p80Seconds: number;
  /** Which level the estimate is mostly drawing on, for transparency. */
  dominantLevel: "PRIOR" | "VERTICAL" | "MERCHANT" | "CELL";
  /** Effective sample size behind the cell estimate. */
  evidence: number;
}

/** Pseudo-observations a level's parent is worth. */
export const SHRINK_VERTICAL = 20;
export const SHRINK_MERCHANT = 8;
export const SHRINK_CELL = 5;

/** z for the 80th percentile of a standard normal. */
const Z80 = 0.8416;
/**
 * Log-space spread assumed when there is no data to estimate it. 0.35 is a
 * multiplicative spread of roughly ±40%, a fair description of a kitchen.
 */
const PRIOR_LOG_SD = 0.35;

export function estimatePrep(input: PrepInputs): PrepEstimate {
  const prior = Math.log(VERTICAL_PRIOR_SECONDS[input.vertical] ?? 15 * 60);

  const verticalMean = shrink(meanOf(input.verticalStats), input.verticalStats.n, prior, SHRINK_VERTICAL);
  const merchantMean = shrink(meanOf(input.merchantStats), input.merchantStats.n, verticalMean, SHRINK_MERCHANT);
  const cellMean = shrink(meanOf(input.cellStats), input.cellStats.n, merchantMean, SHRINK_CELL);

  // Spread: use the merchant's own variance where it has enough data, else the
  // vertical's, else the prior — shrunk the same way so one noisy week cannot
  // collapse or explode it.
  const merchantVar = varianceOf(input.merchantStats);
  const verticalVar = varianceOf(input.verticalStats);
  const baseVar = PRIOR_LOG_SD ** 2;
  const vVar = shrink(verticalVar, Math.max(0, input.verticalStats.n - 1), baseVar, SHRINK_VERTICAL);
  const mVar = shrink(merchantVar, Math.max(0, input.merchantStats.n - 1), vVar, SHRINK_MERCHANT);
  const sd = Math.sqrt(mVar);

  const dominantLevel: PrepEstimate["dominantLevel"] =
    input.cellStats.n >= SHRINK_CELL ? "CELL"
    : input.merchantStats.n >= SHRINK_MERCHANT ? "MERCHANT"
    : input.verticalStats.n >= SHRINK_VERTICAL ? "VERTICAL"
    : "PRIOR";

  return {
    medianSeconds: Math.round(Math.exp(cellMean)),
    p80Seconds: Math.round(Math.exp(cellMean + Z80 * sd)),
    dominantLevel,
    evidence: input.cellStats.n,
  };
}
