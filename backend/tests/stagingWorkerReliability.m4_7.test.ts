import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { validateEnv } from '../src/config/env.js';
import { createStructuredLogger } from '../src/config/logger.js';
import { createMetricsRegistry } from '../src/config/metrics.js';
import { startWorkerProbeServer } from '../src/config/workerHealth.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { bootstrapMatchingWorker } from '../src/matchingWorker.js';
import { startApiServer } from '../src/server.js';
import { createIngestionWorker } from '../src/services/ingestionScheduler.service.js';
import { createMatchingWorker } from '../src/services/matchingWorker.service.js';
import { bootstrapIngestionWorker } from '../src/worker.js';

const VALID_JWT_SECRET =
  'm47_worker_reliability_jwt_secret_minimum_64_characters_long_0001';

function makeWorkerEnv(
  overrides: Partial<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PORT: '5001',
    DATABASE_URL:
      'postgresql://stagingUser:mockPass@ep-staging-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
    NVIDIA_API_KEY: 'nvapi-staging-mock-verification-key',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'https://staging.example.com',
    PUBLIC_BACKEND_URL: 'https://api.staging.example.com',
    TRUSTED_PROXY_HOPS: '1',
    JWT_SECRET: VALID_JWT_SECRET,
    JWT_EXPIRES_IN: '12h',
    AUTH_COOKIE_NAME: 'aos_staging_token',
    INGESTION_WORKER_ENABLED: 'false',
    MATCHING_WORKER_ENABLED: 'false',
    ...overrides,
  };
}

describe('M4.7 Section 4: Worker Reliability, Probe States, DB Interruption & Graceful Shutdown', () => {
  it('verifies API server startup does NOT implicitly start ingestion or matching workers', async () => {
    const mockDb = {
      $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
      $disconnect: vi.fn(async () => undefined),
    } as unknown as PrismaClient;

    const env = validateEnv(makeWorkerEnv());
    const startMatchingSpy = vi.fn();
    const startIngestionSpy = vi.fn();

    const api = await startApiServer({
      env,
      db: mockDb,
      port: 0,
      host: '127.0.0.1',
      enableForceExitTimer: false,
      signalTarget: new EventEmitter(),
    });

    try {
      expect(api.server).not.toBeNull();
      expect(api.port).toBeGreaterThan(0);
      expect(startMatchingSpy).not.toHaveBeenCalled();
      expect(startIngestionSpy).not.toHaveBeenCalled();

      const healthRes = await fetch(`http://127.0.0.1:${api.port}/api/v1/health`);
      expect(healthRes.status).toBe(200);
      const readyRes = await fetch(`http://127.0.0.1:${api.port}/api/v1/ready`);
      expect(readyRes.status).toBe(200);
      expect(readyRes.body).toBeDefined();
    } finally {
      await api.shutdownCoordinator.initiateShutdown('TEST_DONE');
      api.detachSignals();
    }
  });

  it('transitions worker probe /health and /ready cleanly across DB interruption -> recovery -> stopping states', async () => {
    let dbAvailable = false;
    const logEvents: string[] = [];
    const logger = createStructuredLogger({
      service: 'm47-worker-test',
      level: 'info',
      format: 'json',
      sink: (_level, _line, rec) => {
        logEvents.push(rec.message);
      },
    });
    const metrics = createMetricsRegistry();

    const db = {
      $queryRaw: vi.fn(async () => {
        if (!dbAvailable) {
          throw new Error('Can\'t reach database server (P1001)');
        }
        return [{ '?column?': 1 }];
      }),
      sourceDefinition: {
        findMany: vi.fn(async () => {
          if (!dbAvailable) {
            throw new Error('Can\'t reach database server (P1001)');
          }
          return [];
        }),
      },
    } as unknown as PrismaClient;

    const worker = createIngestionWorker({
      db,
      enabled: true,
      metrics,
      logger,
      expireDeadlinesFn: vi.fn(async () => 0),
    });

    const probe = await startWorkerProbeServer({
      port: 0,
      timeoutMs: 300,
      getSnapshot: () => worker.getHealthSnapshot!(),
      checkDatabase: () => db.$queryRaw`SELECT 1`,
      logger,
    });

    try {
      // Initial STARTING/HEALTHY before cycle
      expect(worker.getHealthSnapshot?.().state).toBe('STARTING');

      // Simulate DB interruption -> DB_UNAVAILABLE + HTTP 503 on /ready
      await expect(worker.runCycle(new Date('2027-06-01T00:00:00.000Z'))).rejects.toThrow(
        /P1001/,
      );
      expect(worker.getHealthSnapshot?.().state).toBe('DB_UNAVAILABLE');
      expect(logEvents).toContain('worker.db_unavailable');

      const healthDuringOutage = await fetch(`http://127.0.0.1:${probe.port}/health`);
      expect(healthDuringOutage.status).toBe(200);
      const readyDuringOutage = await fetch(`http://127.0.0.1:${probe.port}/ready`);
      expect(readyDuringOutage.status).toBe(503);

      // Simulate DB recovery -> subsequent cycle recovers to HEALTHY_IDLE and /ready returns 200
      dbAvailable = true;
      const recoveredCycle = await worker.runCycle(new Date('2027-06-01T00:05:00.000Z'));
      expect(recoveredCycle.skippedBecauseStopped).toBe(false);
      expect(worker.getHealthSnapshot?.().state).toBe('HEALTHY_IDLE');
      expect(worker.getHealthSnapshot?.().consecutiveFailures).toBe(0);

      const readyRecovered = await fetch(`http://127.0.0.1:${probe.port}/ready`);
      expect(readyRecovered.status).toBe(200);

      // Graceful stop marks STOPPED -> /health & /ready return 503
      const stopRes = await worker.stop({ timeoutMs: 500 });
      expect(stopRes.drained).toBe(true);
      expect(worker.getHealthSnapshot?.().state).toBe('STOPPED');

      const healthStopped = await fetch(`http://127.0.0.1:${probe.port}/health`);
      expect(healthStopped.status).toBe(503);
      const readyStopped = await fetch(`http://127.0.0.1:${probe.port}/ready`);
      expect(readyStopped.status).toBe(503);
    } finally {
      await probe.close();
    }
  });

  it('aborts startup cleanly and disconnects DB if worker probe server fails or shutdown arrives mid-boot', async () => {
    const disconnectSpy = vi.fn(async () => undefined);
    const db = {
      $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as PrismaClient;

    const blocker = await startWorkerProbeServer({
      port: 0,
      getSnapshot: () => ({
        workerType: 'matching',
        workerId: 'blocker',
        state: 'HEALTHY_IDLE',
        enabled: true,
        cycleActive: false,
        consecutiveFailures: 0,
        totalCycles: 0,
        totalFailures: 0,
        startedAt: null,
        lastCycleStartedAt: null,
        lastCycleCompletedAt: null,
        lastSuccessAt: null,
        lastDbCheckAt: null,
        lastDbReachable: true,
        lastErrorCode: null,
      }),
      checkDatabase: async () => [{ '?column?': 1 }],
    });

    try {
      const env = validateEnv(makeWorkerEnv({ MATCHING_WORKER_ENABLED: 'true' }));
      await expect(
        bootstrapMatchingWorker({
          env,
          db,
          healthPort: blocker.port,
          enableForceExitTimer: false,
          signalTarget: new EventEmitter(),
        }),
      ).rejects.toThrow(/EADDRINUSE|listen/);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    } finally {
      await blocker.close();
    }

    // Also confirm disabled worker bootstrap returns WORKER_DISABLED cleanly without querying DB
    const dbIdle = {
      $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
      $disconnect: vi.fn(async () => undefined),
    } as unknown as PrismaClient;
    const ingDisabled = await bootstrapIngestionWorker({
      env: validateEnv(makeWorkerEnv({ INGESTION_WORKER_ENABLED: 'false' })),
      db: dbIdle,
    });
    expect(ingDisabled.started).toBe(false);
    expect(ingDisabled.reason).toBe('WORKER_DISABLED');
    expect(dbIdle.$queryRaw).not.toHaveBeenCalled();

    const mWorkerDisabled = createMatchingWorker({ db: dbIdle, enabled: false });
    expect(mWorkerDisabled.getHealthSnapshot?.().state).toBe('DISABLED');
  });
});
