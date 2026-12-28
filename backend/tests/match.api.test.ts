import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  NemotronGateway,
  type NemotronFetchLike,
} from '../src/ai/nemotronGateway.js';
import { createApp } from '../src/app.js';
import { createShutdownCoordinator } from '../src/config/shutdownCoordinator.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import { createMatchRateLimiter } from '../src/routes/match.routes.js';
import { createAuthService } from '../src/services/auth.service.js';
import { createMatchService } from '../src/services/match.service.js';
import {
  createOrUpdateSourceDefinition,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import {
  saveExtractedProfile,
  updateCurrentProfile,
} from '../src/services/profile.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'test_jwt_secret_for_m4_3_matching_api_tests_min_32_chars';
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
const NOW = new Date('2026-06-01T00:00:00.000Z');

function createNoopLimiter() {
  return (_req: unknown, _res: unknown, next: () => void) => next();
}

function createClockHarness(startMs = 4_000_000) {
  let currentMs = startMs;
  const sleep = async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    }
    currentMs += ms;
  };
  return { now: () => currentMs, sleep };
}

function chatEnvelope(contentObj: unknown, model = MODEL_ID): Response {
  return new Response(
    JSON.stringify({
      model,
      usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 },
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

function createValidModelJson(score = 86) {
  return {
    overallAssessment: 'Diagnostic API summary.',
    projectExperienceAlignment: {
      score,
      rationale: 'Applied TypeScript projects align strongly.',
      profileEvidenceIds: ['P-PRJ-1', 'P-SKL-1'],
      opportunityEvidenceIds: ['O-DESC-1', 'O-SKL-1'],
    },
    domainResearchAlignment: {
      score: 72,
      rationale: 'Distributed systems coursework and research align.',
      profileEvidenceIds: ['P-EDU-1'],
      opportunityEvidenceIds: ['O-DESC-1'],
    },
    proseEligibilityAssessment: {
      status: 'LIKELY_ELIGIBLE',
      rationale: 'B.Tech 2026 student profile.',
      profileEvidenceIds: ['P-EDU-1'],
      opportunityEvidenceIds: ['O-ELIG'],
    },
    skillEvidenceSignals: [
      {
        skillName: 'TypeScript',
        assessment: 'STRONG',
        rationale: 'Demonstrated in systems project.',
        profileEvidenceIds: ['P-SKL-1', 'P-PRJ-1'],
        opportunityEvidenceIds: ['O-SKL-1'],
      },
    ],
    strengths: [
      {
        statement: 'Strong TypeScript distributed systems project experience.',
        profileEvidenceIds: ['P-PRJ-1'],
        opportunityEvidenceIds: ['O-DESC-1'],
      },
    ],
    weaknesses: [
      {
        statement: 'Limited Rust systems benchmarks.',
        profileEvidenceIds: ['P-SKL-1'],
        opportunityEvidenceIds: ['O-DESC-1'],
      },
    ],
  };
}

function createMatchTestHarness(options?: {
  fetchImpl?: NemotronFetchLike;
  useRealSingleLimiter?: boolean;
  singleLimitMax?: number;
  shutdownCoordinator?: ReturnType<typeof createShutdownCoordinator>;
}) {
  const mock = createInMemoryPrismaMock();
  const clock = createClockHarness();
  const fetchSpy =
    options?.fetchImpl ??
    (vi.fn(async () => chatEnvelope(createValidModelJson())) as unknown as NemotronFetchLike);

  const gateway = new NemotronGateway({
    fetchImpl: fetchSpy,
    apiKey: 'nvapi-match-api-secret-key-56789',
    model: MODEL_ID,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
      now: clock.now,
      sleep: clock.sleep,
    }),
    maxRetries: 1,
    baseBackoffMs: 5,
    maxBackoffMs: 10,
    sleep: clock.sleep,
    now: clock.now,
    random: () => 0,
  });

  const matchService = createMatchService(mock.client, {
    gateway,
    model: MODEL_ID,
    now: () => NOW,
  });

  const authService = createAuthService(mock.client, {
    secret: TEST_JWT_SECRET,
    expiresIn: '1h',
  });

  const app = createApp({
    frontendUrl: FRONTEND_ORIGIN,
    nodeEnv: 'test',
    db: mock.client,
    authService,
    matchService,
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '1h',
    authRateLimiter: createNoopLimiter(),
    registerRateLimiter: createNoopLimiter(),
    loginRateLimiter: createNoopLimiter(),
    cvUploadRateLimiter: createNoopLimiter(),
    matchRecomputeRateLimiter: options?.useRealSingleLimiter
      ? createMatchRateLimiter(options.singleLimitMax ?? 2)
      : createNoopLimiter(),
    matchBatchRecomputeRateLimiter: createNoopLimiter(),
    adminRetryRateLimiter: createNoopLimiter(),
    shutdownCoordinator: options?.shutdownCoordinator,
  });

  return { app, mock, fetchSpy };
}

async function registerAndGetAuth(
  app: ReturnType<typeof createApp>,
  mock: ReturnType<typeof createInMemoryPrismaMock>,
  email: string,
  fullName: string,
) {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .set('Origin', FRONTEND_ORIGIN)
    .send({
      email,
      password: 'StrongPassword123',
      fullName,
    });

  expect(res.status).toBe(201);
  const rawCookie = res.headers['set-cookie'];
  const header = Array.isArray(rawCookie) ? rawCookie[0] : String(rawCookie);
  const cookie = header.split(';')[0]!;
  const userId = res.body.data.user.id as string;

  const profile = await saveExtractedProfile(
    userId,
    {
      fullName,
      email,
      phone: null,
      location: 'Bengaluru, India',
      headline: `Backend Engineer (${fullName})`,
      summary: 'Distributed systems and TypeScript developer.',
      profileLinks: [],
      educations: [
        {
          institution: 'IIT Delhi',
          degree: 'B.Tech',
          fieldOfStudy: 'Computer Science',
          startDate: '2022',
          endDate: '2026',
          description: null,
        },
      ],
      skills: [{ name: 'TypeScript', category: 'Languages', evidenceType: 'demonstrated' }],
      projects: [
        {
          title: 'MeshDB',
          description: 'Built distributed storage engine in TypeScript.',
          technologies: ['TypeScript'],
          url: null,
          startDate: '2025',
          endDate: '2026',
          status: 'Active',
        },
      ],
      experiences: [
        {
          organization: 'CloudLabs',
          role: 'SWE Intern',
          description: 'Shipped TypeScript microservices.',
          startDate: '2025',
          endDate: '2025',
        },
      ],
      achievements: [],
      interests: [],
      researchWorks: [],
      leadershipRoles: [],
      extracurriculars: [],
      competitiveProfiles: [],
    },
    mock.client,
  );

  return { userId, cookie, profile };
}

async function seedOpportunity(
  mock: ReturnType<typeof createInMemoryPrismaMock>,
  key: string,
  overrides: Partial<{
    title: string;
    category: 'INTERNSHIP' | 'FELLOWSHIP' | 'OTHER' | 'UNKNOWN';
    workMode: 'REMOTE' | 'ONSITE' | 'HYBRID' | 'UNKNOWN';
    countryCode: string;
    status: 'OPEN' | 'CLOSED' | 'EXPIRED' | 'UNKNOWN';
  }> = {},
) {
  const source = await createOrUpdateSourceDefinition(
    {
      sourceKey: `api-src-${key}`,
      name: `API Source ${key}`,
      provider: 'GREENHOUSE',
      enabled: true,
    },
    mock.client,
  );

  const upserted = await upsertOpportunityFromSource(
    {
      sourceId: source.id,
      externalId: `ext-${key}`,
      title: overrides.title ?? `Systems Fellowship ${key}`,
      organization: 'Open Labs',
      category: overrides.category ?? 'FELLOWSHIP',
      description: 'TypeScript distributed systems role.',
      applicationUrl: `https://jobs.example.com/${key}`,
      countryCode: overrides.countryCode ?? 'IN',
      location: 'Bengaluru, India',
      workMode: overrides.workMode ?? 'REMOTE',
      employmentType: 'Fellowship',
      eligibilityCriteria: 'Open to B.Tech 2026 students.',
      degreeRequirements: ['B.Tech'],
      graduationYears: [2026],
      applicationDeadline: new Date('2026-12-15T00:00:00.000Z'),
      status: overrides.status ?? 'OPEN',
      skills: ['TypeScript'],
      rawPayload: { key },
    },
    mock.client,
    { now: new Date('2026-05-01T00:00:00.000Z') },
  );

  return upserted.opportunity;
}

describe('M4.3 Matching API Integration', () => {
  it('enforces authentication (401), CSRF protection (403), and strict validation rejecting client-supplied profileId/scores', async () => {
    const { app, mock } = createMatchTestHarness();
    const opp = await seedOpportunity(mock, 'auth-check');
    const alice = await registerAndGetAuth(app, mock, 'alice-api@example.com', 'Alice');

    // Unauthenticated GET/POST -> 401
    const unauthList = await request(app).get('/api/v1/matches');
    expect(unauthList.status).toBe(401);

    const unauthPost = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(unauthPost.status).toBe(401);

    // Cookie-authenticated POST without Origin/Referer -> 403 CSRF_ORIGIN_REQUIRED
    const missingOrigin = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', alice.cookie)
      .send({});
    expect(missingOrigin.status).toBe(403);
    expect(missingOrigin.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');

    // Mismatched Origin -> 403 CSRF_ORIGIN_MISMATCH
    const badOrigin = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', 'https://evil.example.com')
      .send({});
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Client attempting to supply profileId / overallScore / eligibilityStatus -> 400 VALIDATION_ERROR
    const spoofedBody = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        profileId: 'spoofed_profile_id',
        overallScore: 100,
      });
    expect(spoofedBody.status).toBe(400);
    expect(spoofedBody.body.error.code).toBe('VALIDATION_ERROR');

    // Batch limit above max (20) -> 400 VALIDATION_ERROR
    const overLimit = await request(app)
      .post('/api/v1/matches/recompute')
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ limit: 50 });
    expect(overLimit.status).toBe(400);
    expect(overLimit.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('supports single recompute, cache hit, GET single/list filters & pagination, stale detection, and cross-user isolation', async () => {
    const { app, mock, fetchSpy } = createMatchTestHarness();
    const opp1 = await seedOpportunity(mock, 'opp-a', {
      title: 'Systems Fellowship Alpha',
      category: 'FELLOWSHIP',
      workMode: 'REMOTE',
      countryCode: 'IN',
    });
    const opp2 = await seedOpportunity(mock, 'opp-b', {
      title: 'Closed Internship Beta',
      category: 'INTERNSHIP',
      workMode: 'ONSITE',
      countryCode: 'US',
      status: 'CLOSED',
    });

    const alice = await registerAndGetAuth(app, mock, 'alice-flow@example.com', 'Alice Flow');
    const bob = await registerAndGetAuth(app, mock, 'bob-flow@example.com', 'Bob Flow');

    // GET single before compute -> 404 MATCH_NOT_FOUND
    const notFoundYet = await request(app)
      .get(`/api/v1/matches/${opp1.id}`)
      .set('Cookie', alice.cookie);
    expect(notFoundYet.status).toBe(404);
    expect(notFoundYet.body.error.code).toBe('MATCH_NOT_FOUND');

    // Recompute opp1 -> 200 recomputed: true
    const firstCompute = await request(app)
      .post(`/api/v1/matches/${opp1.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(firstCompute.status).toBe(200);
    expect(firstCompute.body.success).toBe(true);
    expect(firstCompute.body.data.recomputed).toBe(true);
    expect(firstCompute.body.data.cacheHit).toBe(false);
    expect(firstCompute.body.data.match.freshnessStatus).toBe('CURRENT');
    expect(firstCompute.body.data.match.profileId).toBe(alice.profile.id);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Repeat recompute with default force=false -> cacheHit: true (no extra Nemotron call)
    const cachedCompute = await request(app)
      .post(`/api/v1/matches/${opp1.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(cachedCompute.status).toBe(200);
    expect(cachedCompute.body.data.recomputed).toBe(false);
    expect(cachedCompute.body.data.cacheHit).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Compute closed opp2 too
    const closedCompute = await request(app)
      .post(`/api/v1/matches/${opp2.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(closedCompute.status).toBe(200);
    expect(closedCompute.body.data.match.eligibilityStatus).toBe('INELIGIBLE');
    expect(closedCompute.body.data.match.aiEvaluationStatus).toBe('SKIPPED_INELIGIBLE');

    // Alice lists her matches with filtering & pagination
    const expectedEligibility = firstCompute.body.data.match.eligibilityStatus as string;
    expect(expectedEligibility).toBe('ELIGIBILITY_UNKNOWN');
    const listFiltered = await request(app)
      .get(
        `/api/v1/matches?eligibilityStatus=${expectedEligibility}&category=FELLOWSHIP&page=1&limit=10`,
      )
      .set('Cookie', alice.cookie);
    expect(listFiltered.status).toBe(200);
    expect(listFiltered.body.data.items).toHaveLength(1);
    expect(listFiltered.body.data.items[0].opportunityId).toBe(opp1.id);
    expect(listFiltered.body.data.pagination.total).toBe(1);

    // Bob cannot see Alice's matches
    const bobList = await request(app).get('/api/v1/matches').set('Cookie', bob.cookie);
    expect(bobList.status).toBe(200);
    expect(bobList.body.data.items).toHaveLength(0);

    const bobGet = await request(app)
      .get(`/api/v1/matches/${opp1.id}`)
      .set('Cookie', bob.cookie);
    expect(bobGet.status).toBe(404);
    expect(bobGet.body.error.code).toBe('MATCH_NOT_FOUND');

    // After Alice edits her profile, persisted matches immediately report freshnessStatus: 'STALE'
    await updateCurrentProfile(alice.userId, { headline: 'Staff Distributed Systems Engineer' }, mock.client);
    const staleGet = await request(app)
      .get(`/api/v1/matches/${opp1.id}`)
      .set('Cookie', alice.cookie);
    expect(staleGet.status).toBe(200);
    expect(staleGet.body.data.freshnessStatus).toBe('STALE');
    expect(staleGet.body.data.staleReasons).toContain('PROFILE_CHANGED');

    const staleOnlyList = await request(app)
      .get('/api/v1/matches?freshnessStatus=STALE')
      .set('Cookie', alice.cookie);
    expect(staleOnlyList.status).toBe(200);
    expect(staleOnlyList.body.data.items).toHaveLength(2);
  });

  it('supports bounded batch recompute endpoint and enforces rate limiting and shutdown rejection', async () => {
    const { app, mock } = createMatchTestHarness({
      useRealSingleLimiter: true,
      singleLimitMax: 2,
    });
    const opp1 = await seedOpportunity(mock, 'batch-api-1');
    const opp2 = await seedOpportunity(mock, 'batch-api-2');
    const alice = await registerAndGetAuth(app, mock, 'alice-batch@example.com', 'Alice Batch');

    // Batch recompute evaluates due opportunities up to requested limit
    const batchRes = await request(app)
      .post('/api/v1/matches/recompute')
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ limit: 5 });
    expect(batchRes.status).toBe(200);
    expect(batchRes.body.data.evaluatedCount).toBe(2);
    expect(batchRes.body.data.failedCount).toBe(0);

    // Rate limiter triggers 429 on 3rd request to single recompute endpoint
    const r1 = await request(app)
      .post(`/api/v1/matches/${opp1.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    const r2 = await request(app)
      .post(`/api/v1/matches/${opp2.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    const r3 = await request(app)
      .post(`/api/v1/matches/${opp1.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.error.code).toBe('TOO_MANY_REQUESTS');

    // Shutdown rejection returns 503 SERVER_SHUTTING_DOWN
    const coordinator = createShutdownCoordinator({ name: 'test-api', shutdownTimeoutMs: 500 });
    const shutdownHarness = createMatchTestHarness({ shutdownCoordinator: coordinator });
    const user = await registerAndGetAuth(
      shutdownHarness.app,
      shutdownHarness.mock,
      'shut@example.com',
      'Shut User',
    );
    const shutOpp = await seedOpportunity(shutdownHarness.mock, 'shut-opp');

    await coordinator.initiateShutdown('SIGTERM');
    const rejected = await request(shutdownHarness.app)
      .post(`/api/v1/matches/${shutOpp.id}/recompute`)
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(rejected.status).toBe(503);
    expect(rejected.body.error.code).toBe('SERVER_SHUTTING_DOWN');
  });

  it('returns 404 PROFILE_NOT_FOUND when user has no profile and supports force=true recomputation', async () => {
    const { app, mock, fetchSpy } = createMatchTestHarness();
    const opp = await seedOpportunity(mock, 'no-profile-opp');

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        email: 'noprofile@example.com',
        password: 'StrongPassword123',
        fullName: 'No Profile',
      });
    const rawCookie = reg.headers['set-cookie'];
    const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : String(rawCookie)).split(';')[0]!;

    const listRes = await request(app).get('/api/v1/matches').set('Cookie', cookie);
    expect(listRes.status).toBe(404);
    expect(listRes.body.error.code).toBe('PROFILE_NOT_FOUND');

    const singleRes = await request(app).get(`/api/v1/matches/${opp.id}`).set('Cookie', cookie);
    expect(singleRes.status).toBe(404);
    expect(singleRes.body.error.code).toBe('PROFILE_NOT_FOUND');

    const recomputeRes = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(recomputeRes.status).toBe(404);
    expect(recomputeRes.body.error.code).toBe('PROFILE_NOT_FOUND');

    const batchRes = await request(app)
      .post('/api/v1/matches/recompute')
      .set('Cookie', cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(batchRes.status).toBe(404);
    expect(batchRes.body.error.code).toBe('PROFILE_NOT_FOUND');

    // Now test force=true with an owned profile
    const authed = await registerAndGetAuth(app, mock, 'force@example.com', 'Force User');
    await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', authed.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const forced = await request(app)
      .post(`/api/v1/matches/${opp.id}/recompute`)
      .set('Cookie', authed.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.data.recomputed).toBe(true);
    expect(forced.body.data.cacheHit).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('exposes aggregated user matching status (/api/v1/matches/status) and deadline sorting + window filtering on GET /api/v1/matches', async () => {
    const { app, mock } = createMatchTestHarness();

    const unauthStatus = await request(app).get('/api/v1/matches/status');
    expect(unauthStatus.status).toBe(401);

    // Register user without a profile yet -> /status returns 200 hasProfile: false
    const noProfReg = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        email: 'status-noprof@example.com',
        password: 'StrongPassword123',
        fullName: 'Status Empty',
      });
    const rawNoProfCookie = noProfReg.headers['set-cookie'];
    const noProfCookie = (
      Array.isArray(rawNoProfCookie) ? rawNoProfCookie[0] : String(rawNoProfCookie)
    ).split(';')[0]!;

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'm45-status-src',
        name: 'M4.5 Status Src',
        provider: 'GREENHOUSE',
      },
      mock.client,
    );

    const oppDueSoon = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: 'dl-soon',
          title: 'Early Deadline Role',
          organization: 'Lab Alpha',
          category: 'INTERNSHIP',
          description: 'TypeScript backend engineering internship.',
          applicationUrl: 'https://example.com/soon',
          countryCode: 'US',
          workMode: 'REMOTE',
          applicationDeadline: new Date('2026-06-05T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['TypeScript'],
        },
        mock.client,
        { now: NOW },
      )
    ).opportunity;
    const oppDueLater = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: 'dl-later',
          title: 'Later Deadline Role',
          organization: 'Lab Beta',
          category: 'INTERNSHIP',
          description: 'Distributed systems TypeScript role.',
          applicationUrl: 'https://example.com/later',
          countryCode: 'US',
          workMode: 'REMOTE',
          applicationDeadline: new Date('2026-06-25T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['TypeScript'],
        },
        mock.client,
        { now: NOW },
      )
    ).opportunity;
    const oppNoDeadline = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: 'dl-none',
          title: 'Open Ended Role',
          organization: 'Lab Gamma',
          category: 'FELLOWSHIP',
          description: 'TypeScript open-ended fellowship.',
          applicationUrl: 'https://example.com/none',
          countryCode: 'GLOBAL',
          workMode: 'REMOTE',
          applicationDeadline: null,
          status: 'OPEN',
          skills: ['TypeScript'],
        },
        mock.client,
        { now: NOW },
      )
    ).opportunity;

    const noProfStatus = await request(app)
      .get('/api/v1/matches/status')
      .set('Cookie', noProfCookie);
    expect(noProfStatus.status).toBe(200);
    expect(noProfStatus.body.data.hasProfile).toBe(false);
    expect(noProfStatus.body.data.upcomingOpenDeadlinesCount).toBe(2);
    expect(noProfStatus.body.data.dueWithin14DaysCount).toBe(1);

    // User with profile + matches + queued/failed jobs
    const alice = await registerAndGetAuth(app, mock, 'status-alice@example.com', 'Status Alice');
    for (const opp of [oppNoDeadline, oppDueLater, oppDueSoon]) {
      const r = await request(app)
        .post(`/api/v1/matches/${opp.id}/recompute`)
        .set('Cookie', alice.cookie)
        .set('Origin', FRONTEND_ORIGIN)
        .send({});
      expect(r.status).toBe(200);
    }

    mock.seedMatchFanoutRequest({
      id: 'fan_alice_1',
      targetType: 'PROFILE',
      profileId: alice.profile.id,
      opportunityId: null,
      status: 'PENDING',
    });
    mock.seedMatchRecalculationJob({
      id: 'job_alice_1',
      profileId: alice.profile.id,
      opportunityId: oppDueSoon.id,
      status: 'QUEUED',
    });
    mock.seedMatchRecalculationJob({
      id: 'job_alice_2',
      profileId: alice.profile.id,
      opportunityId: oppDueLater.id,
      status: 'RUNNING',
    });

    const aliceStatus = await request(app)
      .get('/api/v1/matches/status')
      .set('Cookie', alice.cookie);
    expect(aliceStatus.status).toBe(200);
    expect(aliceStatus.body.data).toMatchObject({
      hasProfile: true,
      profileId: alice.profile.id,
      matchCounts: {
        total: 3,
        current: 3,
        stale: 0,
        eligible: 0,
        eligibilityUnknown: 3,
        ineligible: 0,
      },
      upcomingOpenDeadlinesCount: 2,
      dueWithin14DaysCount: 1,
      queue: {
        pendingFanoutCount: 1,
        queuedJobsCount: 1,
        runningJobsCount: 1,
        failedJobsCount: 0,
      },
      workerActivity: {
        status: 'ACTIVE',
      },
    });
    expect(aliceStatus.body.data.lastComputedAt).not.toBeNull();

    // Deadline sorting: soon -> later -> null (NULLS LAST)
    const byDeadline = await request(app)
      .get('/api/v1/matches?sortBy=deadline')
      .set('Cookie', alice.cookie);
    expect(byDeadline.status).toBe(200);
    expect(
      byDeadline.body.data.items.map((item: { opportunityId: string }) => item.opportunityId),
    ).toEqual([oppDueSoon.id, oppDueLater.id, oppNoDeadline.id]);

    // deadlineWithinDays=14 filters down cleanly
    const within14 = await request(app)
      .get('/api/v1/matches?deadlineWithinDays=14')
      .set('Cookie', alice.cookie);
    expect(within14.status).toBe(200);
    expect(
      within14.body.data.items.map((item: { opportunityId: string }) => item.opportunityId),
    ).toEqual([oppDueSoon.id]);
  });
});
