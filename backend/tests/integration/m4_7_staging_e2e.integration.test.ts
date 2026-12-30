import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NemotronGateway, type NemotronFetchLike } from '../../src/ai/nemotronGateway.js';
import { validateEnv } from '../../src/config/env.js';
import {
  loadIntegrationTestEnv,
  resolveConfiguredTestDatabaseExpectations,
} from '../../src/config/integrationEnv.js';
import { createMetricsRegistry } from '../../src/config/metrics.js';
import { verifyTargetDatabaseReadiness } from '../../src/config/targetIdentityCheck.js';
import {
  createTestPrismaClient,
  verifyTestDatabaseIdentity,
  type VerifiedTestDatabaseIdentity,
} from '../../src/config/testDatabase.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PerHostRateLimiter } from '../../src/ingestion/rateLimiter.js';
import { bootstrapMatchingWorker } from '../../src/matchingWorker.js';
import { startApiServer } from '../../src/server.js';
import { createAuthService } from '../../src/services/auth.service.js';
import { createMatchService } from '../../src/services/match.service.js';
import {
  createOrUpdateSourceDefinition,
  createOpportunityDiscoveryService,
  expirePassedDeadlines,
  upsertOpportunityFromSource,
} from '../../src/services/opportunity.service.js';
import { createProfileService } from '../../src/services/profile.service.js';
import { createMatchingWorker } from '../../src/services/matchingWorker.service.js';
import { extractProfileFromCvText } from '../../src/services/nemotron.service.js';
import { bootstrapIngestionWorker } from '../../src/worker.js';
import { createSimplePdfBuffer } from '../helpers/pdfFixtures.js';

const FRONTEND_ORIGIN = 'https://staging-sim.example.com';
const TEST_JWT_SECRET = 'm47_e2e_staging_validation_jwt_secret_minimum_64_chars_long_0123';
const MODEL_ID = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function makeTag(label: string): string {
  return `m47-${label}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[idx]! * 100) / 100;
}

async function measureLatencies(
  count: number,
  fn: () => Promise<number>,
): Promise<{ count: number; p50Ms: number; p95Ms: number; maxMs: number }> {
  const samples: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = performance.now();
    const status = await fn();
    const elapsed = performance.now() - start;
    expect(status).toBeLessThan(400);
    samples.push(elapsed);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
  };
}

async function measureConcurrentLatencies(
  concurrency: number,
  totalRequests: number,
  fn: (index: number) => Promise<number>,
): Promise<{
  concurrency: number;
  count: number;
  errors: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}> {
  const samples: number[] = [];
  let errors = 0;
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= totalRequests) return;
      const start = performance.now();
      const status = await fn(idx);
      const elapsed = performance.now() - start;
      if (status >= 400) errors += 1;
      samples.push(elapsed);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    concurrency,
    count: totalRequests,
    errors,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
  };
}

describe('M4.7 Pre-Staging Multi-Process E2E, Worker, Security & Performance Suite', () => {
  let testDb: PrismaClient;
  let identity: VerifiedTestDatabaseIdentity;
  let testDirectUrl: string;
  let testDatabaseUrl: string;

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
    testDatabaseUrl = verified.config.testDatabaseUrl;
    testDirectUrl = verified.config.testDirectUrl;
    testDb = createTestPrismaClient(testDatabaseUrl);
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

  it('validates schema/migration readiness via targetIdentityCheck on isolated Neon target', async () => {
    const check = await verifyTargetDatabaseReadiness({
      DATABASE_URL: testDatabaseUrl,
      DIRECT_URL: testDirectUrl,
    });
    expect(check.endpointId).toBe(identity.endpointId);
    expect(check.databaseName).toBe('neondb');
    expect(check.missingTables).toEqual([]);
    expect(check.failedMigrationsCount).toBe(0);
    expect(check.appliedMigrationsCount).toBeGreaterThanOrEqual(8);
  }, 30_000);

  it('executes complete 16-step E2E journey, dual-user isolation, 3-process live probes, deadline expiry & latency benchmarks', async () => {
    // 1. Seed controlled synthetic opportunities & source cleanly
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: makeTag('e2e-src'),
        name: 'M4.7 Controlled Staging Source',
        provider: 'GREENHOUSE',
        boardUrl: 'https://boards.greenhouse.io/m47e2e',
        enabled: false,
      },
      testDb,
    );
    sourceIds.push(source.id);

    const baseNow = new Date();
    const createdOpps: Array<{ id: string; title: string }> = [];
    for (let i = 0; i < 4; i += 1) {
      const deadline =
        i === 0
          ? new Date(baseNow.getTime() + 12 * 60 * 60 * 1000) // starts OPEN; expired by future sweep in Step 15
          : i < 3
            ? new Date(baseNow.getTime() + (i + 5) * 24 * 60 * 60 * 1000)
            : null;
      const opp = (
        await upsertOpportunityFromSource(
          {
            sourceId: source.id,
            externalId: makeTag(`opp-${i}`),
            title: `M4.7 Distributed Systems Fellowship #${i}`,
            organization: i % 2 === 0 ? 'Staging Research Lab' : 'Cloud Foundation',
            category: i === 1 ? 'INTERNSHIP' : 'FELLOWSHIP',
            description:
              'Build TypeScript and PostgreSQL distributed backend services with container reliability.',
            applicationUrl: `https://example.org/m47/apply/${i}`,
            countryCode: i === 1 ? 'DE' : 'US',
            location: i === 1 ? 'Berlin, Germany' : 'Remote',
            workMode: i === 1 ? 'HYBRID' : 'REMOTE',
            applicationDeadline: deadline,
            publishedAt: new Date(baseNow.getTime() - (10 - i) * 24 * 60 * 60 * 1000),
            status: 'OPEN',
            skills: ['TypeScript', 'PostgreSQL'],
          },
          testDb,
          { now: baseNow },
        )
      ).opportunity;
      opportunityIds.push(opp.id);
      createdOpps.push({ id: opp.id, title: opp.title });
    }

    // 2. Controlled AI Gateway for both CV Extraction & Hybrid Semantic Matching
    const controlledFetch: NemotronFetchLike = async (_url, init) => {
      const bodyStr = String(init?.body ?? '');
      const isCvExtraction = bodyStr.includes('compet') || bodyStr.includes('profileLinks');
      if (isCvExtraction) {
        return new Response(
          JSON.stringify({
            model: MODEL_ID,
            usage: { prompt_tokens: 150, completion_tokens: 120, total_tokens: 270 },
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({
                    fullName: 'Alice Staging',
                    email: 'alice-staging@example.com',
                    phone: null,
                    location: 'Berlin, Germany',
                    headline: 'Distributed TypeScript & PostgreSQL Engineer',
                    summary: 'Builds resilient PostgreSQL queues and APIs.',
                    profileLinks: [],
                    educations: [
                      {
                        institution: 'TU Berlin',
                        degree: 'B.Sc. Computer Science',
                        fieldOfStudy: 'Computer Science',
                        startDate: '2022',
                        endDate: '2026',
                        description: null,
                      },
                    ],
                    skills: [
                      { name: 'TypeScript', category: 'Language', evidenceType: 'demonstrated' },
                      { name: 'PostgreSQL', category: 'Database', evidenceType: 'demonstrated' },
                    ],
                    projects: [
                      {
                        title: 'Reliable Worker Queue',
                        description: 'TypeScript PostgreSQL advisory-lock worker pool.',
                        technologies: ['TypeScript', 'PostgreSQL'],
                        url: null,
                        startDate: '2025',
                        endDate: '2026',
                        status: 'completed',
                      },
                    ],
                    experiences: [],
                    achievements: [],
                    interests: [{ name: 'Distributed Systems' }],
                    researchWorks: [],
                    leadershipRoles: [],
                    extracurriculars: [],
                    competitiveProfiles: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          model: MODEL_ID,
          usage: { prompt_tokens: 220, completion_tokens: 130, total_tokens: 350 },
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  overallAssessment: 'Strong distributed TypeScript and PostgreSQL alignment.',
                  projectExperienceAlignment: {
                    score: 86,
                    rationale: 'Project demonstrates PostgreSQL worker queue engineering.',
                    profileEvidenceIds: ['P-PRJ-1'],
                    opportunityEvidenceIds: ['O-DESC-1'],
                  },
                  domainResearchAlignment: {
                    score: 76,
                    rationale: 'CS background matches systems engineering track.',
                    profileEvidenceIds: ['P-EDU-1'],
                    opportunityEvidenceIds: ['O-DESC-1'],
                  },
                  proseEligibilityAssessment: {
                    status: 'LIKELY_ELIGIBLE',
                    rationale: 'Profile aligns with program engineering scope.',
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
      );
    };

    const gateway = new NemotronGateway({
      fetchImpl: controlledFetch,
      apiKey: 'nvapi-m47-e2e-controlled-fixture',
      model: MODEL_ID,
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      rateLimiter: new PerHostRateLimiter({
        defaultPolicy: { maxConcurrent: 4, minDelayMs: 0 },
      }),
      maxRetries: 0,
      defaultTotalTimeoutMs: 5_000,
      defaultAttemptTimeoutMs: 3_000,
    });

    const apiDb = createTestPrismaClient(testDatabaseUrl);
    const matchingDb = createTestPrismaClient(testDatabaseUrl);
    const ingestionDb = createTestPrismaClient(testDatabaseUrl);

    const apiMetrics = createMetricsRegistry();
    const matchMetrics = createMetricsRegistry();
    const ingestMetrics = createMetricsRegistry();

    const baseProfileService = createProfileService(apiDb);
    const profileService = {
      ...baseProfileService,
      processUploadedCv: (userId: string, buffer: Buffer) =>
        baseProfileService.processUploadedCv(userId, buffer, {
          extractProfile: (cvText, opts) =>
            extractProfileFromCvText(cvText, {
              ...opts,
              gateway,
              apiKey: 'nvapi-m47-e2e-controlled-fixture',
              model: MODEL_ID,
            }),
        }),
    };

    const matchService = createMatchService(apiDb, {
      model: MODEL_ID,
      providerBudgetCoordinator: null,
      gateway,
    });

    const baseRawEnv: Record<string, string> = {
      NODE_ENV: 'test',
      PORT: '5001',
      DATABASE_URL: testDatabaseUrl,
      NVIDIA_API_KEY: 'nvapi-m47-e2e-controlled-fixture',
      NVIDIA_MODEL: MODEL_ID,
      NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
      FRONTEND_URL: FRONTEND_ORIGIN,
      PUBLIC_BACKEND_URL: 'https://api.staging-sim.example.com',
      TRUSTED_PROXY_HOPS: '1',
      JWT_SECRET: TEST_JWT_SECRET,
      AUTH_COOKIE_NAME: 'aos_token',
      READY_CHECK_TIMEOUT_MS: '10000',
      INGESTION_WORKER_ENABLED: 'false',
      MATCHING_WORKER_ENABLED: 'false',
    };
    const apiEnv = validateEnv(baseRawEnv);

    // 3. Boot API Server + Matching Worker + Ingestion Worker with independent DB pools & probe ports
    const apiBootStart = performance.now();
    const api = await startApiServer({
      env: apiEnv,
      db: apiDb,
      port: 0,
      host: '127.0.0.1',
      enableForceExitTimer: false,
      signalTarget: new EventEmitter(),
      metrics: apiMetrics,
      appOptions: {
        authService: createAuthService(apiDb, { secret: TEST_JWT_SECRET, expiresIn: '1h' }),
        profileService,
        opportunityService: createOpportunityDiscoveryService(apiDb, { model: MODEL_ID }),
        matchService,
        jwtSecret: TEST_JWT_SECRET,
        authRateLimiter: (_req, _res, next) => next(),
        cvUploadRateLimiter: (_req, _res, next) => next(),
        profilePreferencesRateLimiter: (_req, _res, next) => next(),
        opportunityReadRateLimiter: (_req, _res, next) => next(),
        matchRecomputeRateLimiter: (_req, _res, next) => next(),
        matchBatchRecomputeRateLimiter: (_req, _res, next) => next(),
      },
    });
    const apiStartupMs = Math.round((performance.now() - apiBootStart) * 100) / 100;

    const matchingEnv = validateEnv({
      ...baseRawEnv,
      MATCHING_WORKER_ENABLED: 'true',
      MATCHING_WORKER_POLL_INTERVAL_MS: '600000',
    });
    const matchBootStart = performance.now();
    const matchingBoot = await bootstrapMatchingWorker({
      env: matchingEnv,
      db: matchingDb,
      healthPort: 0,
      enableForceExitTimer: false,
      signalTarget: new EventEmitter(),
      metrics: matchMetrics,
      createWorkerFn: (wDeps) =>
        createMatchingWorker({
          ...wDeps,
          gateway,
          providerBudgetCoordinator: null,
        }),
    });
    const matchingStartupMs = Math.round((performance.now() - matchBootStart) * 100) / 100;

    const ingestionEnv = validateEnv({
      ...baseRawEnv,
      INGESTION_WORKER_ENABLED: 'true',
      INGESTION_WORKER_POLL_INTERVAL_MS: '600000',
    });
    const ingestBootStart = performance.now();
    const ingestionBoot = await bootstrapIngestionWorker({
      env: ingestionEnv,
      db: ingestionDb,
      healthPort: 0,
      enableForceExitTimer: false,
      signalTarget: new EventEmitter(),
      metrics: ingestMetrics,
    });
    const ingestionStartupMs = Math.round((performance.now() - ingestBootStart) * 100) / 100;

    try {
      const apiBase = `http://127.0.0.1:${api.port}`;

      // Verify /health & /ready across API + both worker probe servers
      expect((await fetch(`${apiBase}/api/v1/health`)).status).toBe(200);
      expect((await fetch(`${apiBase}/api/v1/ready`)).status).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${matchingBoot.probeServer!.port}/ready`)).status,
      ).toBe(200);
      expect(
        (await fetch(`http://127.0.0.1:${ingestionBoot.probeServer!.port}/ready`)).status,
      ).toBe(200);

      // Step 1-3: Registration, login, /me, logout invalidation, re-login
      const aliceEmail = `${makeTag('alice')}@example.com`;
      const bobEmail = `${makeTag('bob')}@example.com`;
      const password = 'StagingUserPass!123';

      const regAlice = await fetch(`${apiBase}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: FRONTEND_ORIGIN },
        body: JSON.stringify({ email: aliceEmail, password, fullName: 'Alice Staging' }),
      });
      expect(regAlice.status).toBe(201);
      const regAliceJson = (await regAlice.json()) as { data: { user: { id: string } } };
      userIds.push(regAliceJson.data.user.id);
      const aliceCookie0 = (regAlice.headers.get('set-cookie') ?? '').split(';')[0]!;

      const regBob = await fetch(`${apiBase}/api/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: FRONTEND_ORIGIN },
        body: JSON.stringify({ email: bobEmail, password, fullName: 'Bob Staging' }),
      });
      expect(regBob.status).toBe(201);
      const regBobJson = (await regBob.json()) as { data: { user: { id: string } } };
      userIds.push(regBobJson.data.user.id);
      const bobCookie = (regBob.headers.get('set-cookie') ?? '').split(';')[0]!;

      const meBeforeLogout = await fetch(`${apiBase}/api/v1/auth/me`, {
        headers: { Cookie: aliceCookie0 },
      });
      expect(meBeforeLogout.status).toBe(200);

      const logoutRes = await fetch(`${apiBase}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { Origin: FRONTEND_ORIGIN, Cookie: aliceCookie0 },
      });
      expect(logoutRes.status).toBe(200);
      const clearedCookie = (logoutRes.headers.get('set-cookie') ?? '').split(';')[0]!;
      expect(clearedCookie).toBe('aos_token=');
      const meAfterLogout = await fetch(`${apiBase}/api/v1/auth/me`, {
        headers: { Cookie: clearedCookie },
      });
      expect(meAfterLogout.status).toBe(401);

      const loginAlice = await fetch(`${apiBase}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: FRONTEND_ORIGIN },
        body: JSON.stringify({ email: aliceEmail, password }),
      });
      expect(loginAlice.status).toBe(200);
      const aliceCookie = (loginAlice.headers.get('set-cookie') ?? '').split(';')[0]!;

      // Step 4 (User without CV): Bob browses opportunities cleanly with null matchSummary
      const bobBrowse = await fetch(
        `${apiBase}/api/v1/opportunities?search=${encodeURIComponent('M4.7 Distributed')}&limit=5`,
        { headers: { Cookie: bobCookie } },
      );
      expect(bobBrowse.status).toBe(200);
      const bobBrowseJson = (await bobBrowse.json()) as {
        data: { items: Array<{ id: string; matchSummary: unknown }> };
      };
      expect(bobBrowseJson.data.items.length).toBeGreaterThanOrEqual(4);
      for (const item of bobBrowseJson.data.items) {
        expect(item.matchSummary).toBeNull();
      }

      // Step 4-6 (CV upload -> PDF extraction -> AI extraction -> persisted profile)
      const cvPdf = createSimplePdfBuffer([
        'Alice Staging',
        'Distributed TypeScript & PostgreSQL Engineer',
        'Skills: TypeScript, PostgreSQL',
      ]);
      const form = new FormData();
      form.append(
        'cv',
        new Blob([new Uint8Array(cvPdf)], { type: 'application/pdf' }),
        'staging-fixture.pdf',
      );
      const uploadRes = await fetch(`${apiBase}/api/v1/profile/cv`, {
        method: 'POST',
        headers: { Origin: FRONTEND_ORIGIN, Cookie: aliceCookie },
        body: form,
      });
      expect(uploadRes.status).toBe(201);

      const profileRes = await fetch(`${apiBase}/api/v1/profile`, {
        headers: { Cookie: aliceCookie },
      });
      expect(profileRes.status).toBe(200);
      const profileJson = (await profileRes.json()) as {
        data: { id: string; fullName: string; contentDigest: string };
      };
      expect(profileJson.data.fullName).toBe('Alice Staging');
      expect(profileJson.data.contentDigest).toBeTruthy();

      // Verify Bob cannot read Alice's profile
      const bobProfileRes = await fetch(`${apiBase}/api/v1/profile`, {
        headers: { Cookie: bobCookie },
      });
      expect(bobProfileRes.status).toBe(404);

      // Step 7-8: Preference updates (null, empty array, tri-state false) + digest & fanout verification
      const prefRes = await fetch(`${apiBase}/api/v1/profile/preferences`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: FRONTEND_ORIGIN,
          Cookie: aliceCookie,
        },
        body: JSON.stringify({
          preferredCategories: ['INTERNSHIP', 'FELLOWSHIP'],
          preferredWorkModes: [],
          preferredCountryCodes: ['DE'],
          willingToRelocate: false,
          currentDegreeLevel: 'BACHELORS',
          targetGraduationYear: null,
        }),
      });
      expect(prefRes.status).toBe(200);
      const prefJson = (await prefRes.json()) as {
        data: {
          digestChanged: boolean;
          contentDigest: string;
          preference: {
            preferredWorkModes: string[];
            willingToRelocate: boolean | null;
            targetGraduationYear: number | null;
          };
        };
      };
      expect(prefJson.data.preference.preferredWorkModes).toEqual([]);
      expect(prefJson.data.preference.willingToRelocate).toBe(false);
      expect(prefJson.data.preference.targetGraduationYear).toBeNull();
      expect(prefJson.data.digestChanged).toBe(true);

      const pendingFanout = await testDb.matchFanoutRequest.findMany({
        where: { profileId: profileJson.data.id, status: 'PENDING' },
      });
      expect(pendingFanout.length).toBeGreaterThanOrEqual(1);

      // Step 9-10: Opportunity search, filter, deadline sort, pagination & detail provenance
      const filteredOpp = await fetch(
        `${apiBase}/api/v1/opportunities?category=INTERNSHIP&workMode=HYBRID&countryCode=DE&sortBy=deadline&page=1&limit=2&search=${encodeURIComponent('M4.7 Distributed')}`,
        { headers: { Cookie: aliceCookie } },
      );
      expect(filteredOpp.status).toBe(200);
      const filteredJson = (await filteredOpp.json()) as {
        data: { items: Array<{ id: string; applicationUrl: string | null }> };
      };
      expect(filteredJson.data.items).toHaveLength(1);
      expect(filteredJson.data.items[0]!.id).toBe(createdOpps[1]!.id);
      expect(filteredJson.data.items[0]!.applicationUrl).toMatch(/^https:\/\//);

      const detailOpp = await fetch(
        `${apiBase}/api/v1/opportunities/${createdOpps[1]!.id}`,
        { headers: { Cookie: aliceCookie } },
      );
      expect(detailOpp.status).toBe(200);

      // Step 11-13: Single recompute, batch recompute, evidence, and dashboard status
      const singleStart = performance.now();
      const recomputeSingle = await fetch(
        `${apiBase}/api/v1/matches/${createdOpps[1]!.id}/recompute`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: FRONTEND_ORIGIN,
            Cookie: aliceCookie,
          },
          body: JSON.stringify({}),
        },
      );
      const singleRecomputeMs = Math.round((performance.now() - singleStart) * 100) / 100;
      expect(recomputeSingle.status).toBe(200);

      const batchStart = performance.now();
      const batchRes = await fetch(`${apiBase}/api/v1/matches/recompute`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: FRONTEND_ORIGIN,
          Cookie: aliceCookie,
        },
        body: JSON.stringify({
          opportunityIds: createdOpps.slice(2, 4).map((o) => o.id),
        }),
      });
      const batchMs = Math.round((performance.now() - batchStart) * 100) / 100;
      expect(batchRes.status).toBe(200);

      const matchDetailRes = await fetch(
        `${apiBase}/api/v1/matches/${createdOpps[1]!.id}`,
        { headers: { Cookie: aliceCookie } },
      );
      expect(matchDetailRes.status).toBe(200);
      const matchDetailJson = (await matchDetailRes.json()) as {
        data: { freshnessStatus: string; overallScore: number; verifiedEvidence: unknown };
      };
      expect(matchDetailJson.data.freshnessStatus).toBe('CURRENT');
      expect(matchDetailJson.data.overallScore).toBeGreaterThan(0);

      // Bob cannot read Alice's match record (GET returns 404 MATCH_NOT_FOUND)
      const bobMatchRes = await fetch(
        `${apiBase}/api/v1/matches/${createdOpps[1]!.id}`,
        { headers: { Cookie: bobCookie } },
      );
      expect(bobMatchRes.status).toBe(404);

      // Step 14: Stale detection on preference update -> matching worker recalculates back to CURRENT
      const prefUpdate2 = await fetch(`${apiBase}/api/v1/profile/preferences`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Origin: FRONTEND_ORIGIN,
          Cookie: aliceCookie,
        },
        body: JSON.stringify({ willingToRelocate: null }),
      });
      expect(prefUpdate2.status).toBe(200);

      const statusStale = await fetch(`${apiBase}/api/v1/matches/status`, {
        headers: { Cookie: aliceCookie },
      });
      expect(statusStale.status).toBe(200);
      const statusStaleJson = (await statusStale.json()) as {
        data: { matchCounts: { stale: number }; queue: { pendingFanoutCount: number } };
      };
      expect(statusStaleJson.data.matchCounts.stale).toBeGreaterThanOrEqual(3);
      expect(statusStaleJson.data.queue.pendingFanoutCount).toBeGreaterThanOrEqual(1);

      // Trigger Matching Worker cycle to drain pending fanout -> evaluate & persist CURRENT match
      const workerStart = performance.now();
      const cycleOut = await matchingBoot.worker!.runCycle(new Date());
      const workerCycleMs = Math.round((performance.now() - workerStart) * 100) / 100;
      expect(cycleOut.fanoutChunksProcessed).toBeGreaterThanOrEqual(1);

      // Step 15: Deadline expiry (swept by Ingestion Worker at future time + idempotent re-check)
      const beforeExpiryRow = await testDb.opportunity.findUnique({
        where: { id: createdOpps[0]!.id },
        select: { status: true },
      });
      expect(beforeExpiryRow?.status).toBe('OPEN');

      const futureExpiryNow = new Date(baseNow.getTime() + 24 * 60 * 60 * 1000);
      const ingestStart = performance.now();
      const ingestCycle = await ingestionBoot.worker!.runCycle(futureExpiryNow);
      const ingestionCycleMs = Math.round((performance.now() - ingestStart) * 100) / 100;
      expect(ingestCycle.ranDeadlineSweep).toBe(true);
      expect(ingestCycle.expiredOpportunitiesCount).toBeGreaterThanOrEqual(1);
      expect(ingestMetrics.getSnapshot().ingestion.deadlinesExpiredTotal).toBeGreaterThanOrEqual(1);

      const warmMatchStart = performance.now();
      await matchingBoot.worker!.runCycle(futureExpiryNow);
      const warmMatchCycleMs = Math.round((performance.now() - warmMatchStart) * 100) / 100;

      const secondSweepCount = await expirePassedDeadlines(futureExpiryNow, testDb);
      expect(secondSweepCount).toBe(0);
      const expiredOppRow = await testDb.opportunity.findUnique({
        where: { id: createdOpps[0]!.id },
        select: { status: true },
      });
      expect(expiredOppRow?.status).toBe('EXPIRED');

      // Section 6 Performance Benchmarks against live Express API + real Neon PostgreSQL
      const healthLat = await measureLatencies(10, async () =>
        (await fetch(`${apiBase}/api/v1/health`)).status,
      );
      const readyLat = await measureLatencies(5, async () =>
        (await fetch(`${apiBase}/api/v1/ready`)).status,
      );
      const oppListLat = await measureLatencies(5, async () =>
        (
          await fetch(
            `${apiBase}/api/v1/opportunities?page=1&limit=5&search=${encodeURIComponent('M4.7')}`,
            { headers: { Cookie: aliceCookie } },
          )
        ).status,
      );
      const oppDetailLat = await measureLatencies(5, async () =>
        (
          await fetch(`${apiBase}/api/v1/opportunities/${createdOpps[1]!.id}`, {
            headers: { Cookie: aliceCookie },
          })
        ).status,
      );
      const matchListLat = await measureLatencies(5, async () =>
        (
          await fetch(
            `${apiBase}/api/v1/matches?page=1&limit=5&search=${encodeURIComponent('M4.7')}`,
            { headers: { Cookie: aliceCookie } },
          )
        ).status,
      );
      const matchDetailLat = await measureLatencies(5, async () =>
        (
          await fetch(`${apiBase}/api/v1/matches/${createdOpps[1]!.id}`, {
            headers: { Cookie: aliceCookie },
          })
        ).status,
      );
      const statusLat = await measureLatencies(5, async () =>
        (
          await fetch(`${apiBase}/api/v1/matches/status`, {
            headers: { Cookie: aliceCookie },
          })
        ).status,
      );
      const concurrentLoadLat = await measureConcurrentLatencies(4, 12, async (idx) => {
        const endpoint =
          idx % 3 === 0
            ? `${apiBase}/api/v1/opportunities?page=1&limit=5&search=${encodeURIComponent('M4.7')}`
            : idx % 3 === 1
              ? `${apiBase}/api/v1/matches?page=1&limit=5&search=${encodeURIComponent('M4.7')}`
              : `${apiBase}/api/v1/matches/status`;
        return (await fetch(endpoint, { headers: { Cookie: aliceCookie } })).status;
      });
      expect(concurrentLoadLat.errors).toBe(0);

      // Bounded graceful shutdown timing for all 3 live processes
      const shutdownStart = performance.now();
      await Promise.all([
        ingestionBoot.shutdownCoordinator.initiateShutdown('E2E_COMPLETE'),
        matchingBoot.shutdownCoordinator.initiateShutdown('E2E_COMPLETE'),
        api.shutdownCoordinator.initiateShutdown('E2E_COMPLETE'),
      ]);
      const shutdownMs = Math.round((performance.now() - shutdownStart) * 100) / 100;

      console.log(
        JSON.stringify({
          m47Benchmarks: {
            databaseBranch: identity.branchName,
            databaseEndpoint: identity.endpointId,
            startupMs: {
              api: apiStartupMs,
              matchingWorker: matchingStartupMs,
              ingestionWorker: ingestionStartupMs,
            },
            shutdownMs,
            singleRecomputeMs,
            batchRecompute2Ms: batchMs,
            matchingWorkerCycleMs: workerCycleMs,
            matchingWorkerIdleCycleMs: warmMatchCycleMs,
            ingestionWorkerCycleMs: ingestionCycleMs,
            matchingJobsClaimed: cycleOut.jobsClaimed,
            endpoints: {
              health: healthLat,
              ready: readyLat,
              opportunitiesList: oppListLat,
              opportunityDetail: oppDetailLat,
              matchesList: matchListLat,
              matchDetail: matchDetailLat,
              matchesStatus: statusLat,
              concurrentReadLoad: concurrentLoadLat,
            },
          },
        }),
      );
    } finally {
      ingestionBoot.detachSignals();
      matchingBoot.detachSignals();
      api.detachSignals();
      await Promise.all([
        ingestionBoot.probeServer?.close().catch(() => undefined),
        matchingBoot.probeServer?.close().catch(() => undefined),
        apiDb.$disconnect().catch(() => undefined),
        matchingDb.$disconnect().catch(() => undefined),
        ingestionDb.$disconnect().catch(() => undefined),
      ]);
    }
  }, 420_000);
});
