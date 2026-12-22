import { EventEmitter } from 'node:events';
import http from 'node:http';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { validateEnv } from '../src/config/env.js';
import {
  createShutdownCoordinator,
  resolveShutdownConfig,
  type ShutdownCoordinator,
  ShutdownRejectedError,
} from '../src/config/shutdownCoordinator.js';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, type IngestionFetchLike } from '../src/ingestion/httpClient.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import { recoverAbandonedRunsForSource } from '../src/ingestion/sourceExecutionCoordinator.js';
import type { IngestionHttpClientLike, OpportunitySourceAdapter } from '../src/ingestion/types.js';
import { startApiServer } from '../src/server.js';
import { createIngestionWorker } from '../src/services/ingestionScheduler.service.js';
import { createOrUpdateSourceDefinition, upsertOpportunityFromSource } from '../src/services/opportunity.service.js';
import { bootstrapIngestionWorker } from '../src/worker.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const TEST_JWT_SECRET = 'm3_6_6_4_shutdown_test_jwt_secret_minimum_32_chars';

function makeRawEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PORT: '5001',
    DATABASE_URL: 'postgresql://u:p@ep-mock-001-pooler.us-east-1.aws.neon.tech/neondb',
    NVIDIA_API_KEY: 'nvapi-mock-unit-test',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'http://localhost:3000',
    JWT_SECRET: TEST_JWT_SECRET,
    JWT_EXPIRES_IN: '24h',
    AUTH_COOKIE_NAME: 'aos_token',
    ADMIN_EMAILS: 'admin@example.com',
    INGESTION_WORKER_ENABLED: 'true',
    INGESTION_WORKER_POLL_INTERVAL_MS: '60000',
    INGESTION_WORKER_BATCH_LIMIT: '10',
    INGESTION_WORKER_CONCURRENCY: '2',
    INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS: '900000',
    SHUTDOWN_TIMEOUT_MS: '2000',
    SHUTDOWN_FORCE_EXIT_TIMEOUT_MS: '4000',
    ...overrides,
  };
}

function makeEnvConfig(overrides: Record<string, string> = {}) {
  return validateEnv(makeRawEnv(overrides));
}

function makeNoNetworkHttpClient(): IngestionHttpClientLike {
  const reject = async (): Promise<never> => {
    throw new Error('Network disabled');
  };
  return { fetchText: reject, fetchJson: reject };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MockSignalTarget extends EventEmitter {
  override on(event: 'SIGINT' | 'SIGTERM', listener: () => void) {
    return super.on(event, listener);
  }
  override off(event: 'SIGINT' | 'SIGTERM', listener: () => void) {
    return super.off(event, listener);
  }
}

describe('M3.6.6.4 — Shutdown configuration & shared ShutdownCoordinator', () => {
  it('validates SHUTDOWN_TIMEOUT_MS and SHUTDOWN_FORCE_EXIT_TIMEOUT_MS strictly', () => {
    const defaults = resolveShutdownConfig({}, {});
    expect(defaults.shutdownTimeoutMs).toBe(15_000);
    expect(defaults.forceExitTimeoutMs).toBe(20_000);

    for (const badEnv of [
      { SHUTDOWN_TIMEOUT_MS: '0' },
      { SHUTDOWN_TIMEOUT_MS: '500' },
      { SHUTDOWN_TIMEOUT_MS: 'abc' },
      { SHUTDOWN_TIMEOUT_MS: '5000', SHUTDOWN_FORCE_EXIT_TIMEOUT_MS: '5000' },
      { SHUTDOWN_TIMEOUT_MS: '10000', SHUTDOWN_FORCE_EXIT_TIMEOUT_MS: '8000' },
      { SHUTDOWN_FORCE_EXIT_TIMEOUT_MS: 'bad' },
    ]) {
      expect(() => resolveShutdownConfig({}, badEnv)).toThrow();
      expect(() => validateEnv(makeRawEnv(badEnv))).toThrow();
    }
  });

  it('deduplicates repeated signals, rejects new tracked work, and skips DB disconnect on stuck timeout', async () => {
    const signalTarget = new MockSignalTarget();
    const disconnectSpy = vi.fn(async () => undefined);
    const exitSpy = vi.fn();

    const coordinator = createShutdownCoordinator({
      name: 'test-coord',
      shutdownTimeoutMs: 40,
      forceExitTimeoutMs: 200,
      enableForceExitTimer: false,
      onDisconnectDatabase: disconnectSpy,
      onExit: exitSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const detach = coordinator.attachProcessSignals(signalTarget);

    // Start one stuck operation that ignores AbortSignal
    void coordinator.trackOperation('stuck-tx', () => new Promise(() => undefined));
    expect(coordinator.getActiveCount()).toBe(1);

    // Repeated SIGINT + SIGTERM should only trigger once
    const p1 = coordinator.initiateShutdown('SIGINT');
    signalTarget.emit('SIGINT');
    signalTarget.emit('SIGTERM');
    const p2 = coordinator.initiateShutdown('SIGTERM');

    expect(p1).toBe(p2);
    const result = await p1;

    // Attempting new tracked operation after shutdown fails with 503 ShutdownRejectedError
    await expect(
      coordinator.trackOperation('late-op', async () => 'nope'),
    ).rejects.toBeInstanceOf(ShutdownRejectedError);

    expect(result.timedOut).toBe(true);
    expect(result.drained).toBe(false);
    expect(result.remainingOperations).toEqual(['stuck-tx']);
    // Must NOT disconnect Prisma while 'stuck-tx' is still active
    expect(result.disconnectedDatabase).toBe(false);
    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);

    detach();
  });

  it('bounds hanging intake, fails cleanly on intake error, still aborts signal, and never hangs', async () => {
    const disconnectSpy = vi.fn(async () => undefined);
    const hungIntakeCoordinator = createShutdownCoordinator({
      name: 'hung-intake',
      shutdownTimeoutMs: 35,
      forceExitTimeoutMs: 120,
      enableForceExitTimer: false,
      onStopAcceptingWork: () => new Promise(() => undefined),
      onDisconnectDatabase: disconnectSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const hungResult = await hungIntakeCoordinator.initiateShutdown('SIGTERM');
    expect(hungIntakeCoordinator.signal.aborted).toBe(true);
    expect(hungResult.timedOut).toBe(true);
    expect(hungResult.timedOutPhases).toContain('intake');
    expect(hungResult.drained).toBe(false);
    expect(hungResult.disconnectedDatabase).toBe(false);
    expect(hungResult.exitCode).toBe(1);
    expect(disconnectSpy).not.toHaveBeenCalled();

    const failingIntakeCoordinator = createShutdownCoordinator({
      name: 'failing-intake',
      shutdownTimeoutMs: 100,
      forceExitTimeoutMs: 200,
      enableForceExitTimer: false,
      onStopAcceptingWork: async () => {
        throw new Error('Intake failure');
      },
      onDisconnectDatabase: disconnectSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const failResult = await failingIntakeCoordinator.initiateShutdown('SIGINT');
    expect(failingIntakeCoordinator.signal.aborted).toBe(true);
    expect(failResult.timedOut).toBe(false);
    expect(failResult.failedPhases).toContain('intake');
    expect(failResult.drained).toBe(false);
    expect(failResult.exitCode).toBe(1);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('bounds hanging timeout cleanup and hanging database disconnect accurately without unhandled rejections', async () => {
    const lateRejectCleanup = createDeferred<void>();
    const cleanupCoordinator = createShutdownCoordinator({
      name: 'hung-cleanup',
      shutdownTimeoutMs: 30,
      forceExitTimeoutMs: 100,
      enableForceExitTimer: false,
      onDrain: async () => new Promise(() => undefined),
      onTimeoutCleanup: () => lateRejectCleanup.promise,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const cleanupRes = await cleanupCoordinator.initiateShutdown('SIGTERM');
    expect(cleanupRes.timedOut).toBe(true);
    expect(cleanupRes.drained).toBe(false);
    expect(cleanupRes.timedOutPhases).toContain('drain');
    expect(cleanupRes.timedOutPhases).toContain('timeout-cleanup');
    expect(cleanupRes.exitCode).toBe(1);

    // Late rejection after timeout must be absorbed cleanly without UnhandledRejection
    lateRejectCleanup.reject(new Error('Late cleanup failure'));
    await Promise.resolve();

    const disconnectGate = createDeferred<void>();
    const hungDisconnectCoordinator = createShutdownCoordinator({
      name: 'hung-disconnect',
      shutdownTimeoutMs: 35,
      forceExitTimeoutMs: 120,
      enableForceExitTimer: false,
      onDisconnectDatabase: () => disconnectGate.promise,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const disconnectRes = await hungDisconnectCoordinator.initiateShutdown('SIGTERM');
    expect(disconnectRes.timedOut).toBe(true);
    expect(disconnectRes.drained).toBe(false);
    expect(disconnectRes.disconnectedDatabase).toBe(false);
    expect(disconnectRes.timedOutPhases).toEqual(['disconnect']);
    expect(disconnectRes.exitCode).toBe(1);

    disconnectGate.reject(new Error('Late disconnect error'));
    await Promise.resolve();
  });

  it('shares one consistent shutdown deadline across intake, drain, and disconnect instead of resetting per phase', async () => {
    const intakeGate = createDeferred<void>();
    const drainGate = createDeferred<void>();
    const disconnectSpy = vi.fn(async () => undefined);
    const coordinator = createShutdownCoordinator({
      name: 'shared-deadline',
      shutdownTimeoutMs: 90,
      forceExitTimeoutMs: 300,
      enableForceExitTimer: false,
      onStopAcceptingWork: () => intakeGate.promise,
      onDrain: () => drainGate.promise,
      onDisconnectDatabase: disconnectSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const startMs = Date.now();
    const shutdownPromise = coordinator.initiateShutdown('SIGTERM');

    // Release intake after 55ms so only ~35ms remain for drain (NOT another full 90ms)
    setTimeout(() => {
      intakeGate.resolve();
    }, 55);

    const res = await shutdownPromise;
    const elapsedMs = Date.now() - startMs;

    expect(res.timedOut).toBe(true);
    expect(res.drained).toBe(false);
    expect(res.timedOutPhases).toContain('drain');
    expect(res.exitCode).toBe(1);
    expect(elapsedMs).toBeLessThan(150);

    drainGate.resolve();

    // Also prove intake + disconnect share one single deadline rather than resetting
    const intakeGate2 = createDeferred<void>();
    const disconnectGate2 = createDeferred<void>();
    const coord2 = createShutdownCoordinator({
      name: 'shared-deadline-disconnect',
      shutdownTimeoutMs: 90,
      forceExitTimeoutMs: 300,
      enableForceExitTimer: false,
      onStopAcceptingWork: () => intakeGate2.promise,
      onDisconnectDatabase: () => disconnectGate2.promise,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const start2 = Date.now();
    const p2 = coord2.initiateShutdown('SIGTERM');
    setTimeout(() => intakeGate2.resolve(), 55);
    const res2 = await p2;
    const elapsed2 = Date.now() - start2;

    expect(res2.timedOut).toBe(true);
    expect(res2.drained).toBe(false);
    expect(res2.disconnectedDatabase).toBe(false);
    expect(res2.timedOutPhases).toEqual(['disconnect']);
    expect(res2.exitCode).toBe(1);
    expect(elapsed2).toBeLessThan(150);

    disconnectGate2.resolve();
  });

  it('keeps force-exit watchdog independent from graceful shutdown and cancels watchdog when drained', async () => {
    const forceExitSpy = vi.fn();
    const gracefulCoordinator = createShutdownCoordinator({
      name: 'watchdog-cleared',
      shutdownTimeoutMs: 60,
      forceExitTimeoutMs: 120,
      enableForceExitTimer: true,
      onForceExit: forceExitSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    expect(gracefulCoordinator.config.shutdownTimeoutMs).toBe(60);
    expect(gracefulCoordinator.config.forceExitTimeoutMs).toBe(120);

    const gracefulRes = await gracefulCoordinator.initiateShutdown('SIGINT');
    expect(gracefulRes.drained).toBe(true);
    expect(gracefulRes.exitCode).toBe(0);
    await new Promise((r) => setTimeout(r, 140));
    expect(forceExitSpy).not.toHaveBeenCalled();
  });
});

describe('M3.6.6.4 — Worker shutdown & cancellation safety', () => {
  it('registers signal handlers before initial DB ping/startup and aborts startup race cleanly', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const signalTarget = new MockSignalTarget();
    const exitSpy = vi.fn();
    let releasePing!: () => void;
    const pingGate = new Promise<void>((resolve) => {
      releasePing = resolve;
    });

    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => {
        // Emit SIGTERM while startup DB ping is still awaiting (before worker.start() runs)
        signalTarget.emit('SIGTERM');
        await pingGate;
        return [{ '?column?': 1 }];
      }),
      $disconnect: vi.fn(async () => undefined),
    } as unknown as typeof db;

    const createWorkerSpy = vi.fn();
    const bootPromise = bootstrapIngestionWorker({
      env: makeEnvConfig(),
      db: dbSpy,
      signalTarget,
      enableForceExitTimer: false,
      onExit: exitSpy,
      createWorkerFn: createWorkerSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    releasePing();
    const bootResult = await bootPromise;
    expect(bootResult.started).toBe(false);
    expect(bootResult.reason).toBe('SHUTDOWN_REQUESTED');
    expect(bootResult.shutdownCoordinator.isShuttingDown()).toBe(true);
    expect(createWorkerSpy).not.toHaveBeenCalled();
    expect(dbSpy.$disconnect).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    bootResult.detachSignals();
  });

  it('aborts active HTTP fetch, prevents pending timers/new cycles, marks run FAILED (not SUCCESS), and disconnects Prisma only after drain', async () => {
    const { client: db, getIngestionRuns, getOpportunities } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'worker-abort-src',
        name: 'Worker Abort Src',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'worker-abort-src' },
      },
      db,
    );

    // Pre-existing active opportunity must NOT be falsely marked MISSING on aborted run
    const preOpp = await upsertOpportunityFromSource(
      {
        sourceId: src.id,
        externalId: 'existing-1',
        title: 'Existing Intern',
        organization: 'Acme',
        category: 'INTERNSHIP',
        description: 'Already persisted',
        applicationUrl: 'https://example.com/existing-1',
        skills: [],
      },
      db,
    );
    expect(preOpp.opportunity.status).toBe('OPEN');

    const events: string[] = [];
    let fetchStarted!: () => void;
    const fetchStartedPromise = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });

    const abortableFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      events.push('http:start');
      fetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            events.push('http:aborted');
            const err = new Error('Aborted by shutdown');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    }) as unknown as IngestionFetchLike;

    const httpClient = new IngestionHttpClient({
      fetchImpl: abortableFetch,
      maxRetries: 2,
      rateLimiter: new PerHostRateLimiter({
        defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
        sleep: async () => undefined,
      }),
    });

    const orchestrator = createSourceIngestionOrchestrator({
      db,
      httpClient,
      activeSourceIds: new Set(),
    });

    const signalTarget = new MockSignalTarget();
    const exitSpy = vi.fn();
    const disconnectMock = vi.fn(async () => {
      events.push('prisma:disconnect');
    });

    const dbWithSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ ok: 1 }]),
      $disconnect: disconnectMock,
    } as unknown as typeof db;

    const bootPromise = bootstrapIngestionWorker({
      env: makeEnvConfig({ INGESTION_WORKER_POLL_INTERVAL_MS: '1000' }),
      db: dbWithSpy,
      signalTarget,
      enableForceExitTimer: false,
      onExit: exitSpy,
      createWorkerFn: (workerDeps) =>
        createIngestionWorker({
          ...workerDeps,
          orchestrator,
          httpClient,
          pollIntervalMs: 50,
        }),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await fetchStartedPromise;
    // Trigger duplicate signals while active fetch is running
    signalTarget.emit('SIGINT');
    signalTarget.emit('SIGTERM');

    const boot = await bootPromise;
    await boot.shutdownCoordinator.initiateShutdown('SIGINT');

    expect(events).toEqual(['http:start', 'http:aborted', 'prisma:disconnect']);
    expect(disconnectMock).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    // Worker rejects any subsequent cycle attempts once stopped
    const lateCycle = await boot.worker!.runCycle();
    expect(lateCycle.skippedBecauseStopped).toBe(true);

    // Run is finalized FAILED (EXECUTION_ABORTED), never SUCCESS, and existing record remains ACTIVE
    const runs = getIngestionRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('FAILED');
    expect(runs[0]?.errorCode).toBe('EXECUTION_ABORTED');
    expect(runs[0]?.completedCompletely).toBe(false);
    expect(getOpportunities()).toHaveLength(1);

    // Wait > pollIntervalMs (50ms) to prove timer was cleared and no new cycles run
    await new Promise((r) => setTimeout(r, 80));
    expect(getIngestionRuns()).toHaveLength(1);

    boot.detachSignals();
  });

  it('halts record persistence cleanly when cancelled mid-item loop without reconciling or corrupting committed items', async () => {
    const { client: db, getOpportunities, getIngestionRuns } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'mid-loop-abort',
        name: 'Mid Loop Abort',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'mid-loop-abort' },
      },
      db,
    );

    const abortController = new AbortController();
    let normalizedCount = 0;

    const twoItemAdapter: OpportunitySourceAdapter<{ id: string; title: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return {
          items: [
            { id: 'item-1', title: 'First Intern' },
            { id: 'item-2', title: 'Second Intern' },
          ],
          completedCompletely: true,
          fetchedCount: 2,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => {
        normalizedCount += 1;
        // Abort after first item commits? Wait: normalizeRecord runs before upsert for item-1,
        // so trigger abort right when item-2 starts normalizing (or before item-2 persists).
        if (r.id === 'item-2') {
          abortController.abort(new Error('Shutdown signal mid-loop'));
        }
        return {
          kind: 'opportunity',
          externalId: r.id,
          input: {
            sourceTitle: r.title,
            sourceUrl: `https://example.com/${r.id}`,
            title: r.title,
            organization: 'Acme',
            category: 'INTERNSHIP',
            description: 'Role description',
            applicationUrl: `https://example.com/${r.id}`,
            countryCode: 'IN',
            location: 'Remote',
            workMode: 'REMOTE',
            employmentType: null,
            eligibilityCriteria: null,
            degreeRequirements: [],
            graduationYears: [],
            applicationDeadline: null,
            sourceDeadlineText: null,
            publishedAt: null,
            sourceUpdatedAt: null,
            lastVerifiedAt: null,
            status: 'OPEN',
            explicitClosureEvidence: false,
            explicitReopenEvidence: false,
            skills: [],
            rawPayload: null,
          },
        };
      },
    };

    const summary = await executeSourceAdapter(
      twoItemAdapter,
      {
        id: src.id,
        sourceKey: src.sourceKey,
        name: src.name,
        provider: 'GREENHOUSE',
        baseUrl: null,
        boardUrl: null,
        pollIntervalMinutes: 60,
        config: null,
      },
      { httpClient: makeNoNetworkHttpClient(), signal: abortController.signal },
      { db },
    );

    expect(normalizedCount).toBe(2);
    expect(summary.status).toBe('FAILED');
    expect(summary.errorCode).toBe('EXECUTION_ABORTED');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.markedMissingCount).toBe(0);

    // Only item-1 was persisted before cancellation; item-2 was never persisted
    const opps = getOpportunities();
    expect(opps).toHaveLength(1);
    expect(opps[0]?.title).toBe('First Intern');
    expect(getIngestionRuns()[0]?.status).toBe('FAILED');
  });

  it('leaves hung RUNNING lease recoverable after shutdown timeout without falsely marking SUCCESS or clearing lease', async () => {
    const { client: db, getIngestionRuns } = createInMemoryPrismaMock();
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'hung-worker-src',
        name: 'Hung Worker Src',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'hung-worker-src' },
      },
      db,
    );

    let enteredHungFetch!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredHungFetch = resolve;
    });
    let releaseHungFetch!: () => void;
    const hungReleasePromise = new Promise<void>((resolve) => {
      releaseHungFetch = resolve;
    });

    // Adapter deliberately ignores AbortSignal, simulating a hung call / non-abortable transaction
    const hungAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        enteredHungFetch();
        await hungReleasePromise;
        return { items: [], completedCompletely: true, fetchedCount: 0 };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
    };

    const orchestrator = createSourceIngestionOrchestrator({
      db,
      registry: createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
          reg.provider === 'GREENHOUSE'
            ? { ...reg, adapter: hungAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      ),
      httpClient: makeNoNetworkHttpClient(),
      activeSourceIds: new Set(),
    });

    const disconnectSpy = vi.fn(async () => undefined);
    const exitSpy = vi.fn();
    const signalTarget = new MockSignalTarget();
    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ ok: 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    let capturedCoordinator: ShutdownCoordinator | undefined;
    const bootPromise = bootstrapIngestionWorker({
      env: {
        ...makeEnvConfig(),
        INGESTION_LEASE_DURATION_MS: 200,
        INGESTION_HEARTBEAT_INTERVAL_MS: 50,
      },
      db: dbSpy,
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 40,
      forceExitTimeoutMs: 120,
      onExit: exitSpy,
      createWorkerFn: (workerDeps) => {
        capturedCoordinator = workerDeps.shutdownCoordinator;
        return createIngestionWorker({
          ...workerDeps,
          orchestrator,
          httpClient: makeNoNetworkHttpClient(),
          leaseDurationMs: 200,
          heartbeatIntervalMs: 50,
          shutdownTimeoutMs: 40,
        });
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await enteredPromise;
    signalTarget.emit('SIGTERM');

    const shutdownRes = await capturedCoordinator!.initiateShutdown('SIGTERM');

    expect(shutdownRes.timedOut).toBe(true);
    expect(shutdownRes.exitCode).toBe(1);
    expect(shutdownRes.disconnectedDatabase).toBe(false);
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Hung RUNNING lease was NOT wiped/cleared or falsely finalized
    const runsAfterTimeout = getIngestionRuns();
    expect(runsAfterTimeout).toHaveLength(1);
    expect(runsAfterTimeout[0]?.status).toBe('RUNNING');
    expect(runsAfterTimeout[0]?.leaseToken).toBeTruthy();

    // Wait past the 200ms leaseExpiry -> recoverAbandonedRunsForSource safely recovers it!
    await new Promise((r) => setTimeout(r, 230));
    const recovered = await recoverAbandonedRunsForSource({
      sourceId: src.id,
      db,
      recoveredBy: 'operator-after-crash',
    });
    expect(recovered.recoveredCount).toBe(1);
    expect(recovered.recoveredRuns[0]?.status).toBe('FAILED');
    expect(recovered.recoveredRuns[0]?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');

    releaseHungFetch();
    const boot = await bootPromise;
    boot.detachSignals();
  });

  it('prevents worker creation and disconnects Prisma exactly once when SELECT 1 finishes after shutdown reaches disconnect check', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const signalTarget = new MockSignalTarget();
    const queryStarted = createDeferred<void>();
    const releaseQuery = createDeferred<void>();
    const disconnectDecisionReached = createDeferred<void>();
    const exitSpy = vi.fn();
    const disconnectSpy = vi.fn(async () => undefined);
    const createWorkerSpy = vi.fn();

    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => {
        queryStarted.resolve();
        await releaseQuery.promise;
        return [{ '?column?': 1 }];
      }),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    const bootPromise = bootstrapIngestionWorker({
      env: makeEnvConfig(),
      db: dbSpy,
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 30,
      forceExitTimeoutMs: 120,
      onExit: (code) => {
        exitSpy(code);
        disconnectDecisionReached.resolve();
      },
      createWorkerFn: createWorkerSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await queryStarted.promise;
    signalTarget.emit('SIGTERM');

    // Wait deterministically until shutdown hits the disconnect decision while query is still active
    await disconnectDecisionReached.promise;
    expect(disconnectSpy).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(1);

    // Only now resolve SELECT 1: worker must still not start, and Prisma must disconnect once
    releaseQuery.resolve();
    const bootResult = await bootPromise;

    expect(bootResult.started).toBe(false);
    expect(bootResult.reason).toBe('SHUTDOWN_REQUESTED');
    expect(bootResult.worker).toBeNull();
    expect(createWorkerSpy).not.toHaveBeenCalled();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    bootResult.detachSignals();
  });

  it('reports started: false and does not schedule another cycle when shutdown occurs during initial worker cycle', async () => {
    const { client: db, getIngestionRuns } = createInMemoryPrismaMock();
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'initial-cycle-abort',
        name: 'Initial Cycle Abort',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'initial-cycle-abort' },
      },
      db,
    );

    const cycleEntered = createDeferred<void>();
    const releaseCycle = createDeferred<void>();
    let fetchCalls = 0;

    const slowAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords(_src, ctx) {
        fetchCalls += 1;
        cycleEntered.resolve();
        await releaseCycle.promise;
        expect(ctx.signal?.aborted).toBe(true);
        return { items: [], completedCompletely: true, fetchedCount: 0 };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
    };

    const orchestrator = createSourceIngestionOrchestrator({
      db,
      registry: createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
          reg.provider === 'GREENHOUSE'
            ? { ...reg, adapter: slowAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      ),
      httpClient: makeNoNetworkHttpClient(),
      activeSourceIds: new Set(),
    });

    const signalTarget = new MockSignalTarget();
    const disconnectSpy = vi.fn(async () => undefined);
    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ ok: 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    const bootPromise = bootstrapIngestionWorker({
      env: makeEnvConfig({ INGESTION_WORKER_POLL_INTERVAL_MS: '1000' }),
      db: dbSpy,
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 500,
      forceExitTimeoutMs: 1000,
      createWorkerFn: (workerDeps) =>
        createIngestionWorker({
          ...workerDeps,
          orchestrator,
          httpClient: makeNoNetworkHttpClient(),
          pollIntervalMs: 30,
        }),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await cycleEntered.promise;
    signalTarget.emit('SIGTERM');
    releaseCycle.resolve();

    const bootResult = await bootPromise;
    expect(bootResult.started).toBe(false);
    expect(bootResult.reason).toBe('SHUTDOWN_REQUESTED');
    expect(bootResult.worker?.isRunning()).toBe(false);
    expect(bootResult.worker?.isStopping()).toBe(true);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    // Wait beyond pollIntervalMs (30ms) to verify no follow-up cycle was scheduled
    await new Promise((r) => setTimeout(r, 60));
    expect(fetchCalls).toBe(1);
    expect(getIngestionRuns()).toHaveLength(1);
    expect(getIngestionRuns()[0]?.status).toBe('FAILED');
    expect(getIngestionRuns()[0]?.errorCode).toBe('EXECUTION_ABORTED');

    bootResult.detachSignals();
  });

  it('handles zero, negative, positive, and repeated worker.stop() timeouts accurately', async () => {
    const setupWorkerWithDeferredCycle = async () => {
      const { client: db } = createInMemoryPrismaMock();
      await createOrUpdateSourceDefinition(
        {
          sourceKey: 'stop-timeout-src',
          name: 'Stop Timeout Src',
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: 'stop-timeout-src' },
        },
        db,
      );

      const cycleEntered = createDeferred<void>();
      const releaseCycle = createDeferred<void>();

      const gatedAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          cycleEntered.resolve();
          await releaseCycle.promise;
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const orchestrator = createSourceIngestionOrchestrator({
        db,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: gatedAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: makeNoNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const worker = createIngestionWorker({
        db,
        enabled: true,
        orchestrator,
        httpClient: makeNoNetworkHttpClient(),
        shutdownTimeoutMs: 1000,
      });

      const cyclePromise = worker.runCycle();
      await cycleEntered.promise;
      return { worker, cyclePromise, releaseCycle };
    };

    // 1. Zero timeout returns immediately without awaiting hung cycle
    {
      const { worker, cyclePromise, releaseCycle } = await setupWorkerWithDeferredCycle();
      const startMs = Date.now();
      const resZero = await worker.stop({ timeoutMs: 0 });
      const elapsedMs = Date.now() - startMs;

      expect(resZero).toEqual({ drained: false, timedOut: true });
      expect(elapsedMs).toBeLessThan(100);
      expect(worker.isCycleActive()).toBe(true);

      releaseCycle.resolve();
      await cyclePromise;
    }

    // 2. Negative timeout returns immediately without awaiting hung cycle
    {
      const { worker, cyclePromise, releaseCycle } = await setupWorkerWithDeferredCycle();
      const startMs = Date.now();
      const resNeg = await worker.stop({ timeoutMs: -15 });
      const elapsedMs = Date.now() - startMs;

      expect(resNeg).toEqual({ drained: false, timedOut: true });
      expect(elapsedMs).toBeLessThan(100);
      expect(worker.isCycleActive()).toBe(true);

      releaseCycle.resolve();
      await cyclePromise;
    }

    // 3. Positive timeout where cycle drains within budget
    {
      const { worker, cyclePromise, releaseCycle } = await setupWorkerWithDeferredCycle();
      const stopPromise = worker.stop({ timeoutMs: 250 });
      releaseCycle.resolve();
      const resDrained = await stopPromise;

      expect(resDrained).toEqual({ drained: true, timedOut: false });
      await cyclePromise;
    }

    // 4. Positive timeout where cycle exceeds deadline + 5. Repeated stop calls share stopPromise
    {
      const { worker, cyclePromise, releaseCycle } = await setupWorkerWithDeferredCycle();
      const p1 = worker.stop({ timeoutMs: 30 });
      const p2 = worker.stop({ timeoutMs: 30 });
      expect(p1).toBe(p2);

      const resTimeout = await p1;
      expect(resTimeout).toEqual({ drained: false, timedOut: true });

      releaseCycle.resolve();
      await cyclePromise;
    }
  });
});

describe('M3.6.6.4 — API Server shutdown, HTTP/keep-alive drain, and admin retry coordination', () => {
  it('drains active HTTP requests & idle keep-alive sockets, tracks/aborts active admin retries, rejects late requests/retries, and disconnects Prisma safely', async () => {
    const { client: db, getIngestionRuns } = createInMemoryPrismaMock();

    // Set up clean admin user + failing/slow source
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'api-retry-abort',
        name: 'API Retry Abort',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'api-retry-abort' },
      },
      db,
    );
    await db.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 55_000),
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    let enteredRetryFetch!: () => void;
    const enteredRetryPromise = new Promise<void>((resolve) => {
      enteredRetryFetch = resolve;
    });

    const abortableFetch = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      enteredRetryFetch();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted retry fetch');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    }) as unknown as IngestionFetchLike;

    const httpClient = new IngestionHttpClient({
      fetchImpl: abortableFetch,
      maxRetries: 0,
      rateLimiter: new PerHostRateLimiter({
        defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
        sleep: async () => undefined,
      }),
    });

    const orchestrator = createSourceIngestionOrchestrator({
      db,
      httpClient,
      activeSourceIds: new Set(),
    });

    const disconnectSpy = vi.fn(async () => undefined);
    const exitSpy = vi.fn();
    const signalTarget = new MockSignalTarget();
    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ ok: 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    const started = await startApiServer({
      env: makeEnvConfig(),
      db: dbSpy,
      port: 0,
      host: '127.0.0.1',
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 2000,
      forceExitTimeoutMs: 4000,
      onExit: exitSpy,
      appOptions: {
        ingestionOrchestrator: orchestrator,
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const baseUrl = `http://127.0.0.1:${started.port}`;

    // Register admin user and establish an idle keep-alive agent socket
    const keepAliveAgent = new http.Agent({ keepAlive: true });
    const regRes = await request(baseUrl)
      .post('/api/v1/auth/register')
      .set('Origin', 'http://localhost:3000')
      .send({ email: 'admin@example.com', password: 'Password123', fullName: 'Admin' });
    expect(regRes.status).toBe(201);
    const cookieHeader = String(regRes.headers['set-cookie']?.[0]).split(';')[0]!;

    // Exercise an idle keep-alive GET request first so an idle socket remains in Node's HTTP pool
    const idleHealthStatus = await new Promise<number>((resolve, reject) => {
      const req = http.get(`${baseUrl}/api/v1/health`, { agent: keepAliveAgent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
    });
    expect(idleHealthStatus).toBe(200);

    // Start active admin retry request
    const retryPromise = fetch(`${baseUrl}/api/v1/admin/ingestion/sources/${src.id}/retry`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });

    await enteredRetryPromise;
    expect(started.shutdownCoordinator.getActiveCount()).toBe(1);
    expect(started.shutdownCoordinator.getActiveOperations()).toEqual([`admin-retry:${src.id}`]);

    // Trigger repeated signals while admin retry & idle keep-alive socket are present
    signalTarget.emit('SIGINT');
    signalTarget.emit('SIGTERM');

    // Late requests & late admin retries are rejected with 503 SERVER_SHUTTING_DOWN
    // while retaining Helmet security headers and CORS headers for allowed origins
    const lateHealth = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'http://localhost:3000' },
    }).catch((err) => err);
    if (lateHealth instanceof Response) {
      expect(lateHealth.status).toBe(503);
      expect(lateHealth.headers.get('connection')).toBe('close');
      expect(lateHealth.headers.get('x-content-type-options')).toBe('nosniff');
      expect(lateHealth.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
      expect(lateHealth.headers.get('access-control-allow-credentials')).toBe('true');
      const lateBody = (await lateHealth.json()) as { error?: { code?: string } };
      expect(lateBody.error?.code).toBe('SERVER_SHUTTING_DOWN');
    }

    const lateRetry = await fetch(`${baseUrl}/api/v1/admin/ingestion/sources/${src.id}/retry`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: '{}',
    }).catch((err) => err);
    if (lateRetry instanceof Response) {
      expect(lateRetry.status).toBe(503);
      expect(lateRetry.headers.get('connection')).toBe('close');
      expect(lateRetry.headers.get('x-content-type-options')).toBe('nosniff');
      expect(lateRetry.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
      expect(lateRetry.headers.get('access-control-allow-credentials')).toBe('true');
    }

    // Active aborted retry must NOT claim 200 SUCCESS; outcome reports FAILED / EXECUTION_ABORTED
    const activeRetryRes = await retryPromise;
    const retryJson = (await activeRetryRes.json()) as {
      data?: { outcome?: { status: string; errorCode: string | null } };
    };
    expect(retryJson.data?.outcome?.status).toBe('FAILED');
    expect(retryJson.data?.outcome?.errorCode).toBe('EXECUTION_ABORTED');

    // Shutdown finishes cleanly even with keepAliveAgent still holding process-side sockets,
    // because server.closeIdleConnections() closed idle sockets cleanly
    const shutdownRes = await started.shutdownCoordinator.initiateShutdown('SIGINT');
    keepAliveAgent.destroy();

    expect(shutdownRes.drained).toBe(true);
    expect(shutdownRes.timedOut).toBe(false);
    expect(shutdownRes.disconnectedDatabase).toBe(true);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    // Retry created 1 aborted run (marked FAILED EXECUTION_ABORTED), 0 stale RUNNING runs
    const runs = getIngestionRuns();
    expect(runs.filter((r) => r.status === 'RUNNING')).toHaveLength(0);

    started.detachSignals();
  });

  it('returns 503 SERVER_SHUTTING_DOWN with security, CORS, and Connection: close headers during shutdown', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const coordinator = createShutdownCoordinator({
      name: 'http-middleware-503',
      shutdownTimeoutMs: 100,
      forceExitTimeoutMs: 250,
      enableForceExitTimer: false,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const app = createApp({
      db,
      frontendUrl: 'http://localhost:3000',
      nodeEnv: 'test',
      jwtSecret: TEST_JWT_SECRET,
      shutdownCoordinator: coordinator,
    });

    // Begin shutting down before dispatching requests through Express
    const shutdownPromise = coordinator.initiateShutdown('SIGTERM');

    const healthRes = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'http://localhost:3000');

    expect(healthRes.status).toBe(503);
    expect(healthRes.headers.connection).toBe('close');
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(healthRes.headers['access-control-allow-credentials']).toBe('true');
    expect(healthRes.body).toEqual({
      success: false,
      error: {
        code: 'SERVER_SHUTTING_DOWN',
        message: 'Server is shutting down and not accepting new requests.',
      },
    });

    const disallowedOriginRes = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example.com');

    expect(disallowedOriginRes.status).toBe(503);
    expect(disallowedOriginRes.headers.connection).toBe('close');
    expect(disallowedOriginRes.headers['x-content-type-options']).toBe('nosniff');
    expect(disallowedOriginRes.headers['access-control-allow-origin']).toBeUndefined();

    await shutdownPromise;
  });

  it('rejects new admin retries with 503 during shutdown even when invoked directly on controller and handles timeout safely', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const disconnectSpy = vi.fn(async () => undefined);
    const exitSpy = vi.fn();
    const signalTarget = new MockSignalTarget();
    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ ok: 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    let releaseBlockedHandler!: () => void;
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlockedHandler = resolve;
    });

    const slowObsService = {
      getSourceHealth: vi.fn(),
      listSourcesHealthOverview: vi.fn(),
      detectStaleIngestionRuns: vi.fn(),
      retrySourceIngestion: vi.fn(async () => {
        await blockedGate;
        return { retriedFromRunId: 'x', previousStatus: 'FAILED', outcome: {} as never };
      }),
    };

    const started = await startApiServer({
      env: makeEnvConfig(),
      db: dbSpy,
      port: 0,
      host: '127.0.0.1',
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 50,
      forceExitTimeoutMs: 200,
      onExit: exitSpy,
      appOptions: {
        ingestionObservabilityService: slowObsService as never,
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const baseUrl = `http://127.0.0.1:${started.port}`;
    const regRes = await request(baseUrl)
      .post('/api/v1/auth/register')
      .set('Origin', 'http://localhost:3000')
      .send({ email: 'admin@example.com', password: 'Password123' });
    const cookieHeader = String(regRes.headers['set-cookie']?.[0]).split(';')[0]!;

    // Trigger a hung admin retry that ignores AbortSignal
    const hungReqPromise = fetch(`${baseUrl}/api/v1/admin/ingestion/sources/src1/retry`, {
      method: 'POST',
      headers: {
        Origin: 'http://localhost:3000',
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: '{}',
    }).catch(() => null);

    await new Promise((r) => setTimeout(r, 15));
    expect(started.shutdownCoordinator.getActiveCount()).toBe(1);

    const shutdownResult = await started.shutdownCoordinator.initiateShutdown('SIGTERM');
    expect(shutdownResult.timedOut).toBe(true);
    expect(shutdownResult.exitCode).toBe(1);
    expect(shutdownResult.disconnectedDatabase).toBe(false);
    expect(disconnectSpy).not.toHaveBeenCalled();

    releaseBlockedHandler();
    await hungReqPromise;
    started.detachSignals();
  });

  it('aborts API startup cleanly without starting listener or leaking Prisma when SIGTERM arrives during readiness query', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const signalTarget = new MockSignalTarget();
    const queryStarted = createDeferred<void>();
    const releaseQuery = createDeferred<void>();
    const disconnectDecisionReached = createDeferred<void>();
    const disconnectSpy = vi.fn(async () => undefined);
    const listenSpy = vi.fn();

    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => {
        queryStarted.resolve();
        await releaseQuery.promise;
        return [{ '?column?': 1 }];
      }),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    const startPromise = startApiServer({
      env: makeEnvConfig(),
      db: dbSpy,
      port: 0,
      host: '127.0.0.1',
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 30,
      forceExitTimeoutMs: 120,
      onExit: () => disconnectDecisionReached.resolve(),
      listenFn: listenSpy,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await queryStarted.promise;
    signalTarget.emit('SIGTERM');

    await disconnectDecisionReached.promise;
    expect(disconnectSpy).not.toHaveBeenCalled();

    releaseQuery.resolve();
    const started = await startPromise;

    expect(started.server).toBeNull();
    expect(started.port).toBeNull();
    expect(listenSpy).not.toHaveBeenCalled();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    started.detachSignals();
  });

  it('closes listener and disconnects Prisma without leak when SIGTERM arrives while app.listen is pending', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const signalTarget = new MockSignalTarget();
    const listenStarted = createDeferred<void>();
    const releaseListen = createDeferred<void>();
    const disconnectDecisionReached = createDeferred<void>();
    const disconnectSpy = vi.fn(async () => undefined);
    let createdServer: http.Server | null = null;

    const dbSpy = {
      ...db,
      $queryRaw: vi.fn(async () => [{ '?column?': 1 }]),
      $disconnect: disconnectSpy,
    } as unknown as typeof db;

    const startPromise = startApiServer({
      env: makeEnvConfig(),
      db: dbSpy,
      port: 0,
      host: '127.0.0.1',
      signalTarget,
      enableForceExitTimer: false,
      shutdownTimeoutMs: 30,
      forceExitTimeoutMs: 120,
      onExit: () => disconnectDecisionReached.resolve(),
      listenFn: async (app, port, host) => {
        listenStarted.resolve();
        await releaseListen.promise;
        return await new Promise<http.Server>((resolve, reject) => {
          const srv = host
            ? app.listen(port, host, () => resolve(srv))
            : app.listen(port, () => resolve(srv));
          createdServer = srv;
          srv.once('error', reject);
        });
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    await listenStarted.promise;
    signalTarget.emit('SIGTERM');

    // Allow shutdown to reach its post-timeout disconnect check while app.listen is still pending
    await disconnectDecisionReached.promise;
    expect(disconnectSpy).not.toHaveBeenCalled();

    // Release listener creation after shutdown already ran
    releaseListen.resolve();
    const started = await startPromise;

    expect(createdServer).not.toBeNull();
    expect(createdServer!.listening).toBe(false);
    expect(started.port).toBeNull();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);

    started.detachSignals();
  });
});
