import { describe, expect, it, vi } from 'vitest';
import {
  buildSourceExecutionLockPair as buildLockPairFromExecutor,
  executeSourceAdapter,
} from '../src/ingestion/executor.js';
import { IngestionHttpClient } from '../src/ingestion/httpClient.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import {
  buildSourceExecutionLockPair,
  claimSourceExecution,
  classifyRunningExecution,
  failUnstartedClaimedRun,
  recoverAbandonedRunsForSource,
  releaseUnstartedClaimedRun,
  renewIngestionRunLease,
  resolveLeaseConfiguration,
} from '../src/ingestion/sourceExecutionCoordinator.js';
import type { OpportunitySourceAdapter, SourceMetadata, SourceProvider } from '../src/ingestion/types.js';
import {
  detectStaleIngestionRuns,
  getSourceHealth,
  inspectSourceRecoveryEligibility,
  recoverAbandonedSourceExecution,
} from '../src/services/ingestionObservability.service.js';
import {
  createOrUpdateSourceDefinition,
  reconcileSourceRunCompletion,
} from '../src/services/opportunity.service.js';
import { BadRequestError, ConflictError } from '../src/utils/appError.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

function makeSourceMeta(source: {
  id: string;
  sourceKey: string;
  name: string;
  provider: string;
  baseUrl: string | null;
  boardUrl: string | null;
  pollIntervalMinutes: number;
  config: unknown;
}): SourceMetadata {
  return {
    id: source.id,
    sourceKey: source.sourceKey,
    name: source.name,
    provider: source.provider as SourceProvider,
    baseUrl: source.baseUrl,
    boardUrl: source.boardUrl,
    pollIntervalMinutes: source.pollIntervalMinutes,
    config: (source.config as Record<string, unknown> | null) ?? null,
  };
}

function makeTestHttpClient() {
  return new IngestionHttpClient({
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
    }),
  });
}

describe('M3.6.5.3 — Unified Source Execution Coordinator', () => {
  it('1. derives stable shared per-source advisory lock pairs and rejects blank sourceId', async () => {
    const p1 = buildSourceExecutionLockPair('source-abc-123');
    const p2 = buildSourceExecutionLockPair('source-abc-123');
    const pFromExecutor = buildLockPairFromExecutor('source-abc-123');
    const pOther = buildSourceExecutionLockPair('source-xyz-999');

    expect(p1).toEqual(p2);
    expect(pFromExecutor).toEqual(p1);
    expect(p1).not.toEqual(pOther);
    expect(Number.isInteger(p1.key1)).toBe(true);
    expect(Number.isInteger(p1.key2)).toBe(true);

    const mock = createInMemoryPrismaMock();
    await expect(
      claimSourceExecution({ sourceId: '   ', db: mock.client }),
    ).rejects.toThrow(BadRequestError);
  });

  it('2. claims atomically under advisory lock, rejects active/stale RUNNING rows, and rolls back cleanly on error', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-unit-src',
        name: 'Coord Unit Source',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-unit' },
      },
      mock.client,
    );

    const sqlCalls: string[] = [];
    const realTransaction = mock.client.$transaction.bind(mock.client);
    vi.spyOn(mock.client, '$transaction').mockImplementation((async (
      fn: Parameters<typeof realTransaction>[0],
    ) => {
      return realTransaction((tx) => {
        const txProxy = new Proxy(tx, {
          get(target, prop) {
            if (prop === '$executeRaw') {
              return async (strings: TemplateStringsArray, ...values: unknown[]) => {
                sqlCalls.push(strings.join('?'));
                return target.$executeRaw(strings, ...values);
              };
            }
            return Reflect.get(target, prop);
          },
        });
        return fn(txProxy);
      });
    }) as typeof realTransaction);

    // Rollback during afterActiveRunCheck leaves zero RUNNING runs
    await expect(
      claimSourceExecution({
        sourceId: source.id,
        sourceKey: source.sourceKey,
        db: mock.client,
        afterActiveRunCheck: async () => {
          throw new BadRequestError('Eligibility rejected', 'RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN');
        },
      }),
    ).rejects.toThrow(BadRequestError);
    expect(mock.getIngestionRuns()).toHaveLength(0);
    expect(sqlCalls.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);

    // Restore clean transaction mock before creating real rows
    vi.restoreAllMocks();

    // Dry-run does not persist a RUNNING row
    const dryClaim = await claimSourceExecution({
      sourceId: source.id,
      sourceKey: source.sourceKey,
      db: mock.client,
      dryRun: true,
    });
    expect(dryClaim.claimedRun).toBeNull();
    expect(mock.getIngestionRuns()).toHaveLength(0);

    // Create an older stale RUNNING run behind a newer FAILED run
    const now = new Date('2026-12-17T02:00:00.000Z');
    const staleRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: source.id,
        startedAt: new Date(now.getTime() - 90 * 60_000),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });
    await mock.client.ingestionRun.create({
      data: {
        sourceId: source.id,
        startedAt: new Date(now.getTime() - 10 * 60_000),
        finishedAt: new Date(now.getTime() - 9 * 60_000),
        durationMs: 60_000,
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    await expect(
      claimSourceExecution({
        sourceId: source.id,
        sourceKey: source.sourceKey,
        db: mock.client,
        now,
      }),
    ).rejects.toMatchObject({
      code: 'SOURCE_INGESTION_IN_PROGRESS',
      message: expect.stringContaining('stale threshold'),
    });

    // Stale RUNNING row stays untouched
    const persistedStale = await mock.client.ingestionRun.findUnique({ where: { id: staleRun.id } });
    expect(persistedStale?.status).toBe('RUNNING');
  });

  it('3. prevents direct executeSourceAdapter and cross-orchestrator runSourceById/runBatch when another RUNNING run exists', async () => {
    const mock = createInMemoryPrismaMock();
    const sharedSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-shared',
        name: 'Coord Shared',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-shared' },
      },
      mock.client,
    );
    const secondSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-second',
        name: 'Coord Second',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-second' },
      },
      mock.client,
    );

    const activeRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: sharedSource.id,
        startedAt: new Date(),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });

    let fetchCalls = 0;
    const adapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        fetchCalls += 1;
        return { items: [], completedCompletely: true, fetchedCount: 0 };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: () => ({ kind: 'filtered', reason: 'none' }),
    };

    // Direct executeSourceAdapter rejects immediately with ConflictError without touching activeRun
    await expect(
      executeSourceAdapter(
        adapter,
        makeSourceMeta(sharedSource),
        { httpClient: makeTestHttpClient() },
        { db: mock.client },
      ),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(fetchCalls).toBe(0);
    expect(mock.getIngestionRuns()).toHaveLength(1);
    expect(mock.getIngestionRuns()[0]?.id).toBe(activeRun.id);

    // Separate orchestrator instance (empty local Set) detects DB RUNNING on sharedSource,
    // skips it cleanly with SKIPPED_ALREADY_RUNNING, yet still executes secondSource in runBatch
    const registry = createAdapterRegistry(
      DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
        reg.provider === 'GREENHOUSE'
          ? { ...reg, adapter: adapter as OpportunitySourceAdapter<unknown> }
          : reg,
      ),
    );
    const workerB = createSourceIngestionOrchestrator({
      db: mock.client,
      registry,
      httpClient: makeTestHttpClient(),
      activeSourceIds: new Set(),
    });

    const singleOutcome = await workerB.runSourceById(sharedSource.id);
    expect(singleOutcome.status).toBe('SKIPPED_ALREADY_RUNNING');
    expect(singleOutcome.executed).toBe(false);
    expect(singleOutcome.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
    expect(fetchCalls).toBe(0);

    const batchOutcome = await workerB.runBatch({
      sourceIds: [sharedSource.id, secondSource.id],
    });
    expect(batchOutcome.totalRequested).toBe(2);
    expect(
      batchOutcome.results.map((r) => ({
        sourceKey: r.sourceKey,
        status: r.status,
        errorCode: r.errorCode,
        errorMessage: r.errorMessage,
      })),
    ).toEqual([
      expect.objectContaining({ sourceKey: 'coord-second', status: 'SUCCESS' }),
      expect.objectContaining({
        sourceKey: 'coord-shared',
        status: 'SKIPPED_ALREADY_RUNNING',
        errorCode: 'SOURCE_INGESTION_IN_PROGRESS',
      }),
    ]);
    expect(batchOutcome.skippedAlreadyRunningCount).toBe(1);
    expect(batchOutcome.successCount).toBe(1);
    expect(fetchCalls).toBe(1);
  });

  it('4. cleans up preclaimed runs safely on pre-execution dispatch failure or release', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-cleanup',
        name: 'Coord Cleanup',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-cleanup' },
      },
      mock.client,
    );

    const startedAt = new Date('2026-12-17T03:00:00.000Z');
    const c1 = await claimSourceExecution({
      sourceId: source.id,
      sourceKey: source.sourceKey,
      db: mock.client,
      startedAt,
    });
    expect(c1.claimedRun).not.toBeNull();

    await failUnstartedClaimedRun(mock.client, c1.claimedRun!.id, {
      startedAt,
      error: new Error('Simulated crash before adapter reconciliation'),
      errorCode: 'EXECUTION_DISPATCH_FAILED',
    });
    const failedRun = await mock.client.ingestionRun.findUnique({ where: { id: c1.claimedRun!.id } });
    expect(failedRun?.status).toBe('FAILED');
    expect(failedRun?.errorCode).toBe('EXECUTION_DISPATCH_FAILED');

    const c2 = await claimSourceExecution({
      sourceId: source.id,
      sourceKey: source.sourceKey,
      db: mock.client,
      startedAt,
    });
    await releaseUnstartedClaimedRun(mock.client, c2.claimedRun!.id);
    expect(await mock.client.ingestionRun.findUnique({ where: { id: c2.claimedRun!.id } })).toBeNull();

    // Orchestrator transitions its own claimed run to FAILED if executeAdapter throws pre-reconciliation
    const crashingOrch = createSourceIngestionOrchestrator({
      db: mock.client,
      httpClient: makeTestHttpClient(),
      activeSourceIds: new Set(),
      executeAdapter: async () => {
        throw new Error('Unexpected executor dispatch failure');
      },
    });
    const orchFailOutcome = await crashingOrch.runSourceById(source.id);
    expect(orchFailOutcome.status).toBe('FAILED');
    expect(orchFailOutcome.executed).toBe(false);
    expect(mock.getIngestionRuns().filter((r) => r.status === 'RUNNING')).toHaveLength(0);
    expect(mock.getIngestionRuns().some((r) => r.errorCode === 'EXECUTION_DISPATCH_FAILED')).toBe(
      true,
    );
  });

  it('5. validates lease/heartbeat config and distinguishes active leases from expired leases at exact boundaries', async () => {
    expect(() =>
      resolveLeaseConfiguration({ leaseDurationMs: 100, heartbeatIntervalMs: 100 }),
    ).toThrow(BadRequestError);
    expect(() =>
      resolveLeaseConfiguration({ leaseDurationMs: 10 }),
    ).toThrow(BadRequestError);

    const autoScaled = resolveLeaseConfiguration({ leaseDurationMs: 300 });
    expect(autoScaled.leaseDurationMs).toBe(300);
    expect(autoScaled.heartbeatIntervalMs).toBeLessThan(300);

    const startedAt = new Date('2026-12-17T00:00:00.000Z');
    const leaseExpiresAt = new Date('2026-12-17T01:02:00.000Z');
    const activeLongRun = {
      id: 'run-long-active',
      startedAt,
      leaseOwnerId: 'worker:a:1',
      lastHeartbeatAt: new Date('2026-12-17T01:00:00.000Z'),
      leaseExpiresAt,
    };

    // Active heartbeat prevents premature recovery even when startedAt is > 30m old
    const justBeforeExpiry = new Date(leaseExpiresAt.getTime() - 1);
    const activeCheck = classifyRunningExecution(activeLongRun, justBeforeExpiry, 30);
    expect(activeCheck.executionState).toBe('ACTIVE_LEASE');
    expect(activeCheck.staleCandidate).toBe(false);
    expect(activeCheck.recoveryEligible).toBe(false);

    // At exact expiration boundary (`now === leaseExpiresAt`), lease becomes EXPIRED_LEASE
    const atExpiry = classifyRunningExecution(activeLongRun, leaseExpiresAt, 30);
    expect(atExpiry.executionState).toBe('EXPIRED_LEASE');
    expect(atExpiry.staleCandidate).toBe(true);
    expect(atExpiry.recoveryEligible).toBe(true);
  });

  it('6. active heartbeat renewal extends lease and prevents premature stale detection or recovery', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-hb-active',
        name: 'Heartbeat Active',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-hb' },
      },
      mock.client,
    );

    const start = new Date('2026-12-17T00:00:00.000Z');
    const claim = await claimSourceExecution({
      sourceId: source.id,
      sourceKey: source.sourceKey,
      db: mock.client,
      startedAt: start,
      now: start,
      leaseOwnerId: 'worker:live-1',
      leaseDurationMs: 60_000,
      heartbeatIntervalMs: 20_000,
    });
    const claimed = claim.claimedRun!;

    // 45 minutes later, worker renews heartbeat cleanly -> lease remains ACTIVE even past 30m
    const hbNow = new Date(start.getTime() + 45 * 60_000);
    const renew = await renewIngestionRunLease(mock.client, {
      runId: claimed.id,
      sourceId: source.id,
      leaseToken: claimed.leaseToken,
      leaseDurationMs: 60_000,
      now: hbNow,
    });
    expect(renew.renewed).toBe(true);

    const staleReport = await detectStaleIngestionRuns({}, mock.client, { now: hbNow });
    expect(staleReport.totalStaleCount).toBe(0);

    const eligibility = await inspectSourceRecoveryEligibility(source.id, {}, mock.client, {
      now: hbNow,
    });
    expect(eligibility.blocked).toBe(true);
    expect(eligibility.canRecover).toBe(false);
    expect(eligibility.activeExecutions).toHaveLength(1);
    expect(eligibility.activeExecutions[0]?.leaseOwnerId).toBe('worker:live-1');

    await expect(
      recoverAbandonedSourceExecution(source.id, {}, { db: mock.client, now: hbNow }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'RUN_LEASE_STILL_ACTIVE',
    });

    // Once lease actually expires (`now >= leaseExpiresAt`), stale detection and recovery succeed
    const expiredAt = new Date(hbNow.getTime() + 61_000);
    const expiredReport = await detectStaleIngestionRuns({}, mock.client, { now: expiredAt });
    expect(expiredReport.totalStaleCount).toBe(1);
    expect(expiredReport.staleRuns[0]?.executionState).toBe('EXPIRED_LEASE');

    const recovered = await recoverAbandonedSourceExecution(
      source.id,
      { reason: 'Worker vanished after 45m' },
      { db: mock.client, now: expiredAt, recoveredBy: 'ops-unit' },
    );
    expect(recovered.recoveredCount).toBe(1);
    expect(recovered.recoveredRuns[0]?.status).toBe('FAILED');
    expect(recovered.recoveredRuns[0]?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');
    expect(recovered.recoveredRuns[0]?.recoveredAt).toEqual(expiredAt);

    // Health summary clearly clears active/stale blocks once recovered
    const health = await getSourceHealth(source.id, {}, mock.client, { now: expiredAt });
    expect(health.hasActiveRunningRun).toBe(false);
    expect(health.hasStaleRunningRun).toBe(false);
    expect(health.retryBlocked).toBe(false);
  });

  it('7. fences out an evicted/resumed old worker so it cannot finalize or overwrite a recovered run', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-fencing',
        name: 'Fencing Test',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-fencing' },
      },
      mock.client,
    );

    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const slowAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        await fetchGate;
        return {
          items: [{ id: 'stale-ext-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: {
          title: 'Stale Worker Opportunity',
          organization: 'Fence Org',
          category: 'INTERNSHIP',
          description: 'Should never overwrite recovered run.',
          applicationUrl: 'https://jobs.example.com/fence/1',
          countryCode: 'IN',
          location: null,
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
      }),
    };

    const start = new Date('2026-12-17T01:00:00.000Z');
    const worker1Promise = executeSourceAdapter(
      slowAdapter,
      makeSourceMeta(source),
      { httpClient: makeTestHttpClient(), now: start },
      {
        db: mock.client,
        now: start,
        startedAt: start,
        leaseOwnerId: 'worker:old-paused',
        leaseDurationMs: 1000,
        heartbeatIntervalMs: 250,
        enableHeartbeat: false, // Simulate paused/stalled worker before lease expiry
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 15));
    const claimedRun = mock.getIngestionRuns()[0]!;
    expect(claimedRun.status).toBe('RUNNING');
    expect(claimedRun.leaseToken).toBeTruthy();

    // Operator recovers abandoned run once lease expires
    const recoverTime = new Date(start.getTime() + 5000);
    const recResult = await recoverAbandonedRunsForSource({
      sourceId: source.id,
      now: recoverTime,
      db: mock.client,
      reason: 'Worker 1 stalled',
    });
    expect(recResult.recoveredCount).toBe(1);

    // Direct fenced call to reconcileSourceRunCompletion with stale token must reject
    await expect(
      reconcileSourceRunCompletion(
        {
          runId: claimedRun.id,
          sourceId: source.id,
          status: 'SUCCESS',
          completedCompletely: true,
          fetchedCount: 1,
          createdCount: 1,
          updatedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          seenExternalIds: ['stale-ext-1'],
          leaseToken: claimedRun.leaseToken,
        },
        mock.client,
      ),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: 'INGESTION_LEASE_LOST',
    });

    // Unpause Worker 1 -> it detects lease loss before persisting any items and does not mutate history
    releaseFetch();
    await expect(worker1Promise).rejects.toMatchObject({
      code: 'INGESTION_LEASE_LOST',
    });
    expect(mock.getOpportunities()).toHaveLength(0);
    const persisted = await mock.client.ingestionRun.findUnique({ where: { id: claimedRun.id } });
    expect(persisted?.status).toBe('FAILED');
    expect(persisted?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');
    expect(persisted?.leaseToken).toBeNull();
  });

  it('8. enforces active-run conflict precedence before config errors and leaves zero RUNNING rows on invalid config', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'coord-cfg-order',
        name: 'Config Order',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'coord-cfg-order' },
      },
      mock.client,
    );

    // Override DB record with invalid config directly (simulating corrupted config on DB)
    const saved = mock.getSources().find((s) => s.id === source.id);
    expect(saved).toBeTruthy();
    await mock.client.sourceDefinition.update({
      where: { id: source.id },
      data: { config: { invalidSchemaField: true } },
    });

    const orch = createSourceIngestionOrchestrator({
      db: mock.client,
      httpClient: makeTestHttpClient(),
      activeSourceIds: new Set(),
    });

    // 1. No active run + invalid config -> FAILED without leaving any RUNNING record
    const invalidOutcome = await orch.runSourceById(source.id);
    expect(invalidOutcome.status).toBe('FAILED');
    expect(invalidOutcome.executed).toBe(false);
    expect(mock.getIngestionRuns()).toHaveLength(0);

    // 2. Active RUNNING execution + invalid config -> consistent SKIPPED_ALREADY_RUNNING conflict
    await mock.client.ingestionRun.create({
      data: {
        sourceId: source.id,
        startedAt: new Date(),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });
    const blockedOutcome = await orch.runSourceById(source.id);
    expect(blockedOutcome.status).toBe('SKIPPED_ALREADY_RUNNING');
    expect(blockedOutcome.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
    expect(mock.getIngestionRuns()).toHaveLength(1);
  });
});
