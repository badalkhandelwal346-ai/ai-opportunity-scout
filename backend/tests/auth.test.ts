import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { ProfileServiceLike } from '../src/controllers/profile.controller.js';
import { createAuthRateLimiter } from '../src/routes/auth.routes.js';
import { createCvUploadRateLimiter } from '../src/routes/profile.routes.js';
import { createAuthService } from '../src/services/auth.service.js';
import type { NemotronFetchLike } from '../src/services/nemotron.service.js';
import {
  getCurrentProfile,
  getCurrentProfileSkills,
  processUploadedCv,
  updateCurrentProfile,
} from '../src/services/profile.service.js';
import { signAuthToken } from '../src/utils/jwt.js';
import { BCRYPT_COST_FACTOR, hashPassword, verifyPassword } from '../src/utils/password.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

const TEST_JWT_SECRET = 'm2_auth_test_jwt_secret_minimum_32_characters_long_xyz';

function buildExtractionPayload(name: string, email: string, skillName: string) {
  return {
    fullName: name,
    email,
    phone: null,
    location: 'Bengaluru, India',
    headline: `${name} — Software Engineer`,
    summary: `Profile belonging to ${name}.`,
    profileLinks: [],
    educations: [],
    skills: [{ name: skillName, category: 'Languages', evidenceType: 'demonstrated' }],
    projects: [],
    experiences: [],
    achievements: [],
    interests: [],
    researchWorks: [],
    leadershipRoles: [],
    extracurriculars: [],
    competitiveProfiles: [],
  };
}

function createAuthTestApp(options: {
  extractionByCall?: Record<string, unknown>[];
  authMaxRequests?: number;
  uploadMaxRequests?: number;
} = {}) {
  const { client: db, getProfiles, getUsers } = createInMemoryPrismaMock();
  let callIndex = 0;

  const mockFetch: NemotronFetchLike = vi.fn(async () => {
    const queue = options.extractionByCall ?? [
      buildExtractionPayload('User A', 'usera@example.com', 'TypeScript'),
    ];
    const payload = queue[Math.min(callIndex, queue.length - 1)];
    callIndex += 1;

    return new Response(
      JSON.stringify({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify(payload) },
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as unknown as NemotronFetchLike;

  const profileService: ProfileServiceLike = {
    processUploadedCv: (userId, buffer) =>
      processUploadedCv(userId, buffer, {
        db,
        aiOptions: {
          fetchImpl: mockFetch,
          apiKey: 'nvapi-test',
          model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          baseUrl: 'https://integrate.api.nvidia.com/v1',
          timeoutMs: 5000,
        },
      }),
    getCurrentProfile: (userId) => getCurrentProfile(userId, db),
    updateCurrentProfile: (userId, input) => updateCurrentProfile(userId, input, db),
    getCurrentProfileSkills: (userId) => getCurrentProfileSkills(userId, db),
  };

  const authService = createAuthService(db, {
    secret: TEST_JWT_SECRET,
    expiresIn: '24h',
  });

  const app = createApp({
    frontendUrl: 'http://localhost:3000',
    profileService,
    authService,
    jwtSecret: TEST_JWT_SECRET,
    authRateLimiter: options.authMaxRequests
      ? createAuthRateLimiter(options.authMaxRequests)
      : (_req, _res, next) => next(),
    cvUploadRateLimiter: options.uploadMaxRequests
      ? createCvUploadRateLimiter(options.uploadMaxRequests)
      : (_req, _res, next) => next(),
  });

  return { app, getProfiles, getUsers };
}

describe('Authentication, JWT cookies, rate limiting, and user profile isolation (M2)', () => {
  it('1-4. registers user, normalizes email, hashes password with bcrypt cost 12, sets HttpOnly cookie, and rejects duplicates/weak passwords', async () => {
    const { app, getUsers } = createAuthTestApp();

    const registerRes = await request(app).post('/api/v1/auth/register').send({
      email: '  Alice.Dev@Example.COM ',
      password: 'Password123',
      fullName: 'Alice Dev',
    });

    expect(registerRes.status).toBe(201);
    expect(registerRes.body.success).toBe(true);
    expect(registerRes.body.data.user.email).toBe('alice.dev@example.com');
    expect(registerRes.body.data.user.fullName).toBe('Alice Dev');
    expect(registerRes.body.data.user).not.toHaveProperty('passwordHash');

    const rawCookies = registerRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(rawCookies) ? rawCookies.join('; ') : String(rawCookies);
    expect(cookieHeader).toContain('aos_token=');
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Lax');
    expect(cookieHeader).toContain('Path=/');

    const storedUsers = getUsers();
    expect(storedUsers).toHaveLength(1);
    expect(storedUsers[0]?.passwordHash).not.toBe('Password123');
    expect(storedUsers[0]?.passwordHash.startsWith(`$2b$${BCRYPT_COST_FACTOR}$`) ||
      storedUsers[0]?.passwordHash.startsWith(`$2a$${BCRYPT_COST_FACTOR}$`)).toBe(true);

    const hash = await hashPassword('SecretPass1');
    expect(await verifyPassword('SecretPass1', hash)).toBe(true);
    expect(await verifyPassword('WrongPass1', hash)).toBe(false);

    const dupRes = await request(app).post('/api/v1/auth/register').send({
      email: 'ALICE.DEV@example.com',
      password: 'Password123',
    });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');

    const weakPwdRes = await request(app).post('/api/v1/auth/register').send({
      email: 'bob@example.com',
      password: 'short',
    });
    expect(weakPwdRes.status).toBe(400);
    expect(weakPwdRes.body.error.code).toBe('VALIDATION_ERROR');

    const noNumberPwdRes = await request(app).post('/api/v1/auth/register').send({
      email: 'bob@example.com',
      password: 'OnlyLettersPassword',
    });
    expect(noNumberPwdRes.status).toBe(400);
    expect(noNumberPwdRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('5-7. logs in with valid credentials, handles invalid credentials uniformly, verifies /me, and logs out cleanly', async () => {
    const { app } = createAuthTestApp();

    await request(app).post('/api/v1/auth/register').send({
      email: 'user@example.com',
      password: 'Password123',
      fullName: 'Test User',
    });

    const wrongPwdRes = await request(app).post('/api/v1/auth/login').send({
      email: 'user@example.com',
      password: 'WrongPassword1',
    });
    expect(wrongPwdRes.status).toBe(401);
    expect(wrongPwdRes.body.error.code).toBe('INVALID_CREDENTIALS');

    const missingUserRes = await request(app).post('/api/v1/auth/login').send({
      email: 'nonexistent@example.com',
      password: 'Password123',
    });
    expect(missingUserRes.status).toBe(401);
    expect(missingUserRes.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(missingUserRes.body.error.message).toBe(wrongPwdRes.body.error.message);

    const agent = request.agent(app);
    const loginRes = await agent.post('/api/v1/auth/login').send({
      email: 'USER@EXAMPLE.COM',
      password: 'Password123',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.data.user.email).toBe('user@example.com');
    expect(loginRes.body.data.user).not.toHaveProperty('passwordHash');

    const meRes = await agent.get('/api/v1/auth/me');
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.email).toBe('user@example.com');
    expect(meRes.body.data.user).not.toHaveProperty('passwordHash');

    const logoutRes = await agent.post('/api/v1/auth/logout');
    expect(logoutRes.status).toBe(200);

    const meAfterLogoutRes = await agent.get('/api/v1/auth/me');
    expect(meAfterLogoutRes.status).toBe(401);
  });

  it('8-10. rejects unauthenticated, tampered, and expired JWT requests with 401', async () => {
    const { app } = createAuthTestApp();
    const pdfBuffer = createSimplePdfBuffer(['Anonymous Candidate']);

    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/profile')).status).toBe(401);
    expect((await request(app).patch('/api/v1/profile').send({ fullName: 'Hack' })).status).toBe(401);
    expect((await request(app).get('/api/v1/profile/skills')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/profile/cv')
          .attach('cv', pdfBuffer, { filename: 'cv.pdf', contentType: 'application/pdf' })
      ).status,
    ).toBe(401);

    const tamperedRes = await request(app)
      .get('/api/v1/profile')
      .set('Cookie', ['aos_token=tampered.jwt.signature']);
    expect(tamperedRes.status).toBe(401);
    expect(tamperedRes.body.error.code).toBe('INVALID_TOKEN');

    const wrongSecretToken = signAuthToken(
      { sub: 'user_1', email: 'a@example.com' },
      { secret: 'completely_different_jwt_secret_minimum_32_characters', expiresIn: '1h' },
    );
    const wrongSigRes = await request(app)
      .get('/api/v1/profile')
      .set('Cookie', [`aos_token=${wrongSecretToken}`]);
    expect(wrongSigRes.status).toBe(401);
    expect(wrongSigRes.body.error.code).toBe('INVALID_TOKEN');

    const expiredToken = signAuthToken(
      { sub: 'user_1', email: 'a@example.com' },
      { secret: TEST_JWT_SECRET, expiresIn: '-10s' },
    );
    const expiredRes = await request(app)
      .get('/api/v1/profile')
      .set('Cookie', [`aos_token=${expiredToken}`]);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('11-16. strictly isolates profiles between User A and User B and enforces 1:1 profile ownership', async () => {
    const { app, getProfiles } = createAuthTestApp({
      extractionByCall: [
        buildExtractionPayload('User Alpha', 'alpha@example.com', 'TypeScript'),
        buildExtractionPayload('User Beta', 'beta@example.com', 'Rust'),
        buildExtractionPayload('User Alpha Updated', 'alpha@example.com', 'Go'),
      ],
    });

    const agentA = request.agent(app);
    const agentB = request.agent(app);

    const regA = await agentA.post('/api/v1/auth/register').send({
      email: 'alpha@example.com',
      password: 'Password123',
      fullName: 'User Alpha',
    });
    const regB = await agentB.post('/api/v1/auth/register').send({
      email: 'beta@example.com',
      password: 'Password123',
      fullName: 'User Beta',
    });
    const userAId = regA.body.data.user.id as string;
    const userBId = regB.body.data.user.id as string;

    // User A uploads CV
    const pdfA = createSimplePdfBuffer(['User Alpha CV Software Engineer']);
    const uploadA = await agentA
      .post('/api/v1/profile/cv')
      .attach('cv', pdfA, { filename: 'alpha.pdf', contentType: 'application/pdf' });
    expect(uploadA.status).toBe(201);
    expect(uploadA.body.data.userId).toBe(userAId);
    expect(uploadA.body.data.fullName).toBe('User Alpha');

    // User B cannot see or edit User A's profile
    const getBEmpty = await agentB.get('/api/v1/profile');
    expect(getBEmpty.status).toBe(404);
    expect(getBEmpty.body.error.code).toBe('PROFILE_NOT_FOUND');

    const patchBEmpty = await agentB.patch('/api/v1/profile').send({ fullName: 'Hijack Attempt' });
    expect(patchBEmpty.status).toBe(404);

    // User B uploads their own CV
    const pdfB = createSimplePdfBuffer(['User Beta CV Systems Engineer']);
    const uploadB = await agentB
      .post('/api/v1/profile/cv')
      .attach('cv', pdfB, { filename: 'beta.pdf', contentType: 'application/pdf' });
    expect(uploadB.status).toBe(201);
    expect(uploadB.body.data.userId).toBe(userBId);
    expect(uploadB.body.data.fullName).toBe('User Beta');
    expect(getProfiles()).toHaveLength(2);

    // User A cannot overwrite userId via PATCH
    const tamperRes = await agentA
      .patch('/api/v1/profile')
      .send({ userId: userBId, fullName: 'Tampered' });
    expect(tamperRes.status).toBe(400);
    expect(tamperRes.body.error.code).toBe('VALIDATION_ERROR');

    // User A re-uploading CV updates ONLY User A's profile (1:1 relationship preserved)
    const reuploadA = await agentA
      .post('/api/v1/profile/cv')
      .attach('cv', pdfA, { filename: 'alpha-v2.pdf', contentType: 'application/pdf' });
    expect(reuploadA.status).toBe(201);
    expect(reuploadA.body.data.id).toBe(uploadA.body.data.id);
    expect(reuploadA.body.data.fullName).toBe('User Alpha Updated');
    expect(getProfiles()).toHaveLength(2);

    // User B's profile remains untouched
    const getB = await agentB.get('/api/v1/profile');
    expect(getB.status).toBe(200);
    expect(getB.body.data.fullName).toBe('User Beta');
    expect(getB.body.data.skills[0]?.name).toBe('Rust');
  });

  it('17. enforces rate limiting with 429 on repeated auth and CV upload requests', async () => {
    const { app } = createAuthTestApp({ authMaxRequests: 2, uploadMaxRequests: 2 });

    await request(app).post('/api/v1/auth/login').send({
      email: 'nobody@example.com',
      password: 'Password123',
    });
    await request(app).post('/api/v1/auth/login').send({
      email: 'nobody@example.com',
      password: 'Password123',
    });
    const limitedAuthRes = await request(app).post('/api/v1/auth/login').send({
      email: 'nobody@example.com',
      password: 'Password123',
    });
    expect(limitedAuthRes.status).toBe(429);
    expect(limitedAuthRes.body.error.code).toBe('TOO_MANY_REQUESTS');

    const token = signAuthToken(
      { sub: 'user_rl', email: 'rl@example.com' },
      { secret: TEST_JWT_SECRET, expiresIn: '1h' },
    );

    // Hit /cv twice (missing file returns 400 after rate limiter) and third hits 429
    await request(app).post('/api/v1/profile/cv').set('Cookie', [`aos_token=${token}`]);
    await request(app).post('/api/v1/profile/cv').set('Cookie', [`aos_token=${token}`]);
    const limitedUploadRes = await request(app)
      .post('/api/v1/profile/cv')
      .set('Cookie', [`aos_token=${token}`]);
    expect(limitedUploadRes.status).toBe(429);
    expect(limitedUploadRes.body.error.code).toBe('TOO_MANY_REQUESTS');
  });
});
