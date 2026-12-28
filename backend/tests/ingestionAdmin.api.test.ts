import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createSourceIngestionOrchestrator } from '../src/ingestion/orchestrator.js';
import {
  createAdapterRegistry,
  DEFAULT_ADAPTER_REGISTRATIONS,
} from '../src/ingestion/registry/adapterRegistry.js';
import type {
  AdapterFetchResult,
  OpportunitySourceAdapter,
} from '../src/ingestion/types.js';
import type { ProfileServiceLike } from '../src/controllers/profile.controller.js';
import { createAuthService } from '../src/services/auth.service.js';
import { createOrUpdateSourceDefinition } from '../src/services/opportunity.service.js';
import {
  getCurrentProfile,
  getCurrentProfileSkills,
  processUploadedCv,
  updateCurrentProfile,
  updateCurrentProfilePreferences,
} from '../src/services/profile.service.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'test_jwt_secret_for_m3_5_5_admin_ingestion_api_tests_32chars';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeCandidate(externalId: string, title: string) {
  return {
    title,
    organization: 'Admin API Org',
    category: 'INTERNSHIP' as const,
    description: `Verified description for ${title}.`,
    applicationUrl: `https://jobs.example.com/api-test/${externalId}`,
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
    rawPayload: { externalId, rawSecretHint: 'internal-raw-payload-never-exposed' },
  };
}

function createNoopLimiter() {
  return (_req: unknown, _res: unknown, next: () => void) => next();
}

async function registerAndGetCookie(
  app: ReturnType<typeof createApp>,
  email: string,
  fullName: string,
): Promise<string> {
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
  return header.split(';')[0]!;
}

function createAdminTestHarness(options?: {
  adminEmails?: readonly string[];
  fetchImpl?: () => Promise<AdapterFetchResult<{ id: string }>>;
}) {
  const mock = createInMemoryPrismaMock();
  const authService = createAuthService(mock.client, {
    secret: TEST_JWT_SECRET,
    expiresIn: '1h',
  });
  const profileService: ProfileServiceLike = {
    processUploadedCv: (userId, buf) => processUploadedCv(userId, buf, { db: mock.client }),
    getCurrentProfile: (userId) => getCurrentProfile(userId, mock.client),
    updateCurrentProfile: (userId, input) => updateCurrentProfile(userId, input, mock.client),
    getCurrentProfileSkills: (userId) => getCurrentProfileSkills(userId, mock.client),
    updateCurrentProfilePreferences: (userId, input) =>
      updateCurrentProfilePreferences(userId, input, mock.client),
  };

  const ghAdapter: OpportunitySourceAdapter<{ id: string }> = {
    provider: 'GREENHOUSE',
    async fetchPublishedRecords() {
      if (options?.fetchImpl) {
        return options.fetchImpl();
      }
      return {
        items: [{ id: 'admin-gh-1' }],
        completedCompletely: true,
        fetchedCount: 1,
      };
    },
    extractExternalId: (r) => r.id,
    normalizeRecord: (r) => ({
      kind: 'opportunity',
      externalId: r.id,
      input: makeCandidate(r.id, `Admin Retried Role ${r.id}`),
    }),
  };

  const registry = createAdapterRegistry(
    DEFAULT_ADAPTER_REGISTRATIONS.map((reg) =>
      reg.provider === 'GREENHOUSE'
        ? { ...reg, adapter: ghAdapter as OpportunitySourceAdapter<unknown> }
        : reg,
    ),
  );

  const orchestrator = createSourceIngestionOrchestrator({
    db: mock.client,
    registry,
    activeSourceIds: new Set(),
  });

  const app = createApp({
    frontendUrl: FRONTEND_ORIGIN,
    db: mock.client,
    adminEmails: options?.adminEmails ?? ['ops@example.com'],
    authService,
    profileService,
    ingestionOrchestrator: orchestrator,
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '1h',
    authRateLimiter: createNoopLimiter(),
    registerRateLimiter: createNoopLimiter(),
    loginRateLimiter: createNoopLimiter(),
    cvUploadRateLimiter: createNoopLimiter(),
    adminRetryRateLimiter: createNoopLimiter(),
  });

  return { app, mock, orchestrator };
}

describe('M3.5.5 — Ingestion Operations API (/api/v1/admin/ingestion)', () => {
  it('1-2. rejects unauthenticated requests (401) and denies ordinary authenticated users (403, including empty default allowlist)', async () => {
    const { app, mock } = createAdminTestHarness({ adminEmails: ['ops@example.com'] });
    const src = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-authz-test',
        name: 'Authz Test GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'authz-board' },
      },
      mock.client,
    );

    // Unauthenticated GET & POST -> 401; Bearer header alone is also rejected (cookie-only auth)
    const unauthHealth = await request(app).get('/api/v1/admin/ingestion/sources');
    expect(unauthHealth.status).toBe(401);
    expect(unauthHealth.body.error.code).toBe('UNAUTHORIZED');

    const bearerOnlyRes = await request(app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Authorization', 'Bearer some.fake.token');
    expect(bearerOnlyRes.status).toBe(401);

    const unauthRetry = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${src.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(unauthRetry.status).toBe(401);

    // Registered ordinary user -> 403 ADMIN_ACCESS_REQUIRED on all endpoints
    const userCookie = await registerAndGetCookie(app, 'student@example.com', 'Ordinary User');

    const userOverview = await request(app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', userCookie);
    expect(userOverview.status).toBe(403);
    expect(userOverview.body.error.code).toBe('ADMIN_ACCESS_REQUIRED');

    const userSourceHealth = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${src.id}/health`)
      .set('Cookie', userCookie);
    expect(userSourceHealth.status).toBe(403);

    const userRuns = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${src.id}/runs`)
      .set('Cookie', userCookie);
    expect(userRuns.status).toBe(403);

    const userStale = await request(app)
      .get('/api/v1/admin/ingestion/stale-runs')
      .set('Cookie', userCookie);
    expect(userStale.status).toBe(403);

    const userRetry = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${src.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', userCookie)
      .send({});
    expect(userRetry.status).toBe(403);
    expect(userRetry.body.error.code).toBe('ADMIN_ACCESS_REQUIRED');

    // Empty allowlist denies everyone by default (fail-closed)
    const emptyAllowlistHarness = createAdminTestHarness({ adminEmails: [] });
    const anotherCookie = await registerAndGetCookie(
      emptyAllowlistHarness.app,
      'ops@example.com',
      'Not Listed When Empty',
    );
    const deniedEmpty = await request(emptyAllowlistHarness.app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', anotherCookie);
    expect(deniedEmpty.status).toBe(403);
  });

  it('3-4 & 13. allows authorized operators to inspect paginated/filtered source health without exposing config or raw payloads', async () => {
    const { app, mock } = createAdminTestHarness({ adminEmails: ['OPS@Example.com'] });
    const adminCookie = await registerAndGetCookie(app, 'ops@example.com', 'Ingestion Admin');

    for (let i = 1; i <= 4; i += 1) {
      const src = await createOrUpdateSourceDefinition(
        {
          sourceKey: `gh-admin-src-${i}`,
          name: `Admin Source ${i}`,
          provider: 'GREENHOUSE',
          enabled: i <= 3,
          config: { boardSlug: `secret-board-slug-${i}` },
        },
        mock.client,
      );
      await mock.client.ingestionRun.create({
        data: {
          sourceId: src.id,
          startedAt: new Date(Date.now() - i * 600_000),
          finishedAt: new Date(Date.now() - i * 500_000),
          status: i === 2 ? 'FAILED' : 'SUCCESS',
          completedCompletely: i !== 2,
          fetchedCount: 3,
          createdCount: i === 2 ? 0 : 3,
          errorCode: i === 2 ? 'PROVIDER_HTTP_ERROR' : null,
          errorSummary: i === 2 ? 'HTTP 502 with Bearer superSecret999' : null,
        },
      });
    }

    const overviewRes = await request(app)
      .get('/api/v1/admin/ingestion/sources?enabled=true&page=1&limit=2')
      .set('Cookie', adminCookie);

    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.success).toBe(true);
    expect(overviewRes.body.data.total).toBe(3);
    expect(overviewRes.body.data.totalPages).toBe(2);
    expect(overviewRes.body.data.items).toHaveLength(2);

    const overviewText = JSON.stringify(overviewRes.body);
    expect(overviewText).not.toContain('secret-board-slug');
    expect(overviewText).not.toContain('superSecret999');

    // Invalid boolean query rejected
    const badQuery = await request(app)
      .get('/api/v1/admin/ingestion/sources?enabled=invalid')
      .set('Cookie', adminCookie);
    expect(badQuery.status).toBe(400);
    expect(badQuery.body.error.code).toBe('VALIDATION_ERROR');

    // Single source health
    const secondSource = mock.getSources().find((s) => s.sourceKey === 'gh-admin-src-2')!;
    const singleHealth = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${secondSource.id}/health`)
      .set('Cookie', adminCookie);

    expect(singleHealth.status).toBe(200);
    expect(singleHealth.body.data.sourceId).toBe(secondSource.id);
    expect(singleHealth.body.data.consecutiveFailedRuns).toBe(1);
    expect(singleHealth.body.data.lastErrorSummary).toContain('[REDACTED]');
    expect(JSON.stringify(singleHealth.body)).not.toContain('secret-board-slug-2');

    const missingHealth = await request(app)
      .get('/api/v1/admin/ingestion/sources/nonexistent-id/health')
      .set('Cookie', adminCookie);
    expect(missingHealth.status).toBe(404);
  });

  it('5-7. exposes paginated/filtered run history, blocks cross-source run lookups, and keeps stale-run listing strictly read-only', async () => {
    const { app, mock } = createAdminTestHarness();
    const adminCookie = await registerAndGetCookie(app, 'ops@example.com', 'Ingestion Admin');

    const srcA = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-runs-a',
        name: 'Runs Source A',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'runs-a' },
      },
      mock.client,
    );
    const srcB = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'lever-runs-b',
        name: 'Runs Source B',
        provider: 'LEVER',
        enabled: true,
        config: { siteSlug: 'runs-b' },
      },
      mock.client,
    );

    const runA1 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcA.id,
        startedAt: new Date(Date.now() - 4 * 3_600_000),
        finishedAt: new Date(Date.now() - 4 * 3_600_000 + 200),
        status: 'SUCCESS',
        completedCompletely: true,
      },
    });
    const runA2 = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcA.id,
        startedAt: new Date(Date.now() - 2 * 3_600_000),
        finishedAt: new Date(Date.now() - 2 * 3_600_000 + 150),
        status: 'PARTIAL',
        completedCompletely: false,
      },
    });
    const staleRunB = await mock.client.ingestionRun.create({
      data: {
        sourceId: srcB.id,
        startedAt: new Date(Date.now() - 90 * 60_000),
        status: 'RUNNING',
        completedCompletely: false,
      },
    });

    const runsPage = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${srcA.id}/runs?status=PARTIAL&page=1&limit=5`)
      .set('Cookie', adminCookie);
    expect(runsPage.status).toBe(200);
    expect(runsPage.body.data.total).toBe(1);
    expect(runsPage.body.data.items[0].id).toBe(runA2.id);

    const ownRun = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${srcA.id}/runs/${runA1.id}`)
      .set('Cookie', adminCookie);
    expect(ownRun.status).toBe(200);
    expect(ownRun.body.data.id).toBe(runA1.id);

    // Cross-source lookup rejected with 404
    const crossRun = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${srcA.id}/runs/${staleRunB.id}`)
      .set('Cookie', adminCookie);
    expect(crossRun.status).toBe(404);
    expect(crossRun.body.error.code).toBe('INGESTION_RUN_NOT_FOUND');

    // Stale-run detection remains read-only
    const runsBefore = mock.getIngestionRuns();
    const staleRes = await request(app)
      .get(`/api/v1/admin/ingestion/stale-runs?staleThresholdMinutes=30&sourceId=${srcB.id}`)
      .set('Cookie', adminCookie);
    expect(staleRes.status).toBe(200);
    expect(staleRes.body.data.totalStaleCount).toBe(1);
    expect(staleRes.body.data.staleRuns[0].runId).toBe(staleRunB.id);
    expect(staleRes.body.data.staleRuns[0].status).toBe('RUNNING');
    expect(mock.getIngestionRuns()).toEqual(runsBefore);
  });

  it('8-12. enforces CSRF on retry, handles FAILED/PARTIAL retries, rejects disabled/SUCCESS/concurrent retries, and checks error safety', async () => {
    let mode: 'fail' | 'ok' | 'slow' = 'ok';
    const slowGate = createDeferred<void>();

    const { app, mock } = createAdminTestHarness({
      fetchImpl: async () => {
        if (mode === 'fail') {
          throw new Error(
            'Upstream fail Bearer secretTokenXYZ at https://admin:pw@api.example.com/jobs',
          );
        }
        if (mode === 'slow') {
          await slowGate.promise;
        }
        return {
          items: [{ id: 'retried-1' }],
          completedCompletely: true,
          fetchedCount: 1,
        };
      },
    });
    const adminCookie = await registerAndGetCookie(app, 'ops@example.com', 'Ingestion Admin');

    const activeSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-retry-api',
        name: 'Retry API GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'retry-api-board' },
      },
      mock.client,
    );
    const disabledSrc = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-disabled-api',
        name: 'Disabled API GH',
        provider: 'GREENHOUSE',
        enabled: false,
        config: { boardSlug: 'disabled-api-board' },
      },
      mock.client,
    );

    const failedRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: activeSrc.id,
        startedAt: new Date('2026-12-15T10:00:00.000Z'),
        finishedAt: new Date('2026-12-15T10:00:01.000Z'),
        status: 'FAILED',
        completedCompletely: false,
      },
    });
    await mock.client.ingestionRun.create({
      data: {
        sourceId: disabledSrc.id,
        status: 'FAILED',
        completedCompletely: false,
      },
    });

    // CSRF: missing Origin/Referer rejected for cookie-authenticated POST
    const missingOriginRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Cookie', adminCookie)
      .send({});
    expect(missingOriginRes.status).toBe(403);
    expect(missingOriginRes.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');

    // CSRF: cross-site Origin rejected
    const badOriginRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', 'https://attacker.example')
      .set('Cookie', adminCookie)
      .send({});
    expect(badOriginRes.status).toBe(403);
    expect(badOriginRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Retry while provider fails -> returns sanitized error without stack trace or secrets
    mode = 'fail';
    const failRetryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ runId: failedRun.id });
    expect(failRetryRes.status).toBe(200);
    expect(failRetryRes.body.data.outcome.status).toBe('FAILED');
    const serializedFail = JSON.stringify(failRetryRes.body);
    expect(serializedFail).not.toContain('secretTokenXYZ');
    expect(serializedFail).not.toContain(':pw@');
    expect(serializedFail).not.toContain('stack');
    expect(failRetryRes.body.data.outcome.errorMessage).toContain('[REDACTED]');

    // Retrying PARTIAL run succeeds
    const partialRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: activeSrc.id,
        startedAt: new Date('2026-12-15T11:00:00.000Z'),
        finishedAt: new Date('2026-12-15T11:00:01.000Z'),
        status: 'PARTIAL',
        completedCompletely: false,
      },
    });
    mode = 'ok';
    const okRetryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ runId: partialRun.id });
    expect(okRetryRes.status).toBe(200);
    expect(okRetryRes.body.data.previousStatus).toBe('PARTIAL');
    expect(okRetryRes.body.data.outcome.status).toBe('SUCCESS');
    expect(mock.getOpportunities()).toHaveLength(1);

    // Retrying latest SUCCESS run rejected by default (400)
    const successRetryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie);
    expect(successRetryRes.status).toBe(400);
    expect(successRetryRes.body.error.code).toBe('RETRY_NOT_ALLOWED_FOR_SUCCESS_RUN');

    // Retrying disabled source rejected (400)
    const disabledRetryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${disabledSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({});
    expect(disabledRetryRes.status).toBe(400);
    expect(disabledRetryRes.body.error.code).toBe('SOURCE_DISABLED');

    // Concurrent retry rejected with 409 CONFLICT
    const partialRun2 = await mock.client.ingestionRun.create({
      data: {
        sourceId: activeSrc.id,
        startedAt: new Date('2026-12-15T12:00:00.000Z'),
        finishedAt: new Date('2026-12-15T12:00:01.000Z'),
        status: 'PARTIAL',
        completedCompletely: false,
      },
    });
    mode = 'slow';
    const slowRetryPromise = request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ runId: partialRun2.id })
      .then((res) => res);

    await new Promise((resolve) => setTimeout(resolve, 15));

    const conflictRetryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${activeSrc.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ runId: partialRun2.id });
    expect(conflictRetryRes.status).toBe(409);
    expect(conflictRetryRes.body.error.code).toBe('SOURCE_INGESTION_IN_PROGRESS');

    slowGate.resolve();
    const settledSlow = await slowRetryPromise;
    expect(settledSlow.status).toBe(200);
  });

  it('14-15. hides internal error details on unexpected exceptions and leaves ordinary profile APIs working normally', async () => {
    const { app, mock } = createAdminTestHarness();
    const adminCookie = await registerAndGetCookie(app, 'ops@example.com', 'Admin Op');
    const studentCookie = await registerAndGetCookie(app, 'student@example.com', 'Student User');

    // Student continues using /api/v1/profile normally while denied /admin/ingestion
    const noProfileYet = await request(app)
      .get('/api/v1/profile')
      .set('Cookie', studentCookie);
    expect(noProfileYet.status).toBe(404);
    expect(noProfileYet.body.error.code).toBe('PROFILE_NOT_FOUND');

    const deniedAdmin = await request(app)
      .get('/api/v1/admin/ingestion/stale-runs')
      .set('Cookie', studentCookie);
    expect(deniedAdmin.status).toBe(403);

    // Unexpected internal error never exposes stack trace or sensitive DB string
    const throwingApp = createApp({
      frontendUrl: FRONTEND_ORIGIN,
      db: mock.client,
      adminEmails: ['ops@example.com'],
      authService: createAuthService(mock.client, { secret: TEST_JWT_SECRET }),
      jwtSecret: TEST_JWT_SECRET,
      ingestionObservabilityService: {
        async getSourceHealth() {
          throw new Error('Unexpected failure with postgres://secret:pass@db.internal');
        },
        async listSourcesHealthOverview() {
          throw new Error('Unexpected failure with Bearer topSecretInternal');
        },
        async detectStaleIngestionRuns() {
          throw new Error('Unexpected stale query failure');
        },
        async retrySourceIngestion() {
          throw new Error('Unexpected retry failure');
        },
      },
      adminRetryRateLimiter: createNoopLimiter(),
    });

    const errRes = await request(throwingApp)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', adminCookie);
    expect(errRes.status).toBe(500);
    expect(errRes.body).toEqual({
      success: false,
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal server error occurred.',
      },
    });
    expect(JSON.stringify(errRes.body)).not.toContain('topSecretInternal');
    expect(JSON.stringify(errRes.body)).not.toContain('stack');
  });

  it('16. enforces admin authz, CSRF, active-lease protection, and safe history-preserving crash recovery on /recovery and /recover', async () => {
    const { app, mock } = createAdminTestHarness();
    const adminCookie = await registerAndGetCookie(app, 'ops@example.com', 'Admin Op');
    const studentCookie = await registerAndGetCookie(app, 'student@example.com', 'Student User');

    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'gh-admin-recover',
        name: 'Admin Recover GH',
        provider: 'GREENHOUSE',
        enabled: true,
        config: { boardSlug: 'admin-recover-gh' },
      },
      mock.client,
    );

    const activeRun = await mock.client.ingestionRun.create({
      data: {
        sourceId: source.id,
        startedAt: new Date(Date.now() - 45 * 60_000),
        status: 'RUNNING',
        completedCompletely: false,
        leaseOwnerId: 'worker:active:99',
        leaseToken: 'secret-fence-token-never-exposed',
        lastHeartbeatAt: new Date(),
        leaseExpiresAt: new Date(Date.now() + 120_000),
      },
    });

    // Student cannot inspect recovery eligibility or trigger recovery
    const studentInspect = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${source.id}/recovery`)
      .set('Cookie', studentCookie);
    expect(studentInspect.status).toBe(403);

    const studentRecover = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/recover`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', studentCookie)
      .send({});
    expect(studentRecover.status).toBe(403);

    // CSRF origin check enforced on recovery mutation
    const badOriginRecover = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/recover`)
      .set('Origin', 'https://evil.example.com')
      .set('Cookie', adminCookie)
      .send({});
    expect(badOriginRecover.status).toBe(403);

    // Inspect recovery shows ACTIVE_LEASE (not eligible) and never leaks leaseToken
    const inspectActive = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${source.id}/recovery`)
      .set('Cookie', adminCookie);
    expect(inspectActive.status).toBe(200);
    expect(inspectActive.body.data.canRecover).toBe(false);
    expect(inspectActive.body.data.activeExecutions).toHaveLength(1);
    expect(inspectActive.body.data.activeExecutions[0].executionState).toBe('ACTIVE_LEASE');
    expect(JSON.stringify(inspectActive.body)).not.toContain('secret-fence-token-never-exposed');

    // Recover rejects active lease (409 RUN_LEASE_STILL_ACTIVE)
    const activeRecoverRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/recover`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({});
    expect(activeRecoverRes.status).toBe(409);
    expect(activeRecoverRes.body.error.code).toBe('RUN_LEASE_STILL_ACTIVE');

    // Expire lease -> inspect reports EXPIRED_LEASE -> recover transitions safely & preserves row
    await mock.client.ingestionRun.update({
      where: { id: activeRun.id },
      data: { leaseExpiresAt: new Date(Date.now() - 5_000) },
    });

    const inspectExpired = await request(app)
      .get(`/api/v1/admin/ingestion/sources/${source.id}/recovery`)
      .set('Cookie', adminCookie);
    expect(inspectExpired.status).toBe(200);
    expect(inspectExpired.body.data.canRecover).toBe(true);
    expect(inspectExpired.body.data.abandonedExecutions[0].executionState).toBe('EXPIRED_LEASE');

    const recoveredRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/recover`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ reason: 'Operator manual crash recovery' });
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.body.data.recoveredCount).toBe(1);
    expect(recoveredRes.body.data.recoveredRuns[0].id).toBe(activeRun.id);
    expect(recoveredRes.body.data.recoveredRuns[0].status).toBe('FAILED');
    expect(recoveredRes.body.data.recoveredRuns[0].errorCode).toBe('EXECUTION_LEASE_EXPIRED');
    expect(JSON.stringify(recoveredRes.body)).not.toContain('secret-fence-token-never-exposed');

    // Subsequent retry now succeeds cleanly!
    const retryAfterRecovery = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/retry`)
      .set('Origin', FRONTEND_ORIGIN)
      .set('Cookie', adminCookie)
      .send({ runId: activeRun.id });
    expect(retryAfterRecovery.status).toBe(200);
    expect(retryAfterRecovery.body.data.outcome.status).toBe('SUCCESS');
    expect(mock.getIngestionRuns()).toHaveLength(2);
  });
});
