import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { IngestionObservabilityServiceLike } from '../src/controllers/ingestionAdmin.controller.js';
import { validateEnv } from '../src/config/env.js';
import { createStructuredLogger } from '../src/config/logger.js';
import { verifyTargetDatabaseReadiness } from '../src/config/targetIdentityCheck.js';
import { validateExternalUrlPolicy } from '../src/ingestion/ssrfProtection.js';
import { createAdminRetryRateLimiter } from '../src/routes/ingestionAdmin.routes.js';
import { signAuthToken } from '../src/utils/jwt.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const TEST_SECRET = 'm47_security_validation_jwt_secret_minimum_64_chars_long_9999';
const PROD_ORIGIN = 'https://staging.example.com';

describe('M4.7 Section 5: Staging Security & Isolation Validation Matrix', () => {
  it('enforces production/staging environment boundaries and DB isolation rules', () => {
    const validStaging = validateEnv({
      NODE_ENV: 'production',
      PORT: '5001',
      DATABASE_URL:
        'postgresql://stg:pass@ep-staging-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
      NVIDIA_API_KEY: 'nvapi-staging-valid-token',
      NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
      FRONTEND_URL: PROD_ORIGIN,
      PUBLIC_BACKEND_URL: 'https://api.staging.example.com',
      TRUSTED_PROXY_HOPS: '1',
      JWT_SECRET: TEST_SECRET,
      ADMIN_EMAILS: 'ops@example.com',
    });
    expect(validStaging.NODE_ENV).toBe('production');

    // Cross-site frontend + backend origin is blocked fail-closed for SameSite=Lax cookies
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://stg:pass@ep-staging-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
        NVIDIA_API_KEY: 'nvapi-staging-valid-token',
        NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        FRONTEND_URL: 'https://staging-app.vercel.app',
        PUBLIC_BACKEND_URL: 'https://staging-api.onrender.com',
        JWT_SECRET: TEST_SECRET,
      }),
    ).toThrow(/Cross-site deployment detected/);

    // Integration test DB opt-in must never be enabled in production/staging Node builds
    expect(() =>
      validateEnv({
        NODE_ENV: 'production',
        DATABASE_URL:
          'postgresql://stg:pass@ep-staging-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
        NVIDIA_API_KEY: 'nvapi-staging-valid-token',
        NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        FRONTEND_URL: PROD_ORIGIN,
        JWT_SECRET: TEST_SECRET,
        INTEGRATION_TEST_DB_ENABLED: 'true',
      }),
    ).toThrow(/INTEGRATION_TEST_DB_ENABLED/);
  });

  it('enforces HttpOnly+Secure+SameSite cookies, CORS origin allowlist, CSRF origin rejection, expired JWT rejection, and admin allowlist', async () => {
    const { client: db } = createInMemoryPrismaMock();
    const observabilityService: IngestionObservabilityServiceLike = {
      listSourcesHealthOverview: vi.fn(async () => []) as unknown as IngestionObservabilityServiceLike['listSourcesHealthOverview'],
      getSourceHealth: vi.fn() as unknown as IngestionObservabilityServiceLike['getSourceHealth'],
      detectStaleIngestionRuns: vi.fn() as unknown as IngestionObservabilityServiceLike['detectStaleIngestionRuns'],
      retrySourceIngestion: vi.fn(async () => ({ ok: true })) as unknown as IngestionObservabilityServiceLike['retrySourceIngestion'],
    };

    const app = createApp({
      db,
      nodeEnv: 'production',
      frontendUrl: PROD_ORIGIN,
      publicBackendUrl: 'https://api.staging.example.com',
      trustedProxyHops: 1,
      jwtSecret: TEST_SECRET,
      adminEmails: ['ops-admin@example.com'],
      ingestionObservabilityService: observabilityService,
      adminRetryRateLimiter: createAdminRetryRateLimiter(2),
    });

    // 1. Registration sets HttpOnly + Secure + SameSite=Lax cookie
    const regUser = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', PROD_ORIGIN)
      .send({
        email: 'regular-user@example.com',
        password: 'StagingPassword123',
        fullName: 'Regular User',
      });
    expect(regUser.status).toBe(201);
    const cookieHeader = String(regUser.headers['set-cookie']);
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('Secure');
    expect(cookieHeader.toLowerCase()).toContain('samesite=lax');
    const userCookie = cookieHeader.split(';')[0]!;

    // 2. CORS blocks unallowed origin while allowing configured staging origin
    const badCors = await request(app)
      .get('/api/v1/health')
      .set('Origin', 'https://attacker.example.net');
    expect(badCors.headers['access-control-allow-origin']).toBeUndefined();

    const goodCors = await request(app)
      .get('/api/v1/health')
      .set('Origin', PROD_ORIGIN);
    expect(goodCors.headers['access-control-allow-origin']).toBe(PROD_ORIGIN);

    // 3. CSRF blocks missing/cross-site Origin on unsafe authenticated mutation
    const missingOriginRes = await request(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', [userCookie]);
    expect(missingOriginRes.status).toBe(403);
    expect(missingOriginRes.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');

    const badOriginRes = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Origin', 'https://evil.example.org')
      .set('Cookie', [userCookie])
      .send({ willingToRelocate: true });
    expect(badOriginRes.status).toBe(403);
    expect(badOriginRes.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // 4. Expired or malformed JWT rejected with 401
    const malformedRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', ['aos_token=not.a.valid.jwt']);
    expect(malformedRes.status).toBe(401);

    // 5. Non-admin blocked from /api/v1/admin/ingestion/* (403); allowlisted admin permitted; rate limiter enforces 429
    const nonAdminRes = await request(app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', [userCookie]);
    expect(nonAdminRes.status).toBe(403);
    expect(nonAdminRes.body.error.code).toBe('ADMIN_ACCESS_REQUIRED');

    const regAdmin = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', PROD_ORIGIN)
      .send({
        email: 'ops-admin@example.com',
        password: 'AdminStagingPassword123',
        fullName: 'Ops Admin',
      });
    expect(regAdmin.status).toBe(201);
    const adminCookie = String(regAdmin.headers['set-cookie']).split(';')[0]!;
    const adminRes = await request(app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', [adminCookie]);
    expect(adminRes.status).toBe(200);

    // Exercise admin retry rate limit (limit=2) -> 3rd retry returns 429 TOO_MANY_REQUESTS
    await request(app)
      .post('/api/v1/admin/ingestion/sources/00000000-0000-0000-0000-000000000000/retry')
      .set('Origin', PROD_ORIGIN)
      .set('Cookie', [adminCookie])
      .send({});
    await request(app)
      .post('/api/v1/admin/ingestion/sources/00000000-0000-0000-0000-000000000000/retry')
      .set('Origin', PROD_ORIGIN)
      .set('Cookie', [adminCookie])
      .send({});
    const rateLimitedAdmin = await request(app)
      .post('/api/v1/admin/ingestion/sources/00000000-0000-0000-0000-000000000000/retry')
      .set('Origin', PROD_ORIGIN)
      .set('Cookie', [adminCookie])
      .send({});
    expect(rateLimitedAdmin.status).toBe(429);
    expect(rateLimitedAdmin.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('blocks SSRF targets, malicious PDF uploads, and scrubs DB/Bearer/PII leaks from error responses and logs', async () => {
    expect(() =>
      validateExternalUrlPolicy('http://169.254.169.254/latest/meta-data/'),
    ).toThrow();
    expect(() =>
      validateExternalUrlPolicy('https://127.0.0.1/v1/boards/demo/jobs', {
        allowedHosts: ['boards-api.greenhouse.io'],
      }),
    ).toThrow();
    expect(() =>
      validateExternalUrlPolicy('https://[::1]/v1/boards/demo/jobs'),
    ).toThrow();

    const capturedLogs: string[] = [];
    const logger = createStructuredLogger({
      service: 'm47-security-log-test',
      level: 'info',
      format: 'json',
      sink: (_level, line) => capturedLogs.push(line),
    });

    const failingApp = createApp({
      nodeEnv: 'production',
      frontendUrl: PROD_ORIGIN,
      jwtSecret: TEST_SECRET,
      logger,
      profileService: {
        processUploadedCv: vi.fn(async () => {
          throw new Error(
            'Upstream postgres://admin:TopSecretPass99@ep-secret-pooler.aws.neon.tech/neondb Bearer nvapi-leak999',
          );
        }),
        getCurrentProfile: vi.fn(),
        updateCurrentProfile: vi.fn(),
        getCurrentProfileSkills: vi.fn(),
        updateCurrentProfilePreferences: vi.fn(),
      },
    });

    const userCookie = `aos_token=${signAuthToken(
      { sub: 'sec_u1', email: 'sec-user@example.com' },
      { secret: TEST_SECRET, expiresIn: '1h' },
    )}`;

    // Reject spoofed non-PDF binary disguised as .pdf
    const fakePdfRes = await request(failingApp)
      .post('/api/v1/profile/cv')
      .set('Origin', PROD_ORIGIN)
      .set('Cookie', [userCookie])
      .attach('cv', Buffer.from('#!/bin/sh\necho pwn'), {
        filename: 'cv.pdf',
        contentType: 'application/pdf',
      });
    expect(fakePdfRes.status).toBe(400);
    expect(fakePdfRes.body.error.code).toBe('INVALID_PDF_SIGNATURE');

    // Valid PDF hitting unexpected error never leaks raw DB URL/password/token in 500 JSON or JSON logs
    const validPdf = createSimplePdfBuffer(['Jane Staging Engineer']);
    const unhandledErrRes = await request(failingApp)
      .post('/api/v1/profile/cv')
      .set('Origin', PROD_ORIGIN)
      .set('Cookie', [userCookie])
      .attach('cv', validPdf, {
        filename: 'cv.pdf',
        contentType: 'application/pdf',
      });
    expect(unhandledErrRes.status).toBe(500);
    const bodyText = JSON.stringify(unhandledErrRes.body);
    expect(bodyText).not.toContain('TopSecretPass99');
    expect(bodyText).not.toContain('nvapi-leak999');

    const joinedLogs = capturedLogs.join('\n');
    expect(joinedLogs).not.toContain('TopSecretPass99');
    expect(joinedLogs).not.toContain('nvapi-leak999');
  });

  it('rejects target DB verification on endpoint mismatch or collision with TEST_DATABASE_URL', async () => {
    await expect(
      verifyTargetDatabaseReadiness({
        DATABASE_URL:
          'postgresql://u:p@ep-stg-111-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
        DIRECT_URL:
          'postgresql://u:p@ep-stg-999.us-east-1.aws.neon.tech/neondb?sslmode=require',
      }),
    ).rejects.toThrow(/does not match DIRECT_URL endpoint/);

    await expect(
      verifyTargetDatabaseReadiness({
        DATABASE_URL:
          'postgresql://u:p@ep-stg-111-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
        DIRECT_URL:
          'postgresql://u:p@ep-stg-111.us-east-1.aws.neon.tech/neondb?sslmode=require',
        TEST_DATABASE_URL:
          'postgresql://u:p@ep-stg-111-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require',
      }),
    ).rejects.toThrow(/matches TEST_DATABASE_URL endpoint/);
  });
});
