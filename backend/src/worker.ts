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
  createIngestionWorker,
  type CreateIngestionWorkerDeps,
  type IngestionWorker,
} from './services/ingestionScheduler.service.js';
import { serializeSafeError } from './utils/redaction.js';

export interface BootstrapIngestionWorkerDeps {
  env?: AppEnv;
  db?: PrismaClient;
  signalTarget?: SignalTargetLike;
  enableForceExitTimer?: boolean;
  shutdownTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  onExit?: (exitCode: number) => void;
  onForceExit?: (exitCode: number) => void;
  createWorkerFn?: (deps: CreateIngestionWorkerDeps) => IngestionWorker;
  healthPort?: number;
  metrics?: MetricsRecorder;
  logger?: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    warn: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>) => void;
    debug?: (message: string, meta?: Record<string, unknown>) => void;
    child?: (bindings: Record<string, unknown>) => StructuredLogger;
  };
}

export interface BootstrappedIngestionWorker {
  started: boolean;
  reason?: string;
  worker: IngestionWorker | null;
  shutdownCoordinator: ShutdownCoordinator;
  detachSignals: () => void;
  probeServer?: WorkerProbeServer | null;
}

/**
 * Bootstraps the standalone ingestion worker with signal registration BEFORE DB checks or
 * initial scheduling begins, eliminating the startup-cycle shutdown blind spot.
 */
export async function bootstrapIngestionWorker(
  deps: BootstrapIngestionWorkerDeps = {},
): Promise<BootstrappedIngestionWorker> {
  const env = deps.env ?? getEnv();
  const db = deps.db ?? defaultPrisma;
  const logger = deps.logger ?? defaultWorkerLogger;
  const metrics = deps.metrics ?? defaultMetrics;

  let worker: IngestionWorker | null = null;
  let probeServer: WorkerProbeServer | null = null;
  let metricsTimer: ReturnType<typeof setInterval> | null = null;
  let dbConnected = false;
  let dbDisconnectPromise: Promise<void> | null = null;

  const effectiveShutdownTimeoutMs = deps.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS;
  const effectiveForceExitTimeoutMs =
    deps.forceExitTimeoutMs ?? env.SHUTDOWN_FORCE_EXIT_TIMEOUT_MS;

  const ensureDatabaseDisconnected = async (): Promise<void> => {
    if (!dbConnected) {
      return;
    }
    if (!dbDisconnectPromise) {
      dbDisconnectPromise = Promise.resolve().then(() => db.$disconnect());
    }
    await dbDisconnectPromise;
  };

  const ensureDatabaseDisconnectedBounded = async (): Promise<void> => {
    if (!dbConnected) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        ensureDatabaseDisconnected().catch((err) => {
          logger.error(
            `[ingestion-worker] Error disconnecting late Prisma connection: ${
              err instanceof Error ? err.message : 'Unknown error'
            }`,
          );
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, effectiveShutdownTimeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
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
    name: 'ingestion-worker',
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    forceExitTimeoutMs: effectiveForceExitTimeoutMs,
    enableForceExitTimer: deps.enableForceExitTimer ?? true,
    logger,
    onStopAcceptingWork: async () => {
      if (metricsTimer) {
        clearInterval(metricsTimer);
        metricsTimer = null;
      }
      // Stop timer & abort active cycle without blocking indefinitely here; onDrain bounds waiting.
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
          throw new ShutdownTimeoutError('Worker cycle exceeded graceful drain deadline.');
        }
      }
    },
    onDisconnectDatabase: async () => {
      emitMetricsSnapshot(logger, 'ingestion-worker', metrics);
      await ensureDatabaseDisconnected();
    },
    onExit: deps.onExit,
    onForceExit: deps.onForceExit,
  });

  if (!env.INGESTION_WORKER_ENABLED) {
    logger.info(
      '[ingestion-worker] Worker disabled (INGESTION_WORKER_ENABLED=false); scheduler not started.',
    );
    return {
      started: false,
      reason: 'WORKER_DISABLED',
      worker: null,
      shutdownCoordinator,
      detachSignals: () => undefined,
    };
  }

  // Register SIGINT/SIGTERM BEFORE connecting to DB or launching the initial cycle.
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
    await shutdownCoordinator.trackOperation('worker-startup-db-check', async () => {
      await db.$queryRaw`SELECT 1`;
      dbConnected = true;
      logger.info('[ingestion-worker] Connected to Neon PostgreSQL database.');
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
    throw err;
  }

  if (shutdownCoordinator.isShuttingDown()) {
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

  const workerFactory = deps.createWorkerFn ?? createIngestionWorker;
  worker = workerFactory({
    db,
    enabled: env.INGESTION_WORKER_ENABLED,
    pollIntervalMs: env.INGESTION_WORKER_POLL_INTERVAL_MS,
    batchLimit: env.INGESTION_WORKER_BATCH_LIMIT,
    concurrency: env.INGESTION_WORKER_CONCURRENCY,
    deadlineExpirationIntervalMs: env.INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS,
    leaseDurationMs: env.INGESTION_LEASE_DURATION_MS,
    heartbeatIntervalMs: env.INGESTION_HEARTBEAT_INTERVAL_MS,
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    keepEventLoopAlive: true,
    signal: shutdownCoordinator.signal,
    shutdownCoordinator,
    metrics,
    logger,
  });

  const configuredHealthPort = deps.healthPort ?? env.INGESTION_WORKER_HEALTH_PORT;
  if (configuredHealthPort !== undefined) {
    const fallbackSnapshot = (): WorkerHealthSnapshot =>
      worker?.getHealthSnapshot?.() ?? {
        workerType: 'ingestion',
        workerId: worker?.config.leaseOwnerId ?? 'ingestion-worker',
        state: worker?.isCycleActive() ? 'PROCESSING' : 'HEALTHY_IDLE',
        enabled: env.INGESTION_WORKER_ENABLED,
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
      emitMetricsSnapshot(logger, 'ingestion-worker', metrics);
    }, env.METRICS_LOG_INTERVAL_MS);
    if (typeof metricsTimer.unref === 'function') {
      metricsTimer.unref();
    }
  }

  // Start worker while keeping startup protected by already-registered signal handlers.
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
  bootstrapIngestionWorker({
    onExit: (code) => {
      process.exit(code);
    },
    onForceExit: (code) => {
      process.exit(code);
    },
  }).catch(async (error) => {
    defaultWorkerLogger.error('worker.startup.failed', {
      error: serializeSafeError(error, { includeStack: true }),
    });
    await defaultPrisma.$disconnect().catch(() => undefined);
    process.exit(1);
  });
}
