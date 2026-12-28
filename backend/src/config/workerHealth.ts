import http from 'node:http';
import { serializeSafeError } from '../utils/redaction.js';
import type { StructuredLogger } from './logger.js';

export type WorkerKind = 'ingestion' | 'matching';

export type WorkerHealthState =
  | 'DISABLED'
  | 'STARTING'
  | 'HEALTHY_IDLE'
  | 'PROCESSING'
  | 'DB_UNAVAILABLE'
  | 'DEGRADED_REPEATED_FAILURES'
  | 'STOPPING'
  | 'STOPPED';

export const DEFAULT_DEGRADED_FAILURE_THRESHOLD = 3;
export const DEFAULT_WORKER_READY_TIMEOUT_MS = 3_000;

export interface WorkerHealthSnapshot {
  workerType: WorkerKind;
  workerId: string;
  state: WorkerHealthState;
  enabled: boolean;
  cycleActive: boolean;
  consecutiveFailures: number;
  totalCycles: number;
  totalFailures: number;
  startedAt: string | null;
  lastCycleStartedAt: string | null;
  lastCycleCompletedAt: string | null;
  lastSuccessAt: string | null;
  lastDbCheckAt: string | null;
  lastDbReachable: boolean | null;
  lastErrorCode: string | null;
}

const DB_ERROR_PATTERNS = [
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /Can't reach database server/i,
  /Connection terminated/i,
  /Connection pool/i,
  /terminating connection/i,
  /P1001/,
  /P1002/,
  /P1017/,
  /57P01/,
  /57P02/,
  /57P03/,
  /08001/,
  /08006/,
];

export function isDatabaseConnectivityError(error: unknown): boolean {
  if (!error) return false;
  const serialized = serializeSafeError(error, { includeStack: false });
  const text = `${serialized.name ?? ''} ${serialized.code ?? ''} ${serialized.message ?? ''}`;
  return DB_ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

export class WorkerHealthTracker {
  private readonly workerType: WorkerKind;
  private readonly workerId: string;
  private readonly enabled: boolean;
  private readonly failureThreshold: number;
  private readonly now: () => Date;

  private state: WorkerHealthState;
  private cycleActive = false;
  private consecutiveFailures = 0;
  private totalCycles = 0;
  private totalFailures = 0;
  private startedAt: string | null = null;
  private lastCycleStartedAt: string | null = null;
  private lastCycleCompletedAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastDbCheckAt: string | null = null;
  private lastDbReachable: boolean | null = null;
  private lastErrorCode: string | null = null;

  constructor(options: {
    workerType: WorkerKind;
    workerId: string;
    enabled: boolean;
    failureThreshold?: number;
    now?: () => Date;
  }) {
    this.workerType = options.workerType;
    this.workerId = options.workerId;
    this.enabled = options.enabled;
    this.failureThreshold = Math.max(
      1,
      options.failureThreshold ?? DEFAULT_DEGRADED_FAILURE_THRESHOLD,
    );
    this.now = options.now ?? (() => new Date());
    this.state = options.enabled ? 'STARTING' : 'DISABLED';
  }

  public markStarted(at: Date = this.now()): void {
    if (!this.enabled) {
      this.state = 'DISABLED';
      return;
    }
    this.startedAt = at.toISOString();
    if (this.state === 'STARTING') {
      this.state = 'HEALTHY_IDLE';
    }
  }

  public markCycleStarted(at: Date = this.now()): void {
    this.cycleActive = true;
    this.totalCycles += 1;
    this.lastCycleStartedAt = at.toISOString();
    if (this.state !== 'STOPPING' && this.state !== 'STOPPED') {
      this.state = 'PROCESSING';
    }
  }

  public markCycleSucceeded(at: Date = this.now()): void {
    const iso = at.toISOString();
    this.cycleActive = false;
    this.consecutiveFailures = 0;
    this.lastCycleCompletedAt = iso;
    this.lastSuccessAt = iso;
    this.lastDbCheckAt = iso;
    this.lastDbReachable = true;
    this.lastErrorCode = null;
    if (this.state !== 'STOPPING' && this.state !== 'STOPPED') {
      this.state = 'HEALTHY_IDLE';
    }
  }

  public markCycleFailed(
    error: unknown,
    at: Date = this.now(),
  ): { state: WorkerHealthState; consecutiveFailures: number; dbUnavailable: boolean; repeatedFailures: boolean } {
    const iso = at.toISOString();
    const safeError = serializeSafeError(error, { includeStack: false });
    const dbUnavailable = isDatabaseConnectivityError(error);

    this.cycleActive = false;
    this.consecutiveFailures += 1;
    this.totalFailures += 1;
    this.lastCycleCompletedAt = iso;
    this.lastErrorCode = safeError.code ?? safeError.name ?? 'WORKER_CYCLE_FAILED';

    if (dbUnavailable) {
      this.lastDbCheckAt = iso;
      this.lastDbReachable = false;
    }

    const repeatedFailures = this.consecutiveFailures >= this.failureThreshold;
    if (this.state !== 'STOPPING' && this.state !== 'STOPPED') {
      if (dbUnavailable) {
        this.state = 'DB_UNAVAILABLE';
      } else if (repeatedFailures) {
        this.state = 'DEGRADED_REPEATED_FAILURES';
      } else {
        this.state = 'HEALTHY_IDLE';
      }
    }

    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      dbUnavailable,
      repeatedFailures,
    };
  }

  public markStopping(): void {
    this.state = 'STOPPING';
  }

  public markStopped(): void {
    this.cycleActive = false;
    this.state = this.enabled ? 'STOPPED' : 'DISABLED';
  }

  public recordDatabaseProbeResult(reachable: boolean, at: Date = this.now()): void {
    this.lastDbCheckAt = at.toISOString();
    this.lastDbReachable = reachable;
    if (!reachable && this.state !== 'STOPPING' && this.state !== 'STOPPED') {
      this.state = 'DB_UNAVAILABLE';
    } else if (
      reachable &&
      this.state === 'DB_UNAVAILABLE'
    ) {
      this.state =
        this.consecutiveFailures >= this.failureThreshold
          ? 'DEGRADED_REPEATED_FAILURES'
          : this.cycleActive
            ? 'PROCESSING'
            : 'HEALTHY_IDLE';
    }
  }

  public getSnapshot(): WorkerHealthSnapshot {
    return {
      workerType: this.workerType,
      workerId: this.workerId,
      state: this.state,
      enabled: this.enabled,
      cycleActive: this.cycleActive,
      consecutiveFailures: this.consecutiveFailures,
      totalCycles: this.totalCycles,
      totalFailures: this.totalFailures,
      startedAt: this.startedAt,
      lastCycleStartedAt: this.lastCycleStartedAt,
      lastCycleCompletedAt: this.lastCycleCompletedAt,
      lastSuccessAt: this.lastSuccessAt,
      lastDbCheckAt: this.lastDbCheckAt,
      lastDbReachable: this.lastDbReachable,
      lastErrorCode: this.lastErrorCode,
    };
  }
}

export interface CreateWorkerProbeServerOptions {
  port: number;
  host?: string;
  timeoutMs?: number;
  getSnapshot: () => WorkerHealthSnapshot;
  checkDatabase: () => Promise<unknown>;
  logger?: {
    info: StructuredLogger['info'];
    warn: StructuredLogger['warn'];
    error: StructuredLogger['error'];
    debug?: StructuredLogger['debug'];
  };
}

export interface WorkerProbeServer {
  readonly port: number;
  server: http.Server;
  close(): Promise<void>;
}

/**
 * Starts an optional, bounded HTTP probe listener (`/health` and `/ready`) for standalone
 * worker deployments that run behind container/orchestrator health probes.
 * Maintains at most one active `SELECT 1` DB query across overlapping `/ready` requests.
 */
export async function startWorkerProbeServer(
  options: CreateWorkerProbeServerOptions,
): Promise<WorkerProbeServer> {
  const readyTimeoutMs = Math.max(100, Math.min(30_000, options.timeoutMs ?? DEFAULT_WORKER_READY_TIMEOUT_MS));
  let activeDbCheck: Promise<{ ready: boolean; code?: string }> | null = null;

  const runBoundedDbCheck = (): Promise<{ ready: boolean; code?: string }> => {
    if (!activeDbCheck) {
      const checkPromise = Promise.resolve()
        .then(() => options.checkDatabase())
        .then(
          () => ({ ready: true }),
          (err) => {
            options.logger?.warn('worker.readiness.database_unavailable', {
              error: serializeSafeError(err, { includeStack: false }),
            });
            return { ready: false, code: 'DATABASE_UNAVAILABLE' };
          },
        )
        .finally(() => {
          if (activeDbCheck === checkPromise) {
            activeDbCheck = null;
          }
        });
      activeDbCheck = checkPromise;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<{ ready: boolean; code?: string }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ ready: false, code: 'READINESS_CHECK_TIMEOUT' });
      }, readyTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });

    return Promise.race([activeDbCheck, timeoutPromise]).finally(() => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    });
  };

  const server = http.createServer(async (req, res) => {
    const pathname = (req.url ?? '/').split('?', 1)[0];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.end(JSON.stringify({ success: false, error: { code: 'METHOD_NOT_ALLOWED' } }));
      return;
    }

    const snapshot = options.getSnapshot();

    if (pathname === '/health') {
      const alive = snapshot.state !== 'STOPPING' && snapshot.state !== 'STOPPED';
      res.statusCode = alive ? 200 : 503;
      res.end(JSON.stringify({ success: alive, data: snapshot }));
      return;
    }

    if (pathname === '/ready') {
      if (
        snapshot.state === 'STOPPING' ||
        snapshot.state === 'STOPPED' ||
        snapshot.state === 'DISABLED'
      ) {
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            success: false,
            error: {
              code: 'WORKER_NOT_READY',
              message: `Worker state is ${snapshot.state}.`,
            },
            data: snapshot,
          }),
        );
        return;
      }

      const dbRes = await runBoundedDbCheck();
      const updated = options.getSnapshot();
      const ready =
        dbRes.ready &&
        (updated.state === 'HEALTHY_IDLE' || updated.state === 'PROCESSING');

      res.statusCode = ready ? 200 : 503;
      res.end(
        JSON.stringify({
          success: ready,
          data: {
            ...updated,
            checks: {
              database: dbRes.ready ? 'up' : dbRes.code ?? 'DATABASE_UNAVAILABLE',
            },
          },
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ success: false, error: { code: 'ROUTE_NOT_FOUND' } }));
  });

  server.requestTimeout = readyTimeoutMs + 2_000;
  server.headersTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    if (options.host) {
      server.listen(options.port, options.host);
    } else {
      server.listen(options.port, '127.0.0.1');
    }
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : options.port;
  options.logger?.info('worker.probe.listening', {
    workerType: options.getSnapshot().workerType,
    port: boundPort,
  });

  return {
    port: boundPort,
    server,
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
    },
  };
}
