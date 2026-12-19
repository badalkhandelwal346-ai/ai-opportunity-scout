import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';
import { parseDurationToMs } from '../utils/duration.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const localEnvPath = path.resolve(process.cwd(), '.env');
const backendRootEnvPath = path.resolve(currentDir, '../../.env');

if (fs.existsSync(localEnvPath)) {
  dotenv.config({ path: localEnvPath });
} else if (fs.existsSync(backendRootEnvPath)) {
  dotenv.config({ path: backendRootEnvPath });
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
    .url('FRONTEND_URL must be a valid URL')
    .default('http://localhost:3000'),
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
}).refine(
  (env) => env.INGESTION_HEARTBEAT_INTERVAL_MS < env.INGESTION_LEASE_DURATION_MS,
  {
    message: 'INGESTION_HEARTBEAT_INTERVAL_MS must be strictly less than INGESTION_LEASE_DURATION_MS',
    path: ['INGESTION_HEARTBEAT_INTERVAL_MS'],
  },
);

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
