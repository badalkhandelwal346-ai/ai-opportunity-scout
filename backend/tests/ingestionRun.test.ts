import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeSourceAdapter } from '../src/ingestion/executor.js';
import { IngestionHttpClient, IngestionHttpError } from '../src/ingestion/httpClient.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import {
  classifyIngestionError,
  MAX_INGESTION_ERROR_SUMMARY_LENGTH,
  sanitizeIngestionErrorMessage,
} from '../src/ingestion/runErrors.js';
import type {
  AdapterFetchResult,
  OpportunitySourceAdapter,
  SourceMetadata,
  SourceProvider,
} from '../src/ingestion/types.js';
import {
  getSourceIngestionRunById,
  listSourceIngestionRuns,
} from '../src/services/ingestionRun.service.js';
import { createOrUpdateSourceDefinition } from '../src/services/opportunity.service.js';
import { BadRequestError, NotFoundError } from '../src/utils/appError.js';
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

function makeSourceMeta(
  source: {
    id: string;
    sourceKey: string;
    name: string;
    provider: string;
    baseUrl: string | null;
    boardUrl: string | null;
    pollIntervalMinutes: number;
    config: unknown;
  },
): SourceMetadata {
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

function makeCandidate(externalId: string, title: string) {
  return {
    title,
    organization: 'Lifecycle Org',
    category: 'INTERNSHIP' as const,
    description: `Verified description for ${title}.`,
    applicationUrl: `https://jobs.example.com/${externalId}`,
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
    rawPayload: { externalId },
  };
}

function buildTestHttpClient() {
  return new IngestionHttpClient({
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 1, minDelayMs: 0 },
    }),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('M3.5.3 — Ingestion Run Lifecycle, Metrics, Errors & History', () => {
  it('1. tracks timestamps, durationMs, and exact DB-verified created/updated/skipped metrics on SUCCESS', async () => {
    vi.useFakeTimers();
    const startClock = new Date('2026-12-15T10:00:00.000Z');
    vi.setSystemTime(startClock);

    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-lifecycle-ok',
        name: 'Lifecycle OK GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'lifecycle-ok' },
      },
      mock.client,
    );

    let pass = 1;
    const adapter: OpportunitySourceAdapter<{ id: string; kind: 'opp' | 'filter' }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        await new Promise((resolve) => setTimeout(resolve, 45));
        if (pass === 1) {
          return {
            items: [
              { id: 'ext-1', kind: 'opp' },
              { id: 'ext-2', kind: 'opp' },
              { id: 'ext-3', kind: 'filter' },
            ],
            completedCompletely: true,
            fetchedCount: 3,
          };
        }
        return {
          items: [
            { id: 'ext-1', kind: 'opp' }, // duplicate/existing -> updated
            { id: 'ext-4', kind: 'opp' }, // new -> created
          ],
          completedCompletely: true,
          fetchedCount: 2,
        };
      },
      extractExternalId: (raw) => raw.id,
      normalizeRecord(raw) {
        if (raw.kind === 'filter') {
          return { kind: 'filtered', externalId: raw.id, reason: 'Non-internship role' };
        }
        return {
          kind: 'opportunity',
          externalId: raw.id,
          input: makeCandidate(raw.id, `Role ${raw.id}`),
        };
      },
    };

    const httpClient = buildTestHttpClient();
    const p1 = executeSourceAdapter(adapter, makeSourceMeta(source), { httpClient }, { db: mock.client });
    await vi.advanceTimersByTimeAsync(45);
    const run1 = await p1;

    expect(run1.status).toBe('SUCCESS');
    expect(run1.completedCompletely).toBe(true);
    expect(run1.startedAt).toEqual(startClock);
    expect(run1.finishedAt).toEqual(new Date(startClock.getTime() + 45));
    expect(run1.durationMs).toBe(45);
    expect(run1.fetchedCount).toBe(3);
    expect(run1.createdCount).toBe(2);
    expect(run1.updatedCount).toBe(0);
    expect(run1.skippedCount).toBe(1);
    expect(run1.failedCount).toBe(0);
    expect(run1.invalidCount).toBe(0);
    expect(run1.errorCode).toBeNull();
    expect(run1.errorSummary).toBeNull();

    // Pass 2: duplicate existing opportunity counts as updated (not created!)
    pass = 2;
    const p2 = executeSourceAdapter(adapter, makeSourceMeta(source), { httpClient }, { db: mock.client });
    await vi.advanceTimersByTimeAsync(45);
    const run2 = await p2;

    expect(run2.status).toBe('SUCCESS');
    expect(run2.fetchedCount).toBe(2);
    expect(run2.createdCount).toBe(1);
    expect(run2.updatedCount).toBe(1);
    expect(run2.skippedCount).toBe(0);
    expect(run2.failedCount).toBe(0);

    const dbRuns = mock.getIngestionRuns();
    expect(dbRuns).toHaveLength(2);
    expect(dbRuns[0]?.durationMs).toBe(45);
    expect(dbRuns[1]?.createdCount).toBe(1);
    expect(dbRuns[1]?.updatedCount).toBe(1);
  });

  it('2. distinguishes invalidCount vs persistence failures on PARTIAL runs, never counts failed writes as created, and never reconciles missing records', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-partial-metrics',
        name: 'Partial Metrics GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'partial-metrics' },
      },
      mock.client,
    );

    const httpClient = buildTestHttpClient();

    // Initial complete run creates ext-existing so missing-record reconciliation could notice if omitted
    const seedAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return {
          items: [{ id: 'ext-existing' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Existing Seed Role'),
      }),
    };
    await executeSourceAdapter(seedAdapter, makeSourceMeta(source), { httpClient }, { db: mock.client });

    // Second run omits ext-existing and has 1 valid, 1 filtered, 1 adapter-invalid, 1 zod-invalid, 1 DB-error
    const originalOppCreate = mock.client.opportunity.create.bind(mock.client.opportunity);
    vi.spyOn(mock.client.opportunity, 'create').mockImplementation((async (args: {
      data?: { title?: string };
    }) => {
      if (args.data?.title === 'Throw Persistence') {
        const dbErr = new Error('Unique violation inside transaction') as Error & { code: string };
        dbErr.code = 'P2002';
        throw dbErr;
      }
      return originalOppCreate(args as Parameters<typeof originalOppCreate>[0]);
    }) as unknown as typeof originalOppCreate);

    const partialAdapter: OpportunitySourceAdapter<{ id: string; kind: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return {
          items: [
            { id: 'ext-valid', kind: 'valid' },
            { id: 'ext-skip', kind: 'filtered' },
            { id: 'ext-adapter-invalid', kind: 'adapter_invalid' },
            { id: 'ext-zod-invalid', kind: 'zod_invalid' },
            { id: 'ext-db-fail', kind: 'db_fail' },
          ],
          completedCompletely: true,
          fetchedCount: 5,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord(r) {
        if (r.kind === 'filtered') {
          return { kind: 'filtered', externalId: r.id, reason: 'Excluded role' };
        }
        if (r.kind === 'adapter_invalid') {
          return { kind: 'invalid', externalId: r.id, reason: 'Missing title from provider' };
        }
        if (r.kind === 'zod_invalid') {
          return {
            kind: 'opportunity',
            externalId: r.id,
            input: {
              ...makeCandidate(r.id, 'Invalid URL Role'),
              applicationUrl: 'javascript:alert(1)',
            },
          };
        }
        if (r.kind === 'db_fail') {
          return {
            kind: 'opportunity',
            externalId: r.id,
            input: makeCandidate(r.id, 'Throw Persistence'),
          };
        }
        return {
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(r.id, 'Valid New Role'),
        };
      },
    };

    const partialRes = await executeSourceAdapter(
      partialAdapter,
      makeSourceMeta(source),
      { httpClient },
      { db: mock.client, missingThreshold: 1 },
    );

    expect(partialRes.status).toBe('PARTIAL');
    expect(partialRes.completedCompletely).toBe(false);
    expect(partialRes.fetchedCount).toBe(5);
    expect(partialRes.createdCount).toBe(1); // only ext-valid; ext-db-fail not counted
    expect(partialRes.updatedCount).toBe(0);
    expect(partialRes.skippedCount).toBe(1);
    expect(partialRes.invalidCount).toBe(2); // adapter_invalid + zod_invalid
    expect(partialRes.failedCount).toBe(3); // 2 invalid + 1 persistence error
    expect(partialRes.markedMissingCount).toBe(0);
    expect(partialRes.errorCode).toBe('PARTIAL_ITEM_FAILURES');
    expect(partialRes.itemErrors.map((e) => e.code)).toEqual([
      'ADAPTER_INVALID_RECORD',
      'VALIDATION_ERROR',
      'PERSISTENCE_ERROR',
    ]);

    // Missing-record invariant: ext-existing remained ACTIVE with 0 missing runs even with threshold=1
    const existingSr = mock
      .getOpportunitySourceRecords()
      .find((sr) => sr.externalId === 'ext-existing');
    expect(existingSr?.availability).toBe('ACTIVE');
    expect(existingSr?.consecutiveMissingRuns).toBe(0);

    // Incomplete pagination run sets INCOMPLETE_FETCH cleanly
    const incompleteAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords() {
        return {
          items: [],
          completedCompletely: false,
          fetchedCount: 0,
          skippedOrFailedPages: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: () => ({ kind: 'filtered', reason: 'none' }),
    };

    const incompleteRes = await executeSourceAdapter(
      incompleteAdapter,
      makeSourceMeta(source),
      { httpClient },
      { db: mock.client, missingThreshold: 1 },
    );
    expect(incompleteRes.status).toBe('PARTIAL');
    expect(incompleteRes.errorCode).toBe('INCOMPLETE_FETCH');
    expect(incompleteRes.markedMissingCount).toBe(0);
  });

  it('3. classifies HTTP, rate-limit, response, persistence, and unexpected errors accurately without fabricating failedCount', async () => {
    expect(
      classifyIngestionError(
        new IngestionHttpError({
          message: 'Rate limited',
          statusCode: 503,
          code: 'HTTP_RATE_LIMITED',
          retryable: true,
          targetHost: 'api.example.com',
          httpStatus: 429,
        }),
      ).code,
    ).toBe('PROVIDER_RATE_LIMITED');

    expect(
      classifyIngestionError(
        new IngestionHttpError({
          message: 'Upstream 502',
          statusCode: 502,
          code: 'HTTP_UPSTREAM_ERROR',
          retryable: true,
          targetHost: 'api.example.com',
          httpStatus: 502,
        }),
      ).code,
    ).toBe('PROVIDER_HTTP_ERROR');

    expect(
      classifyIngestionError(
        new IngestionHttpError({
          message: 'Malformed JSON body',
          statusCode: 502,
          code: 'INVALID_JSON',
          retryable: false,
          targetHost: 'api.example.com',
        }),
      ).code,
    ).toBe('PROVIDER_RESPONSE_INVALID');

    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-fail-classify',
        name: 'Fail Classify Lever',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'fail-classify' },
      },
      mock.client,
    );

    const rateLimitAdapter: OpportunitySourceAdapter<unknown> = {
      provider: 'LEVER',
      async fetchPublishedRecords() {
        throw new IngestionHttpError({
          message:
            'Blocked with Bearer sk_secret_val_999 at https://user:pw123@api.lever.co/v0/postings?api_key=leak999',
          statusCode: 429,
          code: 'HTTP_RATE_LIMITED',
          retryable: false,
          targetHost: 'api.lever.co',
          httpStatus: 429,
        });
      },
      extractExternalId: () => null,
      normalizeRecord: () => ({ kind: 'filtered', reason: 'unused' }),
    };

    const summary = await executeSourceAdapter(
      rateLimitAdapter,
      makeSourceMeta(source),
      { httpClient: buildTestHttpClient() },
      { db: mock.client },
    );

    expect(summary.status).toBe('FAILED');
    expect(summary.completedCompletely).toBe(false);
    expect(summary.fetchedCount).toBe(0);
    expect(summary.failedCount).toBe(0); // Do not fabricate item failure count when fetch itself failed
    expect(summary.errorCode).toBe('PROVIDER_RATE_LIMITED');
    expect(summary.errorSummary).not.toContain('sk_secret_val_999');
    expect(summary.errorSummary).not.toContain('pw123');
    expect(summary.errorSummary).not.toContain('leak999');
    expect(summary.errorSummary).toContain('[REDACTED]');

    const savedSource = mock.getSources()[0];
    expect(savedSource?.consecutiveFailures).toBe(1);
    expect(savedSource?.lastErrorSummary).toContain('[REDACTED]');
    expect(savedSource?.lastErrorSummary).not.toContain('sk_secret_val_999');
  });

  it('4. transitions persisted IngestionRun to terminal FAILED even when reconciliation throws an unexpected exception', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-reconcile-crash',
        name: 'Reconcile Crash Ashby',
        provider: 'ASHBY',
        enabled: true,
        config: { boardName: 'crash-board' },
      },
      mock.client,
    );

    // Fail only transactions touching ingestionRun.update inside reconcile, leaving fallback direct update alive
    const realTransaction = mock.client.$transaction.bind(mock.client);
    vi.spyOn(mock.client, '$transaction').mockImplementation((async (
      fn: Parameters<typeof realTransaction>[0],
    ) => {
      return realTransaction((tx) => {
        const txWithFailingRunUpdate = {
          ...tx,
          ingestionRun: {
            ...tx.ingestionRun,
            update: (async () => {
              const err = new Error('Simulated DB transaction timeout during reconciliation') as Error & {
                code: string;
              };
              err.code = 'P2028';
              throw err;
            }) as unknown as typeof tx.ingestionRun.update,
          },
        };
        return fn(txWithFailingRunUpdate);
      });
    }) as typeof realTransaction);

    const adapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'ASHBY',
      async fetchPublishedRecords() {
        return {
          items: [{ id: 'ext-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Persisted Before Crash'),
      }),
    };

    const result = await executeSourceAdapter(
      adapter,
      makeSourceMeta(source),
      { httpClient: buildTestHttpClient() },
      { db: mock.client },
    );

    expect(result.status).toBe('FAILED');
    expect(result.completedCompletely).toBe(false);
    expect(result.errorCode).toBe('PERSISTENCE_ERROR');
    expect(result.fetchedCount).toBe(1);
    expect(result.createdCount).toBe(1); // Count accumulated before crash is preserved!
    expect(result.markedMissingCount).toBe(0);

    const dbRun = mock.getIngestionRuns()[0];
    expect(dbRun?.status).toBe('FAILED');
    expect(dbRun?.finishedAt).toBeInstanceOf(Date);
    expect(dbRun?.durationMs).toBeGreaterThanOrEqual(0);
    expect(dbRun?.createdCount).toBe(1);
    expect(dbRun?.errorCode).toBe('PERSISTENCE_ERROR');
  });

  it('5. caps and sanitizes long error messages with secrets on storage and run-history readback', async () => {
    const mock = createInMemoryPrismaMock();
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-sanitize-long',
        name: 'Long Error GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'long-err' },
      },
      mock.client,
    );

    const hugeSecretMsg = `Bearer secretABC999 cookie=sessionCookie123 ${'x'.repeat(800)}`;
    const sanitized = sanitizeIngestionErrorMessage(hugeSecretMsg);
    expect(sanitized.length).toBeLessThanOrEqual(MAX_INGESTION_ERROR_SUMMARY_LENGTH);
    expect(sanitized).not.toContain('secretABC999');
    expect(sanitized).not.toContain('sessionCookie123');
    expect(sanitized).toContain('[REDACTED]');

    await mock.client.ingestionRun.create({
      data: {
        sourceId: source.id,
        startedAt: new Date('2026-12-15T09:00:00.000Z'),
        finishedAt: new Date('2026-12-15T09:00:02.500Z'),
        status: 'FAILED',
        completedCompletely: false,
        errorCode: 'PROVIDER_HTTP_ERROR',
        errorSummary: hugeSecretMsg,
      },
    });

    const history = await listSourceIngestionRuns(source.id, {}, mock.client);
    expect(history.items).toHaveLength(1);
    expect(history.items[0]?.durationMs).toBe(2500);
    expect(history.items[0]?.errorSummary).toBe(sanitized);
    expect(history.items[0]?.errorSummary).not.toContain('secretABC999');
    expect(Object.keys(history.items[0] ?? {})).not.toContain('config');
    expect(Object.keys(history.items[0] ?? {})).not.toContain('rawPayload');
  });

  it('6. retrieves source-scoped run history ordered deterministically by startedAt DESC with bounded pagination and strict source isolation', async () => {
    const mock = createInMemoryPrismaMock();
    const srcA = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-history-a',
        name: 'History Source A',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'hist-a' },
      },
      mock.client,
    );
    const srcB = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-history-b',
        name: 'History Source B',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'hist-b' },
      },
      mock.client,
    );

    const runA1 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcA.id,
        startedAt: new Date('2026-12-15T08:00:00.000Z'),
        finishedAt: new Date('2026-12-15T08:00:05.000Z'),
        durationMs: 5000,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 10,
        createdCount: 10,
      },
    });
    const runA2 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcA.id,
        startedAt: new Date('2026-12-15T10:00:00.000Z'),
        finishedAt: new Date('2026-12-15T10:00:01.000Z'),
        durationMs: 1000,
        status: 'PARTIAL',
        completedCompletely: false,
        fetchedCount: 5,
        createdCount: 3,
        invalidCount: 1,
        failedCount: 2,
        errorCode: 'PARTIAL_ITEM_FAILURES',
        errorSummary: '2 items failed',
      },
    });
    const runA3 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcA.id,
        startedAt: new Date('2026-12-15T09:00:00.000Z'),
        finishedAt: new Date('2026-12-15T09:00:03.000Z'),
        durationMs: 3000,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 10,
        updatedCount: 10,
      },
    });
    const runB1 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcB.id,
        startedAt: new Date('2026-12-15T11:00:00.000Z'),
        finishedAt: new Date('2026-12-15T11:00:02.000Z'),
        durationMs: 2000,
        status: 'SUCCESS',
        completedCompletely: true,
        fetchedCount: 4,
        createdCount: 4,
      },
    });

    // Page 1, limit 2 -> runA2 (10:00), runA3 (09:00)
    const page1 = await listSourceIngestionRuns(srcA.id, { page: 1, limit: 2 }, mock.client);
    expect(page1.total).toBe(3);
    expect(page1.totalPages).toBe(2);
    expect(page1.items.map((r) => r.id)).toEqual([runA2.id, runA3.id]);

    // Page 2, limit 2 -> runA1 (08:00)
    const page2 = await listSourceIngestionRuns(srcA.id, { page: 2, limit: 2 }, mock.client);
    expect(page2.items.map((r) => r.id)).toEqual([runA1.id]);

    // Status filter scoped strictly to srcA
    const partialOnly = await listSourceIngestionRuns(
      srcA.id,
      { status: 'PARTIAL' },
      mock.client,
    );
    expect(partialOnly.total).toBe(1);
    expect(partialOnly.items[0]?.id).toBe(runA2.id);
    expect(partialOnly.items[0]?.invalidCount).toBe(1);

    // Cross-source isolation: requesting Source B's run ID under Source A must throw NotFoundError
    await expect(getSourceIngestionRunById(srcA.id, runB1.id, mock.client)).rejects.toThrow(
      NotFoundError,
    );
    const ownRunB = await getSourceIngestionRunById(srcB.id, runB1.id, mock.client);
    expect(ownRunB.sourceId).toBe(srcB.id);

    // Bounds & input validation
    await expect(listSourceIngestionRuns('   ', {}, mock.client)).rejects.toThrow(BadRequestError);
    await expect(listSourceIngestionRuns('missing-src', {}, mock.client)).rejects.toThrow(
      NotFoundError,
    );
    await expect(listSourceIngestionRuns(srcA.id, { limit: 500 }, mock.client)).rejects.toThrow();
  });

  it('7. executes concurrent batches safely with per-source locking, failure isolation, and zero dry-run writes', async () => {
    const mock = createInMemoryPrismaMock();
    const lockGate = createDeferred<void>();

    const s1 = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-batch-iso-1',
        name: 'Batch 1',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'batch-1' },
      },
      mock.client,
    );
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-batch-iso-2',
        name: 'Batch 2',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'batch-2' },
      },
      mock.client,
    );
    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-batch-iso-3',
        name: 'Batch 3',
        provider: 'ASHBY',
        enabled: true,
        config: { boardName: 'batch-3' },
      },
      mock.client,
    );

    const ghSlowAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'GREENHOUSE',
      async fetchPublishedRecords(): Promise<AdapterFetchResult<{ id: string }>> {
        await lockGate.promise;
        return {
          items: [{ id: 'gh-iso-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Batch 1 OK'),
      }),
    };

    const leverFailAdapter: OpportunitySourceAdapter<unknown> = {
      provider: 'LEVER',
      async fetchPublishedRecords() {
        throw new Error('Upstream Lever crash');
      },
      extractExternalId: () => null,
      normalizeRecord: () => ({ kind: 'filtered', reason: 'unused' }),
    };

    const ashbyOkAdapter: OpportunitySourceAdapter<{ id: string }> = {
      provider: 'ASHBY',
      async fetchPublishedRecords() {
        return {
          items: [{ id: 'as-iso-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
      extractExternalId: (r) => r.id,
      normalizeRecord: (r) => ({
        kind: 'opportunity',
        externalId: r.id,
        input: makeCandidate(r.id, 'Batch 3 OK'),
      }),
    };

    const registry = createAdapterRegistry(
      DEFAULT_ADAPTER_REGISTRATIONS.map((reg) => {
        if (reg.provider === 'GREENHOUSE') {
          return { ...reg, adapter: ghSlowAdapter as OpportunitySourceAdapter<unknown> };
        }
        if (reg.provider === 'LEVER') {
          return { ...reg, adapter: leverFailAdapter as OpportunitySourceAdapter<unknown> };
        }
        if (reg.provider === 'ASHBY') {
          return { ...reg, adapter: ashbyOkAdapter as OpportunitySourceAdapter<unknown> };
        }
        return reg;
      }),
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry,
      activeSourceIds: new Set(),
    });

    // Dry run produces zero IngestionRun rows
    const dryBatch = await orchestrator.runBatch({ dryRun: true });
    expect(dryBatch.dryRunValidCount).toBe(3);
    expect(mock.getIngestionRuns()).toHaveLength(0);

    // Start live batch while overlapping attempt hits s1
    const liveBatchPromise = orchestrator.runBatch({ concurrency: 2 });
    await new Promise((resolve) => setTimeout(resolve, 15));

    const duplicateAttempt = await orchestrator.runSourceById(s1.id);
    expect(duplicateAttempt.status).toBe('SKIPPED_ALREADY_RUNNING');

    lockGate.resolve();
    const liveBatch = await liveBatchPromise;

    expect(liveBatch.successCount).toBe(2);
    expect(liveBatch.failedCount).toBe(1);
    expect(liveBatch.executedCount).toBe(3);
    // Exactly 1 IngestionRun per source in batch; duplicate overlapping call created zero extra runs
    expect(mock.getIngestionRuns()).toHaveLength(3);
    expect(mock.getIngestionRuns().every((r) => r.status !== 'RUNNING')).toBe(true);
    expect(mock.getOpportunities()).toHaveLength(2);
  });
});
