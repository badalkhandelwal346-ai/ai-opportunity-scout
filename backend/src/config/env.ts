import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { parseDurationToMs } from '../utils/duration.js';
import {
  DEFAULT_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  MAX_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
  MAX_SHUTDOWN_TIMEOUT_MS,
  MIN_SHUTDOWN_TIMEOUT_MS,
} from './shutdownCoordinator.js';
import {
  assertSameSiteDeploymentCompatibility,
  resolveTrustedProxyHops,
  validateOriginUrl,
} from './securityConfig.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const localEnvPath = path.resolve(process.cwd(), '.env');
const backendRootEnvPath = path.resolve(currentDir, '../../.env');

if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath });
} else if (fs.existsSync(backendRootEnvPath)) {
  dotenv.config({ path: backendRootEnvPath });
}

const BASIC_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PLACEHOLDER_SECRET_MARKERS = [
  'replace_with_',
  'paste_your_',
  'your_neon_',
  'your_dev_',
  'your_isolated_',
  'changeme',
  '<your',
  'example_secret',
];

function isPlaceholderCredential(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  if (PLACEHOLDER_SECRET_MARKERS.some((marker) => normalized.includes(marker))) {
    return true;
  }
  if (/^(.)\1{15,}$/.test(normalized)) {
    return true;
  }
  return false;
}

function isLocalDatabaseHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === '0.0.0.0' ||
    normalized.endsWith('.localhost')
  );
}

function validateProductionDatabaseUrl(
  rawUrl: string,
  fieldName: 'DATABASE_URL' | 'DIRECT_URL',
  ctx: z.RefinementCtx,
): void {
  try {
    const parsed = new URL(rawUrl);
    if (isLocalDatabaseHostname(parsed.hostname)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${fieldName} cannot point to a local host (${parsed.hostname}) in production.`,
        path: [fieldName],
      });
    }
    const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
    if (sslmode === 'disable' || sslmode === 'allow' || sslmode === 'prefer') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${fieldName} must not downgrade TLS (sslmode=${sslmode}) in production.`,
        path: [fieldName],
      });
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${fieldName} must be a valid PostgreSQL connection URL.`,
      path: [fieldName],
    });
  }
}

const postgresUrlSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    (val) => val.startsWith('postgresql://') || val.startsWith('postgres://'),
    'Must be a valid postgresql:// or postgres:// connection string',
  );

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(5001),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: postgresUrlSchema,
  DIRECT_URL: postgresUrlSchema.optional(),
  NVIDIA_API_KEY: z.string().trim().min(1, 'NVIDIA_API_KEY is required'),
  NVIDIA_MODEL: z.string().trim().min(1, 'NVIDIA_MODEL is required'),
  NVIDIA_BASE_URL: z
    .string()
    .trim()
    .url('NVIDIA_BASE_URL must be a valid URL')
    .default('https://integrate.api.nvidia.com/v1')
    .transform((url) => url.replace(/\/+$/, '')),
  NVIDIA_TIMEOUT_MS: z.coerce.number().int().min(1000).max(300000).default(120000),
  FRONTEND_URL: z
    .string()
    .trim()
    .default('http://localhost:3000'),
  PUBLIC_BACKEND_URL: z.string().trim().optional(),
  TRUSTED_PROXY_HOPS: z
    .union([z.string(), z.number()])
    .optional()
    .transform((val, ctx) => {
      try {
        return resolveTrustedProxyHops(val);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: error instanceof Error ? error.message : 'Invalid TRUSTED_PROXY_HOPS',
        });
        return z.NEVER;
      }
    }),
  JWT_SECRET: z
    .string()
    .trim()
    .min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z
    .string()
    .trim()
    .default('24h')
    .refine(
      (value) => parseDurationToMs(value) !== null,
      'JWT_EXPIRES_IN must be a valid positive duration such as 15m, 24h, or 7d',
    ),
  AUTH_COOKIE_NAME: z.string().trim().min(1).default('aos_token'),
  ADMIN_EMAILS: z.string().optional().default(''),
  INGESTION_LEASE_DURATION_MS: z.coerce.number().int().min(1000).max(3_600_000).default(120_000),
  INGESTION_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(100).max(1_800_000).default(30_000),
  INGESTION_WORKER_ENABLED: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  INGESTION_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(60_000),
  INGESTION_WORKER_BATCH_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
  INGESTION_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(3),
  INGESTION_DEADLINE_EXPIRATION_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(5_000)
    .max(86_400_000)
    .default(900_000),
  MATCHING_WORKER_ENABLED: z
    .enum(['true', 'false'])
    .optional()
    .default('false')
    .transform((val) => val === 'true'),
  MATCHING_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().min(500).max(86_400_000).default(10_000),
  MATCHING_WORKER_FANOUT_CHUNK_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  MATCHING_WORKER_JOB_BATCH_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
  MATCHING_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
  MATCHING_WORKER_LEASE_DURATION_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(90_000),
  MATCHING_WORKER_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().min(100).max(1_800_000).default(20_000),
  MATCHING_WORKER_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(300_000),
  MATCHING_WORKER_RECONCILE_BATCH_LIMIT: z.coerce.number().int().min(1).max(500).default(50),
  MATCHING_WORKER_SUPPRESSION_TTL_MS: z.coerce.number().int().min(1_000).max(604_800_000).default(21_600_000),
  MATCHING_WORKER_MAX_STALE_DEFERRALS: z.coerce.number().int().min(1).max(50).default(5),
  MATCHING_WORKER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(3),
  SHUTDOWN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(MIN_SHUTDOWN_TIMEOUT_MS)
    .max(MAX_SHUTDOWN_TIMEOUT_MS)
    .default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
  SHUTDOWN_FORCE_EXIT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(MIN_SHUTDOWN_TIMEOUT_MS + 1)
    .max(MAX_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS)
    .optional(),
  LOG_LEVEL: z
    .enum(['debug', 'info', 'warn', 'error', 'silent'])
    .optional(),
  READY_CHECK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(100)
    .max(30_000)
    .default(3_000),
  INGESTION_WORKER_HEALTH_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional(),
  MATCHING_WORKER_HEALTH_PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .optional(),
  METRICS_LOG_INTERVAL_MS: z.coerce
    .number()
    .int()
    .refine(
      (val) => val === 0 || (val >= 5_000 && val <= 86_400_000),
      'METRICS_LOG_INTERVAL_MS must be 0 (disabled) or between 5000 and 86400000 ms',
    )
    .default(0),
  INTEGRATION_TEST_DB_ENABLED: z.string().trim().optional(),
  TEST_DATABASE_URL: z.string().trim().optional(),
  TEST_DIRECT_URL: z.string().trim().optional(),
}).refine(
  (env) => env.INGESTION_HEARTBEAT_INTERVAL_MS < env.INGESTION_LEASE_DURATION_MS,
  {
    message: 'INGESTION_HEARTBEAT_INTERVAL_MS must be strictly less than INGESTION_LEASE_DURATION_MS',
    path: ['INGESTION_HEARTBEAT_INTERVAL_MS'],
  },
).refine(
  (env) => env.MATCHING_WORKER_HEARTBEAT_INTERVAL_MS < env.MATCHING_WORKER_LEASE_DURATION_MS,
  {
    message: 'MATCHING_WORKER_HEARTBEAT_INTERVAL_MS must be strictly less than MATCHING_WORKER_LEASE_DURATION_MS',
    path: ['MATCHING_WORKER_HEARTBEAT_INTERVAL_MS'],
  },
).superRefine((env, ctx) => {
  const isProduction = env.NODE_ENV === 'production';

  let normalizedFrontendOrigin: string | null = null;
  try {
    normalizedFrontendOrigin = validateOriginUrl(env.FRONTEND_URL, {
      name: 'FRONTEND_URL',
      requireHttps: isProduction,
    });
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : 'Invalid FRONTEND_URL',
      path: ['FRONTEND_URL'],
    });
  }

  if (env.PUBLIC_BACKEND_URL !== undefined) {
    try {
      const normalizedBackendOrigin = validateOriginUrl(env.PUBLIC_BACKEND_URL, {
        name: 'PUBLIC_BACKEND_URL',
        requireHttps: isProduction,
      });
      if (normalizedFrontendOrigin) {
        assertSameSiteDeploymentCompatibility(
          normalizedFrontendOrigin,
          normalizedBackendOrigin,
        );
      }
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : 'Invalid PUBLIC_BACKEND_URL',
        path: ['PUBLIC_BACKEND_URL'],
      });
    }
  }

  const effectiveForceExitTimeoutMs =
    env.SHUTDOWN_FORCE_EXIT_TIMEOUT_MS ??
    Math.max(DEFAULT_SHUTDOWN_FORCE_EXIT_TIMEOUT_MS, env.SHUTDOWN_TIMEOUT_MS + 5_000);
  if (effectiveForceExitTimeoutMs <= env.SHUTDOWN_TIMEOUT_MS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `SHUTDOWN_FORCE_EXIT_TIMEOUT_MS (${effectiveForceExitTimeoutMs}) must be strictly greater than SHUTDOWN_TIMEOUT_MS (${env.SHUTDOWN_TIMEOUT_MS}).`,
      path: ['SHUTDOWN_FORCE_EXIT_TIMEOUT_MS'],
    });
  }

  for (const email of parseAdminEmails(env.ADMIN_EMAILS)) {
    if (!BASIC_EMAIL_REGEX.test(email)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `ADMIN_EMAILS contains an invalid email address: "${email}".`,
        path: ['ADMIN_EMAILS'],
      });
      break;
    }
  }

  const runtimeUrls = new Set(
    [env.DATABASE_URL, env.DIRECT_URL].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    ),
  );
  if (env.TEST_DATABASE_URL && runtimeUrls.has(env.TEST_DATABASE_URL)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TEST_DATABASE_URL must never match runtime DATABASE_URL or DIRECT_URL.',
      path: ['TEST_DATABASE_URL'],
    });
  }
  if (env.TEST_DIRECT_URL && runtimeUrls.has(env.TEST_DIRECT_URL)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TEST_DIRECT_URL must never match runtime DATABASE_URL or DIRECT_URL.',
      path: ['TEST_DIRECT_URL'],
    });
  }

  if (
    env.INGESTION_WORKER_HEALTH_PORT !== undefined &&
    env.INGESTION_WORKER_HEALTH_PORT === env.PORT
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'INGESTION_WORKER_HEALTH_PORT must differ from API PORT.',
      path: ['INGESTION_WORKER_HEALTH_PORT'],
    });
  }
  if (
    env.MATCHING_WORKER_HEALTH_PORT !== undefined &&
    env.MATCHING_WORKER_HEALTH_PORT === env.PORT
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'MATCHING_WORKER_HEALTH_PORT must differ from API PORT.',
      path: ['MATCHING_WORKER_HEALTH_PORT'],
    });
  }
  if (
    env.INGESTION_WORKER_HEALTH_PORT !== undefined &&
    env.MATCHING_WORKER_HEALTH_PORT !== undefined &&
    env.INGESTION_WORKER_HEALTH_PORT === env.MATCHING_WORKER_HEALTH_PORT
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'INGESTION_WORKER_HEALTH_PORT and MATCHING_WORKER_HEALTH_PORT must differ.',
      path: ['MATCHING_WORKER_HEALTH_PORT'],
    });
  }

  if (isProduction) {
    if (env.INTEGRATION_TEST_DB_ENABLED?.toLowerCase() === 'true') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'INTEGRATION_TEST_DB_ENABLED must never be "true" when NODE_ENV=production.',
        path: ['INTEGRATION_TEST_DB_ENABLED'],
      });
    }

    if (!env.NVIDIA_BASE_URL.startsWith('https://')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'NVIDIA_BASE_URL must use https:// when NODE_ENV=production.',
        path: ['NVIDIA_BASE_URL'],
      });
    }

    if (isPlaceholderCredential(env.JWT_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'JWT_SECRET cannot use a template placeholder or repeated-character secret in production.',
        path: ['JWT_SECRET'],
      });
    }

    if (isPlaceholderCredential(env.NVIDIA_API_KEY)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'NVIDIA_API_KEY cannot use a template placeholder value in production.',
        path: ['NVIDIA_API_KEY'],
      });
    }

    validateProductionDatabaseUrl(env.DATABASE_URL, 'DATABASE_URL', ctx);
    if (env.DIRECT_URL) {
      validateProductionDatabaseUrl(env.DIRECT_URL, 'DIRECT_URL', ctx);
    }
  }
});

export function parseAdminEmails(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const unique = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (normalized.length > 0) {
      unique.add(normalized);
    }
  }
  return Array.from(unique);
}

export type AppEnv = z.infer<typeof envSchema>;

export function validateEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid environment configuration:\n- ${issues.join('\n- ')}`);
  }
  return parsed.data;
}

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = validateEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCacheForTesting(): void {
  cachedEnv = null;
}
