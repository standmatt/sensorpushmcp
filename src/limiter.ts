/**
 * In-memory sliding-window failure counter, copied from MatCreator's limiter.ts
 * (itself ported from MathRacer's AttemptLimiter). Each key (a client IP) may
 * fail `max` times per `windowMs`; after that, `isLimited` is true until the
 * oldest failure ages out. One process serves the app, so per-process state is
 * enough.
 */
export interface LimiterOptions {
  max: number;
  windowMs: number;
  now?: () => number;
}

/**
 * Above this many keys, `record` drops the ones whose failures have all aged out (at
 * most once a minute, so a flood of fresh keys can't make every request O(n)). The
 * app's hourly sweep prunes too.
 */
const PRUNE_AT = 10_000;
const PRUNE_EVERY_MS = 60_000;

export class AttemptLimiter {
  readonly max: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly failures = new Map<string, number[]>();
  private lastPrune = -Infinity;

  constructor(opts: LimiterOptions) {
    this.max = opts.max;
    this.windowMs = opts.windowMs;
    this.now = opts.now ?? Date.now;
  }

  /** True when `key` has used up its failures for the current window. */
  isLimited(key: string): boolean {
    return this.recent(key).length >= this.max;
  }

  /** Milliseconds until `key` may try again (0 when it isn't limited). */
  retryAfterMs(key: string): number {
    const recent = this.recent(key);
    if (recent.length < this.max) return 0;
    // The window frees a slot when the oldest failure that still counts ages out.
    const oldest = recent[recent.length - this.max]!;
    return Math.max(0, oldest + this.windowMs - this.now());
  }

  record(key: string): void {
    const list = this.recent(key);
    list.push(this.now());
    this.failures.set(key, list);
    if (this.failures.size > PRUNE_AT && this.now() - this.lastPrune >= PRUNE_EVERY_MS) {
      this.prune();
    }
  }

  reset(key: string): void {
    this.failures.delete(key);
  }

  /** Forget keys with no failures inside the window. */
  prune(): void {
    this.lastPrune = this.now();
    for (const key of [...this.failures.keys()]) {
      if (this.recent(key).length === 0) this.failures.delete(key);
    }
  }

  private recent(key: string): number[] {
    const list = this.failures.get(key);
    if (!list) return [];
    const cutoff = this.now() - this.windowMs;
    const kept = list.filter((t) => t > cutoff);
    if (kept.length === 0) this.failures.delete(key);
    else if (kept.length !== list.length) this.failures.set(key, kept);
    return kept;
  }
}
