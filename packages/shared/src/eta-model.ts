/**
 * Learned delivery ETA.
 *
 * Replaces `(prep + km / 16 km/h) × 1.15 + 4` with an online linear model fitted
 * by recursive least squares on actual deliveries.
 *
 * Why RLS rather than SGD: it is the exact least-squares solution updated one
 * observation at a time, so there is no learning rate to tune and no epoch to
 * schedule. With a handful of features the d×d covariance is trivially small.
 *
 * Three properties matter more than the algorithm:
 *
 *  1. Cold start equals current behaviour. The weights are initialised to
 *     reproduce the old heuristic exactly, so deploying this changes nothing on
 *     day one and only moves as evidence arrives.
 *  2. We promise a quantile, not the mean. Customers forgive slow; they do not
 *     forgive wrong. The promised ETA is the prediction plus the 80th percentile
 *     of recent residuals, so roughly four deliveries in five arrive on or before
 *     the time shown — and `coverage()` checks that this is actually true.
 *  3. Forgetting, with a guard against windup. A forgetting factor lets the model
 *     track drift (new couriers, roadworks, winter), but on its own it makes the
 *     covariance of any feature that stops varying grow without bound. A trace
 *     cap prevents that.
 */

export interface EtaFeatures {
  /** Minutes until the merchant is expected to have it ready. */
  prepRemainingMin: number;
  /** Merchant to customer, km. */
  travelKm: number;
  /** Courier to merchant, km. Zero before a courier is assigned. */
  pickupKm: number;
  /** 1 during the lunch and dinner peaks. */
  peak: number;
  /** 1 on Saturday and Sunday. */
  weekend: number;
  /** Open orders per available courier. */
  demandRatio: number;
}

export const FEATURE_NAMES: (keyof EtaFeatures)[] = [
  "prepRemainingMin", "travelKm", "pickupKm", "peak", "weekend", "demandRatio",
];

/** Dimension including the bias term. */
const D = FEATURE_NAMES.length + 1;

export interface EtaModelState {
  version: 1;
  /** Bias first, then FEATURE_NAMES order. */
  weights: number[];
  /** Row-major d×d inverse-covariance estimate. */
  covariance: number[];
  observations: number;
  /** Most recent residuals (actual − predicted), oldest first, capped. */
  residuals: number[];
  /** Deliveries that arrived on or before the promised time, rolling. */
  onTime: number[];
}

export const RESIDUAL_WINDOW = 500;
/** Forgetting factor: effective memory ≈ 1 / (1 − λ) ≈ 2,000 deliveries. */
export const FORGETTING = 0.9995;
/** Upper bound on trace(P). Above it the covariance is rescaled. */
export const MAX_TRACE = 1e5;
/** Promise this quantile of the residual distribution. */
export const PROMISE_QUANTILE = 0.8;

/**
 * The legacy heuristic as linear weights:
 *   eta = 1.15 × (prep + travel + pickup) + 4, where travel minutes = km × 60/16.
 */
export function initialState(): EtaModelState {
  const minutesPerKm = 60 / 16;
  const weights = [
    4, // bias
    1.15, // prepRemainingMin
    1.15 * minutesPerKm, // travelKm
    1.15 * minutesPerKm, // pickupKm
    0, // peak
    0, // weekend
    0, // demandRatio
  ];

  // Moderately confident prior: large enough to learn quickly, small enough
  // that a single outlier cannot throw the weights across the map.
  const covariance = new Array<number>(D * D).fill(0);
  for (let i = 0; i < D; i++) covariance[i * D + i] = 50;

  return { version: 1, weights, covariance, observations: 0, residuals: [], onTime: [] };
}

function vectorise(f: EtaFeatures): number[] {
  return [1, ...FEATURE_NAMES.map((name) => f[name])];
}

export function predictMean(state: EtaModelState, features: EtaFeatures): number {
  const x = vectorise(features);
  let y = 0;
  for (let i = 0; i < D; i++) y += state.weights[i]! * x[i]!;
  // A negative or near-zero ETA is never true; floor it.
  return Math.max(5, y);
}

/** Exact empirical quantile of a sample, nearest-rank. */
export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index]!;
}

export interface EtaPrediction {
  /** Expected minutes. */
  mean: number;
  /** What to show the customer, minutes, rounded up to 5. */
  promised: number;
  /** The buffer added for the promise. */
  buffer: number;
}

export function predict(state: EtaModelState, features: EtaFeatures): EtaPrediction {
  const mean = predictMean(state, features);

  // Until there is a meaningful residual sample, keep the legacy padding
  // behaviour (≈ +15%) rather than promising a buffer estimated from nothing.
  const buffer =
    state.residuals.length >= 50
      ? Math.max(0, quantile(state.residuals, PROMISE_QUANTILE))
      : mean * 0.15;

  return {
    mean,
    buffer,
    promised: Math.ceil((mean + buffer) / 5) * 5,
  };
}

/** One RLS step. Returns a new state; the input is not mutated. */
export function update(
  state: EtaModelState,
  features: EtaFeatures,
  actualMinutes: number,
  promisedMinutes?: number,
): EtaModelState {
  const x = vectorise(features);
  const P = state.covariance;
  const w = state.weights;

  // Px = P · x
  const Px = new Array<number>(D).fill(0);
  for (let i = 0; i < D; i++) {
    let s = 0;
    for (let j = 0; j < D; j++) s += P[i * D + j]! * x[j]!;
    Px[i] = s;
  }

  let denom = FORGETTING;
  for (let i = 0; i < D; i++) denom += x[i]! * Px[i]!;

  const k = Px.map((v) => v / denom);

  let predicted = 0;
  for (let i = 0; i < D; i++) predicted += w[i]! * x[i]!;
  const error = actualMinutes - predicted;

  const weights = w.map((wi, i) => wi + k[i]! * error);

  // P ← (P − k · Pxᵀ) / λ
  const covariance = new Array<number>(D * D);
  for (let i = 0; i < D; i++) {
    for (let j = 0; j < D; j++) {
      covariance[i * D + j] = (P[i * D + j]! - k[i]! * Px[j]!) / FORGETTING;
    }
  }

  // Symmetrise: rounding drift slowly breaks symmetry and, with it, positive
  // definiteness.
  for (let i = 0; i < D; i++) {
    for (let j = i + 1; j < D; j++) {
      const avg = (covariance[i * D + j]! + covariance[j * D + i]!) / 2;
      covariance[i * D + j] = avg;
      covariance[j * D + i] = avg;
    }
  }

  // Windup guard. A feature that stops varying (no weekend deliveries for a
  // week) receives no information, so with forgetting its variance grows by
  // 1/λ every step until a single observation swings the weight wildly.
  let trace = 0;
  for (let i = 0; i < D; i++) trace += covariance[i * D + i]!;
  if (trace > MAX_TRACE) {
    const scale = MAX_TRACE / trace;
    for (let i = 0; i < D * D; i++) covariance[i] = covariance[i]! * scale;
  }

  // Residuals for the promise are measured against the mean prediction as it
  // stood before this update, i.e. out-of-sample.
  const residuals = [...state.residuals, actualMinutes - Math.max(5, predicted)].slice(-RESIDUAL_WINDOW);

  const onTime =
    promisedMinutes != null
      ? [...state.onTime, actualMinutes <= promisedMinutes ? 1 : 0].slice(-RESIDUAL_WINDOW)
      : state.onTime;

  return {
    version: 1,
    weights,
    covariance,
    observations: state.observations + 1,
    residuals,
    onTime,
  };
}

/**
 * Acceptable coverage band.
 *
 * Asymmetric on purpose. Promises are rounded UP to the next 5 minutes, which
 * adds deliberate conservatism, so a correctly fitted model will measure above
 * 80%. A symmetric ±5% check would therefore report a healthy model as broken.
 * The band is still bounded above: quoting times far longer than needed loses
 * conversions to whoever shows the shorter number.
 */
export const COVERAGE_FLOOR = PROMISE_QUANTILE - 0.05;
export const COVERAGE_CEILING = PROMISE_QUANTILE + 0.12;

export interface ModelHealth {
  observations: number;
  /** Mean absolute error of recent out-of-sample predictions, minutes. */
  mae: number;
  /** Mean signed error. Positive = we are systematically optimistic. */
  bias: number;
  /** Share of deliveries that arrived by the promised time. Target ≈ 0.8. */
  coverage: number | null;
  /** Whether coverage is within tolerance of the target. */
  calibrated: boolean | null;
  weights: Record<string, number>;
}

/**
 * The honest scorecard. Coverage is the number that matters: if we promise the
 * 80th percentile and only 60% arrive on time, customers are being told a time
 * that is wrong two times in five, whatever the MAE says.
 */
export function health(state: EtaModelState): ModelHealth {
  const n = state.residuals.length;
  const mae = n ? state.residuals.reduce((s, r) => s + Math.abs(r), 0) / n : 0;
  const bias = n ? state.residuals.reduce((s, r) => s + r, 0) / n : 0;
  const coverage = state.onTime.length
    ? state.onTime.reduce((s, v) => s + v, 0) / state.onTime.length
    : null;

  return {
    observations: state.observations,
    mae: Math.round(mae * 10) / 10,
    bias: Math.round(bias * 10) / 10,
    coverage: coverage != null ? Math.round(coverage * 1000) / 1000 : null,
    calibrated:
      coverage != null && state.onTime.length >= 100
        ? coverage >= COVERAGE_FLOOR && coverage <= COVERAGE_CEILING
        : null,
    weights: Object.fromEntries(
      ["bias", ...FEATURE_NAMES].map((name, i) => [name, Math.round(state.weights[i]! * 1000) / 1000]),
    ),
  };
}

/** Derive the calendar features from a timestamp in Europe/Berlin. */
export function calendarFeatures(at: Date): { peak: number; weekend: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    hour: "numeric",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(at);

  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "Mon";

  const peak = (hour >= 11 && hour < 14) || (hour >= 18 && hour < 21) ? 1 : 0;
  const weekend = weekday === "Sat" || weekday === "Sun" ? 1 : 0;
  return { peak, weekend };
}
