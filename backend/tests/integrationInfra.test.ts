import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INTEGRATION_ENV_FILE_PATH,
  formatIntegrationEnvValidationSummary,
  loadIntegrationTestEnv,
  resolveConfiguredTestDatabaseExpectations,
  runWithIntegrationTestDatabase,
} from '../src/config/integrationEnv.js';
import {
  type NeonFetchLike,
  TestDatabaseConfigurationError,
  TestDatabaseVerificationError,
} from '../src/config/testDatabase.js';
import {
  runIsolatedTestMigrations,
  type SpawnPrismaMigrationRequest,
  TestMigrationExecutionError,
} from '../src/config/testMigrationRunner.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { createInMemoryPrismaMock } from './helpers/inMemoryPrisma.js';

const MOCK_DEV_POOLED =
  'postgresql://devUser:devSecretPw123@ep-dev-mock-001-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_DEV_DIRECT =
  'postgresql://devUser:devSecretPw123@ep-dev-mock-001.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_TEST_POOLED =
  'postgresql://testUser:testSecretPw999@ep-test-mock-002-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_TEST_DIRECT =
  'postgresql://testUser:testSecretPw999@ep-test-mock-002.us-east-2.aws.neon.tech/neondb?sslmode=require';
const MOCK_NEON_API_KEY = 'napi_mock_secret_key_never_leak_98765';
const MOCK_NEON_PROJECT_ID = 'proj-mock-opp-scout-01';

const tempDirs: string[] = [];

function createTempEnvFile(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-int-env-'));
  tempDirs.push(dir);
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8');
  return envPath;
}

function createMockNeonFetch(): NeonFetchLike {
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith(`/projects/${MOCK_NEON_PROJECT_ID}`)) {
      return new Response(
        JSON.stringify({
          project: { id: MOCK_NEON_PROJECT_ID, name: 'opportunity-scout' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes(`/projects/${MOCK_NEON_PROJECT_ID}/branches/br-test/endpoints`)) {
      return new Response(
        JSON.stringify({
          endpoints: [
            {
              id: 'ep-test-mock-002',
              project_id: MOCK_NEON_PROJECT_ID,
              branch_id: 'br-test',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes(`/projects/${MOCK_NEON_PROJECT_ID}/branches`)) {
      return new Response(
        JSON.stringify({
          branches: [
            { id: 'br-main', project_id: MOCK_NEON_PROJECT_ID, name: 'main' },
            { id: 'br-test', project_id: MOCK_NEON_PROJECT_ID, name: 'aos-m3-6-1-test' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(JSON.stringify({ unexpectedUrl: url }), { status: 404 });
  }) as unknown as NeonFetchLike;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M3.6.1 — Isolated Neon Integration Test Infrastructure', () => {
  it('Phase 1: defaults to backend/.env (never backend/test/.env), loads with override: false, preserves overrides, and redacts summary', () => {
    expect(DEFAULT_INTEGRATION_ENV_FILE_PATH.replace(/\\/g, '/')).toMatch(/\/backend\/\.env$/);
    expect(DEFAULT_INTEGRATION_ENV_FILE_PATH.replace(/\\/g, '/')).not.toContain('/test/.env');

    const envFilePath = createTempEnvFile([
      `DATABASE_URL="${MOCK_DEV_POOLED}"`,
      `DIRECT_URL="${MOCK_DEV_DIRECT}"`,
      `TEST_DATABASE_URL="${MOCK_TEST_POOLED}"`,
      `TEST_DIRECT_URL="${MOCK_TEST_DIRECT}"`,
      `NEON_API_KEY="${MOCK_NEON_API_KEY}"`,
      `NEON_PROJECT_ID="${MOCK_NEON_PROJECT_ID}"`,
      'INTEGRATION_TEST_DB_ENABLED="false"',
    ]);

    // Fails closed when INTEGRATION_TEST_DB_ENABLED is false in file and not overridden
    const blockedEnv: NodeJS.ProcessEnv = {};
    expect(() =>
      loadIntegrationTestEnv({
        envFilePath,
        env: blockedEnv,
      }),
    ).toThrowError(TestDatabaseVerificationError);

    // Pre-existing process env override wins (`override: false`)
    const overriddenEnv: NodeJS.ProcessEnv = {
      INTEGRATION_TEST_DB_ENABLED: 'true',
    };
    const loaded = loadIntegrationTestEnv({
      envFilePath,
      env: overriddenEnv,
      requireControlPlaneCredentials: true,
    });

    expect(loaded.status.loadedFromEnvFile).toBe(true);
    expect(loaded.status.integrationTestDbEnabled).toBe(true);
    expect(loaded.status.testEndpointId).toBe('ep-test-mock-002');
    expect(loaded.status.testDatabaseName).toBe('neondb');
    expect(loaded.status.hasNeonApiKey).toBe(true);
    expect(loaded.status.hasNeonProjectId).toBe(true);

    const summary = formatIntegrationEnvValidationSummary(loaded.status);
    expect(summary).not.toContain('devSecretPw123');
    expect(summary).not.toContain('testSecretPw999');
    expect(summary).not.toContain(MOCK_NEON_API_KEY);
    expect(summary).not.toContain(MOCK_NEON_PROJECT_ID);

    // Rejects invalid NEON_PROJECT_ID format without printing the invalid token
    const badProjectEnvFile = createTempEnvFile([
      `DATABASE_URL="${MOCK_DEV_POOLED}"`,
      `DIRECT_URL="${MOCK_DEV_DIRECT}"`,
      `TEST_DATABASE_URL="${MOCK_TEST_POOLED}"`,
      `TEST_DIRECT_URL="${MOCK_TEST_DIRECT}"`,
      'NEON_PROJECT_ID="bad project id with spaces"',
    ]);
    expect(() =>
      loadIntegrationTestEnv({
        envFilePath: badProjectEnvFile,
        env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
      }),
    ).toThrowError(TestDatabaseConfigurationError);
  });

  it('Phase 1: importing integrationEnv has zero top-level dotenv side effects and runWithIntegrationTestDatabase loads env BEFORE verifyTestDatabaseIdentity', async () => {
    vi.resetModules();
    const dotenvConfigSpy = vi.fn(() => ({ parsed: {} }));
    vi.doMock('dotenv', () => ({
      default: { config: dotenvConfigSpy, parse: vi.fn(() => ({})) },
      config: dotenvConfigSpy,
      parse: vi.fn(() => ({})),
    }));

    await import('../src/config/integrationEnv.js');
    expect(dotenvConfigSpy).not.toHaveBeenCalled();

    vi.doUnmock('dotenv');
    vi.resetModules();

    const envFilePath = createTempEnvFile([
      `DATABASE_URL="${MOCK_DEV_POOLED}"`,
      `DIRECT_URL="${MOCK_DEV_DIRECT}"`,
      `TEST_DATABASE_URL="${MOCK_TEST_POOLED}"`,
      `TEST_DIRECT_URL="${MOCK_TEST_DIRECT}"`,
      `NEON_API_KEY="${MOCK_NEON_API_KEY}"`,
      `NEON_PROJECT_ID="${MOCK_NEON_PROJECT_ID}"`,
    ]);

    const disconnectSpy = vi.fn(async () => undefined);
    const mockClient = { $disconnect: disconnectSpy } as unknown as PrismaClient;

    const outcome = await runWithIntegrationTestDatabase(
      async ({ identity, envStatus }) => {
        expect(envStatus.loadedFromEnvFile).toBe(true);
        expect(identity.branchName).toBe('aos-m3-6-1-test');
        expect(identity.verificationSource).toBe('neon_control_plane');
        return 'ok';
      },
      {
        envFilePath,
        env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
        requireControlPlaneCredentials: true,
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: null,
          neonEndpointId: null,
        }),
        neonFetchImpl: createMockNeonFetch(),
        createClient: () => mockClient,
      },
    );

    expect(outcome).toBe('ok');
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('Phase 2: fails closed before spawning when opt-in or identity check fails, and runs Prisma migrate deploy strictly with verified test URLs', async () => {
    const envFilePath = createTempEnvFile([
      `DATABASE_URL="${MOCK_DEV_POOLED}"`,
      `DIRECT_URL="${MOCK_DEV_DIRECT}"`,
      `TEST_DATABASE_URL="${MOCK_TEST_POOLED}"`,
      `TEST_DIRECT_URL="${MOCK_TEST_DIRECT}"`,
      `NEON_API_KEY="${MOCK_NEON_API_KEY}"`,
      `NEON_PROJECT_ID="${MOCK_NEON_PROJECT_ID}"`,
    ]);

    const spawnSpy = vi.fn(async (_req: SpawnPrismaMigrationRequest) => ({
      exitCode: 0,
      signal: null,
    }));

    // 1. Missing opt-in -> fail closed, zero spawns
    await expect(
      runIsolatedTestMigrations({
        envFilePath,
        env: {},
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'INTEGRATION_TEST_DB_OPT_IN_REQUIRED' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // 2. Identity verification failure (wrong PG branch) -> fail closed, zero spawns
    await expect(
      runIsolatedTestMigrations({
        envFilePath,
        env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'main',
          neonEndpointId: 'ep-test-mock-002',
        }),
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'TEST_DB_BRANCH_MISMATCH' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // 3. Verified identity -> spawns `migrate deploy` with DIRECT_URL = TEST_DIRECT_URL and DATABASE_URL = TEST_DATABASE_URL
    const result = await runIsolatedTestMigrations({
      envFilePath,
      env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
      queryMetadata: async () => ({
        databaseName: 'neondb',
        neonBranchName: null,
        neonEndpointId: null,
      }),
      neonFetchImpl: createMockNeonFetch(),
      spawnMigrationProcess: spawnSpy,
    });

    expect(result.exitCode).toBe(0);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const spawnReq = spawnSpy.mock.calls[0]![0];
    expect(spawnReq.args.slice(-2)).toEqual(['migrate', 'deploy']);
    expect(spawnReq.env.DIRECT_URL).toBe(MOCK_TEST_DIRECT);
    expect(spawnReq.env.DATABASE_URL).toBe(MOCK_TEST_POOLED);

    // 4. Non-zero exit code propagated cleanly without leaking URLs
    const failingSpawn = vi.fn(async () => ({ exitCode: 2, signal: null }));
    let exitErr: unknown;
    try {
      await runIsolatedTestMigrations({
        envFilePath,
        env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'aos-m3-6-1-test',
          neonEndpointId: 'ep-test-mock-002',
        }),
        spawnMigrationProcess: failingSpawn,
      });
    } catch (error) {
      exitErr = error;
    }
    expect(exitErr).toBeInstanceOf(TestMigrationExecutionError);
    expect((exitErr as TestMigrationExecutionError).exitCode).toBe(2);
    expect((exitErr as TestMigrationExecutionError).message).not.toContain('testSecretPw999');

    // 5. Spawn error redacts any embedded URL credentials
    const errorSpawn = vi.fn(async () => {
      throw new Error(`spawn failed for ${MOCK_TEST_DIRECT}`);
    });
    let spawnErr: unknown;
    try {
      await runIsolatedTestMigrations({
        envFilePath,
        env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
        queryMetadata: async () => ({
          databaseName: 'neondb',
          neonBranchName: 'aos-m3-6-1-test',
          neonEndpointId: 'ep-test-mock-002',
        }),
        spawnMigrationProcess: errorSpawn,
      });
    } catch (error) {
      spawnErr = error;
    }
    expect(spawnErr).toBeInstanceOf(TestMigrationExecutionError);
    expect((spawnErr as TestMigrationExecutionError).message).not.toContain('testSecretPw999');
  });

  it('Phase 3: createApp({ db }) and lazy prisma singleton isolate auth, profile, and ingestion-admin routes without instantiating dev PrismaNeon', async () => {
    vi.resetModules();

    const prismaNeonCtorSpy = vi.fn();
    vi.doMock('@prisma/adapter-neon', () => ({
      PrismaNeon: class MockPrismaNeon {
        constructor(...args: unknown[]) {
          prismaNeonCtorSpy(...args);
        }
      },
    }));

    const { createApp } = await import('../src/app.js');
    const { executeSourceAdapter } = await import('../src/ingestion/executor.js');
    const { createSourceIngestionOrchestrator } = await import(
      '../src/ingestion/orchestrator.js'
    );
    const { createOrUpdateSourceDefinition } = await import(
      '../src/services/opportunity.service.js'
    );

    // Merely importing app, routes, services, and orchestrator must NOT instantiate dev PrismaNeon
    expect(prismaNeonCtorSpy).not.toHaveBeenCalled();

    const { client: testDb, getUsers } = createInMemoryPrismaMock();
    const app = createApp({
      db: testDb,
      frontendUrl: 'http://localhost:3000',
      jwtSecret: 'm3_6_1_di_isolation_jwt_secret_minimum_32_chars',
      jwtExpiresIn: '1h',
      adminEmails: ['admin@example.com'],
    });

    // Register & verify auth uses injected testDb (0 dev PrismaNeon calls)
    const regRes = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', 'http://localhost:3000')
      .send({
        email: 'admin@example.com',
        password: 'StrongPassword!123',
        fullName: 'Isolated Admin',
      });
    expect(regRes.status).toBe(201);
    const cookies = regRes.get('Set-Cookie') ?? [];
    expect(cookies.length).toBeGreaterThan(0);
    expect(getUsers()).toHaveLength(1);

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Cookie', cookies);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.email).toBe('admin@example.com');

    // Profile route uses injected testDb via createProfileService(options.db)
    const profileRes = await request(app)
      .get('/api/v1/profile')
      .set('Cookie', cookies);
    expect(profileRes.status).toBe(404);
    expect(profileRes.body.error.code).toBe('PROFILE_NOT_FOUND');

    // Create a source + run ingestion via injected testDb orchestrator/executor
    const source = await createOrUpdateSourceDefinition(
      {
        sourceKey: 'isolated-test-src',
        name: 'Isolated Source',
        provider: 'CURATED_PROGRAM',
        enabled: true,
        config: { manifestKey: 'curated-fellowships' },
      },
      testDb,
    );

    const sourcesRes = await request(app)
      .get('/api/v1/admin/ingestion/sources')
      .set('Cookie', cookies);
    expect(sourcesRes.status).toBe(200);
    expect(sourcesRes.body.data.items).toHaveLength(1);
    expect(sourcesRes.body.data.items[0].sourceId).toBe(source.id);

    // Triggering admin retry runs through orchestrator created with injected `db`
    const retryRes = await request(app)
      .post(`/api/v1/admin/ingestion/sources/${source.id}/retry`)
      .set('Origin', 'http://localhost:3000')
      .set('Cookie', cookies)
      .send({});
    expect(retryRes.status).toBe(400);
    expect(retryRes.body.error.code).toBe('NO_RUN_TO_RETRY');

    expect(executeSourceAdapter).toBeTypeOf('function');
    expect(createSourceIngestionOrchestrator).toBeTypeOf('function');
    // Crucial isolation proof: dev PrismaNeon singleton was NEVER constructed
    expect(prismaNeonCtorSpy).not.toHaveBeenCalled();

    vi.doUnmock('@prisma/adapter-neon');
    vi.resetModules();
  });

  it('Phase 3 (M3.6.1.2): caches lazy prisma singleton in NODE_ENV=production and preserves globalThis cache in non-production without import-time instantiation', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const globalWithPrisma = globalThis as { prisma?: unknown };
    const previousGlobalPrisma = globalWithPrisma.prisma;

    const mockEnv = {
      DATABASE_URL: MOCK_DEV_POOLED,
    };

    try {
      // 1. Production mode: module-level cache prevents repeated instantiation on Proxy / getter access
      delete globalWithPrisma.prisma;
      process.env.NODE_ENV = 'production';
      vi.resetModules();

      const prodNeonSpy = vi.fn();
      const prodClientInstances: Array<{ id: number; user: object; $disconnect: ReturnType<typeof vi.fn> }> = [];
      let nextClientId = 0;

      vi.doMock('../src/config/env.js', () => ({
        getEnv: () => mockEnv,
      }));
      vi.doMock('@prisma/adapter-neon', () => ({
        PrismaNeon: class MockProdPrismaNeon {
          constructor(...args: unknown[]) {
            prodNeonSpy(...args);
          }
        },
      }));
      vi.doMock('../src/generated/prisma/client.js', () => ({
        PrismaClient: class MockProdPrismaClient {
          public readonly id: number;
          public readonly user: object;
          public readonly profile: object;
          public readonly $disconnect = vi.fn(async () => undefined);

          constructor() {
            nextClientId += 1;
            this.id = nextClientId;
            this.user = { kind: 'user-delegate', clientId: this.id };
            this.profile = { kind: 'profile-delegate', clientId: this.id };
            prodClientInstances.push(this);
          }
        },
      }));

      const prodPrismaMod = await import('../src/config/prisma.js');
      // Lazy at import time
      expect(prodNeonSpy).not.toHaveBeenCalled();
      expect(prodClientInstances).toHaveLength(0);

      const firstProdClient = prodPrismaMod.getDefaultPrismaClient();
      const secondProdClient = prodPrismaMod.getDefaultPrismaClient();
      expect(secondProdClient).toBe(firstProdClient);
      expect(prodNeonSpy).toHaveBeenCalledTimes(1);
      expect(prodClientInstances).toHaveLength(1);
      expect(globalWithPrisma.prisma).toBeUndefined();

      // Repeated Proxy property / method accesses reuse cachedDefaultPrisma
      const userDelegateA = prodPrismaMod.prisma.user;
      const userDelegateB = prodPrismaMod.prisma.user;
      const profileDelegate = prodPrismaMod.prisma.profile;
      await prodPrismaMod.prisma.$disconnect();

      expect(userDelegateA).toBe(userDelegateB);
      expect((profileDelegate as unknown as { clientId: number }).clientId).toBe(1);
      expect(prodNeonSpy).toHaveBeenCalledTimes(1);
      expect(prodClientInstances).toHaveLength(1);

      // 2. Non-production mode: stores on globalThis and survives module reload
      delete globalWithPrisma.prisma;
      process.env.NODE_ENV = 'development';
      vi.resetModules();

      const devNeonSpy = vi.fn();
      let devClientCounter = 0;

      vi.doMock('../src/config/env.js', () => ({
        getEnv: () => mockEnv,
      }));
      vi.doMock('@prisma/adapter-neon', () => ({
        PrismaNeon: class MockDevPrismaNeon {
          constructor(...args: unknown[]) {
            devNeonSpy(...args);
          }
        },
      }));
      vi.doMock('../src/generated/prisma/client.js', () => ({
        PrismaClient: class MockDevPrismaClient {
          public readonly id: number;
          public readonly user: object;

          constructor() {
            devClientCounter += 1;
            this.id = devClientCounter;
            this.user = { clientId: this.id };
          }
        },
      }));

      const devPrismaMod1 = await import('../src/config/prisma.js');
      expect(devNeonSpy).not.toHaveBeenCalled();

      const devClient1 = devPrismaMod1.getDefaultPrismaClient();
      expect(devNeonSpy).toHaveBeenCalledTimes(1);
      expect(globalWithPrisma.prisma).toBe(devClient1);

      // Reload module: should reuse globalForPrisma.prisma without creating another client
      vi.resetModules();
      const devPrismaMod2 = await import('../src/config/prisma.js');
      const devClient2 = devPrismaMod2.getDefaultPrismaClient();
      expect(devClient2).toBe(devClient1);
      expect(devNeonSpy).toHaveBeenCalledTimes(1);

      // 3. Clearing globalThis cache + resetting module creates a clean isolated client (no stale state)
      delete globalWithPrisma.prisma;
      vi.resetModules();
      const devPrismaMod3 = await import('../src/config/prisma.js');
      const devClient3 = devPrismaMod3.getDefaultPrismaClient();
      expect(devClient3).not.toBe(devClient1);
      expect(devNeonSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('../src/config/env.js');
      vi.doUnmock('@prisma/adapter-neon');
      vi.doUnmock('../src/generated/prisma/client.js');
      vi.resetModules();

      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }

      if (previousGlobalPrisma === undefined) {
        delete globalWithPrisma.prisma;
      } else {
        globalWithPrisma.prisma = previousGlobalPrisma;
      }
    }
  });

  it('resolveConfiguredTestDatabaseExpectations fails closed unless all 4 test identity vars are set and valid', () => {
    expect(() =>
      resolveConfiguredTestDatabaseExpectations({
        NEON_PROJECT_ID: MOCK_NEON_PROJECT_ID,
      }),
    ).toThrowError(TestDatabaseConfigurationError);

    expect(() =>
      resolveConfiguredTestDatabaseExpectations({
        TEST_DB_NEON_PROJECT_ID: 'proj-test-dedicated-1',
        TEST_DB_EXPECTED_PROJECT_NAME: 'opportunity-scout-test',
        TEST_DB_EXPECTED_BRANCH_ID: '',
        TEST_DB_EXPECTED_ENDPOINT_ID: 'ep-test-mock-002',
      }),
    ).toThrowError(TestDatabaseConfigurationError);

    expect(() =>
      resolveConfiguredTestDatabaseExpectations({
        TEST_DB_NEON_PROJECT_ID: 'proj-test-dedicated-1',
        TEST_DB_EXPECTED_PROJECT_NAME: 'opportunity-scout-test',
        TEST_DB_EXPECTED_BRANCH_ID: 'br-test-dedicated-1',
        TEST_DB_EXPECTED_ENDPOINT_ID: 'not-ep',
      }),
    ).toThrowError(TestDatabaseConfigurationError);

    const parsed = resolveConfiguredTestDatabaseExpectations({
      TEST_DB_NEON_PROJECT_ID: 'proj-test-dedicated-1',
      TEST_DB_EXPECTED_PROJECT_NAME: 'opportunity-scout-test',
      TEST_DB_EXPECTED_BRANCH_ID: 'br-test-dedicated-1',
      TEST_DB_EXPECTED_ENDPOINT_ID: 'EP-TEST-MOCK-002',
    });

    expect(parsed).toEqual({
      projectId: 'proj-test-dedicated-1',
      projectName: 'opportunity-scout-test',
      branchId: 'br-test-dedicated-1',
      branchName: 'aos-m3-6-1-test',
      endpointId: 'ep-test-mock-002',
      databaseName: 'neondb',
    });
  });
});
