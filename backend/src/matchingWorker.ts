import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AppEnv, getEnv } from './config/env.js';
import { defaultWorkerLogger, type StructuredLogger } from './config/logger.js';
import { prisma as defaultPrisma } from './config/prisma.js';
import {
  createShutdownCoordinator,
  type ShutdownCoordinator,
  ShutdownRejectedError,
  ShutdownTimeoutError,
  type SignalTargetLike,
} from './config/shutdownCoordinator.js';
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
  logger?: StructuredLogger;
}

export interface BootstrappedMatchingWorker {
  started: boolean;
  reason?: string;
  worker: MatchingWorker | null;
  shutdownCoordinator: ShutdownCoordinator;
  detachSignals: () => void;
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

  let worker: MatchingWorker | null = null;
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

  const shutdownCoordinator = createShutdownCoordinator({
    name: 'matching-worker',
    shutdownTimeoutMs: effectiveShutdownTimeoutMs,
    forceExitTimeoutMs: effectiveForceExitTimeoutMs,
    enableForceExitTimer: deps.enableForceExitTimer ?? true,
    logger,
    onStopAcceptingWork: async () => {
      if (worker) {
        void worker.stop({ timeoutMs: effectiveShutdownTimeoutMs }).catch(() => undefined);
      }
    },
    onDrain: async () => {
      if (worker) {
        const stopRes = await worker.stop({ timeoutMs: effectiveShutdownTimeoutMs });
        if (stopRes.timedOut) {
          throw new ShutdownTimeoutError('Matching worker cycle exceeded graceful drain deadline.');
        }
      }
    },
    onDisconnectDatabase: async () => {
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
    logger,
  });

  const startRes = await worker.start();
  if (shutdownCoordinator.isShuttingDown() && !startRes.started) {
    await shutdownCoordinator.initiateShutdown('STARTUP_ABORTED').catch(() => undefined);
    if (shutdownCoordinator.getActiveCount() === 0) {
      await ensureDatabaseDisconnected().catch(() => undefined);
    }
  }

  return {
    started: startRes.started,
    reason: startRes.reason,
    worker,
    shutdownCoordinator,
    detachSignals,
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
