import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NemotronGateway, type NemotronFetchLike } from '../../src/ai/nemotronGateway.js';
import { createApp } from '../../src/app.js';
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
import { createAuthService } from '../../src/services/auth.service.js';
import { createMatchService } from '../../src/services/match.service.js';
import {
  createOrUpdateSourceDefinition,
  createOpportunityDiscoveryService,
  upsertOpportunityFromSource,
} from '../../src/services/opportunity.service.js';
import { saveExtractedProfile } from '../../src/services/profile.service.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'test_m45_neon_integration_jwt_secret_minimum_32_chars';
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function makeTag(label: string): string {
  return `m45-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

describe('M4.5 Neon PostgreSQL API & Transactional Persistence Integration Suite', () => {
  let testDb: PrismaClient;
  let identity: VerifiedTestDatabaseIdentity;
  const userIds: string[] = [];
  const sourceIds: string[] = [];
  const opportunityIds: string[] = [];

  beforeAll(async () => {
    loadIntegrationTestEnv({
      requireOptIn: true,
      requireControlPlaneCredentials: true,
      requireEnvFile: true,
    });
    const expectations = resolveConfiguredTestDatabaseExpectations();
    const verified = await verifyTestDatabaseIdentity({
      expectedProjectId: expectations.projectId,
      expectedProjectName: expectations.projectName,
      expectedBranchName: expectations.branchName,
      expectedBranchId: expectations.branchId,
      expectedEndpointId: expectations.endpointId,
      expectedDatabaseName: expectations.databaseName,
    });
    identity = verified.identity;
    testDb = createTestPrismaClient(verified.config.testDatabaseUrl);
  }, 30_000);

  afterAll(async () => {
    if (!testDb) return;
    if (opportunityIds.length > 0) {
      await testDb.opportunity.deleteMany({
        where: { id: { in: opportunityIds } },
      });
    }
    if (sourceIds.length > 0) {
      await testDb.sourceDefinition.deleteMany({
        where: { id: { in: sourceIds } },
      });
    }
    if (userIds.length > 0) {
      await testDb.user.deleteMany({
        where: { id: { in: userIds } },
      });
    }
    await testDb.$disconnect();
  }, 30_000);

  function buildTestApp(nowDate: Date) {
    const authService = createAuthService(testDb, {
      secret: TEST_JWT_SECRET,
      expiresIn: '1h',
    });
    const opportunityService = createOpportunityDiscoveryService(testDb, {
      now: () => nowDate,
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
                  overallAssessment: 'Strong real-PostgreSQL alignment.',
                  projectExperienceAlignment: {
                    score: 88,
                    rationale: 'Relevant TypeScript project alignment.',
                    profileEvidenceIds: ['P-PRJ-1'],
                    opportunityEvidenceIds: ['O-DESC-1'],
                  },
                  domainResearchAlignment: {
                    score: 74,
                    rationale: 'Strong engineering discipline.',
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
      apiKey: 'nvapi-m45-integration-secret',
      model: MODEL_ID,
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      rateLimiter: new PerHostRateLimiter({
        defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
      }),
      maxRetries: 0,
      defaultTotalTimeoutMs: 5_000,
      defaultAttemptTimeoutMs: 2_000,
    });

    const matchService = createMatchService(testDb, {
      now: () => nowDate,
      model: MODEL_ID,
      providerBudgetCoordinator: null,
      gateway,
    });

    return createApp({
      frontendUrl: FRONTEND_ORIGIN,
      db: testDb,
      authService,
      opportunityService,
      matchService,
      jwtSecret: TEST_JWT_SECRET,
      authRateLimiter: (_req, _res, next) => next(),
      profilePreferencesRateLimiter: (_req, _res, next) => next(),
      opportunityReadRateLimiter: (_req, _res, next) => next(),
      matchRecomputeRateLimiter: (_req, _res, next) => next(),
      matchBatchRecomputeRateLimiter: (_req, _res, next) => next(),
    });
  }

  async function registerUser(
    app: ReturnType<typeof createApp>,
    label: string,
  ): Promise<{ userId: string; cookie: string }> {
    const email = `${makeTag(label)}@example.com`;
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        email,
        password: 'StrongPassword123',
        fullName: `Integration ${label}`,
      });
    expect(res.status).toBe(201);
    const id = res.body.data.user.id as string;
    userIds.push(id);
    const rawCookie = res.headers['set-cookie'];
    const cookie = (Array.isArray(rawCookie) ? rawCookie[0] : String(rawCookie)).split(';')[0]!;
    return { userId: id, cookie };
  }

  it('runs real PostgreSQL discovery, deadline NULLS LAST sort, SQL freshness filtering, status aggregation, and atomic preferences fanout enqueue', async () => {
    expect(identity.branchName).toBe('aos-m3-6-1-test');
    const fixedNow = new Date('2027-06-01T00:00:00.000Z');
    const app = buildTestApp(fixedNow);

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: makeTag('src'),
        name: 'M4.5 Neon Integration Source',
        provider: 'GREENHOUSE',
        boardUrl: 'https://boards.greenhouse.io/m45neon',
      },
      testDb,
    );
    sourceIds.push(source.id);

    const oppSoon = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: makeTag('soon'),
          title: 'Neon Soon Intern',
          organization: 'Alpine Labs',
          category: 'INTERNSHIP',
          description: 'Build distributed TypeScript services on PostgreSQL.',
          applicationUrl: 'https://example.org/neon/soon',
          countryCode: 'DE',
          location: 'Berlin, Germany',
          workMode: 'HYBRID',
          applicationDeadline: new Date('2027-06-10T00:00:00.000Z'),
          publishedAt: new Date('2027-05-10T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['TypeScript', 'PostgreSQL'],
        },
        testDb,
        { now: fixedNow },
      )
    ).opportunity;
    const oppLater = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: makeTag('later'),
          title: 'Neon Later Fellowship',
          organization: 'Boreal Lab',
          category: 'FELLOWSHIP',
          description: 'Research fellowship working on distributed consensus.',
          applicationUrl: 'https://example.org/neon/later',
          countryCode: 'US',
          location: 'Remote',
          workMode: 'REMOTE',
          applicationDeadline: new Date('2027-06-28T00:00:00.000Z'),
          publishedAt: new Date('2027-05-20T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['TypeScript'],
        },
        testDb,
        { now: fixedNow },
      )
    ).opportunity;
    const oppNoDeadline = (
      await upsertOpportunityFromSource(
        {
          sourceId: source.id,
          externalId: makeTag('nodl'),
          title: 'Neon Open Fellowship',
          organization: 'Cairn Collective',
          category: 'FELLOWSHIP',
          description: 'Open-ended systems engineering fellowship.',
          applicationUrl: 'https://example.org/neon/nodl',
          countryCode: 'GLOBAL',
          location: 'Global',
          workMode: 'REMOTE',
          applicationDeadline: null,
          publishedAt: new Date('2027-05-28T00:00:00.000Z'),
          status: 'OPEN',
          skills: ['Go'],
        },
        testDb,
        { now: fixedNow },
      )
    ).opportunity;
    opportunityIds.push(oppSoon.id, oppLater.id, oppNoDeadline.id);

    const alice = await registerUser(app, 'alice');
    const bob = await registerUser(app, 'bob');

    const aliceProfile = await saveExtractedProfile(
      alice.userId,
      {
        fullName: 'Alice Integration',
        email: 'alice-int@example.com',
        phone: null,
        location: 'Berlin, Germany',
        headline: 'Distributed Systems Intern',
        summary: 'TypeScript & PostgreSQL engineer.',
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
            title: 'PG Worker',
            description: 'PostgreSQL distributed worker queue in TypeScript.',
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
      testDb,
    );

    // Clear initial fanout request from profile save so we isolate preference-triggered fanout
    await testDb.matchFanoutRequest.deleteMany({
      where: { profileId: aliceProfile.id },
    });

    // Evaluate all 3 opportunities for Alice
    for (const opp of [oppNoDeadline, oppLater, oppSoon]) {
      const r = await request(app)
        .post(`/api/v1/matches/${opp.id}/recompute`)
        .set('Cookie', alice.cookie)
        .set('Origin', FRONTEND_ORIGIN)
        .send({});
      expect(r.status).toBe(200);
    }

    // Check PostgreSQL GET /api/v1/matches?sortBy=deadline (NULLS LAST)
    const deadlineList = await request(app)
      .get(`/api/v1/matches?sortBy=deadline&search=${encodeURIComponent('Neon ')}`)
      .set('Cookie', alice.cookie);
    expect(deadlineList.status).toBe(200);
    expect(
      deadlineList.body.data.items.map((item: { opportunityId: string }) => item.opportunityId),
    ).toEqual([oppSoon.id, oppLater.id, oppNoDeadline.id]);

    // Check SQL freshness filtering CURRENT vs STALE and /status before preference change
    const statusBefore = await request(app)
      .get('/api/v1/matches/status')
      .set('Cookie', alice.cookie);
    expect(statusBefore.status).toBe(200);
    expect(statusBefore.body.data.matchCounts).toMatchObject({
      total: 3,
      current: 3,
      stale: 0,
      eligibilityUnknown: 3,
    });

    // Discovery API: Bob does not see Alice's matchSummary
    const bobDisc = await request(app)
      .get(`/api/v1/opportunities?search=${encodeURIComponent('Neon Soon')}`)
      .set('Cookie', bob.cookie);
    expect(bobDisc.status).toBe(200);
    expect(bobDisc.body.data.items[0].id).toBe(oppSoon.id);
    expect(bobDisc.body.data.items[0].matchSummary).toBeNull();

    // Transactional PATCH /api/v1/profile/preferences -> updates preference, updates digest, creates MatchFanoutRequest
    const prefRes = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', alice.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        preferredCategories: ['INTERNSHIP'],
        preferredCountryCodes: ['DE'],
        willingToRelocate: false,
        currentDegreeLevel: 'BACHELORS',
        targetGraduationYear: 2026,
      });
    expect(prefRes.status).toBe(200);
    expect(prefRes.body.data.digestChanged).toBe(true);
    expect(prefRes.body.data.preference.willingToRelocate).toBe(false);

    const fanoutRows = await testDb.matchFanoutRequest.findMany({
      where: {
        targetType: 'PROFILE',
        profileId: aliceProfile.id,
        status: 'PENDING',
      },
    });
    expect(fanoutRows).toHaveLength(1);
    expect(fanoutRows[0]?.triggerReason).toBe('PROFILE_PREFERENCES_UPDATED');
    expect(fanoutRows[0]?.targetDigest).toBe(prefRes.body.data.contentDigest);

    // After preference digest change: SQL /matches/status reports 3 stale matches and pendingFanoutCount >= 1
    const statusAfter = await request(app)
      .get('/api/v1/matches/status')
      .set('Cookie', alice.cookie);
    expect(statusAfter.status).toBe(200);
    expect(statusAfter.body.data.matchCounts).toMatchObject({
      total: 3,
      current: 0,
      stale: 3,
    });
    expect(statusAfter.body.data.queue.pendingFanoutCount).toBeGreaterThanOrEqual(1);

    const staleMatches = await request(app)
      .get(`/api/v1/matches?freshnessStatus=STALE&search=${encodeURIComponent('Neon ')}`)
      .set('Cookie', alice.cookie);
    expect(staleMatches.status).toBe(200);
    expect(staleMatches.body.data.pagination.total).toBe(3);

    const currentMatches = await request(app)
      .get(`/api/v1/matches?freshnessStatus=CURRENT&search=${encodeURIComponent('Neon ')}`)
      .set('Cookie', alice.cookie);
    expect(currentMatches.status).toBe(200);
    expect(currentMatches.body.data.pagination.total).toBe(0);
  }, 240_000);
});
