import { randomUUID } from 'node:crypto';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { defaultMetrics } from '../config/metrics.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import { ShutdownAbortedError } from '../config/shutdownCoordinator.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type {
  AiProviderCircuitState,
  AiRequestPriorityClass,
} from '../generated/prisma/enums.js';
import type { NemotronGatewayLike } from '../matching/hybridEngine.js';
import {
  applyTransactionTimeouts,
  isCoordinatorUnavailableError,
  parsePgBigInt,
} from '../matching/dbTransaction.js';
import { AppError, ServiceUnavailableError } from '../utils/appError.js';
import { serializeSafeError } from '../utils/redaction.js';
import {
  attachNemotronErrorMetadata,
  getNemotronErrorMetadata,
  type NemotronCompletionRequest,
  type NemotronCompletionResult,
} from './nemotronGateway.js';

export const DEFAULT_AI_PROVIDER_KEY = 'nvidia-nim';
export const DEFAULT_PROVIDER_MAX_CONCURRENT = 4;
export const DEFAULT_INTERACTIVE_RESERVED_SLICE = 1;
export const DEFAULT_PROVIDER_RPM_LIMIT = 40;
export const DEFAULT_PROVIDER_TPM_LIMIT = 120_000;
export const DEFAULT_CIRCUIT_OPEN_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;
export const DEFAULT_FATAL_CONFIG_COOLDOWN_MS = 300_000;
export const DEFAULT_PROVIDER_LEASE_TTL_MS = 60_000;
export const DEFAULT_COORDINATOR_TX_TIMEOUT_MS = 5_000;
export const DEFAULT_COORDINATOR_LOCK_TIMEOUT_MS = 2_000;

export type ProviderRejectionCode =
  | 'PROVIDER_CIRCUIT_OPEN'
  | 'HALF_OPEN_PROBE_IN_FLIGHT'
  | 'AI_BUDGET_CONCURRENCY_EXHAUSTED'
  | 'AI_BUDGET_RPM_EXHAUSTED'
  | 'AI_BUDGET_TPM_EXHAUSTED'
  | 'AI_BUDGET_COORDINATOR_UNAVAILABLE';

export type ProviderOutcomeKind =
  | 'success'
  | 'transient_failure'
  | 'rate_limited'
  | 'fatal_config'
  | 'shutdown_aborted';

export interface ReservedProviderLease {
  leaseId: string;
  leaseToken: string;
  providerKey: string;
  priorityClass: AiRequestPriorityClass;
  circuitEpoch: bigint;
  isHalfOpenProbe: boolean;
  estimatedTokens: number;
  circuitState: AiProviderCircuitState;
  expiresAt: Date;
}

export interface RecordProviderOutcomeInput {
  providerKey?: string;
  leaseId: string;
  leaseToken: string;
  priorityClass: AiRequestPriorityClass;
  kind: ProviderOutcomeKind;
  actualTokens?: number;
}

export interface RecordProviderOutcomeResult {
  applied: boolean;
  reason: 'APPLIED' | 'STALE_EPOCH_OR_EXPIRED_LEASE';
  circuitState: AiProviderCircuitState;
  circuitEpoch: bigint;
}

export interface ReserveProviderRequestInput {
  providerKey?: string;
  priorityClass: AiRequestPriorityClass;
  ownerId: string;
  estimatedTokens?: number;
  leaseTtlMs?: number;
  signal?: AbortSignal;
}

export interface ProviderBudgetCoordinatorConfig {
  providerKey?: string;
  maxConcurrent?: number;
  interactiveReservedSlice?: number;
  rpmLimit?: number;
  tpmLimit?: number;
  openThreshold?: number;
  cooldownMs?: number;
  fatalCooldownMs?: number;
  leaseTtlMs?: number;
  txTimeoutMs?: number;
  lockTimeoutMs?: number;
  logger?: StructuredLogger;
}

interface RawBudgetStateRow {
  providerKey: string;
  circuitState: AiProviderCircuitState;
  circuitEpoch: bigint | number | string;
  maxConcurrent: number;
  interactiveReservedSlice: number;
  rpmLimit: number;
  tpmLimit: number;
  windowStartedAt: Date | string;
  windowRequestCount: number;
  windowTokenCount: number;
  consecutiveFailures: number;
  consecutive429s: number;
  openUntil: Date | string | null;
  halfOpenProbeInFlight: boolean;
  halfOpenProbeLeaseId: string | null;
  dbNow: Date | string;
}

interface RawActiveLeaseRow {
  id: string;
  priorityClass: AiRequestPriorityClass;
  isHalfOpenProbe: boolean;
}

interface RawDeletedLeaseRow {
  circuitEpoch: bigint | number | string;
  isHalfOpenProbe: boolean;
  estimatedTokens: number;
}

export class ProviderBudgetRejectedError extends ServiceUnavailableError {
  public readonly retryAfterMs: number | null;

  constructor(
    message: string,
    code: ProviderRejectionCode,
    retryAfterMs: number | null = null,
  ) {
    super(message, code);
    this.retryAfterMs = retryAfterMs;
  }
}

function createRejectedBudgetError(
  message: string,
  code: ProviderRejectionCode,
  retryAfterMs: number | null = null,
): ProviderBudgetRejectedError {
  const err = new ProviderBudgetRejectedError(message, code, retryAfterMs);
  return attachNemotronErrorMetadata(err, {
    origin: 'provider_transient',
    failureCategory:
      code === 'AI_BUDGET_COORDINATOR_UNAVAILABLE'
        ? 'upstream_error'
        : 'rate_limited',
    retryable: true,
    fallbackEligible: true,
    httpStatus: code === 'AI_BUDGET_COORDINATOR_UNAVAILABLE' ? 503 : 429,
  });
}

function toEpochMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function estimateChatRequestTokens(request: Pick<NemotronCompletionRequest, 'messages' | 'maxTokens'>): number {
  let chars = 0;
  for (const msg of request.messages) {
    chars += msg.content.length + 16;
  }
  const inputTokens = Math.max(1, Math.ceil(chars / 3.5));
  return inputTokens + Math.max(0, request.maxTokens);
}

export function classifyGatewayErrorToProviderOutcome(error: unknown): ProviderOutcomeKind {
  if (error instanceof ShutdownAbortedError) {
    return 'shutdown_aborted';
  }
  if (error instanceof AppError && error.code === 'SHUTDOWN_ABORTED') {
    return 'shutdown_aborted';
  }
  if (error instanceof AppError && error.code === 'REQUEST_ABORTED') {
    return 'shutdown_aborted';
  }
  if (
    error &&
    typeof error === 'object' &&
    'name' in error &&
    (error as { name?: unknown }).name === 'AbortError'
  ) {
    return 'shutdown_aborted';
  }

  const meta = getNemotronErrorMetadata(error);
  if (meta) {
    if (meta.origin === 'cancelled') {
      return 'shutdown_aborted';
    }
    if (meta.origin === 'provider_config') {
      return 'fatal_config';
    }
    if (meta.origin === 'local') {
      // Missing/invalid credentials when resolving env should still release lease cleanly without
      // corrupting NVIDIA circuit metrics unless provider rejected credentials remotely.
      return 'shutdown_aborted';
    }
    if (meta.failureCategory === 'rate_limited') {
      return 'rate_limited';
    }
    return 'transient_failure';
  }

  if (error instanceof AppError && error.statusCode === 429) {
    return 'rate_limited';
  }

  return 'transient_failure';
}

export class ProviderBudgetCoordinator {
  private readonly db: PrismaClient;
  private readonly defaultProviderKey: string;
  private readonly maxConcurrent: number;
  private readonly interactiveReservedSlice: number;
  private readonly rpmLimit: number;
  private readonly tpmLimit: number;
  private readonly openThreshold: number;
  private readonly cooldownMs: number;
  private readonly fatalCooldownMs: number;
  private readonly defaultLeaseTtlMs: number;
  private readonly txTimeoutMs: number;
  private readonly lockTimeoutMs: number;
  private readonly logger: StructuredLogger;

  constructor(
    db: PrismaClient = defaultPrisma,
    config: ProviderBudgetCoordinatorConfig = {},
  ) {
    this.db = db;
    this.defaultProviderKey = config.providerKey ?? DEFAULT_AI_PROVIDER_KEY;
    this.maxConcurrent = Math.max(1, config.maxConcurrent ?? DEFAULT_PROVIDER_MAX_CONCURRENT);
    this.interactiveReservedSlice = Math.max(
      0,
      Math.min(
        this.maxConcurrent - 1,
        config.interactiveReservedSlice ?? DEFAULT_INTERACTIVE_RESERVED_SLICE,
      ),
    );
    this.rpmLimit = Math.max(1, config.rpmLimit ?? DEFAULT_PROVIDER_RPM_LIMIT);
    this.tpmLimit = Math.max(1, config.tpmLimit ?? DEFAULT_PROVIDER_TPM_LIMIT);
    this.openThreshold = Math.max(1, config.openThreshold ?? DEFAULT_CIRCUIT_OPEN_THRESHOLD);
    this.cooldownMs = Math.max(100, config.cooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS);
    this.fatalCooldownMs = Math.max(
      this.cooldownMs,
      config.fatalCooldownMs ?? DEFAULT_FATAL_CONFIG_COOLDOWN_MS,
    );
    this.defaultLeaseTtlMs = Math.max(1_000, config.leaseTtlMs ?? DEFAULT_PROVIDER_LEASE_TTL_MS);
    this.txTimeoutMs = Math.max(500, config.txTimeoutMs ?? DEFAULT_COORDINATOR_TX_TIMEOUT_MS);
    this.lockTimeoutMs = Math.max(100, config.lockTimeoutMs ?? DEFAULT_COORDINATOR_LOCK_TIMEOUT_MS);
    this.logger = config.logger ?? defaultApiLogger;
  }

  public async reserveRequest(
    input: ReserveProviderRequestInput,
  ): Promise<ReservedProviderLease> {
    if (input.signal?.aborted) {
      if (input.signal.reason instanceof ShutdownAbortedError) {
        throw input.signal.reason;
      }
      throw new AppError('Provider reservation aborted.', 499, 'REQUEST_ABORTED');
    }

    const providerKey = input.providerKey ?? this.defaultProviderKey;
    const estimatedTokens = Math.max(0, Math.floor(input.estimatedTokens ?? 0));
    const leaseTtlMs = Math.max(1_000, Math.floor(input.leaseTtlMs ?? this.defaultLeaseTtlMs));
    const requestId = getCurrentRequestId();

    try {
      return await this.db.$transaction(
        async (tx) => {
          await applyTransactionTimeouts(tx, {
            statementTimeoutMs: this.txTimeoutMs,
            lockTimeoutMs: this.lockTimeoutMs,
          });

          // Ensure provider state row exists safely without overwriting configured values.
          await tx.$executeRaw`
            INSERT INTO "AiProviderBudgetState" (
              "providerKey",
              "maxConcurrent",
              "interactiveReservedSlice",
              "rpmLimit",
              "tpmLimit",
              "windowStartedAt",
              "updatedAt"
            )
            VALUES (
              ${providerKey},
              ${this.maxConcurrent},
              ${this.interactiveReservedSlice},
              ${this.rpmLimit},
              ${this.tpmLimit},
              clock_timestamp(),
              clock_timestamp()
            )
            ON CONFLICT ("providerKey") DO NOTHING
          `;

          // Lock Order Step 1: Always lock AiProviderBudgetState FOR UPDATE first.
          const stateRows = await tx.$queryRaw<RawBudgetStateRow[]>`
            SELECT
              "providerKey",
              "circuitState",
              "circuitEpoch",
              "maxConcurrent",
              "interactiveReservedSlice",
              "rpmLimit",
              "tpmLimit",
              "windowStartedAt",
              "windowRequestCount",
              "windowTokenCount",
              "consecutiveFailures",
              "consecutive429s",
              "openUntil",
              "halfOpenProbeInFlight",
              "halfOpenProbeLeaseId",
              clock_timestamp() AS "dbNow"
            FROM "AiProviderBudgetState"
            WHERE "providerKey" = ${providerKey}
            FOR UPDATE
          `;

          const state = stateRows[0];
          if (!state) {
            throw new Error(`Missing AiProviderBudgetState row for "${providerKey}".`);
          }

          // Lock Order Step 2: Purge expired leases for this provider, then read remaining active leases.
          await tx.$executeRaw`
            DELETE FROM "AiProviderRequestLease"
            WHERE "providerKey" = ${providerKey}
              AND "expiresAt" <= clock_timestamp()
          `;

          const activeLeases = await tx.$queryRaw<RawActiveLeaseRow[]>`
            SELECT "id", "priorityClass", "isHalfOpenProbe"
            FROM "AiProviderRequestLease"
            WHERE "providerKey" = ${providerKey}
              AND "expiresAt" > clock_timestamp()
          `;

          const dbNowMs = toEpochMs(state.dbNow);
          const windowElapsedMs = dbNowMs - toEpochMs(state.windowStartedAt);
          const windowExpired = windowElapsedMs >= 60_000;
          const curRpmCount = windowExpired ? 0 : state.windowRequestCount;
          const curTpmCount = windowExpired ? 0 : state.windowTokenCount;
          const currentEpoch = parsePgBigInt(state.circuitEpoch);

          const leaseId = `ail-${randomUUID()}`;
          const leaseToken = randomUUID();
          const newExpiresAt = new Date(dbNowMs + leaseTtlMs);

          if (state.circuitState === 'OPEN') {
            const openUntilMs = state.openUntil ? toEpochMs(state.openUntil) : dbNowMs + this.cooldownMs;
            if (dbNowMs < openUntilMs) {
              throw createRejectedBudgetError(
                'NVIDIA provider circuit is OPEN during cooldown.',
                'PROVIDER_CIRCUIT_OPEN',
                Math.max(1, openUntilMs - dbNowMs),
              );
            }

            // Transition OPEN -> HALF_OPEN: increment epoch BEFORE capturing it on the single probe lease.
            const nextEpoch = currentEpoch + 1n;

            await tx.$executeRaw`
              INSERT INTO "AiProviderRequestLease" (
                "id",
                "providerKey",
                "leaseToken",
                "priorityClass",
                "circuitEpoch",
                "isHalfOpenProbe",
                "estimatedTokens",
                "ownerId",
                "expiresAt",
                "createdAt"
              )
              VALUES (
                ${leaseId},
                ${providerKey},
                ${leaseToken},
                ${input.priorityClass}::"AiRequestPriorityClass",
                ${nextEpoch},
                true,
                ${estimatedTokens},
                ${input.ownerId},
                clock_timestamp() + (${leaseTtlMs} * interval '1 millisecond'),
                clock_timestamp()
              )
            `;

            await tx.$executeRaw`
              UPDATE "AiProviderBudgetState"
              SET
                "circuitState" = 'HALF_OPEN'::"AiProviderCircuitState",
                "circuitEpoch" = ${nextEpoch},
                "halfOpenProbeInFlight" = true,
                "halfOpenProbeLeaseId" = ${leaseId},
                "windowStartedAt" = CASE WHEN ${windowExpired} THEN clock_timestamp() ELSE "windowStartedAt" END,
                "windowRequestCount" = ${curRpmCount + 1},
                "windowTokenCount" = ${curTpmCount + estimatedTokens},
                "updatedAt" = clock_timestamp()
              WHERE "providerKey" = ${providerKey}
            `;

            this.logger.info('ai.provider_budget.circuit_half_open_probe_started', {
              requestId,
              providerKey,
              priorityClass: input.priorityClass,
              leaseId,
              circuitEpoch: nextEpoch.toString(),
            });

            return {
              leaseId,
              leaseToken,
              providerKey,
              priorityClass: input.priorityClass,
              circuitEpoch: nextEpoch,
              isHalfOpenProbe: true,
              estimatedTokens,
              circuitState: 'HALF_OPEN',
              expiresAt: newExpiresAt,
            };
          }

          if (state.circuitState === 'HALF_OPEN') {
            const activeProbePresent =
              state.halfOpenProbeInFlight &&
              state.halfOpenProbeLeaseId !== null &&
              activeLeases.some((l) => l.id === state.halfOpenProbeLeaseId);

            if (activeProbePresent) {
              throw createRejectedBudgetError(
                'NVIDIA provider circuit is HALF_OPEN with an active probe in flight.',
                'HALF_OPEN_PROBE_IN_FLIGHT',
                5_000,
              );
            }

            if (state.halfOpenProbeLeaseId !== null) {
              await tx.$executeRaw`
                DELETE FROM "AiProviderRequestLease"
                WHERE "id" = ${state.halfOpenProbeLeaseId}
                  AND "providerKey" = ${providerKey}
              `;
            }

            // Previous probe expired or aborted on shutdown: advance epoch BEFORE binding replacement probe.
            const nextEpoch = currentEpoch + 1n;

            await tx.$executeRaw`
              INSERT INTO "AiProviderRequestLease" (
                "id",
                "providerKey",
                "leaseToken",
                "priorityClass",
                "circuitEpoch",
                "isHalfOpenProbe",
                "estimatedTokens",
                "ownerId",
                "expiresAt",
                "createdAt"
              )
              VALUES (
                ${leaseId},
                ${providerKey},
                ${leaseToken},
                ${input.priorityClass}::"AiRequestPriorityClass",
                ${nextEpoch},
                true,
                ${estimatedTokens},
                ${input.ownerId},
                clock_timestamp() + (${leaseTtlMs} * interval '1 millisecond'),
                clock_timestamp()
              )
            `;

            await tx.$executeRaw`
              UPDATE "AiProviderBudgetState"
              SET
                "circuitEpoch" = ${nextEpoch},
                "halfOpenProbeInFlight" = true,
                "halfOpenProbeLeaseId" = ${leaseId},
                "windowStartedAt" = CASE WHEN ${windowExpired} THEN clock_timestamp() ELSE "windowStartedAt" END,
                "windowRequestCount" = ${curRpmCount + 1},
                "windowTokenCount" = ${curTpmCount + estimatedTokens},
                "updatedAt" = clock_timestamp()
              WHERE "providerKey" = ${providerKey}
            `;

            return {
              leaseId,
              leaseToken,
              providerKey,
              priorityClass: input.priorityClass,
              circuitEpoch: nextEpoch,
              isHalfOpenProbe: true,
              estimatedTokens,
              circuitState: 'HALF_OPEN',
              expiresAt: newExpiresAt,
            };
          }

          // CLOSED state: enforce concurrency, interactive headroom slice, and RPM/TPM limits.
          const activeCount = activeLeases.length;
          const backgroundMaxConcurrent = Math.max(
            1,
            state.maxConcurrent - state.interactiveReservedSlice,
          );
          if (activeCount >= state.maxConcurrent) {
            throw createRejectedBudgetError(
              'NVIDIA global concurrency budget is exhausted.',
              'AI_BUDGET_CONCURRENCY_EXHAUSTED',
              1_000,
            );
          }
          if (input.priorityClass === 'BACKGROUND' && activeCount >= backgroundMaxConcurrent) {
            throw createRejectedBudgetError(
              'Background concurrency ceiling reached (interactive headroom reserved).',
              'AI_BUDGET_CONCURRENCY_EXHAUSTED',
              1_000,
            );
          }

          const interactiveRpmReserve =
            state.interactiveReservedSlice > 0
              ? Math.max(1, Math.min(state.rpmLimit - 1, Math.ceil(state.rpmLimit * 0.15)))
              : 0;
          const effectiveRpmCap =
            input.priorityClass === 'BACKGROUND'
              ? Math.max(1, state.rpmLimit - interactiveRpmReserve)
              : state.rpmLimit;

          if (curRpmCount + 1 > effectiveRpmCap) {
            throw createRejectedBudgetError(
              'NVIDIA request-per-minute (RPM) budget exceeded.',
              'AI_BUDGET_RPM_EXHAUSTED',
              Math.max(1_000, 60_000 - Math.max(0, windowElapsedMs)),
            );
          }

          if (estimatedTokens > 0 && curTpmCount + estimatedTokens > state.tpmLimit) {
            throw createRejectedBudgetError(
              'NVIDIA token-per-minute (TPM) budget exceeded.',
              'AI_BUDGET_TPM_EXHAUSTED',
              Math.max(1_000, 60_000 - Math.max(0, windowElapsedMs)),
            );
          }

          // Lock Order Step 2: Insert lease capturing state.circuitEpoch (unchanged in CLOSED).
          await tx.$executeRaw`
            INSERT INTO "AiProviderRequestLease" (
              "id",
              "providerKey",
              "leaseToken",
              "priorityClass",
              "circuitEpoch",
              "isHalfOpenProbe",
              "estimatedTokens",
              "ownerId",
              "expiresAt",
              "createdAt"
            )
            VALUES (
              ${leaseId},
              ${providerKey},
              ${leaseToken},
              ${input.priorityClass}::"AiRequestPriorityClass",
              ${currentEpoch},
              false,
              ${estimatedTokens},
              ${input.ownerId},
              clock_timestamp() + (${leaseTtlMs} * interval '1 millisecond'),
              clock_timestamp()
            )
          `;

          await tx.$executeRaw`
            UPDATE "AiProviderBudgetState"
            SET
              "windowStartedAt" = CASE WHEN ${windowExpired} THEN clock_timestamp() ELSE "windowStartedAt" END,
              "windowRequestCount" = ${curRpmCount + 1},
              "windowTokenCount" = ${curTpmCount + estimatedTokens},
              "updatedAt" = clock_timestamp()
            WHERE "providerKey" = ${providerKey}
          `;

          return {
            leaseId,
            leaseToken,
            providerKey,
            priorityClass: input.priorityClass,
            circuitEpoch: currentEpoch,
            isHalfOpenProbe: false,
            estimatedTokens,
            circuitState: 'CLOSED',
            expiresAt: newExpiresAt,
          };
        },
        {
          maxWait: this.txTimeoutMs,
          timeout: this.txTimeoutMs,
        },
      );
    } catch (error) {
      if (error instanceof ProviderBudgetRejectedError || error instanceof AppError) {
        throw error;
      }

      this.logger.error('ai.provider_budget.coordinator_unavailable', {
        requestId,
        providerKey,
        priorityClass: input.priorityClass,
        operation: 'reserveRequest',
        coordinatorDown: isCoordinatorUnavailableError(error),
        error: serializeSafeError(error, { includeStack: false }),
      });

      throw createRejectedBudgetError(
        'Provider budget coordinator database is unavailable; failing closed.',
        'AI_BUDGET_COORDINATOR_UNAVAILABLE',
        5_000,
      );
    }
  }

  public async recordOutcome(
    input: RecordProviderOutcomeInput,
  ): Promise<RecordProviderOutcomeResult> {
    const providerKey = input.providerKey ?? this.defaultProviderKey;
    const requestId = getCurrentRequestId();

    try {
      return await this.db.$transaction(
        async (tx) => {
          await applyTransactionTimeouts(tx, {
            statementTimeoutMs: this.txTimeoutMs,
            lockTimeoutMs: this.lockTimeoutMs,
          });

          // Lock Order Step 1: Always lock AiProviderBudgetState FOR UPDATE first.
          const stateRows = await tx.$queryRaw<RawBudgetStateRow[]>`
            SELECT
              "providerKey",
              "circuitState",
              "circuitEpoch",
              "maxConcurrent",
              "interactiveReservedSlice",
              "rpmLimit",
              "tpmLimit",
              "windowStartedAt",
              "windowRequestCount",
              "windowTokenCount",
              "consecutiveFailures",
              "consecutive429s",
              "openUntil",
              "halfOpenProbeInFlight",
              "halfOpenProbeLeaseId",
              clock_timestamp() AS "dbNow"
            FROM "AiProviderBudgetState"
            WHERE "providerKey" = ${providerKey}
            FOR UPDATE
          `;

          const state = stateRows[0];
          if (!state) {
            return {
              applied: false,
              reason: 'STALE_EPOCH_OR_EXPIRED_LEASE',
              circuitState: 'CLOSED',
              circuitEpoch: 1n,
            };
          }

          // Lock Order Step 2: Atomically consume active matching lease.
          const deletedLeases = await tx.$queryRaw<RawDeletedLeaseRow[]>`
            DELETE FROM "AiProviderRequestLease"
            WHERE "id" = ${input.leaseId}
              AND "leaseToken" = ${input.leaseToken}
              AND "providerKey" = ${providerKey}
              AND "priorityClass" = ${input.priorityClass}::"AiRequestPriorityClass"
              AND "expiresAt" > clock_timestamp()
            RETURNING "circuitEpoch", "isHalfOpenProbe", "estimatedTokens"
          `;

          const deleted = deletedLeases[0];
          const stateEpoch = parsePgBigInt(state.circuitEpoch);

          if (!deleted) {
            return {
              applied: false,
              reason: 'STALE_EPOCH_OR_EXPIRED_LEASE',
              circuitState: state.circuitState,
              circuitEpoch: stateEpoch,
            };
          }

          const deletedEpoch = parsePgBigInt(deleted.circuitEpoch);
          if (deletedEpoch !== stateEpoch) {
            return {
              applied: false,
              reason: 'STALE_EPOCH_OR_EXPIRED_LEASE',
              circuitState: state.circuitState,
              circuitEpoch: stateEpoch,
            };
          }

          if (
            state.circuitState === 'HALF_OPEN' &&
            (!state.halfOpenProbeInFlight || state.halfOpenProbeLeaseId !== input.leaseId)
          ) {
            return {
              applied: false,
              reason: 'STALE_EPOCH_OR_EXPIRED_LEASE',
              circuitState: state.circuitState,
              circuitEpoch: stateEpoch,
            };
          }

          const tokenDelta =
            input.actualTokens !== undefined
              ? Math.floor(input.actualTokens) - deleted.estimatedTokens
              : 0;
          const nextTokenCount = Math.max(0, state.windowTokenCount + tokenDelta);

          // Apply exact outcome state transitions
          if (input.kind === 'shutdown_aborted') {
            if (state.circuitState === 'HALF_OPEN') {
              const nextEpoch = stateEpoch + 1n;
              await tx.$executeRaw`
                UPDATE "AiProviderBudgetState"
                SET
                  "circuitEpoch" = ${nextEpoch},
                  "halfOpenProbeInFlight" = false,
                  "halfOpenProbeLeaseId" = NULL,
                  "windowTokenCount" = ${nextTokenCount},
                  "updatedAt" = clock_timestamp()
                WHERE "providerKey" = ${providerKey}
              `;
              return {
                applied: true,
                reason: 'APPLIED',
                circuitState: 'HALF_OPEN',
                circuitEpoch: nextEpoch,
              };
            }

            if (tokenDelta !== 0) {
              await tx.$executeRaw`
                UPDATE "AiProviderBudgetState"
                SET "windowTokenCount" = ${nextTokenCount},
                    "updatedAt" = clock_timestamp()
                WHERE "providerKey" = ${providerKey}
              `;
            }

            return {
              applied: true,
              reason: 'APPLIED',
              circuitState: state.circuitState,
              circuitEpoch: stateEpoch,
            };
          }

          if (input.kind === 'success') {
            if (state.circuitState === 'HALF_OPEN') {
              const nextEpoch = stateEpoch + 1n;
              await tx.$executeRaw`
                UPDATE "AiProviderBudgetState"
                SET
                  "circuitState" = 'CLOSED'::"AiProviderCircuitState",
                  "circuitEpoch" = ${nextEpoch},
                  "consecutiveFailures" = 0,
                  "consecutive429s" = 0,
                  "openUntil" = NULL,
                  "halfOpenProbeInFlight" = false,
                  "halfOpenProbeLeaseId" = NULL,
                  "windowTokenCount" = ${nextTokenCount},
                  "updatedAt" = clock_timestamp()
                WHERE "providerKey" = ${providerKey}
              `;
              this.logger.info('ai.provider_budget.circuit_closed', {
                requestId,
                providerKey,
                circuitEpoch: nextEpoch.toString(),
              });
              return {
                applied: true,
                reason: 'APPLIED',
                circuitState: 'CLOSED',
                circuitEpoch: nextEpoch,
              };
            }

            await tx.$executeRaw`
              UPDATE "AiProviderBudgetState"
              SET
                "consecutiveFailures" = 0,
                "consecutive429s" = 0,
                "windowTokenCount" = ${nextTokenCount},
                "updatedAt" = clock_timestamp()
              WHERE "providerKey" = ${providerKey}
            `;
            return {
              applied: true,
              reason: 'APPLIED',
              circuitState: state.circuitState,
              circuitEpoch: stateEpoch,
            };
          }

          if (input.kind === 'fatal_config') {
            const nextEpoch = stateEpoch + 1n;
            await tx.$executeRaw`
              UPDATE "AiProviderBudgetState"
              SET
                "circuitState" = 'OPEN'::"AiProviderCircuitState",
                "circuitEpoch" = ${nextEpoch},
                "consecutiveFailures" = ${state.consecutiveFailures + 1},
                "openUntil" = GREATEST(
                  COALESCE("openUntil", clock_timestamp()),
                  clock_timestamp() + (${this.fatalCooldownMs} * interval '1 millisecond')
                ),
                "halfOpenProbeInFlight" = false,
                "halfOpenProbeLeaseId" = NULL,
                "windowTokenCount" = ${nextTokenCount},
                "updatedAt" = clock_timestamp()
              WHERE "providerKey" = ${providerKey}
            `;
            this.logger.error('ai.provider_budget.circuit_opened_fatal_config', {
              requestId,
              providerKey,
              previousState: state.circuitState,
              circuitEpoch: nextEpoch.toString(),
            });
            return {
              applied: true,
              reason: 'APPLIED',
              circuitState: 'OPEN',
              circuitEpoch: nextEpoch,
            };
          }

          // transient_failure or rate_limited
          const nextFailures = state.consecutiveFailures + 1;
          const next429s =
            input.kind === 'rate_limited' ? state.consecutive429s + 1 : state.consecutive429s;
          const shouldOpen =
            state.circuitState === 'HALF_OPEN' || nextFailures >= this.openThreshold;

          if (shouldOpen) {
            const nextEpoch = stateEpoch + 1n;
            await tx.$executeRaw`
              UPDATE "AiProviderBudgetState"
              SET
                "circuitState" = 'OPEN'::"AiProviderCircuitState",
                "circuitEpoch" = ${nextEpoch},
                "consecutiveFailures" = ${nextFailures},
                "consecutive429s" = ${next429s},
                "openUntil" = GREATEST(
                  COALESCE("openUntil", clock_timestamp()),
                  clock_timestamp() + (${this.cooldownMs} * interval '1 millisecond')
                ),
                "halfOpenProbeInFlight" = false,
                "halfOpenProbeLeaseId" = NULL,
                "windowTokenCount" = ${nextTokenCount},
                "updatedAt" = clock_timestamp()
              WHERE "providerKey" = ${providerKey}
            `;
            this.logger.warn('ai.provider_budget.circuit_opened', {
              requestId,
              providerKey,
              previousState: state.circuitState,
              kind: input.kind,
              consecutiveFailures: nextFailures,
              circuitEpoch: nextEpoch.toString(),
            });
            return {
              applied: true,
              reason: 'APPLIED',
              circuitState: 'OPEN',
              circuitEpoch: nextEpoch,
            };
          }

          await tx.$executeRaw`
            UPDATE "AiProviderBudgetState"
            SET
              "consecutiveFailures" = ${nextFailures},
              "consecutive429s" = ${next429s},
              "windowTokenCount" = ${nextTokenCount},
              "updatedAt" = clock_timestamp()
            WHERE "providerKey" = ${providerKey}
          `;
          return {
            applied: true,
            reason: 'APPLIED',
            circuitState: 'CLOSED',
            circuitEpoch: stateEpoch,
          };
        },
        {
          maxWait: this.txTimeoutMs,
          timeout: this.txTimeoutMs,
        },
      );
    } catch (error) {
      this.logger.error('ai.provider_budget.record_outcome_failed', {
        requestId,
        providerKey,
        leaseId: input.leaseId,
        kind: input.kind,
        coordinatorDown: isCoordinatorUnavailableError(error),
        error: serializeSafeError(error, { includeStack: false }),
      });
      throw error;
    }
  }
}

export interface CoordinatedGatewayOptions {
  coordinator: ProviderBudgetCoordinator;
  baseGateway: NemotronGatewayLike;
  providerKey?: string;
  priorityClass: AiRequestPriorityClass;
  ownerId: string;
  leaseTtlMs?: number;
  logger?: StructuredLogger;
}

/**
 * Wraps a `NemotronGatewayLike` so every outbound NVIDIA NIM request acquires a coordinated
 * database lease + circuit epoch fence beforehand and records its exact outcome afterwards.
 */
export function createCoordinatedNemotronGateway(
  options: CoordinatedGatewayOptions,
): NemotronGatewayLike {
  const providerKey = options.providerKey ?? DEFAULT_AI_PROVIDER_KEY;
  const logger = options.logger ?? defaultApiLogger;

  return {
    async completeJson(
      request: NemotronCompletionRequest,
    ): Promise<NemotronCompletionResult> {
      let lease: ReservedProviderLease;
      try {
        lease = await options.coordinator.reserveRequest({
          providerKey,
          priorityClass: options.priorityClass,
          ownerId: options.ownerId,
          estimatedTokens: estimateChatRequestTokens(request),
          leaseTtlMs: options.leaseTtlMs,
          signal: request.signal,
        });
      } catch (reserveErr) {
        const rejectionCode =
          reserveErr instanceof AppError ? reserveErr.code : null;
        if (
          rejectionCode === 'PROVIDER_CIRCUIT_OPEN' ||
          rejectionCode === 'HALF_OPEN_PROBE_IN_FLIGHT' ||
          rejectionCode === 'AI_BUDGET_CONCURRENCY_EXHAUSTED' ||
          rejectionCode === 'AI_BUDGET_RPM_EXHAUSTED' ||
          rejectionCode === 'AI_BUDGET_TPM_EXHAUSTED'
        ) {
          defaultMetrics.recordAiCall({ failed: true, budgetExhausted: true });
        } else {
          defaultMetrics.recordAiCall({ failed: true });
        }
        throw reserveErr;
      }

      let outcomeRecorded = false;
      try {
        const result = await options.baseGateway.completeJson(request);
        await options.coordinator
          .recordOutcome({
            providerKey,
            leaseId: lease.leaseId,
            leaseToken: lease.leaseToken,
            priorityClass: options.priorityClass,
            kind: 'success',
            actualTokens: result.usage?.totalTokens ?? lease.estimatedTokens,
          })
          .catch((recordErr) => {
            logger.warn('ai.provider_budget.outcome_record_error', {
              providerKey,
              leaseId: lease.leaseId,
              error: serializeSafeError(recordErr, { includeStack: false }),
            });
          });
        outcomeRecorded = true;
        return result;
      } catch (error) {
        if (!outcomeRecorded) {
          const kind = classifyGatewayErrorToProviderOutcome(error);
          await options.coordinator
            .recordOutcome({
              providerKey,
              leaseId: lease.leaseId,
              leaseToken: lease.leaseToken,
              priorityClass: options.priorityClass,
              kind,
            })
            .catch((recordErr) => {
              logger.warn('ai.provider_budget.outcome_record_error', {
                providerKey,
                leaseId: lease.leaseId,
                error: serializeSafeError(recordErr, { includeStack: false }),
              });
            });
        }
        throw error;
      }
    },
  };
}
