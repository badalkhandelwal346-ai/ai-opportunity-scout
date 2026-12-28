import type { Prisma } from '../generated/prisma/client.js';
import { abortableSleep, type SleepFunction } from '../ingestion/rateLimiter.js';
import {
  deriveAdvisoryLockPair,
  type AdvisoryLockPair,
} from '../services/opportunity.service.js';
import { HYBRID_SCORING_VERSION } from './hybridEngine.js';
import { SEMANTIC_PROMPT_VERSION } from './semanticTypes.js';

export const DEFAULT_MATCHING_CONFIG_VERSION =
  `${HYBRID_SCORING_VERSION}|${SEMANTIC_PROMPT_VERSION}` as const;

export const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 10_000;
export const DEFAULT_DB_LOCK_TIMEOUT_MS = 3_000;
export const DEFAULT_TRANSIENT_DB_MAX_RETRIES = 3;
export const DEFAULT_TRANSIENT_DB_BASE_DELAY_MS = 25;
export const DEFAULT_TRANSIENT_DB_MAX_DELAY_MS = 400;

export const NEON_MATCHING_TX_OPTIONS = {
  maxWait: 15_000,
  timeout: 30_000,
} as const;

export function buildMatchingPairAdvisoryLock(
  profileId: string,
  opportunityId: string,
): AdvisoryLockPair {
  return deriveAdvisoryLockPair(`opportunity-match:${profileId}\0${opportunityId}`);
}

export function parsePgBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new Error(`Invalid BigInt database column value: ${String(value)}`);
}

/**
 * Sets transaction-local PostgreSQL `lock_timeout` and `statement_timeout` safely using
 * parameterized `set_config(..., is_local => true)`.
 */
export async function applyTransactionTimeouts(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  options: { statementTimeoutMs?: number; lockTimeoutMs?: number } = {},
): Promise<void> {
  const statementTimeoutMs = Math.max(
    100,
    Math.min(60_000, Math.floor(options.statementTimeoutMs ?? DEFAULT_DB_STATEMENT_TIMEOUT_MS)),
  );
  const lockTimeoutMs = Math.max(
    50,
    Math.min(30_000, Math.floor(options.lockTimeoutMs ?? DEFAULT_DB_LOCK_TIMEOUT_MS)),
  );

  await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(lockTimeoutMs)}, true), set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`;
}

function extractPgSqlState(error: unknown): string | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const obj = error as {
    code?: unknown;
    meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown } } };
    cause?: unknown;
  };

  if (typeof obj.code === 'string' && /^[0-9A-Z]{5}$/.test(obj.code)) {
    return obj.code;
  }
  if (obj.meta) {
    if (typeof obj.meta.code === 'string') {
      return obj.meta.code;
    }
    const original = obj.meta.driverAdapterError?.cause?.originalCode;
    if (typeof original === 'string') {
      return original;
    }
  }
  if (obj.cause && obj.cause !== error) {
    return extractPgSqlState(obj.cause);
  }
  return null;
}

function extractPrismaCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const obj = error as { code?: unknown };
  if (typeof obj.code === 'string' && /^P\d{4}$/.test(obj.code)) {
    return obj.code;
  }
  return null;
}

/**
 * Identifies retryable PostgreSQL lock/serialization failures:
 * - `40P01` (deadlock_detected)
 * - `40001` (serialization_failure)
 * - `55P03` (lock_not_available / lock_timeout)
 * - Prisma `P2034` (write conflict / deadlock)
 */
export function isTransientDbConflictError(error: unknown): boolean {
  const sqlState = extractPgSqlState(error);
  if (sqlState === '40P01' || sqlState === '40001' || sqlState === '55P03') {
    return true;
  }
  const prismaCode = extractPrismaCode(error);
  if (prismaCode === 'P2034') {
    return true;
  }
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  return (
    message.includes('deadlock detected') ||
    message.includes('could not serialize access') ||
    message.includes('canceling statement due to lock timeout')
  );
}

/**
 * Identifies database outages or timeouts that must fail closed rather than falling back to
 * uncoordinated in-memory state.
 */
export function isCoordinatorUnavailableError(error: unknown): boolean {
  const sqlState = extractPgSqlState(error);
  if (
    sqlState === '55P03' ||
    sqlState === '57014' ||
    sqlState === '53300' ||
    sqlState === '57P01' ||
    (sqlState !== null && sqlState.startsWith('08'))
  ) {
    return true;
  }
  const prismaCode = extractPrismaCode(error);
  if (
    prismaCode === 'P1001' ||
    prismaCode === 'P1002' ||
    prismaCode === 'P1008' ||
    prismaCode === 'P1017' ||
    prismaCode === 'P2024'
  ) {
    return true;
  }
  const message =
    error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
  return (
    message.includes('econnrefused') ||
    message.includes('enotfound') ||
    message.includes('connection terminated') ||
    message.includes('connection timeout') ||
    message.includes('statement timeout') ||
    message.includes('lock timeout') ||
    message.includes("can't reach database")
  );
}

export interface RunWithTransientDbRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  sleep?: SleepFunction;
  random?: () => number;
}

export async function runWithTransientDbRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RunWithTransientDbRetryOptions = {},
): Promise<T> {
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_TRANSIENT_DB_MAX_RETRIES);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? DEFAULT_TRANSIENT_DB_BASE_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? DEFAULT_TRANSIENT_DB_MAX_DELAY_MS);
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? (() => Math.random());

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Operation aborted.');
    }

    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (!isTransientDbConflictError(error) || attempt >= maxRetries) {
        throw error;
      }
      const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.floor(random() * Math.max(1, exp));
      const delayMs = Math.min(maxDelayMs, exp + jitter);
      await sleep(delayMs, options.signal);
    }
  }

  throw lastError;
}
