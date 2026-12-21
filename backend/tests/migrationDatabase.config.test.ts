import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateEnv } from '../src/config/env.js';
import {
  buildPrismaMigrationConfig,
  isPooledNeonHostname,
  isSchemaOnlyPrismaCliInvocation,
  MigrationConfigurationError,
  redactMigrationErrorText,
  resolveMigrationDatabaseConfig,
} from '../src/config/migrationDatabase.js';
import {
  MigrationExecutionError,
  runPrismaMigrations,
  type SpawnPrismaMigrationRequest,
} from '../src/config/migrationRunner.js';
import { runIsolatedTestMigrations } from '../src/config/testMigrationRunner.js';

const execFileAsync = promisify(execFile);

const MOCK_POOLED_RUNTIME_URL =
  'postgresql://appUser:runtimePwSecret@ep-mock-prod-001-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
const MOCK_DIRECT_MIGRATION_URL =
  'postgresql://migrateUser:migratePwSecret@ep-mock-prod-001.us-east-1.aws.neon.tech/neondb?sslmode=require';
const MOCK_TEST_POOLED_URL =
  'postgresql://testUser:testPwSecret@ep-mock-test-002-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
const MOCK_TEST_DIRECT_URL =
  'postgresql://testUser:testPwSecret@ep-mock-test-002.us-east-1.aws.neon.tech/neondb?sslmode=require';

const tempDirs: string[] = [];

function createTempEnvFile(lines: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-mig-cfg-'));
  tempDirs.push(dir);
  const envPath = path.join(dir, '.env');
  fs.writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8');
  return envPath;
}

function makeRuntimeEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PORT: '5001',
    DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
    NVIDIA_API_KEY: 'nvapi-mock-key-for-unit-tests-only',
    NVIDIA_MODEL: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    NVIDIA_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    FRONTEND_URL: 'https://app.example.com',
    JWT_SECRET: 'a_very_long_32_plus_char_mock_jwt_secret_for_tests',
    JWT_EXPIRES_IN: '24h',
    AUTH_COOKIE_NAME: 'aos_token',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('M3.6.6.1 DIRECT_URL migration validation & Prisma config hardening', () => {
  it('1. rejects missing DIRECT_URL with an actionable error and never falls back to DATABASE_URL', () => {
    let caught: unknown;
    try {
      resolveMigrationDatabaseConfig({
        DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationConfigurationError);
    expect((caught as MigrationConfigurationError).code).toBe('MISSING_DIRECT_URL');
    expect((caught as Error).message).toMatch(/DIRECT_URL is required/i);
    expect((caught as Error).message).toMatch(/DATABASE_URL is never used as a fallback/i);
    expect((caught as Error).message).not.toContain('runtimePwSecret');
  });

  it('2. rejects empty and whitespace-only DIRECT_URL values cleanly', () => {
    for (const emptyValue of ['', '   ', '\t\n']) {
      let caught: unknown;
      try {
        resolveMigrationDatabaseConfig({
          DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
          DIRECT_URL: emptyValue,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(MigrationConfigurationError);
      expect((caught as MigrationConfigurationError).code).toBe('EMPTY_DIRECT_URL');
    }
  });

  it('3. rejects malformed DIRECT_URL values without exposing embedded credentials', () => {
    const malformedCases = [
      'not-a-url',
      'mysql://user:secretPass@ep-mock-prod-001.aws.neon.tech/neondb',
      'postgresql://user:secretPass@/neondb',
      'postgresql://user:secretPass@ep-mock-prod-001.aws.neon.tech/',
      'postgresql://user:secretPass@ep-mock-prod-001.aws.neon.tech/neondb/extra',
    ];

    for (const badUrl of malformedCases) {
      let caught: unknown;
      try {
        resolveMigrationDatabaseConfig({
          DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
          DIRECT_URL: badUrl,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(MigrationConfigurationError);
      expect((caught as MigrationConfigurationError).code).toBe('INVALID_DIRECT_URL');
      expect((caught as Error).message).not.toContain('secretPass');
    }
  });

  it('4. rejects pooled Neon hostnames containing -pooler for migration operations', () => {
    expect(isPooledNeonHostname('ep-mock-prod-001-pooler.us-east-1.aws.neon.tech')).toBe(true);
    expect(isPooledNeonHostname('ep-mock-prod-001-pooler.aws.neon.tech')).toBe(true);
    expect(isPooledNeonHostname('ep-mock-prod-001.us-east-1.aws.neon.tech')).toBe(false);

    let caught: unknown;
    try {
      resolveMigrationDatabaseConfig({
        DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
        DIRECT_URL: MOCK_POOLED_RUNTIME_URL,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MigrationConfigurationError);
    expect((caught as MigrationConfigurationError).code).toBe('DIRECT_URL_MUST_BE_DIRECT');
    expect((caught as Error).message).toMatch(/-pooler/);
    expect((caught as Error).message).not.toContain('runtimePwSecret');
  });

  it('5. accepts a valid direct (non-pooler) Neon endpoint URL', () => {
    const config = resolveMigrationDatabaseConfig({
      DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
      DIRECT_URL: `  ${MOCK_DIRECT_MIGRATION_URL}  `,
    });

    expect(config.directUrl).toBe(MOCK_DIRECT_MIGRATION_URL);
    expect(config.hostname).toBe('ep-mock-prod-001.us-east-1.aws.neon.tech');
    expect(config.databaseName).toBe('neondb');
    expect(config.endpointId).toBe('ep-mock-prod-001');
    expect(config.redactedUrl).toBe(
      'postgresql://ep-mock-prod-001.us-east-1.aws.neon.tech/neondb',
    );
    expect(config.redactedUrl).not.toContain('migratePwSecret');
  });

  it('6. buildPrismaMigrationConfig enforces DIRECT_URL for migrations, never falls back to DATABASE_URL, and preserves schema-only prisma generate', () => {
    // Migration / general config evaluation without DIRECT_URL fails even when DATABASE_URL is present
    expect(() =>
      buildPrismaMigrationConfig(
        { DATABASE_URL: MOCK_POOLED_RUNTIME_URL },
        ['node', '/repo/backend/node_modules/.bin/prisma', 'migrate', 'deploy'],
      ),
    ).toThrowError(MigrationConfigurationError);

    expect(() =>
      buildPrismaMigrationConfig(
        { DATABASE_URL: MOCK_POOLED_RUNTIME_URL, DIRECT_URL: MOCK_POOLED_RUNTIME_URL },
        ['node', '/repo/backend/node_modules/.bin/prisma', 'migrate', 'deploy'],
      ),
    ).toThrowError(/DIRECT_URL must target a direct \(non-pooler\)/);

    // Valid DIRECT_URL returns datasource.url pointing exclusively to DIRECT_URL
    const migrateConfig = buildPrismaMigrationConfig(
      { DATABASE_URL: MOCK_POOLED_RUNTIME_URL, DIRECT_URL: MOCK_DIRECT_MIGRATION_URL },
      ['node', '/repo/backend/node_modules/.bin/prisma', 'migrate', 'deploy'],
    );
    expect(migrateConfig.datasource).toEqual({ url: MOCK_DIRECT_MIGRATION_URL });

    // Schema-only `prisma generate` without DIRECT_URL succeeds without needing DB credentials
    expect(
      isSchemaOnlyPrismaCliInvocation([
        'node',
        '/repo/backend/node_modules/.bin/prisma',
        'generate',
      ]),
    ).toBe(true);
    const generateConfig = buildPrismaMigrationConfig(
      { DATABASE_URL: MOCK_POOLED_RUNTIME_URL },
      ['node', '/repo/backend/node_modules/.bin/prisma', 'generate'],
    );
    expect(generateConfig.datasource).toBeUndefined();

    // If DIRECT_URL IS provided during `prisma generate` and is invalid/pooled, it is still validated
    expect(() =>
      buildPrismaMigrationConfig(
        { DATABASE_URL: MOCK_POOLED_RUNTIME_URL, DIRECT_URL: MOCK_POOLED_RUNTIME_URL },
        ['node', '/repo/backend/node_modules/.bin/prisma', 'generate'],
      ),
    ).toThrowError(MigrationConfigurationError);
  });

  it('7. keeps runtime environment validation unchanged (DIRECT_URL remains optional for app startup)', () => {
    const runtimeEnv = validateEnv(makeRuntimeEnv({ DIRECT_URL: undefined }));
    expect(runtimeEnv.DATABASE_URL).toBe(MOCK_POOLED_RUNTIME_URL);
    expect(runtimeEnv.DIRECT_URL).toBeUndefined();
  });

  it('8. runPrismaMigrations fails before spawning Prisma CLI when configuration is missing/invalid, and propagates only validated DIRECT_URL', async () => {
    const spawnSpy = vi.fn(async (_req: SpawnPrismaMigrationRequest) => ({
      exitCode: 0,
      signal: null,
    }));

    // Missing DIRECT_URL with pooled DATABASE_URL present -> fail BEFORE spawning
    await expect(
      runPrismaMigrations({
        mode: 'deploy',
        env: { DATABASE_URL: MOCK_POOLED_RUNTIME_URL },
        loadDotEnv: false,
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'MISSING_DIRECT_URL' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Explicit empty DIRECT_URL overrides `.env` file rather than silently picking up `.env`
    const envFilePath = createTempEnvFile([
      `DATABASE_URL="${MOCK_POOLED_RUNTIME_URL}"`,
      `DIRECT_URL="${MOCK_DIRECT_MIGRATION_URL}"`,
    ]);
    await expect(
      runPrismaMigrations({
        mode: 'deploy',
        env: { DIRECT_URL: '' },
        envFilePath,
        loadDotEnv: true,
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_DIRECT_URL' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Pooled DIRECT_URL -> fail BEFORE spawning
    await expect(
      runPrismaMigrations({
        mode: 'deploy',
        env: {
          DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
          DIRECT_URL: MOCK_POOLED_RUNTIME_URL,
        },
        loadDotEnv: false,
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'DIRECT_URL_MUST_BE_DIRECT' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Valid DIRECT_URL -> spawns `prisma migrate deploy` with validated DIRECT_URL and stripped DATABASE_URL
    const okResult = await runPrismaMigrations({
      mode: 'deploy',
      env: {
        DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
        DIRECT_URL: MOCK_DIRECT_MIGRATION_URL,
      },
      loadDotEnv: false,
      spawnMigrationProcess: spawnSpy,
    });

    expect(okResult.exitCode).toBe(0);
    expect(okResult.config.directUrl).toBe(MOCK_DIRECT_MIGRATION_URL);
    expect(spawnSpy).toHaveBeenCalledTimes(1);

    const req = spawnSpy.mock.calls[0]![0];
    expect(req.args.slice(-2)).toEqual(['migrate', 'deploy']);
    expect(req.env.DIRECT_URL).toBe(MOCK_DIRECT_MIGRATION_URL);
    expect(req.env.DATABASE_URL).toBeUndefined();

    // Non-zero CLI exit & credential redaction
    const failingSpawn = vi.fn(async () => ({ exitCode: 3, signal: null }));
    await expect(
      runPrismaMigrations({
        mode: 'deploy',
        env: { DIRECT_URL: MOCK_DIRECT_MIGRATION_URL },
        loadDotEnv: false,
        spawnMigrationProcess: failingSpawn,
      }),
    ).rejects.toBeInstanceOf(MigrationExecutionError);

    expect(
      redactMigrationErrorText(new Error(`boom ${MOCK_DIRECT_MIGRATION_URL}`)),
    ).not.toContain('migratePwSecret');
  });

  it('9. isolated test migration runner continues to enforce identity gates and non-pooled TEST_DIRECT_URL', async () => {
    const envFilePath = createTempEnvFile([
      `DATABASE_URL="${MOCK_POOLED_RUNTIME_URL}"`,
      `DIRECT_URL="${MOCK_DIRECT_MIGRATION_URL}"`,
      `TEST_DATABASE_URL="${MOCK_TEST_POOLED_URL}"`,
      `TEST_DIRECT_URL="${MOCK_TEST_DIRECT_URL}"`,
    ]);

    const spawnSpy = vi.fn(async (_req: SpawnPrismaMigrationRequest) => ({
      exitCode: 0,
      signal: null,
    }));

    // Missing opt-in still fails closed
    await expect(
      runIsolatedTestMigrations({
        envFilePath,
        env: {},
        spawnMigrationProcess: spawnSpy,
      }),
    ).rejects.toMatchObject({ code: 'INTEGRATION_TEST_DB_OPT_IN_REQUIRED' });
    expect(spawnSpy).not.toHaveBeenCalled();

    // Verified identity runs `migrate deploy` targeting strictly the isolated test endpoint
    const result = await runIsolatedTestMigrations({
      envFilePath,
      env: { INTEGRATION_TEST_DB_ENABLED: 'true' },
      queryMetadata: async () => ({
        databaseName: 'neondb',
        neonBranchName: 'aos-m3-6-1-test',
        neonEndpointId: 'ep-mock-test-002',
      }),
      spawnMigrationProcess: spawnSpy,
    });

    expect(result.exitCode).toBe(0);
    expect(result.identity.endpointId).toBe('ep-mock-test-002');
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const spawnReq = spawnSpy.mock.calls[0]![0];
    expect(spawnReq.env.DIRECT_URL).toBe(MOCK_TEST_DIRECT_URL);
    expect(spawnReq.env.DATABASE_URL).toBe(MOCK_TEST_POOLED_URL);
  });

  it('10. backend/prisma.config.ts rejects missing DIRECT_URL when loaded by Prisma CLI without DATABASE_URL fallback', async () => {
    const backendDir = path.resolve(import.meta.dirname, '..');
    const prismaConfigPath = path.join(backendDir, 'prisma.config.ts');

    // Run `npx tsx` in an isolated temp cwd (so `backend/.env` is not discovered via cwd)
    // while explicitly passing empty DIRECT_URL + valid pooled DATABASE_URL to confirm
    // `prisma.config.ts` never falls back to DATABASE_URL.
    const emptyCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-prisma-cfg-'));
    tempDirs.push(emptyCwd);

    await expect(
      execFileAsync(
        process.execPath,
        ['--import', path.join(backendDir, 'node_modules/tsx/dist/loader.mjs'), prismaConfigPath],
        {
          cwd: emptyCwd,
          env: {
            PATH: process.env.PATH,
            DATABASE_URL: MOCK_POOLED_RUNTIME_URL,
            DIRECT_URL: '',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 1 });
  });
});
