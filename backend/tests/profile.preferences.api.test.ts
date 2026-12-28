import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuthService } from '../src/services/auth.service.js';
import { saveExtractedProfile } from '../src/services/profile.service.js';
import { computeProfileContentDigest } from '../src/utils/matchingDigests.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const FRONTEND_ORIGIN = 'http://localhost:3000';
const TEST_JWT_SECRET = 'test_jwt_secret_for_m4_5_preferences_api_tests_min_32';

function createPreferencesHarness(options: { prefRateLimitMax?: number } = {}) {
  const mock = createInMemoryPrismaMock();
  const authService = createAuthService(mock.client, {
    secret: TEST_JWT_SECRET,
    expiresIn: '1h',
  });

  let hits = 0;
  const prefLimiter =
    options.prefRateLimitMax !== undefined
      ? (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => void } }, next: () => void) => {
          hits += 1;
          if (hits > options.prefRateLimitMax!) {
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
    jwtSecret: TEST_JWT_SECRET,
    authRateLimiter: (_req, _res, next) => next(),
    profilePreferencesRateLimiter: prefLimiter as never,
  });

  return { app, mock };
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

async function seedUserProfile(
  mock: ReturnType<typeof createInMemoryPrismaMock>,
  userId: string,
  email: string,
) {
  return saveExtractedProfile(
    userId,
    {
      fullName: 'Pref User',
      email,
      phone: null,
      location: 'Bengaluru, India',
      headline: 'CS Student',
      summary: 'Distributed systems builder.',
      profileLinks: [],
      educations: [],
      skills: [{ name: 'TypeScript', category: 'Language', evidenceType: 'demonstrated' }],
      projects: [],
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
}

describe('M4.5 Transactional Profile Preferences Mutation API', () => {
  it('enforces auth, CSRF protection, strict validation, and PROFILE_NOT_FOUND before profile exists', async () => {
    const { app } = createPreferencesHarness();

    const unauth = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['INTERNSHIP'] });
    expect(unauth.status).toBe(401);

    const user = await registerUser(app, 'nopref@example.com', 'No Pref');

    // Cross-origin CSRF rejected
    const badCsrf = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', 'https://evil.example.com')
      .send({ preferredCategories: ['INTERNSHIP'] });
    expect(badCsrf.status).toBe(403);

    // Empty body rejected
    const emptyBody = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({});
    expect(emptyBody.status).toBe(400);

    // Unknown field rejected strictly
    const unknownField = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['INTERNSHIP'], profileId: 'spoof' });
    expect(unknownField.status).toBe(400);

    // Invalid country/year/degree rejected
    const invalidFields = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ citizenshipCountryCode: 'INDIA', targetGraduationYear: 1995 });
    expect(invalidFields.status).toBe(400);

    // Profile missing -> 404
    const noProfile = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['INTERNSHIP'] });
    expect(noProfile.status).toBe(404);
    expect(noProfile.body.error.code).toBe('PROFILE_NOT_FOUND');
  });

  it('persists all 9 preference fields with explicit PATCH omitted/null/false/empty-array semantics and updates Profile.contentDigest transactionally', async () => {
    const { app, mock } = createPreferencesHarness();
    const user = await registerUser(app, 'prefs@example.com', 'Prefs User');
    const initialProfile = await seedUserProfile(mock, user.userId, 'prefs@example.com');
    const initialDigest = initialProfile.contentDigest;

    // 1. Initial full PATCH including willingToRelocate: false
    const patch1 = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        preferredCategories: ['INTERNSHIP', 'FELLOWSHIP'],
        preferredWorkModes: ['REMOTE', 'HYBRID'],
        preferredCountryCodes: ['de', 'global', 'DE'],
        preferredLocations: ['Berlin', ' berlin ', 'Zurich'],
        willingToRelocate: false,
        currentDegreeLevel: 'BACHELORS',
        targetGraduationYear: 2027,
        citizenshipCountryCode: 'in',
        workAuthorizationCountries: ['in', 'de'],
      });

    expect(patch1.status).toBe(200);
    expect(patch1.body.data.digestChanged).toBe(true);
    expect(patch1.body.data.contentDigest).not.toBe(initialDigest);
    expect(patch1.body.data.preference).toMatchObject({
      preferredCategories: ['INTERNSHIP', 'FELLOWSHIP'],
      preferredWorkModes: ['REMOTE', 'HYBRID'],
      preferredCountryCodes: ['DE', 'GLOBAL'],
      preferredLocations: ['Berlin', 'Zurich'],
      willingToRelocate: false,
      currentDegreeLevel: 'BACHELORS',
      targetGraduationYear: 2027,
      citizenshipCountryCode: 'IN',
      workAuthorizationCountries: ['IN', 'DE'],
    });

    // Verify stored Profile.contentDigest matches computeProfileContentDigest(persisted)
    const afterProfile1 = await request(app).get('/api/v1/profile').set('Cookie', user.cookie);
    expect(afterProfile1.status).toBe(200);
    expect(afterProfile1.body.data.contentDigest).toBe(
      computeProfileContentDigest(afterProfile1.body.data),
    );

    // 2. Partial PATCH updates only preferredCountryCodes; preserves all omitted fields including false
    const patch2 = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        preferredCountryCodes: ['US', 'CA'],
      });
    expect(patch2.status).toBe(200);
    expect(patch2.body.data.digestChanged).toBe(true);
    expect(patch2.body.data.preference).toMatchObject({
      preferredCategories: ['INTERNSHIP', 'FELLOWSHIP'],
      preferredCountryCodes: ['US', 'CA'],
      willingToRelocate: false,
      currentDegreeLevel: 'BACHELORS',
      targetGraduationYear: 2027,
      citizenshipCountryCode: 'IN',
    });

    // 3. Explicit null and empty array clear only specified fields
    const patch3 = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({
        preferredCategories: [],
        willingToRelocate: null,
        currentDegreeLevel: null,
        targetGraduationYear: null,
        citizenshipCountryCode: null,
      });
    expect(patch3.status).toBe(200);
    expect(patch3.body.data.preference).toMatchObject({
      preferredCategories: [],
      preferredCountryCodes: ['US', 'CA'],
      willingToRelocate: null,
      currentDegreeLevel: null,
      targetGraduationYear: null,
      citizenshipCountryCode: null,
    });
  });

  it('rolls back preference writes cleanly if digest sync/fanout enqueue fails inside the transaction and enforces rate limit', async () => {
    const { app, mock } = createPreferencesHarness({ prefRateLimitMax: 2 });
    const user = await registerUser(app, 'rollback-pref@example.com', 'Rollback User');
    const profile = await seedUserProfile(mock, user.userId, 'rollback-pref@example.com');

    // Inject failure during fanout $executeRaw inside the active transaction
    const origTx = mock.client.$transaction.bind(mock.client);
    let shouldFailNextFanout = true;
    (
      mock.client as unknown as {
        $transaction: typeof mock.client.$transaction;
      }
    ).$transaction = ((fn: (tx: unknown) => Promise<unknown>) =>
      origTx(async (tx) => {
        if (!shouldFailNextFanout) {
          return fn(tx);
        }
        shouldFailNextFanout = false;
        return fn({
          ...tx,
          $executeRaw: vi.fn().mockRejectedValueOnce(new Error('Simulated fanout write failure')),
        });
      })) as typeof mock.client.$transaction;

    const failedRes = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['INTERNSHIP'] });
    expect(failedRes.status).toBe(500);

    // Confirm full transaction rollback: preference still null, contentDigest unchanged
    const profileRes = await request(app).get('/api/v1/profile').set('Cookie', user.cookie);
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.data.preference).toBeNull();
    expect(profileRes.body.data.contentDigest).toBe(profile.contentDigest);

    // Rate limit enforcement: 2nd remaining passes (attempt #2 -> 200), attempt #3 -> 429
    const ok2 = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['INTERNSHIP'] });
    expect(ok2.status).toBe(200);

    const limited = await request(app)
      .patch('/api/v1/profile/preferences')
      .set('Cookie', user.cookie)
      .set('Origin', FRONTEND_ORIGIN)
      .send({ preferredCategories: ['FELLOWSHIP'] });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('TOO_MANY_REQUESTS');
  });
});
