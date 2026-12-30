import { randomUUID } from 'node:crypto';
import {
  defaultWorkerLogger,
  type StructuredLogger,
} from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';
import type {
  MatchFanoutStatus,
  MatchFanoutTargetType,
} from '../generated/prisma/enums.js';
import {
  applyTransactionTimeouts,
  DEFAULT_MATCHING_CONFIG_VERSION,
  DEFAULT_TRANSIENT_DB_MAX_RETRIES,
  isTransientDbConflictError,
  NEON_MATCHING_TX_OPTIONS,
  parsePgBigInt,
  runWithTransientDbRetry,
} from '../matching/dbTransaction.js';
import { DETERMINISTIC_SCORING_VERSION, HYBRID_SCORING_VERSION } from '../matching/index.js';
import type { SleepFunction } from '../ingestion/rateLimiter.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import { serializeSafeError } from '../utils/redaction.js';
import { findActiveSuppressedPairKeysInBatch } from './matchSuppression.service.js';

export const DEFAULT_FANOUT_CHUNK_SIZE = 50;
export const DEFAULT_FANOUT_LEASE_DURATION_MS = 60_000;
export const DEFAULT_MAX_FANOUT_RETRIES = 3;
export const DEFAULT_FANOUT_BACKOFF_BASE_MS = 5_000;

export interface TriggerProfileFanoutInput {
  profileId: string;
  targetDigest: string;
  triggerReason: string;
  matchingConfigVersion?: string;
}

export interface TriggerOpportunityFanoutInput {
  opportunityId: string;
  targetDigest: string;
  triggerReason: string;
  matchingConfigVersion?: string;
}

export interface EnqueueJobInTxInput {
  profileId: string;
  opportunityId: string;
  targetProfileDigest: string | null;
  targetOpportunityDigest: string | null;
  matchingConfigVersion?: string;
  priority?: number;
}

export interface ClaimedFanoutRequest {
  id: string;
  targetType: MatchFanoutTargetType;
  profileId: string | null;
  opportunityId: string | null;
  targetDigest: string;
  matchingConfigVersion: string;
  generation: bigint;
  cursorId: string | null;
  retryCount: number;
  leaseToken: string;
  workerId: string;
}

export interface ExpandFanoutChunkResult {
  fanoutId: string;
  status:
    | 'EXPANDED_MORE'
    | 'COMPLETED'
    | 'GENERATION_SUPERSEDED'
    | 'FANOUT_LEASE_LOST'
    | 'FANOUT_PARENT_DELETED'
    | 'RETRY_EXHAUSTED_RELEASED';
  targetType: MatchFanoutTargetType;
  enqueuedJobsCount: number;
  skippedCurrentCount: number;
  skippedSuppressedCount: number;
  nextCursorId: string | null;
}

interface RawClaimedFanoutRow {
  id: string;
  targetType: MatchFanoutTargetType;
  profileId: string | null;
  opportunityId: string | null;
  targetDigest: string;
  matchingConfigVersion: string;
  generation: bigint | number | string;
  cursorId: string | null;
  retryCount: number;
  leaseToken: string;
  workerId: string;
}

interface RawFanoutFenceRow {
  id: string;
  status: MatchFanoutStatus;
  workerId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | string | null;
  generation: bigint | number | string;
  retryCount: number;
  dbNow: Date | string;
}

interface RawMatchPrecheckRow {
  profileId: string;
  opportunityId: string;
  eligibilityStatus: string;
  scoringVersion: string;
  aiEvaluationStatus: string;
  matchingConfigVersion: string;
  profileDigest: string;
  opportunityDigest: string;
  verifiedEvidence: unknown;
  applicationDeadline: Date | string | null;
}

const FANOUT_PROFILE_INCLUDE = {
  preference: true,
  profileLinks: true,
  educations: true,
  skills: true,
  projects: true,
  experiences: true,
  achievements: true,
  interests: true,
  researchWorks: true,
  leadershipRoles: true,
  extracurriculars: true,
  competitiveProfiles: true,
} as const;

const FANOUT_OPPORTUNITY_INCLUDE = {
  skills: {
    orderBy: { normalizedName: 'asc' },
  },
} as const;

/**
 * Transactionally creates or advances a `PROFILE`-targeted fanout request (`generation += 1`,
 * `cursorId = NULL`). Must be called while holding the `Profile` update/insert transaction so
 * `Profile` -> `MatchFanoutRequest` lock order matches `J12`.
 */
export async function enqueueProfileFanoutInTx(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  input: TriggerProfileFanoutInput,
): Promise<string> {
  const id = `mfr-${randomUUID()}`;
  const configVersion = input.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION;

  await tx.$executeRaw`
    INSERT INTO "MatchFanoutRequest" (
      "id",
      "targetType",
      "profileId",
      "opportunityId",
      "targetDigest",
      "matchingConfigVersion",
      "generation",
      "cursorId",
      "status",
      "triggerReason",
      "retryCount",
      "availableAt",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${id},
      'PROFILE'::"MatchFanoutTargetType",
      ${input.profileId},
      NULL,
      ${input.targetDigest},
      ${configVersion},
      1,
      NULL,
      'PENDING'::"MatchFanoutStatus",
      ${input.triggerReason},
      0,
      clock_timestamp(),
      clock_timestamp(),
      clock_timestamp()
    )
    ON CONFLICT ("profileId")
    WHERE "targetType" = 'PROFILE' AND "status" IN ('PENDING', 'PROCESSING')
    DO UPDATE SET
      "generation" = "MatchFanoutRequest"."generation" + 1,
      "cursorId" = NULL,
      "targetDigest" = EXCLUDED."targetDigest",
      "matchingConfigVersion" = EXCLUDED."matchingConfigVersion",
      "triggerReason" = EXCLUDED."triggerReason",
      "status" = 'PENDING'::"MatchFanoutStatus",
      "retryCount" = 0,
      "workerId" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "errorCode" = NULL,
      "errorSummary" = NULL,
      "availableAt" = clock_timestamp(),
      "updatedAt" = clock_timestamp()
  `;

  return id;
}

/**
 * Transactionally creates or advances an `OPPORTUNITY`-targeted fanout request (`generation += 1`,
 * `cursorId = NULL`). Must be called while holding the `Opportunity` update/insert transaction so
 * `Opportunity` -> `MatchFanoutRequest` lock order matches `J12`.
 */
export async function enqueueOpportunityFanoutInTx(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  input: TriggerOpportunityFanoutInput,
): Promise<string> {
  const id = `mfr-${randomUUID()}`;
  const configVersion = input.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION;

  await tx.$executeRaw`
    INSERT INTO "MatchFanoutRequest" (
      "id",
      "targetType",
      "profileId",
      "opportunityId",
      "targetDigest",
      "matchingConfigVersion",
      "generation",
      "cursorId",
      "status",
      "triggerReason",
      "retryCount",
      "availableAt",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${id},
      'OPPORTUNITY'::"MatchFanoutTargetType",
      NULL,
      ${input.opportunityId},
      ${input.targetDigest},
      ${configVersion},
      1,
      NULL,
      'PENDING'::"MatchFanoutStatus",
      ${input.triggerReason},
      0,
      clock_timestamp(),
      clock_timestamp(),
      clock_timestamp()
    )
    ON CONFLICT ("opportunityId")
    WHERE "targetType" = 'OPPORTUNITY' AND "status" IN ('PENDING', 'PROCESSING')
    DO UPDATE SET
      "generation" = "MatchFanoutRequest"."generation" + 1,
      "cursorId" = NULL,
      "targetDigest" = EXCLUDED."targetDigest",
      "matchingConfigVersion" = EXCLUDED."matchingConfigVersion",
      "triggerReason" = EXCLUDED."triggerReason",
      "status" = 'PENDING'::"MatchFanoutStatus",
      "retryCount" = 0,
      "workerId" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "errorCode" = NULL,
      "errorSummary" = NULL,
      "availableAt" = clock_timestamp(),
      "updatedAt" = clock_timestamp()
  `;

  return id;
}

/**
 * Enqueues or coalesces a pair `MatchRecalculationJob` (`J1`) inside an existing transaction
 * that already obeys global parent lock ordering (`Profile` -> `Opportunity`).
 * Advances `targetProfileDigest`, `targetOpportunityDigest`, and `triggerGeneration` atomically
 * against the partial unique index `"MatchRecalculationJob_active_pair_key"`.
 */
export async function enqueueMatchRecalculationJobInTx(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  input: EnqueueJobInTxInput,
): Promise<string> {
  const jobId = `mrj-${randomUUID()}`;
  const configVersion = input.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION;
  const priority = input.priority ?? 0;

  await tx.$executeRaw`
    INSERT INTO "MatchRecalculationJob" (
      "id",
      "profileId",
      "opportunityId",
      "matchingConfigVersion",
      "targetProfileDigest",
      "targetOpportunityDigest",
      "triggerGeneration",
      "priority",
      "status",
      "availableAt",
      "createdAt",
      "updatedAt"
    )
    VALUES (
      ${jobId},
      ${input.profileId},
      ${input.opportunityId},
      ${configVersion},
      ${input.targetProfileDigest},
      ${input.targetOpportunityDigest},
      1,
      ${priority},
      'QUEUED'::"MatchRecalculationJobStatus",
      clock_timestamp(),
      clock_timestamp(),
      clock_timestamp()
    )
    ON CONFLICT ("profileId", "opportunityId")
    WHERE "status" IN ('QUEUED', 'RUNNING')
    DO UPDATE SET
      "matchingConfigVersion" = EXCLUDED."matchingConfigVersion",
      "targetProfileDigest" = COALESCE(EXCLUDED."targetProfileDigest", "MatchRecalculationJob"."targetProfileDigest"),
      "targetOpportunityDigest" = COALESCE(EXCLUDED."targetOpportunityDigest", "MatchRecalculationJob"."targetOpportunityDigest"),
      "triggerGeneration" = "MatchRecalculationJob"."triggerGeneration" + 1,
      "priority" = GREATEST("MatchRecalculationJob"."priority", EXCLUDED."priority"),
      "availableAt" = CASE
        WHEN "MatchRecalculationJob"."status" = 'QUEUED'
          THEN LEAST("MatchRecalculationJob"."availableAt", clock_timestamp())
        ELSE "MatchRecalculationJob"."availableAt"
      END,
      "updatedAt" = clock_timestamp()
  `;

  return jobId;
}

/**
 * Batch-enqueues or coalesces `MatchRecalculationJob` rows in deterministic
 * `(profileId ASC, opportunityId ASC)` order inside one round-trip to avoid
 * Neon interactive-transaction timeouts during fanout chunk expansion.
 */
export async function enqueueMatchRecalculationJobsBatchInTx(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  inputs: readonly EnqueueJobInTxInput[],
): Promise<number> {
  if (inputs.length === 0) {
    return 0;
  }

  const ordered = [...inputs].sort((a, b) => {
    const profileCmp = a.profileId.localeCompare(b.profileId);
    if (profileCmp !== 0) return profileCmp;
    return a.opportunityId.localeCompare(b.opportunityId);
  });

  const ids: string[] = [];
  const profileIds: string[] = [];
  const opportunityIds: string[] = [];
  const configVersions: string[] = [];
  const profileDigests: Array<string | null> = [];
  const oppDigests: Array<string | null> = [];
  const priorities: number[] = [];

  for (const item of ordered) {
    ids.push(`mrj-${randomUUID()}`);
    profileIds.push(item.profileId);
    opportunityIds.push(item.opportunityId);
    configVersions.push(item.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION);
    profileDigests.push(item.targetProfileDigest);
    oppDigests.push(item.targetOpportunityDigest);
    priorities.push(item.priority ?? 0);
  }

  await tx.$executeRaw`
    INSERT INTO "MatchRecalculationJob" (
      "id",
      "profileId",
      "opportunityId",
      "matchingConfigVersion",
      "targetProfileDigest",
      "targetOpportunityDigest",
      "triggerGeneration",
      "priority",
      "status",
      "availableAt",
      "createdAt",
      "updatedAt"
    )
    SELECT
      u."id",
      u."profileId",
      u."opportunityId",
      u."matchingConfigVersion",
      u."targetProfileDigest",
      u."targetOpportunityDigest",
      1,
      u."priority",
      'QUEUED'::"MatchRecalculationJobStatus",
      clock_timestamp(),
      clock_timestamp(),
      clock_timestamp()
    FROM unnest(
      ${ids}::text[],
      ${profileIds}::text[],
      ${opportunityIds}::text[],
      ${configVersions}::text[],
      ${profileDigests}::text[],
      ${oppDigests}::text[],
      ${priorities}::int[]
    ) AS u(
      "id",
      "profileId",
      "opportunityId",
      "matchingConfigVersion",
      "targetProfileDigest",
      "targetOpportunityDigest",
      "priority"
    )
    ORDER BY u."profileId" ASC, u."opportunityId" ASC
    ON CONFLICT ("profileId", "opportunityId")
    WHERE "status" IN ('QUEUED', 'RUNNING')
    DO UPDATE SET
      "matchingConfigVersion" = EXCLUDED."matchingConfigVersion",
      "targetProfileDigest" = COALESCE(EXCLUDED."targetProfileDigest", "MatchRecalculationJob"."targetProfileDigest"),
      "targetOpportunityDigest" = COALESCE(EXCLUDED."targetOpportunityDigest", "MatchRecalculationJob"."targetOpportunityDigest"),
      "triggerGeneration" = "MatchRecalculationJob"."triggerGeneration" + 1,
      "priority" = GREATEST("MatchRecalculationJob"."priority", EXCLUDED."priority"),
      "availableAt" = CASE
        WHEN "MatchRecalculationJob"."status" = 'QUEUED'
          THEN LEAST("MatchRecalculationJob"."availableAt", clock_timestamp())
        ELSE "MatchRecalculationJob"."availableAt"
      END,
      "updatedAt" = clock_timestamp()
  `;

  return ordered.length;
}

/**
 * Claims the next due PENDING fanout request atomically using `SKIP LOCKED`.
 */
export async function claimNextFanoutRequest(
  db: PrismaClient = defaultPrisma,
  options: { workerId: string; leaseDurationMs?: number } = { workerId: 'fanout-worker' },
): Promise<ClaimedFanoutRequest | null> {
  const leaseDurationMs = Math.max(
    1_000,
    Math.floor(options.leaseDurationMs ?? DEFAULT_FANOUT_LEASE_DURATION_MS),
  );
  const leaseToken = randomUUID();

  const rows = await db.$transaction(async (tx) => {
    await applyTransactionTimeouts(tx);
    return tx.$queryRaw<RawClaimedFanoutRow[]>`
      WITH claimed AS (
        SELECT f."id"
        FROM "MatchFanoutRequest" f
        WHERE f."status" = 'PENDING'::"MatchFanoutStatus"
          AND f."availableAt" <= clock_timestamp()
        ORDER BY f."createdAt" ASC
        LIMIT 1
        FOR UPDATE OF f SKIP LOCKED
      )
      UPDATE "MatchFanoutRequest" f
      SET
        "status" = 'PROCESSING'::"MatchFanoutStatus",
        "workerId" = ${options.workerId},
        "leaseToken" = ${leaseToken},
        "leaseExpiresAt" = clock_timestamp() + (${leaseDurationMs} * interval '1 millisecond'),
        "updatedAt" = clock_timestamp()
      FROM claimed
      WHERE f."id" = claimed."id"
      RETURNING
        f."id",
        f."targetType",
        f."profileId",
        f."opportunityId",
        f."targetDigest",
        f."matchingConfigVersion",
        f."generation",
        f."cursorId",
        f."retryCount",
        f."leaseToken",
        f."workerId"
    `;
  }, NEON_MATCHING_TX_OPTIONS);

  const row = rows[0];
  if (!row) {
    return null;
  }

  return {
    id: row.id,
    targetType: row.targetType,
    profileId: row.profileId,
    opportunityId: row.opportunityId,
    targetDigest: row.targetDigest,
    matchingConfigVersion: row.matchingConfigVersion,
    generation: parsePgBigInt(row.generation),
    cursorId: row.cursorId,
    retryCount: row.retryCount,
    leaseToken: row.leaseToken,
    workerId: row.workerId,
  };
}

function isRowCurrentForFanoutSkip(
  row: RawMatchPrecheckRow,
  profileDigest: string,
  opportunityDigest: string,
  matchingConfigVersion: string,
  dbNowMs: number,
): boolean {
  if (
    row.profileDigest !== profileDigest ||
    row.opportunityDigest !== opportunityDigest ||
    row.matchingConfigVersion !== matchingConfigVersion
  ) {
    return false;
  }

  if (
    row.eligibilityStatus !== 'INELIGIBLE' &&
    row.applicationDeadline !== null
  ) {
    const deadlineMs =
      row.applicationDeadline instanceof Date
        ? row.applicationDeadline.getTime()
        : new Date(row.applicationDeadline).getTime();
    if (deadlineMs <= dbNowMs) {
      return false;
    }
  }

  if (row.eligibilityStatus === 'INELIGIBLE' && row.scoringVersion === DETERMINISTIC_SCORING_VERSION) {
    return true;
  }

  if (row.scoringVersion === HYBRID_SCORING_VERSION && row.aiEvaluationStatus === 'EVALUATED') {
    return true;
  }

  if (row.aiEvaluationStatus === 'FALLBACK_DETERMINISTIC') {
    const evidence = row.verifiedEvidence as
      | { aiFallback?: { reasonCode?: string | null } }
      | null
      | undefined;
    if (evidence?.aiFallback?.reasonCode === 'NO_SEMANTIC_COMPONENTS_AVAILABLE') {
      return row.scoringVersion === DETERMINISTIC_SCORING_VERSION;
    }
  }

  return false;
}

class FanoutAbortedInChunkError extends Error {
  public readonly status: ExpandFanoutChunkResult['status'];
  constructor(status: ExpandFanoutChunkResult['status'], message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Implements `J12` fanout chunk expansion under one strict global parent lock order:
 * 1. Pre-transaction snapshot read of candidate target IDs (`ORDER BY id ASC LIMIT chunkSize + 1`).
 * 2. Bounded chunk transaction locking:
 *    `Profile` (`ORDER BY id ASC FOR NO KEY UPDATE`)
 *    -> `Opportunity` (`ORDER BY id ASC FOR NO KEY UPDATE`)
 *    -> `MatchFanoutRequest` (`FOR UPDATE`, verifying 5-field lease & generation)
 *    -> `MatchRecalculationJob` upserts (`ORDER BY profileId ASC, opportunityId ASC`)
 *    -> atomic `MatchFanoutRequest` cursor/status advance.
 * 3. Bounded retries on PostgreSQL `40P01` / `40001` / `55P03` with safe exhaustion lease release.
 */
export async function expandFanoutChunk(
  claimed: ClaimedFanoutRequest,
  db: PrismaClient = defaultPrisma,
  options: {
    chunkSize?: number;
    maxChunkTxRetries?: number;
    maxFanoutRetries?: number;
    sleep?: SleepFunction;
    random?: () => number;
    signal?: AbortSignal;
    logger?: StructuredLogger;
  } = {},
): Promise<ExpandFanoutChunkResult> {
  const chunkSize = Math.max(1, Math.min(500, Math.floor(options.chunkSize ?? DEFAULT_FANOUT_CHUNK_SIZE)));
  const maxChunkTxRetries = Math.max(
    0,
    options.maxChunkTxRetries ?? DEFAULT_TRANSIENT_DB_MAX_RETRIES,
  );
  const maxFanoutRetries = Math.max(1, options.maxFanoutRetries ?? DEFAULT_MAX_FANOUT_RETRIES);
  const logger = options.logger ?? defaultWorkerLogger;

  try {
    return await runWithTransientDbRetry(
      async () => {
        // Step 1: Pre-transaction read (zero row locks held while scanning ordered candidates).
        const cursorFloor = claimed.cursorId ?? '';
        const rawCandidates =
          claimed.targetType === 'PROFILE'
            ? await db.$queryRaw<Array<{ id: string }>>`
                SELECT "id"
                FROM "Opportunity"
                WHERE "id" > ${cursorFloor}
                ORDER BY "id" ASC
                LIMIT ${chunkSize + 1}
              `
            : await db.$queryRaw<Array<{ id: string }>>`
                SELECT "id"
                FROM "Profile"
                WHERE "id" > ${cursorFloor}
                ORDER BY "id" ASC
                LIMIT ${chunkSize + 1}
              `;

        const hasMore = rawCandidates.length > chunkSize;
        const pageRows = hasMore ? rawCandidates.slice(0, chunkSize) : rawCandidates;
        const candidateIds = pageRows.map((r) => r.id);
        const chunkMaxId = candidateIds.length > 0 ? candidateIds[candidateIds.length - 1]! : claimed.cursorId;

        return db.$transaction(async (tx) => {
          await applyTransactionTimeouts(tx);

          // Step 2: Acquire surviving parent locks in universal global order:
          // Profile (id ASC) -> Opportunity (id ASC) -> MatchFanoutRequest FOR UPDATE.
          const profileIdsToLock =
            claimed.targetType === 'PROFILE'
              ? claimed.profileId
                ? [claimed.profileId]
                : []
              : [...candidateIds];

          const opportunityIdsToLock =
            claimed.targetType === 'PROFILE'
              ? [...candidateIds]
              : claimed.opportunityId
                ? [claimed.opportunityId]
                : [];

          let survivingProfileIds: string[] = [];
          if (profileIdsToLock.length > 0) {
            const lockedProfiles = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT "id"
              FROM "Profile"
              WHERE "id" = ANY(${profileIdsToLock}::text[])
              ORDER BY "id" ASC
              FOR NO KEY UPDATE
            `;
            survivingProfileIds = lockedProfiles.map((r) => r.id);
          }

          if (claimed.targetType === 'PROFILE' && survivingProfileIds.length === 0) {
            throw new FanoutAbortedInChunkError(
              'FANOUT_PARENT_DELETED',
              'Anchor Profile deleted before fanout chunk expansion.',
            );
          }

          let survivingOpportunityIds: string[] = [];
          if (opportunityIdsToLock.length > 0) {
            const lockedOpportunities = await tx.$queryRaw<Array<{ id: string }>>`
              SELECT "id"
              FROM "Opportunity"
              WHERE "id" = ANY(${opportunityIdsToLock}::text[])
              ORDER BY "id" ASC
              FOR NO KEY UPDATE
            `;
            survivingOpportunityIds = lockedOpportunities.map((r) => r.id);
          }

          if (claimed.targetType === 'OPPORTUNITY' && survivingOpportunityIds.length === 0) {
            throw new FanoutAbortedInChunkError(
              'FANOUT_PARENT_DELETED',
              'Anchor Opportunity deleted before fanout chunk expansion.',
            );
          }

          // Step 3: Lock MatchFanoutRequest FOR UPDATE AFTER locking parents; verify lease + generation.
          const fenceRows = await tx.$queryRaw<RawFanoutFenceRow[]>`
            SELECT
              "id",
              "status",
              "workerId",
              "leaseToken",
              "leaseExpiresAt",
              "generation",
              "retryCount",
              clock_timestamp() AS "dbNow"
            FROM "MatchFanoutRequest"
            WHERE "id" = ${claimed.id}
            FOR UPDATE
          `;

          const fence = fenceRows[0];
          if (!fence) {
            throw new FanoutAbortedInChunkError(
              'FANOUT_PARENT_DELETED',
              'Fanout request deleted concurrently.',
            );
          }

          const dbNowMs =
            fence.dbNow instanceof Date ? fence.dbNow.getTime() : new Date(fence.dbNow).getTime();
          const leaseExpiresMs = fence.leaseExpiresAt
            ? fence.leaseExpiresAt instanceof Date
              ? fence.leaseExpiresAt.getTime()
              : new Date(fence.leaseExpiresAt).getTime()
            : 0;

          if (
            fence.status !== 'PROCESSING' ||
            fence.workerId !== claimed.workerId ||
            fence.leaseToken !== claimed.leaseToken ||
            leaseExpiresMs <= dbNowMs
          ) {
            throw new FanoutAbortedInChunkError(
              'FANOUT_LEASE_LOST',
              'Fanout request lease was lost or expired before chunk commit.',
            );
          }

          if (parsePgBigInt(fence.generation) !== claimed.generation) {
            throw new FanoutAbortedInChunkError(
              'GENERATION_SUPERSEDED',
              'Fanout request generation advanced before chunk commit.',
            );
          }

          // Load full parent entities for surviving locked IDs to ensure accurate canonical digests.
          const [profiles, opportunities] = await Promise.all([
            survivingProfileIds.length > 0
              ? tx.profile.findMany({
                  where: { id: { in: survivingProfileIds } },
                  include: FANOUT_PROFILE_INCLUDE,
                  orderBy: { id: 'asc' },
                })
              : Promise.resolve([]),
            survivingOpportunityIds.length > 0
              ? tx.opportunity.findMany({
                  where: { id: { in: survivingOpportunityIds } },
                  include: FANOUT_OPPORTUNITY_INCLUDE,
                  orderBy: { id: 'asc' },
                })
              : Promise.resolve([]),
          ]);

          const profileDigests = new Map<string, string>();
          for (const p of profiles) {
            profileDigests.set(p.id, p.contentDigest ?? computeProfileContentDigest(p));
          }

          const oppDigests = new Map<string, string>();
          for (const o of opportunities) {
            oppDigests.set(o.id, o.contentDigest ?? computeOpportunityContentDigest(o));
          }

          // Load existing matches for the surviving pairs to skip unchanged CURRENT matches.
          const existingMatches =
            profiles.length > 0 && opportunities.length > 0
              ? await tx.$queryRaw<RawMatchPrecheckRow[]>`
                  SELECT
                    om."profileId",
                    om."opportunityId",
                    om."eligibilityStatus"::text AS "eligibilityStatus",
                    om."scoringVersion",
                    om."aiEvaluationStatus"::text AS "aiEvaluationStatus",
                    om."matchingConfigVersion",
                    om."profileDigest",
                    om."opportunityDigest",
                    om."verifiedEvidence",
                    o."applicationDeadline"
                  FROM "OpportunityMatch" om
                  INNER JOIN "Opportunity" o ON o."id" = om."opportunityId"
                  WHERE om."profileId" = ANY(${survivingProfileIds}::text[])
                    AND om."opportunityId" = ANY(${survivingOpportunityIds}::text[])
                `
              : [];

          const matchByPair = new Map<string, RawMatchPrecheckRow>();
          for (const m of existingMatches) {
            matchByPair.set(`${m.profileId}\0${m.opportunityId}`, m);
          }

          // Build canonical deterministic pairs ordered strictly by (profileId ASC, opportunityId ASC).
          const sortedProfileIds = [...profileDigests.keys()].sort();
          const sortedOpportunityIds = [...oppDigests.keys()].sort();

          const suppressedPairKeys = await findActiveSuppressedPairKeysInBatch(tx, {
            profileIds: sortedProfileIds,
            opportunityIds: sortedOpportunityIds,
            matchingConfigVersion: claimed.matchingConfigVersion,
          });

          const jobsToEnqueue: EnqueueJobInTxInput[] = [];
          let skippedCurrentCount = 0;
          let skippedSuppressedCount = 0;

          for (const pId of sortedProfileIds) {
            const pDigest = profileDigests.get(pId)!;
            for (const oId of sortedOpportunityIds) {
              const oDigest = oppDigests.get(oId)!;
              const existingMatch = matchByPair.get(`${pId}\0${oId}`);

              if (
                existingMatch &&
                isRowCurrentForFanoutSkip(
                  existingMatch,
                  pDigest,
                  oDigest,
                  claimed.matchingConfigVersion,
                  dbNowMs,
                )
              ) {
                skippedCurrentCount += 1;
                continue;
              }

              const suppressionKey = `${pId}\0${oId}\0${pDigest}\0${oDigest}`;
              if (suppressedPairKeys.has(suppressionKey)) {
                skippedSuppressedCount += 1;
                continue;
              }

              jobsToEnqueue.push({
                profileId: pId,
                opportunityId: oId,
                targetProfileDigest: pDigest,
                targetOpportunityDigest: oDigest,
                matchingConfigVersion: claimed.matchingConfigVersion,
              });
            }
          }

          const enqueuedJobsCount = await enqueueMatchRecalculationJobsBatchInTx(tx, jobsToEnqueue);

          // Step 4: Advance cursor & status atomically in the exact same commit.
          if (hasMore) {
            await tx.$executeRaw`
              UPDATE "MatchFanoutRequest"
              SET
                "status" = 'PENDING'::"MatchFanoutStatus",
                "cursorId" = ${chunkMaxId},
                "workerId" = NULL,
                "leaseToken" = NULL,
                "leaseExpiresAt" = NULL,
                "availableAt" = clock_timestamp(),
                "updatedAt" = clock_timestamp()
              WHERE "id" = ${claimed.id}
            `;
          } else {
            await tx.$executeRaw`
              UPDATE "MatchFanoutRequest"
              SET
                "status" = 'COMPLETED'::"MatchFanoutStatus",
                "cursorId" = ${chunkMaxId},
                "workerId" = NULL,
                "leaseToken" = NULL,
                "leaseExpiresAt" = NULL,
                "finishedAt" = clock_timestamp(),
                "updatedAt" = clock_timestamp()
              WHERE "id" = ${claimed.id}
            `;
          }

          return {
            fanoutId: claimed.id,
            status: hasMore ? 'EXPANDED_MORE' : 'COMPLETED',
            targetType: claimed.targetType,
            enqueuedJobsCount,
            skippedCurrentCount,
            skippedSuppressedCount,
            nextCursorId: chunkMaxId ?? null,
          };
        }, NEON_MATCHING_TX_OPTIONS);
      },
      {
        maxRetries: maxChunkTxRetries,
        signal: options.signal,
        sleep: options.sleep,
        random: options.random,
      },
    );
  } catch (error) {
    if (error instanceof FanoutAbortedInChunkError) {
      return {
        fanoutId: claimed.id,
        status: error.status,
        targetType: claimed.targetType,
        enqueuedJobsCount: 0,
        skippedCurrentCount: 0,
        skippedSuppressedCount: 0,
        nextCursorId: claimed.cursorId,
      };
    }

    if (isTransientDbConflictError(error)) {
      logger.warn('match_fanout_retry_exhausted_total', {
        fanoutId: claimed.id,
        targetType: claimed.targetType,
        generation: claimed.generation.toString(),
        retryCount: claimed.retryCount,
        error: serializeSafeError(error, { includeStack: false }),
      });

      const nextRetryCount = claimed.retryCount + 1;
      const exhausted = nextRetryCount >= maxFanoutRetries;
      const backoffMs = DEFAULT_FANOUT_BACKOFF_BASE_MS * 2 ** claimed.retryCount;

      await db.$executeRaw`
        UPDATE "MatchFanoutRequest"
        SET
          "status" = CASE
            WHEN ${exhausted} THEN 'FAILED'::"MatchFanoutStatus"
            ELSE 'PENDING'::"MatchFanoutStatus"
          END,
          "retryCount" = ${nextRetryCount},
          "errorCode" = CASE WHEN ${exhausted} THEN 'FANOUT_TX_RETRY_EXHAUSTED' ELSE NULL END,
          "errorSummary" = ${serializeSafeError(error, { includeStack: false }).message},
          "workerId" = NULL,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "availableAt" = CASE
            WHEN ${exhausted} THEN "availableAt"
            ELSE clock_timestamp() + (${backoffMs} * interval '1 millisecond')
          END,
          "finishedAt" = CASE WHEN ${exhausted} THEN clock_timestamp() ELSE NULL END,
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${claimed.id}
          AND "status" = 'PROCESSING'::"MatchFanoutStatus"
          AND "workerId" = ${claimed.workerId}
          AND "leaseToken" = ${claimed.leaseToken}
          AND "generation" = ${claimed.generation}
      `.catch(() => undefined);

      return {
        fanoutId: claimed.id,
        status: 'RETRY_EXHAUSTED_RELEASED',
        targetType: claimed.targetType,
        enqueuedJobsCount: 0,
        skippedCurrentCount: 0,
        skippedSuppressedCount: 0,
        nextCursorId: claimed.cursorId,
      };
    }

    throw error;
  }
}

/**
 * Recovers expired `PROCESSING` fanout requests back to `PENDING` (or `FAILED` when retry limit
 * reached) while preserving `cursorId` and `generation`.
 */
export async function recoverExpiredFanoutRequests(
  db: PrismaClient = defaultPrisma,
  options: { maxFanoutRetries?: number; backoffMs?: number } = {},
): Promise<{ requeuedCount: number; failedCount: number }> {
  const maxRetries = Math.max(1, options.maxFanoutRetries ?? DEFAULT_MAX_FANOUT_RETRIES);
  const backoffMs = Math.max(500, options.backoffMs ?? DEFAULT_FANOUT_BACKOFF_BASE_MS);

  const updated = await db.$queryRaw<Array<{ status: MatchFanoutStatus }>>`
    WITH expired AS (
      SELECT f."id"
      FROM "MatchFanoutRequest" f
      WHERE f."status" = 'PROCESSING'::"MatchFanoutStatus"
        AND f."leaseExpiresAt" <= clock_timestamp()
      ORDER BY f."leaseExpiresAt" ASC
      LIMIT 50
      FOR UPDATE OF f SKIP LOCKED
    )
    UPDATE "MatchFanoutRequest" f
    SET
      "retryCount" = f."retryCount" + 1,
      "status" = CASE
        WHEN f."retryCount" + 1 >= ${maxRetries} THEN 'FAILED'::"MatchFanoutStatus"
        ELSE 'PENDING'::"MatchFanoutStatus"
      END,
      "errorCode" = CASE
        WHEN f."retryCount" + 1 >= ${maxRetries} THEN 'FANOUT_LEASE_EXHAUSTED'
        ELSE 'FANOUT_LEASE_EXPIRED'
      END,
      "workerId" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "availableAt" = CASE
        WHEN f."retryCount" + 1 >= ${maxRetries} THEN f."availableAt"
        ELSE clock_timestamp() + (${backoffMs} * interval '1 millisecond')
      END,
      "finishedAt" = CASE
        WHEN f."retryCount" + 1 >= ${maxRetries} THEN clock_timestamp()
        ELSE NULL
      END,
      "updatedAt" = clock_timestamp()
    FROM expired
    WHERE f."id" = expired."id"
    RETURNING f."status"
  `;

  let requeuedCount = 0;
  let failedCount = 0;
  for (const row of updated) {
    if (row.status === 'PENDING') {
      requeuedCount += 1;
    } else if (row.status === 'FAILED') {
      failedCount += 1;
    }
  }
  return { requeuedCount, failedCount };
}
