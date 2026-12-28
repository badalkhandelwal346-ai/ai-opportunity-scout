import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { NemotronGateway, type NemotronFetchLike } from '../src/ai/nemotronGateway.js';
import { createApp } from '../src/app.js';
import { PerHostRateLimiter } from '../src/ingestion/rateLimiter.js';
import { createAuthService } from '../src/services/auth.service.js';
import { createMatchService } from '../src/services/match.service.js';
import {
  createOrUpdateSourceDefinition,
  createOpportunityDiscoveryService,
  upsertOpportunityFromSource,
} from '../src/services/opportunity.service.js';
import { saveExtractedProfile } from '../src/services/profile.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'test_jwt_secret_for_m4_5_opportunity_discovery_api_min_32_chars';
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function createDiscoveryHarness(options: { readRateLimitMax?: number } = {}) {
  const mock = createInMemoryPrismaMock();
  const authService = createAuthService(mock.client, {
    secret: TEST_JWT_SECRET,
    expiresIn: '1h',
  });
  const now = new Date('2027-06-01T00:00:00.000Z');
  const opportunityService = createOpportunityDiscoveryService(mock.client, {
    now: () => now,
    model: MODEL_ID,
  });
  const fetchSpy = vi.fn(async () =>
    new Response(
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
                overallAssessment: 'Evaluated match.',
                projectExperienceAlignment: {
                  score: 85,
                  rationale: 'Strong TypeScript fit.',
                  profileEvidenceIds: ['P-PRJ-1'],
                  opportunityEvidenceIds: ['O-DESC-1'],
                },
                domainResearchAlignment: {
                  score: 70,
                  rationale: 'Strong engineering background.',
                  profileEvidenceIds: ['P-EDU-1'],
                  opportunityEvidenceIds: ['O-DESC-1'],
                },
                proseEligibilityAssessment: {
                  status: 'LIKELY_ELIGIBLE',
                  rationale: 'Meets criteria.',
                  profileEvidenceIds: ['P-EDU-1'],
                  opportunityEvidenceIds: ['O-ELIG'],
                },
                skillEvidenceSignals: [],
                strengths: [],
                weaknesses: [],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  ) as unknown as NemotronFetchLike;

  const gateway = new NemotronGateway({
    fetchImpl: fetchSpy,
    apiKey: 'nvapi-test-discovery',
    model: MODEL_ID,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    rateLimiter: new PerHostRateLimiter({
      defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
    }),
    maxRetries: 0,
    defaultTotalTimeoutMs: 5_000,
    defaultAttemptTimeoutMs: 2_000,
  });

  const matchService = createMatchService(mock.client, {
    now: () => now,
    model: MODEL_ID,
    providerBudgetCoordinator: null,
    gateway,
  });

  let hits = 0;
  const readRateLimiter =
    options.readRateLimitMax !== undefined
      ? (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }, next: () => void) => {
          hits += 1;
          if (hits > options.readRateLimitMax!) {
            res.status(429).json({
              success: false,
              error: { code: 'TOO_MANY_REQUESTS', message: 'Rate limit exceeded' },
            });
            return;
          }
          next();
        }
      : undefined;

  const app = createApp({
    frontendUrl: FRONTEND_ORIGIN,
    db: mock.client,
    authService,
    opportunityService,
    matchService,
    jwtSecret: TEST_JWT_SECRET,
    authRateLimiter: (_req, _res, next) => next(),
    opportunityReadRateLimiter: readRateLimiter as never,
    matchRecomputeRateLimiter: (_req, _res, next) => next(),
    matchBatchRecomputeRateLimiter: (_req, _res, next) => next(),
  });

  return { app, mock, now };
}

async function registerUser(
  app: ReturnType<typeof createApp>,
  email: string,
  fullName: string,
): Promise<{ userId: string; cookie: string }> {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .set('Origin', FRONTEND_ORIGIN)
    .send({ email, password: 'StrongPassword123', fullName });
  const rawCookie = res.headers['set-cookie'];
  const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : String(rawCookie)).split(';')[0]!;
  return { userId: res.body.data.user.id as string, cookie };
}

async function seedSourceAndOpps(
  mock: ReturnType<typeof createInMemoryPrismaMock>,
) {
  const source = await createOrUpdateSourceDefinition(
    {
      sourceKey: 'm45-discovery-source',
      name: 'M4.5 Discovery Source',
      provider: 'GREENHOUSE',
      boardUrl: 'https://boards.greenhouse.io/m45',
    },
    mock.client,
  );

  const oppSoon = await upsertOpportunityFromSource(
    {
      sourceId: source.id,
      externalId: 'opp-soon',
      title: 'Backend Platform Intern',
      organization: 'Nordic Labs',
      category: 'INTERNSHIP',
      description: 'Build reliable distributed PostgreSQL and TypeScript services.',
      applicationUrl: 'https://example.org/jobs/soon',
      countryCode: 'DE',
      location: 'Berlin, Germany',
      workMode: 'HYBRID',
      employmentType: 'Internship',
      eligibilityCriteria: 'Enrolled computer science students.',
      degreeRequirements: ['Bachelors'],
      graduationYears: [2027],
      applicationDeadline: new Date('2027-06-08T00:00:00.000Z'),
      publishedAt: new Date('2027-05-10T00:00:00.000Z'),
      status: 'OPEN',
      skills: ['TypeScript', 'PostgreSQL'],
    },
    mock.client,
    { now: new Date('2027-06-01T00:00:00.000Z') },
  );

  const oppLater = await upsertOpportunityFromSource(
    {
      sourceId: source.id,
      externalId: 'opp-later',
      title: 'AI Research Fellowship',
      organization: 'Helios Institute',
      category: 'FELLOWSHIP',
      description: 'Applied research fellowship in retrieval and machine learning.',
      applicationUrl: 'https://example.org/jobs/later',
      countryCode: 'US',
      location: 'Remote',
      workMode: 'REMOTE',
      employmentType: 'Fellowship',
      eligibilityCriteria: null,
      degreeRequirements: ['Masters'],
      graduationYears: [2028],
      applicationDeadline: new Date('2027-06-25T00:00:00.000Z'),
      publishedAt: new Date('2027-05-25T00:00:00.000Z'),
      status: 'OPEN',
      skills: ['Python'],
    },
    mock.client,
    { now: new Date('2027-06-01T00:00:00.000Z') },
  );

  const oppNoDeadline = await upsertOpportunityFromSource(
    {
      sourceId: source.id,
      externalId: 'opp-nodl',
      title: 'Open Systems Fellowship',
      organization: 'Aurora Collective',
      category: 'FELLOWSHIP',
      description: 'Ongoing open-ended systems engineering fellowship.',
      applicationUrl: 'https://example.org/jobs/nodl',
      countryCode: 'GLOBAL',
      location: 'Global',
      workMode: 'REMOTE',
      applicationDeadline: null,
      publishedAt: new Date('2027-05-30T00:00:00.000Z'),
      status: 'OPEN',
      skills: ['Go'],
    },
    mock.client,
    { now: new Date('2027-06-01T00:00:00.000Z') },
  );

  return {
    source,
    oppSoon: oppSoon.opportunity,
    oppLater: oppLater.opportunity,
    oppNoDeadline: oppNoDeadline.opportunity,
  };
}

describe('M4.5 Authenticated Opportunity Discovery API', () => {
  it('requires authentication and validates discovery query params strictly', async () => {
    const { app, mock } = createDiscoveryHarness();
    const { oppSoon } = await seedSourceAndOpps(mock);

    const unauthList = await request(app).get('/api/v1/opportunities');
    expect(unauthList.status).toBe(401);

    const unauthDetail = await request(app).get(`/api/v1/opportunities/${oppSoon.id}`);
    expect(unauthDetail.status).toBe(401);

    const user = await registerUser(app, 'validator@example.com', 'Validator User');

    const badSort = await request(app)
      .get('/api/v1/opportunities?sortBy=score')
      .set('Cookie', user.cookie);
    expect(badSort.status).toBe(400);
    expect(badSort.body.error.code).toBe('VALIDATION_ERROR');

    const badWindow = await request(app)
      .get('/api/v1/opportunities?deadlineWithinDays=0')
      .set('Cookie', user.cookie);
    expect(badWindow.status).toBe(400);

    const unknownParam = await request(app)
      .get('/api/v1/opportunities?profileId=other')
      .set('Cookie', user.cookie);
    expect(unknownParam.status).toBe(400);
  });

  it('lists unevaluated and evaluated opportunities with filters, NULLS LAST deadline sorting, provenance, and strict cross-user isolation', async () => {
    const { app, mock } = createDiscoveryHarness();
    const { oppSoon, oppLater, oppNoDeadline } = await seedSourceAndOpps(mock);

    const alice = await registerUser(app, 'alice-disc@example.com', 'Alice Disc');
    const bob = await registerUser(app, 'bob-disc@example.com', 'Bob Disc');

    // Before Alice has a profile: still lists all opportunities cleanly with hasProfile=false
    const beforeProfile = await request(app)
      .get('/api/v1/opportunities')
      .set('Cookie', alice.cookie);
    expect(beforeProfile.status).toBe(200);
    expect(beforeProfile.body.data.hasProfile).toBe(false);
    expect(beforeProfile.body.data.items).toHaveLength(3);
    expect(
      beforeProfile.body.data.items.every((item: { matchSummary: unknown }) => item.matchSummary === null),
    ).toBe(true);

    // Create Alice profile and evaluate only oppSoon
    await saveExtractedProfile(
      alice.userId,
      {
        fullName: 'Alice Disc',
        email: 'alice-disc@example.com',
        phone: null,
        location: 'Berlin, Germany',
        headline: 'Backend Systems Student',
        summary: 'Built TypeScript and PostgreSQL services.',
        profileLinks: [],
        educations: [
          {
            institution: 'TU Berlin',
            degree: 'B.Sc. Computer Science',
            fieldOfStudy: 'Computer Science',
            startDate: '2023',
            endDate: '2026',
            description: null,
          },
        ],
        skills: [{ name: 'TypeScript', category: 'Language', evidenceType: 'demonstrated' }],
        projects: [
          {
            title: 'PG Queue',
            description: 'PostgreSQL backed job queue in TypeScript.',
            technologies: ['TypeScript', 'PostgreSQL'],
            url: null,
            startDate: null,
            endDate: null,
            status: 'completed',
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
      mock.client,
    );

    const recomputeRes = await request(app)
      .post(`/api/v1/matches/${oppSoon.id}/recompute`)
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(recomputeRes.status).toBe(200);

    // Sort by deadline ASC with NULLS LAST
    const byDeadline = await request(app)
      .get('/api/v1/opportunities?sortBy=deadline')
      .set('Cookie', alice.cookie);
    expect(byDeadline.status).toBe(200);
    expect(byDeadline.body.data.hasProfile).toBe(true);
    expect(byDeadline.body.data.items.map((item: { id: string }) => item.id)).toEqual([
      oppSoon.id,
      oppLater.id,
      oppNoDeadline.id,
    ]);
    expect(byDeadline.body.data.items[0].matchSummary).not.toBeNull();
    expect(byDeadline.body.data.items[1].matchSummary).toBeNull();
    expect(byDeadline.body.data.items[2].matchSummary).toBeNull();

    // Filter deadlineWithinDays=14 excludes oppLater (24d) and oppNoDeadline (null)
    const within14 = await request(app)
      .get('/api/v1/opportunities?deadlineWithinDays=14')
      .set('Cookie', alice.cookie);
    expect(within14.status).toBe(200);
    expect(within14.body.data.items.map((item: { id: string }) => item.id)).toEqual([
      oppSoon.id,
    ]);

    // Search + category filter
    const searchFellowship = await request(app)
      .get('/api/v1/opportunities?search=Helios&category=FELLOWSHIP&workMode=REMOTE&countryCode=US')
      .set('Cookie', alice.cookie);
    expect(searchFellowship.status).toBe(200);
    expect(searchFellowship.body.data.items.map((item: { id: string }) => item.id)).toEqual([
      oppLater.id,
    ]);

    // Bob does not see Alice's matchSummary
    const bobList = await request(app)
      .get('/api/v1/opportunities')
      .set('Cookie', bob.cookie);
    expect(bobList.status).toBe(200);
    expect(
      bobList.body.data.items.every((item: { matchSummary: unknown }) => item.matchSummary === null),
    ).toBe(true);

    // Detail endpoint exposes full opportunity fields & safe source provenance, 404 on missing ID
    const detail = await request(app)
      .get(`/api/v1/opportunities/${oppSoon.id}`)
      .set('Cookie', alice.cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.data.opportunity.description).toContain('distributed PostgreSQL');
    expect(detail.body.data.opportunity.eligibilityCriteria).toContain('computer science');
    expect(detail.body.data.opportunity.sources).toHaveLength(1);
    expect(detail.body.data.opportunity.sources[0].sourceName).toBe('M4.5 Discovery Source');
    expect(detail.body.data.opportunity.sources[0]).not.toHaveProperty('rawPayload');
    expect(detail.body.data.matchSummary.eligibilityStatus).toBe('ELIGIBILITY_UNKNOWN');

    const bobDetail = await request(app)
      .get(`/api/v1/opportunities/${oppSoon.id}`)
      .set('Cookie', bob.cookie);
    expect(bobDetail.status).toBe(200);
    expect(bobDetail.body.data.matchSummary).toBeNull();

    const missingDetail = await request(app)
      .get('/api/v1/opportunities/nonexistent_opp_id')
      .set('Cookie', alice.cookie);
    expect(missingDetail.status).toBe(404);
    expect(missingDetail.body.error.code).toBe('OPPORTUNITY_NOT_FOUND');
  });

  it('enforces configured discovery rate limiter (429)', async () => {
    const { app, mock } = createDiscoveryHarness({ readRateLimitMax: 2 });
    await seedSourceAndOpps(mock);
    const user = await registerUser(app, 'rl-disc@example.com', 'Rate Limit');

    expect((await request(app).get('/api/v1/opportunities').set('Cookie', user.cookie)).status).toBe(200);
    expect((await request(app).get('/api/v1/opportunities').set('Cookie', user.cookie)).status).toBe(200);
    const third = await request(app).get('/api/v1/opportunities').set('Cookie', user.cookie);
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('TOO_MANY_REQUESTS');
  });
});
