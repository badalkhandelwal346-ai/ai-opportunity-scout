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
  failUnstartedClaimedRun,
  releaseUnstartedClaimedRun,
} from '../src/ingestion/sourceExecutionCoordinator.js';
import type { OpportunitySourceAdapter, SourceMetadata, SourceProvider } from '../src/ingestion/types.js';
import { createOrUpdateSourceDefinition } from '../src/services/opportunity.service.js';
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
});
