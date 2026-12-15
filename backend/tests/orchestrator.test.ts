import { describe, expect, it, vi } from 'vitest';
import {
  createSourceIngestionOrchestrator,
  sanitizeIngestionErrorMessage,
} from '../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import type {
  AdapterExecutionContext,
  AdapterFetchResult,
  OpportunitySourceAdapter,
  SourceMetadata,
  SourceProvider,
} from '../src/ingestion/types.js';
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

function makeCandidateRecord(
  externalId: string,
  title: string,
  urlSuffix: string,
) {
  return {
    externalId,
    title,
    organization: 'Test Org',
    category: 'INTERNSHIP' as const,
    description: `Verified opportunity description for ${title}.`,
    applicationUrl: `https://jobs.example.com/opportunities/${urlSuffix}`,
    countryCode: 'IN',
    location: 'Bengaluru, India',
    workMode: 'HYBRID' as const,
    skills: ['TypeScript'],
    status: 'OPEN' as const,
  };
}

function createMockAdapter(
  provider: SourceProvider,
  handler: (
    source: SourceMetadata,
    ctx: AdapterExecutionContext,
  ) => Promise<AdapterFetchResult<Record<string, unknown>>>,
  options?: {
    normalize?: (
      rawRecord: Record<string, unknown>,
      source: SourceMetadata,
    ) => ReturnType<OpportunitySourceAdapter<Record<string, unknown>>['normalizeRecord']>;
  },
): OpportunitySourceAdapter<Record<string, unknown>> {
  return {
    provider,
    fetchPublishedRecords: handler,
    extractExternalId(rawRecord) {
      return typeof rawRecord.externalId === 'string' ? rawRecord.externalId : null;
    },
    normalizeRecord(rawRecord, source) {
      if (options?.normalize) {
        return options.normalize(rawRecord, source);
      }
      if (rawRecord.invalid === true) {
        return {
          kind: 'invalid',
          externalId: String(rawRecord.externalId ?? 'bad-id'),
          reason: 'Malformed test payload',
        };
      }
      const externalId = String(rawRecord.externalId);
      return {
        kind: 'opportunity',
        externalId,
        input: {
          sourceTitle: String(rawRecord.title),
          sourceUrl: String(rawRecord.applicationUrl),
          title: String(rawRecord.title),
          organization: String(rawRecord.organization ?? 'Test Org'),
          category: 'INTERNSHIP',
          description: String(rawRecord.description),
          applicationUrl: String(rawRecord.applicationUrl),
          countryCode: String(rawRecord.countryCode ?? 'IN'),
          location: rawRecord.location ? String(rawRecord.location) : null,
          workMode: 'HYBRID',
          employmentType: null,
          eligibilityCriteria: null,
          degreeRequirements: [],
          graduationYears: [],
          applicationDeadline: null,
          sourceDeadlineText: null,
          publishedAt: null,
          sourceUpdatedAt: null,
          lastVerifiedAt: new Date('2026-12-15T10:00:00.000Z'),
          status: 'OPEN',
          explicitClosureEvidence: false,
          explicitReopenEvidence: false,
          skills: Array.isArray(rawRecord.skills) ? (rawRecord.skills as string[]) : [],
          rawPayload: { externalId },
        },
      };
    },
  };
}

function buildRegistryWithOverrides(
  overrides: Partial<
    Record<SourceProvider, OpportunitySourceAdapter<Record<string, unknown>>>
  >,
) {
  return createAdapterRegistry(
    DEFAULT_ADAPTER_REGISTRATIONS.map((reg) => {
      const override = overrides[reg.provider];
      return override
        ? {
            ...reg,
            adapter: override as OpportunitySourceAdapter<unknown>,
          }
        : reg;
    }),
  );
}

describe('Source Ingestion Orchestrator (M3.5.2)', () => {
  it('1. executes a single enabled source by ID, passes validated config with defaults, and persists opportunities', async () => {
    const mock = createInMemoryPrismaMock();
    const seenMetadata: SourceMetadata[] = [];

    const ghAdapter = createMockAdapter('GREENHOUSE', async (source) => {
      seenMetadata.push(source);
      return {
        items: [makeCandidateRecord('gh-1', 'Backend Engineering Intern', 'gh-1')],
        completedCompletely: true,
        fetchedCount: 1,
      };
    });

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-acme',
        name: 'Acme Greenhouse',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: '  acme-board  ' },
      },
      mock.client,
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({ GREENHOUSE: ghAdapter }),
      activeSourceIds: new Set(),
    });

    const outcome = await orchestrator.runSourceById(source.id);

    expect(outcome.status).toBe('SUCCESS');
    expect(outcome.executed).toBe(true);
    expect(outcome.completedCompletely).toBe(true);
    expect(outcome.summary?.createdCount).toBe(1);
    expect(outcome.errorCode).toBeNull();
    expect(outcome.errorMessage).toBeNull();

    // Validated config should have defaults & trimmed values applied before reaching adapter
    expect(seenMetadata).toHaveLength(1);
    expect(seenMetadata[0]?.config).toEqual({
      boardSlug: 'acme-board',
      includeOtherRoles: false,
      maxDescriptionLength: 16000,
    });

    expect(mock.getOpportunities()).toHaveLength(1);
    expect(mock.getIngestionRuns()).toHaveLength(1);
    expect(mock.getIngestionRuns()[0]?.status).toBe('SUCCESS');

    await expect(orchestrator.runSourceById('nonexistent-id')).rejects.toThrow(NotFoundError);
    await expect(orchestrator.runSourceById('   ')).rejects.toThrow(BadRequestError);
  });

  it('2. batch execution runs multiple enabled sources while excluding disabled sources without failing', async () => {
    const mock = createInMemoryPrismaMock();

    const ghAdapter = createMockAdapter('GREENHOUSE', async () => ({
      items: [makeCandidateRecord('gh-1', 'ML Systems Intern', 'ml-sys')],
      completedCompletely: true,
      fetchedCount: 1,
    }));

    const leverAdapter = createMockAdapter('LEVER', async () => ({
      items: [makeCandidateRecord('lv-1', 'Platform Fellow', 'platform-fellow')],
      completedCompletely: true,
      fetchedCount: 1,
    }));

    const ashbySpy = vi.fn(async () => ({
      items: [makeCandidateRecord('as-1', 'Disabled Role', 'disabled')],
      completedCompletely: true,
      fetchedCount: 1,
    }));
    const ashbyMock = createMockAdapter('ASHBY', ashbySpy);

    const s1 = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-enabled',
        name: 'Enabled GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'enabled-gh' },
      },
      mock.client,
    );
    const s2 = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-enabled',
        name: 'Enabled Lever',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'enabled-lever' },
      },
      mock.client,
    );
    const s3 = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'ashby-disabled',
        name: 'Disabled Ashby',
        provider: 'ASHBY',
        enabled: false,
        config: { boardName: 'disabled-ashby' },
      },
      mock.client,
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({
        GREENHOUSE: ghAdapter,
        LEVER: leverAdapter,
        ASHBY: ashbyMock,
      }),
      activeSourceIds: new Set(),
    });

    const batch = await orchestrator.runBatch();
    expect(batch.totalRequested).toBe(2);
    expect(batch.executedCount).toBe(2);
    expect(batch.successCount).toBe(2);
    expect(batch.skippedDisabledCount).toBe(0);
    expect(ashbySpy).not.toHaveBeenCalled();
    expect(mock.getOpportunities()).toHaveLength(2);

    // Passing disabled source explicitly via sourceIds or single-source returns SKIPPED_DISABLED without executing
    const explicitBatch = await orchestrator.runBatch({
      sourceIds: [s1.id, s2.id, s3.id],
    });
    expect(explicitBatch.totalRequested).toBe(3);
    expect(explicitBatch.skippedDisabledCount).toBe(1);
    const disabledOutcome = explicitBatch.results.find((r) => r.sourceId === s3.id);
    expect(disabledOutcome?.status).toBe('SKIPPED_DISABLED');
    expect(disabledOutcome?.executed).toBe(false);
    expect(ashbySpy).not.toHaveBeenCalled();

    const singleDisabled = await orchestrator.runSourceById(s3.id);
    expect(singleDisabled.status).toBe('SKIPPED_DISABLED');
    expect(singleDisabled.executed).toBe(false);
    expect(ashbySpy).not.toHaveBeenCalled();
  });

  it('3. refuses unsupported providers, invalid configs, and adapter/provider conflicts without silent skipping or blocking healthy sources', async () => {
    const mock = createInMemoryPrismaMock();

    const ghAdapter = createMockAdapter('GREENHOUSE', async () => ({
      items: [makeCandidateRecord('gh-ok', 'Healthy Intern', 'healthy')],
      completedCompletely: true,
      fetchedCount: 1,
    }));

    await createOrUpdateSourceDefinition(
      {
        sourceKey: '01-unsupported-usajobs',
        name: 'USAJobs Source',
        provider: 'USAJOBS',
        enabled: true,
        config: {},
      },
      mock.client,
    );
    await createOrUpdateSourceDefinition(
      {
        sourceKey: '02-invalid-lever',
        name: 'Broken Lever Config',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'invalid slug with spaces', region: 'mars' },
      },
      mock.client,
    );
    await createOrUpdateSourceDefinition(
      {
        sourceKey: '03-healthy-gh',
        name: 'Healthy GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'healthy-gh' },
      },
      mock.client,
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({ GREENHOUSE: ghAdapter }),
      activeSourceIds: new Set(),
    });

    const batch = await orchestrator.runBatch();

    expect(batch.totalRequested).toBe(3);
    expect(batch.successCount).toBe(1);
    expect(batch.failedCount).toBe(2);
    expect(batch.executedCount).toBe(1);

    const unsupportedOutcome = batch.results.find((r) => r.sourceKey === '01-unsupported-usajobs');
    expect(unsupportedOutcome?.status).toBe('FAILED');
    expect(unsupportedOutcome?.errorCode).toBe('UNSUPPORTED_SOURCE_PROVIDER');

    const invalidOutcome = batch.results.find((r) => r.sourceKey === '02-invalid-lever');
    expect(invalidOutcome?.status).toBe('FAILED');
    expect(invalidOutcome?.errorCode).toBe('INVALID_LEVER_CONFIG');

    const healthyOutcome = batch.results.find((r) => r.sourceKey === '03-healthy-gh');
    expect(healthyOutcome?.status).toBe('SUCCESS');

    // Only healthy source should have created an IngestionRun and Opportunity
    expect(mock.getIngestionRuns()).toHaveLength(1);
    expect(mock.getOpportunities()).toHaveLength(1);

    // Mismatched provider returned by a custom registry fails safely instead of executing wrong adapter
    const fakeRegistry = {
      has: () => true,
      resolve: () => ghAdapter,
      resolveForSource: () => ghAdapter,
      listProviders: () => ['LEVER'] as SourceProvider[],
      listRegistrations: () => [],
      validateSourceConfig: () => ({ siteSlug: 'ok' }),
    };

    const mismatchOrch = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: fakeRegistry,
      activeSourceIds: new Set(),
    });

    const mismatchBatch = await mismatchOrch.runBatch({
      sources: [
        {
          id: 'src-conflict',
          sourceKey: 'lever-conflict',
          name: 'Conflict Source',
          provider: 'LEVER',
          baseUrl: null,
          boardUrl: null,
          enabled: true,
          pollIntervalMinutes: 360,
          config: { siteSlug: 'ok' },
        },
      ],
    });
    expect(mismatchBatch.results[0]?.status).toBe('FAILED');
    expect(mismatchBatch.results[0]?.errorCode).toBe('ADAPTER_PROVIDER_CONFLICT');
  });

  it('4. enforces bounded concurrency across batches and validates concurrency bounds', async () => {
    const mock = createInMemoryPrismaMock();
    let activeCount = 0;
    let maxObservedConcurrency = 0;

    const slowGhAdapter = createMockAdapter('GREENHOUSE', async (source) => {
      activeCount += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeCount);
      await new Promise((resolve) => setTimeout(resolve, 25));
      activeCount -= 1;
      return {
        items: [makeCandidateRecord(`${source.sourceKey}-1`, `Role ${source.sourceKey}`, source.sourceKey)],
        completedCompletely: true,
        fetchedCount: 1,
      };
    });

    for (let i = 1; i <= 6; i += 1) {
      await createOrUpdateSourceDefinition(
        {
          sourceKey: `gh-batch-${i}`,
          name: `GH ${i}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `board-${i}` },
        },
        mock.client,
      );
    }

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({ GREENHOUSE: slowGhAdapter }),
      activeSourceIds: new Set(),
    });

    const batch = await orchestrator.runBatch({ concurrency: 2 });

    expect(batch.concurrency).toBe(2);
    expect(batch.successCount).toBe(6);
    expect(maxObservedConcurrency).toBe(2);
    expect(mock.getOpportunities()).toHaveLength(6);

    await expect(orchestrator.runBatch({ concurrency: 0 })).rejects.toThrow(BadRequestError);
    await expect(orchestrator.runBatch({ concurrency: 11 })).rejects.toThrow(BadRequestError);
  });

  it('5. prevents overlapping in-process executions for the same source and releases lock on completion or failure', async () => {
    const mock = createInMemoryPrismaMock();
    const gate = createDeferred<void>();
    let fetchCalls = 0;
    let shouldFail = false;

    const controlledAdapter = createMockAdapter('GREENHOUSE', async () => {
      fetchCalls += 1;
      await gate.promise;
      if (shouldFail) {
        throw new Error('Upstream network failure');
      }
      return {
        items: [makeCandidateRecord('gh-lock-1', 'Locked Role', 'locked-role')],
        completedCompletely: true,
        fetchedCount: 1,
      };
    });

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-lock-test',
        name: 'Lock Test',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'lock-board' },
      },
      mock.client,
    );

    const activeSourceIds = new Set<string>();
    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({ GREENHOUSE: controlledAdapter }),
      activeSourceIds,
    });

    const firstPromise = orchestrator.runSourceById(source.id);
    // Allow first call's DB lookup to settle so the adapter enters fetchPublishedRecords
    await new Promise((resolve) => setTimeout(resolve, 10));

    const overlappingSecond = await orchestrator.runSourceById(source.id);
    expect(overlappingSecond.status).toBe('SKIPPED_ALREADY_RUNNING');
    expect(overlappingSecond.executed).toBe(false);
    expect(overlappingSecond.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
    expect(fetchCalls).toBe(1);

    shouldFail = true;
    gate.resolve();
    const firstResult = await firstPromise;
    expect(firstResult.status).toBe('FAILED');
    expect(activeSourceIds.size).toBe(0);

    // Lock must be released after failure so a new run succeeds cleanly
    shouldFail = false;
    const thirdResult = await orchestrator.runSourceById(source.id);
    expect(thirdResult.status).toBe('SUCCESS');
    expect(fetchCalls).toBe(2);
    expect(mock.getIngestionRuns()).toHaveLength(2);
  });

  it('6. dry-run validates resolution and configuration with zero adapter fetches and zero database writes', async () => {
    const mock = createInMemoryPrismaMock();
    const ghSpy = vi.fn(async () => ({
      items: [makeCandidateRecord('gh-dry-1', 'Should Not Run', 'dry')],
      completedCompletely: true,
      fetchedCount: 1,
    }));

    const validSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-dry-valid',
        name: 'Valid GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'dry-board' },
      },
      mock.client,
    );
    const disabledSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-dry-disabled',
        name: 'Disabled GH',
        provider: 'GREENHOUSE',
        enabled: false,
        config: { boardSlug: 'dry-disabled' },
      },
      mock.client,
    );
    const invalidSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-dry-invalid',
        name: 'Invalid Lever',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'invalid space' },
      },
      mock.client,
    );

    const beforeSources = mock.getSources();

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({
        GREENHOUSE: createMockAdapter('GREENHOUSE', ghSpy),
      }),
      activeSourceIds: new Set(),
    });

    const singleDry = await orchestrator.runSourceById(validSource.id, { dryRun: true });
    expect(singleDry.status).toBe('DRY_RUN_VALID');
    expect(singleDry.dryRun).toBe(true);
    expect(singleDry.executed).toBe(false);

    const batchDry = await orchestrator.runBatch({
      sourceIds: [validSource.id, disabledSource.id, invalidSource.id],
      dryRun: true,
    });

    expect(batchDry.dryRun).toBe(true);
    expect(batchDry.dryRunValidCount).toBe(1);
    expect(batchDry.skippedDisabledCount).toBe(1);
    expect(batchDry.failedCount).toBe(1);
    expect(batchDry.executedCount).toBe(0);

    expect(ghSpy).not.toHaveBeenCalled();
    expect(mock.getIngestionRuns()).toHaveLength(0);
    expect(mock.getOpportunities()).toHaveLength(0);
    expect(mock.getOpportunitySourceRecords()).toHaveLength(0);
    expect(mock.getSources()).toEqual(beforeSources);
  });

  it('7. preserves missing-record reconciliation invariants across failed, partial, and complete runs and isolates source failures', async () => {
    const mock = createInMemoryPrismaMock();
    let mode: 'initial_complete' | 'fatal_error' | 'partial_invalid' | 'incomplete_page' | 'missing_complete' =
      'initial_complete';

    const adapter = createMockAdapter('GREENHOUSE', async () => {
      if (mode === 'fatal_error') {
        throw new Error('Upstream 503 outage');
      }
      if (mode === 'partial_invalid') {
        return {
          items: [
            makeCandidateRecord('ext-1', 'Intern One', 'intern-1'),
            { externalId: 'ext-bad', invalid: true },
          ],
          completedCompletely: true,
          fetchedCount: 2,
        };
      }
      if (mode === 'incomplete_page') {
        return {
          items: [makeCandidateRecord('ext-1', 'Intern One', 'intern-1')],
          completedCompletely: false,
          fetchedCount: 1,
          skippedOrFailedPages: 1,
        };
      }
      if (mode === 'missing_complete') {
        return {
          items: [makeCandidateRecord('ext-1', 'Intern One', 'intern-1')],
          completedCompletely: true,
          fetchedCount: 1,
        };
      }
      return {
        items: [
          makeCandidateRecord('ext-1', 'Intern One', 'intern-1'),
          makeCandidateRecord('ext-2', 'Intern Two', 'intern-2'),
        ],
        completedCompletely: true,
        fetchedCount: 2,
      };
    });

    const failingSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-reconcile',
        name: 'Reconcile GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'reconcile-gh' },
      },
      mock.client,
    );
    const siblingSource = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-sibling',
        name: 'Sibling Lever',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'sibling-lever' },
      },
      mock.client,
    );

    const siblingAdapter = createMockAdapter('LEVER', async () => ({
      items: [makeCandidateRecord('lv-ok', 'Sibling Fellow', 'sibling-fellow')],
      completedCompletely: true,
      fetchedCount: 1,
    }));

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({
        GREENHOUSE: adapter,
        LEVER: siblingAdapter,
      }),
      activeSourceIds: new Set(),
    });

    // Run 1: initial complete run discovers ext-1 & ext-2
    const initRes = await orchestrator.runSourceById(failingSource.id);
    expect(initRes.status).toBe('SUCCESS');
    expect(mock.getOpportunitySourceRecords()).toHaveLength(2);

    // Run 2: fatal error batch -> sibling still succeeds; ext-2 remains ACTIVE (missing count 0)
    mode = 'fatal_error';
    const fatalBatch = await orchestrator.runBatch({ missingThreshold: 2 });
    expect(fatalBatch.failedCount).toBe(1);
    expect(fatalBatch.successCount).toBe(1);
    expect(fatalBatch.markedMissingTotal).toBe(0);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'ext-2')?.availability,
    ).toBe('ACTIVE');
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'ext-2')
        ?.consecutiveMissingRuns,
    ).toBe(0);

    // Run 3: partial invalid item -> ext-2 still untouched (ACTIVE, 0)
    mode = 'partial_invalid';
    const partialRes = await orchestrator.runSourceById(failingSource.id, {
      missingThreshold: 2,
    });
    expect(partialRes.status).toBe('PARTIAL');
    expect(partialRes.completedCompletely).toBe(false);
    expect(partialRes.summary?.markedMissingCount).toBe(0);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'ext-2')?.availability,
    ).toBe('ACTIVE');

    // Run 4: incomplete pagination (`completedCompletely: false`) -> PARTIAL, ext-2 untouched
    mode = 'incomplete_page';
    const incompleteRes = await orchestrator.runSourceById(failingSource.id, {
      missingThreshold: 2,
    });
    expect(incompleteRes.status).toBe('PARTIAL');
    expect(incompleteRes.summary?.markedMissingCount).toBe(0);

    // Runs 5 & 6: two complete SUCCESS runs missing ext-2 -> threshold 2 marks ext-2 MISSING
    mode = 'missing_complete';
    const completeMiss1 = await orchestrator.runSourceById(failingSource.id, {
      missingThreshold: 2,
    });
    expect(completeMiss1.status).toBe('SUCCESS');
    expect(completeMiss1.summary?.markedMissingCount).toBe(0);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'ext-2')
        ?.consecutiveMissingRuns,
    ).toBe(1);

    const completeMiss2 = await orchestrator.runBatch({
      sourceIds: [failingSource.id, siblingSource.id],
      missingThreshold: 2,
    });
    expect(completeMiss2.successCount).toBe(2);
    expect(completeMiss2.markedMissingTotal).toBe(1);
    expect(
      mock.getOpportunitySourceRecords().find((sr) => sr.externalId === 'ext-2')?.availability,
    ).toBe('MISSING');
  });

  it('8. handles empty source collections and redacts secret values in captured errors', async () => {
    const mock = createInMemoryPrismaMock();

    const leakingAdapter = createMockAdapter('GREENHOUSE', async () => {
      throw new Error(
        'Request failed with Bearer ghp_secretTokenValue123 against https://admin:topsecret@api.example.com/jobs?api_key=leakMe999&token=secretTok',
      );
    });

    await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-leaking-err',
        name: 'Error Test',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'leak-board' },
      },
      mock.client,
    );

    const orchestrator = createSourceIngestionOrchestrator({
      db: mock.client,
      registry: buildRegistryWithOverrides({ GREENHOUSE: leakingAdapter }),
      activeSourceIds: new Set(),
    });

    const emptyExplicit = await orchestrator.runBatch({ sources: [] });
    expect(emptyExplicit.totalRequested).toBe(0);
    expect(emptyExplicit.results).toEqual([]);
    expect(emptyExplicit.executedCount).toBe(0);

    const emptyIds = await orchestrator.runBatch({ sourceIds: ['  ', ''] });
    expect(emptyIds.totalRequested).toBe(0);
    expect(emptyIds.results).toEqual([]);

    const secretBatch = await orchestrator.runBatch();
    expect(secretBatch.failedCount).toBe(1);
    const errMsg = secretBatch.results[0]?.errorMessage ?? '';
    expect(errMsg).not.toContain('ghp_secretTokenValue123');
    expect(errMsg).not.toContain('topsecret');
    expect(errMsg).not.toContain('leakMe999');
    expect(errMsg).not.toContain('secretTok');
    expect(errMsg).toContain('[REDACTED]');

    // Also verify secret config keys stored manually in DB are blocked without leaking values
    const unsafeDbConfigOutcome = await orchestrator.runBatch({
      sources: [
        {
          id: 'src-secret-cfg',
          sourceKey: 'secret-cfg-source',
          name: 'Secret Config',
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          enabled: true,
          pollIntervalMinutes: 360,
          config: { boardSlug: 'ok', apiKey: 'super-secret-value-xyz' },
        },
      ],
    });
    expect(unsafeDbConfigOutcome.results[0]?.status).toBe('FAILED');
    expect(unsafeDbConfigOutcome.results[0]?.errorMessage).not.toContain(
      'super-secret-value-xyz',
    );

    expect(sanitizeIngestionErrorMessage('token=abc123 Authorization: secretPass')).toBe(
      'token=[REDACTED] Authorization: [REDACTED]',
    );
  });
});
