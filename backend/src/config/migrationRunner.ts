import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../utils/appError.js';
import {
  loadDotEnvIntoObjectWithoutOverride,
  redactMigrationErrorText,
  resolveMigrationDatabaseConfig,
  resolveMigrationEnvFilePath,
  type ValidatedMigrationDatabaseConfig,
} from './migrationDatabase.js';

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

export type PrismaMigrationMode = 'deploy' | 'dev';

export interface RunPrismaMigrationsOptions {
  mode?: PrismaMigrationMode;
  extraArgs?: readonly string[];
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  loadDotEnv?: boolean;
  backendDir?: string;
  prismaCliPath?: string;
  spawnMigrationProcess?: SpawnPrismaMigrationFn;
}

export interface RunPrismaMigrationsResult {
  mode: PrismaMigrationMode;
  config: ValidatedMigrationDatabaseConfig;
  exitCode: 0;
}

export class MigrationExecutionError extends AppError {
  public readonly exitCode: number;
  public readonly signal: NodeJS.Signals | null;

  constructor(
    message: string,
    code = 'MIGRATION_EXECUTION_FAILED',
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
 * Validates `DIRECT_URL` strictly before launching Prisma CLI (`migrate deploy` or `migrate dev`).
 *
 * Safety guarantees:
 * - Never falls back from `DIRECT_URL` to pooled `DATABASE_URL`.
 * - Rejects missing, empty, malformed, or `-pooler` Neon URLs before spawning any subprocess.
 * - Strips `DATABASE_URL` from the migration subprocess environment and injects validated `DIRECT_URL`.
 */
export async function runPrismaMigrations(
  options: RunPrismaMigrationsOptions = {},
): Promise<RunPrismaMigrationsResult> {
  const mode: PrismaMigrationMode = options.mode ?? 'deploy';
  const backendDir = path.resolve(options.backendDir ?? DEFAULT_BACKEND_ROOT_DIR);
  const prismaCliPath = path.resolve(options.prismaCliPath ?? DEFAULT_PRISMA_CLI_ENTRY);
  const targetEnv: NodeJS.ProcessEnv = options.env
    ? { ...options.env }
    : { ...process.env };

  const shouldLoadDotEnv = options.loadDotEnv ?? options.env === undefined;
  if (shouldLoadDotEnv) {
    const resolvedEnvPath =
      options.envFilePath ?? resolveMigrationEnvFilePath(backendDir);
    if (resolvedEnvPath) {
      loadDotEnvIntoObjectWithoutOverride(resolvedEnvPath, targetEnv);
    }
  }

  const config = resolveMigrationDatabaseConfig(targetEnv);

  if (!options.spawnMigrationProcess && !fs.existsSync(prismaCliPath)) {
    throw new MigrationExecutionError(
      'Local Prisma CLI entry was not found; run npm install before executing migrations.',
      'PRISMA_CLI_NOT_FOUND',
      1,
    );
  }

  // Ensure the migration subprocess receives ONLY the validated direct URL and cannot
  // accidentally fall back to pooled `DATABASE_URL`.
  const childEnv: NodeJS.ProcessEnv = {
    ...targetEnv,
    DIRECT_URL: config.directUrl,
  };
  delete childEnv.DATABASE_URL;

  const extraArgs = options.extraArgs ? [...options.extraArgs] : [];
  const spawner = options.spawnMigrationProcess ?? defaultSpawnPrismaMigrationProcess;

  let result: SpawnPrismaMigrationResult;
  try {
    result = await spawner({
      command: process.execPath,
      args: [prismaCliPath, 'migrate', mode, ...extraArgs],
      cwd: backendDir,
      env: childEnv,
    });
  } catch (error) {
    throw new MigrationExecutionError(
      `Failed to launch Prisma migrate ${mode} process (${redactMigrationErrorText(error)}).`,
      'MIGRATION_SPAWN_FAILED',
      1,
    );
  }

  if (result.signal) {
    throw new MigrationExecutionError(
      `Prisma migrate ${mode} process terminated by signal ${result.signal}.`,
      'MIGRATION_SIGNALED',
      1,
      result.signal,
    );
  }

  if (result.exitCode !== 0) {
    const numericCode =
      typeof result.exitCode === 'number' && result.exitCode > 0 ? result.exitCode : 1;
    throw new MigrationExecutionError(
      `Prisma migrate ${mode} exited with code ${String(result.exitCode ?? 'unknown')}.`,
      'MIGRATION_NON_ZERO_EXIT',
      numericCode,
    );
  }

  return {
    mode,
    config,
    exitCode: 0,
  };
}
