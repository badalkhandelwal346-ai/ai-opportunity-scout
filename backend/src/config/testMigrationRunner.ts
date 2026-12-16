import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type IntegrationEnvValidationStatus,
  loadIntegrationTestEnv,
} from './integrationEnv.js';
import {
  DEFAULT_EXPECTED_TEST_BRANCH_NAME,
  DEFAULT_EXPECTED_TEST_DB_NAME,
  DEFAULT_EXPECTED_TEST_PROJECT_NAME,
  type NeonFetchLike,
  parsePostgresConnectionUrl,
  type QueryTestDatabaseIdentityFn,
  redactDatabaseErrorText,
  resolveTestDatabaseConfig,
  TestDatabaseVerificationError,
  type ValidatedTestDatabaseConfig,
  type VerifiedTestDatabaseIdentity,
  type VerifyNeonControlPlaneFn,
  verifyTestDatabaseIdentity,
} from './testDatabase.js';
import { AppError } from '../utils/appError.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BACKEND_ROOT_DIR = path.resolve(currentDir, '../..');
export const DEFAULT_PRISMA_CLI_ENTRY = path.resolve(
  DEFAULT_BACKEND_ROOT_DIR,
  'node_modules/prisma/build/index.js',
);

export interface SpawnPrismaMigrationRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface SpawnPrismaMigrationResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export type SpawnPrismaMigrationFn = (
  request: SpawnPrismaMigrationRequest,
) => Promise<SpawnPrismaMigrationResult>;

export interface RunIsolatedTestMigrationsOptions {
  envFilePath?: string;
  env?: NodeJS.ProcessEnv;
  backendDir?: string;
  prismaCliPath?: string;
  expectedDatabaseName?: string;
  expectedProjectName?: string;
  expectedBranchName?: string;
  requireControlPlaneCredentials?: boolean;
  queryMetadata?: QueryTestDatabaseIdentityFn;
  verifyControlPlane?: VerifyNeonControlPlaneFn;
  neonFetchImpl?: NeonFetchLike;
  neonApiTimeoutMs?: number;
  spawnMigrationProcess?: SpawnPrismaMigrationFn;
}

export interface RunIsolatedTestMigrationsResult {
  envStatus: IntegrationEnvValidationStatus;
  config: ValidatedTestDatabaseConfig;
  identity: VerifiedTestDatabaseIdentity;
  exitCode: 0;
}

export class TestMigrationExecutionError extends AppError {
  public readonly exitCode: number;
  public readonly signal: NodeJS.Signals | null;

  constructor(
    message: string,
    code = 'TEST_MIGRATION_FAILED',
    exitCode = 1,
    signal: NodeJS.Signals | null = null,
  ) {
    super(message, 500, code);
    this.exitCode = exitCode;
    this.signal = signal;
  }
}

export async function defaultSpawnPrismaMigrationProcess(
  request: SpawnPrismaMigrationRequest,
): Promise<SpawnPrismaMigrationResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      stdio: 'inherit',
      shell: false,
    });

    child.once('error', (error) => {
      reject(error);
    });

    child.once('exit', (exitCode, signal) => {
      resolve({ exitCode, signal });
    });
  });
}

/**
 * Safely executes `prisma migrate deploy` exclusively against the verified Neon test branch.
 *
 * Isolation guarantees:
 * 1. Loads `backend/.env` (`override: false`) and enforces `INTEGRATION_TEST_DB_ENABLED=true`.
 * 2. Validates `TEST_DATABASE_URL` and `TEST_DIRECT_URL` via `resolveTestDatabaseConfig()`.
 * 3. Fails closed in `verifyTestDatabaseIdentity()` BEFORE spawning any migration child process.
 * 4. Runs `prisma migrate deploy` only with child-process `DIRECT_URL = config.testDirectUrl` and
 *    `DATABASE_URL = config.testDatabaseUrl`, preventing `prisma.config.ts` from targeting dev.
 */
export async function runIsolatedTestMigrations(
  options: RunIsolatedTestMigrationsOptions = {},
): Promise<RunIsolatedTestMigrationsResult> {
  const targetEnv: NodeJS.ProcessEnv = options.env
    ? { ...options.env }
    : { ...process.env };
  const backendDir = path.resolve(options.backendDir ?? DEFAULT_BACKEND_ROOT_DIR);
  const prismaCliPath = path.resolve(options.prismaCliPath ?? DEFAULT_PRISMA_CLI_ENTRY);
  const expectedDatabaseName =
    options.expectedDatabaseName ?? DEFAULT_EXPECTED_TEST_DB_NAME;
  const expectedProjectName =
    options.expectedProjectName ?? DEFAULT_EXPECTED_TEST_PROJECT_NAME;
  const expectedBranchName =
    options.expectedBranchName ?? DEFAULT_EXPECTED_TEST_BRANCH_NAME;

  const { status: envStatus } = loadIntegrationTestEnv({
    envFilePath: options.envFilePath,
    env: targetEnv,
    requireOptIn: true,
    requireControlPlaneCredentials: options.requireControlPlaneCredentials ?? false,
    expectedDatabaseName,
  });

  const config = resolveTestDatabaseConfig(targetEnv, { expectedDatabaseName });

  const { identity } = await verifyTestDatabaseIdentity({
    env: targetEnv,
    expectedDatabaseName,
    expectedProjectName,
    expectedBranchName,
    queryMetadata: options.queryMetadata,
    verifyControlPlane: options.verifyControlPlane,
    neonFetchImpl: options.neonFetchImpl,
    neonApiTimeoutMs: options.neonApiTimeoutMs,
  });

  if (!options.spawnMigrationProcess && !fs.existsSync(prismaCliPath)) {
    throw new TestMigrationExecutionError(
      'Local Prisma CLI entry was not found; run npm install before migrating the test database.',
      'PRISMA_CLI_NOT_FOUND',
      1,
    );
  }

  // Construct child environment overriding BOTH DIRECT_URL and DATABASE_URL with verified
  // test URLs so `prisma.config.ts` (`dotenv/config` with `override: false`) targets only the test branch.
  const childEnv: NodeJS.ProcessEnv = {
    ...targetEnv,
    DIRECT_URL: config.testDirectUrl,
    DATABASE_URL: config.testDatabaseUrl,
  };

  const childDirectInfo = parsePostgresConnectionUrl(
    childEnv.DIRECT_URL,
    'DIRECT_URL',
    'TEST_DIRECT',
  );
  const childPooledInfo = parsePostgresConnectionUrl(
    childEnv.DATABASE_URL,
    'DATABASE_URL',
    'TEST_DATABASE',
  );

  if (
    childDirectInfo.endpointId !== identity.endpointId ||
    childPooledInfo.endpointId !== identity.endpointId ||
    config.devEndpointIds.includes(childDirectInfo.endpointId) ||
    config.devEndpointIds.includes(childPooledInfo.endpointId)
  ) {
    throw createTestMigrationAbortError();
  }

  const spawner = options.spawnMigrationProcess ?? defaultSpawnPrismaMigrationProcess;

  let result: SpawnPrismaMigrationResult;
  try {
    result = await spawner({
      command: process.execPath,
      args: [prismaCliPath, 'migrate', 'deploy'],
      cwd: backendDir,
      env: childEnv,
    });
  } catch (error) {
    throw new TestMigrationExecutionError(
      `Failed to launch isolated test migration process (${redactDatabaseErrorText(error)}).`,
      'TEST_MIGRATION_SPAWN_FAILED',
      1,
    );
  }

  if (result.signal) {
    throw new TestMigrationExecutionError(
      `Isolated test migration process terminated by signal ${result.signal}.`,
      'TEST_MIGRATION_SIGNALED',
      1,
      result.signal,
    );
  }

  if (result.exitCode !== 0) {
    const numericCode =
      typeof result.exitCode === 'number' && result.exitCode > 0 ? result.exitCode : 1;
    throw new TestMigrationExecutionError(
      `Isolated test migration process exited with code ${String(result.exitCode ?? 'unknown')}.`,
      'TEST_MIGRATION_NON_ZERO_EXIT',
      numericCode,
    );
  }

  return {
    envStatus,
    config,
    identity,
    exitCode: 0,
  };
}

function createTestMigrationAbortError(): TestDatabaseVerificationError {
  return new TestDatabaseVerificationError(
    'Refusing test migration: child process environment failed isolated test endpoint verification.',
    'TEST_MIGRATION_ISOLATION_ABORTED',
  );
}
