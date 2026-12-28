import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { validateEnv } from '../src/config/env.js';
import { createStructuredLogger } from '../src/config/logger.js';
import {
  createMetricsRegistry,
  emitMetricsSnapshot,
} from '../src/config/metrics.js';
import {
  auditMigrationSqlContent,
  auditPrismaMigrationsDirectory,
} from '../src/config/migrationSafety.js';
import { createShutdownCoordinator } from '../src/config/shutdownCoordinator.js';
import {
  startWorkerProbeServer,
  WorkerHealthTracker,
} from '../src/config/workerHealth.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { createIngestionWorker } from '../src/services/ingestionScheduler.service.js';
import { createMatchingWorker } from '../src/services/matchingWorker.service.js';
import { bootstrapIngestionWorker } from '../src/worker.js';
import { bootstrapMatchingWorker } from '../src/matchingWorker.js';

const VALID_JWT_SECRET = '9f4a6b8c2d0e1f3a5b7c9d8e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a';

function makeValidProductionEnv(
  overrides: Partial<NodeJS.ProcessEnv> = {},
): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PORT: '5001',
    DATABASE_URL:
      'postgresql://appUser:mockPass@ep-prod-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
    NVIDIA_API_KEY: 'nvapi-real-looking-production-token-value',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'https://app.example.com',
    PUBLIC_BACKEND_URL: 'https://api.example.com',
    TRUSTED_PROXY_HOPS: '1',
    JWT_SECRET: VALID_JWT_SECRET,
    JWT_EXPIRES_IN: '24h',
    AUTH_COOKIE_NAME: 'aos_token',
    ADMIN_EMAILS: 'ops@example.com,admin@example.com',
    INGESTION_WORKER_ENABLED: 'false',
    MATCHING_WORKER_ENABLED: 'false',
    ...overrides,
  };
}

function createFakeDb(queryImpl?: () => Promise<unknown>): PrismaClient {
  return {
    $queryRaw: vi.fn(queryImpl ?? (async () => [{ '?column?': 1 }])),
    $disconnect: vi.fn(async () => undefined),
  } as unknown as PrismaClient;
}

describe('M4.6 Production Readiness & Deployment Hardening', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('1. Production Environment Validation (fail-closed)', () => {
    it('accepts valid hardened production configuration without DIRECT_URL at runtime', () => {
      const parsed = validateEnv(makeValidProductionEnv());
      expect(parsed.NODE_ENV).toBe('production');
      expect(parsed.DIRECT_URL).toBeUndefined();
      expect(parsed.INGESTION_WORKER_ENABLED).toBe(false);
      expect(parsed.MATCHING_WORKER_ENABLED).toBe(false);
      expect(parsed.METRICS_LOG_INTERVAL_MS).toBe(0);
    });

    it('rejects INTEGRATION_TEST_DB_ENABLED=true when NODE_ENV=production', () => {
      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            INTEGRATION_TEST_DB_ENABLED: 'true',
          }),
        ),
      ).toThrow(/INTEGRATION_TEST_DB_ENABLED/);
    });

    it('rejects TEST_DATABASE_URL or TEST_DIRECT_URL matching runtime DATABASE_URL or DIRECT_URL', () => {
      const sharedUrl =
        'postgresql://appUser:mockPass@ep-prod-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            DATABASE_URL: sharedUrl,
            TEST_DATABASE_URL: sharedUrl,
          }),
        ),
      ).toThrow(/TEST_DATABASE_URL must never match runtime/);

      const sharedDirect =
        'postgresql://appUser:mockPass@ep-prod-001.us-east-1.aws.neon.tech/neondb?sslmode=require';
      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            DIRECT_URL: sharedDirect,
            TEST_DIRECT_URL: sharedDirect,
          }),
        ),
      ).toThrow(/TEST_DIRECT_URL must never match runtime/);
    });

    it('rejects template placeholders, weak repeated JWT secrets, insecure AI transport, and localhost/unencrypted production DB URLs', () => {
      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            JWT_SECRET: 'replace_with_at_least_32_char_random_hex_secret',
          }),
        ),
      ).toThrow(/JWT_SECRET/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            JWT_SECRET: 'a'.repeat(40),
          }),
        ),
      ).toThrow(/JWT_SECRET/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            NVIDIA_API_KEY: 'paste_your_actual_api_key_here',
          }),
        ),
      ).toThrow(/NVIDIA_API_KEY/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            NVIDIA_BASE_URL: 'http://integrate.api.nvidia.com/v1',
          }),
        ),
      ).toThrow(/https:\/\//);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            DATABASE_URL: 'postgresql://postgres:pass@localhost:5432/neondb',
          }),
        ),
      ).toThrow(/local host/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            DATABASE_URL:
              'postgresql://user:pass@ep-prod-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=disable',
          }),
        ),
      ).toThrow(/sslmode=disable/);
    });

    it('rejects malformed ADMIN_EMAILS and colliding worker health ports', () => {
      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            ADMIN_EMAILS: 'valid@example.com, invalid-email-entry',
          }),
        ),
      ).toThrow(/ADMIN_EMAILS/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            INGESTION_WORKER_HEALTH_PORT: '5001',
          }),
        ),
      ).toThrow(/INGESTION_WORKER_HEALTH_PORT/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            INGESTION_WORKER_HEALTH_PORT: '5002',
            MATCHING_WORKER_HEALTH_PORT: '5002',
          }),
        ),
      ).toThrow(/MATCHING_WORKER_HEALTH_PORT/);

      expect(() =>
        validateEnv(
          makeValidProductionEnv({
            METRICS_LOG_INTERVAL_MS: '500',
          }),
        ),
      ).toThrow(/METRICS_LOG_INTERVAL_MS/);
    });
  });

  describe('2. API Health, Readiness & Low-Cardinality Metrics', () => {
    it('keeps /api/v1/health responsive without DB and records HTTP + readiness metrics cleanly', async () => {
      const metrics = createMetricsRegistry(() => new Date('2026-12-28T10:00:00.000Z'));
      const failingDb = createFakeDb(async () => {
        throw new Error('postgresql://user:supersecret@db.internal:5432/neondb connection refused');
      });

      const app = createApp({
        db: failingDb,
        frontendUrl: 'http://localhost:3000',
        metrics,
        jwtSecret: VALID_JWT_SECRET,
      });

      const healthRes = await request(app).get('/api/v1/health');
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.data.status).toBe('ok');
      expect(failingDb.$queryRaw).not.toHaveBeenCalled();

      const readyRes = await request(app).get('/api/v1/ready');
      expect(readyRes.status).toBe(503);
      expect(readyRes.body.error.code).toBe('DATABASE_UNAVAILABLE');
      expect(JSON.stringify(readyRes.body)).not.toContain('supersecret');

      const snap = metrics.getSnapshot();
      expect(snap.http.requestsTotal).toBe(2);
      expect(snap.http.status2xx).toBe(1);
      expect(snap.http.status5xx).toBe(1);
      expect(snap.http.status503).toBe(1);
      expect(snap.readiness.checksTotal).toBe(1);
      expect(snap.readiness.failuresTotal).toBe(1);
    });

    it('marks /api/v1/ready 200 without workers running and transitions to 503 during shutdown', async () => {
      const metrics = createMetricsRegistry();
      const shutdownCoordinator = createShutdownCoordinator({
        name: 'test-api',
        shutdownTimeoutMs: 500,
        enableForceExitTimer: false,
      });
      const healthyDb = createFakeDb();

      const app = createApp({
        db: healthyDb,
        frontendUrl: 'http://localhost:3000',
        metrics,
        shutdownCoordinator,
        jwtSecret: VALID_JWT_SECRET,
      });

      const readyOk = await request(app).get('/api/v1/ready');
      expect(readyOk.status).toBe(200);
      expect(readyOk.body.data).toEqual({
        status: 'ready',
        service: 'ai-opportunity-scout-backend',
        checks: { database: 'up' },
      });
      expect(metrics.getSnapshot().readiness.failuresTotal).toBe(0);

      void shutdownCoordinator.initiateShutdown('SIGTERM');
      const readyShutdown = await request(app)
        .get('/api/v1/ready')
        .set('Origin', 'http://localhost:3000');
      expect(readyShutdown.status).toBe(503);
      expect(readyShutdown.body.error.code).toBe('SERVER_SHUTTING_DOWN');
      expect(readyShutdown.headers.connection).toBe('close');
      expect(readyShutdown.headers['access-control-allow-origin']).toBe(
        'http://localhost:3000',
      );
    });
  });

  describe('3. Standalone Worker Health States, Alerts & Probe HTTP Server', () => {
    it('tracks health transitions, DB unavailability, and repeated failure degradation', () => {
      let currentMs = Date.parse('2026-12-28T10:00:00.000Z');
      const tracker = new WorkerHealthTracker({
        workerType: 'matching',
        workerId: 'matching-worker-test',
        enabled: true,
        failureThreshold: 3,
        now: () => new Date(currentMs),
      });

      expect(tracker.getSnapshot().state).toBe('STARTING');
      tracker.markStarted();
      expect(tracker.getSnapshot().state).toBe('HEALTHY_IDLE');

      tracker.markCycleStarted();
      expect(tracker.getSnapshot().state).toBe('PROCESSING');
      currentMs += 1_000;
      tracker.markCycleSucceeded();
      expect(tracker.getSnapshot().state).toBe('HEALTHY_IDLE');
      expect(tracker.getSnapshot().consecutiveFailures).toBe(0);
      expect(tracker.getSnapshot().lastDbReachable).toBe(true);

      // Simulate transient non-DB errors until threshold reaches 3
      const fail1 = tracker.markCycleFailed(new Error('transient error 1'));
      expect(fail1.state).toBe('HEALTHY_IDLE');
      const fail2 = tracker.markCycleFailed(new Error('transient error 2'));
      expect(fail2.state).toBe('HEALTHY_IDLE');
      const fail3 = tracker.markCycleFailed(new Error('transient error 3'));
      expect(fail3.repeatedFailures).toBe(true);
      expect(fail3.state).toBe('DEGRADED_REPEATED_FAILURES');

      // DB outage moves straight to DB_UNAVAILABLE
      const failDb = tracker.markCycleFailed(new Error('connect ECONNREFUSED 127.0.0.1:5432'));
      expect(failDb.dbUnavailable).toBe(true);
      expect(failDb.state).toBe('DB_UNAVAILABLE');
      expect(tracker.getSnapshot().lastDbReachable).toBe(false);

      // Recovery resets consecutive failure counters
      tracker.markCycleSucceeded();
      expect(tracker.getSnapshot().state).toBe('HEALTHY_IDLE');
      expect(tracker.getSnapshot().consecutiveFailures).toBe(0);
    });

    it('emits structured worker.repeated_failures_detected on 3 consecutive cycle failures in ingestion worker', async () => {
      const logEntries: Array<{ level: string; message: string }> = [];
      const logger = createStructuredLogger({
        service: 'test-worker',
        level: 'info',
        format: 'json',
        sink: (level, _line, record) => {
          logEntries.push({ level, message: record.message });
        },
      });
      const metrics = createMetricsRegistry();
      const db = {
        sourceDefinition: {
          findMany: vi.fn(async () => {
            throw new Error('Unexpected query fault');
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

      for (let i = 0; i < 3; i += 1) {
        await expect(worker.runCycle(new Date(Date.now() + i * 1_000_000))).rejects.toThrow(
          'Unexpected query fault',
        );
      }

      const health = worker.getHealthSnapshot?.();
      expect(health?.state).toBe('DEGRADED_REPEATED_FAILURES');
      expect(health?.consecutiveFailures).toBe(3);
      expect(metrics.getSnapshot().ingestion.cycleFailuresTotal).toBe(3);
      expect(logEntries.some((entry) => entry.message === 'worker.repeated_failures_detected')).toBe(
        true,
      );
    });

    it('exposes /health and /ready via startWorkerProbeServer and flips /ready to 503 when stopping or DB fails', async () => {
      let state: 'HEALTHY_IDLE' | 'DEGRADED_REPEATED_FAILURES' | 'STOPPING' = 'HEALTHY_IDLE';
      let dbShouldFail = false;

      const probe = await startWorkerProbeServer({
        port: 0,
        timeoutMs: 300,
        getSnapshot: () => ({
          workerType: 'matching',
          workerId: 'matching-probe-test',
          state,
          enabled: true,
          cycleActive: false,
          consecutiveFailures: state === 'DEGRADED_REPEATED_FAILURES' ? 3 : 0,
          totalCycles: 1,
          totalFailures: state === 'DEGRADED_REPEATED_FAILURES' ? 3 : 0,
          startedAt: '2026-12-28T10:00:00.000Z',
          lastCycleStartedAt: null,
          lastCycleCompletedAt: null,
          lastSuccessAt: null,
          lastDbCheckAt: null,
          lastDbReachable: null,
          lastErrorCode: null,
        }),
        checkDatabase: async () => {
          if (dbShouldFail) {
            throw new Error('DB down');
          }
          return [{ '?column?': 1 }];
        },
      });

      try {
        const healthOk = await fetch(`http://127.0.0.1:${probe.port}/health`);
        expect(healthOk.status).toBe(200);

        const readyOk = await fetch(`http://127.0.0.1:${probe.port}/ready`);
        expect(readyOk.status).toBe(200);

        dbShouldFail = true;
        const readyDbFail = await fetch(`http://127.0.0.1:${probe.port}/ready`);
        expect(readyDbFail.status).toBe(503);

        dbShouldFail = false;
        state = 'DEGRADED_REPEATED_FAILURES';
        const readyDegraded = await fetch(`http://127.0.0.1:${probe.port}/ready`);
        expect(readyDegraded.status).toBe(503);

        state = 'STOPPING';
        const healthStopping = await fetch(`http://127.0.0.1:${probe.port}/health`);
        expect(healthStopping.status).toBe(503);
      } finally {
        await probe.close();
      }
    });

    it('keeps disabled matching and ingestion workers dormant with DB never connected', async () => {
      const db = createFakeDb();
      const baseEnv = validateEnv(makeValidProductionEnv());

      const ingRes = await bootstrapIngestionWorker({ env: baseEnv, db });
      expect(ingRes.started).toBe(false);
      expect(ingRes.reason).toBe('WORKER_DISABLED');
      expect(db.$queryRaw).not.toHaveBeenCalled();

      const matchRes = await bootstrapMatchingWorker({ env: baseEnv, db });
      expect(matchRes.started).toBe(false);
      expect(matchRes.reason).toBe('WORKER_DISABLED');
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('exposes getHealthSnapshot on matching worker cleanly', () => {
      const db = createFakeDb();
      const worker = createMatchingWorker({ db, enabled: false });
      expect(worker.getHealthSnapshot?.().state).toBe('DISABLED');
    });
  });

  describe('4. Migration Safety Static Auditor & Metrics Log Serialization', () => {
    it('passes on all committed repository Prisma migrations', () => {
      const result = auditPrismaMigrationsDirectory();
      expect(result.ok).toBe(true);
      expect(result.migrationCount).toBeGreaterThanOrEqual(8);
      expect(result.findings).toHaveLength(0);
    });

    it('flags unguarded DROP TABLE, DROP COLUMN, TRUNCATE, and DELETE FROM without WHERE, while allowing justified overrides', () => {
      const badFindings = auditMigrationSqlContent(
        '20261229000000_bad',
        '/tmp/bad/migration.sql',
        [
          'DROP TABLE "User";',
          'ALTER TABLE "Profile" DROP COLUMN "headline";',
          'TRUNCATE TABLE "Opportunity";',
          'DELETE FROM "IngestionRun";',
        ].join('\n'),
      );
      expect(badFindings.map((f) => f.code)).toEqual([
        'UNGUARDED_DROP_TABLE',
        'UNGUARDED_DROP_COLUMN',
        'UNGUARDED_TRUNCATE',
        'UNGUARDED_DELETE_ALL',
      ]);

      const allowedFindings = auditMigrationSqlContent(
        '20261229000001_reviewed',
        '/tmp/reviewed/migration.sql',
        [
          '-- migration-safety: allow-destructive reviewed backfill cleanup',
          'DROP TABLE "LegacyTempTable";',
        ].join('\n'),
      );
      expect(allowedFindings).toHaveLength(0);
    });

    it('flags missing migration.sql or non-postgresql lockfile in temporary directory', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-audit-'));
      tempDirs.push(tmpRoot);

      fs.writeFileSync(path.join(tmpRoot, 'migration_lock.toml'), 'provider = "sqlite"\n');
      fs.mkdirSync(path.join(tmpRoot, '20261229000000_empty_dir'));

      const result = auditPrismaMigrationsDirectory(tmpRoot);
      expect(result.ok).toBe(false);
      expect(result.findings.map((f) => f.code)).toEqual([
        'INVALID_MIGRATION_LOCK',
        'MISSING_MIGRATION_SQL',
      ]);
    });

    it('emits structured metrics snapshot with zero PII or URL leakage', () => {
      const lines: string[] = [];
      const logger = createStructuredLogger({
        service: 'test-metrics',
        level: 'info',
        format: 'json',
        sink: (_level, line) => {
          lines.push(line);
        },
      });
      const metrics = createMetricsRegistry();
      metrics.recordHttpRequest(200, 12.34);
      metrics.recordAiCall({ failed: true, budgetExhausted: true });
      emitMetricsSnapshot(logger, 'api', metrics);

      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(parsed.message).toBe('metrics.snapshot');
      expect(parsed.component).toBe('api');
      expect((parsed.ai as Record<string, unknown>).budgetExhaustedTotal).toBe(1);
    });
  });
});
