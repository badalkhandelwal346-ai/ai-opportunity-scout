import type { HostRateLimitPolicy } from './types.js';

export type SleepFunction = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface PerHostRateLimiterOptions {
  defaultPolicy?: Required<HostRateLimitPolicy>;
  hostPolicies?: Record<string, HostRateLimitPolicy>;
  now?: () => number;
  sleep?: SleepFunction;
}

interface HostQueueState {
  activeCount: number;
  lastCompletedOrStartedAt: number;
  blockedUntil: number;
  waiters: Array<() => void>;
}

export const DEFAULT_HOST_RATE_LIMIT_POLICY: Required<HostRateLimitPolicy> = {
  maxConcurrent: 1,
  minDelayMs: 1000,
};

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function extractNormalizedHost(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  return parsed.hostname.toLowerCase();
}

/**
 * Coordinates per-host concurrency, minimum inter-request spacing, and Retry-After cooldowns.
 * Each hostname maintains an isolated queue so slow or throttled hosts never stall unrelated ones.
 */
export class PerHostRateLimiter {
  private readonly defaultPolicy: Required<HostRateLimitPolicy>;
  private readonly hostPolicies: Map<string, Required<HostRateLimitPolicy>>;
  private readonly now: () => number;
  private readonly sleep: SleepFunction;
  private readonly states = new Map<string, HostQueueState>();

  constructor(options: PerHostRateLimiterOptions = {}) {
    this.defaultPolicy = {
      maxConcurrent: Math.max(
        1,
        options.defaultPolicy?.maxConcurrent ?? DEFAULT_HOST_RATE_LIMIT_POLICY.maxConcurrent,
      ),
      minDelayMs: Math.max(
        0,
        options.defaultPolicy?.minDelayMs ?? DEFAULT_HOST_RATE_LIMIT_POLICY.minDelayMs,
      ),
    };
    this.hostPolicies = new Map();
    if (options.hostPolicies) {
      for (const [host, policy] of Object.entries(options.hostPolicies)) {
        this.hostPolicies.set(host.toLowerCase(), {
          maxConcurrent: Math.max(1, policy.maxConcurrent ?? this.defaultPolicy.maxConcurrent),
          minDelayMs: Math.max(0, policy.minDelayMs ?? this.defaultPolicy.minDelayMs),
        });
      }
    }
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? abortableSleep;
  }

  private getPolicy(host: string): Required<HostRateLimitPolicy> {
    return this.hostPolicies.get(host.toLowerCase()) ?? this.defaultPolicy;
  }

  private getOrCreateState(host: string): HostQueueState {
    const key = host.toLowerCase();
    let state = this.states.get(key);
    if (!state) {
      state = {
        activeCount: 0,
        lastCompletedOrStartedAt: 0,
        blockedUntil: 0,
        waiters: [],
      };
      this.states.set(key, state);
    }
    return state;
  }

  public setCooldown(host: string, delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const state = this.getOrCreateState(host);
    const target = this.now() + delayMs;
    if (target > state.blockedUntil) {
      state.blockedUntil = target;
    }
  }

  public async schedule<T>(
    urlOrHost: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const host = urlOrHost.includes('://')
      ? extractNormalizedHost(urlOrHost)
      : urlOrHost.toLowerCase();
    const policy = this.getPolicy(host);
    const state = this.getOrCreateState(host);

    if (state.activeCount >= policy.maxConcurrent) {
      await new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
          return;
        }

        const onAbort = () => {
          const idx = state.waiters.indexOf(wake);
          if (idx >= 0) state.waiters.splice(idx, 1);
          reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
        };

        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };

        signal?.addEventListener('abort', onAbort, { once: true });
        state.waiters.push(wake);
      });
    }

    state.activeCount += 1;
    try {
      const nowMs = this.now();
      const earliestFromDelay =
        state.lastCompletedOrStartedAt > 0
          ? state.lastCompletedOrStartedAt + policy.minDelayMs
          : nowMs;
      const earliestAllowed = Math.max(earliestFromDelay, state.blockedUntil);
      const waitMs = earliestAllowed - nowMs;

      if (waitMs > 0) {
        await this.sleep(waitMs, signal);
      }

      state.lastCompletedOrStartedAt = this.now();
      return await fn();
    } finally {
      state.activeCount -= 1;
      const next = state.waiters.shift();
      if (next) {
        next();
      }
    }
  }
}
