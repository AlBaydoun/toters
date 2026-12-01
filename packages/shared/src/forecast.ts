/**
 * Demand forecasting and staffing.
 *
 * The earlier system was entirely reactive: surge kicked in once orders had
 * already outrun couriers, by which point customers were already waiting. You
 * cannot hire a courier in the time it takes a dinner rush to arrive, so supply
 * has to be planned from a forecast.
 *
 * Model: additive Holt-Winters with a damped trend and weekly seasonality on
 * hourly order counts. Weekly (168 hours) rather than daily, because Friday
 * dinner and Tuesday dinner are different animals and a daily season averages
 * them into something true of neither. Damped, because an undamped trend
 * extrapolates a good week into an absurd month.
 *
 * Deliberately NOT used for price. A forecast drives staffing and positioning;
 * surge stays tied to actual current conditions. Charging a customer a premium
 * for demand that has not materialised is hard to justify and harder to disclose
 * under the UWG.
 */

export const HOURS_PER_WEEK = 168;

export interface HoltWintersParams {
  alpha: number;
  beta: number;
  gamma: number;
  phi: number;
}

export interface HoltWintersState {
  params: HoltWintersParams;
  level: number;
  trend: number;
  /** Seasonal component by phase (0..m−1). */
  season: number[];
  /** Index of the last observation absorbed. */
  lastIndex: number;
  /** Standard deviation of one-step-ahead errors. */
  sigma: number;
  method: "HOLT_WINTERS" | "SEASONAL_NAIVE" | "MEAN";
  sse: number;
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

/**
 * Fit with fixed parameters. Returns the final state and the one-step errors
 * from the second season onward — the first season is spent learning the
 * seasonal shape, and scoring it would penalise every candidate equally anyway.
 */
export function fitHoltWinters(
  series: number[],
  params: HoltWintersParams,
  m = HOURS_PER_WEEK,
): HoltWintersState {
  const s1 = series.slice(0, m);
  const s2 = series.slice(m, 2 * m);
  const mean1 = mean(s1);
  const mean2 = mean(s2);

  // Seasonal indices averaged over every complete season available.
  const seasons = Math.floor(series.length / m);
  const season = new Array<number>(m).fill(0);
  for (let i = 0; i < m; i++) {
    let acc = 0;
    for (let k = 0; k < seasons; k++) {
      const block = series.slice(k * m, (k + 1) * m);
      acc += series[k * m + i]! - mean(block);
    }
    season[i] = acc / seasons;
  }

  let level = mean1;
  let trend = (mean2 - mean1) / m;
  let sse = 0;
  const errors: number[] = [];
  const { alpha, beta, gamma, phi } = params;

  for (let t = 0; t < series.length; t++) {
    const y = series[t]!;
    const p = t % m;
    const predicted = level + phi * trend + season[p]!;
    const error = y - predicted;

    if (t >= m) {
      sse += error * error;
      errors.push(error);
    }

    const newLevel = alpha * (y - season[p]!) + (1 - alpha) * (level + phi * trend);
    const newTrend = beta * (newLevel - level) + (1 - beta) * phi * trend;
    season[p] = gamma * (y - level - phi * trend) + (1 - gamma) * season[p]!;
    level = newLevel;
    trend = newTrend;
  }

  const sigma = errors.length > 1 ? Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / (errors.length - 1)) : 0;

  return {
    params,
    level,
    trend,
    season,
    lastIndex: series.length - 1,
    sigma,
    method: "HOLT_WINTERS",
    sse,
  };
}

/** Small grid, chosen by one-step SSE. Run nightly, so cost is irrelevant. */
const GRID = {
  alpha: [0.05, 0.1, 0.2, 0.35],
  beta: [0, 0.02, 0.05],
  gamma: [0.05, 0.15, 0.3],
  phi: [0.98],
};

export function fitBest(series: number[], m = HOURS_PER_WEEK): HoltWintersState {
  // Holt-Winters needs two full seasons to separate level from seasonality.
  // With less, fall back to something honest rather than fitting noise.
  if (series.length < 2 * m) return fallback(series, m);

  let best: HoltWintersState | null = null;
  for (const alpha of GRID.alpha) {
    for (const beta of GRID.beta) {
      for (const gamma of GRID.gamma) {
        for (const phi of GRID.phi) {
          const fit = fitHoltWinters(series, { alpha, beta, gamma, phi }, m);
          if (!best || fit.sse < best.sse) best = fit;
        }
      }
    }
  }
  return best!;
}

/**
 * Cold start. With at least one week, repeat the shape of the most recent week;
 * with less, the mean. Labelled, so nobody mistakes it for a fitted model.
 */
function fallback(series: number[], m: number): HoltWintersState {
  const params = { alpha: 0, beta: 0, gamma: 0, phi: 1 };

  if (series.length >= m) {
    const recent = series.slice(-m);
    const level = mean(recent);
    const season = new Array<number>(m).fill(0);
    // Align phases so that season[p] corresponds to absolute index ≡ p (mod m).
    const start = series.length - m;
    for (let i = 0; i < m; i++) season[(start + i) % m] = recent[i]! - level;
    const sigma = Math.sqrt(mean(recent.map((v) => (v - level) ** 2)));
    return { params, level, trend: 0, season, lastIndex: series.length - 1, sigma, method: "SEASONAL_NAIVE", sse: 0 };
  }

  const level = mean(series);
  const sigma = Math.sqrt(mean(series.map((v) => (v - level) ** 2)));
  return {
    params, level, trend: 0, season: new Array<number>(m).fill(0),
    lastIndex: series.length - 1, sigma, method: "MEAN", sse: 0,
  };
}

export interface ForecastPoint {
  /** Hours after the last observation. */
  horizon: number;
  mean: number;
  lower80: number;
  upper80: number;
  sigma: number;
}

export function forecast(state: HoltWintersState, horizon: number, m = HOURS_PER_WEEK): ForecastPoint[] {
  const points: ForecastPoint[] = [];
  const { phi } = state.params;
  let damped = 0;

  for (let h = 1; h <= horizon; h++) {
    damped += phi ** h;
    const phase = (state.lastIndex + h) % m;
    const raw = state.level + damped * state.trend + state.season[phase]!;
    // Order counts are never negative, whatever the arithmetic says.
    const value = Math.max(0, raw);

    // Uncertainty grows gently with horizon. An approximation — exact HW
    // intervals depend on the parameters — but staffing looks a few hours ahead,
    // where the growth is small and the approximation is fair.
    const sigma = state.sigma * Math.sqrt(1 + 0.05 * (h - 1));
    const z = 1.2816;

    points.push({
      horizon: h,
      mean: value,
      lower80: Math.max(0, raw - z * sigma),
      upper80: Math.max(0, raw + z * sigma),
      sigma,
    });
  }

  return points;
}

// ---------------------------------------------------------------------------
// Normal distribution
// ---------------------------------------------------------------------------

/** erf via Abramowitz & Stegun 7.1.26; absolute error below 1.5e-7. */
export function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

export function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * Inverse standard normal CDF by bisection on the CDF above.
 *
 * Slower than a rational approximation and that is irrelevant at the call rate
 * here; in exchange it is obviously correct, because it only depends on a CDF
 * that is easy to check.
 */
export function inverseNormalCdf(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`p must be in (0, 1), got ${p}`);
  let lo = -10;
  let hi = 10;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (normalCdf(mid) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// ---------------------------------------------------------------------------
// Staffing
// ---------------------------------------------------------------------------

export interface StaffingEconomics {
  /** Drops a courier completes per hour at steady state. */
  dropsPerCourierHour: number;
  /** Loaded cost of a courier-hour: wage, contributions, equipment. */
  loadedCourierHourCents: number;
  /**
   * What an unserved order costs: lost contribution plus the damage to a
   * customer who found nobody available. Larger than the contribution margin.
   */
  lostOrderCents: number;
}

/** Defaults from docs/04-germany-launch.md §4–5. */
export const DEFAULT_ECONOMICS: StaffingEconomics = {
  dropsPerCourierHour: 2.2,
  loadedCourierHourCents: 1740,
  lostOrderCents: 600,
};

/**
 * The newsvendor critical ratio for courier supply.
 *
 * Staff one courier-hour too few and roughly `dropsPerHour` orders go unserved.
 * Staff one too many and a paid, employed courier waits — and because the wage
 * floor is enforced, that idle hour is a real cost, not a free option. The
 * optimal service level is underage / (underage + overage), and it falls out of
 * the unit economics rather than being chosen by feel.
 */
export function criticalRatio(econ: StaffingEconomics): number {
  const underage = econ.dropsPerCourierHour * econ.lostOrderCents;
  const overage = econ.loadedCourierHourCents;
  return underage / (underage + overage);
}

export interface StaffingRecommendation {
  horizon: number;
  forecastOrders: number;
  /** The demand level staffed for, at the critical ratio. */
  staffedForOrders: number;
  couriers: number;
  serviceLevel: number;
}

export function recommendStaffing(
  points: ForecastPoint[],
  econ: StaffingEconomics = DEFAULT_ECONOMICS,
): StaffingRecommendation[] {
  const ratio = criticalRatio(econ);
  const z = inverseNormalCdf(Math.min(0.999, Math.max(0.001, ratio)));

  return points.map((point) => {
    const target = Math.max(0, point.mean + z * point.sigma);
    return {
      horizon: point.horizon,
      forecastOrders: Math.round(point.mean * 10) / 10,
      staffedForOrders: Math.round(target * 10) / 10,
      couriers: Math.ceil(target / econ.dropsPerCourierHour),
      serviceLevel: Math.round(ratio * 1000) / 1000,
    };
  });
}
