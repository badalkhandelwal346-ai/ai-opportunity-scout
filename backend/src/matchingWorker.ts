import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AppEnv, getEnv } from './config/env.js';
import { defaultWorkerLogger, type StructuredLogger } from './config/logger.js';
import {
  defaultMetrics,
  emitMetricsSnapshot,
  type MetricsRecorder,
} from './config/metrics.js';
import { prisma as defaultPrisma } from './config/prisma.js';
import {
  createShutdownCoordinator,
  type ShutdownCoordinator,
  ShutdownRejectedError,
  ShutdownTimeoutError,
  type SignalTargetLike,
} from './config/shutdownCoordinator.js';
import {
  startWorkerProbeServer,
  type WorkerHealthSnapshot,
  type WorkerProbeServer,
} from './config/workerHealth.js';
import type { PrismaClient } from './generated/prisma/client.js';
import {
  createMatchingWorker,
  type CreateMatchingWorkerDeps,
  type MatchingWorker,
} from './services/matchingWorker.service.js';
import { serializeSafeError } from './utils/redaction.js';

export interface BootstrapMatchingWorkerDeps {
  env?: AppEnv;
  db?: PrismaClient;
  signalTarget?: SignalTargetLike;
  enableForceExitTimer?: boolean;
  shutdownTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  onExit?: (exitCode: number) => void;
  onForceExit?: (exitCode: number) => void;
  createWorkerFn?: (deps: CreateMatchingWorkerDeps) => MatchingWorker;
  healthPort?: number;
  metrics?: MetricsRecorder;
  logger?: StructuredLogger;
}

export interface BootstrappedMatchingWorker {
  started: boolean;
  reason?: string;
  worker: MatchingWorker | null;
  shutdownCoordinator: ShutdownCoordinator;
  detachSignals: () => void;
  probeServer?: WorkerProbeServer | null;
}

/**
 * Bootstraps the standalone opt-in matching worker with signal registration BEFORE DB startup
 * checks or scheduling, matching ingestion worker shutdown safety guarantees.
 */
export async function bootstrapMatchingWorker(
  deps: BootstrapMatchingWorkerDeps = {},
): Promise<BootstrappedMatchingWorker> {
  const env = deps.env ?? getEnv();
  const db = deps.db ?? defaultPrisma;
  const logger = deps.logger ?? defaultWorkerLogger;
  const metrics = deps.metrics ?? defaultMetrics;

  let worker: MatchingWorker | null = null;
  let probeServer: WorkerProbeServer | null = null;
  let metricsTimer: ReturnType<typeof setInterval> | null = null;
  let dbConnected = false;
  let dbDisconnectPromise: Promise<void> | null = null;

  const effectiveShutdownTimeoutMs = deps.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS;
  const effectiveForceExitTimeoutMs =
    deps.forceExitTimeoutMs ?? env.SHUTDOWN_FORCE_EXIT_TIMEOUT_MS;

  const ensureDatabaseDisconnected = async (): Promise<void> => {
    if (!dbConnected) return;
    if (!dbDisconnectPromise) {
      dbDisconnectPromise = Promise.resolve().then(() => db.$disconnect());
    }
    await dbDisconnectPromise;
  };

  const ensureDatabaseDisconnectedBounded = async (): Promise<void> => {
    if (!dbConnected) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        ensureDatabaseDisconnected().catch((err) => {
          logger.error(
            `[matching-worker] Error disconnecting late Prisma connection: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`,
          );
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveShutdownTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }
  };

  const shutdownCoordinator = createShutdownCoordinator({
    name: 'matching-worker',
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    forceExitTimeoutMs: effectiveForceExitTimeoutMs,
    enableForceExitTimer: deps.enableForceExitTimer ?? true,
    logger,
    onStopAcceptingWork: async () => {
      if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
      }
      if (worker) {
        void worker.stop({ timeoutMs: effectiveShutdownTimeoutMs }).catch(() => undefined);
      }
    },
    onDrain: async () => {
      if (probeServer) {
        await probeServer.close().catch(() => undefined);
      }
      if (worker) {
        const stopRes = await worker.stop({ timeoutMs: effectiveShutdownTimeoutMs });
        if (stopRes.timedOut) {
          throw new ShutdownTimeoutError('Matching worker cycle exceeded graceful drain deadline.');
        }
      }
    },
    onDisconnectDatabase: async () => {
      emitMetricsSnapshot(logger, 'matching-worker', metrics);
      await ensureDatabaseDisconnected();
    },
    onExit: deps.onExit,
    onForceExit: deps.onForceExit,
  });

  if (!env.MATCHING_WORKER_ENABLED) {
    logger.info(
      '[matching-worker] Worker disabled (MATCHING_WORKER_ENABLED=false); scheduler not started.',
    );
    return {
      started: false,
      reason: 'WORKER_DISABLED',
      worker: null,
      shutdownCoordinator,
      detachSignals: () => undefined,
    };
  }

  const detachSignals = shutdownCoordinator.attachProcessSignals(deps.signalTarget ?? process);

  if (shutdownCoordinator.isShuttingDown()) {
    await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
    return {
      started: false,
      reason: 'SHUTDOWN_REQUESTED',
      worker: null,
      shutdownCoordinator,
      detachSignals,
    };
  }

  try {
    await shutdownCoordinator.trackOperation('matching-worker-startup-db-check', async () => {
      await db.$queryRaw`SELECT 1`;
      dbConnected = true;
      logger.info('[matching-worker] Connected to Neon PostgreSQL database.');
    });
  } catch (err) {
    if (err instanceof ShutdownRejectedError || shutdownCoordinator.isShuttingDown()) {
      await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
      if (shutdownCoordinator.getActiveCount() === 0) {
        await ensureDatabaseDisconnectedBounded();
      }
      return {
        started: false,
        reason: 'SHUTDOWN_REQUESTED',
        worker: null,
        shutdownCoordinator,
        detachSignals,
      };
    }
    detachSignals();
    throw err;
  }

  const workerFactory = deps.createWorkerFn ?? createMatchingWorker;
  worker = workerFactory({
    db,
    enabled: env.MATCHING_WORKER_ENABLED,
    pollIntervalMs: env.MATCHING_WORKER_POLL_INTERVAL_MS,
    fanoutChunkSize: env.MATCHING_WORKER_FANOUT_CHUNK_SIZE,
    jobBatchLimit: env.MATCHING_WORKER_JOB_BATCH_LIMIT,
    concurrency: env.MATCHING_WORKER_CONCURRENCY,
    leaseDurationMs: env.MATCHING_WORKER_LEASE_DURATION_MS,
    heartbeatIntervalMs: env.MATCHING_WORKER_HEARTBEAT_INTERVAL_MS,
    reconcileIntervalMs: env.MATCHING_WORKER_RECONCILE_INTERVAL_MS,
    reconcileBatchLimit: env.MATCHING_WORKER_RECONCILE_BATCH_LIMIT,
    suppressionTtlMs: env.MATCHING_WORKER_SUPPRESSION_TTL_MS,
    maxStaleDeferrals: env.MATCHING_WORKER_MAX_STALE_DEFERRALS,
    maxAttempts: env.MATCHING_WORKER_MAX_ATTEMPTS,
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    keepEventLoopAlive: true,
    signal: shutdownCoordinator.signal,
    shutdownCoordinator,
    metrics,
    logger,
  });

  const configuredHealthPort = deps.healthPort ?? env.MATCHING_WORKER_HEALTH_PORT;
  if (configuredHealthPort !== undefined) {
    const fallbackSnapshot = (): WorkerHealthSnapshot =>
      worker?.getHealthSnapshot?.() ?? {
        workerType: 'matching',
        workerId: worker?.config.workerId ?? 'matching-worker',
        state: worker?.isCycleActive() ? 'PROCESSING' : 'HEALTHY_IDLE',
        enabled: env.MATCHING_WORKER_ENABLED,
        cycleActive: worker?.isCycleActive() ?? false,
        consecutiveFailures: 0,
        totalCycles: 0,
        totalFailures: 0,
        startedAt: null,
        lastCycleStartedAt: null,
        lastCycleCompletedAt: null,
        lastSuccessAt: null,
        lastDbCheckAt: null,
        lastDbReachable: null,
        lastErrorCode: null,
      };
    try {
      probeServer = await startWorkerProbeServer({
        port: configuredHealthPort,
        timeoutMs: env.READY_CHECK_TIMEOUT_MS,
        getSnapshot: fallbackSnapshot,
        checkDatabase: () => db.$queryRaw`SELECT 1`,
        logger,
      });
    } catch (error) {
      await ensureDatabaseDisconnectedBounded();
      detachSignals();
      throw error;
    }
  }

  if (env.METRICS_LOG_INTERVAL_MS > 0) {
    metricsTimer = setInterval(() => {
      emitMetricsSnapshot(logger, 'matching-worker', metrics);
    }, env.METRICS_LOG_INTERVAL_MS);
    if (typeof metricsTimer.unref === 'function') {
      metricsTimer.unref();
    }
  }

  const startRes = await worker.start();
  if (shutdownCoordinator.isShuttingDown() && !startRes.started) {
    await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
    if (probeServer) {
      await probeServer.close().catch(() => undefined);
    }
    if (shutdownCoordinator.getActiveCount() === 0) {
      await ensureDatabaseDisconnectedBounded();
    }
  }

  return {
    started: startRes.started,
    reason: startRes.reason,
    worker,
    shutdownCoordinator,
    detachSignals,
    probeServer,
  };
}

function isMainEntrypoint(): boolean {
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  return path.resolve(argvPath) === fileURLToPath(import.meta.url);
}

if (isMainEntrypoint()) {
  bootstrapMatchingWorker({
    onExit: (code) => {
      process.exit(code);
    },
    onForceExit: (code) => {
      process.exit(code);
    },
  }).catch(async (error) => {
    defaultWorkerLogger.error('matching_worker.startup.failed', {
      error: serializeSafeError(error, { includeStack: true }),
    });
    await defaultPrisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
}
