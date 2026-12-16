import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  DEFAULT_EXPECTED_TEST_DB_NAME,
  redactDatabaseErrorText,
  resolveTestDatabaseConfig,
  runWithVerifiedTestDatabase,
  TestDatabaseConfigurationError,
  TestDatabaseVerificationError,
  type ValidatedTestDatabaseConfig,
  type VerifiedTestDatabaseIdentity,
  type VerifyTestDatabaseIdentityOptions,
} from './testDatabase.js';
import type { PrismaClient } from '../generated/prisma/client.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Canonical environment file loaded for integration testing and isolated test migrations.
 * `backend/test/.env` is intentionally NOT used or created.
 */
export const DEFAULT_INTEGRATION_ENV_FILE_PATH = path.resolve(currentDir, '../../.env');

const NEON_PROJECT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,120}$/;

export interface LoadIntegrationTestEnvOptions {
  /** Path to `.env` file; defaults to `backend/.env`. */
  envFilePath?: string;
  /** Target environment map; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Require `INTEGRATION_TEST_DB_ENABLED=true` (defaults to `true`). */
  requireOptIn?: boolean;
  /** Require `NEON_API_KEY` and `NEON_PROJECT_ID` upfront (defaults to `false`). */
  requireControlPlaneCredentials?: boolean;
  /** Expected PostgreSQL database name (defaults to `neondb`). */
  expectedDatabaseName?: string;
  /** Reject if `envFilePath` does not exist on disk (defaults to `false`, allowing pure process-env execution). */
  requireEnvFile?: boolean;
}

export interface IntegrationEnvValidationStatus {
  envFilePath: string;
  envFileExists: boolean;
  loadedFromEnvFile: boolean;
  integrationTestDbEnabled: boolean;
  testEndpointId: string;
  testDatabaseName: string;
  devEndpointIds: readonly string[];
  pooledRedactedUrl: string;
  directRedactedUrl: string;
  hasNeonApiKey: boolean;
  hasNeonProjectId: boolean;
}

export interface LoadedIntegrationTestEnv {
  config: ValidatedTestDatabaseConfig;
  status: IntegrationEnvValidationStatus;
}

function applyParsedEnvWithoutOverride(
  targetEnv: NodeJS.ProcessEnv,
  parsed: Record<string, string>,
): void {
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(targetEnv, key)) {
      targetEnv[key] = value;
    }
  }
}

function validateControlPlaneEnvVars(
  env: NodeJS.ProcessEnv,
  requireCredentials: boolean,
): { hasNeonApiKey: boolean; hasNeonProjectId: boolean } {
  const rawApiKey = env.NEON_API_KEY;
  const rawProjectId = env.NEON_PROJECT_ID;
  const trimmedApiKey = rawApiKey?.trim() ?? '';
  const trimmedProjectId = rawProjectId?.trim() ?? '';
  const hasNeonApiKey = trimmedApiKey.length > 0;
  const hasNeonProjectId = trimmedProjectId.length > 0;

  if (rawApiKey !== undefined && trimmedApiKey.length > 0 && /\s/.test(trimmedApiKey)) {
    throw new TestDatabaseConfigurationError(
      'NEON_API_KEY format is invalid (unexpected whitespace).',
      'INVALID_NEON_API_KEY',
    );
  }

  if (
    rawProjectId !== undefined &&
    trimmedProjectId.length > 0 &&
    !NEON_PROJECT_ID_PATTERN.test(trimmedProjectId)
  ) {
    throw new TestDatabaseConfigurationError(
      'NEON_PROJECT_ID format is invalid (expected [a-zA-Z0-9_-]).',
      'INVALID_NEON_PROJECT_ID',
    );
  }

  if (requireCredentials) {
    if (!hasNeonApiKey) {
      throw new TestDatabaseVerificationError(
        'NEON_API_KEY is required and must be non-empty.',
        'NEON_CONTROL_PLANE_CONFIG_REQUIRED',
      );
    }
    if (!hasNeonProjectId) {
      throw new TestDatabaseVerificationError(
        'NEON_PROJECT_ID is required and must be non-empty.',
        'NEON_CONTROL_PLANE_CONFIG_REQUIRED',
      );
    }
  }

  return { hasNeonApiKey, hasNeonProjectId };
}

/**
 * Explicitly loads `backend/.env` using `dotenv` with `override: false` so pre-existing
 * process environment overrides remain intact, then validates required integration test
 * variables without exposing any secret values, connection strings, or API keys.
 *
 * Importing this module has NO top-level `dotenv` side effects.
 */
export function loadIntegrationTestEnv(
  options: LoadIntegrationTestEnvOptions = {},
): LoadedIntegrationTestEnv {
  const envFilePath = path.resolve(options.envFilePath ?? DEFAULT_INTEGRATION_ENV_FILE_PATH);
  const targetEnv = options.env ?? process.env;
  const requireOptIn = options.requireOptIn ?? true;
  const requireControlPlaneCredentials = options.requireControlPlaneCredentials ?? false;
  const expectedDatabaseName =
    options.expectedDatabaseName ?? DEFAULT_EXPECTED_TEST_DB_NAME;

  const envFileExists = fs.existsSync(envFilePath);
  if (options.requireEnvFile && !envFileExists) {
    throw new TestDatabaseConfigurationError(
      `Integration environment file was not found at "${path.basename(envFilePath)}".`,
      'MISSING_INTEGRATION_ENV_FILE',
    );
  }

  let loadedFromEnvFile = false;
  if (envFileExists) {
    if (targetEnv === process.env) {
      const result = dotenv.config({
        path: envFilePath,
        override: false,
        quiet: true,
      });
      if (result.error) {
        throw new TestDatabaseConfigurationError(
          `Failed to load integration environment file (${redactDatabaseErrorText(result.error)}).`,
          'INTEGRATION_ENV_LOAD_FAILED',
        );
      }
      loadedFromEnvFile = true;
    } else {
      try {
        const raw = fs.readFileSync(envFilePath, 'utf8');
        const parsed = dotenv.parse(raw);
        applyParsedEnvWithoutOverride(targetEnv, parsed);
        loadedFromEnvFile = true;
      } catch (error) {
        throw new TestDatabaseConfigurationError(
          `Failed to load integration environment file (${redactDatabaseErrorText(error)}).`,
          'INTEGRATION_ENV_LOAD_FAILED',
        );
      }
    }
  }

  const integrationTestDbEnabled =
    targetEnv.INTEGRATION_TEST_DB_ENABLED?.trim().toLowerCase() === 'true';

  if (requireOptIn && !integrationTestDbEnabled) {
    throw new TestDatabaseVerificationError(
      'Explicit opt-in is required: set INTEGRATION_TEST_DB_ENABLED=true before running isolated integration database operations.',
      'INTEGRATION_TEST_DB_OPT_IN_REQUIRED',
    );
  }

  const config = resolveTestDatabaseConfig(targetEnv, { expectedDatabaseName });
  const { hasNeonApiKey, hasNeonProjectId } = validateControlPlaneEnvVars(
    targetEnv,
    requireControlPlaneCredentials,
  );

  return {
    config,
    status: {
      envFilePath,
      envFileExists,
      loadedFromEnvFile,
      integrationTestDbEnabled,
      testEndpointId: config.endpointId,
      testDatabaseName: config.databaseName,
      devEndpointIds: config.devEndpointIds,
      pooledRedactedUrl: config.pooledInfo.redactedUrl,
      directRedactedUrl: config.directInfo.redactedUrl,
      hasNeonApiKey,
      hasNeonProjectId,
    },
  };
}

/**
 * Formats a secret-free status summary suitable for diagnostics and runner logs.
 */
export function formatIntegrationEnvValidationSummary(
  status: IntegrationEnvValidationStatus,
): string {
  return [
    `envFileLoaded=${String(status.loadedFromEnvFile)}`,
    `optIn=${String(status.integrationTestDbEnabled)}`,
    `testEndpoint=${status.testEndpointId}`,
    `database=${status.testDatabaseName}`,
    `neonApiKeyConfigured=${String(status.hasNeonApiKey)}`,
    `neonProjectIdConfigured=${String(status.hasNeonProjectId)}`,
    `pooled=${status.pooledRedactedUrl}`,
    `direct=${status.directRedactedUrl}`,
  ].join(' ');
}

/**
 * Guaranteed-order integration test runner:
 * 1. Explicitly loads `backend/.env` (`override: false`) via `loadIntegrationTestEnv()`.
 * 2. Verifies database/branch/endpoint identity via `runWithVerifiedTestDatabase()` before
 *    instantiating any `PrismaClient` targeting `TEST_DATABASE_URL`.
 */
export async function runWithIntegrationTestDatabase<T>(
  action: (ctx: {
    client: PrismaClient;
    identity: VerifiedTestDatabaseIdentity;
    config: ValidatedTestDatabaseConfig;
    envStatus: IntegrationEnvValidationStatus;
  }) => Promise<T>,
  options: VerifyTestDatabaseIdentityOptions &
    Pick<
      LoadIntegrationTestEnvOptions,
      'envFilePath' | 'requireControlPlaneCredentials' | 'requireEnvFile'
    > & {
      createClient?: (connectionString: string) => PrismaClient;
    } = {},
): Promise<T> {
  const targetEnv = options.env ?? process.env;
  const loaded = loadIntegrationTestEnv({
    envFilePath: options.envFilePath,
    env: targetEnv,
    requireOptIn: true,
    requireControlPlaneCredentials: options.requireControlPlaneCredentials,
    expectedDatabaseName: options.expectedDatabaseName,
    requireEnvFile: options.requireEnvFile,
  });

  return runWithVerifiedTestDatabase(
    ({ client, identity, config }) =>
      action({
        client,
        identity,
        config,
        envStatus: loaded.status,
      }),
    {
      ...options,
      env: targetEnv,
    },
  );
}
