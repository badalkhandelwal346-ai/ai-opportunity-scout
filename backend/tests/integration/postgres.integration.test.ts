import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import {
  loadIntegrationTestEnv,
  resolveConfiguredTestDatabaseExpectations,
  type ConfiguredTestDatabaseExpectations,
} from '../../src/config/integrationEnv.js';
import {
  createTestPrismaClient,
  verifyTestDatabaseIdentity,
  type VerifiedTestDatabaseIdentity,
} from '../../src/config/testDatabase.js';
import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import { executeSourceAdapter } from '../../src/ingestion/executor.js';
import { createSourceIngestionOrchestrator } from '../../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../../src/ingestion/registry/adapterRegistry.js';
import {
  claimSourceExecution,
  recoverAbandonedRunsForSource,
} from '../../src/ingestion/sourceExecutionCoordinator.js';
import {
  createIngestionWorker,
  discoverDueSources,
} from '../../src/services/ingestionScheduler.service.js';
import type {
  AdapterFetchResult,
  IngestionHttpClientLike,
  OpportunitySourceAdapter,
} from '../../src/ingestion/types.js';
import { createAdminRetryRateLimiter } from '../../src/routes/ingestionAdmin.routes.js';
import {
  detectStaleIngestionRuns,
  recoverAbandonedSourceExecution,
  retrySourceIngestion,
} from '../../src/services/ingestionObservability.service.js';
import { getSourceIngestionRunById } from '../../src/services/ingestionRun.service.js';
import {
  saveExtractedProfile,
  updateCurrentProfile,
} from '../../src/services/profile.service.js';
import {
  acquireTransactionAdvisoryLocks,
  buildOpportunityUpsertLockPairs,
  createOrUpdateSourceDefinition,
  expirePassedDeadlines,
  getOpportunityById,
  listOpportunities,
  reconcileSourceRunCompletion,
  upsertOpportunityFromSource,
} from '../../src/services/opportunity.service.js';
import { computeOpportunityDedupeKey } from '../../src/utils/opportunityDedupe.js';
import { computeOpportunityContentDigest } from '../../src/utils/matchingDigests.js';

const EXPECTED_BRANCH = 'aos-m3-6-1-test';
const EXPECTED_DATABASE = 'neondb';
const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'm3_6_4_0_pg_integration_jwt_secret_minimum_32_chars';

interface ScopedRecordTracker {
  userIds: Set<string>;
  sourceIds: Set<string>;
  runIds: Set<string>;
  opportunityIds: Set<string>;
}

function createTracker(): ScopedRecordTracker {
  return {
    userIds: new Set<string>(),
    sourceIds: new Set<string>(),
    runIds: new Set<string>(),
    opportunityIds: new Set<string>(),
  };
}

function mergeTracker(target: ScopedRecordTracker, source: ScopedRecordTracker): void {
  for (const id of source.userIds) target.userIds.add(id);
  for (const id of source.sourceIds) target.sourceIds.add(id);
  for (const id of source.runIds) target.runIds.add(id);
  for (const id of source.opportunityIds) target.opportunityIds.add(id);
}

function makeUniqueRunTag(label: string): string {
  return `m3640-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

function createRaceBarrier(parties: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async (): Promise<void> => {
    arrived += 1;
    if (arrived >= parties) {
      release();
    }
    await gate;
  };
}

function createNoExternalNetworkHttpClient(): IngestionHttpClientLike {
  const rejectNetwork = async (): Promise<never> => {
    throw new Error('External network calls are forbidden inside PostgreSQL integration tests.');
  };
  return {
    fetchText: rejectNetwork,
    fetchJson: rejectNetwork,
  };
}

function createNoopLimiter() {
  return (_req: unknown, _res: unknown, next: () => void) => next();
}

function makeCandidate(tag: string, externalId: string, title: string, urlOverride?: string) {
  return {
    title,
    organization: `Integration Org ${tag}`,
    category: 'INTERNSHIP' as const,
    description: `Verified integration description for ${title} (${externalId}).`,
    applicationUrl: urlOverride ?? `https://jobs.example.com/integration/${tag}/${externalId}`,
    countryCode: 'IN',
    location: 'Bengaluru, India',
    workMode: 'HYBRID' as const,
    employmentType: 'Internship',
    eligibilityCriteria: null,
    degreeRequirements: [] as string[],
    graduationYears: [] as number[],
    applicationDeadline: null,
    sourceDeadlineText: null,
    publishedAt: null,
    sourceUpdatedAt: null,
    lastVerifiedAt: new Date('2026-12-16T00:00:00.000Z'),
    status: 'OPEN' as const,
    explicitClosureEvidence: false,
    explicitReopenEvidence: false,
    skills: ['TypeScript', 'PostgreSQL'],
    rawPayload: { tag, externalId, internalSnapshot: 'raw-never-exposed-via-admin-dto' },
  };
}

async function cleanupExactRecords(
  db: PrismaClient,
  tracker: ScopedRecordTracker,
): Promise<void> {
  const sourceIds = Array.from(tracker.sourceIds);
  const opportunityIds = Array.from(tracker.opportunityIds);
  const runIds = Array.from(tracker.runIds);
  const userIds = Array.from(tracker.userIds);

  // Discover child/linked Opportunity IDs generated by orchestrator/executor for tracked sources
  // strictly scoped to those tracked sourceIds before removing SourceDefinitions.
  if (sourceIds.length > 0) {
    const linkedSourceRecords = await db.opportunitySourceRecord.findMany({
      where: { sourceId: { in: sourceIds } },
      select: { opportunityId: true },
    });
    for (const row of linkedSourceRecords) {
      if (!tracker.opportunityIds.has(row.opportunityId)) {
        tracker.opportunityIds.add(row.opportunityId);
        opportunityIds.push(row.opportunityId);
      }
    }
  }

  const uniqueOppIds = Array.from(new Set(opportunityIds));

  // Respect foreign-key ordering strictly across only tracked exact IDs.
  if (uniqueOppIds.length > 0) {
    await db.opportunitySourceRecord.deleteMany({
      where: { opportunityId: { in: uniqueOppIds } },
    });
    await db.opportunitySkill.deleteMany({
      where: { opportunityId: { in: uniqueOppIds } },
    });
    await db.opportunity.deleteMany({
      where: { id: { in: uniqueOppIds } },
    });
  }

  if (runIds.length > 0) {
    await db.ingestionRun.deleteMany({
      where: { id: { in: runIds } },
    });
  }

  if (sourceIds.length > 0) {
    await db.opportunitySourceRecord.deleteMany({
      where: { sourceId: { in: sourceIds } },
    });
    await db.ingestionRun.deleteMany({
      where: { sourceId: { in: sourceIds } },
    });
    await db.sourceDefinition.deleteMany({
      where: { id: { in: sourceIds } },
    });
  }

  if (userIds.length > 0) {
    await db.user.deleteMany({
      where: { id: { in: userIds } },
    });
  }
}

async function registerUserAndGetCookie(
  app: ReturnType<typeof createApp>,
  email: string,
  fullName: string,
  tracker: ScopedRecordTracker,
): Promise<{ cookie: string; userId: string }> {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .set('Origin', FRONTEND_ORIGIN)
    .send({
      email,
      password: 'StrongPassword!123',
      fullName,
    });

  expect(res.status).toBe(201);
  const userId = String(res.body.data.user.id);
  tracker.userIds.add(userId);
  const setCookie = res.headers['set-cookie'];
  const firstHeader = Array.isArray(setCookie) ? setCookie[0] : String(setCookie);
  return {
    cookie: firstHeader.split(';')[0]!,
    userId,
  };
}

let testDb!: PrismaClient;
let verifiedIdentity!: VerifiedTestDatabaseIdentity;
let expectedIdentity!: ConfiguredTestDatabaseExpectations;
const globalTracker = createTracker();

beforeAll(async () => {
  const loaded = loadIntegrationTestEnv({
    requireOptIn: true,
    requireControlPlaneCredentials: true,
    requireEnvFile: true,
  });

  expectedIdentity = resolveConfiguredTestDatabaseExpectations();
  expect(expectedIdentity.branchName).toBe(EXPECTED_BRANCH);
  expect(expectedIdentity.databaseName).toBe(EXPECTED_DATABASE);

  const verification = await verifyTestDatabaseIdentity({
    expectedProjectId: expectedIdentity.projectId,
    expectedProjectName: expectedIdentity.projectName,
    expectedBranchName: expectedIdentity.branchName,
    expectedBranchId: expectedIdentity.branchId,
    expectedEndpointId: expectedIdentity.endpointId,
    expectedDatabaseName: expectedIdentity.databaseName,
  });

  expect(verification.identity.verified).toBe(true);
  expect(verification.identity.verificationSource).toBe('neon_control_plane');
  expect(verification.identity.projectId).toBe(expectedIdentity.projectId);
  expect(verification.identity.projectName).toBe(expectedIdentity.projectName);
  expect(verification.identity.branchName).toBe(expectedIdentity.branchName);
  expect(verification.identity.branchId).toBe(expectedIdentity.branchId);
  expect(verification.identity.endpointId).toBe(expectedIdentity.endpointId);
  expect(verification.identity.databaseName).toBe(expectedIdentity.databaseName);
  expect(verification.config.devEndpointIds).not.toContain(verification.identity.endpointId);
  expect(loaded.config.endpointId).toBe(expectedIdentity.endpointId);

  verifiedIdentity = verification.identity;
  testDb = createTestPrismaClient(verification.config.testDatabaseUrl);

  // Confirm real PostgreSQL session identity on the shared pool before running tests.
  const rows = await testDb.$queryRaw<
    Array<{
      database_name: string | null;
      neon_branch_id: string | null;
      neon_endpoint_id: string | null;
    }>
  >`
    SELECT
      current_database()::text AS database_name,
      current_setting('neon.branch_id', true) AS neon_branch_id,
      current_setting('neon.endpoint_id', true) AS neon_endpoint_id
  `;
  const pgRow = rows[0];
  expect(pgRow?.database_name).toBe(expectedIdentity.databaseName);
  expect(pgRow?.neon_branch_id).toBe(expectedIdentity.branchId);
  expect(pgRow?.neon_endpoint_id).toBe(expectedIdentity.endpointId);
});

afterAll(async () => {
  if (!testDb) {
    return;
  }

  try {
    await cleanupExactRecords(testDb, globalTracker);

    const remainingSources =
      globalTracker.sourceIds.size === 0
        ? 0
        : await testDb.sourceDefinition.count({
            where: { id: { in: Array.from(globalTracker.sourceIds) } },
          });
    const remainingOpportunities =
      globalTracker.opportunityIds.size === 0
        ? 0
        : await testDb.opportunity.count({
            where: { id: { in: Array.from(globalTracker.opportunityIds) } },
          });
    const remainingUsers =
      globalTracker.userIds.size === 0
        ? 0
        : await testDb.user.count({
            where: { id: { in: Array.from(globalTracker.userIds) } },
          });

    expect(remainingSources).toBe(0);
    expect(remainingOpportunities).toBe(0);
    expect(remainingUsers).toBe(0);
  } finally {
    await testDb.$disconnect().catch(() => undefined);
  }
});

describe('M3.6.4.0 — Real PostgreSQL Integration Suite (Isolated Neon Test Branch)', () => {
  it('A. SourceDefinition persistence: creates, reads back, verifies fields, and cleans up exact record', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('src');

    try {
      const created = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Integration Source ${tag}`,
          provider: 'GREENHOUSE',
          baseUrl: 'https://boards-api.greenhouse.io/v1/boards',
          boardUrl: `https://boards.greenhouse.io/${tag}`,
          enabled: true,
          pollIntervalMinutes: 180,
          config: { boardSlug: tag, includeOtherRoles: false },
        },
        testDb,
      );
      tracker.sourceIds.add(created.id);
      mergeTracker(globalTracker, tracker);

      const persisted = await testDb.sourceDefinition.findUnique({
        where: { id: created.id },
      });

      expect(persisted).not.toBeNull();
      expect(persisted?.id).toBe(created.id);
      expect(persisted?.sourceKey).toBe(tag);
      expect(persisted?.name).toBe(`Integration Source ${tag}`);
      expect(persisted?.provider).toBe('GREENHOUSE');
      expect(persisted?.enabled).toBe(true);
      expect(persisted?.pollIntervalMinutes).toBe(180);
      expect(persisted?.config).toEqual({ boardSlug: tag, includeOtherRoles: false });
      expect(verifiedIdentity.branchName).toBe(EXPECTED_BRANCH);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }

    const afterDelete = await testDb.sourceDefinition.findUnique({
      where: { sourceKey: tag },
    });
    expect(afterDelete).toBeNull();
  });

  it('B. IngestionRun lifecycle: persists initial RUNNING state, enforces valid/invalid transitions, and records terminal metrics/timestamps', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('run');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Lifecycle Source ${tag}`,
          provider: 'CURATED_PROGRAM',
          enabled: true,
          config: { manifestKey: 'curated-fellowships' },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      const otherSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-other`,
          name: `Other Source ${tag}`,
          provider: 'CURATED_PROGRAM',
          enabled: true,
          config: { manifestKey: 'curated-fellowships' },
        },
        testDb,
      );
      tracker.sourceIds.add(otherSource.id);
      mergeTracker(globalTracker, tracker);

      const startedAt = new Date('2026-12-16T01:00:00.000Z');
      const run = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt,
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(run.id);
      mergeTracker(globalTracker, tracker);

      // Verify initial RUNNING state in PostgreSQL
      const initialRun = await testDb.ingestionRun.findUnique({ where: { id: run.id } });
      expect(initialRun?.status).toBe('RUNNING');
      expect(initialRun?.completedCompletely).toBe(false);
      expect(initialRun?.finishedAt).toBeNull();
      expect(initialRun?.durationMs).toBeNull();

      // Invalid transition 1: wrong sourceId rejected
      await expect(
        reconcileSourceRunCompletion(
          {
            runId: run.id,
            sourceId: otherSource.id,
            status: 'SUCCESS',
            completedCompletely: true,
            fetchedCount: 1,
            createdCount: 1,
            updatedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            seenExternalIds: [],
          },
          testDb,
        ),
      ).rejects.toMatchObject({ code: 'INGESTION_RUN_SOURCE_MISMATCH' });

      // Invalid transition 2: missing runId rejected
      await expect(
        reconcileSourceRunCompletion(
          {
            runId: `${run.id}-nonexistent`,
            sourceId: source.id,
            status: 'FAILED',
            completedCompletely: false,
            fetchedCount: 0,
            createdCount: 0,
            updatedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            seenExternalIds: [],
          },
          testDb,
        ),
      ).rejects.toMatchObject({ code: 'INGESTION_RUN_NOT_FOUND' });

      // Ensure failed transitions left RUNNING state intact
      const stillRunning = await testDb.ingestionRun.findUnique({ where: { id: run.id } });
      expect(stillRunning?.status).toBe('RUNNING');
      expect(stillRunning?.finishedAt).toBeNull();

      // Valid transition: RUNNING -> SUCCESS
      const finishedAt = new Date('2026-12-16T01:00:04.250Z');
      const reconciled = await reconcileSourceRunCompletion(
        {
          runId: run.id,
          sourceId: source.id,
          status: 'SUCCESS',
          completedCompletely: true,
          fetchedCount: 5,
          createdCount: 2,
          updatedCount: 1,
          skippedCount: 2,
          failedCount: 0,
          invalidCount: 0,
          seenExternalIds: [],
          finishedAt,
        },
        testDb,
      );

      expect(reconciled.run.status).toBe('SUCCESS');
      expect(reconciled.run.completedCompletely).toBe(true);
      expect(reconciled.run.durationMs).toBe(4250);

      const safeRecord = await getSourceIngestionRunById(source.id, run.id, testDb);
      expect(safeRecord.status).toBe('SUCCESS');
      expect(safeRecord.completedCompletely).toBe(true);
      expect(safeRecord.durationMs).toBe(4250);
      expect(safeRecord.fetchedCount).toBe(5);
      expect(safeRecord.createdCount).toBe(2);
      expect(safeRecord.finishedAt?.toISOString()).toBe(finishedAt.toISOString());

      const updatedSource = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(updatedSource?.consecutiveFailures).toBe(0);
      expect(updatedSource?.lastSuccessfulRunAt).not.toBeNull();
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('C. Opportunity persistence: persists canonical opportunity, normalized OpportunitySkills, and OpportunitySourceRecord provenance', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('opp');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Opp Source ${tag}`,
          provider: 'ASHBY',
          enabled: true,
          config: { jobBoardName: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const upsertRes = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: `ext-${tag}`,
          ...makeCandidate(tag, `ext-${tag}`, `Systems Research Intern ${tag}`),
        },
        testDb,
      );
      tracker.opportunityIds.add(upsertRes.opportunity.id);
      mergeTracker(globalTracker, tracker);

      expect(upsertRes.action).toBe('created');

      const loaded = await getOpportunityById(upsertRes.opportunity.id, testDb);
      expect(loaded.title).toBe(`Systems Research Intern ${tag}`);
      expect(loaded.canonicalApplicationUrl).toBe(
        `https://jobs.example.com/integration/${tag}/ext-${tag}`,
      );
      expect(loaded.countryCode).toBe('IN');
      expect(loaded.status).toBe('OPEN');
      expect(loaded.skills.map((s) => s.normalizedName).sort()).toEqual([
        'postgresql',
        'typescript',
      ]);
      expect(loaded.sourceRecords).toHaveLength(1);
      expect(loaded.sourceRecords[0]?.externalId).toBe(`ext-${tag}`);
      expect(loaded.sourceRecords[0]?.availability).toBe('ACTIVE');

      const searchResult = await listOpportunities({ search: tag, page: 1, limit: 10 }, testDb);
      expect(searchResult.items.some((item) => item.id === loaded.id)).toBe(true);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('D. Source-record deduplication: updates same (sourceId, externalId) and merges cross-source URLs without duplicating canonical Opportunity', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('dedupe');

    try {
      const src1 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-a`,
          name: `Dedupe Source A ${tag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: `${tag}-a` },
        },
        testDb,
      );
      const src2 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-b`,
          name: `Dedupe Source B ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-b` },
        },
        testDb,
      );
      tracker.sourceIds.add(src1.id);
      tracker.sourceIds.add(src2.id);
      mergeTracker(globalTracker, tracker);

      const sharedBaseUrl = `https://careers.example.com/fellowships/${tag}`;

      // 1st submission -> created
      const first = await upsertOpportunityFromSource(
        {
          sourceId: src1.id,
          externalId: `ext-1-${tag}`,
          ...makeCandidate(tag, `ext-1-${tag}`, `Cloud Systems Fellowship ${tag}`, `${sharedBaseUrl}?utm_source=feed1`),
        },
        testDb,
      );
      tracker.opportunityIds.add(first.opportunity.id);
      mergeTracker(globalTracker, tracker);
      expect(first.action).toBe('created');

      // 2nd submission with same (src1.id, externalId) -> updated in place
      const second = await upsertOpportunityFromSource(
        {
          sourceId: src1.id,
          externalId: `ext-1-${tag}`,
          ...makeCandidate(tag, `ext-1-${tag}`, `Cloud Systems Fellowship ${tag}`, sharedBaseUrl),
          description: `Updated verified description for ${tag}.`,
        },
        testDb,
      );
      expect(second.action).toBe('updated');
      expect(second.opportunity.id).toBe(first.opportunity.id);

      // 3rd submission from src2 pointing to same canonical URL (tracking query `gh_src` stripped) -> merged_source
      const third = await upsertOpportunityFromSource(
        {
          sourceId: src2.id,
          externalId: `ext-2-${tag}`,
          ...makeCandidate(tag, `ext-2-${tag}`, `Cloud Systems Fellowship ${tag}`, `${sharedBaseUrl}?gh_src=gh_board`),
        },
        testDb,
      );
      expect(third.action).toBe('merged_source');
      expect(third.opportunity.id).toBe(first.opportunity.id);

      const oppCount = await testDb.opportunity.count({
        where: { id: first.opportunity.id },
      });
      const src1RecordCount = await testDb.opportunitySourceRecord.count({
        where: { sourceId: src1.id },
      });
      const totalLinkedRecords = await testDb.opportunitySourceRecord.count({
        where: { opportunityId: first.opportunity.id },
      });

      expect(oppCount).toBe(1);
      expect(src1RecordCount).toBe(1);
      expect(totalLinkedRecords).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('E. Complete-run reconciliation: marks repeatedly omitted source records MISSING while keeping canonical Opportunity OPEN', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('reconcile');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Reconcile Source ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let currentItems: Array<{ id: string }> = [
        { id: `keep-${tag}` },
        { id: `drop-${tag}` },
      ];

      const adapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: currentItems,
            completedCompletely: true,
            fetchedCount: currentItems.length,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Reconcile Role ${r.id}`),
        }),
      };

      const httpClient = createNoExternalNetworkHttpClient();

      // Run 1: seeds keep & drop
      const run1 = await executeSourceAdapter(
        adapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: null,
        },
        { httpClient },
        { db: testDb },
      );
      tracker.runIds.add(run1.runId);
      expect(run1.status).toBe('SUCCESS');
      expect(run1.createdCount).toBe(2);

      // Run 2 (complete): drop omitted once -> consecutiveMissingRuns=1, stays ACTIVE
      currentItems = [{ id: `keep-${tag}` }];
      const run2 = await executeSourceAdapter(
        adapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: null,
        },
        { httpClient },
        { db: testDb },
      );
      tracker.runIds.add(run2.runId);
      expect(run2.status).toBe('SUCCESS');
      expect(run2.markedMissingCount).toBe(0);

      const afterOneMiss = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `drop-${tag}` } },
      });
      expect(afterOneMiss?.availability).toBe('ACTIVE');
      expect(afterOneMiss?.consecutiveMissingRuns).toBe(1);

      // Run 3 (complete): drop omitted twice (>= DEFAULT_MISSING_RUN_THRESHOLD=2) -> MISSING, Opportunity stays OPEN
      const run3 = await executeSourceAdapter(
        adapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: null,
        },
        { httpClient },
        { db: testDb },
      );
      tracker.runIds.add(run3.runId);
      expect(run3.status).toBe('SUCCESS');
      expect(run3.markedMissingCount).toBe(1);

      const droppedRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `drop-${tag}` } },
        include: { opportunity: true },
      });
      const keptRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `keep-${tag}` } },
      });

      expect(droppedRecord?.availability).toBe('MISSING');
      expect(droppedRecord?.consecutiveMissingRuns).toBe(2);
      expect(droppedRecord?.opportunity.status).toBe('OPEN');
      expect(keptRecord?.availability).toBe('ACTIVE');
      expect(keptRecord?.consecutiveMissingRuns).toBe(0);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  }, 120_000);

  it('F. Partial-run safety: incomplete PARTIAL run does not mark missing records MISSING or alter canonical Opportunity', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('partial');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Partial Source ${tag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let mode: 'complete' | 'partial' = 'complete';
      const adapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'LEVER',
        async fetchPublishedRecords(): Promise<AdapterFetchResult<{ id: string }>> {
          if (mode === 'complete') {
            return { items: [{ id: `stay-${tag}` }], completedCompletely: true, fetchedCount: 1 };
          }
          return {
            items: [],
            completedCompletely: false,
            fetchedCount: 0,
            skippedOrFailedPages: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Partial Safeguard Role ${r.id}`),
        }),
      };

      const httpClient = createNoExternalNetworkHttpClient();
      const sourceMeta = {
        id: source.id,
        sourceKey: source.sourceKey,
        name: source.name,
        provider: 'LEVER' as const,
        baseUrl: null,
        boardUrl: null,
        pollIntervalMinutes: 360,
        config: null,
      };

      const seedRun = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(seedRun.runId);
      expect(seedRun.status).toBe('SUCCESS');

      mode = 'partial';
      const partialRun = await executeSourceAdapter(
        adapter,
        sourceMeta,
        { httpClient },
        { db: testDb, missingThreshold: 1 },
      );
      tracker.runIds.add(partialRun.runId);

      expect(partialRun.status).toBe('PARTIAL');
      expect(partialRun.completedCompletely).toBe(false);
      expect(partialRun.markedMissingCount).toBe(0);

      const record = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `stay-${tag}` } },
        include: { opportunity: true },
      });
      expect(record?.availability).toBe('ACTIVE');
      expect(record?.consecutiveMissingRuns).toBe(0);
      expect(record?.opportunity.status).toBe('OPEN');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('G. Failed-run safety: FAILED run preserves existing source records and canonical opportunities while updating failure metadata', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('failed');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Failed Source ${tag}`,
          provider: 'ASHBY',
          enabled: true,
          config: { jobBoardName: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let shouldThrow = false;
      const adapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'ASHBY',
        async fetchPublishedRecords() {
          if (shouldThrow) {
            throw new Error('Simulated upstream provider outage');
          }
          return { items: [{ id: `safe-${tag}` }], completedCompletely: true, fetchedCount: 1 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Failure Safe Role ${r.id}`),
        }),
      };

      const httpClient = createNoExternalNetworkHttpClient();
      const sourceMeta = {
        id: source.id,
        sourceKey: source.sourceKey,
        name: source.name,
        provider: 'ASHBY' as const,
        baseUrl: null,
        boardUrl: null,
        pollIntervalMinutes: 360,
        config: null,
      };

      const okRun = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(okRun.runId);
      expect(okRun.status).toBe('SUCCESS');

      shouldThrow = true;
      const failedRun = await executeSourceAdapter(
        adapter,
        sourceMeta,
        { httpClient },
        { db: testDb, missingThreshold: 1 },
      );
      tracker.runIds.add(failedRun.runId);

      expect(failedRun.status).toBe('FAILED');
      expect(failedRun.completedCompletely).toBe(false);
      expect(failedRun.markedMissingCount).toBe(0);

      const persistedRun = await testDb.ingestionRun.findUnique({ where: { id: failedRun.runId } });
      expect(persistedRun?.status).toBe('FAILED');
      expect(persistedRun?.completedCompletely).toBe(false);

      const persistedSource = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(persistedSource?.consecutiveFailures).toBe(1);
      expect(persistedSource?.lastErrorSummary).toBeTruthy();

      const record = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `safe-${tag}` } },
        include: { opportunity: true },
      });
      expect(record?.availability).toBe('ACTIVE');
      expect(record?.consecutiveMissingRuns).toBe(0);
      expect(record?.opportunity.status).toBe('OPEN');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('H. Admin read operations: verifies authn/authz, denies non-admin users, and serves source health, run history, run detail, and stale runs from PostgreSQL', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('admin-read');
    const adminEmail = `admin-${tag}@example.com`;
    const nonAdminEmail = `student-${tag}@example.com`;

    try {
      const app = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        adminEmails: [adminEmail],
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
      });

      const { cookie: adminCookie } = await registerUserAndGetCookie(
        app,
        adminEmail,
        'Admin Operator',
        tracker,
      );
      const { cookie: studentCookie } = await registerUserAndGetCookie(
        app,
        nonAdminEmail,
        'Ordinary Student',
        tracker,
      );
      mergeTracker(globalTracker, tracker);

      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Admin Read Source ${tag}`,
          provider: 'CURATED_PROGRAM',
          enabled: true,
          config: { manifestKey: 'curated-fellowships' },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const successRun = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 3 * 3_600_000),
          finishedAt: new Date(Date.now() - 3 * 3_600_000 + 1500),
          durationMs: 1500,
          status: 'SUCCESS',
          completedCompletely: true,
          fetchedCount: 4,
          createdCount: 4,
        },
      });
      const staleRun = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 120 * 60_000),
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(successRun.id);
      tracker.runIds.add(staleRun.id);
      mergeTracker(globalTracker, tracker);

      // Unauthenticated -> 401
      const unauth = await request(app).get('/api/v1/admin/ingestion/sources');
      expect(unauth.status).toBe(401);

      // Non-admin user -> 403 ADMIN_ACCESS_REQUIRED
      const deniedOverview = await request(app)
        .get('/api/v1/admin/ingestion/sources')
        .set('Cookie', studentCookie);
      expect(deniedOverview.status).toBe(403);
      expect(deniedOverview.body.error.code).toBe('ADMIN_ACCESS_REQUIRED');

      const deniedStale = await request(app)
        .get('/api/v1/admin/ingestion/stale-runs')
        .set('Cookie', studentCookie);
      expect(deniedStale.status).toBe(403);

      // Authorized admin reads
      const overviewRes = await request(app)
        .get('/api/v1/admin/ingestion/sources?limit=50')
        .set('Cookie', adminCookie);
      expect(overviewRes.status).toBe(200);
      const foundInOverview = overviewRes.body.data.items.find(
        (item: { sourceId: string }) => item.sourceId === source.id,
      );
      expect(foundInOverview).toBeDefined();
      expect(foundInOverview.hasStaleRunningRun).toBe(true);

      const healthRes = await request(app)
        .get(`/api/v1/admin/ingestion/sources/${source.id}/health`)
        .set('Cookie', adminCookie);
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.data.sourceKey).toBe(tag);
      expect(healthRes.body.data.hasActiveRunningRun).toBe(true);
      expect(healthRes.body.data.hasStaleRunningRun).toBe(true);
      expect(JSON.stringify(healthRes.body)).not.toContain('curated-fellowships');

      const runsRes = await request(app)
        .get(`/api/v1/admin/ingestion/sources/${source.id}/runs`)
        .set('Cookie', adminCookie);
      expect(runsRes.status).toBe(200);
      expect(runsRes.body.data.total).toBe(2);

      const detailRes = await request(app)
        .get(`/api/v1/admin/ingestion/sources/${source.id}/runs/${successRun.id}`)
        .set('Cookie', adminCookie);
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.id).toBe(successRun.id);
      expect(detailRes.body.data.status).toBe('SUCCESS');

      const staleRes = await request(app)
        .get(`/api/v1/admin/ingestion/stale-runs?sourceId=${source.id}&staleThresholdMinutes=30`)
        .set('Cookie', adminCookie);
      expect(staleRes.status).toBe(200);
      expect(staleRes.body.data.totalStaleCount).toBe(1);
      expect(staleRes.body.data.staleRuns[0].runId).toBe(staleRun.id);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('I. Admin retry operation: persists mock-adapter retry run, rejects ineligible runs/disabled sources, enforces authz/CSRF and rate limit (429)', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('admin-retry');
    const adminEmail = `retry-admin-${tag}@example.com`;
    const nonAdminEmail = `retry-student-${tag}@example.com`;

    try {
      const mockAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: [{ id: `retried-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Retried PostgreSQL Role ${tag}`),
        }),
      };

      const registry = createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
          reg.provider === 'GREENHOUSE'
            ? { ...reg, adapter: mockAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      );

      const orchestrator = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const app = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        adminEmails: [adminEmail],
        ingestionOrchestrator: orchestrator,
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
        adminRetryRateLimiter: createAdminRetryRateLimiter(3),
      });

      const { cookie: adminCookie } = await registerUserAndGetCookie(
        app,
        adminEmail,
        'Retry Admin',
        tracker,
      );
      const { cookie: studentCookie } = await registerUserAndGetCookie(
        app,
        nonAdminEmail,
        'Retry Student',
        tracker,
      );
      mergeTracker(globalTracker, tracker);

      const enabledSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-enabled`,
          name: `Retry Enabled ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-enabled` },
        },
        testDb,
      );
      const disabledSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-disabled`,
          name: `Retry Disabled ${tag}`,
          provider: 'GREENHOUSE',
          enabled: false,
          config: { boardSlug: `${tag}-disabled` },
        },
        testDb,
      );
      const runningSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-running`,
          name: `Retry Running ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-running` },
        },
        testDb,
      );
      tracker.sourceIds.add(enabledSource.id);
      tracker.sourceIds.add(disabledSource.id);
      tracker.sourceIds.add(runningSource.id);
      mergeTracker(globalTracker, tracker);

      const failedRun = await testDb.ingestionRun.create({
        data: {
          sourceId: enabledSource.id,
          startedAt: new Date(Date.now() - 20 * 60_000),
          finishedAt: new Date(Date.now() - 19 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
          errorCode: 'UPSTREAM_TIMEOUT',
          errorSummary: 'Simulated prior failure',
        },
      });
      const successRun = await testDb.ingestionRun.create({
        data: {
          sourceId: enabledSource.id,
          startedAt: new Date(Date.now() - 40 * 60_000),
          finishedAt: new Date(Date.now() - 39 * 60_000),
          durationMs: 60_000,
          status: 'SUCCESS',
          completedCompletely: true,
        },
      });
      const runningRun = await testDb.ingestionRun.create({
        data: {
          sourceId: runningSource.id,
          startedAt: new Date(Date.now() - 60 * 60_000),
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(failedRun.id);
      tracker.runIds.add(successRun.id);
      tracker.runIds.add(runningRun.id);
      mergeTracker(globalTracker, tracker);

      // 1. Authz & CSRF checks (before retry rate-limit middleware or handled cleanly)
      const studentRetry = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${enabledSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', studentCookie)
        .send({ runId: failedRun.id });
      expect(studentRetry.status).toBe(403);

      const badOriginRetry = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${enabledSource.id}/retry`)
        .set('Origin', 'https://evil.example.com')
        .set('Cookie', adminCookie)
        .send({ runId: failedRun.id });
      expect(badOriginRetry.status).toBe(403);

      // 2. Request 1/3 against limiter: disabled source rejected (400 SOURCE_DISABLED)
      const disabledRes = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${disabledSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({});
      expect(disabledRes.status).toBe(400);
      expect(disabledRes.body.error.code).toBe('SOURCE_DISABLED');

      // 3. Request 2/3 against limiter: RUNNING & SUCCESS restrictions
      const runningRes = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${runningSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({ runId: runningRun.id });
      expect(runningRes.status).toBe(409);
      expect(runningRes.body.error.code).toBe('SOURCE_INGESTION_IN_PROGRESS');

      const successRejectedRes = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${enabledSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({ runId: successRun.id });
      expect(successRejectedRes.status).toBe(400);
      expect(successRejectedRes.body.error.code).toBe('RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN');

      // Note: Request 1..3 consumed the 3-request retry limit! Wait — let's create a fresh app instance
      // for the rate-limit exhaustion check OR test valid retry on Request 3 and 429 on Request 4!
      // Here requests 1, 2, 3 were disabledRes, runningRes, successRejectedRes. So verify Request 4 hits 429!
      const rateLimitedRes = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${enabledSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({ runId: failedRun.id });
      expect(rateLimitedRes.status).toBe(429);
      expect(rateLimitedRes.body.error.code).toBe('TOO_MANY_REQUESTS');

      // Fresh limiter app executes actual FAILED run retry cleanly -> persists new SUCCESS run & opportunity
      const retryApp = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        adminEmails: [adminEmail],
        ingestionOrchestrator: orchestrator,
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
        adminRetryRateLimiter: createAdminRetryRateLimiter(5),
      });

      const validRetryRes = await request(retryApp)
        .post(`/api/v1/admin/ingestion/sources/${enabledSource.id}/retry`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({ runId: failedRun.id });

      expect(validRetryRes.status).toBe(200);
      expect(validRetryRes.body.data.retriedFromRunId).toBe(failedRun.id);
      expect(validRetryRes.body.data.previousStatus).toBe('FAILED');
      expect(validRetryRes.body.data.outcome.status).toBe('SUCCESS');

      const newRunId = String(validRetryRes.body.data.outcome.summary.runId);
      tracker.runIds.add(newRunId);
      mergeTracker(globalTracker, tracker);

      const persistedRetryRun = await testDb.ingestionRun.findUnique({ where: { id: newRunId } });
      expect(persistedRetryRun?.status).toBe('SUCCESS');
      expect(persistedRetryRun?.createdCount).toBe(1);

      const persistedOppRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: enabledSource.id, externalId: `retried-${tag}` } },
        include: { opportunity: { include: { skills: true } } },
      });
      expect(persistedOppRecord).not.toBeNull();
      tracker.opportunityIds.add(persistedOppRecord!.opportunityId);
      mergeTracker(globalTracker, tracker);
      expect(persistedOppRecord?.opportunity.title).toBe(`Retried PostgreSQL Role ${tag}`);
      expect(persistedOppRecord?.opportunity.skills.length).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('J. Exact cleanup: tracks every user, source, run, opportunity, skill, and sourceRecord by exact ID and removes only test rows', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('cleanup');

    let oppId = '';
    let srcId = '';
    let runId = '';
    let userId = '';

    try {
      const app = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
      });

      const registered = await registerUserAndGetCookie(
        app,
        `cleanup-${tag}@example.com`,
        'Cleanup User',
        tracker,
      );
      userId = registered.userId;

      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Cleanup Source ${tag}`,
          provider: 'CURATED_PROGRAM',
          enabled: true,
          config: { manifestKey: 'curated-fellowships' },
        },
        testDb,
      );
      srcId = source.id;
      tracker.sourceIds.add(srcId);

      const run = await testDb.ingestionRun.create({
        data: {
          sourceId: srcId,
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      runId = run.id;
      tracker.runIds.add(runId);

      const oppRes = await upsertOpportunityFromSource(
        {
          sourceId: srcId,
          externalId: `ext-${tag}`,
          ...makeCandidate(tag, `ext-${tag}`, `Cleanup Role ${tag}`),
        },
        testDb,
      );
      oppId = oppRes.opportunity.id;
      tracker.opportunityIds.add(oppId);
      mergeTracker(globalTracker, tracker);

      expect(await testDb.user.count({ where: { id: userId } })).toBe(1);
      expect(await testDb.sourceDefinition.count({ where: { id: srcId } })).toBe(1);
      expect(await testDb.ingestionRun.count({ where: { id: runId } })).toBe(1);
      expect(await testDb.opportunity.count({ where: { id: oppId } })).toBe(1);
      expect(await testDb.opportunitySkill.count({ where: { opportunityId: oppId } })).toBe(2);
      expect(await testDb.opportunitySourceRecord.count({ where: { opportunityId: oppId } })).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }

    // Verify exact cleanup completed across all 6 tables by exact ID
    expect(await testDb.user.count({ where: { id: userId } })).toBe(0);
    expect(await testDb.sourceDefinition.count({ where: { id: srcId } })).toBe(0);
    expect(await testDb.ingestionRun.count({ where: { id: runId } })).toBe(0);
    expect(await testDb.opportunity.count({ where: { id: oppId } })).toBe(0);
    expect(await testDb.opportunitySkill.count({ where: { opportunityId: oppId } })).toBe(0);
    expect(await testDb.opportunitySourceRecord.count({ where: { opportunityId: oppId } })).toBe(0);
  });

  it('K. Reliability & failure-path cleanup: cleans up exact records after assertion/service/HTTP failures and enforces fail-closed identity/opt-in checks', async () => {
    // 1. Missing opt-in fails closed without connecting
    expect(() =>
      loadIntegrationTestEnv({
        env: { INTEGRATION_TEST_DB_ENABLED: 'false' },
        requireOptIn: true,
      }),
    ).toThrowError(/Explicit opt-in is required/);

    // 2. Wrong expected branch fails closed against real Neon metadata without writes
    await expect(
      verifyTestDatabaseIdentity({
        expectedProjectId: expectedIdentity.projectId,
        expectedProjectName: expectedIdentity.projectName,
        expectedBranchName: `nonexistent-branch-${makeUniqueRunTag('branch')}`,
        expectedDatabaseName: expectedIdentity.databaseName,
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_BRANCH_NOT_FOUND' });

    // 3. Cleanup after simulated mid-test assertion error, service error, and HTTP 403 error
    const tracker = createTracker();
    const tag = makeUniqueRunTag('failclean');
    let createdSourceId = '';
    let createdUserId = '';
    let createdOppId = '';

    await expect(
      (async () => {
        try {
          const app = createApp({
            db: testDb,
            frontendUrl: FRONTEND_ORIGIN,
            jwtSecret: TEST_JWT_SECRET,
            jwtExpiresIn: '1h',
            adminEmails: [`other-admin-${tag}@example.com`],
            authRateLimiter: createNoopLimiter(),
            registerRateLimiter: createNoopLimiter(),
            loginRateLimiter: createNoopLimiter(),
          });

          const reg = await registerUserAndGetCookie(
            app,
            `fail-user-${tag}@example.com`,
            'Fail Cleanup User',
            tracker,
          );
          createdUserId = reg.userId;

          const src = await createOrUpdateSourceDefinition(
            {
              sourceKey: tag,
              name: `Fail Cleanup Source ${tag}`,
              provider: 'GREENHOUSE',
              enabled: true,
              config: { boardSlug: tag },
            },
            testDb,
          );
          createdSourceId = src.id;
          tracker.sourceIds.add(createdSourceId);

          const opp = await upsertOpportunityFromSource(
            {
              sourceId: createdSourceId,
              externalId: `ext-${tag}`,
              ...makeCandidate(tag, `ext-${tag}`, `Cleanup Guard Role ${tag}`),
            },
            testDb,
          );
          createdOppId = opp.opportunity.id;
          tracker.opportunityIds.add(createdOppId);
          mergeTracker(globalTracker, tracker);

          // Trigger failed HTTP request (403)
          const denied = await request(app)
            .get('/api/v1/admin/ingestion/sources')
            .set('Cookie', reg.cookie);
          expect(denied.status).toBe(403);

          // Trigger service exception (404)
          await expect(getOpportunityById('nonexistent-id-m3650', testDb)).rejects.toMatchObject({
            code: 'OPPORTUNITY_NOT_FOUND',
          });

          // Simulate sudden test assertion failure mid-flight
          throw new Error('Simulated mid-test assertion failure');
        } finally {
          await cleanupExactRecords(testDb, tracker);
        }
      })(),
    ).rejects.toThrowError('Simulated mid-test assertion failure');

    expect(await testDb.user.count({ where: { id: createdUserId } })).toBe(0);
    expect(await testDb.sourceDefinition.count({ where: { id: createdSourceId } })).toBe(0);
    expect(await testDb.opportunity.count({ where: { id: createdOppId } })).toBe(0);
    expect(await testDb.opportunitySkill.count({ where: { opportunityId: createdOppId } })).toBe(0);
    expect(
      await testDb.opportunitySourceRecord.count({ where: { opportunityId: createdOppId } }),
    ).toBe(0);
  });

  it('L1. Concurrency: simultaneous updates on an already-persisted source record succeed cleanly with normalized skills', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('conc-upd');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Concurrent Update Source ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const seeded = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: `ext-${tag}`,
          ...makeCandidate(tag, `ext-${tag}`, `Concurrent Update Role ${tag}`),
        },
        testDb,
      );
      tracker.opportunityIds.add(seeded.opportunity.id);
      mergeTracker(globalTracker, tracker);

      const results = await Promise.allSettled([
        upsertOpportunityFromSource(
          {
            sourceId: source.id,
            externalId: `ext-${tag}`,
            ...makeCandidate(tag, `ext-${tag}`, `Concurrent Update Role A ${tag}`),
            skills: ['TypeScript', 'PostgreSQL', 'Node.js'],
          },
          testDb,
        ),
        upsertOpportunityFromSource(
          {
            sourceId: source.id,
            externalId: `ext-${tag}`,
            ...makeCandidate(tag, `ext-${tag}`, `Concurrent Update Role B ${tag}`),
            skills: ['TypeScript', 'PostgreSQL', 'Docker'],
          },
          testDb,
        ),
      ]);

      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await testDb.opportunity.count({ where: { id: seeded.opportunity.id } })).toBe(1);
      expect(
        await testDb.opportunitySourceRecord.count({ where: { sourceId: source.id } }),
      ).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('L2. Concurrency: simultaneous initial upserts (same source record & cross-source canonical URL) without prior row', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('conc-new');

    try {
      const src1 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-a`,
          name: `Conc New A ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-a` },
        },
        testDb,
      );
      const src2 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-b`,
          name: `Conc New B ${tag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: `${tag}-b` },
        },
        testDb,
      );
      tracker.sourceIds.add(src1.id);
      tracker.sourceIds.add(src2.id);
      mergeTracker(globalTracker, tracker);

      // Deterministic barrier so concurrent initial inserts genuinely overlap in PostgreSQL
      const sameBarrier = createRaceBarrier(2);
      const sameRecordRace = await Promise.allSettled([
        (async () => {
          await sameBarrier();
          return upsertOpportunityFromSource(
            {
              sourceId: src1.id,
              externalId: `same-${tag}`,
              ...makeCandidate(tag, `same-${tag}`, `Concurrent New Same ${tag}`),
            },
            testDb,
          );
        })(),
        (async () => {
          await sameBarrier();
          return upsertOpportunityFromSource(
            {
              sourceId: src1.id,
              externalId: `same-${tag}`,
              ...makeCandidate(tag, `same-${tag}`, `Concurrent New Same ${tag}`),
            },
            testDb,
          );
        })(),
      ]);

      // Deterministic barrier for cross-source canonical URL race
      const crossBarrier = createRaceBarrier(2);
      const sharedUrl = `https://careers.example.com/conc/${tag}`;
      const crossSourceRace = await Promise.allSettled([
        (async () => {
          await crossBarrier();
          return upsertOpportunityFromSource(
            {
              sourceId: src1.id,
              externalId: `cross-a-${tag}`,
              ...makeCandidate(tag, `cross-a-${tag}`, `Concurrent Cross URL ${tag}`, sharedUrl),
            },
            testDb,
          );
        })(),
        (async () => {
          await crossBarrier();
          return upsertOpportunityFromSource(
            {
              sourceId: src2.id,
              externalId: `cross-b-${tag}`,
              ...makeCandidate(
                tag,
                `cross-b-${tag}`,
                `Concurrent Cross URL ${tag}`,
                `${sharedUrl}?gh_src=race`,
              ),
            },
            testDb,
          );
        })(),
      ]);

      const sameRejections = sameRecordRace
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => ({
          code:
            typeof r.reason === 'object' && r.reason !== null && 'code' in r.reason
              ? (r.reason as { code?: unknown }).code
              : null,
          message: r.reason instanceof Error ? r.reason.message : String(r.reason),
        }));

      const crossRejections = crossSourceRace
        .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
        .map((r) => ({
          code:
            typeof r.reason === 'object' && r.reason !== null && 'code' in r.reason
              ? (r.reason as { code?: unknown }).code
              : null,
          message: r.reason instanceof Error ? r.reason.message : String(r.reason),
        }));

      expect({ sameRejections, crossRejections }).toEqual({
        sameRejections: [],
        crossRejections: [],
      });

      const sameResults = sameRecordRace.map(
        (r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof upsertOpportunityFromSource>>>).value,
      );
      expect(sameResults.map((r) => r.action).sort()).toEqual(['created', 'updated']);
      expect(sameResults[0]!.opportunity.id).toBe(sameResults[1]!.opportunity.id);
      expect(
        await testDb.opportunity.count({ where: { id: sameResults[0]!.opportunity.id } }),
      ).toBe(1);
      expect(
        await testDb.opportunitySourceRecord.count({
          where: { opportunityId: sameResults[0]!.opportunity.id },
        }),
      ).toBe(1);
      expect(
        await testDb.opportunitySkill.count({
          where: { opportunityId: sameResults[0]!.opportunity.id },
        }),
      ).toBe(2);

      const crossResults = crossSourceRace.map(
        (r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof upsertOpportunityFromSource>>>).value,
      );
      expect(crossResults.map((r) => r.action).sort()).toEqual(['created', 'merged_source']);
      expect(crossResults[0]!.opportunity.id).toBe(crossResults[1]!.opportunity.id);
      expect(
        await testDb.opportunity.count({ where: { id: crossResults[0]!.opportunity.id } }),
      ).toBe(1);
      expect(
        await testDb.opportunitySourceRecord.count({
          where: { opportunityId: crossResults[0]!.opportunity.id },
        }),
      ).toBe(2);
      expect(
        await testDb.opportunitySkill.count({
          where: { opportunityId: crossResults[0]!.opportunity.id },
        }),
      ).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('L3. Concurrency & idempotency: duplicate externalIds in one feed, concurrent same-source orchestrations, concurrent complete+partial runs, and active-run retry guard', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('orch-conc');
    const adminEmail = `conc-admin-${tag}@example.com`;

    try {
      const completeSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-complete`,
          name: `Conc Complete ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-complete` },
        },
        testDb,
      );
      const partialSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-partial`,
          name: `Conc Partial ${tag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: `${tag}-partial` },
        },
        testDb,
      );
      tracker.sourceIds.add(completeSrc.id);
      tracker.sourceIds.add(partialSrc.id);
      mergeTracker(globalTracker, tracker);

      // 1. Duplicate externalIds inside one adapter execution
      const dupAdapter: OpportunitySourceAdapter<{ id: string; title: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: [
              { id: `dup-${tag}`, title: `Duplicate First ${tag}` },
              { id: `dup-${tag}`, title: `Duplicate Second ${tag}` },
            ],
            completedCompletely: true,
            fetchedCount: 2,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, r.title),
        }),
      };

      const dupSummary = await executeSourceAdapter(
        dupAdapter,
        {
          id: completeSrc.id,
          sourceKey: completeSrc.sourceKey,
          name: completeSrc.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: null,
        },
        { httpClient: createNoExternalNetworkHttpClient() },
        { db: testDb },
      );
      tracker.runIds.add(dupSummary.runId);

      expect(dupSummary.status).toBe('SUCCESS');
      expect(dupSummary.fetchedCount).toBe(2);
      expect(dupSummary.createdCount).toBe(1);
      expect(dupSummary.updatedCount).toBe(1);
      expect(dupSummary.failedCount).toBe(0);
      expect(
        await testDb.opportunitySourceRecord.count({ where: { sourceId: completeSrc.id } }),
      ).toBe(1);

      // 2. Concurrent ingestion attempts for same source + concurrent complete & partial runs
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let firstRunStarted!: () => void;
      const firstStartedPromise = new Promise<void>((resolve) => {
        firstRunStarted = resolve;
      });

      const slowCompleteAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          firstRunStarted();
          await gatePromise;
          return {
            items: [{ id: `dup-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Gated Complete ${tag}`),
        }),
      };

      const partialAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'LEVER',
        async fetchPublishedRecords() {
          return {
            items: [{ id: `p-item-${tag}` }],
            completedCompletely: false,
            fetchedCount: 1,
            skippedOrFailedPages: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Partial Concurrent ${tag}`),
        }),
      };

      const registry = createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) => {
          if (reg.provider === 'GREENHOUSE') {
            return { ...reg, adapter: slowCompleteAdapter as OpportunitySourceAdapter<unknown> };
          }
          if (reg.provider === 'LEVER') {
            return { ...reg, adapter: partialAdapter as OpportunitySourceAdapter<unknown> };
          }
          return reg;
        }),
      );

      const orchestrator = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const app = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        adminEmails: [adminEmail],
        ingestionOrchestrator: orchestrator,
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
        adminRetryRateLimiter: createNoopLimiter(),
      });

      const { cookie: adminCookie } = await registerUserAndGetCookie(
        app,
        adminEmail,
        'Concurrency Admin',
        tracker,
      );
      mergeTracker(globalTracker, tracker);

      // Start first ingestion on completeSrc and wait until it enters fetchPublishedRecords
      const firstRunPromise = orchestrator.runSourceById(completeSrc.id, { db: testDb });
      await firstStartedPromise;

      // While first run is active: overlap runSourceById, run partialSrc concurrently, and try admin retry
      const [overlapOutcome, partialOutcome, retryWhileActiveRes] = await Promise.all([
        orchestrator.runSourceById(completeSrc.id, { db: testDb }),
        orchestrator.runSourceById(partialSrc.id, { db: testDb }),
        request(app)
          .post(`/api/v1/admin/ingestion/sources/${completeSrc.id}/retry`)
          .set('Origin', FRONTEND_ORIGIN)
          .set('Cookie', adminCookie)
          .send({ runId: dupSummary.runId }),
      ]);

      releaseGate();
      const firstOutcome = await firstRunPromise;

      expect(firstOutcome.status).toBe('SUCCESS');
      expect(overlapOutcome.status).toBe('SKIPPED_ALREADY_RUNNING');
      expect(partialOutcome.status).toBe('PARTIAL');
      expect(partialOutcome.completedCompletely).toBe(false);
      expect(retryWhileActiveRes.status).toBe(409);
      expect(retryWhileActiveRes.body.error.code).toBe('SOURCE_INGESTION_IN_PROGRESS');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('M. Consistency: mixed SUCCESS -> PARTIAL -> FAILED -> SUCCESS updates source counters cleanly without unintended Opportunity closure', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('consist');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Consistency Source ${tag}`,
          provider: 'ASHBY',
          enabled: true,
          config: { jobBoardName: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let step: 'ok' | 'partial' | 'fail' = 'ok';
      const adapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'ASHBY',
        async fetchPublishedRecords() {
          if (step === 'fail') {
            throw new Error('Downstream error during consistency test');
          }
          if (step === 'partial') {
            return { items: [], completedCompletely: false, fetchedCount: 0, skippedOrFailedPages: 1 };
          }
          return { items: [{ id: `cons-${tag}` }], completedCompletely: true, fetchedCount: 1 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Consistency Role ${tag}`),
        }),
      };

      const sourceMeta = {
        id: source.id,
        sourceKey: source.sourceKey,
        name: source.name,
        provider: 'ASHBY' as const,
        baseUrl: null,
        boardUrl: null,
        pollIntervalMinutes: 360,
        config: null,
      };
      const httpClient = createNoExternalNetworkHttpClient();

      const r1 = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(r1.runId);
      expect(r1.status).toBe('SUCCESS');

      step = 'partial';
      const r2 = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(r2.runId);
      expect(r2.status).toBe('PARTIAL');

      let srcRow = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(srcRow?.consecutiveFailures).toBe(1);

      step = 'fail';
      const r3 = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(r3.runId);
      expect(r3.status).toBe('FAILED');

      srcRow = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(srcRow?.consecutiveFailures).toBe(2);

      step = 'ok';
      const r4 = await executeSourceAdapter(adapter, sourceMeta, { httpClient }, { db: testDb });
      tracker.runIds.add(r4.runId);
      expect(r4.status).toBe('SUCCESS');

      srcRow = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(srcRow?.consecutiveFailures).toBe(0);
      expect(srcRow?.lastErrorSummary).toBeNull();
      expect(srcRow?.lastSuccessfulRunAt).not.toBeNull();

      const oppRec = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `cons-${tag}` } },
        include: { opportunity: true },
      });
      expect(oppRec?.availability).toBe('ACTIVE');
      expect(oppRec?.opportunity.status).toBe('OPEN');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  }, 120_000);

  it('L4. Concurrency: unrelated dedupe keys execute concurrently and persist independently', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('unrelated');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Unrelated Concurrent ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const barrier = createRaceBarrier(2);
      const [resA, resB] = await Promise.all([
        (async () => {
          await barrier();
          return upsertOpportunityFromSource(
            {
              sourceId: source.id,
              externalId: `unrel-a-${tag}`,
              ...makeCandidate(tag, `unrel-a-${tag}`, `Unrelated Role A ${tag}`),
            },
            testDb,
          );
        })(),
        (async () => {
          await barrier();
          return upsertOpportunityFromSource(
            {
              sourceId: source.id,
              externalId: `unrel-b-${tag}`,
              ...makeCandidate(tag, `unrel-b-${tag}`, `Unrelated Role B ${tag}`),
            },
            testDb,
          );
        })(),
      ]);

      tracker.opportunityIds.add(resA.opportunity.id);
      tracker.opportunityIds.add(resB.opportunity.id);
      mergeTracker(globalTracker, tracker);

      expect(resA.action).toBe('created');
      expect(resB.action).toBe('created');
      expect(resA.opportunity.id).not.toBe(resB.opportunity.id);
      expect(
        await testDb.opportunitySourceRecord.count({ where: { sourceId: source.id } }),
      ).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('L5. Rollback & lock release: failed transaction rolls back writes and releases advisory locks for subsequent upsert', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('rollback-lock');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Rollback Lock Source ${tag}`,
          provider: 'ASHBY',
          enabled: true,
          config: { jobBoardName: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const extId = `rb-${tag}`;
      const candidate = makeCandidate(tag, extId, `Rollback Lock Role ${tag}`);
      const dedupe = computeOpportunityDedupeKey({
        sourceKey: source.sourceKey,
        externalId: extId,
        title: candidate.title,
        organization: candidate.organization,
        applicationUrl: candidate.applicationUrl,
      });
      const lockPairs = buildOpportunityUpsertLockPairs(source.id, extId, dedupe.dedupeKey);

      // Acquire advisory locks, write a provisional row inside tx, then fail intentionally
      await expect(
        testDb.$transaction(async (tx) => {
          await acquireTransactionAdvisoryLocks(tx, lockPairs);
          await tx.opportunity.create({
            data: {
              dedupeKey: dedupe.dedupeKey,
              title: candidate.title,
              organization: candidate.organization,
              category: 'INTERNSHIP',
              description: candidate.description,
              applicationUrl: candidate.applicationUrl,
              canonicalApplicationUrl: dedupe.canonicalApplicationUrl!,
              countryCode: 'IN',
              workMode: 'HYBRID',
              status: 'OPEN',
            },
          });
          throw new Error('Intentional post-lock transaction abort');
        }),
      ).rejects.toThrowError('Intentional post-lock transaction abort');

      // Confirm rollback occurred
      expect(await testDb.opportunity.count({ where: { dedupeKey: dedupe.dedupeKey } })).toBe(0);

      // Immediately acquire the same locks in upsertOpportunityFromSource and succeed
      const recovered = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: extId,
          ...candidate,
        },
        testDb,
      );
      tracker.opportunityIds.add(recovered.opportunity.id);
      mergeTracker(globalTracker, tracker);

      expect(recovered.action).toBe('created');
      expect(await testDb.opportunity.count({ where: { dedupeKey: dedupe.dedupeKey } })).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('L6. Repeated race stress: 3 rounds of concurrent same-source and cross-source initial inserts produce zero P2002 failures or duplicates', async () => {
    const tracker = createTracker();
    const baseTag = makeUniqueRunTag('repeat-race');

    try {
      const src1 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${baseTag}-a`,
          name: `Repeat Race A ${baseTag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${baseTag}-a` },
        },
        testDb,
      );
      const src2 = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${baseTag}-b`,
          name: `Repeat Race B ${baseTag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: `${baseTag}-b` },
        },
        testDb,
      );
      tracker.sourceIds.add(src1.id);
      tracker.sourceIds.add(src2.id);
      mergeTracker(globalTracker, tracker);

      for (let round = 1; round <= 3; round += 1) {
        const roundTag = `${baseTag}-r${round}`;

        // Same-source initial insert race
        const sameBarrier = createRaceBarrier(2);
        const sameResults = await Promise.all([
          (async () => {
            await sameBarrier();
            return upsertOpportunityFromSource(
              {
                sourceId: src1.id,
                externalId: `same-${roundTag}`,
                ...makeCandidate(roundTag, `same-${roundTag}`, `Repeat Same ${roundTag}`),
              },
              testDb,
            );
          })(),
          (async () => {
            await sameBarrier();
            return upsertOpportunityFromSource(
              {
                sourceId: src1.id,
                externalId: `same-${roundTag}`,
                ...makeCandidate(roundTag, `same-${roundTag}`, `Repeat Same ${roundTag}`),
              },
              testDb,
            );
          })(),
        ]);

        expect(sameResults[0].opportunity.id).toBe(sameResults[1].opportunity.id);
        expect(sameResults.map((r) => r.action).sort()).toEqual(['created', 'updated']);
        expect(
          await testDb.opportunitySourceRecord.count({
            where: { opportunityId: sameResults[0].opportunity.id },
          }),
        ).toBe(1);

        // Cross-source canonical URL race
        const crossBarrier = createRaceBarrier(2);
        const sharedUrl = `https://careers.example.com/repeat/${roundTag}`;
        const crossResults = await Promise.all([
          (async () => {
            await crossBarrier();
            return upsertOpportunityFromSource(
              {
                sourceId: src1.id,
                externalId: `cross-a-${roundTag}`,
                ...makeCandidate(roundTag, `cross-a-${roundTag}`, `Repeat Cross ${roundTag}`, sharedUrl),
              },
              testDb,
            );
          })(),
          (async () => {
            await crossBarrier();
            return upsertOpportunityFromSource(
              {
                sourceId: src2.id,
                externalId: `cross-b-${roundTag}`,
                ...makeCandidate(
                  roundTag,
                  `cross-b-${roundTag}`,
                  `Repeat Cross ${roundTag}`,
                  `${sharedUrl}?utm_medium=agg`,
                ),
              },
              testDb,
            );
          })(),
        ]);

        expect(crossResults[0].opportunity.id).toBe(crossResults[1].opportunity.id);
        expect(crossResults.map((r) => r.action).sort()).toEqual(['created', 'merged_source']);
        expect(
          await testDb.opportunitySourceRecord.count({
            where: { opportunityId: crossResults[0].opportunity.id },
          }),
        ).toBe(2);
      }
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  }, 120_000);

  it('N1. Cross-process retry guard: rejects older RUNNING or stale RUNNING run even behind a newer FAILED run or when targeting explicit FAILED runId', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('stale-retry');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Cross Process Stale ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const now = new Date();
      // Older stale RUNNING run (90m old)
      const olderStaleRunning = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(now.getTime() - 90 * 60_000),
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      // Newer FAILED run (10m old)
      const newerFailed = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(now.getTime() - 10 * 60_000),
          finishedAt: new Date(now.getTime() - 9 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(olderStaleRunning.id);
      tracker.runIds.add(newerFailed.id);
      mergeTracker(globalTracker, tracker);

      // Fresh orchestrator with empty activeSourceIds (simulates second Node.js worker process)
      const workerOrchestrator = createSourceIngestionOrchestrator({
        db: testDb,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      // 1. Omitting runId fails closed because olderStaleRunning is active/unresolved
      await expect(
        retrySourceIngestion(source.id, {}, { db: testDb, orchestrator: workerOrchestrator, now }),
      ).rejects.toMatchObject({ code: 'SOURCE_INGESTION_IN_PROGRESS' });

      // 2. Explicit FAILED runId also fails closed
      await expect(
        retrySourceIngestion(
          source.id,
          { runId: newerFailed.id },
          { db: testDb, orchestrator: workerOrchestrator, now },
        ),
      ).rejects.toMatchObject({ code: 'SOURCE_INGESTION_IN_PROGRESS' });

      // 3. Stale RUNNING row was NOT auto-marked FAILED; stale observability still detects it read-only
      const staleRow = await testDb.ingestionRun.findUnique({ where: { id: olderStaleRunning.id } });
      expect(staleRow?.status).toBe('RUNNING');
      const staleReport = await detectStaleIngestionRuns(
        { sourceId: source.id, staleThresholdMinutes: 30 },
        testDb,
        { now },
      );
      expect(staleReport.totalStaleCount).toBe(1);
      expect(staleReport.staleRuns[0]?.runId).toBe(olderStaleRunning.id);

      // No third IngestionRun was created
      expect(await testDb.ingestionRun.count({ where: { sourceId: source.id } })).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('N2. Cross-process retry race: two independent orchestrator instances retrying the same source concurrently allow only one retry and reject the other with 409', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('xproc-race');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Cross Process Race ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const initialFailed = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 20 * 60_000),
          finishedAt: new Date(Date.now() - 19 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(initialFailed.id);
      mergeTracker(globalTracker, tracker);

      let fetchExecutions = 0;
      const makeWorkerOrchestrator = () => {
        const adapter: OpportunitySourceAdapter<{ id: string }> = {
          provider: 'GREENHOUSE',
          async fetchPublishedRecords() {
            fetchExecutions += 1;
            return {
              items: [{ id: `xp-${tag}-${fetchExecutions}` }],
              completedCompletely: true,
              fetchedCount: 1,
            };
          },
          extractExternalId: (r) => r.id,
          normalizeRecord: (r) => ({
            kind: 'opportunity',
            externalId: r.id,
            input: makeCandidate(tag, r.id, `Cross Process Retried ${tag}`),
          }),
        };

        const registry = createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: adapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        );

        // Each orchestrator owns its own independent activeSourceIds Set (distinct worker process)
        return createSourceIngestionOrchestrator({
          db: testDb,
          registry,
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });
      };

      const orchestratorWorker1 = makeWorkerOrchestrator();
      const orchestratorWorker2 = makeWorkerOrchestrator();

      // Barrier releases both independent workers simultaneously against PostgreSQL
      const barrier = createRaceBarrier(2);
      const settled = await Promise.allSettled([
        (async () => {
          await barrier();
          return retrySourceIngestion(
            source.id,
            { runId: initialFailed.id },
            { db: testDb, orchestrator: orchestratorWorker1 },
          );
        })(),
        (async () => {
          await barrier();
          return retrySourceIngestion(
            source.id,
            { runId: initialFailed.id },
            { db: testDb, orchestrator: orchestratorWorker2 },
          );
        })(),
      ]);

      const fulfilled = settled.filter(
        (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof retrySourceIngestion>>> =>
          r.status === 'fulfilled',
      );
      const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(fulfilled[0]!.value.outcome.status).toBe('SUCCESS');
      expect(rejected[0]!.reason).toMatchObject({
        statusCode: 409,
        code: 'SOURCE_INGESTION_IN_PROGRESS',
      });
      expect(fetchExecutions).toBe(1);

      // Only 1 new run created (total 2 runs: initialFailed + 1 retried SUCCESS run)
      const allRuns = await testDb.ingestionRun.findMany({
        where: { sourceId: source.id },
        orderBy: [{ createdAt: 'asc' }],
      });
      expect(allRuns).toHaveLength(2);
      expect(allRuns.filter((r) => r.status === 'SUCCESS')).toHaveLength(1);
      expect(allRuns.filter((r) => r.status === 'RUNNING')).toHaveLength(0);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('N3. Independent sources: concurrent retries across two different sources both succeed without blocking each other', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('xsrc-retry');

    try {
      const srcA = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-a`,
          name: `Independent Retry A ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-a` },
        },
        testDb,
      );
      const srcB = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-b`,
          name: `Independent Retry B ${tag}`,
          provider: 'LEVER',
          enabled: true,
          config: { siteSlug: `${tag}-b` },
        },
        testDb,
      );
      tracker.sourceIds.add(srcA.id);
      tracker.sourceIds.add(srcB.id);
      mergeTracker(globalTracker, tracker);

      const failA = await testDb.ingestionRun.create({
        data: {
          sourceId: srcA.id,
          startedAt: new Date(Date.now() - 15 * 60_000),
          finishedAt: new Date(Date.now() - 14 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      const failB = await testDb.ingestionRun.create({
        data: {
          sourceId: srcB.id,
          startedAt: new Date(Date.now() - 15 * 60_000),
          finishedAt: new Date(Date.now() - 14 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(failA.id);
      tracker.runIds.add(failB.id);
      mergeTracker(globalTracker, tracker);

      const ghAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return { items: [{ id: `ind-a-${tag}` }], completedCompletely: true, fetchedCount: 1 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Independent A ${tag}`),
        }),
      };
      const lvAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'LEVER',
        async fetchPublishedRecords() {
          return { items: [{ id: `ind-b-${tag}` }], completedCompletely: true, fetchedCount: 1 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Independent B ${tag}`),
        }),
      };

      const registry = createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) => {
          if (reg.provider === 'GREENHOUSE') {
            return { ...reg, adapter: ghAdapter as OpportunitySourceAdapter<unknown> };
          }
          if (reg.provider === 'LEVER') {
            return { ...reg, adapter: lvAdapter as OpportunitySourceAdapter<unknown> };
          }
          return reg;
        }),
      );

      const worker1 = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });
      const worker2 = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const barrier = createRaceBarrier(2);
      const [resA, resB] = await Promise.all([
        (async () => {
          await barrier();
          return retrySourceIngestion(srcA.id, {}, { db: testDb, orchestrator: worker1 });
        })(),
        (async () => {
          await barrier();
          return retrySourceIngestion(srcB.id, {}, { db: testDb, orchestrator: worker2 });
        })(),
      ]);

      expect(resA.outcome.status).toBe('SUCCESS');
      expect(resB.outcome.status).toBe('SUCCESS');
      expect(await testDb.ingestionRun.count({ where: { sourceId: srcA.id, status: 'SUCCESS' } })).toBe(1);
      expect(await testDb.ingestionRun.count({ where: { sourceId: srcB.id, status: 'SUCCESS' } })).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('N4. Pre-execution failure cleanup: preclaimed RUNNING run transitions cleanly to FAILED when orchestrator rejects config before adapter execution', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('preclaim-fail');

    try {
      // Invalid Greenhouse config stored directly on source causes orchestrator.validateSourceConfig to fail pre-adapter
      const source = await testDb.sourceDefinition.create({
        data: {
          sourceKey: tag,
          name: `Preclaim Fail ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { invalidKeyForSchema: true },
        },
      });
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      const failedPrior = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 10 * 60_000),
          finishedAt: new Date(Date.now() - 9 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(failedPrior.id);
      mergeTracker(globalTracker, tracker);

      const worker = createSourceIngestionOrchestrator({
        db: testDb,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const res = await retrySourceIngestion(source.id, {}, { db: testDb, orchestrator: worker });
      expect(res.outcome.status).toBe('FAILED');
      expect(res.outcome.executed).toBe(false);

      // Crucially: zero runs left stuck in RUNNING state in PostgreSQL!
      const stuckRunning = await testDb.ingestionRun.count({
        where: { sourceId: source.id, status: 'RUNNING' },
      });
      expect(stuckRunning).toBe(0);
      expect(await testDb.ingestionRun.count({ where: { sourceId: source.id, status: 'FAILED' } })).toBe(2);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('O1. Cross-process runSourceById race: two independent orchestrator instances racing on the same source allow only one execution', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('xproc-run');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Cross-Proc Run ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let fetchExecutions = 0;
      let releaseWorker1Fetch!: () => void;
      const worker1FetchGate = new Promise<void>((resolve) => {
        releaseWorker1Fetch = resolve;
      });
      let notifyWorker1Entered!: () => void;
      const worker1Entered = new Promise<void>((resolve) => {
        notifyWorker1Entered = resolve;
      });

      const makeWorker = (waitForGate: boolean) => {
        const adapter: OpportunitySourceAdapter<{ id: string }> = {
          provider: 'GREENHOUSE',
          async fetchPublishedRecords() {
            fetchExecutions += 1;
            if (waitForGate) {
              notifyWorker1Entered();
              await worker1FetchGate;
            }
            return { items: [], completedCompletely: true, fetchedCount: 0 };
          },
          extractExternalId: (r) => r.id,
          normalizeRecord: (r) => ({
            kind: 'filtered',
            externalId: r.id,
            reason: 'empty test race',
          }),
        };
        const registry = createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: adapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        );
        return createSourceIngestionOrchestrator({
          db: testDb,
          registry,
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });
      };

      const worker1 = makeWorker(true);
      const worker2 = makeWorker(false);

      const worker1Promise = worker1.runSourceById(source.id, { db: testDb });
      let worker2Outcome: Awaited<ReturnType<typeof worker2.runSourceById>> | undefined;
      try {
        // Deterministically wait until Worker 1 holds its PostgreSQL claim and enters the adapter
        await worker1Entered;
        const activeRun = await testDb.ingestionRun.findFirst({
          where: { sourceId: source.id, status: 'RUNNING' },
        });
        expect(activeRun).not.toBeNull();

        // Start independent Worker 2 while Worker 1 is still held inside the adapter
        worker2Outcome = await worker2.runSourceById(source.id, { db: testDb });
        expect(worker2Outcome.status).toBe('SKIPPED_ALREADY_RUNNING');
        expect(worker2Outcome.executed).toBe(false);
        expect(worker2Outcome.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
        expect(fetchExecutions).toBe(1);
      } finally {
        releaseWorker1Fetch();
      }

      const worker1Outcome = await worker1Promise;
      const outcomes = [worker1Outcome, worker2Outcome!];
      const succeeded = outcomes.filter((o) => o.status === 'SUCCESS');
      const skipped = outcomes.filter((o) => o.status === 'SKIPPED_ALREADY_RUNNING');

      expect(succeeded).toHaveLength(1);
      expect(skipped).toHaveLength(1);
      expect(skipped[0]!.executed).toBe(false);
      expect(skipped[0]!.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
      expect(fetchExecutions).toBe(1);

      const persistedRuns = await testDb.ingestionRun.findMany({ where: { sourceId: source.id } });
      expect(persistedRuns).toHaveLength(1);
      expect(persistedRuns[0]!.status).toBe('SUCCESS');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('O2. Cross-process runSourceById vs retrySourceIngestion race: only one caller executes on PostgreSQL', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('xproc-mix');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Cross-Proc Mixed ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      const initialFailed = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 10 * 60_000),
          finishedAt: new Date(Date.now() - 9 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(initialFailed.id);
      mergeTracker(globalTracker, tracker);

      let fetchExecutions = 0;
      const makeWorker = () => {
        const adapter: OpportunitySourceAdapter<{ id: string }> = {
          provider: 'GREENHOUSE',
          async fetchPublishedRecords() {
            fetchExecutions += 1;
            await new Promise((resolve) => setTimeout(resolve, 150));
            return { items: [], completedCompletely: true, fetchedCount: 0 };
          },
          extractExternalId: (r) => r.id,
          normalizeRecord: (r) => ({
            kind: 'filtered',
            externalId: r.id,
            reason: 'empty test mixed race',
          }),
        };
        const registry = createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: adapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        );
        return createSourceIngestionOrchestrator({
          db: testDb,
          registry,
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });
      };

      const normalWorker = makeWorker();
      const retryWorker = makeWorker();

      const barrier = createRaceBarrier(2);
      const [normalResult, retryResult] = await Promise.allSettled([
        (async () => {
          await barrier();
          return normalWorker.runSourceById(source.id, { db: testDb });
        })(),
        (async () => {
          await barrier();
          return retrySourceIngestion(
            source.id,
            { runId: initialFailed.id },
            { db: testDb, orchestrator: retryWorker },
          );
        })(),
      ]);

      expect(fetchExecutions).toBe(1);

      const runsAfterRace = await testDb.ingestionRun.findMany({ where: { sourceId: source.id } });
      expect(runsAfterRace).toHaveLength(2);
      expect(runsAfterRace.filter((r) => r.status === 'SUCCESS')).toHaveLength(1);
      expect(runsAfterRace.filter((r) => r.status === 'RUNNING')).toHaveLength(0);

      // Whichever lost the advisory race must report conflict/skip cleanly
      if (normalResult.status === 'fulfilled' && normalResult.value.status === 'SUCCESS') {
        expect(retryResult.status).toBe('rejected');
        if (retryResult.status === 'rejected') {
          expect(retryResult.reason).toMatchObject({
            statusCode: 409,
            code: 'SOURCE_INGESTION_IN_PROGRESS',
          });
        }
      } else {
        expect(retryResult.status).toBe('fulfilled');
        expect(normalResult.status).toBe('fulfilled');
        if (normalResult.status === 'fulfilled') {
          expect(normalResult.value.status).toBe('SKIPPED_ALREADY_RUNNING');
          expect(normalResult.value.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
        }
      }
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('O3. Cross-process runBatch coordination: shared source executes once while distinct sources execute concurrently', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('xproc-batch');

    try {
      const [sharedSrc, uniqueSrcA, uniqueSrcB] = await Promise.all([
        createOrUpdateSourceDefinition(
          {
            sourceKey: `${tag}-shared`,
            name: `Batch Shared ${tag}`,
            provider: 'GREENHOUSE',
            enabled: true,
            config: { boardSlug: `${tag}-shared` },
          },
          testDb,
        ),
        createOrUpdateSourceDefinition(
          {
            sourceKey: `${tag}-uniq-a`,
            name: `Batch Unique A ${tag}`,
            provider: 'GREENHOUSE',
            enabled: true,
            config: { boardSlug: `${tag}-uniq-a` },
          },
          testDb,
        ),
        createOrUpdateSourceDefinition(
          {
            sourceKey: `${tag}-uniq-b`,
            name: `Batch Unique B ${tag}`,
            provider: 'GREENHOUSE',
            enabled: true,
            config: { boardSlug: `${tag}-uniq-b` },
          },
          testDb,
        ),
      ]);
      tracker.sourceIds.add(sharedSrc.id);
      tracker.sourceIds.add(uniqueSrcA.id);
      tracker.sourceIds.add(uniqueSrcB.id);
      mergeTracker(globalTracker, tracker);

      const fetchCounts = new Map<string, number>();
      const makeBatchWorker = () => {
        const adapter: OpportunitySourceAdapter<{ id: string }> = {
          provider: 'GREENHOUSE',
          async fetchPublishedRecords(src) {
            fetchCounts.set(src.id, (fetchCounts.get(src.id) ?? 0) + 1);
            await new Promise((resolve) => setTimeout(resolve, 150));
            return { items: [], completedCompletely: true, fetchedCount: 0 };
          },
          extractExternalId: (r) => r.id,
          normalizeRecord: (r) => ({
            kind: 'filtered',
            externalId: r.id,
            reason: 'empty batch coord test',
          }),
        };
        const registry = createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: adapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        );
        return createSourceIngestionOrchestrator({
          db: testDb,
          registry,
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });
      };

      const worker1 = makeBatchWorker();
      const worker2 = makeBatchWorker();

      const barrier = createRaceBarrier(2);
      const [batch1, batch2] = await Promise.all([
        (async () => {
          await barrier();
          return worker1.runBatch({
            db: testDb,
            sourceIds: [sharedSrc.id, uniqueSrcA.id],
            concurrency: 2,
          });
        })(),
        (async () => {
          await barrier();
          return worker2.runBatch({
            db: testDb,
            sourceIds: [sharedSrc.id, uniqueSrcB.id],
            concurrency: 2,
          });
        })(),
      ]);

      const sharedOutcomes = [
        batch1.results.find((r) => r.sourceId === sharedSrc.id)!,
        batch2.results.find((r) => r.sourceId === sharedSrc.id)!,
      ];
      expect(sharedOutcomes.filter((o) => o.status === 'SUCCESS')).toHaveLength(1);
      expect(sharedOutcomes.filter((o) => o.status === 'SKIPPED_ALREADY_RUNNING')).toHaveLength(1);
      expect(fetchCounts.get(sharedSrc.id)).toBe(1);

      expect(batch1.results.find((r) => r.sourceId === uniqueSrcA.id)?.status).toBe('SUCCESS');
      expect(batch2.results.find((r) => r.sourceId === uniqueSrcB.id)?.status).toBe('SUCCESS');
      expect(fetchCounts.get(uniqueSrcA.id)).toBe(1);
      expect(fetchCounts.get(uniqueSrcB.id)).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('O4. Direct executeSourceAdapter coordination: serializes concurrent calls and blocks on existing stale RUNNING rows', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('direct-exec');

    try {
      const raceSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-race`,
          name: `Direct Exec Race ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-race` },
        },
        testDb,
      );
      const staleSource = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-stale`,
          name: `Direct Exec Stale ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-stale` },
        },
        testDb,
      );
      tracker.sourceIds.add(raceSource.id);
      tracker.sourceIds.add(staleSource.id);

      const staleRun = await testDb.ingestionRun.create({
        data: {
          sourceId: staleSource.id,
          startedAt: new Date(Date.now() - 90 * 60_000),
          status: 'RUNNING',
          completedCompletely: false,
        },
      });
      const newerFailed = await testDb.ingestionRun.create({
        data: {
          sourceId: staleSource.id,
          startedAt: new Date(Date.now() - 5 * 60_000),
          finishedAt: new Date(Date.now() - 4 * 60_000),
          durationMs: 60_000,
          status: 'FAILED',
          completedCompletely: false,
        },
      });
      tracker.runIds.add(staleRun.id);
      tracker.runIds.add(newerFailed.id);
      mergeTracker(globalTracker, tracker);

      let directFetches = 0;
      const adapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          directFetches += 1;
          await new Promise((resolve) => setTimeout(resolve, 150));
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const meta = {
        id: raceSource.id,
        sourceKey: raceSource.sourceKey,
        name: raceSource.name,
        provider: 'GREENHOUSE' as const,
        baseUrl: null,
        boardUrl: null,
        pollIntervalMinutes: 360,
        config: { boardSlug: `${tag}-race` },
      };

      const barrier = createRaceBarrier(2);
      const settled = await Promise.allSettled([
        (async () => {
          await barrier();
          return executeSourceAdapter(
            adapter,
            meta,
            { httpClient: createNoExternalNetworkHttpClient() },
            { db: testDb },
          );
        })(),
        (async () => {
          await barrier();
          return executeSourceAdapter(
            adapter,
            meta,
            { httpClient: createNoExternalNetworkHttpClient() },
            { db: testDb },
          );
        })(),
      ]);

      const fulfilled = settled.filter((r) => r.status === 'fulfilled');
      const rejected = settled.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.status === 'rejected' ? rejected[0]!.reason : null).toMatchObject({
        statusCode: 409,
        code: 'SOURCE_INGESTION_IN_PROGRESS',
      });
      expect(directFetches).toBe(1);
      expect(await testDb.ingestionRun.count({ where: { sourceId: raceSource.id } })).toBe(1);

      // Direct executeSourceAdapter on source with stale RUNNING behind newer FAILED fails closed
      await expect(
        executeSourceAdapter(
          adapter,
          {
            ...meta,
            id: staleSource.id,
            sourceKey: staleSource.sourceKey,
            name: staleSource.name,
            config: { boardSlug: `${tag}-stale` },
          },
          { httpClient: createNoExternalNetworkHttpClient() },
          { db: testDb },
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'SOURCE_INGESTION_IN_PROGRESS',
      });
      expect((await testDb.ingestionRun.findUnique({ where: { id: staleRun.id } }))?.status).toBe(
        'RUNNING',
      );
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('O5. Coordinator rollback & orchestrator dispatch failure cleanup: rolled-back claims leave no lock/run, and pre-reconcile throws transition to FAILED', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('coord-rb');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Coordinator Rollback ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      // 1. Force rollback inside claimSourceExecution -> zero RUNNING rows & advisory lock released
      await expect(
        claimSourceExecution({
          sourceId: source.id,
          sourceKey: source.sourceKey,
          db: testDb,
          afterActiveRunCheck: async () => {
            throw new Error('Intentional coordinator rollback failure');
          },
        }),
      ).rejects.toThrowError('Intentional coordinator rollback failure');

      expect(await testDb.ingestionRun.count({ where: { sourceId: source.id } })).toBe(0);

      // 2. Orchestrator dispatch failure after claiming transitions claimed run to FAILED cleanly
      const failingDispatchOrch = createSourceIngestionOrchestrator({
        db: testDb,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
        executeAdapter: async () => {
          throw new Error('Simulated pre-reconcile executor failure');
        },
      });
      const failedOutcome = await failingDispatchOrch.runSourceById(source.id, { db: testDb });
      expect(failedOutcome.status).toBe('FAILED');
      expect(failedOutcome.executed).toBe(false);
      expect(
        await testDb.ingestionRun.count({ where: { sourceId: source.id, status: 'RUNNING' } }),
      ).toBe(0);
      expect(
        await testDb.ingestionRun.count({ where: { sourceId: source.id, status: 'FAILED' } }),
      ).toBe(1);

      // 3. Subsequent normal execution succeeds immediately once lock & RUNNING state are clear
      const okAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };
      const okOrch = createSourceIngestionOrchestrator({
        db: testDb,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: okAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });
      const recovered = await okOrch.runSourceById(source.id, { db: testDb });
      expect(recovered.status).toBe('SUCCESS');
      expect(
        await testDb.ingestionRun.count({ where: { sourceId: source.id, status: 'SUCCESS' } }),
      ).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P1. Active heartbeat in PostgreSQL: periodic heartbeat extends leaseExpiresAt, blocks second worker, and refuses premature recovery', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('hb-live');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Heartbeat Live ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let releaseFetch!: () => void;
      const fetchGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      let notifyStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });

      const slowAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          notifyStarted();
          await fetchGate;
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const registry = createAdapterRegistry(
        DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
          reg.provider === 'GREENHOUSE'
            ? { ...reg, adapter: slowAdapter as OpportunitySourceAdapter<unknown> }
            : reg,
        ),
      );
      const worker1 = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });
      const worker2 = createSourceIngestionOrchestrator({
        db: testDb,
        registry,
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const run1Promise = worker1.runSourceById(source.id, {
        db: testDb,
        leaseOwnerId: `worker-live-${tag}`,
        leaseDurationMs: 12_000,
        heartbeatIntervalMs: 300,
      });

      let initialRow: Awaited<ReturnType<typeof testDb.ingestionRun.findFirst>> = null;
      try {
        await fetchStarted;
        initialRow = await testDb.ingestionRun.findFirst({
          where: { sourceId: source.id, status: 'RUNNING' },
        });
        expect(initialRow).not.toBeNull();
        expect(initialRow?.leaseOwnerId).toBe(`worker-live-${tag}`);

        // Synchronize deterministically on observed heartbeat persistence in PostgreSQL
        let renewedRow: Awaited<ReturnType<typeof testDb.ingestionRun.findUnique>> = null;
        const deadlineMs = Date.now() + 10_000;
        while (Date.now() < deadlineMs) {
          const latest = await testDb.ingestionRun.findUnique({ where: { id: initialRow!.id } });
          if (
            latest?.lastHeartbeatAt &&
            latest.leaseExpiresAt &&
            latest.lastHeartbeatAt.getTime() > initialRow!.startedAt.getTime() &&
            latest.leaseExpiresAt.getTime() > initialRow!.leaseExpiresAt!.getTime()
          ) {
            renewedRow = latest;
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 150));
        }

        if (!renewedRow) {
          throw new Error(
            `Timed out waiting for heartbeat renewal on IngestionRun "${initialRow!.id}".`,
          );
        }

        expect(renewedRow.lastHeartbeatAt!.getTime()).toBeGreaterThan(
          initialRow!.startedAt.getTime(),
        );
        expect(renewedRow.leaseExpiresAt!.getTime()).toBeGreaterThan(
          initialRow!.leaseExpiresAt!.getTime(),
        );

        // Active heartbeat prevents premature stale detection and refuses recovery (409)
        const stale = await detectStaleIngestionRuns({ sourceId: source.id }, testDb);
        expect(stale.totalStaleCount).toBe(0);

        await expect(
          recoverAbandonedSourceExecution(source.id, {}, { db: testDb }),
        ).rejects.toMatchObject({ statusCode: 409, code: 'RUN_LEASE_STILL_ACTIVE' });

        // Second independent worker cannot start during active lease
        const blockedWorker2 = await worker2.runSourceById(source.id, { db: testDb });
        expect(blockedWorker2.status).toBe('SKIPPED_ALREADY_RUNNING');
        expect(blockedWorker2.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
      } finally {
        releaseFetch();
      }

      const completed = await run1Promise;
      expect(completed.status).toBe('SUCCESS');
      const finalRow = await testDb.ingestionRun.findUnique({ where: { id: initialRow!.id } });
      expect(finalRow?.status).toBe('SUCCESS');
      expect(finalRow?.leaseToken).toBeNull();
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P2. Expired lease detection & admin recovery API in PostgreSQL: preserves history and unblocks subsequent execution', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('exp-rec');
    const adminEmail = `rec-admin-${tag}@example.com`;

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Expired Recovery ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      const seededOpp = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: `hist-${tag}`,
          ...makeCandidate(tag, `hist-${tag}`, `Historical Opportunity ${tag}`),
        },
        testDb,
      );
      tracker.opportunityIds.add(seededOpp.opportunity.id);

      const historicalSuccess = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 2 * 3_600_000),
          finishedAt: new Date(Date.now() - 2 * 3_600_000 + 30_000),
          durationMs: 30_000,
          status: 'SUCCESS',
          completedCompletely: true,
          fetchedCount: 1,
          createdCount: 1,
        },
      });
      const abandonedRun = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 120_000),
          status: 'RUNNING',
          completedCompletely: false,
          fetchedCount: 2,
          createdCount: 0,
          leaseOwnerId: `crashed-worker-${tag}`,
          leaseToken: `dead-token-${tag}`,
          lastHeartbeatAt: new Date(Date.now() - 90_000),
          leaseExpiresAt: new Date(Date.now() - 10_000),
        },
      });
      tracker.runIds.add(historicalSuccess.id);
      tracker.runIds.add(abandonedRun.id);

      const okAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: [{ id: `hist-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Historical Opportunity ${tag}`),
        }),
      };
      const orchestrator = createSourceIngestionOrchestrator({
        db: testDb,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: okAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      const app = createApp({
        db: testDb,
        frontendUrl: FRONTEND_ORIGIN,
        jwtSecret: TEST_JWT_SECRET,
        jwtExpiresIn: '1h',
        adminEmails: [adminEmail],
        ingestionOrchestrator: orchestrator,
        authRateLimiter: createNoopLimiter(),
        registerRateLimiter: createNoopLimiter(),
        loginRateLimiter: createNoopLimiter(),
        adminRetryRateLimiter: createNoopLimiter(),
      });

      const { cookie: adminCookie } = await registerUserAndGetCookie(
        app,
        adminEmail,
        'Recovery Admin',
        tracker,
      );
      mergeTracker(globalTracker, tracker);

      // Expired lease is detected immediately even though startedAt was only 2m ago (< 30m)
      const inspectRes = await request(app)
        .get(`/api/v1/admin/ingestion/sources/${source.id}/recovery`)
        .set('Cookie', adminCookie);
      expect(inspectRes.status).toBe(200);
      expect(inspectRes.body.data.canRecover).toBe(true);
      expect(inspectRes.body.data.abandonedExecutions[0].runId).toBe(abandonedRun.id);
      expect(inspectRes.body.data.abandonedExecutions[0].executionState).toBe('EXPIRED_LEASE');
      expect(JSON.stringify(inspectRes.body)).not.toContain(`dead-token-${tag}`);

      const recoverRes = await request(app)
        .post(`/api/v1/admin/ingestion/sources/${source.id}/recover`)
        .set('Origin', FRONTEND_ORIGIN)
        .set('Cookie', adminCookie)
        .send({ reason: 'Confirmed pod OOMKilled' });
      expect(recoverRes.status).toBe(200);
      expect(recoverRes.body.data.recoveredCount).toBe(1);
      expect(recoverRes.body.data.recoveredRuns[0].id).toBe(abandonedRun.id);
      expect(recoverRes.body.data.recoveredRuns[0].status).toBe('FAILED');
      expect(recoverRes.body.data.recoveredRuns[0].errorCode).toBe('EXECUTION_LEASE_EXPIRED');

      // Recovery did not delete historical runs or opportunities
      expect(await testDb.ingestionRun.findUnique({ where: { id: historicalSuccess.id } })).not.toBeNull();
      expect(await testDb.opportunity.findUnique({ where: { id: seededOpp.opportunity.id } })).not.toBeNull();
      const recoveredDbRow = await testDb.ingestionRun.findUnique({ where: { id: abandonedRun.id } });
      expect(recoveredDbRow?.status).toBe('FAILED');
      expect(recoveredDbRow?.leaseToken).toBeNull();
      expect(recoveredDbRow?.recoveredAt).not.toBeNull();

      // Next execution succeeds cleanly
      const nextOutcome = await orchestrator.runSourceById(source.id, { db: testDb });
      expect(nextOutcome.status).toBe('SUCCESS');
      expect(await testDb.ingestionRun.count({ where: { sourceId: source.id } })).toBe(3);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P3. Concurrent recovery race in PostgreSQL: two callers racing on the same abandoned source produce only one winner', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('rec-race');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Recovery Race ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      const abandoned = await testDb.ingestionRun.create({
        data: {
          sourceId: source.id,
          startedAt: new Date(Date.now() - 120_000),
          status: 'RUNNING',
          completedCompletely: false,
          leaseOwnerId: `crashed-${tag}`,
          leaseToken: `token-${tag}`,
          lastHeartbeatAt: new Date(Date.now() - 100_000),
          leaseExpiresAt: new Date(Date.now() - 10_000),
        },
      });
      tracker.runIds.add(abandoned.id);
      mergeTracker(globalTracker, tracker);

      const barrier = createRaceBarrier(2);
      const settled = await Promise.allSettled([
        (async () => {
          await barrier();
          return recoverAbandonedSourceExecution(
            source.id,
            { reason: 'Admin 1 race' },
            { db: testDb, recoveredBy: 'admin:1' },
          );
        })(),
        (async () => {
          await barrier();
          return recoverAbandonedSourceExecution(
            source.id,
            { reason: 'Admin 2 race' },
            { db: testDb, recoveredBy: 'admin:2' },
          );
        })(),
      ]);

      const won = settled.filter((r) => r.status === 'fulfilled');
      const lost = settled.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      if (won[0]!.status === 'fulfilled') {
        expect(won[0]!.value.recoveredCount).toBe(1);
      }
      if (lost[0]!.status === 'rejected') {
        expect(lost[0]!.reason).toMatchObject({
          statusCode: 400,
          code: 'NO_ABANDONED_RUN_TO_RECOVER',
        });
      }
      expect(await testDb.ingestionRun.count({ where: { sourceId: source.id } })).toBe(1);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P4. Evicted worker fencing in PostgreSQL: paused Worker 1 cannot finalize or persist after recovery and Worker 2 completes', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('evict-fence');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Evicted Fence ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let releaseOldWorker!: () => void;
      const oldWorkerGate = new Promise<void>((resolve) => {
        releaseOldWorker = resolve;
      });
      let notifyOldEntered!: () => void;
      const oldEntered = new Promise<void>((resolve) => {
        notifyOldEntered = resolve;
      });

      const oldAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          notifyOldEntered();
          await oldWorkerGate;
          return {
            items: [{ id: `stale-ghost-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Ghost Opportunity ${tag}`),
        }),
      };

      const startTime = new Date(Date.now() - 60_000);
      const oldWorkerPromise = executeSourceAdapter(
        oldAdapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: { boardSlug: tag },
        },
        { httpClient: createNoExternalNetworkHttpClient(), now: startTime },
        {
          db: testDb,
          now: startTime,
          startedAt: startTime,
          leaseOwnerId: `old-stalled-${tag}`,
          leaseDurationMs: 5000,
          heartbeatIntervalMs: 1000,
          enableHeartbeat: false, // Worker frozen before heartbeat renewal
        },
      );

      await oldEntered;
      const run1 = await testDb.ingestionRun.findFirst({
        where: { sourceId: source.id, status: 'RUNNING' },
      });
      expect(run1).not.toBeNull();
      tracker.runIds.add(run1!.id);

      // Lease expires -> operator recovers run1 -> Worker 2 runs cleanly and succeeds
      const recovered = await recoverAbandonedRunsForSource({
        sourceId: source.id,
        db: testDb,
        now: new Date(startTime.getTime() + 10_000),
        reason: 'Old worker frozen beyond lease',
      });
      expect(recovered.recoveredCount).toBe(1);

      const newAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: [{ id: `fresh-w2-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Worker 2 Fresh ${tag}`),
        }),
      };
      const w2Summary = await executeSourceAdapter(
        newAdapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: { boardSlug: tag },
        },
        { httpClient: createNoExternalNetworkHttpClient() },
        { db: testDb, leaseOwnerId: `fresh-w2-${tag}` },
      );
      expect(w2Summary.status).toBe('SUCCESS');

      // Now unpause Worker 1 -> it MUST fail with INGESTION_LEASE_LOST and NOT persist ghost record or overwrite run1!
      releaseOldWorker();
      await expect(oldWorkerPromise).rejects.toMatchObject({
        statusCode: 409,
        code: 'INGESTION_LEASE_LOST',
      });

      const ghostRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `stale-ghost-${tag}` } },
      });
      expect(ghostRecord).toBeNull();

      const freshRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: source.id, externalId: `fresh-w2-${tag}` } },
      });
      expect(freshRecord).not.toBeNull();

      const persistedRun1 = await testDb.ingestionRun.findUnique({ where: { id: run1!.id } });
      expect(persistedRun1?.status).toBe('FAILED');
      expect(persistedRun1?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');

      const persistedSource = await testDb.sourceDefinition.findUnique({ where: { id: source.id } });
      expect(persistedSource?.consecutiveFailures).toBe(0);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P5. Heartbeat fencing in PostgreSQL: heartbeat renewal failure aborts adapter fetch signal when ownership is externally revoked', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('hb-abort');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `Heartbeat Abort ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);
      mergeTracker(globalTracker, tracker);

      let signalAbortedObserved = false;
      let notifyInFetch!: () => void;
      const inFetch = new Promise<void>((resolve) => {
        notifyInFetch = resolve;
      });

      const abortAwareAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords(_src, ctx) {
          notifyInFetch();
          await new Promise<void>((_resolve, reject) => {
            if (ctx.signal?.aborted) {
              signalAbortedObserved = true;
              reject(ctx.signal.reason ?? new Error('Aborted'));
              return;
            }
            ctx.signal?.addEventListener(
              'abort',
              () => {
                signalAbortedObserved = true;
                reject(ctx.signal?.reason ?? new Error('Aborted'));
              },
              { once: true },
            );
          });
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const workerPromise = executeSourceAdapter(
        abortAwareAdapter,
        {
          id: source.id,
          sourceKey: source.sourceKey,
          name: source.name,
          provider: 'GREENHOUSE',
          baseUrl: null,
          boardUrl: null,
          pollIntervalMinutes: 360,
          config: { boardSlug: tag },
        },
        { httpClient: createNoExternalNetworkHttpClient() },
        {
          db: testDb,
          leaseOwnerId: `hb-abort-${tag}`,
          leaseDurationMs: 1200,
          heartbeatIntervalMs: 150,
        },
      );
      const workerOutcomePromise = workerPromise.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );

      await inFetch;
      const running = await testDb.ingestionRun.findFirst({
        where: { sourceId: source.id, status: 'RUNNING' },
      });
      expect(running).not.toBeNull();

      // Simulate external recovery past the 1200ms lease horizon while fetch is still awaiting.
      // Passing a deterministic future `now` avoids racing a separate backdate UPDATE against the
      // live 150ms heartbeat renewal over remote Neon roundtrips.
      await recoverAbandonedRunsForSource({
        sourceId: source.id,
        db: testDb,
        now: new Date(Date.now() + 30_000),
        reason: 'External revocation during slow fetch',
      });

      const workerOutcome = await workerOutcomePromise;
      expect(workerOutcome.status).toBe('rejected');
      if (workerOutcome.status === 'rejected') {
        expect(workerOutcome.reason).toMatchObject({
          statusCode: 409,
          code: 'INGESTION_LEASE_LOST',
        });
      }
      expect(signalAbortedObserved).toBe(true);
      const finalRow = await testDb.ingestionRun.findUnique({ where: { id: running!.id } });
      expect(finalRow?.status).toBe('FAILED');
      expect(finalRow?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('P6. Config-ordering safety & provider failure lifecycle in PostgreSQL: active RUNNING blocks before config errors, invalid config leaves zero RUNNING rows, and provider failure clears lease', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('cfg-prov');

    try {
      const invalidSrc = await testDb.sourceDefinition.create({
        data: {
          sourceKey: `${tag}-invalid`,
          name: `Invalid Cfg ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { invalidKey: true },
        },
      });
      const failingProviderSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-fail`,
          name: `Fail Prov ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: `${tag}-fail` },
        },
        testDb,
      );
      tracker.sourceIds.add(invalidSrc.id);
      tracker.sourceIds.add(failingProviderSrc.id);
      mergeTracker(globalTracker, tracker);

      const failingAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          throw new Error('Upstream provider HTTP 503 outage');
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const orchestrator = createSourceIngestionOrchestrator({
        db: testDb,
        registry: createAdapterRegistry(
          DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
            reg.provider === 'GREENHOUSE'
              ? { ...reg, adapter: failingAdapter as OpportunitySourceAdapter<unknown> }
              : reg,
          ),
        ),
        httpClient: createNoExternalNetworkHttpClient(),
        activeSourceIds: new Set(),
      });

      // 1. Invalid config with no active run -> FAILED with ZERO RUNNING/orphan rows
      const invalidOutcome = await orchestrator.runSourceById(invalidSrc.id, { db: testDb });
      expect(invalidOutcome.status).toBe('FAILED');
      expect(invalidOutcome.errorCode).toBe('INVALID_GREENHOUSE_CONFIG');
      expect(await testDb.ingestionRun.count({ where: { sourceId: invalidSrc.id } })).toBe(0);

      // 2. Active RUNNING run on invalidSrc -> consistent SKIPPED_ALREADY_RUNNING conflict
      const activeRow = await testDb.ingestionRun.create({
        data: {
          sourceId: invalidSrc.id,
          startedAt: new Date(),
          status: 'RUNNING',
          completedCompletely: false,
          leaseOwnerId: `active-${tag}`,
          leaseToken: `active-tok-${tag}`,
          lastHeartbeatAt: new Date(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
        },
      });
      tracker.runIds.add(activeRow.id);
      const conflictOutcome = await orchestrator.runSourceById(invalidSrc.id, { db: testDb });
      expect(conflictOutcome.status).toBe('SKIPPED_ALREADY_RUNNING');
      expect(conflictOutcome.errorCode).toBe('SOURCE_INGESTION_IN_PROGRESS');
      expect(await testDb.ingestionRun.count({ where: { sourceId: invalidSrc.id } })).toBe(1);

      // 3. Provider failure transitions run to FAILED cleanly, clears leaseToken, and leaves 0 RUNNING rows
      const failOutcome = await orchestrator.runSourceById(failingProviderSrc.id, { db: testDb });
      expect(failOutcome.status).toBe('FAILED');
      expect(failOutcome.executed).toBe(true);
      expect(
        await testDb.ingestionRun.count({ where: { sourceId: failingProviderSrc.id, status: 'RUNNING' } }),
      ).toBe(0);
      const persistedFail = await testDb.ingestionRun.findFirst({
        where: { sourceId: failingProviderSrc.id },
      });
      expect(persistedFail?.status).toBe('FAILED');
      expect(persistedFail?.leaseToken).toBeNull();
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('Q. Multi-worker scheduled discovery & PostgreSQL coordination: two concurrent workers yield exactly one IngestionRun, auto-recover stale leases safely, and expire deadlines', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('worker-coord');

    try {
      const dueSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-due`,
          name: `Worker Due ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          pollIntervalMinutes: 60,
          config: { boardSlug: `${tag}-due` },
        },
        testDb,
      );
      const staleSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-stale`,
          name: `Worker Stale ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          pollIntervalMinutes: 60,
          config: { boardSlug: `${tag}-stale` },
        },
        testDb,
      );
      tracker.sourceIds.add(dueSrc.id);
      tracker.sourceIds.add(staleSrc.id);
      mergeTracker(globalTracker, tracker);

      const now = new Date();
      // Create an expired RUNNING lease on staleSrc simulating a crashed worker
      const staleRow = await testDb.ingestionRun.create({
        data: {
          sourceId: staleSrc.id,
          startedAt: new Date(now.getTime() - 240_000),
          status: 'RUNNING',
          completedCompletely: false,
          leaseOwnerId: `dead-${tag}`,
          leaseToken: `dead-tok-${tag}`,
          lastHeartbeatAt: new Date(now.getTime() - 180_000),
          leaseExpiresAt: new Date(now.getTime() - 60_000),
        },
      });
      tracker.runIds.add(staleRow.id);

      const openExpiredOpp = await testDb.opportunity.create({
        data: {
          dedupeKey: `worker-open-exp-${tag}`,
          title: `Worker Expired Open ${tag}`,
          category: 'INTERNSHIP',
          description: 'Open opportunity past deadline',
          applicationUrl: `https://example.com/${tag}/open`,
          canonicalApplicationUrl: `https://example.com/${tag}/open`,
          status: 'OPEN',
          applicationDeadline: new Date(now.getTime() - 60_000),
        },
      });
      const closedExpiredOpp = await testDb.opportunity.create({
        data: {
          dedupeKey: `worker-closed-exp-${tag}`,
          title: `Worker Expired Closed ${tag}`,
          category: 'INTERNSHIP',
          description: 'Provider closed opportunity past deadline',
          applicationUrl: `https://example.com/${tag}/closed`,
          canonicalApplicationUrl: `https://example.com/${tag}/closed`,
          status: 'CLOSED',
          statusReason: 'PROVIDER_CLOSED',
          applicationDeadline: new Date(now.getTime() - 60_000),
        },
      });
      tracker.opportunityIds.add(openExpiredOpp.id);
      tracker.opportunityIds.add(closedExpiredOpp.id);

      // Two concurrent workers run cycles at the exact same timestamp against Neon PostgreSQL.
      let fetchEnterCount = 0;
      let releaseFetch!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseFetch = resolve;
      });
      let firstEntered!: () => void;
      const firstEnteredPromise = new Promise<void>((resolve) => {
        firstEntered = resolve;
      });

      const singleWinnerAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords(src) {
          if (src.id === dueSrc.id) {
            fetchEnterCount += 1;
            firstEntered();
            await slowGate;
          }
          return {
            items: [{ id: `w-item-${tag}` }],
            completedCompletely: true,
            fetchedCount: 1,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({
          kind: 'opportunity',
          externalId: r.id,
          input: makeCandidate(tag, r.id, `Worker Created ${tag}`),
        }),
      };

      const makeSlowPgWorker = (ownerId: string) => {
        const orch = createSourceIngestionOrchestrator({
          db: testDb,
          registry: createAdapterRegistry(
            DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
              reg.provider === 'GREENHOUSE'
                ? { ...reg, adapter: singleWinnerAdapter as OpportunitySourceAdapter<unknown> }
                : reg,
            ),
          ),
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });
        return createIngestionWorker({
          db: testDb,
          orchestrator: orch,
          enabled: true,
          leaseOwnerId: ownerId,
          batchLimit: 20,
          concurrency: 2,
          deadlineExpirationIntervalMs: 60_000,
          expireDeadlinesFn: expirePassedDeadlines,
          httpClient: createNoExternalNetworkHttpClient(),
          logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
      };

      const pgWorkerA = makeSlowPgWorker(`pg-worker-a-${tag}`);
      const pgWorkerB = makeSlowPgWorker(`pg-worker-b-${tag}`);

      const runAPromise = pgWorkerA.runCycle(now);
      await firstEnteredPromise;
      const runBResult = await pgWorkerB.runCycle(new Date(now.getTime() + 1000));
      releaseFetch();
      const runAResult = await runAPromise;

      const allDueRuns = await testDb.ingestionRun.findMany({ where: { sourceId: dueSrc.id } });
      for (const r of allDueRuns) tracker.runIds.add(r.id);

      const createdOpps = await testDb.opportunity.findMany({
        where: { sourceRecords: { some: { sourceId: dueSrc.id } } },
        select: { id: true },
      });
      for (const o of createdOpps) tracker.opportunityIds.add(o.id);

      expect(fetchEnterCount).toBe(1);
      expect(allDueRuns).toHaveLength(1);
      expect(allDueRuns[0]?.status).toBe('SUCCESS');
      expect(runAResult.batchResult?.executedCount).toBe(1);
      // Worker B observed active RUNNING row (or SKIPPED_ALREADY_RUNNING) and created ZERO duplicate runs
      expect(runBResult.batchResult).toBeNull();

      // Stale run on staleSrc was automatically recovered during due discovery
      const refreshedStale = await testDb.ingestionRun.findUnique({ where: { id: staleRow.id } });
      expect(refreshedStale?.status).toBe('FAILED');
      expect(refreshedStale?.errorCode).toBe('EXECUTION_LEASE_EXPIRED');
      expect(refreshedStale?.leaseToken).toBeNull();

      // Deadline sweep expired OPEN without overwriting provider-reported CLOSED
      const refreshedOpen = await testDb.opportunity.findUnique({ where: { id: openExpiredOpp.id } });
      const refreshedClosed = await testDb.opportunity.findUnique({ where: { id: closedExpiredOpp.id } });
      expect(refreshedOpen?.status).toBe('EXPIRED');
      expect(refreshedClosed?.status).toBe('CLOSED');

      // Simultaneous discovery -> race into orchestrator.runBatch (real PostgreSQL advisory-lock mutual exclusion)
      const raceSrc = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-sim-race`,
          name: `Worker Sim Race ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          pollIntervalMinutes: 60,
          config: { boardSlug: `${tag}-sim-race` },
        },
        testDb,
      );
      tracker.sourceIds.add(raceSrc.id);

      const simDiscovery = await discoverDueSources({ db: testDb, now });
      const raceTargetSources = simDiscovery.dueSources.filter((s) => s.id === raceSrc.id);
      expect(raceTargetSources).toHaveLength(1);

      const fastRaceAdapter: OpportunitySourceAdapter<{ id: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          await new Promise((resolve) => setTimeout(resolve, 60));
          return { items: [], completedCompletely: true, fetchedCount: 0 };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => ({ kind: 'filtered', externalId: r.id, reason: 'none' }),
      };

      const makeRaceOrchestrator = () =>
        createSourceIngestionOrchestrator({
          db: testDb,
          registry: createAdapterRegistry(
            DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
              reg.provider === 'GREENHOUSE'
                ? { ...reg, adapter: fastRaceAdapter as OpportunitySourceAdapter<unknown> }
                : reg,
            ),
          ),
          httpClient: createNoExternalNetworkHttpClient(),
          activeSourceIds: new Set(),
        });

      const [simA, simB] = await Promise.all([
        makeRaceOrchestrator().runBatch({
          db: testDb,
          sources: raceTargetSources,
          leaseOwnerId: `sim-a-${tag}`,
        }),
        makeRaceOrchestrator().runBatch({
          db: testDb,
          sources: raceTargetSources,
          leaseOwnerId: `sim-b-${tag}`,
        }),
      ]);

      const simRuns = await testDb.ingestionRun.findMany({ where: { sourceId: raceSrc.id } });
      for (const r of simRuns) tracker.runIds.add(r.id);

      expect(simRuns).toHaveLength(1);
      expect(simRuns[0]?.status).toBe('SUCCESS');
      expect(simA.executedCount + simB.executedCount).toBe(1);
      expect(simA.skippedAlreadyRunningCount + simB.skippedAlreadyRunningCount).toBe(1);

      // Empty due discovery right after execution finds 0 due sources for our tag
      const immediateFollowup = await discoverDueSources({
        db: testDb,
        now: new Date(now.getTime() + 5000),
      });
      expect(
        immediateFollowup.dueSources.some(
          (s) => s.id === dueSrc.id || s.id === staleSrc.id || s.id === raceSrc.id,
        ),
      ).toBe(false);
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('R. Shutdown cancellation & recovery in PostgreSQL: mid-loop abort preserves committed records, marks FAILED (EXECUTION_ABORTED) without reconciliation, and recovers crashed leases without stale writes', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('shutdown-pg');

    try {
      const src = await createOrUpdateSourceDefinition(
        {
          sourceKey: `${tag}-src`,
          name: `Shutdown PG ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          pollIntervalMinutes: 60,
          config: { boardSlug: `${tag}-src` },
        },
        testDb,
      );
      tracker.sourceIds.add(src.id);
      mergeTracker(globalTracker, tracker);

      // Existing opportunity & source record must stay ACTIVE when run is aborted
      const baseline = await upsertOpportunityFromSource(
        {
          sourceId: src.id,
          externalId: `baseline-${tag}`,
          title: `Baseline Opp ${tag}`,
          organization: 'Acme',
          category: 'INTERNSHIP',
          description: 'Baseline description',
          applicationUrl: `https://example.com/${tag}/baseline`,
          skills: [],
        },
        testDb,
      );
      tracker.opportunityIds.add(baseline.opportunity.id);

      const abortController = new AbortController();
      const midAbortAdapter: OpportunitySourceAdapter<{ id: string; title: string }> = {
        provider: 'GREENHOUSE',
        async fetchPublishedRecords() {
          return {
            items: [
              { id: `item1-${tag}`, title: `Item 1 ${tag}` },
              { id: `item2-${tag}`, title: `Item 2 ${tag}` },
            ],
            completedCompletely: true,
            fetchedCount: 2,
          };
        },
        extractExternalId: (r) => r.id,
        normalizeRecord: (r) => {
          if (r.id === `item2-${tag}`) {
            abortController.abort(new Error('SIGTERM received during persistence loop'));
          }
          return {
            kind: 'opportunity',
            externalId: r.id,
            input: makeCandidate(tag, r.id, r.title),
          };
        },
      };

      const abortedSummary = await executeSourceAdapter(
        midAbortAdapter,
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
        {
          httpClient: createNoExternalNetworkHttpClient(),
          signal: abortController.signal,
        },
        { db: testDb, missingThreshold: 1 },
      );
      tracker.runIds.add(abortedSummary.runId);

      const createdOpps = await testDb.opportunity.findMany({
        where: { sourceRecords: { some: { sourceId: src.id } } },
        select: { id: true },
      });
      for (const o of createdOpps) tracker.opportunityIds.add(o.id);

      expect(abortedSummary.status).toBe('FAILED');
      expect(abortedSummary.errorCode).toBe('EXECUTION_ABORTED');
      expect(abortedSummary.completedCompletely).toBe(false);
      expect(abortedSummary.markedMissingCount).toBe(0);

      // Baseline record stays ACTIVE (not marked MISSING on aborted run); item-1 committed, item-2 skipped
      const baselineRecord = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: src.id, externalId: `baseline-${tag}` } },
      });
      expect(baselineRecord?.availability).toBe('ACTIVE');

      const item1Record = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: src.id, externalId: `item1-${tag}` } },
      });
      const item2Record = await testDb.opportunitySourceRecord.findUnique({
        where: { sourceId_externalId: { sourceId: src.id, externalId: `item2-${tag}` } },
      });
      expect(item1Record).not.toBeNull();
      expect(item2Record).toBeNull();
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('S. Matching data model & digest persistence in PostgreSQL: enforces ProfilePreference 1:1, OpportunityMatch uniqueness, cascade deletes, and digest updates', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('m421-schema');

    try {
      const user = await testDb.user.create({
        data: {
          email: `m421-${tag}@example.com`,
          passwordHash: 'hashed-test-password',
          fullName: 'Digest Integration User',
        },
      });
      tracker.userIds.add(user.id);

      const savedProfile = await saveExtractedProfile(
        user.id,
        {
          fullName: 'Digest Integration User',
          email: `m421-${tag}@example.com`,
          phone: null,
          location: 'Bengaluru, India',
          headline: 'CS Student',
          summary: null,
          profileLinks: [],
          educations: [
            {
              institution: 'IIT Madras',
              degree: 'B.Tech',
              fieldOfStudy: 'CS',
              startDate: '2022',
              endDate: '2026',
              description: null,
            },
          ],
          skills: [{ name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' }],
          projects: [],
          experiences: [],
          achievements: [],
          interests: [{ name: 'Systems' }],
          researchWorks: [],
          leadershipRoles: [],
          extracurriculars: [],
          competitiveProfiles: [],
        },
        testDb,
      );
      expect(savedProfile.contentDigest).toMatch(/^[a-f0-9]{64}$/);
      const initialProfileDigest = savedProfile.contentDigest!;

      // ProfilePreference is 1:1 with Profile and keeps unprovided fields unknown (null / empty)
      const pref = await testDb.profilePreference.create({
        data: {
          profileId: savedProfile.id,
          preferredCategories: ['INTERNSHIP'],
          targetGraduationYear: 2026,
        },
      });
      expect(pref.willingToRelocate).toBeNull();
      expect(pref.citizenshipCountryCode).toBeNull();
      expect(pref.currentDegreeLevel).toBeNull();
      expect(pref.workAuthorizationCountries).toEqual([]);

      await expect(
        testDb.profilePreference.create({
          data: { profileId: savedProfile.id },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // Opportunity digest persistence + deadline expiration digest refresh
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `M421 Source ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      const oppRes = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: `opp-${tag}`,
          ...makeCandidate(tag, `opp-${tag}`, `M421 Opp ${tag}`),
          applicationDeadline: new Date('2027-01-15T00:00:00.000Z'),
        },
        testDb,
      );
      tracker.opportunityIds.add(oppRes.opportunity.id);
      expect(oppRes.opportunity.status).toBe('OPEN');
      expect(oppRes.opportunity.contentDigest).toMatch(/^[a-f0-9]{64}$/);
      const openOppDigest = oppRes.opportunity.contentDigest!;

      // Updating phone/fullName does not change digest once preference state is reflected
      const phoneProf = await updateCurrentProfile(
        user.id,
        { phone: '+91-9000090000' },
        testDb,
      );
      expect(phoneProf.contentDigest).not.toBe(initialProfileDigest);
      const digestWithPref = phoneProf.contentDigest!;
      const nameProf = await updateCurrentProfile(
        user.id,
        { fullName: 'Cosmetic Rename Only' },
        testDb,
      );
      expect(nameProf.contentDigest).toBe(digestWithPref);

      const skillProf = await updateCurrentProfile(
        user.id,
        {
          skills: [
            { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
            { name: 'PostgreSQL', category: 'Databases', evidenceType: 'demonstrated' },
          ],
        },
        testDb,
      );
      expect(skillProf.contentDigest).not.toBe(digestWithPref);

      // Deadline expiration transitions OPEN -> EXPIRED and updates Opportunity.contentDigest
      const expiredCount = await expirePassedDeadlines(
        new Date('2027-01-20T00:00:00.000Z'),
        testDb,
      );
      expect(expiredCount).toBeGreaterThanOrEqual(1);
      const expiredOpp = await testDb.opportunity.findUnique({
        where: { id: oppRes.opportunity.id },
      });
      expect(expiredOpp?.status).toBe('EXPIRED');
      expect(expiredOpp?.contentDigest).not.toBe(openOppDigest);

      // OpportunityMatch enforces unique [profileId, opportunityId] & supports null modelId
      const match = await testDb.opportunityMatch.create({
        data: {
          profileId: savedProfile.id,
          opportunityId: oppRes.opportunity.id,
          eligibilityStatus: 'INELIGIBLE',
          eligibilityChecks: [{ rule: 'OPPORTUNITY_ACTIVE', outcome: 'FAIL', reason: 'Test' }],
          overallScore: 0,
          componentScores: Prisma.DbNull,
          confidence: 'HIGH',
          evidenceCoverage: 1.0,
          matchingSkills: [],
          missingSkills: [],
          strengths: [],
          weaknesses: ['Closed test posting'],
          explanation: 'Deterministic Stage A short-circuit test row.',
          verifiedEvidence: [],
          scoringVersion: 'm4.2.1-test',
          promptVersion: null,
          modelId: null,
          profileDigest: initialProfileDigest,
          opportunityDigest: openOppDigest,
        },
      });
      expect(match.modelId).toBeNull();

      await expect(
        testDb.opportunityMatch.create({
          data: {
            profileId: savedProfile.id,
            opportunityId: oppRes.opportunity.id,
            eligibilityStatus: 'ELIGIBLE',
            eligibilityChecks: [],
            overallScore: 80,
            confidence: 'MEDIUM',
            evidenceCoverage: 0.8,
            explanation: 'Duplicate match attempt.',
            verifiedEvidence: [],
            scoringVersion: 'm4.2.1-test',
            profileDigest: initialProfileDigest,
            opportunityDigest: openOppDigest,
          },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });

      // Cascade delete check: deleting Opportunity removes OpportunityMatch cleanly
      await testDb.opportunity.delete({ where: { id: oppRes.opportunity.id } });
      tracker.opportunityIds.delete(oppRes.opportunity.id);
      expect(await testDb.opportunityMatch.findUnique({ where: { id: match.id } })).toBeNull();

      // Cascade delete check: deleting User removes Profile & ProfilePreference cleanly
      await testDb.user.delete({ where: { id: user.id } });
      tracker.userIds.delete(user.id);
      expect(await testDb.profilePreference.findUnique({ where: { id: pref.id } })).toBeNull();
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  }, 120_000);

  it('T. Deadline-expiration locking & TOCTOU safety in PostgreSQL: serializes with advisory locks, recomputes digest from locked fresh state, and skips extended deadlines', async () => {
    const tracker = createTracker();
    const tag = makeUniqueRunTag('m4211-expiry-lock');

    try {
      const source = await createOrUpdateSourceDefinition(
        {
          sourceKey: tag,
          name: `M4211 Expiry Lock ${tag}`,
          provider: 'GREENHOUSE',
          enabled: true,
          config: { boardSlug: tag },
        },
        testDb,
      );
      tracker.sourceIds.add(source.id);

      // Case 1: Concurrent field update holding the exact upsert advisory lock commits before
      // expirePassedDeadlines acquires the lock -> expirePassedDeadlines must compute the EXPIRED
      // digest from the updated row (title + skills), never the stale pre-lock snapshot.
      const ext1 = `race-upd-${tag}`;
      const opp1Res = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: ext1,
          ...makeCandidate(tag, ext1, `Initial Title ${tag}`),
          applicationDeadline: new Date('2027-01-15T00:00:00.000Z'),
        },
        testDb,
      );
      tracker.opportunityIds.add(opp1Res.opportunity.id);

      let notifyLockHeld!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        notifyLockHeld = resolve;
      });
      let releaseConcurrentUpdate!: () => void;
      const allowConcurrentCommit = new Promise<void>((resolve) => {
        releaseConcurrentUpdate = resolve;
      });

      const lockedUpsertPromise = testDb.$transaction(async (tx) => {
        await acquireTransactionAdvisoryLocks(
          tx,
          buildOpportunityUpsertLockPairs(source.id, ext1, opp1Res.opportunity.dedupeKey),
        );
        notifyLockHeld();
        await allowConcurrentCommit;

        return tx.opportunity.update({
          where: { id: opp1Res.opportunity.id },
          data: {
            title: `Updated Under Lock ${tag}`,
            skills: {
              deleteMany: {},
              create: [{ name: 'Rust', normalizedName: 'rust' }],
            },
          },
          include: {
            skills: { orderBy: { normalizedName: 'asc' } },
          },
        });
      });

      await lockHeld;
      // Start expirePassedDeadlines WHILE lockedUpsertPromise holds pg_advisory_xact_lock
      // (so pre-scan sees Initial Title + OPEN, then blocks waiting on the PostgreSQL advisory lock).
      const expiryPromise = expirePassedDeadlines(
        new Date('2027-01-20T00:00:00.000Z'),
        testDb,
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      releaseConcurrentUpdate();

      const [updatedOppInTx, expiredCount] = await Promise.all([
        lockedUpsertPromise,
        expiryPromise,
      ]);
      expect(updatedOppInTx.title).toBe(`Updated Under Lock ${tag}`);
      expect(expiredCount).toBeGreaterThanOrEqual(1);

      const finalOpp1 = await testDb.opportunity.findUnique({
        where: { id: opp1Res.opportunity.id },
        include: { skills: { orderBy: { normalizedName: 'asc' } } },
      });
      expect(finalOpp1?.status).toBe('EXPIRED');
      expect(finalOpp1?.title).toBe(`Updated Under Lock ${tag}`);
      expect(finalOpp1?.skills.map((s) => s.normalizedName)).toEqual(['rust']);
      expect(finalOpp1?.contentDigest).toBe(computeOpportunityContentDigest(finalOpp1!));

      // Case 2: Concurrent deadline extension under lock -> expirePassedDeadlines re-reads and skips.
      const ext2 = `race-ext-${tag}`;
      const opp2Res = await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: ext2,
          ...makeCandidate(tag, ext2, `Extended Deadline ${tag}`),
          applicationDeadline: new Date('2027-01-15T00:00:00.000Z'),
        },
        testDb,
      );
      tracker.opportunityIds.add(opp2Res.opportunity.id);

      let notifyExtLockHeld!: () => void;
      const extLockHeld = new Promise<void>((resolve) => {
        notifyExtLockHeld = resolve;
      });
      let releaseExtCommit!: () => void;
      const allowExtCommit = new Promise<void>((resolve) => {
        releaseExtCommit = resolve;
      });

      const extendDeadlinePromise = testDb.$transaction(async (tx) => {
        await acquireTransactionAdvisoryLocks(
          tx,
          buildOpportunityUpsertLockPairs(source.id, ext2, opp2Res.opportunity.dedupeKey),
        );
        notifyExtLockHeld();
        await allowExtCommit;
        return tx.opportunity.update({
          where: { id: opp2Res.opportunity.id },
          data: { applicationDeadline: new Date('2027-06-01T00:00:00.000Z') },
        });
      });

      await extLockHeld;
      const sweepPromise2 = expirePassedDeadlines(
        new Date('2027-01-20T00:00:00.000Z'),
        testDb,
      );
      await new Promise((resolve) => setTimeout(resolve, 250));
      releaseExtCommit();

      await Promise.all([extendDeadlinePromise, sweepPromise2]);
      const finalOpp2 = await testDb.opportunity.findUnique({
        where: { id: opp2Res.opportunity.id },
        include: { skills: { orderBy: { normalizedName: 'asc' } } },
      });
      expect(finalOpp2?.status).toBe('OPEN');
    } finally {
      await cleanupExactRecords(testDb, tracker);
    }
  });

  it('Scenario U: API /api/v1/health and /api/v1/ready pass against isolated Neon PostgreSQL without starting workers', async () => {
    const app = createApp({
      db: testDb,
      frontendUrl: 'http://localhost:3000',
      jwtSecret: 'integration_test_jwt_secret_minimum_64_characters_long_for_verification',
    });

    const healthRes = await request(app).get('/api/v1/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body.data.status).toBe('ok');

    const readyRes = await request(app).get('/api/v1/ready');
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.data).toEqual({
      status: 'ready',
      service: 'ai-opportunity-scout-backend',
      checks: { database: 'up' },
    });
  });
});
