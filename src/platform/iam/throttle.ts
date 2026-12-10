/**
 * Throttling of secret verification (G0 security review, 2026-12-09, finding 3).
 *
 * Every client-secret check (OAuth2 token requests, compat Basic, POST /authentication) costs one
 * argon2id hash (19 MiB), and unauthenticated callers can ask for as many as they like. Two limits
 * bound that work:
 *
 * - **Failures per IP.** After AUTH_FAILURE_LIMIT failed attempts from one address within
 *   AUTH_FAILURE_WINDOW_MS, further attempts from it are refused with 429 before any hashing. Counting
 *   is per IP only: client secrets are 256-bit random, so guessing one is hopeless, and a per-client
 *   lockout would let anyone lock a real client (veend-tenant) out.
 * - **Concurrent verifications per process.** At most AUTH_MAX_CONCURRENT_VERIFICATIONS hashes run at
 *   once; more get 429 at once instead of queueing memory.
 *
 * The failure counts live in Redis in the API process (shared by every pod; wired in src/app.ts) and in
 * memory elsewhere. The check **fails closed**: if the store cannot answer, the attempt is refused. Only
 * attempts that need a hash are affected: bearer tokens never are, and a Basic secret verified in the
 * last minute is served from the verification cache (./clients.ts) without touching the store.
 */

import config from '../../config/index.js';

/** Counts failures in fixed windows. */
export interface FailureStore {
  /** The failures recorded for `key` in the current window. */
  count(key: string): Promise<number>;
  /** Record one failure for `key`; the window starts at the first. */
  increment(key: string, windowMs: number): Promise<void>;
}

export class AuthThrottledError extends Error {
  readonly name = 'AuthThrottledError';
  constructor(
    readonly reason: 'FAILURES' | 'CONCURRENCY' | 'STORE_UNAVAILABLE',
    readonly retryAfterSeconds: number
  ) {
    super(
      reason === 'FAILURES'
        ? 'Too many failed authentication attempts from this address'
        : reason === 'CONCURRENCY'
          ? 'Too many authentication attempts in progress'
          : 'Authentication throttling is unavailable'
    );
  }
}

/** Per-process store: correct for one process, and for tests. */
export class MemoryFailureStore implements FailureStore {
  private readonly windows = new Map<string, { count: number; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async count(key: string): Promise<number> {
    const w = this.windows.get(key);
    if (!w || w.until <= this.now()) return 0;
    return w.count;
  }

  async increment(key: string, windowMs: number): Promise<void> {
    const now = this.now();
    const w = this.windows.get(key);
    if (!w || w.until <= now) {
      if (this.windows.size > 100_000) this.windows.clear();
      this.windows.set(key, { count: 1, until: now + windowMs });
    } else {
      w.count += 1;
    }
  }
}

/** The subset of a node-redis v4 client the Redis store needs. */
export interface RedisLike {
  get(key: string): Promise<string | null>;
  incr(key: string): Promise<number>;
  pExpire(key: string, ms: number): Promise<unknown>;
}

/** Shared across processes; a fixed window per key (INCR, expiry set on the first failure). */
export class RedisFailureStore implements FailureStore {
  constructor(
    private readonly redis: RedisLike,
    private readonly prefix = 'fineract-mod:auth-failures:'
  ) {}

  async count(key: string): Promise<number> {
    const value = await this.redis.get(this.prefix + key);
    return value === null ? 0 : Number(value);
  }

  async increment(key: string, windowMs: number): Promise<void> {
    const n = await this.redis.incr(this.prefix + key);
    if (n === 1) await this.redis.pExpire(this.prefix + key, windowMs);
  }
}

export interface ThrottleLimits {
  failureLimit: number;
  windowMs: number;
  maxConcurrent: number;
  /** How long a store call may take before the attempt is refused. */
  storeTimeoutMs: number;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('throttle store timed out')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

export class AuthThrottle {
  private inFlight = 0;

  constructor(
    private store: FailureStore,
    private limits: ThrottleLimits
  ) {}

  useStore(store: FailureStore): void {
    this.store = store;
  }

  /** Change limits at run time (tests; an operator override would go through config). */
  setLimits(limits: Partial<ThrottleLimits>): ThrottleLimits {
    const previous = this.limits;
    this.limits = { ...this.limits, ...limits };
    return previous;
  }

  /**
   * Run `verify` (one secret check) for a caller at `ip`, unless the caller is over its failure budget
   * or too many checks are running. `verify` resolves to whether the secret matched; a mismatch counts
   * as a failure for the IP.
   */
  async verify(ip: string | undefined, verify: () => Promise<boolean>): Promise<boolean> {
    const key = ip ?? 'unknown';
    const retryAfter = Math.ceil(this.limits.windowMs / 1000);
    let failures: number;
    try {
      failures = await withTimeout(this.store.count(key), this.limits.storeTimeoutMs);
    } catch {
      throw new AuthThrottledError('STORE_UNAVAILABLE', 30);
    }
    if (failures >= this.limits.failureLimit) throw new AuthThrottledError('FAILURES', retryAfter);
    if (this.inFlight >= this.limits.maxConcurrent) throw new AuthThrottledError('CONCURRENCY', 1);

    this.inFlight += 1;
    let ok: boolean;
    try {
      ok = await verify();
    } finally {
      this.inFlight -= 1;
    }
    if (!ok) {
      // A failure that cannot be recorded still fails; the next attempt's check fails closed if the
      // store stays down.
      await withTimeout(this.store.increment(key, this.limits.windowMs), this.limits.storeTimeoutMs).catch(() => undefined);
    }
    return ok;
  }
}

/** The process-wide throttle used by client authentication. src/app.ts switches it to Redis. */
export const authThrottle = new AuthThrottle(new MemoryFailureStore(), {
  failureLimit: config.auth.failureLimit,
  windowMs: config.auth.failureWindowMs,
  maxConcurrent: config.auth.maxConcurrentVerifications,
  storeTimeoutMs: 1_000
});
