import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../src/generated/prisma/client.js';
import {
  NemotronGateway,
  type NemotronFetchLike,
} from '../src/ai/nemotronGateway.js';
import { ProviderBudgetCoordinator } from '../src/ai/providerBudgetCoordinator.js';
import { createStructuredLogger, type LogRecord } from '../src/config/logger.js';
import {
  createShutdownCoordinator,
  ShutdownAbortedError,
} from '../src/config/shutdownCoordinator.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  HYBRID_SCORING_VERSION,
  SEMANTIC_PROMPT_VERSION,
} from '../src/matching/index.js';
import {
  assessMatchFreshness,
  canonicalizeSemanticModelId,
} from '../src/matching/freshness.js';
import {
  createMatchService,
  getUserMatchingStatus,
  listUserMatches,
  getUserMatchForOpportunity,
  recomputeDueMatchesForUser,
  recomputeUserMatchForOpportunity,
} from '../src/services/match.service.js';
import { createOrUpdateSourceDefinition, upsertOpportunityFromSource } from '../src/services/opportunity.service.js';
import { updateCurrentProfile } from '../src/services/profile.service.js';
import { ConflictError } from '../src/utils/appError.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../src/utils/matchingDigests.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function createClockHarness(startMs = 3_000_000) {
  let currentMs = startMs;
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    currentMs += ms;
  };
  return { now: () => currentMs, sleep };
}

function createGatewayWithFetch(
  fetchImpl: NemotronFetchLike,
  model = MODEL_ID,
) {
  const clock = createClockHarness();
  const logs: Array<{ level: string; line: string; record: LogRecord }> = [];
  const logger = createStructuredLogger({
    service: 'test-match-service',
    environment: 'test',
    level: 'debug',
    format: 'json',
    sink: (level, line, record) => {
      logs.push({ level, line, record });
    },
    now: () => new Date(clock.now()),
  });

  const rateLimiter = new PerHostRateLimiter({
    defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
    now: clock.now,
    sleep: clock.sleep,
  });

  const gateway = new NemotronGateway({
    fetchImpl,
    apiKey: 'nvapi-match-service-secret-12345',
    model,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter,
    logger,
    maxRetries: 1,
    baseBackoffMs: 5,
    maxBackoffMs: 20,
    maxRetryAfterMs: 1_000,
    defaultTotalTimeoutMs: 5_000,
    defaultAttemptTimeoutMs: 2_000,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0,
  });

  return { gateway, logger, logs };
}

function chatEnvelope(contentObj: unknown, model = MODEL_ID): Response {
  return new Response(
    JSON.stringify({
      model,
      usage: { prompt_tokens: 350, completion_tokens: 140, total_tokens: 490 },
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj),
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function createValidModelJson(scoreBoost = 0) {
  return {
    overallAssessment: 'Diagnostic model assessment summary.',
    projectExperienceAlignment: {
      score: Math.min(100, 88 + scoreBoost),
      rationale: 'Project work directly matches TypeScript backend systems.',
      profileEvidenceIds: ['P-PRJ-1', 'P-SKL-1'],
      opportunityEvidenceIds: ['O-DESC-1', 'O-SKL-2'],
    },
    domainResearchAlignment: {
      score: Math.min(100, 74 + scoreBoost),
      rationale: 'Academic systems research matches fellowship scope.',
      profileEvidenceIds: ['P-RES-1', 'P-EDU-1'],
      opportunityEvidenceIds: ['O-DESC-1'],
    },
    proseEligibilityAssessment: {
      status: 'LIKELY_ELIGIBLE',
      rationale: 'Matches B.Tech 2026 student profile.',
      profileEvidenceIds: ['P-EDU-1', 'P-PREF'],
      opportunityEvidenceIds: ['O-ELIG'],
    },
    skillEvidenceSignals: [
      {
        skillName: 'TypeScript',
        assessment: 'STRONG',
        rationale: 'Applied across QueryMesh project and internship.',
        profileEvidenceIds: ['P-SKL-1', 'P-PRJ-1'],
        opportunityEvidenceIds: ['O-SKL-2'],
      },
    ],
    strengths: [
      {
        statement: 'Strong applied TypeScript distributed systems portfolio.',
        profileEvidenceIds: ['P-PRJ-1'],
        opportunityEvidenceIds: ['O-DESC-1'],
      },
    ],
    weaknesses: [
      {
        statement: 'PostgreSQL experience is claimed without project verification.',
        profileEvidenceIds: ['P-SKL-2'],
        opportunityEvidenceIds: ['O-SKL-1'],
      },
    ],
  };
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

async function seedUserWithProfile(
  mock: ReturnType<typeof createInMemoryPrismaMock>,
  email: string,
  options?: {
    withNullDigest?: boolean;
    headline?: string;
    sparse?: boolean;
  },
) {
  const user = await mock.client.user.create({
    data: {
      email,
      passwordHash: 'hashed_pw',
      fullName: 'Test Candidate',
    },
  });

  const profileData = options?.sparse
    ? {
        userId: user.id,
        fullName: 'Sparse Candidate',
        email,
        headline: 'Curious student',
        summary: 'Exploring early-career roles',
        location: 'Delhi, India',
        contentDigest: null,
      }
    : {
        userId: user.id,
        fullName: 'Alice Candidate',
        email,
        headline: options?.headline ?? 'Distributed Systems Engineer',
        summary: 'Built TypeScript services and distributed query planners.',
        location: 'Bengaluru, India',
        skills: {
          create: [
            { name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' },
            { name: 'PostgreSQL', category: 'Databases', evidenceType: 'claimed' },
          ],
        },
        educations: {
          create: [
            {
              institution: 'IIT Bombay',
              degree: 'B.Tech',
              fieldOfStudy: 'Computer Science',
              startDate: '2022',
              endDate: '2026',
              description: null,
            },
          ],
        },
        projects: {
          create: [
            {
              title: 'QueryMesh',
              description: 'Distributed SQL query planner in TypeScript.',
              technologies: ['TypeScript'],
              url: null,
              startDate: '2025',
              endDate: '2026',
              status: 'Active',
            },
          ],
        },
        experiences: {
          create: [
            {
              organization: 'InfraCorp',
              role: 'Backend Intern',
              description: 'Improved TypeScript API throughput.',
              startDate: '2025',
              endDate: '2025',
            },
          ],
        },
        researchWorks: {
          create: [
            {
              title: 'Consensus Fault Tolerance',
              type: 'Paper',
              domain: 'Distributed Systems',
              status: 'Published',
              startDate: '2025',
              endDate: '2026',
              description: 'Benchmarked Raft recovery.',
            },
          ],
        },
      };

  const created = await mock.client.profile.create({ data: profileData });

  if (!options?.sparse) {
    await mock.client.profilePreference.create({
      data: {
        profileId: created.id,
        preferredCategories: ['FELLOWSHIP'],
        preferredWorkModes: ['REMOTE'],
        preferredCountryCodes: ['IN'],
        preferredLocations: ['Bengaluru'],
        willingToRelocate: true,
        citizenshipCountryCode: 'IN',
        workAuthorizationCountries: ['IN'],
        targetGraduationYear: 2026,
        currentDegreeLevel: 'BACHELORS',
      },
    });
  }

  const hydrated = await mock.client.profile.findUnique({ where: { id: created.id } });
  const digest = computeProfileContentDigest(hydrated!);

  if (options?.withNullDigest) {
    await mock.client.profile.update({
      where: { id: created.id },
      data: { contentDigest: null },
    });
  } else {
    await mock.client.profile.update({
      where: { id: created.id },
      data: { contentDigest: digest },
    });
  }

  return {
    user,
    profile: (await mock.client.profile.findUnique({ where: { id: created.id } }))!,
    digest,
  };
}

async function seedOpportunity(
  mock: ReturnType<typeof createInMemoryPrismaMock>,
  sourceKeySuffix: string,
  overrides: Partial<{
    externalId: string;
    title: string;
    status: 'OPEN' | 'CLOSED' | 'EXPIRED' | 'UNKNOWN';
    applicationDeadline: Date | null;
    category: 'INTERNSHIP' | 'FELLOWSHIP' | 'OTHER' | 'UNKNOWN';
    workMode: 'REMOTE' | 'ONSITE' | 'HYBRID' | 'UNKNOWN';
    countryCode: string;
    skills: string[];
    withNullDigest: boolean;
  }> = {},
) {
  const source = await createOrUpdateSourceDefinition(
    {
      sourceKey: `test-source-${sourceKeySuffix}`,
      name: `Test Source ${sourceKeySuffix}`,
      provider: 'GREENHOUSE',
      enabled: true,
    },
    mock.client,
  );

  const upserted = await upsertOpportunityFromSource(
    {
      sourceId: source.id,
      externalId: overrides.externalId ?? `ext-${sourceKeySuffix}`,
      title: overrides.title ?? `Distributed Systems Fellowship ${sourceKeySuffix}`,
      organization: 'Systems Foundation',
      category: overrides.category ?? 'FELLOWSHIP',
      description: 'Work on TypeScript and PostgreSQL query execution pipelines.',
      applicationUrl: `https://jobs.example.com/${sourceKeySuffix}`,
      countryCode: overrides.countryCode ?? 'IN',
      location: 'Bengaluru, India',
      workMode: overrides.workMode ?? 'REMOTE',
      employmentType: 'Fellowship',
      eligibilityCriteria: 'Open to current Computer Science students graduating in 2026.',
      degreeRequirements: ['B.Tech'],
      graduationYears: [2026],
      applicationDeadline:
        overrides.applicationDeadline !== undefined
          ? overrides.applicationDeadline
          : new Date('2026-12-01T00:00:00.000Z'),
      status: overrides.status ?? 'OPEN',
      skills: overrides.skills ?? ['TypeScript', 'PostgreSQL'],
      rawPayload: { seed: true },
    },
    mock.client,
    { now: new Date('2026-05-01T00:00:00.000Z') },
  );

  if (overrides.withNullDigest) {
    await mock.client.opportunity.update({
      where: { id: upserted.opportunity.id },
      data: { contentDigest: null },
    });
  }

  return (await mock.client.opportunity.findUnique({
    where: { id: upserted.opportunity.id },
  }))!;
}

describe('M4.3 Match Persistence Service', () => {
  it('computes, persists, and serves cache hits without repeating Nemotron calls when digests match', async () => {
    const mock = createInMemoryPrismaMock();
    const { user, profile } = await seedUserWithProfile(mock, 'alice@example.com');
    const opp = await seedOpportunity(mock, 'opp-1');

    const fetchSpy = vi.fn(async () => chatEnvelope(createValidModelJson()));
    const { gateway, logger } = createGatewayWithFetch(fetchSpy as unknown as NemotronFetchLike);
    const service = createMatchService(mock.client, {
      gateway,
      model: MODEL_ID,
      now: () => NOW,
      logger,
    });

    const first = await service.recomputeUserMatchForOpportunity(user.id, opp.id);
    expect(first.recomputed).toBe(true);
    expect(first.cacheHit).toBe(false);
    expect(first.match.freshnessStatus).toBe('CURRENT');
    expect(first.match.scoringVersion).toBe(HYBRID_SCORING_VERSION);
    expect(first.match.promptVersion).toBe(SEMANTIC_PROMPT_VERSION);
    expect(first.match.modelId).toBe(MODEL_ID);
    expect(first.match.aiEvaluationStatus).toBe('EVALUATED');
    expect(first.match.verifiedEvidence.semanticLinks.length).toBeGreaterThan(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Second call with force=false returns persisted CURRENT match and skips Nemotron.
    const second = await service.recomputeUserMatchForOpportunity(user.id, opp.id, {
      force: false,
    });
    expect(second.recomputed).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(second.match.id).toBe(first.match.id);
    expect(second.match.freshnessStatus).toBe('CURRENT');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Explicit force=true bypasses cache and recomputes.
    const forced = await service.recomputeUserMatchForOpportunity(user.id, opp.id, {
      force: true,
    });
    expect(forced.recomputed).toBe(true);
    expect(forced.cacheHit).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(mock.getOpportunityMatches()).toHaveLength(1);
    expect(forced.match.profileId).toBe(profile.id);
  });

  it('handles legacy null contentDigests safely, never matches null === null, and backfills canonical digests', async () => {
    const mock = createInMemoryPrismaMock();
    const { user, profile, digest: expectedProfileDigest } = await seedUserWithProfile(
      mock,
      'legacy@example.com',
      { withNullDigest: true },
    );
    const opp = await seedOpportunity(mock, 'legacy-opp', { withNullDigest: true });
    const expectedOppDigest = computeOpportunityContentDigest(opp);

    expect(profile.contentDigest).toBeNull();
    expect(opp.contentDigest).toBeNull();

    // Seed an invalid stale match record with empty digests to verify it is treated as STALE.
    await mock.client.opportunityMatch.create({
      data: {
        profileId: profile.id,
        opportunityId: opp.id,
        eligibilityStatus: 'ELIGIBLE',
        eligibilityChecks: [],
        overallScore: 10,
        componentScores: Prisma.DbNull,
        confidence: 'LOW',
        evidenceCoverage: 0,
        matchingSkills: [],
        missingSkills: [],
        strengths: [],
        weaknesses: [],
        explanation: 'legacy placeholder',
        verifiedEvidence: [],
        scoringVersion: HYBRID_SCORING_VERSION,
        promptVersion: SEMANTIC_PROMPT_VERSION,
        modelId: MODEL_ID,
        profileDigest: '',
        opportunityDigest: '',
      },
    });

    const fetchSpy = vi.fn(async () => chatEnvelope(createValidModelJson()));
    const { gateway } = createGatewayWithFetch(fetchSpy as unknown as NemotronFetchLike);

    const beforeRecompute = await getUserMatchForOpportunity(
      user.id,
      opp.id,
      mock.client,
      { model: MODEL_ID, now: () => NOW },
    );
    expect(beforeRecompute.freshnessStatus).toBe('STALE');
    expect(beforeRecompute.staleReasons).toContain('PROFILE_CHANGED');
    expect(beforeRecompute.staleReasons).toContain('OPPORTUNITY_CHANGED');
    expect(beforeRecompute.currentProfileDigest).toBe(expectedProfileDigest);
    expect(beforeRecompute.currentOpportunityDigest).toBe(expectedOppDigest);

    const recomputed = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(recomputed.recomputed).toBe(true);
    expect(recomputed.match.freshnessStatus).toBe('CURRENT');
    expect(recomputed.match.profileDigest).toBe(expectedProfileDigest);
    expect(recomputed.match.opportunityDigest).toBe(expectedOppDigest);

    const refreshedProfile = await mock.client.profile.findUnique({ where: { id: profile.id } });
    const refreshedOpp = await mock.client.opportunity.findUnique({ where: { id: opp.id } });
    expect(refreshedProfile?.contentDigest).toBe(expectedProfileDigest);
    expect(refreshedOpp?.contentDigest).toBe(expectedOppDigest);
  });

  it('marks matches STALE when profile, opportunity, deadline, scoringVersion, or modelId changes', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'freshness@example.com');
    const opp = await seedOpportunity(mock, 'freshness-1', {
      applicationDeadline: new Date('2026-07-01T00:00:00.000Z'),
    });

    const fetchSpy = vi.fn(async () => chatEnvelope(createValidModelJson()));
    const { gateway } = createGatewayWithFetch(fetchSpy as unknown as NemotronFetchLike);

    await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );

    // 1. Model change makes row STALE
    const wrongModel = await getUserMatchForOpportunity(user.id, opp.id, mock.client, {
      model: 'nvidia/different-model-v2',
      now: () => NOW,
    });
    expect(wrongModel.freshnessStatus).toBe('STALE');
    expect(wrongModel.staleReasons).toContain('MODEL_CHANGED');

    // 2. Passed deadline makes row STALE even before Opportunity.status flips
    const afterDeadline = await getUserMatchForOpportunity(user.id, opp.id, mock.client, {
      model: MODEL_ID,
      now: () => new Date('2026-08-01T00:00:00.000Z'),
    });
    expect(afterDeadline.freshnessStatus).toBe('STALE');
    expect(afterDeadline.staleReasons).toContain('DEADLINE_PASSED');

    // 3. Profile update makes row STALE and recompute triggers fresh evaluation
    await updateCurrentProfile(
      user.id,
      { headline: 'Principal Distributed Systems Researcher' },
      mock.client,
    );
    const afterProfileEdit = await getUserMatchForOpportunity(user.id, opp.id, mock.client, {
      model: MODEL_ID,
      now: () => NOW,
    });
    expect(afterProfileEdit.freshnessStatus).toBe('STALE');
    expect(afterProfileEdit.staleReasons).toContain('PROFILE_CHANGED');

    const recomputed = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(recomputed.recomputed).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('persists INELIGIBLE short-circuit as CURRENT without calling Nemotron and marks transient fallback STALE for retry', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'fallback@example.com');
    const closedOpp = await seedOpportunity(mock, 'closed-opp', { status: 'CLOSED' });
    const openOpp = await seedOpportunity(mock, 'open-opp', { status: 'OPEN' });

    // Ineligible short-circuit
    const closedSpy = vi.fn(async () => chatEnvelope(createValidModelJson()));
    const { gateway: closedGw } = createGatewayWithFetch(
      closedSpy as unknown as NemotronFetchLike,
    );
    const closedRes = await recomputeUserMatchForOpportunity(
      user.id,
      closedOpp.id,
      { gateway: closedGw, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(closedSpy).not.toHaveBeenCalled();
    expect(closedRes.match.eligibilityStatus).toBe('INELIGIBLE');
    expect(closedRes.match.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);
    expect(closedRes.match.modelId).toBeNull();
    expect(closedRes.match.aiEvaluationStatus).toBe('SKIPPED_INELIGIBLE');
    expect(closedRes.match.freshnessStatus).toBe('CURRENT');

    // Transient 429 fallback persists deterministic row marked STALE (AI_FALLBACK_PENDING)
    let callNum = 0;
    const recoverySpy: NemotronFetchLike = async () => {
      callNum += 1;
      if (callNum <= 2) {
        return new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
          status: 429,
        });
      }
      return chatEnvelope(createValidModelJson());
    };
    const { gateway: recoveryGw } = createGatewayWithFetch(recoverySpy);

    const fallbackRes = await recomputeUserMatchForOpportunity(
      user.id,
      openOpp.id,
      { gateway: recoveryGw, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(fallbackRes.match.aiEvaluationStatus).toBe('FALLBACK_DETERMINISTIC');
    expect(fallbackRes.match.scoringVersion).toBe(DETERMINISTIC_SCORING_VERSION);
    expect(fallbackRes.match.modelId).toBeNull();
    expect(fallbackRes.match.aiFallback.used).toBe(true);
    expect(fallbackRes.match.freshnessStatus).toBe('STALE');
    expect(fallbackRes.match.staleReasons).toContain('AI_FALLBACK_PENDING');

    // Calling recompute again without force=true retries because AI_FALLBACK_PENDING != CURRENT
    const upgradedRes = await recomputeUserMatchForOpportunity(
      user.id,
      openOpp.id,
      { gateway: recoveryGw, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(upgradedRes.recomputed).toBe(true);
    expect(upgradedRes.match.aiEvaluationStatus).toBe('EVALUATED');
    expect(upgradedRes.match.scoringVersion).toBe(HYBRID_SCORING_VERSION);
    expect(upgradedRes.match.modelId).toBe(MODEL_ID);
    expect(upgradedRes.match.freshnessStatus).toBe('CURRENT');
  });

  it('prevents stale overwrite when profile mutates mid-flight: rejects with 409 when retries exhausted and retries cleanly when allowed', async () => {
    const mock = createInMemoryPrismaMock();
    const { user, profile } = await seedUserWithProfile(mock, 'race@example.com');
    const opp = await seedOpportunity(mock, 'race-opp');

    const aiStarted = createDeferred<void>();
    const allowAiFinish = createDeferred<void>();
    let fetchCount = 0;

    const racyFetch: NemotronFetchLike = async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        aiStarted.resolve();
        await allowAiFinish.promise;
        return chatEnvelope(createValidModelJson(0));
      }
      return chatEnvelope(createValidModelJson(10));
    };

    const { gateway } = createGatewayWithFetch(racyFetch);

    // Case A: maxStaleConflictRetries = 0 throws ConflictError and writes NOTHING to OpportunityMatch
    const pendingAttempt = recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      {
        gateway,
        model: MODEL_ID,
        now: () => NOW,
        maxStaleConflictRetries: 0,
      },
      mock.client,
    );

    await aiStarted.promise;
    await updateCurrentProfile(
      user.id,
      { headline: 'Updated Mid-Flight Systems Engineer' },
      mock.client,
    );
    allowAiFinish.resolve();

    await expect(pendingAttempt).rejects.toMatchObject({
      statusCode: 409,
      code: 'MATCH_INPUT_STALE_CONFLICT',
    });
    expect(mock.getOpportunityMatches()).toHaveLength(0);

    // Case B: default maxStaleConflictRetries = 1 detects mid-flight mutation and retries on updated snapshot
    const ai2Started = createDeferred<void>();
    const allowAi2Finish = createDeferred<void>();
    fetchCount = 0;
    const retryableFetch: NemotronFetchLike = async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        ai2Started.resolve();
        await allowAi2Finish.promise;
        return chatEnvelope(createValidModelJson(0));
      }
      return chatEnvelope(createValidModelJson(10));
    };
    const { gateway: retryGw } = createGatewayWithFetch(retryableFetch);

    const retryPromise = recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway: retryGw, model: MODEL_ID, now: () => NOW },
      mock.client,
    );

    await ai2Started.promise;
    const updatedProfile = await updateCurrentProfile(
      user.id,
      { headline: 'Second Updated Headline During Evaluation' },
      mock.client,
    );
    allowAi2Finish.resolve();

    const retryResult = await retryPromise;
    expect(fetchCount).toBe(2);
    expect(retryResult.recomputed).toBe(true);
    expect(retryResult.match.profileDigest).toBe(updatedProfile.contentDigest);
    expect(retryResult.match.freshnessStatus).toBe('CURRENT');
    expect(mock.getOpportunityMatches()).toHaveLength(1);
    expect(mock.getOpportunityMatches()[0]?.profileId).toBe(profile.id);
    expect(ConflictError).toBeDefined();
  });

  it('recovers gracefully from concurrent recomputation and P2002 unique races without failing either caller', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'concurrent@example.com');
    const opp = await seedOpportunity(mock, 'concurrent-opp');

    const firstEntered = createDeferred<void>();
    const releaseBoth = createDeferred<void>();
    let calls = 0;

    const { gateway } = createGatewayWithFetch(async () => {
      calls += 1;
      if (calls === 1) {
        firstEntered.resolve();
      }
      await releaseBoth.promise;
      return chatEnvelope(createValidModelJson());
    });

    const req1 = recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    await firstEntered.promise;
    const req2 = recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    releaseBoth.resolve();

    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.match.opportunityId).toBe(opp.id);
    expect(res2.match.opportunityId).toBe(opp.id);
    expect(mock.getOpportunityMatches()).toHaveLength(1);

    // Explicit P2002 simulation on initial create recovers cleanly inside outer retry loop
    const baseClient = mock.client;
    const origTransaction = baseClient.$transaction.bind(baseClient);
    let injectedP2002 = false;
    const p2002ProxyClient = {
      ...baseClient,
      async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return origTransaction(async (tx) => {
          const origCreate = tx.opportunityMatch.create.bind(tx.opportunityMatch);
          const patchedTx = {
            ...tx,
            opportunityMatch: {
              ...tx.opportunityMatch,
              async findUnique(args: Parameters<typeof tx.opportunityMatch.findUnique>[0]) {
                if (!injectedP2002 && 'profileId_opportunityId' in args.where) {
                  return null; // Simulate pre-insert check missing concurrent insert
                }
                return tx.opportunityMatch.findUnique(args);
              },
              async create(args: Parameters<typeof tx.opportunityMatch.create>[0]) {
                if (!injectedP2002) {
                  injectedP2002 = true;
                  const err = new Error('Unique violation') as Error & { code: string };
                  err.code = 'P2002';
                  throw err;
                }
                return origCreate(args);
              },
            },
          };
          return fn(patchedTx);
        });
      },
    } as unknown as typeof baseClient;

    const p2002Recovered = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { force: true, gateway, model: MODEL_ID, now: () => NOW },
      p2002ProxyClient,
    );
    expect(injectedP2002).toBe(true);
    expect(p2002Recovered.recomputed).toBe(true);
    expect(mock.getOpportunityMatches()).toHaveLength(1);
  });

  it('enforces cross-user match isolation and bounded batch recomputation with per-item error isolation', async () => {
    const mock = createInMemoryPrismaMock();
    const { user: alice } = await seedUserWithProfile(mock, 'alice-iso@example.com');
    const { user: bob } = await seedUserWithProfile(mock, 'bob-iso@example.com');

    const opp1 = await seedOpportunity(mock, 'batch-1');
    const opp2 = await seedOpportunity(mock, 'batch-2');
    const opp3 = await seedOpportunity(mock, 'batch-3');

    const { gateway } = createGatewayWithFetch(async () => chatEnvelope(createValidModelJson()));

    // Alice recomputes bounded batch of 2
    const batch1 = await recomputeDueMatchesForUser(
      alice.id,
      { limit: 2, gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(batch1.evaluatedCount).toBe(2);
    expect(batch1.failedCount).toBe(0);

    // Next due batch picks remaining 1 opportunity without re-evaluating the 2 CURRENT ones
    const batch2 = await recomputeDueMatchesForUser(
      alice.id,
      { limit: 5, gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(batch2.evaluatedCount).toBe(1);

    // Bob's matches are completely empty (strict user/profile isolation)
    const bobList = await listUserMatches(bob.id, {}, mock.client, { model: MODEL_ID, now: () => NOW });
    expect(bobList.items).toHaveLength(0);
    await expect(
      getUserMatchForOpportunity(bob.id, opp1.id, mock.client, { model: MODEL_ID, now: () => NOW }),
    ).rejects.toMatchObject({ statusCode: 404, code: 'MATCH_NOT_FOUND' });

    // Batch with missing ID isolates per-item error cleanly while evaluating valid IDs
    const mixedBatch = await recomputeDueMatchesForUser(
      bob.id,
      {
        opportunityIds: [opp2.id, 'opp-does-not-exist', opp3.id],
        gateway,
        model: MODEL_ID,
        now: () => NOW,
      },
      mock.client,
    );
    expect(mixedBatch.evaluatedCount).toBe(2);
    expect(mixedBatch.failedCount).toBe(1);
    expect(mixedBatch.results.find((r) => r.opportunityId === 'opp-does-not-exist')?.error?.code).toBe(
      'OPPORTUNITY_NOT_FOUND',
    );
  });

  it('propagates ShutdownAbortedError immediately during shutdown-aborted recomputation', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'shutdown@example.com');
    const opp = await seedOpportunity(mock, 'shutdown-opp');

    const coordinator = createShutdownCoordinator({ name: 'test-match-worker', shutdownTimeoutMs: 500 });
    const started = createDeferred<void>();

    const { gateway } = createGatewayWithFetch(async (_url, init) => {
      started.resolve();
      await new Promise((_res, rej) => {
        if (init?.signal?.aborted) {
          rej(init.signal.reason ?? new Error('aborted'));
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          rej(init.signal?.reason ?? new Error('aborted'));
        });
      });
      return chatEnvelope(createValidModelJson());
    });

    const tracked = coordinator.trackOperation('test-recompute', (signal) =>
      recomputeUserMatchForOpportunity(
        user.id,
        opp.id,
        { gateway, model: MODEL_ID, signal, now: () => NOW },
        mock.client,
      ),
    );

    await started.promise;
    const shutdownPromise = coordinator.initiateShutdown('SIGTERM');

    await expect(tracked).rejects.toBeInstanceOf(ShutdownAbortedError);
    const outcome = await shutdownPromise;
    expect(outcome.drained).toBe(true);
    expect(mock.getOpportunityMatches()).toHaveLength(0);
  });

  it('preserves existing persisted match on strict failure, transitions newly closed opportunities on due batch, and filters/paginates listUserMatches', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'edge@example.com');
    const oppA = await seedOpportunity(mock, 'edge-alpha', { title: 'Alpha Systems Fellowship' });
    const oppB = await seedOpportunity(mock, 'edge-beta', { title: 'Beta Core Fellowship' });

    const { gateway: okGw } = createGatewayWithFetch(async () => chatEnvelope(createValidModelJson(5)));
    const first = await recomputeUserMatchForOpportunity(
      user.id,
      oppA.id,
      { gateway: okGw, model: MODEL_ID, now: NOW },
      mock.client,
    );
    await recomputeUserMatchForOpportunity(
      user.id,
      oppB.id,
      { gateway: okGw, model: MODEL_ID, now: new Date('2026-06-02T00:00:00.000Z') },
      mock.client,
    );

    // Strict mode transient failure preserves prior persisted match intact
    const { gateway: failingGw } = createGatewayWithFetch(
      async () => new Response('upstream unavailable', { status: 503 }),
    );
    await expect(
      recomputeUserMatchForOpportunity(
        user.id,
        oppA.id,
        { force: true, aiFailureMode: 'strict', gateway: failingGw, model: MODEL_ID, now: NOW },
        mock.client,
      ),
    ).rejects.toMatchObject({ statusCode: 502 });

    const intact = await getUserMatchForOpportunity(user.id, oppA.id, mock.client, {
      model: MODEL_ID,
      now: () => NOW,
    });
    expect(intact.overallScore).toBe(first.match.overallScore);
    expect(intact.aiEvaluationStatus).toBe('EVALUATED');

    // Newly closed oppA gets picked up by due batch even when includeIneligible is false
    await mock.client.opportunity.update({
      where: { id: oppA.id },
      data: {
        status: 'CLOSED',
        contentDigest: computeOpportunityContentDigest({
          ...(await mock.client.opportunity.findUnique({ where: { id: oppA.id } }))!,
          status: 'CLOSED',
        }),
      },
    });
    const closedBatch = await recomputeDueMatchesForUser(
      user.id,
      { limit: 10, includeIneligible: false, gateway: okGw, model: MODEL_ID, now: NOW },
      mock.client,
    );
    expect(closedBatch.evaluatedCount).toBe(1);
    expect(closedBatch.results[0]?.match?.opportunityId).toBe(oppA.id);
    expect(closedBatch.results[0]?.match?.eligibilityStatus).toBe('INELIGIBLE');
    expect(closedBatch.results[0]?.match?.aiEvaluationStatus).toBe('SKIPPED_INELIGIBLE');

    // List filtering + sortBy + pagination
    const currentOnly = await listUserMatches(
      user.id,
      { freshnessStatus: 'CURRENT', sortBy: 'computedAt', page: 1, limit: 1 },
      mock.client,
      { model: MODEL_ID, now: () => new Date('2026-06-02T00:00:00.000Z') },
    );
    expect(currentOnly.pagination.total).toBe(2);
    expect(currentOnly.pagination.totalPages).toBe(2);
    expect(currentOnly.items[0]?.opportunityId).toBe(oppB.id);

    const searchFiltered = await listUserMatches(
      user.id,
      { search: 'Beta', minScore: 10 },
      mock.client,
      { model: MODEL_ID, now: () => new Date('2026-06-02T00:00:00.000Z') },
    );
    expect(searchFiltered.items).toHaveLength(1);
    expect(searchFiltered.items[0]?.opportunityId).toBe(oppB.id);
  });

  it('M4.3 compatibility: interactive FALLBACK_DETERMINISTIC (even force=true) never overwrites an existing CURRENT hybrid match', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'm44-compat-1@example.com');
    const opp = await seedOpportunity(mock, 'm44-compat-1');

    const { gateway: okGw } = createGatewayWithFetch(async () =>
      chatEnvelope(createValidModelJson(10)),
    );

    const initial = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway: okGw, model: MODEL_ID, now: NOW },
      mock.client,
    );
    expect(initial.match.aiEvaluationStatus).toBe('EVALUATED');
    expect(initial.match.scoringVersion).toBe(HYBRID_SCORING_VERSION);

    const { gateway: failingGw } = createGatewayWithFetch(
      async () => new Response('temporary outage', { status: 503 }),
    );

    // Force a recompute that falls back deterministically during transient AI outage:
    // M4.4 shared non-overwrite invariant must preserve the existing CURRENT hybrid match.
    const forcedFallback = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      {
        force: true,
        aiFailureMode: 'resilient',
        gateway: failingGw,
        model: MODEL_ID,
        now: new Date('2026-06-02T00:00:00.000Z'),
      },
      mock.client,
    );

    expect(forcedFallback.recomputed).toBe(false);
    expect(forcedFallback.cacheHit).toBe(true);
    expect(forcedFallback.match.aiEvaluationStatus).toBe('EVALUATED');
    expect(forcedFallback.match.scoringVersion).toBe(HYBRID_SCORING_VERSION);
    expect(forcedFallback.match.overallScore).toBe(initial.match.overallScore);
  });

  it('M4.3 + M4.4 coordinator outage fails closed without calling NVIDIA (strict -> 503, resilient -> FALLBACK_DETERMINISTIC)', async () => {
    const mock = createInMemoryPrismaMock();
    const { user } = await seedUserWithProfile(mock, 'm44-compat-2@example.com');
    const opp = await seedOpportunity(mock, 'm44-compat-2');

    let nvidiaCalled = false;
    const { gateway: probeGw } = createGatewayWithFetch(async () => {
      nvidiaCalled = true;
      return chatEnvelope(createValidModelJson());
    });

    const failingDb = {
      $transaction: async () => {
        throw Object.assign(new Error('Connection terminated unexpectedly'), { code: 'P1001' });
      },
    } as unknown as Parameters<typeof ProviderBudgetCoordinator['prototype']['reserveRequest']>[never];

    const brokenCoordinator = new ProviderBudgetCoordinator(
      failingDb as unknown as import('../src/generated/prisma/client.js').PrismaClient,
    );

    await expect(
      recomputeUserMatchForOpportunity(
        user.id,
        opp.id,
        {
          aiFailureMode: 'strict',
          gateway: probeGw,
          providerBudgetCoordinator: brokenCoordinator,
          model: MODEL_ID,
          now: NOW,
        },
        mock.client,
      ),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'AI_BUDGET_COORDINATOR_UNAVAILABLE',
    });
    expect(nvidiaCalled).toBe(false);

    const resilientResult = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      {
        aiFailureMode: 'resilient',
        gateway: probeGw,
        providerBudgetCoordinator: brokenCoordinator,
        model: MODEL_ID,
        now: NOW,
      },
      mock.client,
    );
    expect(nvidiaCalled).toBe(false);
    expect(resilientResult.match.aiEvaluationStatus).toBe('FALLBACK_DETERMINISTIC');
    expect(resilientResult.match.aiFallback.reasonCode).toBe('AI_BUDGET_COORDINATOR_UNAVAILABLE');
    expect(resilientResult.match.freshnessStatus).toBe('STALE');
    expect(resilientResult.match.staleReasons).toContain('AI_FALLBACK_PENDING');
  });

  it('treats verified NVIDIA NIM provider model alias as CURRENT while marking genuinely different models STALE', async () => {
    const mock = createInMemoryPrismaMock();
    const { user, profile } = await seedUserWithProfile(mock, 'model-alias@example.com');
    const opp = await seedOpportunity(mock, 'model-alias-1', {
      applicationDeadline: new Date('2026-07-01T00:00:00.000Z'),
    });

    const aliasEchoSpy = vi.fn(async () =>
      chatEnvelope(createValidModelJson(), 'private/nvidia/nemotron-3.5-super-120b-a12b'),
    );
    const { gateway } = createGatewayWithFetch(aliasEchoSpy as unknown as NemotronFetchLike);

    // 1. New evaluation normalizes echoed NIM alias to canonical configured model ID
    const computed = await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );
    expect(computed.match.modelId).toBe(MODEL_ID);
    expect(computed.match.freshnessStatus).toBe('CURRENT');

    // 2. Simulate legacy persisted row storing raw provider alias directly in PostgreSQL
    await mock.client.opportunityMatch.update({
      where: {
        profileId_opportunityId: {
          profileId: profile.id,
          opportunityId: opp.id,
        },
      },
      data: {
        modelId: 'private/nvidia/nemotron-3.5-super-120b-a12b',
      },
    });

    const fetched = await getUserMatchForOpportunity(user.id, opp.id, mock.client, {
      model: MODEL_ID,
      now: () => NOW,
    });
    expect(fetched.freshnessStatus).toBe('CURRENT');
    expect(fetched.staleReasons).toEqual([]);

    const listedCurrent = await listUserMatches(
      user.id,
      { freshnessStatus: 'CURRENT' },
      mock.client,
      { model: MODEL_ID, now: () => NOW },
    );
    expect(listedCurrent.pagination.total).toBe(1);

    const status = await getUserMatchingStatus(user.id, mock.client, {
      model: MODEL_ID,
      now: () => NOW,
    });
    expect(status.matchCounts.current).toBe(1);
    expect(status.matchCounts.stale).toBe(0);

    // 3. Genuinely different models MUST still mark both legacy alias and canonical rows STALE
    for (const otherModel of [
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'private/nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia/different-model-v2',
    ]) {
      expect(canonicalizeSemanticModelId(otherModel)).toBe(otherModel);
      const staleView = await getUserMatchForOpportunity(user.id, opp.id, mock.client, {
        model: otherModel,
        now: () => NOW,
      });
      expect(staleView.freshnessStatus).toBe('STALE');
      expect(staleView.staleReasons).toContain('MODEL_CHANGED');

      const unitCheck = assessMatchFreshness({
        stored: {
          eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
          scoringVersion: HYBRID_SCORING_VERSION,
          promptVersion: SEMANTIC_PROMPT_VERSION,
          modelId: 'private/nvidia/nemotron-3.5-super-120b-a12b',
          profileDigest: fetched.profileDigest,
          opportunityDigest: fetched.opportunityDigest,
          verifiedEvidence: [],
          aiEvaluationStatus: 'EVALUATED',
        },
        currentProfileDigest: fetched.profileDigest,
        currentOpportunityDigest: fetched.opportunityDigest,
        opportunity: { status: 'OPEN', applicationDeadline: new Date('2026-07-01T00:00:00.000Z') },
        activeModelId: otherModel,
        now: NOW,
      });
      expect(unitCheck.freshnessStatus).toBe('STALE');
      expect(unitCheck.staleReasons).toEqual(['MODEL_CHANGED']);
    }

    // 4. Null stored modelId while activeModelId is configured also produces MODEL_CHANGED
    const missingStoredModel = assessMatchFreshness({
      stored: {
        eligibilityStatus: 'ELIGIBILITY_UNKNOWN',
        scoringVersion: HYBRID_SCORING_VERSION,
        promptVersion: SEMANTIC_PROMPT_VERSION,
        modelId: null,
        profileDigest: fetched.profileDigest,
        opportunityDigest: fetched.opportunityDigest,
        verifiedEvidence: [],
        aiEvaluationStatus: 'EVALUATED',
      },
      currentProfileDigest: fetched.profileDigest,
      currentOpportunityDigest: fetched.opportunityDigest,
      opportunity: { status: 'OPEN', applicationDeadline: new Date('2026-07-01T00:00:00.000Z') },
      activeModelId: MODEL_ID,
      now: NOW,
    });
    expect(missingStoredModel.freshnessStatus).toBe('STALE');
    expect(missingStoredModel.staleReasons).toEqual(['MODEL_CHANGED']);
  });

  it('inMemoryPrisma evaluates om."modelId" = ANY(...) across multi-element arrays, unknown IDs, empty arrays, and null modelId', async () => {
    const mock = createInMemoryPrismaMock();
    const { user, profile } = await seedUserWithProfile(mock, 'sql-any-array@example.com');
    const opp = await seedOpportunity(mock, 'sql-any-opp-1', {
      applicationDeadline: new Date('2026-07-01T00:00:00.000Z'),
    });
    const opp2 = await seedOpportunity(mock, 'sql-any-opp-2', {
      applicationDeadline: new Date('2026-07-01T00:00:00.000Z'),
    });
    const opp3 = await seedOpportunity(mock, 'sql-any-opp-3', {
      applicationDeadline: new Date('2026-07-01T00:00:00.000Z'),
    });

    const profileDigest = computeProfileContentDigest(
      (await mock.client.profile.findUnique({
        where: { id: profile.id },
        include: {
          preference: true,
          educations: true,
          skills: true,
          projects: true,
          experiences: true,
          researchWorks: true,
          leadershipRoles: true,
          extracurriculars: true,
          achievements: true,
          interests: true,
          competitiveProfiles: true,
        },
      }))!,
    );

    const { gateway } = createGatewayWithFetch(async () => chatEnvelope(createValidModelJson()));
    await recomputeUserMatchForOpportunity(
      user.id,
      opp.id,
      { gateway, model: MODEL_ID, now: () => NOW },
      mock.client,
    );

    // Seed an INELIGIBLE row and a NO_SEMANTIC_COMPONENTS_AVAILABLE row as control cases
    const opp2Full = await mock.client.opportunity.findUnique({
      where: { id: opp2.id },
      include: { skills: true },
    });
    const opp3Full = await mock.client.opportunity.findUnique({
      where: { id: opp3.id },
      include: { skills: true },
    });

    await mock.client.opportunityMatch.create({
      data: {
        profileId: profile.id,
        opportunityId: opp2.id,
        eligibilityStatus: 'INELIGIBLE',
        eligibilityChecks: [],
        overallScore: 0,
        componentScores: Prisma.JsonNull,
        confidence: 'HIGH',
        evidenceCoverage: 1,
        matchingSkills: [],
        missingSkills: [],
        strengths: [],
        weaknesses: [],
        explanation: 'Closed deadline.',
        verifiedEvidence: { aiEvaluationStatus: 'SKIPPED_INELIGIBLE' },
        scoringVersion: DETERMINISTIC_SCORING_VERSION,
        promptVersion: null,
        modelId: null,
        aiEvaluationStatus: 'SKIPPED_INELIGIBLE',
        profileDigest,
        opportunityDigest: computeOpportunityContentDigest(opp2Full!),
        computedAt: NOW,
      },
    });
    await mock.client.opportunityMatch.create({
      data: {
        profileId: profile.id,
        opportunityId: opp3.id,
        eligibilityStatus: 'ELIGIBLE',
        eligibilityChecks: [],
        overallScore: 55,
        componentScores: Prisma.JsonNull,
        confidence: 'MEDIUM',
        evidenceCoverage: 0.5,
        matchingSkills: [],
        missingSkills: [],
        strengths: [],
        weaknesses: [],
        explanation: 'No semantic components available.',
        verifiedEvidence: {
          aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
          aiFallback: {
            used: true,
            reasonCode: 'NO_SEMANTIC_COMPONENTS_AVAILABLE',
            failureCategory: 'semantic_unavailable',
            mode: 'resilient',
          },
        },
        scoringVersion: DETERMINISTIC_SCORING_VERSION,
        promptVersion: null,
        modelId: null,
        aiEvaluationStatus: 'FALLBACK_DETERMINISTIC',
        profileDigest,
        opportunityDigest: computeOpportunityContentDigest(opp3Full!),
        computedAt: NOW,
      },
    });

    // Update opp1 match to use the second element in a multi-element array
    const storedOpp1Match = await mock.client.opportunityMatch.update({
      where: { profileId_opportunityId: { profileId: profile.id, opportunityId: opp.id } },
      data: { modelId: 'private/nvidia/nemotron-3.5-super-120b-a12b' },
    });

    const queryCurrentCountWithModelArray = async (
      activeModelIsNull: boolean,
      modelArray: string[],
    ) => {
      const rows = await mock.client.$queryRaw<Array<{ total: number }>>(Prisma.sql`
        SELECT /* match:list_count */ COUNT(*)::int AS total
        FROM "OpportunityMatch" om
        JOIN "Opportunity" o ON o."id" = om."opportunityId"
        WHERE om."profileId" = ${profile.id}
          AND (
            om."profileDigest" = ${profileDigest}
            AND o."applicationDeadline" > ${NOW}
            AND (${activeModelIsNull}::boolean OR om."modelId" = ANY(${modelArray}::text[]))
          )
      `);
      return rows[0]?.total ?? 0;
    };

    const queryCurrentIdsWithModelArray = async (
      activeModelIsNull: boolean,
      modelArray: string[],
    ) => {
      const rows = await mock.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT /* match:list_ids */ om."id"
        FROM "OpportunityMatch" om
        JOIN "Opportunity" o ON o."id" = om."opportunityId"
        WHERE om."profileId" = ${profile.id}
          AND (
            om."profileDigest" = ${profileDigest}
            AND o."applicationDeadline" > ${NOW}
            AND (${activeModelIsNull}::boolean OR om."modelId" = ANY(${modelArray}::text[]))
          )
        LIMIT ${20}
        OFFSET ${0}
      `);
      return rows.map((r) => r.id);
    };

    // 1. Multi-element array matches index >= 1 (previously dropped when taking val[0] only)
    const multiElementIds = await queryCurrentIdsWithModelArray(false, [
      'nvidia/some-other-first-element',
      'private/nvidia/nemotron-3.5-super-120b-a12b',
    ]);
    expect(multiElementIds).toContain(storedOpp1Match.id);
    expect(multiElementIds).toHaveLength(3);

    // 2. Non-member / unknown model IDs fail array membership for EVALUATED match, while deterministic controls remain CURRENT
    const nonMatchingIds = await queryCurrentIdsWithModelArray(false, [
      'nvidia/unknown-model-1',
      'nvidia/unknown-model-2',
    ]);
    expect(nonMatchingIds).not.toContain(storedOpp1Match.id);
    expect(nonMatchingIds).toHaveLength(2);

    // 3. Empty array with activeModelIsNull=false matches zero EVALUATED rows
    const emptyArrayCount = await queryCurrentCountWithModelArray(false, []);
    expect(emptyArrayCount).toBe(2);

    // 4. Null stored modelId on EVALUATED match fails array membership when !activeModelIsNull, passes when activeModelIsNull=true
    await mock.client.opportunityMatch.update({
      where: { profileId_opportunityId: { profileId: profile.id, opportunityId: opp.id } },
      data: { modelId: null },
    });
    expect(await queryCurrentIdsWithModelArray(false, [MODEL_ID])).not.toContain(storedOpp1Match.id);
    expect(await queryCurrentIdsWithModelArray(true, [])).toContain(storedOpp1Match.id);
  });
});
