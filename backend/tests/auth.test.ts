import jwt from 'jsonwebtoken';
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
  updateCurrentProfilePreferences,
} from '../src/services/profile.service.js';
import { signAuthToken } from '../src/utils/jwt.js';
import { BCRYPT_COST_FACTOR, hashPassword, verifyPassword } from '../src/utils/password.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';
import { createSimplePdfBuffer } from './helpers/pdfFixtures.js';

const TEST_JWT_SECRET = 'm2_auth_test_jwt_secret_minimum_32_characters_long_xyz';
const ALLOWED_ORIGIN = 'http://localhost:3000';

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
  jwtExpiresIn?: string;
  registerMaxRequests?: number;
  loginMaxRequests?: number;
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
    updateCurrentProfilePreferences: (userId, input) =>
      updateCurrentProfilePreferences(userId, input, db),
  };

  const expiresIn = options.jwtExpiresIn ?? '24h';
  const authService = createAuthService(db, {
    secret: TEST_JWT_SECRET,
    expiresIn,
  });

  const app = createApp({
    frontendUrl: ALLOWED_ORIGIN,
    profileService,
    authService,
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: expiresIn,
    registerRateLimiter: options.registerMaxRequests
      ? createAuthRateLimiter(options.registerMaxRequests)
      : (_req, _res, next) => next(),
    loginRateLimiter: options.loginMaxRequests
      ? createAuthRateLimiter(options.loginMaxRequests)
      : (_req, _res, next) => next(),
    cvUploadRateLimiter: options.uploadMaxRequests
      ? createCvUploadRateLimiter(options.uploadMaxRequests)
      : (_req, _res, next) => next(),
  });

  return { app, getProfiles, getUsers };
}

function extractCookieToken(setCookieHeader: string | string[] | undefined): string {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader.join('; ') : String(setCookieHeader ?? '');
  const match = /aos_token=([^;]+)/.exec(raw);
  if (!match?.[1]) {
    throw new Error('Expected aos_token cookie in Set-Cookie header');
  }
  return decodeURIComponent(match[1]);
}

describe('Authentication, JWT cookies, rate limiting, CSRF, and profile isolation (M2 / M2.1)', () => {
  it('1-4. registers user, normalizes email, hashes password with bcrypt cost 12, sets HttpOnly cookie, and rejects duplicates/weak passwords', async () => {
    const { app, getUsers } = createAuthTestApp();

    const registerRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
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
    expect(cookieHeader).toContain('Max-Age=86400');

    const storedUsers = getUsers();
    expect(storedUsers).toHaveLength(1);
    expect(storedUsers[0]?.passwordHash).not.toBe('Password123');
    expect(
      storedUsers[0]?.passwordHash.startsWith(`$2b$${BCRYPT_COST_FACTOR}$`) ||
        storedUsers[0]?.passwordHash.startsWith(`$2a$${BCRYPT_COST_FACTOR}$`),
    ).toBe(true);

    const hash = await hashPassword('SecretPass1');
    expect(await verifyPassword('SecretPass1', hash)).toBe(true);
    expect(await verifyPassword('WrongPass1', hash)).toBe(false);

    const dupRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'ALICE.DEV@example.com',
        password: 'Password123',
      });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe('EMAIL_ALREADY_EXISTS');

    const weakPwdRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'bob@example.com',
        password: 'short',
      });
    expect(weakPwdRes.status).toBe(400);
    expect(weakPwdRes.body.error.code).toBe('VALIDATION_ERROR');

    const noNumberPwdRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'bob@example.com',
        password: 'OnlyLettersPassword',
      });
    expect(noNumberPwdRes.status).toBe(400);
    expect(noNumberPwdRes.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('5-7. logs in with valid credentials, handles invalid credentials uniformly, verifies /me, and logs out cleanly', async () => {
    const { app } = createAuthTestApp();

    await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'user@example.com',
        password: 'Password123',
        fullName: 'Test User',
      });

    const wrongPwdRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'user@example.com',
        password: 'WrongPassword1',
      });
    expect(wrongPwdRes.status).toBe(401);
    expect(wrongPwdRes.body.error.code).toBe('INVALID_CREDENTIALS');

    const missingUserRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'nonexistent@example.com',
        password: 'Password123',
      });
    expect(missingUserRes.status).toBe(401);
    expect(missingUserRes.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(missingUserRes.body.error.message).toBe(wrongPwdRes.body.error.message);

    const agent = request.agent(app);
    const loginRes = await agent
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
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

    const logoutRes = await agent
      .post('/api/v1/auth/logout')
      .set('Origin', ALLOWED_ORIGIN);
    expect(logoutRes.status).toBe(200);

    const meAfterLogoutRes = await agent.get('/api/v1/auth/me');
    expect(meAfterLogoutRes.status).toBe(401);
  });

  it('8-10. rejects unauthenticated, tampered, expired, and Bearer-only JWT requests with 401', async () => {
    const { app } = createAuthTestApp();
    const pdfBuffer = createSimplePdfBuffer(['Anonymous Candidate']);

    expect((await request(app).get('/api/v1/auth/me')).status).toBe(401);
    expect((await request(app).get('/api/v1/profile')).status).toBe(401);
    expect(
      (
        await request(app)
          .patch('/api/v1/profile')
          .set('Origin', ALLOWED_ORIGIN)
          .send({ fullName: 'Hack' })
      ).status,
    ).toBe(401);
    expect((await request(app).get('/api/v1/profile/skills')).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/profile/cv')
          .set('Origin', ALLOWED_ORIGIN)
          .attach('cv', pdfBuffer, { filename: 'cv.pdf', contentType: 'application/pdf' })
      ).status,
    ).toBe(401);

    const validToken = signAuthToken(
      { sub: 'user_1', email: 'a@example.com' },
      { secret: TEST_JWT_SECRET, expiresIn: '1h' },
    );
    const bearerOnlyRes = await request(app)
      .get('/api/v1/profile')
      .set('Authorization', `Bearer ${validToken}`);
    expect(bearerOnlyRes.status).toBe(401);
    expect(bearerOnlyRes.body.error.code).toBe('UNAUTHORIZED');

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

    const regA = await agentA
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'alpha@example.com',
        password: 'Password123',
        fullName: 'User Alpha',
      });
    const regB = await agentB
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'beta@example.com',
        password: 'Password123',
        fullName: 'User Beta',
      });
    const userAId = regA.body.data.user.id as string;
    const userBId = regB.body.data.user.id as string;

    const pdfA = createSimplePdfBuffer(['User Alpha CV Software Engineer']);
    const uploadA = await agentA
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .attach('cv', pdfA, { filename: 'alpha.pdf', contentType: 'application/pdf' });
    expect(uploadA.status).toBe(201);
    expect(uploadA.body.data.userId).toBe(userAId);
    expect(uploadA.body.data.fullName).toBe('User Alpha');

    const getBEmpty = await agentB.get('/api/v1/profile');
    expect(getBEmpty.status).toBe(404);
    expect(getBEmpty.body.error.code).toBe('PROFILE_NOT_FOUND');

    const patchBEmpty = await agentB
      .patch('/api/v1/profile')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ fullName: 'Hijack Attempt' });
    expect(patchBEmpty.status).toBe(404);

    const pdfB = createSimplePdfBuffer(['User Beta CV Systems Engineer']);
    const uploadB = await agentB
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .attach('cv', pdfB, { filename: 'beta.pdf', contentType: 'application/pdf' });
    expect(uploadB.status).toBe(201);
    expect(uploadB.body.data.userId).toBe(userBId);
    expect(uploadB.body.data.fullName).toBe('User Beta');
    expect(getProfiles()).toHaveLength(2);

    const tamperRes = await agentA
      .patch('/api/v1/profile')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ userId: userBId, fullName: 'Tampered' });
    expect(tamperRes.status).toBe(400);
    expect(tamperRes.body.error.code).toBe('VALIDATION_ERROR');

    const reuploadA = await agentA
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .attach('cv', pdfA, { filename: 'alpha-v2.pdf', contentType: 'application/pdf' });
    expect(reuploadA.status).toBe(201);
    expect(reuploadA.body.data.id).toBe(uploadA.body.data.id);
    expect(reuploadA.body.data.fullName).toBe('User Alpha Updated');
    expect(getProfiles()).toHaveLength(2);

    const getB = await agentB.get('/api/v1/profile');
    expect(getB.status).toBe(200);
    expect(getB.body.data.fullName).toBe('User Beta');
    expect(getB.body.data.skills[0]?.name).toBe('Rust');
  });

  it('17. enforces independent rate limiting (429) on register, login, and CV upload', async () => {
    const { app } = createAuthTestApp({
      registerMaxRequests: 2,
      loginMaxRequests: 2,
      uploadMaxRequests: 2,
    });

    // Exhaust login limiter independently
    await request(app).post('/api/v1/auth/login').set('Origin', ALLOWED_ORIGIN).send({
      email: 'nobody@example.com',
      password: 'Password123',
    });
    await request(app).post('/api/v1/auth/login').set('Origin', ALLOWED_ORIGIN).send({
      email: 'nobody@example.com',
      password: 'Password123',
    });
    const limitedLoginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'nobody@example.com',
        password: 'Password123',
      });
    expect(limitedLoginRes.status).toBe(429);
    expect(limitedLoginRes.body.error.code).toBe('TOO_MANY_REQUESTS');

    // Registration limiter must still have its full independent quota
    const reg1 = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'r1@example.com', password: 'Password123' });
    expect(reg1.status).toBe(201);

    const reg2 = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'r2@example.com', password: 'Password123' });
    expect(reg2.status).toBe(201);

    const limitedRegisterRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'r3@example.com', password: 'Password123' });
    expect(limitedRegisterRes.status).toBe(429);
    expect(limitedRegisterRes.body.error.code).toBe('TOO_MANY_REQUESTS');

    // CV upload limiter operates independently
    const token = signAuthToken(
      { sub: 'user_rl', email: 'rl@example.com' },
      { secret: TEST_JWT_SECRET, expiresIn: '1h' },
    );

    await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', [`aos_token=${token}`]);
    await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', [`aos_token=${token}`]);
    const limitedUploadRes = await request(app)
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .set('Cookie', [`aos_token=${token}`]);
    expect(limitedUploadRes.status).toBe(429);
    expect(limitedUploadRes.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('18. enforces CSRF Origin/Referer validation on state-changing requests (M2.1)', async () => {
    const { app } = createAuthTestApp();
    const agent = request.agent(app);

    // Cross-origin login attempt is blocked by Origin check
    const evilLogin = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'csrf@example.com', password: 'Password123' });
    expect(evilLogin.status).toBe(403);
    expect(evilLogin.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Legitimate frontend register + upload succeeds with allowed Origin
    await agent.post('/api/v1/auth/register').set('Origin', ALLOWED_ORIGIN).send({
      email: 'csrf@example.com',
      password: 'Password123',
      fullName: 'CSRF Test User',
    });

    const pdfBuffer = createSimplePdfBuffer(['CSRF Test User Engineer']);
    const allowedUpload = await agent
      .post('/api/v1/profile/cv')
      .set('Origin', ALLOWED_ORIGIN)
      .attach('cv', pdfBuffer, { filename: 'cv.pdf', contentType: 'application/pdf' });
    expect(allowedUpload.status).toBe(201);

    // Referer fallback from configured frontend origin succeeds when Origin is absent
    const refererPatch = await agent
      .patch('/api/v1/profile')
      .set('Referer', `${ALLOWED_ORIGIN}/profile`)
      .send({ location: 'Mumbai, India' });
    expect(refererPatch.status).toBe(200);

    // Disallowed Origin, Origin: null, and disallowed Referer are rejected with 403
    const badOriginPatch = await agent
      .patch('/api/v1/profile')
      .set('Origin', 'https://attacker.example')
      .send({ location: 'Evil Town' });
    expect(badOriginPatch.status).toBe(403);
    expect(badOriginPatch.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    const nullOriginLogout = await agent
      .post('/api/v1/auth/logout')
      .set('Origin', 'null');
    expect(nullOriginLogout.status).toBe(403);
    expect(nullOriginLogout.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    const badRefererUpload = await agent
      .post('/api/v1/profile/cv')
      .set('Referer', 'https://attacker.example/exploit.html')
      .attach('cv', pdfBuffer, { filename: 'cv.pdf', contentType: 'application/pdf' });
    expect(badRefererUpload.status).toBe(403);
    expect(badRefererUpload.body.error.code).toBe('CSRF_ORIGIN_MISMATCH');

    // Cookie-authenticated state-changing requests missing BOTH Origin and Referer fail closed with 403
    const missingOriginPatch = await agent
      .patch('/api/v1/profile')
      .send({ location: 'Headerless' });
    expect(missingOriginPatch.status).toBe(403);
    expect(missingOriginPatch.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');

    const missingOriginLogout = await agent.post('/api/v1/auth/logout');
    expect(missingOriginLogout.status).toBe(403);
    expect(missingOriginLogout.body.error.code).toBe('CSRF_ORIGIN_REQUIRED');

    // Safe GET requests without Origin remain permitted
    const safeGet = await agent.get('/api/v1/profile');
    expect(safeGet.status).toBe(200);
    expect(safeGet.body.data.location).toBe('Mumbai, India');
  });

  it('19. enforces 72-byte UTF-8 bcrypt password limit without silent truncation (M2.1)', async () => {
    const { app } = createAuthTestApp();

    // 73 ASCII bytes (>72) rejected on registration
    const asciiTooLong = `A1${'x'.repeat(71)}`;
    expect(Buffer.byteLength(asciiTooLong, 'utf8')).toBe(73);
    const regAsciiFail = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'ascii73@example.com', password: asciiTooLong });
    expect(regAsciiFail.status).toBe(400);
    expect(regAsciiFail.body.error.code).toBe('VALIDATION_ERROR');

    // Multibyte UTF-8 password (20 chars, 75 bytes) rejected on registration and login
    const multibyteTooLong = `A1b${'😀'.repeat(18)}`;
    expect(multibyteTooLong.length).toBe(39);
    expect(Buffer.byteLength(multibyteTooLong, 'utf8')).toBe(75);
    const regMultiFail = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'multi75@example.com', password: multibyteTooLong });
    expect(regMultiFail.status).toBe(400);
    expect(regMultiFail.body.error.code).toBe('VALIDATION_ERROR');

    const loginMultiFail = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'multi75@example.com', password: multibyteTooLong });
    expect(loginMultiFail.status).toBe(400);
    expect(loginMultiFail.body.error.code).toBe('VALIDATION_ERROR');

    // Exact 72-byte multibyte password (4 ASCII bytes + 17 * 4-byte emojis = 72 bytes) succeeds
    const exact72Bytes = `A1b2${'😀'.repeat(17)}`;
    expect(Buffer.byteLength(exact72Bytes, 'utf8')).toBe(72);
    const regExactOk = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'exact72@example.com', password: exact72Bytes });
    expect(regExactOk.status).toBe(201);

    const loginExactOk = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({ email: 'exact72@example.com', password: exact72Bytes });
    expect(loginExactOk.status).toBe(200);

    // Direct helper guard also rejects >72 bytes
    await expect(hashPassword(multibyteTooLong)).rejects.toThrow(/72 bytes/);
    const validHash = await hashPassword(exact72Bytes);
    expect(await verifyPassword(multibyteTooLong, validHash)).toBe(false);
  });

  it('20. synchronizes cookie maxAge directly with configured JWT_EXPIRES_IN (M2.1)', async () => {
    const { app } = createAuthTestApp({ jwtExpiresIn: '2h' });

    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'sync@example.com',
        password: 'Password123',
      });

    expect(regRes.status).toBe(201);
    const rawCookie = Array.isArray(regRes.headers['set-cookie'])
      ? regRes.headers['set-cookie'].join('; ')
      : String(regRes.headers['set-cookie']);
    expect(rawCookie).toContain('Max-Age=7200');
    expect(rawCookie).toContain('HttpOnly');
    expect(rawCookie).toContain('SameSite=Lax');
    expect(rawCookie).toContain('Path=/');

    const token = extractCookieToken(regRes.headers['set-cookie']);
    const decoded = jwt.verify(token, TEST_JWT_SECRET, {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload;
    expect(typeof decoded.iat).toBe('number');
    expect(typeof decoded.exp).toBe('number');
    expect((decoded.exp ?? 0) - (decoded.iat ?? 0)).toBe(7200);

    const loginRes = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .send({
        email: 'sync@example.com',
        password: 'Password123',
      });
    expect(loginRes.status).toBe(200);
    const loginCookie = Array.isArray(loginRes.headers['set-cookie'])
      ? loginRes.headers['set-cookie'].join('; ')
      : String(loginRes.headers['set-cookie']);
    expect(loginCookie).toContain('Max-Age=7200');
  });
});
