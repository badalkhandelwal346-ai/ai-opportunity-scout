import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { BadRequestError } from '../utils/appError.js';

export type MigrationConfigErrorCode =
  | 'MISSING_DIRECT_URL'
  | 'EMPTY_DIRECT_URL'
  | 'INVALID_DIRECT_URL'
  | 'DIRECT_URL_MUST_BE_DIRECT';

export interface ValidatedMigrationDatabaseConfig {
  directUrl: string;
  redactedUrl: string;
  hostname: string;
  databaseName: string;
  endpointId: string;
}

export class MigrationConfigurationError extends BadRequestError {
  constructor(message: string, code: MigrationConfigErrorCode) {
    super(message, code);
  }
}

function redactSinglePostgresUrlToken(rawToken: string): string {
  const schemeMatch = rawToken.match(/^(postgresql|postgres):\/\//i);
  const scheme = schemeMatch ? `${schemeMatch[1]!.toLowerCase()}://` : 'postgresql://';
  const rest = schemeMatch ? rawToken.slice(schemeMatch[0].length) : rawToken;
  const atIndex = rest.lastIndexOf('@');
  const hostAndPathRaw = atIndex >= 0 ? rest.slice(atIndex + 1) : rest;
  const withoutQueryOrHash = hostAndPathRaw.split(/[?#]/, 1)[0] ?? '';
  const cleanedHostAndPath = withoutQueryOrHash.replace(/\/+$/, '');

  if (!cleanedHostAndPath) {
    return `${scheme}[redacted-host]`;
  }

  return `${scheme}${cleanedHostAndPath}`;
}

/**
 * Redacts userinfo (including passwords containing `/` or `@`) and query/hash parameters from a PostgreSQL URL.
 */
export function redactMigrationPostgresUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return '[empty-postgres-url]';
  }

  let sanitizedForParse = trimmed;
  if (/^(?:postgres|postgresql):\/\//i.test(trimmed)) {
    const queryIdx = trimmed.indexOf('?');
    const hashIdx = trimmed.indexOf('#');
    const cutIdx =
      queryIdx >= 0 && hashIdx >= 0
        ? Math.min(queryIdx, hashIdx)
        : Math.max(queryIdx, hashIdx);
    const basePart = cutIdx >= 0 ? trimmed.slice(0, cutIdx) : trimmed;
    const schemeIdx = basePart.indexOf('://');
    const authorityAndPath = basePart.slice(schemeIdx + 3);
    const lastAtIdx = authorityAndPath.lastIndexOf('@');
    sanitizedForParse =
      lastAtIdx >= 0
        ? `${basePart.slice(0, schemeIdx + 3)}${authorityAndPath.slice(lastAtIdx + 1)}`
        : basePart;
  }

  try {
    const parsed = new URL(sanitizedForParse);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return '[invalid-postgres-url]';
    }
    const portSuffix = parsed.port ? `:${parsed.port}` : '';
    const dbPath = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    return `${parsed.protocol}//${parsed.hostname}${portSuffix}${dbPath}`;
  } catch {
    if (/^(?:postgres|postgresql):\/\//i.test(trimmed)) {
      return redactSinglePostgresUrlToken(trimmed);
    }
    return '[invalid-postgres-url]';
  }
}

/**
 * Scrubs PostgreSQL URLs, bearer credentials, and key-value secrets before logging or error reporting.
 */
export function redactMigrationErrorText(
  error: unknown,
  fallback = 'Migration configuration error occurred.',
): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : fallback;

  const trimmed = raw.trim();
  if (!trimmed) {
    return fallback;
  }

  return trimmed
    .replace(/(?:postgres|postgresql):\/\/[^\s"'`<>]+/gi, (matchedUrl) =>
      redactSinglePostgresUrlToken(matchedUrl),
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(
      /\b(user(?:name)?|sslpassword|password|passwd|access[_-]?token|refresh[_-]?token|api[_-]?key|apikey|token|secret|credential|authorization|cookie)\b(\s*[:=]\s*)(?:'[^']*'|"[^"]*"|[^\s&;,)"']+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\?[^\s"'`)]+/g, '?[REDACTED]');
}

/**
 * Returns true if the hostname represents a pooled Neon endpoint (contains `-pooler`).
 */
export function isPooledNeonHostname(hostname: string): boolean {
  return hostname.trim().toLowerCase().includes('-pooler');
}

/**
 * Validates `DIRECT_URL` strictly for Prisma migration operations.
 *
 * Security invariants:
 * - Reads ONLY `env.DIRECT_URL`; NEVER falls back to pooled `env.DATABASE_URL`.
 * - Rejects missing, empty, or malformed URLs without exposing embedded credentials.
 * - Rejects pooled Neon hostnames containing `-pooler`.
 */
export function resolveMigrationDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
): ValidatedMigrationDatabaseConfig {
  const rawDirectUrl = env.DIRECT_URL;

  if (rawDirectUrl === undefined) {
    throw new MigrationConfigurationError(
      'DIRECT_URL is required for Prisma migration operations. Pooled DATABASE_URL is never used as a fallback; set DIRECT_URL to a direct (non-pooler) PostgreSQL connection URL.',
      'MISSING_DIRECT_URL',
    );
  }

  const trimmed = rawDirectUrl.trim();
  if (trimmed.length === 0) {
    throw new MigrationConfigurationError(
      'DIRECT_URL must not be empty. Set DIRECT_URL to a direct (non-pooler) PostgreSQL connection URL before running migrations.',
      'EMPTY_DIRECT_URL',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MigrationConfigurationError(
      'DIRECT_URL is not a valid PostgreSQL connection URL.',
      'INVALID_DIRECT_URL',
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new MigrationConfigurationError(
      'DIRECT_URL must use the postgresql:// or postgres:// scheme.',
      'INVALID_DIRECT_URL',
    );
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  if (!hostname) {
    throw new MigrationConfigurationError(
      'DIRECT_URL must specify a valid database hostname.',
      'INVALID_DIRECT_URL',
    );
  }

  const databaseName = parsed.pathname.replace(/^\/+/, '').trim();
  if (!databaseName || databaseName.includes('/')) {
    throw new MigrationConfigurationError(
      'DIRECT_URL must specify a valid single database name in the URL path.',
      'INVALID_DIRECT_URL',
    );
  }

  const redactedUrl = redactMigrationPostgresUrl(trimmed);

  if (isPooledNeonHostname(hostname)) {
    throw new MigrationConfigurationError(
      `DIRECT_URL must target a direct (non-pooler) database endpoint for migrations; pooled hostname containing "-pooler" (${redactedUrl}) is rejected.`,
      'DIRECT_URL_MUST_BE_DIRECT',
    );
  }

  const firstLabel = hostname.split('.')[0]?.trim().toLowerCase() ?? '';
  if (!firstLabel) {
    throw new MigrationConfigurationError(
      `DIRECT_URL could not derive a valid endpoint identifier from hostname "${hostname}".`,
      'INVALID_DIRECT_URL',
    );
  }

  return {
    directUrl: trimmed,
    redactedUrl,
    hostname,
    databaseName,
    endpointId: firstLabel,
  };
}

const SCHEMA_ONLY_PRISMA_SUBCOMMANDS = new Set([
  'generate',
  'format',
  'version',
  '--version',
  '-v',
  '--help',
  '-h',
  'help',
]);

/**
 * Allows schema-only Prisma CLI commands (such as `prisma generate` during container builds)
 * to load `prisma.config.ts` without DB credentials when `DIRECT_URL` is omitted (`undefined`).
 * All migration and database commands still enforce strict `DIRECT_URL` validation.
 */
export function isSchemaOnlyPrismaCliInvocation(argv: readonly string[] = process.argv): boolean {
  const executable = argv[1] ? path.basename(argv[1]).toLowerCase() : '';
  const isPrismaCli =
    executable === 'prisma' ||
    executable === 'prisma.js' ||
    argv.some((arg) => /(?:^|[\\/])prisma(?:[\\/]build[\\/]index\.js)?$/i.test(arg));

  if (!isPrismaCli) {
    return false;
  }

  const argsAfterBinary = argv.slice(2).filter((arg) => !arg.startsWith('-') || arg === '--version' || arg === '-v' || arg === '--help' || arg === '-h');
  const firstToken = argsAfterBinary[0]?.toLowerCase();
  if (!firstToken) {
    return true;
  }

  return SCHEMA_ONLY_PRISMA_SUBCOMMANDS.has(firstToken);
}

/**
 * Resolves a `.env` file path consistently whether invoked from `backend/` or repository root.
 */
export function resolveMigrationEnvFilePath(
  backendRootDir: string,
  cwd: string = process.cwd(),
): string | null {
  const localEnvPath = path.resolve(cwd, '.env');
  if (fs.existsSync(localEnvPath)) {
    return localEnvPath;
  }

  const backendRootEnvPath = path.resolve(backendRootDir, '.env');
  if (fs.existsSync(backendRootEnvPath)) {
    return backendRootEnvPath;
  }

  return null;
}

/**
 * Loads key-value pairs from a `.env` file into `targetEnv` without overwriting keys already
 * present on `targetEnv` (even when explicitly set to empty string).
 */
export function loadDotEnvIntoObjectWithoutOverride(
  envFilePath: string,
  targetEnv: NodeJS.ProcessEnv,
): boolean {
  if (!fs.existsSync(envFilePath)) {
    return false;
  }

  const parsed = dotenv.parse(fs.readFileSync(envFilePath, 'utf8'));
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.prototype.hasOwnProperty.call(targetEnv, key)) {
      targetEnv[key] = value;
    }
  }
  return true;
}

export interface PrismaCliConfigResult {
  schema: string;
  migrations: {
    path: string;
  };
  datasource?: {
    url: string;
  };
}

/**
 * Constructs the Prisma 7 CLI configuration using `DIRECT_URL` exclusively.
 *
 * - Never falls back to `DATABASE_URL` or an empty string.
 * - Omits `datasource` only for schema-only commands (such as `prisma generate`) when
 *   `DIRECT_URL` is unset (`undefined`), so build-time client generation works without DB secrets.
 * - Enforces full `resolveMigrationDatabaseConfig` validation (rejecting missing, empty,
 *   malformed, or `-pooler` URLs) for every migration/DB command and whenever `DIRECT_URL` is present.
 */
export function buildPrismaMigrationConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): PrismaCliConfigResult {
  if (isSchemaOnlyPrismaCliInvocation(argv) && env.DIRECT_URL === undefined) {
    return {
      schema: 'prisma/schema.prisma',
      migrations: {
        path: 'prisma/migrations',
      },
    };
  }

  const resolved = resolveMigrationDatabaseConfig(env);
  return {
    schema: 'prisma/schema.prisma',
    migrations: {
      path: 'prisma/migrations',
    },
    datasource: {
      url: resolved.directUrl,
    },
  };
}
