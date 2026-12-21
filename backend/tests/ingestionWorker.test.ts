import { describe, expect, it, vi } from 'vitest';
import { validateEnv } from '../src/config/env.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import type { IngestionHttpClientLike, OpportunitySourceAdapter } from '../src/ingestion/types.js';
import {
  createIngestionWorker,
  DEFAULT_DEADLINE_EXPIRATION_INTERVAL_MS,
  DEFAULT_WORKER_BATCH_LIMIT,
  DEFAULT_WORKER_POLL_INTERVAL_MS,
  discoverDueSources,
  isSourceDueForPolling,
  resolveIngestionWorkerConfig,
} from '../src/services/ingestionScheduler.service.js';
import { createOrUpdateSourceDefinition, expirePassedDeadlines } from '../src/services/opportunity.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function makeNoNetworkHttpClient(): IngestionHttpClientLike {
  const reject = async (): Promise<never> => {
    throw new Error('Network disabled in unit tests');
  };
  return { fetchText: reject, fetchJson: reject };
}

function makeTestEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PORT: '5001',
    DATABASE_URL: 'postgresql://u:p@ep-mock-001-pooler.us-east-1.aws.neon.tech/neondb',
    NVIDIA_API_KEY: 'nvapi-mock-unit-test',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'http://localhost:3000',
    JWT_SECRET: 'm3_6_6_3_unit_test_jwt_secret_minimum_32_characters',
    ...overrides,
  };
}

describe('M3.6.6.3 — Ingestion Worker, Due Discovery, and Scheduling', () => {
  it('1-4. selects due enabled sources & never-run sources, excludes disabled and not-yet-due sources', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const now = new Date('2026-12-21T12:00:00.000Z');

    const disabledSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'disabled-src',
        name: 'Disabled Source',
        provider: 'GREENHOUSE',
        enabled: false,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'disabled-src' },
      },
      db,
    );
    const neverRunSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'never-run-src',
        name: 'Never Run Source',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 120,
        config: { boardSlug: 'never-run-src' },
      },
      db,
    );
    const dueSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'due-src',
        name: 'Due Source',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'due-src' },
      },
      db,
    );
    const notDueSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'not-due-src',
        name: 'Not Due Source',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'not-due-src' },
      },
      db,
    );

    await db.sourceDefinition.update({
      where: { id: dueSrc.id },
      data: { lastAttemptedRunAt: new Date(now.getTime() - 61 * 60_000) },
    });
    await db.sourceDefinition.update({
      where: { id: notDueSrc.id },
      data: { lastAttemptedRunAt: new Date(now.getTime() - 30 * 60_000) },
    });

    expect(
      isSourceDueForPolling(
        { enabled: false, lastAttemptedRunAt: null, pollIntervalMinutes: 60 },
        now,
      ),
    ).toBe(false);

    const result = await discoverDueSources({ db, now });
    expect(result.enabledCount).toBe(3);
    expect(result.skippedNotDueCount).toBe(1);
    expect(result.dueSources.map((s) => s.id)).toEqual([neverRunSrc.id, dueSrc.id]);
    expect(result.dueSources.some((s) => s.id === disabledSrc.id)).toBe(false);
    expect(result.dueSources.some((s) => s.id === notDueSrc.id)).toBe(false);
  });

  it('5-6. excludes active RUNNING sources and routes stale RUNNING sources through existing lease recovery', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const now = new Date('2026-12-21T12:00:00.000Z');

    const activeSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'active-running-src',
        name: 'Active Running',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'active-running-src' },
      },
      db,
    );
    const staleSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'stale-running-src',
        name: 'Stale Running',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'stale-running-src' },
      },
      db,
    );

    // Active valid lease -> excluded without creating or recovering runs
    await db.ingestionRun.create({
      data: {
        sourceId: activeSrc.id,
        startedAt: new Date(now.getTime() - 20_000),
        status: 'RUNNING',
        leaseOwnerId: 'other-worker',
        leaseToken: 'active-lease-token',
        lastHeartbeatAt: new Date(now.getTime() - 10_000),
        leaseExpiresAt: new Date(now.getTime() + 90_000),
      },
    });

    // Expired lease -> automatically recovered via recoverAbandonedRunsForSource, NOT double-started
    const staleRun = await db.ingestionRun.create({
      data: {
        sourceId: staleSrc.id,
        startedAt: new Date(now.getTime() - 180_000),
        status: 'RUNNING',
        leaseOwnerId: 'crashed-worker',
        leaseToken: 'expired-lease-token',
        lastHeartbeatAt: new Date(now.getTime() - 150_000),
        leaseExpiresAt: new Date(now.getTime() - 30_000),
      },
    });

    const discovery = await discoverDueSources({
      db,
      now,
      leaseOwnerId: 'recovery-worker',
    });

    expect(discovery.activeRunningSourceIds).toEqual([activeSrc.id]);
    expect(discovery.recoveredSources).toEqual([
      { sourceId: staleSrc.id, sourceKey: 'stale-running-src', recoveredCount: 1 },
    ]);
    // Immediately after recovery, lastAttemptedRunAt=now backs off for pollIntervalMinutes (no crash loop)
    expect(discovery.dueSources).toEqual([]);
    expect(discovery.skippedNotDueCount).toBe(1);

    const updatedStale = await db.ingestionRun.findUnique({ where: { id: staleRun.id } });
    expect(updatedStale?.status).toBe('FAILED');
    expect(updatedStale?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');
    expect(updatedStale?.leaseToken).toBeNull();
    expect(updatedStale?.recoveredAt).toEqual(now);

    // Once pollIntervalMinutes passes after recovery, staleSrc becomes cleanly due again
    const later = new Date(now.getTime() + 61 * 60_000);
    const laterDiscovery = await discoverDueSources({ db, now: later });
    expect(laterDiscovery.dueSources.map((s) => s.id)).toEqual([staleSrc.id]);
  });

  it('7. prevents overlapping scheduling cycles inside the same worker process', async () => {
    const { client: db } = createInMemoryPrismaMock();
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'slow-board',
        name: 'Slow Board',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'slow-board' },
      },
      db,
    );

    let releaseAdapter!: () => void;
    const adapterGate = new Promise<void>((resolve) => {
      releaseAdapter = resolve;
    });
    let enteredFetch!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      enteredFetch = resolve;
    });

    const slowAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        enteredFetch();
        await adapterGate;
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

    const worker = createIngestionWorker({
      db,
      orchestrator,
      enabled: true,
      httpClient: makeNoNetworkHttpClient(),
    });

    const firstCyclePromise = worker.runCycle(new Date('2026-12-21T12:00:00Z'));
    await enteredPromise;
    expect(worker.isCycleActive()).toBe(true);

    const overlappingResult = await worker.runCycle(new Date('2026-12-21T12:01:00Z'));
    expect(overlappingResult.skippedBecauseCycleInProgress).toBe(true);
    expect(overlappingResult.batchResult).toBeNull();

    releaseAdapter();
    const firstResult = await firstCyclePromise;
    expect(firstResult.skippedBecauseCycleInProgress).toBe(false);
    expect(firstResult.batchResult?.successCount).toBe(1);
    expect(worker.isCycleActive()).toBe(false);
  });

  it('8. respects batchLimit and concurrency limits when dispatching batches', async () => {
    const { client: db } = createInMemoryPrismaMock();

    for (let i = 1; i <= 5; i += 1) {
      await createOrUpdateSourceDefinition(
        {
          sourceKey: `board-${i}`,
          name: `Board ${i}`,
          provider: 'GREENHOUSE',
          enabled: true,
          pollIntervalMinutes: 60,
          config: { boardSlug: `board-${i}` },
        },
        db,
      );
    }

    let inFlight = 0;
    let maxObservedConcurrency = 0;

    const concurrentAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        inFlight += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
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
            ? { ...reg, adapter: concurrentAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      ),
      httpClient: makeNoNetworkHttpClient(),
      activeSourceIds: new Set(),
    });

    const worker = createIngestionWorker({
      db,
      orchestrator,
      enabled: true,
      batchLimit: 4,
      concurrency: 2,
      httpClient: makeNoNetworkHttpClient(),
    });

    const cycle = await worker.runCycle(new Date('2026-12-21T12:00:00Z'));
    expect(cycle.discovery?.dueSources).toHaveLength(4);
    expect(cycle.batchResult?.executedCount).toBe(4);
    expect(cycle.batchResult?.concurrency).toBe(2);
    expect(maxObservedConcurrency).toBeLessThanOrEqual(2);
    expect(maxObservedConcurrency).toBeGreaterThanOrEqual(1);
  });

  it('9. prevents two worker instances from creating duplicate runs for the same due source', async () => {
    const { client: db, getIngestionRuns } = createInMemoryPrismaMock();
    const sharedSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'shared-race-board',
        name: 'Shared Race Board',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'shared-race-board' },
      },
      db,
    );

    let releaseAdapter!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAdapter = resolve;
    });
    let firstEntered!: () => void;
    const firstEnteredPromise = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });

    const slowAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        firstEntered();
        await gate;
        return { items: [], completedCompletely: true, fetchedCount: 0 };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
    };

    const makeWorker = (ownerId: string) => {
      const orch = createSourceIngestionOrchestrator({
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
      return createIngestionWorker({
        db,
        orchestrator: orch,
        enabled: true,
        leaseOwnerId: ownerId,
        httpClient: makeNoNetworkHttpClient(),
      });
    };

    const workerA = makeWorker('worker-a');
    const workerB = makeWorker('worker-b');

    const cycleA = workerA.runCycle(new Date('2026-12-21T12:00:00Z'));
    await firstEnteredPromise;

    // Worker B runs while Worker A holds the persisted RUNNING lease
    const resB = await workerB.runCycle(new Date('2026-12-21T12:00:05Z'));
    expect(resB.discovery?.activeRunningSourceIds).toEqual([sharedSrc.id]);
    expect(resB.batchResult).toBeNull();

    releaseAdapter();
    const resA = await cycleA;
    expect(resA.batchResult?.successCount).toBe(1);
    expect(getIngestionRuns()).toHaveLength(1);
  });

  it('10-11. isolates single-source failures within a batch and avoids DB writes on empty batches', async () => {
    const { client: db, getIngestionRuns } = createInMemoryPrismaMock();
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'fail-board',
        name: 'Fail Board',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'fail-board' },
      },
      db,
    );
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ok-board',
        name: 'OK Board',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 60,
        config: { boardSlug: 'ok-board' },
      },
      db,
    );

    const selectiveAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords(source) {
        if (source.sourceKey === 'fail-board') {
          throw new Error('Upstream 500 outage');
        }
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
            ? { ...reg, adapter: selectiveAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      ),
      httpClient: makeNoNetworkHttpClient(),
      activeSourceIds: new Set(),
    });
    const runBatchSpy = vi.spyOn(orchestrator, 'runBatch');

    const worker = createIngestionWorker({
      db,
      orchestrator,
      enabled: true,
      concurrency: 1,
      httpClient: makeNoNetworkHttpClient(),
    });

    const cycle1 = await worker.runCycle(new Date('2026-12-21T12:00:00Z'));
    expect(cycle1.batchResult?.failedCount).toBe(1);
    expect(cycle1.batchResult?.successCount).toBe(1);
    expect(getIngestionRuns()).toHaveLength(2);
    expect(runBatchSpy).toHaveBeenCalledTimes(1);

    // Next immediate cycle (1 minute later) finds 0 due sources -> zero runBatch calls, zero new runs
    const cycle2 = await worker.runCycle(new Date('2026-12-21T12:01:00Z'));
    expect(cycle2.discovery?.dueSources).toHaveLength(0);
    expect(cycle2.batchResult).toBeNull();
    expect(runBatchSpy).toHaveBeenCalledTimes(1);
    expect(getIngestionRuns()).toHaveLength(2);
  });

  it('12-13. runs deadline expiration at its configured interval and isolates expiration failures without stopping ingestion', async () => {
    const { client: db } = createInMemoryPrismaMock();
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'deadline-test-src',
        name: 'Deadline Test Src',
        provider: 'GREENHOUSE',
        enabled: true,
        pollIntervalMinutes: 15,
        config: { boardSlug: 'deadline-test-src' },
      },
      db,
    );

    const openPast = await db.opportunity.create({
      data: {
        dedupeKey: 'opp-open-past',
        title: 'Past Open Opp',
        category: 'INTERNSHIP',
        description: 'Open opp past deadline',
        applicationUrl: 'https://example.com/1',
        canonicalApplicationUrl: 'https://example.com/1',
        status: 'OPEN',
        applicationDeadline: new Date('2026-12-20T00:00:00Z'),
      },
    });
    const closedPast = await db.opportunity.create({
      data: {
        dedupeKey: 'opp-closed-past',
        title: 'Past Closed Opp',
        category: 'INTERNSHIP',
        description: 'Provider-closed opp past deadline',
        applicationUrl: 'https://example.com/2',
        canonicalApplicationUrl: 'https://example.com/2',
        status: 'CLOSED',
        statusReason: 'PROVIDER_CLOSED',
        applicationDeadline: new Date('2026-12-20T00:00:00Z'),
      },
    });

    const okAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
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
            ? { ...reg, adapter: okAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      ),
      httpClient: makeNoNetworkHttpClient(),
      activeSourceIds: new Set(),
    });

    let callCount = 0;
    const expireSpy = vi.fn(async (now: Date, client: typeof db) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error('Transient DB error during deadline sweep');
      }
      return expirePassedDeadlines(now, client);
    });

    const worker = createIngestionWorker({
      db,
      orchestrator,
      enabled: true,
      deadlineExpirationIntervalMs: 30 * 60_000, // 30 minutes
      expireDeadlinesFn: expireSpy,
      httpClient: makeNoNetworkHttpClient(),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    // Cycle 1 (+0m): deadline sweep fails, yet source ingestion STILL executes cleanly
    const c1 = await worker.runCycle(new Date('2026-12-21T12:00:00Z'));
    expect(c1.ranDeadlineSweep).toBe(true);
    expect(c1.deadlineSweepError).toContain('Transient DB error');
    expect(c1.batchResult?.successCount).toBe(1);

    // Cycle 2 (+16m): deadline interval (30m) NOT elapsed -> skipped, source still runs (pollInterval=15m)
    const c2 = await worker.runCycle(new Date('2026-12-21T12:16:00Z'));
    expect(c2.ranDeadlineSweep).toBe(false);
    expect(expireSpy).toHaveBeenCalledTimes(1);
    expect(c2.batchResult?.successCount).toBe(1);

    // Cycle 3 (+35m): deadline interval elapsed -> runs and expires OPEN without overwriting CLOSED
    const c3 = await worker.runCycle(new Date('2026-12-21T12:35:00Z'));
    expect(c3.ranDeadlineSweep).toBe(true);
    expect(c3.expiredOpportunitiesCount).toBe(1);
    expect(expireSpy).toHaveBeenCalledTimes(2);

    const openRow = await db.opportunity.findUnique({ where: { id: openPast.id } });
    const closedRow = await db.opportunity.findUnique({ where: { id: closedPast.id } });
    expect(openRow?.status).toBe('EXPIRED');
    expect(openRow?.statusReason).toBe('DEADLINE_PASSED');
    expect(closedRow?.status).toBe('CLOSED');
    expect(closedRow?.statusReason).toBe('PROVIDER_CLOSED');
  });

  it('14-15. rejects invalid worker configurations and never schedules cycles when disabled', async () => {
    // Safe defaults in validateEnv() & resolveIngestionWorkerConfig()
    const defaultEnv = validateEnv(makeTestEnv());
    expect(defaultEnv.INGESTION_WORKER_ENABLED).toBe(false);
    expect(defaultEnv.INGESTION_WORKER_POLL_INTERVAL_MS).toBe(DEFAULT_WORKER_POLL_INTERVAL_MS);
    expect(defaultEnv.INGESTION_WORKER_BATCH_LIMIT).toBe(DEFAULT_WORKER_BATCH_LIMIT);
    expect(defaultEnv.INGESTION_WORKER_CONCURRENCY).toBe(3);
    expect(defaultEnv.INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS).toBe(
      DEFAULT_DEADLINE_EXPIRATION_INTERVAL_MS,
    );

    const invalidCases: Array<NodeJS.ProcessEnv> = [
      { INGESTION_WORKER_ENABLED: 'yes' },
      { INGESTION_WORKER_POLL_INTERVAL_MS: '10' },
      { INGESTION_WORKER_POLL_INTERVAL_MS: 'abc' },
      { INGESTION_WORKER_BATCH_LIMIT: '0' },
      { INGESTION_WORKER_BATCH_LIMIT: '500' },
      { INGESTION_WORKER_CONCURRENCY: '0' },
      { INGESTION_WORKER_CONCURRENCY: '11' },
      { INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS: '100' },
    ];

    for (const badVars of invalidCases) {
      expect(() => validateEnv(makeTestEnv(badVars))).toThrow();
      expect(() => resolveIngestionWorkerConfig({}, badVars)).toThrow();
    }

    // Disabled worker never runs cycles or starts timers
    const { client: db } = createInMemoryPrismaMock();
    const orchestrator = createSourceIngestionOrchestrator({
      db,
      httpClient: makeNoNetworkHttpClient(),
    });
    const runBatchSpy = vi.spyOn(orchestrator, 'runBatch');

    const disabledWorker = createIngestionWorker({
      db,
      orchestrator,
      enabled: false,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    });

    const startRes = await disabledWorker.start();
    expect(startRes).toEqual({ started: false, reason: 'WORKER_DISABLED' });
    expect(disabledWorker.isRunning()).toBe(false);
    expect(runBatchSpy).not.toHaveBeenCalled();
    await disabledWorker.stop();
  });
});
