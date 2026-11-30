/**
 * Circuit breakers and timeouts for outbound calls.
 *
 * Without a breaker, a slow PSP turns into every request thread waiting on it,
 * and the whole API stops serving traffic that has nothing to do with payments.
 * The breaker converts a slow dependency into a fast, explicit failure — which
 * the caller can then handle, as the routing client already does by falling back
 * to a straight line.
 */

export type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface BreakerOptions {
  /** Consecutive failures before opening. */
  failureThreshold: number;
  /** How long to stay open before probing. */
  resetAfterMs: number;
  /** Successes in HALF_OPEN before closing again. */
  successThreshold: number;
  /** Per-call timeout. A hung call is a failure. */
  timeoutMs: number;
}

const DEFAULTS: BreakerOptions = {
  failureThreshold: 5,
  resetAfterMs: 30_000,
  successThreshold: 2,
  timeoutMs: 5_000,
};

export class CircuitOpenError extends Error {
  constructor(public readonly name_: string, public readonly retryAfterMs: number) {
    super(`Circuit "${name_}" is open; retry in ${Math.ceil(retryAfterMs / 1000)}s`);
    this.name = "CircuitOpenError";
  }
}

export class CallTimeoutError extends Error {
  constructor(name: string, ms: number) {
    super(`Call "${name}" exceeded ${ms}ms`);
    this.name = "CallTimeoutError";
  }
}

export class CircuitBreaker {
  private state: BreakerState = "CLOSED";
  private consecutiveFailures = 0;
  private consecutiveSuccesses = 0;
  private openedAt = 0;
  private readonly options: BreakerOptions;

  constructor(
    public readonly label: string,
    options: Partial<BreakerOptions> = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  snapshot() {
    return {
      label: this.label,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openUntil: this.state === "OPEN" ? this.openedAt + this.options.resetAfterMs : null,
    };
  }

  /**
   * Run through the breaker.
   *
   * `fallback`, when given, is used instead of throwing once the circuit is
   * open. That is the right shape for routing (an approximate line beats no
   * map) and the wrong shape for payments, where a silent fallback would mean
   * pretending a charge succeeded — so payments passes none.
   */
  async run<T>(fn: () => Promise<T>, fallback?: () => T | Promise<T>): Promise<T> {
    if (this.state === "OPEN") {
      const elapsed = Date.now() - this.openedAt;
      if (elapsed < this.options.resetAfterMs) {
        if (fallback) return fallback();
        throw new CircuitOpenError(this.label, this.options.resetAfterMs - elapsed);
      }
      // Probe once.
      this.state = "HALF_OPEN";
      this.consecutiveSuccesses = 0;
    }

    try {
      const result = await this.withTimeout(fn());
      this.recordSuccess();
      return result;
    } catch (error) {
      this.recordFailure();
      if (fallback) return fallback();
      throw error;
    }
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new CallTimeoutError(this.label, this.options.timeoutMs)),
            this.options.timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private recordSuccess() {
    this.consecutiveFailures = 0;
    if (this.state === "HALF_OPEN") {
      this.consecutiveSuccesses += 1;
      if (this.consecutiveSuccesses >= this.options.successThreshold) {
        this.state = "CLOSED";
        this.consecutiveSuccesses = 0;
      }
    }
  }

  private recordFailure() {
    this.consecutiveSuccesses = 0;
    this.consecutiveFailures += 1;

    // A failed probe re-opens immediately rather than waiting for the full
    // threshold again — the dependency has already told us it is still broken.
    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.options.failureThreshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }

  /** Test seam. */
  reset() {
    this.state = "CLOSED";
    this.consecutiveFailures = 0;
    this.consecutiveSuccesses = 0;
    this.openedAt = 0;
  }
}

/** Named breakers, so their state can be reported on the health endpoint. */
const breakers = new Map<string, CircuitBreaker>();

export function breaker(label: string, options?: Partial<BreakerOptions>): CircuitBreaker {
  const existing = breakers.get(label);
  if (existing) return existing;
  const created = new CircuitBreaker(label, options);
  breakers.set(label, created);
  return created;
}

export function breakerStates() {
  return [...breakers.values()].map((b) => b.snapshot());
}

/**
 * Retry with jittered exponential backoff.
 *
 * Jitter is not decoration: without it, every client that failed at the same
 * moment retries at the same moment, and the dependency gets a synchronised
 * thundering herd exactly as it is trying to recover.
 */
export async function retry<T>(
  fn: () => Promise<T>,
  { attempts = 3, baseMs = 100, maxMs = 2000 } = {},
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) break;

      const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
      const jittered = Math.random() * exponential;
      await new Promise((resolve) => setTimeout(resolve, jittered));
    }
  }

  throw lastError;
}
