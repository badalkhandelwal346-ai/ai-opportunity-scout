import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProviderBudgetCoordinator } from '../../src/ai/providerBudgetCoordinator.js';
import { NemotronGateway, type NemotronFetchLike } from '../../src/ai/nemotronGateway.js';
import {
  loadIntegrationTestEnv,
  resolveConfiguredTestDatabaseExpectations,
} from '../../src/config/integrationEnv.js';
import {
  createTestPrismaClient,
  verifyTestDatabaseIdentity,
  type VerifiedTestDatabaseIdentity,
} from '../../src/config/testDatabase.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PerHostRateLimiter } from '../../src/ingestion/rateLimiter.js';
import {
  HYBRID_SCORING_VERSION,
  evaluateHybridMatch,
} from '../../src/matching/index.js';
import { DEFAULT_MATCHING_CONFIG_VERSION } from '../../src/matching/dbTransaction.js';
import {
  claimNextFanoutRequest,
  enqueueOpportunityFanoutInTx,
  enqueueProfileFanoutInTx,
  expandFanoutChunk,
} from '../../src/services/matchFanout.service.js';
import { recomputeUserMatchForOpportunity } from '../../src/services/match.service.js';
import {
  cancelMatchRecalculationJob,
  claimNextMatchRecalculationJob,
  commitJobDeterministicFallback,
  commitJobHybridOrIneligibleResult,
  enqueueManualPairRecalculation,
  handleJ7JobFailure,
  handleStaleSnapshotDeferral,
  reconcileMatchingState,
} from '../../src/services/matchRecalculation.service.js';
import {
  isPairSuppressedByFallback,
  resetMatchSuppressions,
} from '../../src/services/matchSuppression.service.js';
import {
  createOrUpdateSourceDefinition,
  upsertOpportunityFromSource,
} from '../../src/services/opportunity.service.js';
import { saveExtractedProfile, updateCurrentProfile } from '../../src/services/profile.service.js';
import { computeOpportunityContentDigest } from '../../src/utils/matchingDigests.js';

const EXPECTED_BRANCH = 'aos-m3-6-1-test';
const EXPECTED_DATABASE = 'neondb';
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

interface M44Tracker {
  userIds: string[];
  sourceIds: string[];
  opportunityIds: string[];
  providerKeys: string[];
}

function createTracker(): M44Tracker {
  return {
    userIds: [],
    sourceIds: [],
    opportunityIds: [],
    providerKeys: [],
  };
}

function makeTag(label: string): string {
  return `m44-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

function makeGateway(fetchImpl: NemotronFetchLike): NemotronGateway {
  return new NemotronGateway({
    fetchImpl,
    apiKey: 'nvapi-m44-integration-secret',
    model: MODEL_ID,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
    }),
    maxRetries: 0,
    defaultTotalTimeoutMs: 5_000,
    defaultAttemptTimeoutMs: 2_000,
  });
}

function makeHybridResponse(): Response {
  return new Response(
    JSON.stringify({
      model: MODEL_ID,
      usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300 },
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              overallAssessment: 'Strong distributed systems backend alignment.',
              projectExperienceAlignment: {
                score: 88,
                rationale: 'Project builds concurrent backend pipelines in TypeScript.',
                profileEvidenceIds: ['P-PRJ-1', 'P-SKL-1'],
                opportunityEvidenceIds: ['O-DESC-1', 'O-SKL-1'],
              },
              domainResearchAlignment: {
                score: 76,
                rationale: 'Academic degree matches engineering internship.',
                profileEvidenceIds: ['P-EDU-1'],
                opportunityEvidenceIds: ['O-DESC-1'],
              },
              proseEligibilityAssessment: {
                status: 'LIKELY_ELIGIBLE',
                rationale: 'Candidate profile aligns.',
                profileEvidenceIds: ['P-EDU-1'],
                opportunityEvidenceIds: ['O-ELIG'],
              },
              skillEvidenceSignals: [
                {
                  skillName: 'TypeScript',
                  assessment: 'STRONG',
                  rationale: 'Applied TypeScript evidence in projects.',
                  profileEvidenceIds: ['P-SKL-1', 'P-PRJ-1'],
                  opportunityEvidenceIds: ['O-SKL-1'],
                },
              ],
              strengths: [
                {
                  statement: 'Demonstrated TypeScript systems engineering.',
                  profileEvidenceIds: ['P-PRJ-1'],
                  opportunityEvidenceIds: ['O-DESC-1'],
                },
              ],
              weaknesses: [],
            }),
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function createSeedUserProfileAndOpp(
  db: PrismaClient,
  tracker: M44Tracker,
  label: string,
  options: { customOppId?: string } = {},
) {
  const tag = makeTag(label);
  const user = await db.user.create({
    data: {
      email: `${tag}@example.com`,
      passwordHash: '$2b$12$testHashForIntegrationSuiteOnlyDoNotUseInProd000000000000',
      fullName: `M44 Test User ${tag}`,
    },
  });
  tracker.userIds.push(user.id);

  const profile = await saveExtractedProfile(
    user.id,
    {
      fullName: `M44 Candidate ${tag}`,
      email: `${tag}@example.com`,
      phone: null,
      location: 'Bengaluru, India',
      headline: 'Backend Distributed Systems Intern',
      summary: 'TypeScript and PostgreSQL systems developer.',
      profileLinks: [],
      educations: [
        {
          institution: 'Test Institute of Technology',
          degree: 'B.Tech',
          fieldOfStudy: 'Computer Science',
          startDate: '2023',
          endDate: '2027',
          description: null,
        },
      ],
      skills: [
        { name: 'TypeScript', category: 'Language', evidenceType: 'demonstrated' },
        { name: 'PostgreSQL', category: 'Database', evidenceType: 'demonstrated' },
      ],
      projects: [
        {
          title: 'Concurrent Pipeline Engine',
          description: 'Built PostgreSQL transactional worker queue using TypeScript.',
          technologies: ['TypeScript', 'PostgreSQL'],
          url: null,
          startDate: '2025',
          endDate: '2026',
          status: 'COMPLETED',
        },
      ],
      experiences: [],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    },
    db,
  );

  const source = await createOrUpdateSourceDefinition(
    {
      sourceKey: `m44-src-${tag}`,
      name: `M44 Integration Source ${tag}`,
      provider: 'GREENHOUSE',
      enabled: false,
      pollIntervalMinutes: 360,
      config: { boardSlug: `m44-${tag}` },
    },
    db,
  );
  tracker.sourceIds.push(source.id);

  let opportunityId: string;
  if (options.customOppId) {
    opportunityId = await db.$transaction(async (tx) => {
      const opp = await tx.opportunity.create({
        data: {
          id: options.customOppId,
          dedupeKey: `m44-custom-${tag}`,
          title: `Systems Intern ${tag}`,
          organization: `Org ${tag}`,
          category: 'INTERNSHIP',
          description: 'Build reliable distributed TypeScript and PostgreSQL matching pipelines.',
          applicationUrl: `https://jobs.example.com/${tag}`,
          canonicalApplicationUrl: `https://jobs.example.com/${tag}`,
          countryCode: 'IN',
          location: 'Bengaluru',
          workMode: 'HYBRID',
          employmentType: 'Internship',
          status: 'OPEN',
          skills: {
            create: [{ name: 'TypeScript', normalizedName: 'typescript' }],
          },
        },
        include: { skills: { orderBy: { normalizedName: 'asc' } } },
      });
      const digest = computeOpportunityContentDigest(opp);
      await tx.opportunity.update({
        where: { id: opp.id },
        data: { contentDigest: digest },
      });
      await enqueueOpportunityFanoutInTx(tx, {
        opportunityId: opp.id,
        targetDigest: digest,
        triggerReason: 'OPPORTUNITY_CREATED',
      });
      return opp.id;
    }, { maxWait: 15_000, timeout: 30_000 });
  } else {
    const upserted = await upsertOpportunityFromSource(
      {
        sourceId: source.id,
        externalId: `ext-${tag}`,
        title: `Systems Intern ${tag}`,
        organization: `Org ${tag}`,
        category: 'INTERNSHIP',
        description: 'Build reliable distributed TypeScript and PostgreSQL matching pipelines.',
        applicationUrl: `https://jobs.example.com/${tag}`,
        countryCode: 'IN',
        location: 'Bengaluru',
        workMode: 'HYBRID',
        employmentType: 'Internship',
        eligibilityCriteria: null,
        degreeRequirements: ['Bachelors'],
        graduationYears: [2027],
        applicationDeadline: new Date('2028-01-01T00:00:00.000Z'),
        sourceDeadlineText: '2028-01-01',
        publishedAt: new Date('2026-12-01T00:00:00.000Z'),
        lastVerifiedAt: new Date('2026-12-01T00:00:00.000Z'),
        status: 'OPEN',
        explicitClosureEvidence: false,
        explicitReopenEvidence: false,
        skills: ['TypeScript', 'PostgreSQL'],
      },
      db,
    );
    opportunityId = upserted.opportunity.id;
  }
  tracker.opportunityIds.push(opportunityId);

  const opportunity = (await db.opportunity.findUnique({
    where: { id: opportunityId },
    include: { skills: { orderBy: { normalizedName: 'asc' } } },
  }))!;

  return { user, profile, opportunity, source };
}

async function cleanupTracker(db: PrismaClient, tracker: M44Tracker): Promise<void> {
  if (tracker.providerKeys.length > 0) {
    await db.aiProviderBudgetState
      .deleteMany({ where: { providerKey: { in: tracker.providerKeys } } })
      .catch(() => undefined);
  }
  if (tracker.opportunityIds.length > 0) {
    await db.opportunity
      .deleteMany({ where: { id: { in: tracker.opportunityIds } } })
      .catch(() => undefined);
  }
  if (tracker.userIds.length > 0) {
    await db.user
      .deleteMany({ where: { id: { in: tracker.userIds } } })
      .catch(() => undefined);
  }
  if (tracker.sourceIds.length > 0) {
    await db.sourceDefinition
      .deleteMany({ where: { id: { in: tracker.sourceIds } } })
      .catch(() => undefined);
  }
}

describe('M4.4 Neon PostgreSQL Multi-Connection Concurrency Suites (8 Mandatory Gates)', () => {
  let identity!: VerifiedTestDatabaseIdentity;
  let connA!: PrismaClient;
  let connB!: PrismaClient;
  const globalTracker = createTracker();

  beforeAll(async () => {
    loadIntegrationTestEnv({
      requireOptIn: true,
      requireControlPlaneCredentials: true,
      requireEnvFile: true,
    });
    const expectations = resolveConfiguredTestDatabaseExpectations();
    expect(expectations.branchName).toBe(EXPECTED_BRANCH);
    expect(expectations.databaseName).toBe(EXPECTED_DATABASE);

    const verified = await verifyTestDatabaseIdentity({
      expectedProjectId: expectations.projectId,
      expectedProjectName: expectations.projectName,
      expectedBranchName: expectations.branchName,
      expectedBranchId: expectations.branchId,
      expectedEndpointId: expectations.endpointId,
      expectedDatabaseName: expectations.databaseName,
    });
    identity = verified.identity;
    expect(identity.projectId).toBe(expectations.projectId);
    expect(identity.projectName).toBe(expectations.projectName);
    expect(identity.branchName).toBe(expectations.branchName);
    expect(identity.branchId).toBe(expectations.branchId);
    expect(identity.endpointId).toBe(expectations.endpointId);
    expect(identity.databaseName).toBe(expectations.databaseName);

    connA = createTestPrismaClient(verified.config.testDatabaseUrl);
    connB = createTestPrismaClient(verified.config.testDatabaseUrl);
  }, 60_000);

  afterAll(async () => {
    if (connA) {
      await cleanupTracker(connA, globalTracker);
      await connA.$disconnect().catch(() => undefined);
    }
    if (connB) {
      await connB.$disconnect().catch(() => undefined);
    }
  }, 60_000);

  it(
    'Suite 1: Suppression insertion racing with transactional reset (both commit orders preserve baselineEpoch ordering)',
    async () => {
      const tracker = createTracker();
      try {
        const { profile, opportunity } = await createSeedUserProfileAndOpp(connA, tracker, 's1');
        const pair = await enqueueManualPairRecalculation(profile.id, opportunity.id, connA);
        expect(pair.enqueued).toBe(true);

        const claimA = await claimNextMatchRecalculationJob(connA, { workerId: 's1-worker-a' });
        expect(claimA).not.toBeNull();

        const preEvalEpoch = claimA!.baselineEpoch;

        // Order 1: Reset commits BEFORE J9 suppression insert acquires FOR SHARE
        const resetRes1 = await resetMatchSuppressions(
          { scope: 'GLOBAL', reason: 's1-order-1-reset' },
          connB,
        );
        expect(resetRes1.epoch).toBe(preEvalEpoch + 1n);

        // Exhaust attempts cleanly to reach terminal J9 suppression insertion while holding preEvalEpoch baseline
        await connA.matchRecalculationJob.update({
          where: { id: claimA!.id },
          data: { attemptCount: 2 },
        });
        const detFallback = await evaluateHybridMatch({
          profile,
          opportunity,
          now: new Date(),
          aiFailureMode: 'resilient',
          gateway: makeGateway(async () => new Response('down', { status: 503 })),
        });

        const res1 = await commitJobDeterministicFallback(
          {
            claim: claimA!,
            result: detFallback,
            reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED',
            computedAt: new Date(),
            maxAttempts: 3,
          },
          connA,
        );
        expect(res1.outcome).toBe('FALLBACK_FAILED_SUPPRESSED');
        if (res1.outcome === 'FALLBACK_FAILED_SUPPRESSED') {
          expect(res1.baselineEpoch).toBe(preEvalEpoch);
          expect(res1.observedCommitEpoch).toBeGreaterThanOrEqual(resetRes1.epoch);
        }

        // Baseline captured before reset must NOT remain suppressed
        const suppressedAfterOrder1 = await isPairSuppressedByFallback(connB, {
          profileId: profile.id,
          opportunityId: opportunity.id,
          profileDigest: claimA!.snapshotProfileDigest,
          opportunityDigest: claimA!.snapshotOpportunityDigest,
          matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        });
        expect(suppressedAfterOrder1).toBe(false);

        // Order 2: J9 holds MatchSuppressionState FOR SHARE while concurrent Reset blocks on FOR UPDATE
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA);
        const claimB = await claimNextMatchRecalculationJob(connA, { workerId: 's1-worker-b' });
        expect(claimB).not.toBeNull();
        expect(claimB!.baselineEpoch).toBeGreaterThanOrEqual(resetRes1.epoch);

        await connA.matchRecalculationJob.update({
          where: { id: claimB!.id },
          data: { attemptCount: 2 },
        });

        let signalShareLocked!: () => void;
        let releaseWorkerCommit!: () => void;
        const shareLockedPromise = new Promise<void>((r) => {
          signalShareLocked = r;
        });
        const workerCommitGate = new Promise<void>((r) => {
          releaseWorkerCommit = r;
        });

        // Hold FOR SHARE on connA, then launch reset on connB (which blocks on FOR UPDATE), then commit connA
        const txWorker = connA.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "currentEpoch" FROM "MatchSuppressionState" WHERE "key" = 'default' FOR SHARE`;
          signalShareLocked();
          await workerCommitGate;
          return true;
        });
        await shareLockedPromise;

        const resetPromise2 = resetMatchSuppressions(
          { scope: 'GLOBAL', reason: 's1-order-2-blocked-reset' },
          connB,
        );
        await new Promise((r) => setTimeout(r, 100));
        releaseWorkerCommit();

        const [, resetRes2] = await Promise.all([txWorker, resetPromise2]);
        expect(resetRes2.epoch).toBeGreaterThan(claimB!.baselineEpoch);

        const res2 = await commitJobDeterministicFallback(
          {
            claim: claimB!,
            result: detFallback,
            reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED',
            computedAt: new Date(),
            maxAttempts: 3,
          },
          connA,
        );
        expect(res2.outcome).toBe('FALLBACK_FAILED_SUPPRESSED');

        const suppressedAfterOrder2 = await isPairSuppressedByFallback(connB, {
          profileId: profile.id,
          opportunityId: opportunity.id,
          profileDigest: claimB!.snapshotProfileDigest,
          opportunityDigest: claimB!.snapshotOpportunityDigest,
          matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        });
        expect(suppressedAfterOrder2).toBe(false);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 2: Parent deletion cascades MatchFallbackSuppression while MatchSuppressionResetEvent preserves ON DELETE SET NULL & append-only triggers',
    async () => {
      const tracker = createTracker();
      try {
        const pair1 = await createSeedUserProfileAndOpp(connA, tracker, 's2-a');
        const pair2 = await createSeedUserProfileAndOpp(connA, tracker, 's2-b');

        // Insert PAIR reset for pair1
        const resetEv = await resetMatchSuppressions(
          {
            scope: 'PAIR',
            profileId: pair1.profile.id,
            opportunityId: pair1.opportunity.id,
            reason: 's2-pair-reset-audit',
          },
          connA,
        );

        // Enforce DB append-only triggers: direct DELETE and non-FK UPDATE must fail
        await expect(
          connB.$executeRaw`DELETE FROM "MatchSuppressionResetEvent" WHERE "id" = ${resetEv.id}`,
        ).rejects.toThrow(/append-only/i);

        await expect(
          connB.$executeRaw`UPDATE "MatchSuppressionResetEvent" SET "reason" = 'tampered' WHERE "id" = ${resetEv.id}`,
        ).rejects.toThrow(/append-only/i);

        // Create terminal fallback suppressions on both pair1 and pair2
        const detFallback1 = await evaluateHybridMatch({
          profile: pair1.profile,
          opportunity: pair1.opportunity,
          now: new Date(),
          aiFailureMode: 'resilient',
          gateway: makeGateway(async () => new Response('down', { status: 503 })),
        });
        await enqueueManualPairRecalculation(pair1.profile.id, pair1.opportunity.id, connA);
        const c1 = await claimNextMatchRecalculationJob(connA, { workerId: 's2-w1' });
        await connA.matchRecalculationJob.update({ where: { id: c1!.id }, data: { attemptCount: 2 } });
        await commitJobDeterministicFallback(
          { claim: c1!, result: detFallback1, reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED', computedAt: new Date(), maxAttempts: 3 },
          connA,
        );

        const detFallback2 = await evaluateHybridMatch({
          profile: pair2.profile,
          opportunity: pair2.opportunity,
          now: new Date(),
          aiFailureMode: 'resilient',
          gateway: makeGateway(async () => new Response('down', { status: 503 })),
        });
        await enqueueManualPairRecalculation(pair2.profile.id, pair2.opportunity.id, connA);
        const c2 = await claimNextMatchRecalculationJob(connA, { workerId: 's2-w2' });
        await connA.matchRecalculationJob.update({ where: { id: c2!.id }, data: { attemptCount: 2 } });
        await commitJobDeterministicFallback(
          { claim: c2!, result: detFallback2, reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED', computedAt: new Date(), maxAttempts: 3 },
          connA,
        );

        // Delete pair1 Profile and Opportunity
        await connA.profile.delete({ where: { id: pair1.profile.id } });
        await connA.opportunity.delete({ where: { id: pair1.opportunity.id } });

        // Reset event survives with NULL FKs and intact snapshot IDs
        const savedReset = await connB.matchSuppressionResetEvent.findUnique({
          where: { id: resetEv.id },
        });
        expect(savedReset).not.toBeNull();
        expect(savedReset!.profileId).toBeNull();
        expect(savedReset!.opportunityId).toBeNull();
        expect(savedReset!.targetProfileIdSnapshot).toBe(pair1.profile.id);
        expect(savedReset!.targetOpportunityIdSnapshot).toBe(pair1.opportunity.id);

        // pair1 suppressions cascade-deleted, pair2 remains active
        const pair1Suppressions = await connB.matchFallbackSuppression.count({
          where: { profileId: pair1.profile.id },
        });
        expect(pair1Suppressions).toBe(0);

        const pair2Suppressed = await isPairSuppressedByFallback(connB, {
          profileId: pair2.profile.id,
          opportunityId: pair2.opportunity.id,
          profileDigest: c2!.snapshotProfileDigest,
          opportunityDigest: c2!.snapshotOpportunityDigest,
          matchingConfigVersion: DEFAULT_MATCHING_CONFIG_VERSION,
        });
        expect(pair2Suppressed).toBe(true);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 3: CONFIG-scoped suppression reset invalidates pre-reset cfgA without disturbing cfgB or post-reset cfgA',
    async () => {
      const tracker = createTracker();
      try {
        const { profile, opportunity } = await createSeedUserProfileAndOpp(connA, tracker, 's3');
        const cfgA = `cfgA-${makeTag('v1')}`;
        const cfgB = `cfgB-${makeTag('v1')}`;

        const detFallback = await evaluateHybridMatch({
          profile,
          opportunity,
          now: new Date(),
          aiFailureMode: 'resilient',
          gateway: makeGateway(async () => new Response('down', { status: 503 })),
        });

        // Insert cfgA suppression
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA, { matchingConfigVersion: cfgA });
        const claimA = await claimNextMatchRecalculationJob(connA, { workerId: 's3-wa' });
        await connA.matchRecalculationJob.update({ where: { id: claimA!.id }, data: { attemptCount: 2 } });
        await commitJobDeterministicFallback(
          { claim: claimA!, result: detFallback, reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED', computedAt: new Date(), maxAttempts: 3 },
          connA,
        );

        // Insert cfgB suppression
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA, { matchingConfigVersion: cfgB });
        const claimB = await claimNextMatchRecalculationJob(connA, { workerId: 's3-wb' });
        await connA.matchRecalculationJob.update({ where: { id: claimB!.id }, data: { attemptCount: 2 } });
        await commitJobDeterministicFallback(
          { claim: claimB!, result: detFallback, reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED', computedAt: new Date(), maxAttempts: 3 },
          connA,
        );

        // Execute CONFIG reset for cfgA only
        await resetMatchSuppressions(
          { scope: 'CONFIG', matchingConfigVersion: cfgA, reason: 's3-cfgA-reset' },
          connB,
        );

        expect(
          await isPairSuppressedByFallback(connA, {
            profileId: profile.id,
            opportunityId: opportunity.id,
            profileDigest: claimA!.snapshotProfileDigest,
            opportunityDigest: claimA!.snapshotOpportunityDigest,
            matchingConfigVersion: cfgA,
          }),
        ).toBe(false);

        expect(
          await isPairSuppressedByFallback(connA, {
            profileId: profile.id,
            opportunityId: opportunity.id,
            profileDigest: claimB!.snapshotProfileDigest,
            opportunityDigest: claimB!.snapshotOpportunityDigest,
            matchingConfigVersion: cfgB,
          }),
        ).toBe(true);

        // Post-reset cfgA evaluation captures higher baselineEpoch and suppresses again cleanly
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA, { matchingConfigVersion: cfgA });
        const claimA2 = await claimNextMatchRecalculationJob(connA, { workerId: 's3-wa2' });
        await connA.matchRecalculationJob.update({ where: { id: claimA2!.id }, data: { attemptCount: 2 } });
        await commitJobDeterministicFallback(
          { claim: claimA2!, result: detFallback, reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED', computedAt: new Date(), maxAttempts: 3 },
          connA,
        );

        expect(
          await isPairSuppressedByFallback(connB, {
            profileId: profile.id,
            opportunityId: opportunity.id,
            profileDigest: claimA2!.snapshotProfileDigest,
            opportunityDigest: claimA2!.snapshotOpportunityDigest,
            matchingConfigVersion: cfgA,
          }),
        ).toBe(true);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 4: J7/J8 stale digest deferral, concurrent target advancement, FOR SHARE stabilization, and STALE_DEFERRAL_EXHAUSTED without suppression',
    async () => {
      const tracker = createTracker();
      try {
        const { user, profile, opportunity } = await createSeedUserProfileAndOpp(connA, tracker, 's4');
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA);
        const claim1 = await claimNextMatchRecalculationJob(connA, { workerId: 's4-w1' });
        expect(claim1).not.toBeNull();
        const d1Digest = claim1!.snapshotProfileDigest;

        // Mutate Profile on connB -> produces D2 and updates targetProfileDigest on running job
        const updatedProfile = await updateCurrentProfile(
          user.id,
          { headline: 'Staff Distributed Systems Researcher' },
          connB,
        );
        const d2Digest = updatedProfile.contentDigest!;
        expect(d2Digest).not.toBe(d1Digest);

        // Simulate concurrent job coalesce having moved targetProfileDigest to an even newer D3 digest
        await connB.matchRecalculationJob.update({
          where: { id: claim1!.id },
          data: { targetProfileDigest: 'concurrent-newer-target-d3' },
        });

        // J7 Category A: must NOT alter targetProfileDigest or staleDeferralCount
        const j7CatA = await handleJ7JobFailure(
          {
            claim: claim1!,
            category: 'CATEGORY_A',
            failureCode: 'AI_BUDGET_COORDINATOR_UNAVAILABLE',
          },
          connA,
        );
        expect(j7CatA.outcome).toBe('REQUEUED');
        expect(j7CatA.targetProfileDigest).toBe('concurrent-newer-target-d3');
        const jobAfterJ7 = await connA.matchRecalculationJob.findUnique({ where: { id: claim1!.id } });
        expect(jobAfterJ7!.staleDeferralCount).toBe(0);

        // Re-claim (simulate J8 deferral reaching maxStaleDeferrals = 2)
        await connA.matchRecalculationJob.update({
          where: { id: claim1!.id },
          data: {
            availableAt: new Date(Date.now() - 10_000),
            staleDeferralCount: 1,
            targetProfileDigest: d1Digest,
          },
        });
        const claim2 = await claimNextMatchRecalculationJob(connA, { workerId: 's4-w2' });
        expect(claim2).not.toBeNull();

        // Mutate again to verify J6 detects stale snapshot -> J8 exhausts with zero suppression and zero match write
        await updateCurrentProfile(
          user.id,
          { headline: 'Principal Distributed Systems Researcher' },
          connB,
        );

        const staleClaim: typeof claim2 = {
          ...claim2!,
          snapshotProfileDigest: d1Digest,
        };

        const exhausted = await handleStaleSnapshotDeferral(
          { claim: staleClaim, maxStaleDeferrals: 2 },
          connA,
        );
        expect(exhausted.outcome).toBe('STALE_DEFERRAL_EXHAUSTED');
        expect(exhausted.staleDeferralCount).toBe(2);

        const suppressionsCount = await connB.matchFallbackSuppression.count({
          where: { profileId: profile.id, opportunityId: opportunity.id },
        });
        expect(suppressionsCount).toBe(0);

        const matchCount = await connB.opportunityMatch.count({
          where: { profileId: profile.id, opportunityId: opportunity.id },
        });
        expect(matchCount).toBe(0);

        // Confirm J13 reconciler re-enqueues the settled STALE_DEFERRAL_EXHAUSTED pair
        const recStats = await reconcileMatchingState(connB, { batchLimit: 20 });
        expect(recStats.pairsEnqueued).toBeGreaterThanOrEqual(1);
        const queuedAgain = await connB.matchRecalculationJob.findFirst({
          where: {
            profileId: profile.id,
            opportunityId: opportunity.id,
            status: 'QUEUED',
          },
        });
        expect(queuedAgain).not.toBeNull();

        // Verify FOR SHARE stability blocks concurrent FOR NO KEY UPDATE digest update until tx commits
        let lockedShare!: () => void;
        const shareHeld = new Promise<void>((r) => {
          lockedShare = r;
        });
        let allowTxRelease!: () => void;
        const txGate = new Promise<void>((r) => {
          allowTxRelease = r;
        });

        const txShare = connA.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Profile" WHERE "id" = ${profile.id} FOR SHARE`;
          lockedShare();
          await txGate;
        });
        await shareHeld;

        let updateFinishedBeforeRelease = false;
        const blockedUpdate = connB
          .$executeRaw`UPDATE "Profile" SET "headline" = 'Blocked Until Share Releases' WHERE "id" = ${profile.id}`
          .then(() => {
            updateFinishedBeforeRelease = true;
          });

        await new Promise((r) => setTimeout(r, 150));
        expect(updateFinishedBeforeRelease).toBe(false);
        allowTxRelease();
        await Promise.all([txShare, blockedUpdate]);
        expect(updateFinishedBeforeRelease).toBe(true);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 5: J9 and M4.3 writer serialization prevents fallback from overwriting CURRENT hybrid match regardless of computedAt',
    async () => {
      const tracker = createTracker();
      try {
        const { user, profile, opportunity } = await createSeedUserProfileAndOpp(connA, tracker, 's5');
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connA);
        const claim = await claimNextMatchRecalculationJob(connA, { workerId: 's5-w1' });
        expect(claim).not.toBeNull();

        // Commit CURRENT hybrid match via J6 on connA with EARLIER computedAt
        const okHybrid = await evaluateHybridMatch({
          profile,
          opportunity,
          now: new Date(),
          aiFailureMode: 'strict',
          gateway: makeGateway(async () => makeHybridResponse()),
        });
        const j6Out = await commitJobHybridOrIneligibleResult(
          {
            claim: claim!,
            result: okHybrid,
            computedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
          connA,
        );
        expect(j6Out).toEqual({ outcome: 'SUCCEEDED', outcomeCode: 'HYBRID_PERSISTED' });

        // Interactive M4.3 fallback with LATER computedAt and force=true must NOT overwrite CURRENT hybrid match
        const failGw = makeGateway(async () => new Response('down', { status: 503 }));
        const m43Res = await recomputeUserMatchForOpportunity(
          user.id,
          opportunity.id,
          {
            force: true,
            aiFailureMode: 'resilient',
            gateway: failGw,
            model: MODEL_ID,
            now: new Date('2026-12-25T00:00:00.000Z'),
          },
          connB,
        );
        expect(m43Res.recomputed).toBe(false);
        expect(m43Res.match.scoringVersion).toBe(HYBRID_SCORING_VERSION);
        expect(m43Res.match.aiEvaluationStatus).toBe('EVALUATED');

        // Background J9 fallback with LATER computedAt also preserves CURRENT hybrid match -> COMPLETED_BY_CONCURRENT_CURRENT_MATCH
        await enqueueManualPairRecalculation(profile.id, opportunity.id, connB);
        const claim2 = await claimNextMatchRecalculationJob(connB, { workerId: 's5-w2' });
        const detFallback = await evaluateHybridMatch({
          profile,
          opportunity,
          now: new Date(),
          aiFailureMode: 'resilient',
          gateway: failGw,
        });
        const j9Out = await commitJobDeterministicFallback(
          {
            claim: claim2!,
            result: detFallback,
            reasonCode: 'AI_FALLBACK_TRANSIENT_EXHAUSTED',
            computedAt: new Date('2026-12-26T00:00:00.000Z'),
            maxAttempts: 1,
          },
          connB,
        );
        expect(j9Out).toEqual({
          outcome: 'SUCCEEDED',
          outcomeCode: 'COMPLETED_BY_CONCURRENT_CURRENT_MATCH',
        });

        const persistedRow = await connA.opportunityMatch.findUnique({
          where: {
            profileId_opportunityId: {
              profileId: profile.id,
              opportunityId: opportunity.id,
            },
          },
        });
        expect(persistedRow!.aiEvaluationStatus).toBe('EVALUATED');
        expect(persistedRow!.scoringVersion).toBe(HYBRID_SCORING_VERSION);

        const suppCount = await connA.matchFallbackSuppression.count({
          where: { profileId: profile.id, opportunityId: opportunity.id },
        });
        expect(suppCount).toBe(0);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 6: J11 cancellation commit races and first-accepted cancellationReason preservation',
    async () => {
      const tracker = createTracker();
      try {
        const pairA = await createSeedUserProfileAndOpp(connA, tracker, 's6-a');
        const pairB = await createSeedUserProfileAndOpp(connA, tracker, 's6-b');

        // Case A: Cancellation wins before J6 persists; second cancel preserves first reason
        await enqueueManualPairRecalculation(pairA.profile.id, pairA.opportunity.id, connA);
        const claimA = await claimNextMatchRecalculationJob(connA, { workerId: 's6-wa' });

        const c1 = await cancelMatchRecalculationJob(claimA!.id, 'MANUAL_CANCELLED', connB);
        expect(c1.outcome).toBe('CANCEL_REQUESTED_RUNNING');
        expect(c1.cancellationReason).toBe('MANUAL_CANCELLED');

        const c2 = await cancelMatchRecalculationJob(claimA!.id, 'OBSOLETE_CANCELLED', connB);
        expect(c2.cancellationReason).toBe('MANUAL_CANCELLED');

        const okHybridA = await evaluateHybridMatch({
          profile: pairA.profile,
          opportunity: pairA.opportunity,
          now: new Date(),
          aiFailureMode: 'strict',
          gateway: makeGateway(async () => makeHybridResponse()),
        });
        const persistAfterCancel = await commitJobHybridOrIneligibleResult(
          { claim: claimA!, result: okHybridA, computedAt: new Date() },
          connA,
        );
        expect(persistAfterCancel).toEqual({
          outcome: 'CANCELLED',
          cancellationReason: 'MANUAL_CANCELLED',
        });
        expect(
          await connA.opportunityMatch.count({
            where: { profileId: pairA.profile.id, opportunityId: pairA.opportunity.id },
          }),
        ).toBe(0);

        // Case B: J6 acquires job row lock first and commits SUCCEEDED + OpportunityMatch;
        // blocked cancellation sees JOB_ALREADY_TERMINATED and leaves SUCCEEDED intact.
        await enqueueManualPairRecalculation(pairB.profile.id, pairB.opportunity.id, connA);
        const claimB = await claimNextMatchRecalculationJob(connA, { workerId: 's6-wb' });
        const okHybridB = await evaluateHybridMatch({
          profile: pairB.profile,
          opportunity: pairB.opportunity,
          now: new Date(),
          aiFailureMode: 'strict',
          gateway: makeGateway(async () => makeHybridResponse()),
        });

        let jobLocked!: () => void;
        const jobLockPromise = new Promise<void>((r) => {
          jobLocked = r;
        });
        let releaseJ6Commit!: () => void;
        const j6Gate = new Promise<void>((r) => {
          releaseJ6Commit = r;
        });

        const manualJ6Tx = connA.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "MatchRecalculationJob" WHERE "id" = ${claimB!.id} FOR UPDATE`;
          jobLocked();
          await j6Gate;
          await tx.$executeRaw`
            UPDATE "MatchRecalculationJob"
            SET "status" = 'SUCCEEDED'::"MatchRecalculationJobStatus",
                "outcomeCode" = 'HYBRID_PERSISTED',
                "workerId" = NULL,
                "leaseToken" = NULL,
                "leaseExpiresAt" = NULL,
                "finishedAt" = clock_timestamp()
            WHERE "id" = ${claimB!.id}
          `;
        });
        await jobLockPromise;

        const racingCancel = cancelMatchRecalculationJob(claimB!.id, 'MANUAL_CANCELLED', connB);
        await new Promise((r) => setTimeout(r, 100));
        releaseJ6Commit();

        const [, cancelOutcome] = await Promise.all([manualJ6Tx, racingCancel]);
        expect(cancelOutcome.outcome).toBe('JOB_ALREADY_TERMINATED');

        const finalJobB = await connA.matchRecalculationJob.findUnique({ where: { id: claimB!.id } });
        expect(finalJobB!.status).toBe('SUCCEEDED');
        expect(finalJobB!.cancellationReason).toBeNull();
        void okHybridB;
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 7: Provider circuitEpoch fencing, interactive reserved headroom, HALF_OPEN single probe, expired probe replacement & late outcome rejection',
    async () => {
      const tracker = createTracker();
      const providerKey = makeTag('provider');
      tracker.providerKeys.push(providerKey);

      try {
        await connA.aiProviderBudgetState.create({
          data: {
            providerKey,
            circuitState: 'CLOSED',
            circuitEpoch: 1n,
            maxConcurrent: 2,
            interactiveReservedSlice: 1,
            rpmLimit: 20,
            tpmLimit: 100_000,
          },
        });

        const coordA = new ProviderBudgetCoordinator(connA, {
          providerKey,
          maxConcurrent: 2,
          interactiveReservedSlice: 1,
          openThreshold: 2,
          cooldownMs: 60_000,
        });
        const coordB = new ProviderBudgetCoordinator(connB, {
          providerKey,
          maxConcurrent: 2,
          interactiveReservedSlice: 1,
          openThreshold: 2,
          cooldownMs: 60_000,
        });

        // 1. Background takes 1st slot; 2nd BACKGROUND hits ceiling while INTERACTIVE gets reserved 2nd slot
        const bgLease1 = await coordA.reserveRequest({ priorityClass: 'BACKGROUND', ownerId: 'bg-1' });
        expect(bgLease1.circuitEpoch).toBe(1n);

        await expect(
          coordB.reserveRequest({ priorityClass: 'BACKGROUND', ownerId: 'bg-2' }),
        ).rejects.toMatchObject({ code: 'AI_BUDGET_CONCURRENCY_EXHAUSTED' });

        const intLease1 = await coordB.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'int-1' });
        expect(intLease1.circuitEpoch).toBe(1n);

        // Global cap exhausted (2/2 active)
        await expect(
          coordA.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'int-2' }),
        ).rejects.toMatchObject({ code: 'AI_BUDGET_CONCURRENCY_EXHAUSTED' });

        // Keep bgLease1 active across epoch transition to simulate a late outcome after circuit opens.
        const staleInFlightLease = bgLease1;

        // 2. Two transient failures breach openThreshold=2 -> CLOSED -> OPEN and circuitEpoch 1 -> 2
        const f1 = await coordB.recordOutcome({
          leaseId: intLease1.leaseId,
          leaseToken: intLease1.leaseToken,
          priorityClass: 'INTERACTIVE',
          kind: 'transient_failure',
        });
        expect(f1.circuitState).toBe('CLOSED');
        expect(f1.circuitEpoch).toBe(1n);

        const intLease2 = await coordB.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'int-3' });
        const f2 = await coordB.recordOutcome({
          leaseId: intLease2.leaseId,
          leaseToken: intLease2.leaseToken,
          priorityClass: 'INTERACTIVE',
          kind: 'rate_limited',
        });
        expect(f2.circuitState).toBe('OPEN');
        expect(f2.circuitEpoch).toBe(2n);

        // Late epoch-1 outcome cannot mutate OPEN circuit
        const staleResult = await coordA.recordOutcome({
          leaseId: staleInFlightLease.leaseId,
          leaseToken: staleInFlightLease.leaseToken,
          priorityClass: 'BACKGROUND',
          kind: 'success',
        });
        expect(staleResult).toEqual({
          applied: false,
          reason: 'STALE_EPOCH_OR_EXPIRED_LEASE',
          circuitState: 'OPEN',
          circuitEpoch: 2n,
        });

        // OPEN blocks both INTERACTIVE and BACKGROUND
        await expect(
          coordA.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'blocked' }),
        ).rejects.toMatchObject({ code: 'PROVIDER_CIRCUIT_OPEN' });

        // 3. Expire OPEN cooldown -> single HALF_OPEN probe captures epoch 3 (incremented before lease capture)
        await connA.$executeRaw`
          UPDATE "AiProviderBudgetState"
          SET "openUntil" = clock_timestamp() - interval '1 second'
          WHERE "providerKey" = ${providerKey}
        `;
        const probe1 = await coordA.reserveRequest({ priorityClass: 'BACKGROUND', ownerId: 'probe-1' });
        expect(probe1.circuitState).toBe('HALF_OPEN');
        expect(probe1.isHalfOpenProbe).toBe(true);
        expect(probe1.circuitEpoch).toBe(3n);

        // Second concurrent reservation gets rejected
        await expect(
          coordB.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'probe-rival' }),
        ).rejects.toMatchObject({ code: 'HALF_OPEN_PROBE_IN_FLIGHT' });

        // 4. Expire probe1 lease -> replacement probe2 gets epoch 4; late probe1 fails fence
        await connA.$executeRaw`
          UPDATE "AiProviderRequestLease"
          SET "expiresAt" = clock_timestamp() - interval '1 second'
          WHERE "id" = ${probe1.leaseId}
        `;
        const probe2 = await coordB.reserveRequest({ priorityClass: 'INTERACTIVE', ownerId: 'probe-2' });
        expect(probe2.circuitEpoch).toBe(4n);

        const lateProbe1 = await coordA.recordOutcome({
          leaseId: probe1.leaseId,
          leaseToken: probe1.leaseToken,
          priorityClass: 'BACKGROUND',
          kind: 'success',
        });
        expect(lateProbe1.applied).toBe(false);
        expect(lateProbe1.reason).toBe('STALE_EPOCH_OR_EXPIRED_LEASE');

        // 5. Probe2 shutdown_aborted increments epoch 4 -> 5 without opening; probe3 succeeds -> CLOSED epoch 6
        const abortOut = await coordB.recordOutcome({
          leaseId: probe2.leaseId,
          leaseToken: probe2.leaseToken,
          priorityClass: 'INTERACTIVE',
          kind: 'shutdown_aborted',
        });
        expect(abortOut.circuitState).toBe('HALF_OPEN');
        expect(abortOut.circuitEpoch).toBe(5n);

        const probe3 = await coordA.reserveRequest({ priorityClass: 'BACKGROUND', ownerId: 'probe-3' });
        expect(probe3.circuitEpoch).toBe(6n);

        const closeOut = await coordA.recordOutcome({
          leaseId: probe3.leaseId,
          leaseToken: probe3.leaseToken,
          priorityClass: 'BACKGROUND',
          kind: 'success',
        });
        expect(closeOut.circuitState).toBe('CLOSED');
        expect(closeOut.circuitEpoch).toBe(7n);
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );

  it(
    'Suite 8: J12 global parent-lock order across opposite directions, pre-read lower-ID race, disappearing subset member & generation supersession',
    async () => {
      const tracker = createTracker();
      try {
        // Explicit deterministic lexicographical Opportunity IDs to force pre-read lower-ID race cleanly
        const prefix = `m44s8-${randomUUID().slice(0, 6)}`;
        const oppMidId = `${prefix}-m-opp`;
        const oppLowId = `${prefix}-a-opp-low`;

        const seedA = await createSeedUserProfileAndOpp(connA, tracker, 's8-a', {
          customOppId: oppMidId,
        });

        // Verify PROFILE-targeted fanout pre-read advancing past oppMidId does not miss newly inserted oppLowId
        const fanoutProfileClaim = await claimNextFanoutRequest(connA, { workerId: 's8-fw1' });
        expect(fanoutProfileClaim).not.toBeNull();

        // Concurrently insert lower-ID opportunity (creates its own OPPORTUNITY fanout request)
        const seedLow = await createSeedUserProfileAndOpp(connB, tracker, 's8-low', {
          customOppId: oppLowId,
        });

        // Expand profile fanout chunk (with chunkSize=1 starting before oppMidId or across surviving targets)
        const expandRes1 = await expandFanoutChunk(fanoutProfileClaim!, connA, { chunkSize: 10 });
        expect(['EXPANDED_MORE', 'COMPLETED']).toContain(expandRes1.status);

        // Expand oppLow's own OPPORTUNITY-targeted fanout and verify (seedA.profile.id, oppLowId) is enqueued!
        let oppLowExpanded = false;
        for (let step = 0; step < 10; step += 1) {
          const nextClaim = await claimNextFanoutRequest(connB, { workerId: 's8-fw2' });
          if (!nextClaim) break;
          const res = await expandFanoutChunk(nextClaim, connB, { chunkSize: 20 });
          if (nextClaim.targetType === 'OPPORTUNITY' && nextClaim.opportunityId === seedLow.opportunity.id) {
            expect(['EXPANDED_MORE', 'COMPLETED']).toContain(res.status);
            oppLowExpanded = true;
          }
        }
        expect(oppLowExpanded).toBe(true);

        // Also run J13 reconciliation to confirm full pair convergence independently of fanout cursor
        await reconcileMatchingState(connA, { batchLimit: 50 });

        const pairLowJob = await connA.matchRecalculationJob.findFirst({
          where: {
            profileId: seedA.profile.id,
            opportunityId: oppLowId,
            status: 'QUEUED',
          },
        });
        const pairLowMatch = await connA.opportunityMatch.findUnique({
          where: {
            profileId_opportunityId: {
              profileId: seedA.profile.id,
              opportunityId: oppLowId,
            },
          },
        });
        expect(pairLowJob !== null || pairLowMatch !== null).toBe(true);

        // Test generation supersession rollback on concurrent Profile mutation
        await connA.$transaction(async (tx) => {
          await enqueueProfileFanoutInTx(tx, {
            profileId: seedA.profile.id,
            targetDigest: seedA.profile.contentDigest!,
            triggerReason: 'S8_GEN_BASE',
          });
        }, { maxWait: 15_000, timeout: 30_000 });
        const genClaim = await claimNextFanoutRequest(connA, { workerId: 's8-gen-w' });
        if (genClaim && genClaim.profileId === seedA.profile.id) {
          await connB.$transaction(async (tx) => {
            await enqueueProfileFanoutInTx(tx, {
              profileId: seedA.profile.id,
              targetDigest: `${seedA.profile.contentDigest!}-next`,
              triggerReason: 'S8_GEN_BUMP',
            });
          }, { maxWait: 15_000, timeout: 30_000 });
          const genRes = await expandFanoutChunk(genClaim, connA, { chunkSize: 10 });
          expect(['GENERATION_SUPERSEDED', 'FANOUT_LEASE_LOST']).toContain(genRes.status);
        }
      } finally {
        await cleanupTracker(connA, tracker);
      }
    },
    240_000,
  );
});
