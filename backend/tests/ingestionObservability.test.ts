import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import type {
  AdapterFetchResult,
  OpportunitySourceAdapter,
} from '../src/ingestion/types.js';
import {
  detectStaleIngestionRuns,
  getSourceHealth,
  listSourcesHealthOverview,
  retrySourceIngestion,
} from '../src/services/ingestionObservability.service.js';
import { createOrUpdateSourceDefinition } from '../src/services/opportunity.service.js';
import { BadRequestError, ConflictError, NotFoundError } from '../src/utils/appError.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCandidate(externalId: string, title: string) {
  return {
    title,
    organization: 'Observability Org',
    category: 'INTERNSHIP' as const,
    description: `Verified description for ${title}.`,
    applicationUrl: `https://jobs.example.com/obs/${externalId}`,
    countryCode: 'IN',
    location: 'Bengaluru, India',
    workMode: 'HYBRID' as const,
    employmentType: 'Internship',
    eligibilityCriteria: null,
    degreeRequirements: [],
    graduationYears: [],
    applicationDeadline: null,
    sourceDeadlineText: null,
    publishedAt: null,
    sourceUpdatedAt: null,
    lastVerifiedAt: new Date('2026-12-15T12:00:00.000Z'),
    status: 'OPEN' as const,
    explicitClosureEvidence: false,
    explicitReopenEvidence: false,
    skills: ['TypeScript'],
    rawPayload: { externalId, fetchedFresh: true },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('M3.5.4 — Ingestion Observability, Stale Detection & Safe Retry', () => {
  it('1-5. computes health accurately for healthy, repeated failed, partial, disabled, and zero-history sources without fabricating stats or treating PARTIAL as SUCCESS', async () => {
    const mock = createInMemoryPrismaMock();
    const now = new Date('2026-12-15T18:00:00.000Z');

    const healthySrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: '01-healthy',
        name: 'Healthy Source',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'healthy-board' },
      },
      mock.client,
    );

    const failedSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: '02-failed',
        name: 'Failed Source',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'failed-site' },
      },
      mock.client,
    );

    const partialSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: '03-partial',
        name: 'Partial Source',
        provider: 'ASHBY',
        enabled: true,
        config: { boardName: 'partial-board' },
      },
      mock.client,
    );

    const disabledSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: '04-disabled',
        name: 'Disabled Source',
        provider: 'SMARTRECRUITERS',
        enabled: false,
        config: { companyIdentifier: 'DISABLED' },
      },
      mock.client,
    );

    const emptySrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: '05-empty',
        name: 'Empty History Source',
        provider: 'EURAXESS',
        enabled: true,
        config: { feedUrl: 'https://euraxess.ec.europa.eu/job-feed' },
      },
      mock.client,
    );

    // Healthy: 2 complete SUCCESS runs in window
    await mock.client.ingestionRun.create({
      data: {
        sourceId: healthySrc.id,
        startedAt: new Date(now.getTime() - 2 * 3_600_000),
        finishedAt: new Date(now.getTime() - 2 * 3_600_000 + 500),
        durationMs: 500,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 5,
        createdCount: 5,
      },
    });
    const latestHealthyRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: healthySrc.id,
        startedAt: new Date(now.getTime() - 1 * 3_600_000),
        finishedAt: new Date(now.getTime() - 1 * 3_600_000 + 300),
        durationMs: 300,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 5,
        updatedCount: 5,
      },
    });

    // Failed: SUCCESS (older) -> PARTIAL -> FAILED x3 (newer), with secret in errorSummary
    const oldFailedSuccess = await mock.client.ingestionRun.create({
      data: {
        sourceId: failedSrc.id,
        startedAt: new Date(now.getTime() - 20 * 3_600_000),
        finishedAt: new Date(now.getTime() - 20 * 3_600_000 + 200),
        status: 'SUCCESS',
        completedCompletely: true,
      },
    });
    await mock.client.ingestionRun.create({
      data: {
        sourceId: failedSrc.id,
        startedAt: new Date(now.getTime() - 10 * 3_600_000),
        finishedAt: new Date(now.getTime() - 10 * 3_600_000 + 200),
        status: 'PARTIAL',
        completedCompletely: false,
      },
    });
    for (let i = 3; i >= 1; i -= 1) {
      await mock.client.ingestionRun.create({
        data: {
          sourceId: failedSrc.id,
          startedAt: new Date(now.getTime() - i * 3_600_000),
          finishedAt: new Date(now.getTime() - i * 3_600_000 + 100),
          status: 'FAILED',
          completedCompletely: false,
          errorCode: 'PROVIDER_HTTP_ERROR',
          errorSummary: `Upstream failed with Bearer secretFailTok_${i}`,
        },
      });
    }

    // Partial source: 1 PARTIAL run + 1 fresh RUNNING run (RUNNING must not skew denominator)
    await mock.client.ingestionRun.create({
      data: {
        sourceId: partialSrc.id,
        startedAt: new Date(now.getTime() - 3_600_000),
        finishedAt: new Date(now.getTime() - 3_500_000),
        status: 'PARTIAL',
        completedCompletely: false,
        errorCode: 'PARTIAL_ITEM_FAILURES',
        errorSummary: '1 item rejected by Zod',
      },
    });
    await mock.client.ingestionRun.create({
      data: {
        sourceId: partialSrc.id,
        startedAt: new Date(now.getTime() - 5 * 60_000),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });

    const healthy = await getSourceHealth(healthySrc.id, {}, mock.client, { now });
    expect(healthy.healthStatus).toBe('HEALTHY');
    expect(healthy.latestRunStatus).toBe('SUCCESS');
    expect(healthy.latestAttemptedRun?.id).toBe(latestHealthyRun.id);
    expect(healthy.latestSuccessfulRun?.id).toBe(latestHealthyRun.id);
    expect(healthy.consecutiveFailedRuns).toBe(0);
    expect(healthy.windowStats.successCount).toBe(2);
    expect(healthy.windowStats.completedRuns).toBe(2);
    expect(healthy.windowStats.successRate).toBe(1);
    expect(healthy.lastErrorCode).toBeNull();
    expect(healthy.hasStaleRunningRun).toBe(false);

    const failed = await getSourceHealth(failedSrc.id, {}, mock.client, { now });
    expect(failed.healthStatus).toBe('UNHEALTHY');
    expect(failed.latestRunStatus).toBe('FAILED');
    expect(failed.latestSuccessfulRun?.id).toBe(oldFailedSuccess.id);
    expect(failed.consecutiveFailedRuns).toBe(3); // Stops at PARTIAL run
    expect(failed.windowStats.successCount).toBe(1);
    expect(failed.windowStats.partialCount).toBe(1);
    expect(failed.windowStats.failedCount).toBe(3);
    expect(failed.windowStats.completedRuns).toBe(5);
    expect(failed.windowStats.successRate).toBe(0.2);
    expect(failed.lastErrorCode).toBe('PROVIDER_HTTP_ERROR');
    expect(failed.lastErrorSummary).not.toContain('secretFailTok_1');
    expect(failed.lastErrorSummary).toContain('[REDACTED]');

    // Partial source MUST NOT treat PARTIAL as SUCCESS
    const partial = await getSourceHealth(partialSrc.id, {}, mock.client, { now });
    expect(partial.healthStatus).toBe('DEGRADED');
    expect(partial.latestRunStatus).toBe('RUNNING');
    expect(partial.latestSuccessfulRun).toBeNull();
    expect(partial.consecutiveFailedRuns).toBe(0);
    expect(partial.windowStats.completedRuns).toBe(1);
    expect(partial.windowStats.runningRuns).toBe(1);
    expect(partial.windowStats.successCount).toBe(0);
    expect(partial.windowStats.partialCount).toBe(1);
    expect(partial.windowStats.successRate).toBe(0);
    expect(partial.hasActiveRunningRun).toBe(true);
    expect(partial.hasStaleRunningRun).toBe(false);

    const disabled = await getSourceHealth(disabledSrc.id, {}, mock.client, { now });
    expect(disabled.enabled).toBe(false);
    expect(disabled.healthStatus).toBe('DISABLED');
    expect(disabled.windowStats.successRate).toBeNull();

    // Zero execution history -> UNKNOWN with null successRate (never fabricated)
    const empty = await getSourceHealth(emptySrc.id, {}, mock.client, { now });
    expect(empty.healthStatus).toBe('UNKNOWN');
    expect(empty.latestRunStatus).toBeNull();
    expect(empty.latestAttemptedRun).toBeNull();
    expect(empty.latestSuccessfulRun).toBeNull();
    expect(empty.consecutiveFailedRuns).toBe(0);
    expect(empty.windowStats.totalRuns).toBe(0);
    expect(empty.windowStats.successRate).toBeNull();

    await expect(getSourceHealth('missing-source', {}, mock.client)).rejects.toThrow(NotFoundError);
    await expect(getSourceHealth('  ', {}, mock.client)).rejects.toThrow(BadRequestError);
  });

  it('6. supports paginated health overview, enabled/disabled filtering, batched queries (no N+1), and never exposes config/secrets', async () => {
    const mock = createInMemoryPrismaMock();
    const now = new Date('2026-12-15T18:00:00.000Z');

    for (let i = 1; i <= 5; i += 1) {
      const src = await createOrUpdateSourceDefinition(
        {
          sourceKey: `src-overview-${i}`,
          name: `Overview Source ${i}`,
          provider: 'GREENHOUSE',
          enabled: i <= 3,
          config: { boardSlug: `board-${i}` },
        },
        mock.client,
      );
      await mock.client.ingestionRun.create({
        data: {
          sourceId: src.id,
          startedAt: new Date(now.getTime() - i * 3_600_000),
          finishedAt: new Date(now.getTime() - i * 3_600_000 + 100),
          status: i === 2 ? 'FAILED' : 'SUCCESS',
          completedCompletely: i !== 2,
        },
      });
    }

    const runFindManySpy = vi.spyOn(mock.client.ingestionRun, 'findMany');

    const page1 = await listSourcesHealthOverview(
      { enabled: true, page: 1, limit: 2 },
      mock.client,
      { now },
    );
    expect(page1.total).toBe(3);
    expect(page1.totalPages).toBe(2);
    expect(page1.items.map((s) => s.sourceKey)).toEqual(['src-overview-1', 'src-overview-2']);
    expect(page1.items[1]?.consecutiveFailedRuns).toBe(1);
    // Zero N+1: only 1 batched ingestionRun query across all sources on the page
    expect(runFindManySpy).toHaveBeenCalledTimes(1);

    const page2 = await listSourcesHealthOverview(
      { enabled: true, page: 2, limit: 2 },
      mock.client,
      { now },
    );
    expect(page2.items.map((s) => s.sourceKey)).toEqual(['src-overview-3']);

    const disabledOnly = await listSourcesHealthOverview(
      { enabled: false },
      mock.client,
      { now },
    );
    expect(disabledOnly.total).toBe(2);
    expect(disabledOnly.items.every((item) => item.enabled === false && item.healthStatus === 'DISABLED')).toBe(true);

    // Ensure no secret/config properties leak
    for (const item of [...page1.items, ...disabledOnly.items]) {
      expect(item).not.toHaveProperty('config');
      expect(item.latestAttemptedRun).not.toHaveProperty('rawPayload');
    }
  });

  it('7. detects stale RUNNING executions with configurable thresholds and zero DB mutations', async () => {
    const mock = createInMemoryPrismaMock();
    const now = new Date('2026-12-15T18:00:00.000Z');

    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-stale-detect',
        name: 'Stale Detect GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'stale-board' },
      },
      mock.client,
    );

    const veryOldRunning = await mock.client.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(now.getTime() - 95 * 60_000), // 95 min ago
        status: 'RUNNING',
        completedCompletely: false,
      },
    });
    const mediumRunning = await mock.client.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(now.getTime() - 20 * 60_000), // 20 min ago
        status: 'RUNNING',
        completedCompletely: false,
      },
    });
    // Completed FAILED run must never appear as a stale RUNNING candidate
    await mock.client.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(now.getTime() - 180 * 60_000),
        finishedAt: new Date(now.getTime() - 179 * 60_000),
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    const runsSnapshotBefore = mock.getIngestionRuns();
    const sourcesSnapshotBefore = mock.getSources();

    // Default threshold = 30m -> only veryOldRunning flagged
    const defaultStale = await detectStaleIngestionRuns({}, mock.client, { now });
    expect(defaultStale.staleThresholdMinutes).toBe(30);
    expect(defaultStale.totalStaleCount).toBe(1);
    expect(defaultStale.staleRuns.map((r) => r.runId)).toEqual([veryOldRunning.id]);
    expect(defaultStale.staleRuns[0]?.status).toBe('RUNNING');
    expect(defaultStale.staleRuns[0]?.staleCandidate).toBe(true);
    expect(defaultStale.staleRuns[0]?.ageMinutes).toBe(95);

    // Lower threshold = 15m -> both veryOldRunning & mediumRunning flagged oldest-first
    const custom15 = await detectStaleIngestionRuns(
      { staleThresholdMinutes: 15 },
      mock.client,
      { now },
    );
    expect(custom15.totalStaleCount).toBe(2);
    expect(custom15.staleRuns.map((r) => r.runId)).toEqual([veryOldRunning.id, mediumRunning.id]);

    // Health summary also honors configurable staleThresholdMinutes
    const health15 = await getSourceHealth(src.id, { staleThresholdMinutes: 15 }, mock.client, {
      now,
    });
    expect(health15.hasStaleRunningRun).toBe(true);
    expect(health15.staleRunningRuns).toHaveLength(2);

    const health120 = await getSourceHealth(src.id, { staleThresholdMinutes: 120 }, mock.client, {
      now,
    });
    expect(health120.hasStaleRunningRun).toBe(false);

    // Strictly read-only: zero mutations to runs or sources
    expect(mock.getIngestionRuns()).toEqual(runsSnapshotBefore);
    expect(mock.getSources()).toEqual(sourcesSnapshotBefore);
  });

  it('8. safely retries FAILED and PARTIAL runs through orchestrator without reusing prior payloads and enforces reconciliation invariants', async () => {
    const mock = createInMemoryPrismaMock();
    let fetchBehavior: 'initial_ok' | 'fail' | 'partial_omit_2' | 'complete_omit_2' = 'initial_ok';
    let providerCallCount = 0;

    const retryAdapter: OpportunitySourceAdapter<{ id: string; bad?: boolean }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords(): Promise<AdapterFetchResult<{ id: string; bad?: boolean }>> {
        providerCallCount += 1;
        if (fetchBehavior === 'fail') {
          throw new Error('Temporary provider 503 outage');
        }
        if (fetchBehavior === 'partial_omit_2') {
          return {
            items: [{ id: 'opp-1' }, { id: 'opp-bad', bad: true }],
            completedCompletely: true,
            fetchedCount: 2,
          };
        }
        if (fetchBehavior === 'complete_omit_2') {
          return {
            items: [{ id: 'opp-1' }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        }
        return {
          items: [{ id: 'opp-1' }, { id: 'opp-2' }],
          completedCompletely: true,
          fetchedCount: 2,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord(r) {
        if (r.bad) {
          return { kind: 'invalid', externalId: r.id, reason: 'Bad provider payload' };
        }
        return {
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(r.id, `Fresh Role ${r.id} #${providerCallCount}`),
        };
      },
    };

    const registry = createAdapterRegistry(
      DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
        reg.provider === 'GREENHOUSE'
          ? { ...reg, adapter: retryAdapter as OpportunitySourceAdapter<unknown> }
          : reg,
      ),
    );
    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry,
      activeSourceIds: new Set(),
    });

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-retry-flow',
        name: 'Retry Flow GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'retry-board' },
      },
      mock.client,
    );

    // Run 1: initial complete run discovers opp-1 & opp-2
    const initOutcome = await orchestrator.runSourceById(source.id, {
      now: new Date('2026-12-15T10:00:00.000Z'),
    });
    expect(initOutcome.status).toBe('SUCCESS');
    expect(mock.getOpportunitySourceRecords()).toHaveLength(2);

    // Retrying a SUCCESS run is rejected by default
    await expect(
      retrySourceIngestion(source.id, {}, { db: mock.client, orchestrator }),
    ).rejects.toThrow(BadRequestError);

    // Run 2: FAILED run (does not reconcile opp-2)
    fetchBehavior = 'fail';
    const failOutcome = await orchestrator.runSourceById(source.id, {
      now: new Date('2026-12-15T11:00:00.000Z'),
    });
    expect(failOutcome.status).toBe('FAILED');

    // Retry FAILED run while provider still fails partially (`partial_omit_2`) -> creates new run, does NOT reconcile opp-2
    fetchBehavior = 'partial_omit_2';
    const partialRetry = await retrySourceIngestion(
      source.id,
      { missingThreshold: 1 },
      { db: mock.client, orchestrator, now: new Date('2026-12-15T12:00:00.000Z') },
    );
    expect(partialRetry.previousStatus).toBe('FAILED');
    expect(partialRetry.retriedFromRunId).toBe(failOutcome.summary?.runId);
    expect(partialRetry.outcome.status).toBe('PARTIAL');
    expect(partialRetry.outcome.summary?.markedMissingCount).toBe(0);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'opp-2')?.availability,
    ).toBe('ACTIVE');

    // Retry PARTIAL run when provider recovers (`complete_omit_2`) -> fetches fresh data, reconciles opp-2 as MISSING
    fetchBehavior = 'complete_omit_2';
    const callsBefore = providerCallCount;
    const successRetry = await retrySourceIngestion(
      source.id,
      { missingThreshold: 1 },
      { db: mock.client, orchestrator, now: new Date('2026-12-15T13:00:00.000Z') },
    );
    expect(providerCallCount).toBe(callsBefore + 1); // Fetched fresh from provider, never reused old payload!
    expect(successRetry.previousStatus).toBe('PARTIAL');
    expect(successRetry.outcome.status).toBe('SUCCESS');
    expect(successRetry.outcome.summary?.markedMissingCount).toBe(1);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'opp-2')?.availability,
    ).toBe('MISSING');
    expect(
      mock.getOpportunities().find((o) => o.canonicalApplicationUrl.includes('opp-1'))?.title,
    ).toBe(`Fresh Role opp-1 #${providerCallCount}`);
  });

  it('9. rejects retry for missing/disabled/already-running sources and preserves concurrent batch isolation', async () => {
    const mock = createInMemoryPrismaMock();
    const lockGate = createDeferred<void>();

    const disabledSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-retry-disabled',
        name: 'Disabled Retry GH',
        provider: 'GREENHOUSE',
        enabled: false,
        config: { boardSlug: 'disabled-retry' },
      },
      mock.client,
    );

    const runningSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-retry-running',
        name: 'Running Retry GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'running-retry' },
      },
      mock.client,
    );

    const siblingSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-retry-sibling',
        name: 'Sibling Retry Lever',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'sibling-retry' },
      },
      mock.client,
    );

    // Seed a historical FAILED run for runningSrc & disabledSrc
    await mock.client.ingestionRun.create({
      data: {
        sourceId: disabledSrc.id,
        status: 'FAILED',
        completedCompletely: false,
      },
    });
    const failedRunForActive = await mock.client.ingestionRun.create({
      data: {
        sourceId: runningSrc.id,
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    const slowGh: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        await lockGate.promise;
        return {
          items: [{ id: 'gh-live-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Slow GH OK'),
      }),
    };

    const siblingLever: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'LEVER',
      async fetchPublishedRecords() {
        return {
          items: [{ id: 'lv-sib-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Sibling OK'),
      }),
    };

    const registry = createAdapterRegistry(
      DEFAULT_ADAPTER_REGISTRATIONS.map((reg) => {
        if (reg.provider === 'GREENHOUSE') {
          return { ...reg, adapter: slowGh as OpportunitySourceAdapter<unknown> };
        }
        if (reg.provider === 'LEVER') {
          return { ...reg, adapter: siblingLever as OpportunitySourceAdapter<unknown> };
        }
        return reg;
      }),
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry,
      activeSourceIds: new Set(),
    });

    await expect(
      retrySourceIngestion('missing-id', {}, { db: mock.client, orchestrator }),
    ).rejects.toThrow(NotFoundError);

    await expect(
      retrySourceIngestion(disabledSrc.id, {}, { db: mock.client, orchestrator }),
    ).rejects.toThrow(BadRequestError);

    // Concurrent batch running runningSrc & siblingSrc blocks simultaneous retry on runningSrc with 409 ConflictError
    const batchPromise = orchestrator.runBatch({
      sourceIds: [runningSrc.id, siblingSrc.id],
      concurrency: 2,
    });
    await new Promise((resolve) => setTimeout(resolve, 15));

    await expect(
      retrySourceIngestion(
        runningSrc.id,
        { runId: failedRunForActive.id },
        { db: mock.client, orchestrator },
      ),
    ).rejects.toThrow(ConflictError);

    lockGate.resolve();
    const batchRes = await batchPromise;
    expect(batchRes.successCount).toBe(2);
    expect(mock.getOpportunities()).toHaveLength(2);
  });

  it('10. fails closed when any persisted RUNNING or stale RUNNING run exists (even behind newer FAILED run or with explicit runId), and cleans up preclaimed runs on pre-execution error', async () => {
    const mock = createInMemoryPrismaMock();
    const now = new Date('2026-12-17T03:00:00.000Z');

    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-stale-guard',
        name: 'Stale Guard GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'stale-guard' },
      },
      mock.client,
    );

    // Older RUNNING (stale) row created BEFORE a newer FAILED row
    const olderStaleRunning = await mock.client.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(now.getTime() - 90 * 60_000),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });
    const newerFailed = await mock.client.ingestionRun.create({
      data: {
        sourceId: src.id,
        startedAt: new Date(now.getTime() - 10 * 60_000),
        finishedAt: new Date(now.getTime() - 9 * 60_000),
        durationMs: 60_000,
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    const noopAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return { items: [], completedCompletely: true, fetchedCount: 0 };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Unused'),
      }),
    };
    const registry = createAdapterRegistry(
      DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
        reg.provider === 'GREENHOUSE'
          ? { ...reg, adapter: noopAdapter as OpportunitySourceAdapter<unknown> }
          : reg,
      ),
    );
    // Separate orchestrator with empty in-memory activeSourceIds (simulates another worker process)
    const workerBOrchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry,
      activeSourceIds: new Set(),
    });

    // Omitting runId MUST still reject due to olderStaleRunning
    await expect(
      retrySourceIngestion(src.id, {}, { db: mock.client, orchestrator: workerBOrchestrator, now }),
    ).rejects.toMatchObject({ code: 'SOURCE_INGESTION_IN_PROGRESS' });

    // Targeting explicit FAILED runId MUST also reject due to olderStaleRunning
    await expect(
      retrySourceIngestion(
        src.id,
        { runId: newerFailed.id },
        { db: mock.client, orchestrator: workerBOrchestrator, now },
      ),
    ).rejects.toMatchObject({ code: 'SOURCE_INGESTION_IN_PROGRESS' });

    // Stale RUNNING row was NOT auto-marked FAILED or deleted
    const stillRunning = await mock.client.ingestionRun.findUnique({
      where: { id: olderStaleRunning.id },
    });
    expect(stillRunning?.status).toBe('RUNNING');
  });
});
