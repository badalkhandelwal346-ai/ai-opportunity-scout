import { randomUUID } from 'node:crypto';
import {
  defaultApiLogger,
  getCurrentRequestId,
  type StructuredLogger,
} from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type { MatchSuppressionResetScope } from '../generated/prisma/enums.js';
import {
  applyTransactionTimeouts,
  NEON_MATCHING_TX_OPTIONS,
  parsePgBigInt,
} from '../matching/dbTransaction.js';
import { BadRequestError, NotFoundError } from '../utils/appError.js';

export const DEFAULT_SUPPRESSION_STATE_KEY = 'default';
export const DEFAULT_SUPPRESSION_TTL_MS = 6 * 60 * 60 * 1_000; // 6 hours

export interface ResetSuppressionsInput {
  scope: MatchSuppressionResetScope;
  profileId?: string;
  opportunityId?: string;
  matchingConfigVersion?: string;
  reason: string;
  triggeredByUserId?: string | null;
  triggeredByEmailSnapshot?: string | null;
}

export interface ResetSuppressionsResult {
  id: string;
  scope: MatchSuppressionResetScope;
  epoch: bigint;
  profileId: string | null;
  opportunityId: string | null;
  targetProfileIdSnapshot: string | null;
  targetOpportunityIdSnapshot: string | null;
  matchingConfigVersion: string | null;
  reason: string;
}

export interface CheckPairSuppressedInput {
  profileId: string;
  opportunityId: string;
  profileDigest: string;
  opportunityDigest: string;
  matchingConfigVersion: string;
}

export interface InsertTerminalFallbackSuppressionInput {
  profileId: string;
  opportunityId: string;
  profileDigest: string;
  opportunityDigest: string;
  matchingConfigVersion: string;
  baselineEpoch: bigint;
  reasonCode: string;
  jobId: string;
  suppressTtlMs?: number;
}

export interface InsertedFallbackSuppression {
  id: string;
  baselineEpoch: bigint;
  observedCommitEpoch: bigint;
  suppressUntil: Date;
}

interface RawEpochRow {
  currentEpoch: bigint | number | string;
}

interface RawSuppressionExistsRow {
  suppressed: boolean;
}

interface RawInsertedSuppressionRow {
  id: string;
  suppressUntil: Date | string;
}

function normalizeOptionalId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reads the committed transactional reset epoch before evaluation starts so workers capture a
 * consistent `baselineEpoch` without holding row locks across external AI requests.
 */
export async function readCommittedSuppressionBaselineEpoch(
  db: Pick<PrismaClient, '$queryRaw' | '$executeRaw'> = defaultPrisma,
): Promise<bigint> {
  const rows = await db.$queryRaw<RawEpochRow[]>`
    SELECT "currentEpoch"
    FROM "MatchSuppressionState"
    WHERE "key" = ${DEFAULT_SUPPRESSION_STATE_KEY}
  `;

  if (rows[0]) {
    return parsePgBigInt(rows[0].currentEpoch);
  }

  await db.$executeRaw`
    INSERT INTO "MatchSuppressionState" ("key", "currentEpoch", "updatedAt")
    VALUES (${DEFAULT_SUPPRESSION_STATE_KEY}, 0, clock_timestamp())
    ON CONFLICT ("key") DO NOTHING
  `;

  const retryRows = await db.$queryRaw<RawEpochRow[]>`
    SELECT "currentEpoch"
    FROM "MatchSuppressionState"
    WHERE "key" = ${DEFAULT_SUPPRESSION_STATE_KEY}
  `;

  return retryRows[0] ? parsePgBigInt(retryRows[0].currentEpoch) : 0n;
}

/**
 * Executes an append-only GLOBAL, CONFIG, or PAIR suppression reset.
 *
 * Lock acquisition is intentionally confined strictly to:
 * `MatchSuppressionState FOR UPDATE` -> `MatchSuppressionResetEvent INSERT`,
 * touching zero parent, job, or match locks so resets cannot invert lock ordering with workers.
 */
export async function resetMatchSuppressions(
  input: ResetSuppressionsInput,
  db: PrismaClient = defaultPrisma,
  logger: StructuredLogger = defaultApiLogger,
): Promise<ResetSuppressionsResult> {
  const reason = input.reason?.trim() ?? '';
  if (!reason) {
    throw new BadRequestError('Suppression reset reason is required.', 'INVALID_RESET_REASON');
  }

  const profileId = normalizeOptionalId(input.profileId);
  const opportunityId = normalizeOptionalId(input.opportunityId);
  const matchingConfigVersion = normalizeOptionalId(input.matchingConfigVersion);

  if (input.scope === 'GLOBAL') {
    if (profileId || opportunityId || matchingConfigVersion) {
      throw new BadRequestError(
        'GLOBAL suppression reset must not specify profileId, opportunityId, or matchingConfigVersion.',
        'INVALID_RESET_SCOPE_ARGS',
      );
    }
  } else if (input.scope === 'CONFIG') {
    if (!matchingConfigVersion || profileId || opportunityId) {
      throw new BadRequestError(
        'CONFIG suppression reset requires matchingConfigVersion and must not specify profileId or opportunityId.',
        'INVALID_RESET_SCOPE_ARGS',
      );
    }
  } else if (input.scope === 'PAIR') {
    if (!profileId || !opportunityId) {
      throw new BadRequestError(
        'PAIR suppression reset requires both profileId and opportunityId.',
        'INVALID_RESET_SCOPE_ARGS',
      );
    }
  } else {
    throw new BadRequestError(
      `Unsupported suppression reset scope "${String(input.scope)}".`,
      'INVALID_RESET_SCOPE',
    );
  }

  if (input.scope === 'PAIR') {
    const [profileRow, opportunityRow] = await Promise.all([
      db.profile.findUnique({ where: { id: profileId! }, select: { id: true } }),
      db.opportunity.findUnique({ where: { id: opportunityId! }, select: { id: true } }),
    ]);
    if (!profileRow) {
      throw new NotFoundError('Profile not found for PAIR suppression reset.', 'PROFILE_NOT_FOUND');
    }
    if (!opportunityRow) {
      throw new NotFoundError(
        'Opportunity not found for PAIR suppression reset.',
        'OPPORTUNITY_NOT_FOUND',
      );
    }
  }

  const eventId = `msr-${randomUUID()}`;
  const targetProfileSnapshot = input.scope === 'PAIR' ? profileId! : null;
  const targetOpportunitySnapshot = input.scope === 'PAIR' ? opportunityId! : null;
  const triggeredByUserId = normalizeOptionalId(input.triggeredByUserId ?? undefined) ?? null;
  const triggeredByEmail = normalizeOptionalId(input.triggeredByEmailSnapshot ?? undefined) ?? null;
  const requestId = getCurrentRequestId();

  const epoch = await db.$transaction(async (tx) => {
    await applyTransactionTimeouts(tx);

    await tx.$executeRaw`
      INSERT INTO "MatchSuppressionState" ("key", "currentEpoch", "updatedAt")
      VALUES (${DEFAULT_SUPPRESSION_STATE_KEY}, 0, clock_timestamp())
      ON CONFLICT ("key") DO NOTHING
    `;

    // Lock MatchSuppressionState FOR UPDATE first, then advance currentEpoch and append event.
    await tx.$queryRaw<RawEpochRow[]>`
      SELECT "currentEpoch"
      FROM "MatchSuppressionState"
      WHERE "key" = ${DEFAULT_SUPPRESSION_STATE_KEY}
      FOR UPDATE
    `;

    const updatedRows = await tx.$queryRaw<RawEpochRow[]>`
      UPDATE "MatchSuppressionState"
      SET "currentEpoch" = "currentEpoch" + 1,
          "updatedAt" = clock_timestamp()
      WHERE "key" = ${DEFAULT_SUPPRESSION_STATE_KEY}
      RETURNING "currentEpoch"
    `;

    if (!updatedRows[0]) {
      throw new Error('Failed to advance MatchSuppressionState currentEpoch.');
    }

    const nextEpoch = parsePgBigInt(updatedRows[0].currentEpoch);

    await tx.$executeRaw`
      INSERT INTO "MatchSuppressionResetEvent" (
        "id",
        "scope",
        "profileId",
        "opportunityId",
        "targetProfileIdSnapshot",
        "targetOpportunityIdSnapshot",
        "matchingConfigVersion",
        "epoch",
        "reason",
        "triggeredByUserId",
        "triggeredByEmailSnapshot",
        "createdAt"
      )
      VALUES (
        ${eventId},
        ${input.scope}::"MatchSuppressionResetScope",
        ${targetProfileSnapshot},
        ${targetOpportunitySnapshot},
        ${targetProfileSnapshot},
        ${targetOpportunitySnapshot},
        ${matchingConfigVersion ?? null},
        ${nextEpoch},
        ${reason},
        ${triggeredByUserId},
        ${triggeredByEmail},
        clock_timestamp()
      )
    `;

    return nextEpoch;
  }, NEON_MATCHING_TX_OPTIONS);

  logger.info('matching.suppression.reset_recorded', {
    requestId,
    resetEventId: eventId,
    scope: input.scope,
    epoch: epoch.toString(),
    profileId: targetProfileSnapshot,
    opportunityId: targetOpportunitySnapshot,
    matchingConfigVersion: matchingConfigVersion ?? null,
    triggeredByUserId,
  });

  return {
    id: eventId,
    scope: input.scope,
    epoch,
    profileId: targetProfileSnapshot,
    opportunityId: targetOpportunitySnapshot,
    targetProfileIdSnapshot: targetProfileSnapshot,
    targetOpportunityIdSnapshot: targetOpportunitySnapshot,
    matchingConfigVersion: matchingConfigVersion ?? null,
    reason,
  };
}

/**
 * Checks whether an active, un-superseded fallback suppression exists for the exact current
 * profile/opportunity digests and `matchingConfigVersion`.
 */
export async function isPairSuppressedByFallback(
  db: Pick<PrismaClient, '$queryRaw'> | Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: CheckPairSuppressedInput,
): Promise<boolean> {
  const rows = await db.$queryRaw<RawSuppressionExistsRow[]>`
    SELECT EXISTS (
      SELECT 1
      FROM "MatchFallbackSuppression" s
      WHERE s."profileId" = ${input.profileId}
        AND s."opportunityId" = ${input.opportunityId}
        AND s."profileDigest" = ${input.profileDigest}
        AND s."opportunityDigest" = ${input.opportunityDigest}
        AND s."matchingConfigVersion" = ${input.matchingConfigVersion}
        AND s."suppressUntil" > clock_timestamp()
        AND NOT EXISTS (
          SELECT 1
          FROM "MatchSuppressionResetEvent" r
          WHERE r."epoch" > s."baselineEpoch"
            AND (
              r."scope" = 'GLOBAL'
              OR (r."scope" = 'CONFIG' AND r."matchingConfigVersion" = s."matchingConfigVersion")
              OR (
                r."scope" = 'PAIR'
                AND r."profileId" = s."profileId"
                AND r."opportunityId" = s."opportunityId"
                AND (
                  r."matchingConfigVersion" IS NULL
                  OR r."matchingConfigVersion" = s."matchingConfigVersion"
                )
              )
            )
        )
    ) AS "suppressed"
  `;

  return rows[0]?.suppressed === true;
}

export interface FindSuppressedPairsBatchInput {
  profileIds: readonly string[];
  opportunityIds: readonly string[];
  matchingConfigVersion: string;
}

interface RawActiveSuppressionPairRow {
  profileId: string;
  opportunityId: string;
  profileDigest: string;
  opportunityDigest: string;
}

/**
 * Batch-fetches active, un-superseded fallback suppressions across a chunk's profile and
 * opportunity ID sets in one query so fanout expansion does not hit N+1 Neon round-trips.
 */
export async function findActiveSuppressedPairKeysInBatch(
  db: Pick<PrismaClient, '$queryRaw'> | Pick<Prisma.TransactionClient, '$queryRaw'>,
  input: FindSuppressedPairsBatchInput,
): Promise<Set<string>> {
  if (input.profileIds.length === 0 || input.opportunityIds.length === 0) {
    return new Set();
  }

  const rows = await db.$queryRaw<RawActiveSuppressionPairRow[]>`
    SELECT DISTINCT
      s."profileId",
      s."opportunityId",
      s."profileDigest",
      s."opportunityDigest"
    FROM "MatchFallbackSuppression" s
    WHERE s."profileId" = ANY(${[...input.profileIds]}::text[])
      AND s."opportunityId" = ANY(${[...input.opportunityIds]}::text[])
      AND s."matchingConfigVersion" = ${input.matchingConfigVersion}
      AND s."suppressUntil" > clock_timestamp()
      AND NOT EXISTS (
        SELECT 1
        FROM "MatchSuppressionResetEvent" r
        WHERE r."epoch" > s."baselineEpoch"
          AND (
            r."scope" = 'GLOBAL'
            OR (r."scope" = 'CONFIG' AND r."matchingConfigVersion" = s."matchingConfigVersion")
            OR (
              r."scope" = 'PAIR'
              AND r."profileId" = s."profileId"
              AND r."opportunityId" = s."opportunityId"
              AND (
                r."matchingConfigVersion" IS NULL
                OR r."matchingConfigVersion" = s."matchingConfigVersion"
              )
            )
          )
      )
  `;

  const keys = new Set<string>();
  for (const row of rows) {
    keys.add(`${row.profileId}\0${row.opportunityId}\0${row.profileDigest}\0${row.opportunityDigest}`);
  }
  return keys;
}

/**
 * Inserts a terminal fallback suppression row inside an active `J9` transaction that ALREADY holds
 * global parent/job/match locks (`Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE` ->
 * `MatchRecalculationJob FOR UPDATE` -> `OpportunityMatch FOR UPDATE`).
 *
 * Acquires `MatchSuppressionState FOR SHARE` so concurrent reset commits (`FOR UPDATE`) and
 * suppression writes serialize deterministically, and strictly preserves the worker's
 * originally captured `baselineEpoch` rather than overwriting it with `observedCommitEpoch`.
 */
export async function insertTerminalFallbackSuppressionInTx(
  tx: Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>,
  input: InsertTerminalFallbackSuppressionInput,
): Promise<InsertedFallbackSuppression> {
  const suppressTtlMs = Math.max(1_000, Math.floor(input.suppressTtlMs ?? DEFAULT_SUPPRESSION_TTL_MS));
  const suppressionId = `mfs-${randomUUID()}`;

  await tx.$executeRaw`
    INSERT INTO "MatchSuppressionState" ("key", "currentEpoch", "updatedAt")
    VALUES (${DEFAULT_SUPPRESSION_STATE_KEY}, 0, clock_timestamp())
    ON CONFLICT ("key") DO NOTHING
  `;

  const stateRows = await tx.$queryRaw<RawEpochRow[]>`
    SELECT "currentEpoch"
    FROM "MatchSuppressionState"
    WHERE "key" = ${DEFAULT_SUPPRESSION_STATE_KEY}
    FOR SHARE
  `;

  const observedCommitEpoch = stateRows[0] ? parsePgBigInt(stateRows[0].currentEpoch) : 0n;

  const insertedRows = await tx.$queryRaw<RawInsertedSuppressionRow[]>`
    INSERT INTO "MatchFallbackSuppression" (
      "id",
      "profileId",
      "opportunityId",
      "profileDigest",
      "opportunityDigest",
      "matchingConfigVersion",
      "baselineEpoch",
      "observedCommitEpoch",
      "reasonCode",
      "jobId",
      "suppressUntil",
      "createdAt"
    )
    VALUES (
      ${suppressionId},
      ${input.profileId},
      ${input.opportunityId},
      ${input.profileDigest},
      ${input.opportunityDigest},
      ${input.matchingConfigVersion},
      ${input.baselineEpoch},
      ${observedCommitEpoch},
      ${input.reasonCode},
      ${input.jobId},
      clock_timestamp() + (${suppressTtlMs} * interval '1 millisecond'),
      clock_timestamp()
    )
    RETURNING "id", "suppressUntil"
  `;

  const inserted = insertedRows[0];
  const suppressUntil = inserted
    ? inserted.suppressUntil instanceof Date
      ? inserted.suppressUntil
      : new Date(inserted.suppressUntil)
    : new Date(Date.now() + suppressTtlMs);

  return {
    id: suppressionId,
    baselineEpoch: input.baselineEpoch,
    observedCommitEpoch,
    suppressUntil,
  };
}
