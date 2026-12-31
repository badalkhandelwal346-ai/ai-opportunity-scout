import { randomUUID } from 'node:crypto';
import {
  defaultWorkerLogger,
  type StructuredLogger,
} from '../config/logger.js';
import { prisma as defaultPrisma } from '../config/prisma.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import type {
  MatchCancellationReason,
  MatchRecalculationJobStatus,
} from '../generated/prisma/enums.js';
import { acquireTransactionAdvisoryLocks } from './opportunity.service.js';
import {
  applyTransactionTimeouts,
  buildMatchingPairAdvisoryLock,
  DEFAULT_MATCHING_CONFIG_VERSION,
  NEON_MATCHING_TX_OPTIONS,
  parsePgBigInt,
  runWithTransientDbRetry,
} from '../matching/dbTransaction.js';
import {
  getEquivalentSemanticModelIds,
  resolveConfiguredModelId,
} from '../matching/freshness.js';
import {
  DETERMINISTIC_SCORING_VERSION,
  HYBRID_SCORING_VERSION,
  SEMANTIC_PROMPT_VERSION,
  type HybridMatchResult,
} from '../matching/index.js';
import {
  buildOpportunityMatchWritePayload,
  isExistingMatchProtectedFromFallbackOverwrite,
  lockMatchingPairParentsAndMatchInTx,
  lockOpportunityMatchRowForUpdateInTx,
} from '../matching/matchPersistenceHelper.js';
import {
  computeOpportunityContentDigest,
  computeProfileContentDigest,
} from '../utils/matchingDigests.js';
import { enqueueMatchRecalculationJobInTx, recoverExpiredFanoutRequests } from './matchFanout.service.js';
import {
  insertTerminalFallbackSuppressionInTx,
  readCommittedSuppressionBaselineEpoch,
} from './matchSuppression.service.js';

export const DEFAULT_JOB_LEASE_DURATION_MS = 90_000;
export const DEFAULT_MAX_JOB_ATTEMPTS = 3;
export const DEFAULT_MAX_STALE_DEFERRALS = 5;
export const DEFAULT_JOB_RETRY_BASE_DELAY_MS = 15_000;
export const DEFAULT_STALE_DEFERRAL_DELAY_MS = 5_000;
export const DEFAULT_RECONCILE_BATCH_LIMIT = 50;

export type J7FailureCategory = 'CATEGORY_A' | 'CATEGORY_B' | 'CATEGORY_C';

export interface ClaimedMatchRecalculationJob {
  id: string;
  profileId: string;
  opportunityId: string;
  matchingConfigVersion: string;
  snapshotProfileDigest: string;
  snapshotOpportunityDigest: string;
  baselineEpoch: bigint;
  attemptCount: number;
  staleDeferralCount: number;
  workerId: string;
  leaseToken: string;
  preloadedProfile?: unknown;
  preloadedOpportunity?: unknown;
}

export interface JobLeaseFence {
  jobId: string;
  workerId: string;
  leaseToken: string;
}

export interface CancelJobResult {
  jobId: string;
  outcome: 'CANCELLED_QUEUED' | 'CANCEL_REQUESTED_RUNNING' | 'JOB_ALREADY_TERMINATED';
  status: MatchRecalculationJobStatus | null;
  cancelRequested: boolean;
  cancellationReason: MatchCancellationReason | null;
}

export type PersistJobOutcome =
  | {
      outcome: 'SUCCEEDED';
      outcomeCode:
        | 'HYBRID_PERSISTED'
        | 'DETERMINISTIC_INELIGIBLE_PERSISTED'
        | 'COMPLETED_BY_CONCURRENT_CURRENT_MATCH';
    }
  | {
      outcome: 'FALLBACK_REQUEUED';
      failureCode: string;
      attemptCount: number;
    }
  | {
      outcome: 'FALLBACK_FAILED_SUPPRESSED';
      failureCode: string;
      suppressionId: string;
      baselineEpoch: bigint;
      observedCommitEpoch: bigint;
    }
  | {
      outcome: 'STALE_SNAPSHOT';
      freshProfileDigest: string;
      freshOpportunityDigest: string;
    }
  | {
      outcome: 'CANCELLED';
      cancellationReason: MatchCancellationReason;
    }
  | {
      outcome: 'LEASE_LOST';
    }
  | {
      outcome: 'PARENT_MISSING';
    };

export interface StaleDeferralOutcome {
  outcome: 'REQUEUED' | 'STALE_DEFERRAL_EXHAUSTED' | 'CANCELLED' | 'LEASE_LOST' | 'PARENT_MISSING';
  staleDeferralCount?: number;
  targetProfileDigest?: string | null;
  targetOpportunityDigest?: string | null;
  cancellationReason?: MatchCancellationReason;
}

export interface J7RequeueOutcome {
  outcome: 'REQUEUED' | 'FAILED' | 'CANCELLED' | 'LEASE_LOST' | 'PARENT_MISSING';
  attemptCount?: number;
  targetProfileDigest?: string | null;
  targetOpportunityDigest?: string | null;
  cancellationReason?: MatchCancellationReason;
}

interface RawClaimedJobRow {
  id: string;
  profileId: string;
  opportunityId: string;
  matchingConfigVersion: string;
  attemptCount: number;
  staleDeferralCount: number;
  workerId: string;
  leaseToken: string;
}

interface RawLockedJobRow {
  id: string;
  profileId: string;
  opportunityId: string;
  matchingConfigVersion: string;
  status: MatchRecalculationJobStatus;
  workerId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | string | null;
  attemptCount: number;
  staleDeferralCount: number;
  cancelRequested: boolean;
  cancellationReason: MatchCancellationReason | null;
  baselineEpoch: bigint | number | string | null;
  targetProfileDigest: string | null;
  targetOpportunityDigest: string | null;
  dbNow: Date | string;
}

interface RawHeartbeatRow {
  cancelRequested: boolean;
  cancellationReason: MatchCancellationReason | null;
}

interface RawPairDigestRow {
  profileId: string;
  opportunityId: string;
  profileDigest: string;
  opportunityDigest: string;
}

const JOB_PROFILE_INCLUDE = {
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

const JOB_OPPORTUNITY_INCLUDE = {
  skills: {
    orderBy: { normalizedName: 'asc' },
  },
} as const;

function toMs(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function isLeaseValid(row: RawLockedJobRow, fence: JobLeaseFence): boolean {
  if (row.status !== 'RUNNING') return false;
  if (row.workerId !== fence.workerId) return false;
  if (row.leaseToken !== fence.leaseToken) return false;
  if (!row.leaseExpiresAt) return false;
  return toMs(row.leaseExpiresAt) > toMs(row.dbNow);
}

/**
 * Enqueues or coalesces a single pair job (`J1`) cleanly outside fanout expansion using
 * universal parent lock ordering (`Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE`
 * -> `MatchRecalculationJob` upsert).
 */
export async function enqueueManualPairRecalculation(
  profileId: string,
  opportunityId: string,
  db: PrismaClient = defaultPrisma,
  options: { matchingConfigVersion?: string; priority?: number } = {},
): Promise<{ jobId: string; enqueued: boolean }> {
  return runWithTransientDbRetry(async () =>
    db.$transaction(async (tx) => {
      await applyTransactionTimeouts(tx);
      await tx.$queryRaw`
        SELECT "id" FROM "Profile" WHERE "id" = ${profileId} FOR NO KEY UPDATE
      `;
      await tx.$queryRaw`
        SELECT "id" FROM "Opportunity" WHERE "id" = ${opportunityId} FOR NO KEY UPDATE
      `;

      const [profile, opportunity] = await Promise.all([
        tx.profile.findUnique({ where: { id: profileId }, include: JOB_PROFILE_INCLUDE }),
        tx.opportunity.findUnique({
          where: { id: opportunityId },
          include: JOB_OPPORTUNITY_INCLUDE,
        }),
      ]);

      if (!profile || !opportunity) {
        return { jobId: '', enqueued: false };
      }

      const pDigest = profile.contentDigest ?? computeProfileContentDigest(profile);
      const oDigest = opportunity.contentDigest ?? computeOpportunityContentDigest(opportunity);

      const jobId = await enqueueMatchRecalculationJobInTx(tx, {
        profileId: profile.id,
        opportunityId: opportunity.id,
        targetProfileDigest: pDigest,
        targetOpportunityDigest: oDigest,
        matchingConfigVersion: options.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION,
        priority: options.priority ?? 10,
      });

      return { jobId, enqueued: true };
    }, NEON_MATCHING_TX_OPTIONS),
  );
}

/**
 * Implements `J2`: Atomically claims the next due `QUEUED` job via `MATERIALIZED ... SKIP LOCKED`,
 * captures committed parent snapshot digests (`snapshotProfileDigest`, `snapshotOpportunityDigest`)
 * and the committed suppression reset epoch (`baselineEpoch`) before off-transaction evaluation.
 */
export async function claimNextMatchRecalculationJob(
  db: PrismaClient = defaultPrisma,
  options: { workerId: string; leaseDurationMs?: number } = { workerId: 'match-worker' },
): Promise<ClaimedMatchRecalculationJob | null> {
  const leaseDurationMs = Math.max(
    1_000,
    Math.floor(options.leaseDurationMs ?? DEFAULT_JOB_LEASE_DURATION_MS),
  );
  const leaseToken = randomUUID();

  // Read baselineEpoch before claiming so it cleanly precedes all work in this evaluation.
  const baselineEpoch = await readCommittedSuppressionBaselineEpoch(db);

  const claimedRow = await db.$transaction(async (tx) => {
    await applyTransactionTimeouts(tx);
    const rows = await tx.$queryRaw<RawClaimedJobRow[]>`
      WITH claimed AS MATERIALIZED (
        SELECT j."id"
        FROM "MatchRecalculationJob" j
        WHERE j."status" = 'QUEUED'::"MatchRecalculationJobStatus"
          AND j."availableAt" <= clock_timestamp()
          AND j."cancelRequested" = false
        ORDER BY j."priority" DESC, j."availableAt" ASC, j."createdAt" ASC
        LIMIT 1
        FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE "MatchRecalculationJob" j
      SET
        "status" = 'RUNNING'::"MatchRecalculationJobStatus",
        "workerId" = ${options.workerId},
        "leaseToken" = ${leaseToken},
        "lastHeartbeatAt" = clock_timestamp(),
        "leaseExpiresAt" = clock_timestamp() + (${leaseDurationMs} * interval '1 millisecond'),
        "startedAt" = COALESCE(j."startedAt", clock_timestamp()),
        "baselineEpoch" = ${baselineEpoch},
        "updatedAt" = clock_timestamp()
      FROM claimed
      WHERE j."id" = claimed."id"
      RETURNING
        j."id",
        j."profileId",
        j."opportunityId",
        j."matchingConfigVersion",
        j."attemptCount",
        j."staleDeferralCount",
        j."workerId",
        j."leaseToken"
    `;
    return rows[0] ?? null;
  }, NEON_MATCHING_TX_OPTIONS);

  if (!claimedRow) {
    return null;
  }

  // Load current committed snapshot digests for Profile and Opportunity cleanly under short read.
  const [profile, opportunity] = await Promise.all([
    db.profile.findUnique({ where: { id: claimedRow.profileId }, include: JOB_PROFILE_INCLUDE }),
    db.opportunity.findUnique({
      where: { id: claimedRow.opportunityId },
      include: JOB_OPPORTUNITY_INCLUDE,
    }),
  ]);

  if (!profile || !opportunity) {
    // Parent deleted concurrently; cleanly release/cancel job if still present.
    await db.$executeRaw`
      UPDATE "MatchRecalculationJob"
      SET
        "status" = 'CANCELLED'::"MatchRecalculationJobStatus",
        "cancelRequested" = true,
        "cancellationReason" = COALESCE("cancellationReason", 'OBSOLETE_CANCELLED'::"MatchCancellationReason"),
        "workerId" = NULL,
        "leaseToken" = NULL,
        "leaseExpiresAt" = NULL,
        "finishedAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp()
      WHERE "id" = ${claimedRow.id}
        AND "status" = 'RUNNING'::"MatchRecalculationJobStatus"
        AND "workerId" = ${claimedRow.workerId}
        AND "leaseToken" = ${claimedRow.leaseToken}
    `.catch(() => undefined);
    return null;
  }

  const snapshotProfileDigest = computeProfileContentDigest(profile);
  const snapshotOpportunityDigest = computeOpportunityContentDigest(opportunity);

  // Record exact evaluated snapshot digests on the active lease row (fenced).
  await db.$executeRaw`
    UPDATE "MatchRecalculationJob"
    SET
      "snapshotProfileDigest" = ${snapshotProfileDigest},
      "snapshotOpportunityDigest" = ${snapshotOpportunityDigest},
      "updatedAt" = clock_timestamp()
    WHERE "id" = ${claimedRow.id}
      AND "status" = 'RUNNING'::"MatchRecalculationJobStatus"
      AND "workerId" = ${claimedRow.workerId}
      AND "leaseToken" = ${claimedRow.leaseToken}
  `;

  return {
    id: claimedRow.id,
    profileId: claimedRow.profileId,
    opportunityId: claimedRow.opportunityId,
    matchingConfigVersion: claimedRow.matchingConfigVersion,
    snapshotProfileDigest,
    snapshotOpportunityDigest,
    baselineEpoch,
    attemptCount: claimedRow.attemptCount,
    staleDeferralCount: claimedRow.staleDeferralCount,
    workerId: claimedRow.workerId,
    leaseToken: claimedRow.leaseToken,
    preloadedProfile: profile,
    preloadedOpportunity: opportunity,
  };
}

/**
 * Implements `J3`: Extends active job lease and polls cooperative `cancelRequested` flag.
 */
export async function heartbeatMatchRecalculationJob(
  fence: JobLeaseFence,
  db: PrismaClient = defaultPrisma,
  leaseDurationMs = DEFAULT_JOB_LEASE_DURATION_MS,
): Promise<{
  alive: boolean;
  cancelRequested: boolean;
  cancellationReason: MatchCancellationReason | null;
}> {
  const rows = await db.$queryRaw<RawHeartbeatRow[]>`
    UPDATE "MatchRecalculationJob"
    SET
      "lastHeartbeatAt" = clock_timestamp(),
      "leaseExpiresAt" = clock_timestamp() + (${Math.max(1_000, Math.floor(leaseDurationMs))} * interval '1 millisecond'),
      "updatedAt" = clock_timestamp()
    WHERE "id" = ${fence.jobId}
      AND "status" = 'RUNNING'::"MatchRecalculationJobStatus"
      AND "workerId" = ${fence.workerId}
      AND "leaseToken" = ${fence.leaseToken}
      AND "leaseExpiresAt" > clock_timestamp()
    RETURNING "cancelRequested", "cancellationReason"
  `;

  const row = rows[0];
  if (!row) {
    return { alive: false, cancelRequested: false, cancellationReason: null };
  }

  return {
    alive: true,
    cancelRequested: row.cancelRequested,
    cancellationReason: row.cancellationReason,
  };
}

/**
 * Implements `J4` (`QUEUED -> CANCELLED`) and cooperative signal for `J11` (`RUNNING`
 * `cancelRequested = true`). Preserves the first accepted `cancellationReason` via `COALESCE`
 * and cannot cancel an already-committed `SUCCEEDED` or `FAILED` job.
 */
export async function cancelMatchRecalculationJob(
  jobId: string,
  reason: MatchCancellationReason,
  db: PrismaClient = defaultPrisma,
): Promise<CancelJobResult> {
  const rows = await db.$queryRaw<
    Array<{
      id: string;
      status: MatchRecalculationJobStatus;
      cancelRequested: boolean;
      cancellationReason: MatchCancellationReason | null;
    }>
  >`
    UPDATE "MatchRecalculationJob"
    SET
      "status" = CASE
        WHEN "status" = 'QUEUED'::"MatchRecalculationJobStatus"
          THEN 'CANCELLED'::"MatchRecalculationJobStatus"
        ELSE "status"
      END,
      "cancelRequested" = true,
      "cancellationReason" = CASE
        WHEN "cancelRequested" = false THEN ${reason}::"MatchCancellationReason"
        ELSE COALESCE("cancellationReason", ${reason}::"MatchCancellationReason")
      END,
      "finishedAt" = CASE
        WHEN "status" = 'QUEUED'::"MatchRecalculationJobStatus" THEN clock_timestamp()
        ELSE "finishedAt"
      END,
      "updatedAt" = clock_timestamp()
    WHERE "id" = ${jobId}
      AND "status" IN ('QUEUED'::"MatchRecalculationJobStatus", 'RUNNING'::"MatchRecalculationJobStatus")
    RETURNING "id", "status", "cancelRequested", "cancellationReason"
  `;

  const row = rows[0];
  if (!row) {
    return {
      jobId,
      outcome: 'JOB_ALREADY_TERMINATED',
      status: null,
      cancelRequested: false,
      cancellationReason: null,
    };
  }

  return {
    jobId: row.id,
    outcome:
      row.status === 'CANCELLED' ? 'CANCELLED_QUEUED' : 'CANCEL_REQUESTED_RUNNING',
    status: row.status,
    cancelRequested: row.cancelRequested,
    cancellationReason: row.cancellationReason,
  };
}

/**
 * Policy cancellation helper when an Opportunity closes/expires and pending backlog jobs are
 * cancelled directly (`OPPORTUNITY_INELIGIBLE_CANCELLED`). Preserves any prior first-accepted
 * reason via `COALESCE`.
 */
export async function cancelPendingJobsForIneligibleOpportunity(
  opportunityId: string,
  db: PrismaClient = defaultPrisma,
): Promise<number> {
  const count = await db.$executeRaw`
    UPDATE "MatchRecalculationJob"
    SET
      "status" = CASE
        WHEN "status" = 'QUEUED'::"MatchRecalculationJobStatus"
          THEN 'CANCELLED'::"MatchRecalculationJobStatus"
        ELSE "status"
      END,
      "cancelRequested" = true,
      "cancellationReason" = COALESCE("cancellationReason", 'OPPORTUNITY_INELIGIBLE_CANCELLED'::"MatchCancellationReason"),
      "finishedAt" = CASE
        WHEN "status" = 'QUEUED'::"MatchRecalculationJobStatus" THEN clock_timestamp()
        ELSE "finishedAt"
      END,
      "updatedAt" = clock_timestamp()
    WHERE "opportunityId" = ${opportunityId}
      AND "status" IN ('QUEUED'::"MatchRecalculationJobStatus", 'RUNNING'::"MatchRecalculationJobStatus")
  `;

  return count;
}

async function lockJobRowForUpdateInTx(
  tx: Pick<PrismaClient, '$queryRaw'>,
  jobId: string,
): Promise<RawLockedJobRow | null> {
  const rows = await tx.$queryRaw<RawLockedJobRow[]>`
    SELECT
      "id",
      "profileId",
      "opportunityId",
      "matchingConfigVersion",
      "status",
      "workerId",
      "leaseToken",
      "leaseExpiresAt",
      "attemptCount",
      "staleDeferralCount",
      "cancelRequested",
      "cancellationReason",
      "baselineEpoch",
      "targetProfileDigest",
      "targetOpportunityDigest",
      clock_timestamp() AS "dbNow"
    FROM "MatchRecalculationJob"
    WHERE "id" = ${jobId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

async function transitionCancelledInTx(
  tx: Pick<PrismaClient, '$executeRaw'>,
  jobId: string,
  existingReason: MatchCancellationReason | null,
  fallbackReason: MatchCancellationReason = 'OBSOLETE_CANCELLED',
): Promise<MatchCancellationReason> {
  const effectiveReason = existingReason ?? fallbackReason;
  await tx.$executeRaw`
    UPDATE "MatchRecalculationJob"
    SET
      "status" = 'CANCELLED'::"MatchRecalculationJobStatus",
      "cancelRequested" = true,
      "cancellationReason" = COALESCE("cancellationReason", ${effectiveReason}::"MatchCancellationReason"),
      "workerId" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "finishedAt" = clock_timestamp(),
      "updatedAt" = clock_timestamp()
    WHERE "id" = ${jobId}
  `;
  return effectiveReason;
}

/**
 * Implements `J5`: Graceful shutdown release (`RUNNING -> QUEUED`) preserving any concurrently
 * updated `target*Digest`, or routes to `J11` if `cancelRequested = true`.
 */
export async function releaseMatchJobOnShutdown(
  fence: JobLeaseFence,
  db: PrismaClient = defaultPrisma,
): Promise<'RELEASED' | 'CANCELLED' | 'LEASE_LOST'> {
  return db.$transaction(async (tx) => {
    await applyTransactionTimeouts(tx);
    const job = await lockJobRowForUpdateInTx(tx, fence.jobId);
    if (!job || !isLeaseValid(job, fence)) {
      return 'LEASE_LOST';
    }
    if (job.cancelRequested) {
      await transitionCancelledInTx(tx, job.id, job.cancellationReason);
      return 'CANCELLED';
    }

    await tx.$executeRaw`
      UPDATE "MatchRecalculationJob"
      SET
        "status" = 'QUEUED'::"MatchRecalculationJobStatus",
        "workerId" = NULL,
        "leaseToken" = NULL,
        "leaseExpiresAt" = NULL,
        "availableAt" = clock_timestamp(),
        "updatedAt" = clock_timestamp()
      WHERE "id" = ${job.id}
    `;
    return 'RELEASED';
  }, NEON_MATCHING_TX_OPTIONS);
}

/**
 * Implements `J6`: Commits a verified hybrid (or deterministic Stage-A `INELIGIBLE`) result
 * and marks the job `SUCCEEDED` inside one ACID transaction obeying global lock order:
 * `pg_advisory_xact_lock(pair)` -> `Profile FOR NO KEY UPDATE` -> `Opportunity FOR NO KEY UPDATE`
 * -> `MatchRecalculationJob FOR UPDATE` -> `OpportunityMatch FOR UPDATE`.
 */
export async function commitJobHybridOrIneligibleResult(
  input: {
    claim: ClaimedMatchRecalculationJob;
    result: HybridMatchResult;
    computedAt: Date;
  },
  db: PrismaClient = defaultPrisma,
): Promise<PersistJobOutcome> {
  const { claim, result, computedAt } = input;
  const lockPairs = [buildMatchingPairAdvisoryLock(claim.profileId, claim.opportunityId)];

  return runWithTransientDbRetry(() =>
    db.$transaction(async (tx) => {
      await applyTransactionTimeouts(tx);
      await acquireTransactionAdvisoryLocks(tx, lockPairs);

      await lockMatchingPairParentsAndMatchInTx(
        tx,
        claim.profileId,
        claim.opportunityId,
        computedAt,
      );

      const [freshProfile, freshOpportunity] = await Promise.all([
        tx.profile.findUnique({ where: { id: claim.profileId }, include: JOB_PROFILE_INCLUDE }),
        tx.opportunity.findUnique({
          where: { id: claim.opportunityId },
          include: JOB_OPPORTUNITY_INCLUDE,
        }),
      ]);

      // Lock MatchRecalculationJob FOR UPDATE BEFORE touching OpportunityMatch (J11 race fence).
      const job = await lockJobRowForUpdateInTx(tx, claim.id);
      if (!job || !isLeaseValid(job, { jobId: claim.id, workerId: claim.workerId, leaseToken: claim.leaseToken })) {
        return { outcome: 'LEASE_LOST' };
      }

      if (job.cancelRequested) {
        const reason = await transitionCancelledInTx(tx, job.id, job.cancellationReason);
        return { outcome: 'CANCELLED', cancellationReason: reason };
      }

      if (!freshProfile || !freshOpportunity) {
        return { outcome: 'PARENT_MISSING' };
      }

      const freshProfileDigest = computeProfileContentDigest(freshProfile);
      const freshOpportunityDigest = computeOpportunityContentDigest(freshOpportunity);

      if (
        freshProfileDigest !== claim.snapshotProfileDigest ||
        freshOpportunityDigest !== claim.snapshotOpportunityDigest
      ) {
        return {
          outcome: 'STALE_SNAPSHOT',
          freshProfileDigest,
          freshOpportunityDigest,
        };
      }

      if (freshProfile.contentDigest !== freshProfileDigest) {
        await tx.profile.update({
          where: { id: freshProfile.id },
          data: { contentDigest: freshProfileDigest },
        });
      }
      if (freshOpportunity.contentDigest !== freshOpportunityDigest) {
        await tx.opportunity.update({
          where: { id: freshOpportunity.id },
          data: { contentDigest: freshOpportunityDigest },
        });
      }

      await lockOpportunityMatchRowForUpdateInTx(tx, freshProfile.id, freshOpportunity.id);

      const writePayload = buildOpportunityMatchWritePayload({
        result,
        profileDigest: freshProfileDigest,
        opportunityDigest: freshOpportunityDigest,
        matchingConfigVersion: claim.matchingConfigVersion,
        computedAt,
      });

      const existing = await tx.opportunityMatch.findUnique({
        where: {
          profileId_opportunityId: {
            profileId: freshProfile.id,
            opportunityId: freshOpportunity.id,
          },
        },
        select: { id: true },
      });

      if (existing) {
        await tx.opportunityMatch.update({
          where: { id: existing.id },
          data: writePayload,
        });
      } else {
        await tx.opportunityMatch.create({
          data: {
            profileId: freshProfile.id,
            opportunityId: freshOpportunity.id,
            ...writePayload,
          },
        });
      }

      const outcomeCode =
        result.eligibilityStatus === 'INELIGIBLE' &&
        result.aiEvaluationStatus === 'SKIPPED_INELIGIBLE'
          ? 'DETERMINISTIC_INELIGIBLE_PERSISTED'
          : 'HYBRID_PERSISTED';

      await tx.$executeRaw`
        UPDATE "MatchRecalculationJob"
        SET
          "status" = 'SUCCEEDED'::"MatchRecalculationJobStatus",
          "outcomeCode" = ${outcomeCode},
          "failureCode" = NULL,
          "errorSummary" = NULL,
          "workerId" = NULL,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = clock_timestamp(),
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${job.id}
      `;

      return { outcome: 'SUCCEEDED', outcomeCode };
    }, NEON_MATCHING_TX_OPTIONS),
  );
}

/**
 * Implements `J9`: Atomic deterministic fallback persistence, non-overwrite protection against
 * any committed current hybrid/ineligible match, and job retry vs terminal `MatchFallbackSuppression`
 * inside ONE single fenced ACID transaction.
 */
export async function commitJobDeterministicFallback(
  input: {
    claim: ClaimedMatchRecalculationJob;
    result: HybridMatchResult;
    reasonCode: string;
    errorSummary?: string | null;
    computedAt: Date;
    maxAttempts?: number;
    retryBaseDelayMs?: number;
    suppressTtlMs?: number;
  },
  db: PrismaClient = defaultPrisma,
): Promise<PersistJobOutcome> {
  const { claim, result, reasonCode, computedAt } = input;
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS);
  const retryBaseDelayMs = Math.max(100, input.retryBaseDelayMs ?? DEFAULT_JOB_RETRY_BASE_DELAY_MS);
  const lockPairs = [buildMatchingPairAdvisoryLock(claim.profileId, claim.opportunityId)];

  return runWithTransientDbRetry(() =>
    db.$transaction(async (tx) => {
      await applyTransactionTimeouts(tx);
      await acquireTransactionAdvisoryLocks(tx, lockPairs);

      const { dbNowMs } = await lockMatchingPairParentsAndMatchInTx(
        tx,
        claim.profileId,
        claim.opportunityId,
        computedAt,
      );

      const [freshProfile, freshOpportunity] = await Promise.all([
        tx.profile.findUnique({ where: { id: claim.profileId }, include: JOB_PROFILE_INCLUDE }),
        tx.opportunity.findUnique({
          where: { id: claim.opportunityId },
          include: JOB_OPPORTUNITY_INCLUDE,
        }),
      ]);

      const job = await lockJobRowForUpdateInTx(tx, claim.id);
      if (!job || !isLeaseValid(job, { jobId: claim.id, workerId: claim.workerId, leaseToken: claim.leaseToken })) {
        return { outcome: 'LEASE_LOST' };
      }

      if (job.cancelRequested) {
        const reason = await transitionCancelledInTx(tx, job.id, job.cancellationReason);
        return { outcome: 'CANCELLED', cancellationReason: reason };
      }

      if (!freshProfile || !freshOpportunity) {
        return { outcome: 'PARENT_MISSING' };
      }

      const freshProfileDigest = computeProfileContentDigest(freshProfile);
      const freshOpportunityDigest = computeOpportunityContentDigest(freshOpportunity);

      // Re-verify freshness inside locked tx: if inputs drifted, abort J9 and let caller run J8 tx2.
      if (
        freshProfileDigest !== claim.snapshotProfileDigest ||
        freshOpportunityDigest !== claim.snapshotOpportunityDigest
      ) {
        return {
          outcome: 'STALE_SNAPSHOT',
          freshProfileDigest,
          freshOpportunityDigest,
        };
      }

      await lockOpportunityMatchRowForUpdateInTx(tx, freshProfile.id, freshOpportunity.id);

      const existing = await tx.opportunityMatch.findUnique({
        where: {
          profileId_opportunityId: {
            profileId: freshProfile.id,
            opportunityId: freshOpportunity.id,
          },
        },
        select: {
          id: true,
          profileDigest: true,
          opportunityDigest: true,
          matchingConfigVersion: true,
          scoringVersion: true,
          aiEvaluationStatus: true,
          eligibilityStatus: true,
          verifiedEvidence: true,
        },
      });

      // Exact J9 non-overwrite invariant: never overwrite an existing current hybrid or
      // authoritative INELIGIBLE match for the locked inputs (computedAt is ignored).
      if (
        existing &&
        isExistingMatchProtectedFromFallbackOverwrite({
          existing,
          freshProfileDigest,
          freshOpportunityDigest,
          matchingConfigVersion: claim.matchingConfigVersion,
          opportunityApplicationDeadline: freshOpportunity.applicationDeadline,
          referenceClockMs: dbNowMs,
        })
      ) {
        await tx.$executeRaw`
          UPDATE "MatchRecalculationJob"
          SET
            "status" = 'SUCCEEDED'::"MatchRecalculationJobStatus",
            "outcomeCode" = 'COMPLETED_BY_CONCURRENT_CURRENT_MATCH',
            "failureCode" = NULL,
            "errorSummary" = NULL,
            "workerId" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "finishedAt" = clock_timestamp(),
            "updatedAt" = clock_timestamp()
          WHERE "id" = ${job.id}
        `;
        return {
          outcome: 'SUCCEEDED',
          outcomeCode: 'COMPLETED_BY_CONCURRENT_CURRENT_MATCH',
        };
      }

      if (freshProfile.contentDigest !== freshProfileDigest) {
        await tx.profile.update({
          where: { id: freshProfile.id },
          data: { contentDigest: freshProfileDigest },
        });
      }
      if (freshOpportunity.contentDigest !== freshOpportunityDigest) {
        await tx.opportunity.update({
          where: { id: freshOpportunity.id },
          data: { contentDigest: freshOpportunityDigest },
        });
      }

      const writePayload = buildOpportunityMatchWritePayload({
        result,
        profileDigest: freshProfileDigest,
        opportunityDigest: freshOpportunityDigest,
        matchingConfigVersion: claim.matchingConfigVersion,
        computedAt,
      });

      if (existing) {
        await tx.opportunityMatch.update({
          where: { id: existing.id },
          data: writePayload,
        });
      } else {
        await tx.opportunityMatch.create({
          data: {
            profileId: freshProfile.id,
            opportunityId: freshOpportunity.id,
            ...writePayload,
          },
        });
      }

      const nextAttempts = job.attemptCount + 1;
      const isTerminal = nextAttempts >= maxAttempts;

      if (!isTerminal) {
        const delayMs = retryBaseDelayMs * 2 ** job.attemptCount;
        await tx.$executeRaw`
          UPDATE "MatchRecalculationJob" j
          SET
            "status" = 'QUEUED'::"MatchRecalculationJobStatus",
            "attemptCount" = ${nextAttempts},
            "failureCode" = ${reasonCode},
            "errorSummary" = ${input.errorSummary ?? null},
            "targetProfileDigest" = CASE
              WHEN j."targetProfileDigest" IS NULL
                OR j."targetProfileDigest" = ${claim.snapshotProfileDigest}
              THEN ${freshProfileDigest}
              ELSE j."targetProfileDigest"
            END,
            "targetOpportunityDigest" = CASE
              WHEN j."targetOpportunityDigest" IS NULL
                OR j."targetOpportunityDigest" = ${claim.snapshotOpportunityDigest}
              THEN ${freshOpportunityDigest}
              ELSE j."targetOpportunityDigest"
            END,
            "availableAt" = clock_timestamp() + (${delayMs} * interval '1 millisecond'),
            "workerId" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "updatedAt" = clock_timestamp()
          WHERE j."id" = ${job.id}
        `;
        return {
          outcome: 'FALLBACK_REQUEUED',
          failureCode: reasonCode,
          attemptCount: nextAttempts,
        };
      }

      // Terminal fallback: atomically transition job FAILED and record suppression strictly for
      // evaluated snapshot digests using originally captured `baselineEpoch`.
      const baselineEpoch =
        job.baselineEpoch !== null ? parsePgBigInt(job.baselineEpoch) : claim.baselineEpoch;

      await tx.$executeRaw`
        UPDATE "MatchRecalculationJob"
        SET
          "status" = 'FAILED'::"MatchRecalculationJobStatus",
          "attemptCount" = ${nextAttempts},
          "failureCode" = ${reasonCode},
          "errorSummary" = ${input.errorSummary ?? null},
          "workerId" = NULL,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = clock_timestamp(),
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${job.id}
      `;

      const suppression = await insertTerminalFallbackSuppressionInTx(tx, {
        profileId: freshProfile.id,
        opportunityId: freshOpportunity.id,
        profileDigest: claim.snapshotProfileDigest,
        opportunityDigest: claim.snapshotOpportunityDigest,
        matchingConfigVersion: claim.matchingConfigVersion,
        baselineEpoch,
        reasonCode,
        jobId: job.id,
        suppressTtlMs: input.suppressTtlMs,
      });

      return {
        outcome: 'FALLBACK_FAILED_SUPPRESSED',
        failureCode: reasonCode,
        suppressionId: suppression.id,
        baselineEpoch: suppression.baselineEpoch,
        observedCommitEpoch: suppression.observedCommitEpoch,
      };
    }, NEON_MATCHING_TX_OPTIONS),
  );
}

/**
 * Implements `J8` (`tx2`): Runs AFTER `tx1` detected a stale snapshot and aborted any match write.
 * Follows strict global lock order (`Profile FOR SHARE` -> `Opportunity FOR SHARE` ->
 * `MatchRecalculationJob FOR UPDATE`) so `contentDigest` stays stable through commit, applies the
 * exact two-branch `CASE` on `target*Digest`, and on exhaustion marks terminal `FAILED`
 * (`STALE_DEFERRAL_EXHAUSTED`) with ZERO suppression and ZERO `OpportunityMatch` writes.
 */
export async function handleStaleSnapshotDeferral(
  input: {
    claim: ClaimedMatchRecalculationJob;
    maxStaleDeferrals?: number;
    deferralDelayMs?: number;
    logger?: StructuredLogger;
  },
  db: PrismaClient = defaultPrisma,
): Promise<StaleDeferralOutcome> {
  const { claim } = input;
  const maxStaleDeferrals = Math.max(1, input.maxStaleDeferrals ?? DEFAULT_MAX_STALE_DEFERRALS);
  const deferralDelayMs = Math.max(100, input.deferralDelayMs ?? DEFAULT_STALE_DEFERRAL_DELAY_MS);
  const logger = input.logger ?? defaultWorkerLogger;

  const outcome = await runWithTransientDbRetry(() =>
    db.$transaction(async (tx) => {
      await applyTransactionTimeouts(tx);

      // Lock Order: Profile FOR SHARE -> Opportunity FOR SHARE -> MatchRecalculationJob FOR UPDATE.
      // FOR SHARE prevents concurrent FOR NO KEY UPDATE non-key digest updates until tx2 commits.
      const pLocked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Profile" WHERE "id" = ${claim.profileId} FOR SHARE
      `;
      const oLocked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "Opportunity" WHERE "id" = ${claim.opportunityId} FOR SHARE
      `;

      const job = await lockJobRowForUpdateInTx(tx, claim.id);
      if (
        !job ||
        !isLeaseValid(job, {
          jobId: claim.id,
          workerId: claim.workerId,
          leaseToken: claim.leaseToken,
        })
      ) {
        return { outcome: 'LEASE_LOST' } as StaleDeferralOutcome;
      }

      if (job.cancelRequested) {
        const reason = await transitionCancelledInTx(tx, job.id, job.cancellationReason);
        return { outcome: 'CANCELLED', cancellationReason: reason } as StaleDeferralOutcome;
      }

      if (pLocked.length === 0 || oLocked.length === 0) {
        return { outcome: 'PARENT_MISSING' } as StaleDeferralOutcome;
      }

      const [freshProfile, freshOpportunity] = await Promise.all([
        tx.profile.findUnique({ where: { id: claim.profileId }, include: JOB_PROFILE_INCLUDE }),
        tx.opportunity.findUnique({
          where: { id: claim.opportunityId },
          include: JOB_OPPORTUNITY_INCLUDE,
        }),
      ]);

      if (!freshProfile || !freshOpportunity) {
        return { outcome: 'PARENT_MISSING' } as StaleDeferralOutcome;
      }

      const freshProfileDigest = computeProfileContentDigest(freshProfile);
      const freshOpportunityDigest = computeOpportunityContentDigest(freshOpportunity);

      const updatedRows = await tx.$queryRaw<
        Array<{
          status: MatchRecalculationJobStatus;
          staleDeferralCount: number;
          targetProfileDigest: string | null;
          targetOpportunityDigest: string | null;
        }>
      >`
        UPDATE "MatchRecalculationJob" j
        SET
          "targetProfileDigest" = CASE
            WHEN j."targetProfileDigest" IS NULL
              OR j."targetProfileDigest" = ${claim.snapshotProfileDigest}
            THEN ${freshProfileDigest}
            ELSE j."targetProfileDigest"
          END,
          "targetOpportunityDigest" = CASE
            WHEN j."targetOpportunityDigest" IS NULL
              OR j."targetOpportunityDigest" = ${claim.snapshotOpportunityDigest}
            THEN ${freshOpportunityDigest}
            ELSE j."targetOpportunityDigest"
          END,
          "staleDeferralCount" = j."staleDeferralCount" + 1,
          "status" = CASE
            WHEN j."staleDeferralCount" + 1 >= ${maxStaleDeferrals}
              THEN 'FAILED'::"MatchRecalculationJobStatus"
            ELSE 'QUEUED'::"MatchRecalculationJobStatus"
          END,
          "failureCode" = CASE
            WHEN j."staleDeferralCount" + 1 >= ${maxStaleDeferrals}
              THEN 'STALE_DEFERRAL_EXHAUSTED'
            ELSE NULL
          END,
          "availableAt" = CASE
            WHEN j."staleDeferralCount" + 1 >= ${maxStaleDeferrals} THEN j."availableAt"
            ELSE clock_timestamp() + (${deferralDelayMs} * interval '1 millisecond')
          END,
          "leaseToken" = NULL,
          "workerId" = NULL,
          "leaseExpiresAt" = NULL,
          "finishedAt" = CASE
            WHEN j."staleDeferralCount" + 1 >= ${maxStaleDeferrals} THEN clock_timestamp()
            ELSE NULL
          END,
          "updatedAt" = clock_timestamp()
        WHERE j."id" = ${job.id}
          AND j."status" = 'RUNNING'::"MatchRecalculationJobStatus"
          AND j."workerId" = ${claim.workerId}
          AND j."leaseToken" = ${claim.leaseToken}
          AND j."leaseExpiresAt" > clock_timestamp()
          AND j."cancelRequested" = false
        RETURNING
          j."status",
          j."staleDeferralCount",
          j."targetProfileDigest",
          j."targetOpportunityDigest"
      `;

      const row = updatedRows[0];
      if (!row) {
        return { outcome: 'LEASE_LOST' } as StaleDeferralOutcome;
      }

      return {
        outcome: row.status === 'FAILED' ? 'STALE_DEFERRAL_EXHAUSTED' : 'REQUEUED',
        staleDeferralCount: row.staleDeferralCount,
        targetProfileDigest: row.targetProfileDigest,
        targetOpportunityDigest: row.targetOpportunityDigest,
      } as StaleDeferralOutcome;
    }, NEON_MATCHING_TX_OPTIONS),
  );

  if (outcome.outcome === 'STALE_DEFERRAL_EXHAUSTED') {
    logger.warn('match_recalculation_stale_deferral_exhausted_total', {
      jobId: claim.id,
      profileId: claim.profileId,
      opportunityId: claim.opportunityId,
      staleDeferralCount: outcome.staleDeferralCount,
      failureCode: 'STALE_DEFERRAL_EXHAUSTED',
      suppressed: false,
    });
  }

  return outcome;
}

/**
 * Implements `J7`: Category-strict operational/provider retry handling.
 * Never increments `staleDeferralCount` and never creates `MatchFallbackSuppression`.
 */
export async function handleJ7JobFailure(
  input: {
    claim: ClaimedMatchRecalculationJob;
    category: J7FailureCategory;
    failureCode: string;
    errorSummary?: string | null;
    maxAttempts?: number;
    retryBaseDelayMs?: number;
  },
  db: PrismaClient = defaultPrisma,
): Promise<J7RequeueOutcome> {
  const { claim, category, failureCode } = input;
  const maxAttempts = Math.max(1, input.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS);
  const retryBaseDelayMs = Math.max(100, input.retryBaseDelayMs ?? DEFAULT_JOB_RETRY_BASE_DELAY_MS);

  return runWithTransientDbRetry(() =>
    db.$transaction(async (tx) => {
      await applyTransactionTimeouts(tx);

      let freshProfileDigest: string | null = null;
      let freshOpportunityDigest: string | null = null;

      if (category === 'CATEGORY_B') {
        // Lock Order: Profile FOR SHARE -> Opportunity FOR SHARE -> MatchRecalculationJob FOR UPDATE
        const pLocked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "Profile" WHERE "id" = ${claim.profileId} FOR SHARE
        `;
        const oLocked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "Opportunity" WHERE "id" = ${claim.opportunityId} FOR SHARE
        `;

        if (pLocked.length === 0 || oLocked.length === 0) {
          const jobCheck = await lockJobRowForUpdateInTx(tx, claim.id);
          if (jobCheck?.cancelRequested) {
            const reason = await transitionCancelledInTx(tx, jobCheck.id, jobCheck.cancellationReason);
            return { outcome: 'CANCELLED', cancellationReason: reason };
          }
          return { outcome: 'PARENT_MISSING' };
        }

        const [freshProfile, freshOpportunity] = await Promise.all([
          tx.profile.findUnique({ where: { id: claim.profileId }, include: JOB_PROFILE_INCLUDE }),
          tx.opportunity.findUnique({
            where: { id: claim.opportunityId },
            include: JOB_OPPORTUNITY_INCLUDE,
          }),
        ]);

        if (!freshProfile || !freshOpportunity) {
          return { outcome: 'PARENT_MISSING' };
        }

        freshProfileDigest = computeProfileContentDigest(freshProfile);
        freshOpportunityDigest = computeOpportunityContentDigest(freshOpportunity);
      }

      const job = await lockJobRowForUpdateInTx(tx, claim.id);
      if (
        !job ||
        !isLeaseValid(job, {
          jobId: claim.id,
          workerId: claim.workerId,
          leaseToken: claim.leaseToken,
        })
      ) {
        return { outcome: 'LEASE_LOST' };
      }

      if (job.cancelRequested) {
        const reason = await transitionCancelledInTx(tx, job.id, job.cancellationReason);
        return { outcome: 'CANCELLED', cancellationReason: reason };
      }

      const nextAttempts = job.attemptCount + 1;
      const shouldFail = category === 'CATEGORY_C' || nextAttempts >= maxAttempts;
      const delayMs = retryBaseDelayMs * 2 ** job.attemptCount;

      if (shouldFail) {
        const updated = await tx.$queryRaw<
          Array<{
            attemptCount: number;
            targetProfileDigest: string | null;
            targetOpportunityDigest: string | null;
          }>
        >`
          UPDATE "MatchRecalculationJob"
          SET
            "status" = 'FAILED'::"MatchRecalculationJobStatus",
            "attemptCount" = ${nextAttempts},
            "failureCode" = ${failureCode},
            "errorSummary" = ${input.errorSummary ?? null},
            "workerId" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "finishedAt" = clock_timestamp(),
            "updatedAt" = clock_timestamp()
          WHERE "id" = ${job.id}
          RETURNING "attemptCount", "targetProfileDigest", "targetOpportunityDigest"
        `;
        return {
          outcome: 'FAILED',
          attemptCount: updated[0]?.attemptCount ?? nextAttempts,
          targetProfileDigest: updated[0]?.targetProfileDigest ?? job.targetProfileDigest,
          targetOpportunityDigest: updated[0]?.targetOpportunityDigest ?? job.targetOpportunityDigest,
        };
      }

      if (category === 'CATEGORY_B' && freshProfileDigest && freshOpportunityDigest) {
        const updated = await tx.$queryRaw<
          Array<{
            attemptCount: number;
            targetProfileDigest: string | null;
            targetOpportunityDigest: string | null;
          }>
        >`
          UPDATE "MatchRecalculationJob" j
          SET
            "status" = 'QUEUED'::"MatchRecalculationJobStatus",
            "attemptCount" = ${nextAttempts},
            "failureCode" = ${failureCode},
            "errorSummary" = ${input.errorSummary ?? null},
            "targetProfileDigest" = CASE
              WHEN j."targetProfileDigest" IS NULL
                OR j."targetProfileDigest" = ${claim.snapshotProfileDigest}
              THEN ${freshProfileDigest}
              ELSE j."targetProfileDigest"
            END,
            "targetOpportunityDigest" = CASE
              WHEN j."targetOpportunityDigest" IS NULL
                OR j."targetOpportunityDigest" = ${claim.snapshotOpportunityDigest}
              THEN ${freshOpportunityDigest}
              ELSE j."targetOpportunityDigest"
            END,
            "availableAt" = clock_timestamp() + (${delayMs} * interval '1 millisecond'),
            "workerId" = NULL,
            "leaseToken" = NULL,
            "leaseExpiresAt" = NULL,
            "updatedAt" = clock_timestamp()
          WHERE j."id" = ${job.id}
          RETURNING "attemptCount", "targetProfileDigest", "targetOpportunityDigest"
        `;
        return {
          outcome: 'REQUEUED',
          attemptCount: updated[0]?.attemptCount ?? nextAttempts,
          targetProfileDigest: updated[0]?.targetProfileDigest ?? null,
          targetOpportunityDigest: updated[0]?.targetOpportunityDigest ?? null,
        };
      }

      // CATEGORY_A: leave targetProfileDigest and targetOpportunityDigest strictly untouched.
      const updated = await tx.$queryRaw<
        Array<{
          attemptCount: number;
          targetProfileDigest: string | null;
          targetOpportunityDigest: string | null;
        }>
      >`
        UPDATE "MatchRecalculationJob"
        SET
          "status" = 'QUEUED'::"MatchRecalculationJobStatus",
          "attemptCount" = ${nextAttempts},
          "failureCode" = ${failureCode},
          "errorSummary" = ${input.errorSummary ?? null},
          "availableAt" = clock_timestamp() + (${delayMs} * interval '1 millisecond'),
          "workerId" = NULL,
          "leaseToken" = NULL,
          "leaseExpiresAt" = NULL,
          "updatedAt" = clock_timestamp()
        WHERE "id" = ${job.id}
        RETURNING "attemptCount", "targetProfileDigest", "targetOpportunityDigest"
      `;
      return {
        outcome: 'REQUEUED',
        attemptCount: updated[0]?.attemptCount ?? nextAttempts,
        targetProfileDigest: updated[0]?.targetProfileDigest ?? job.targetProfileDigest,
        targetOpportunityDigest: updated[0]?.targetOpportunityDigest ?? job.targetOpportunityDigest,
      };
    }, NEON_MATCHING_TX_OPTIONS),
  );
}

/**
 * Implements `J10`: Recovers expired `RUNNING` job leases cleanly, routing `cancelRequested = true`
 * rows to `CANCELLED` (preserving first accepted `cancellationReason`) and requeuing or failing
 * abandoned jobs.
 */
export async function recoverExpiredMatchRecalculationJobs(
  db: PrismaClient = defaultPrisma,
  options: { maxAttempts?: number; retryDelayMs?: number } = {},
): Promise<{ requeuedCount: number; cancelledCount: number; failedCount: number }> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_JOB_ATTEMPTS);
  const retryDelayMs = Math.max(500, options.retryDelayMs ?? DEFAULT_JOB_RETRY_BASE_DELAY_MS);

  const rows = await db.$queryRaw<Array<{ status: MatchRecalculationJobStatus }>>`
    WITH expired AS (
      SELECT j."id"
      FROM "MatchRecalculationJob" j
      WHERE j."status" = 'RUNNING'::"MatchRecalculationJobStatus"
        AND j."leaseExpiresAt" <= clock_timestamp()
      ORDER BY j."leaseExpiresAt" ASC
      LIMIT 50
      FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE "MatchRecalculationJob" j
    SET
      "attemptCount" = CASE
        WHEN j."cancelRequested" = true THEN j."attemptCount"
        ELSE j."attemptCount" + 1
      END,
      "status" = CASE
        WHEN j."cancelRequested" = true THEN 'CANCELLED'::"MatchRecalculationJobStatus"
        WHEN j."attemptCount" + 1 >= ${maxAttempts} THEN 'FAILED'::"MatchRecalculationJobStatus"
        ELSE 'QUEUED'::"MatchRecalculationJobStatus"
      END,
      "cancellationReason" = CASE
        WHEN j."cancelRequested" = true
          THEN COALESCE(j."cancellationReason", 'OBSOLETE_CANCELLED'::"MatchCancellationReason")
        ELSE j."cancellationReason"
      END,
      "failureCode" = CASE
        WHEN j."cancelRequested" = true THEN NULL
        WHEN j."attemptCount" + 1 >= ${maxAttempts} THEN 'LEASE_EXPIRED_RECOVERED'
        ELSE 'LEASE_EXPIRED_RETRY'
      END,
      "availableAt" = CASE
        WHEN j."cancelRequested" = false AND j."attemptCount" + 1 < ${maxAttempts}
          THEN clock_timestamp() + (${retryDelayMs} * interval '1 millisecond')
        ELSE j."availableAt"
      END,
      "workerId" = NULL,
      "leaseToken" = NULL,
      "leaseExpiresAt" = NULL,
      "finishedAt" = CASE
        WHEN j."cancelRequested" = true OR j."attemptCount" + 1 >= ${maxAttempts}
          THEN clock_timestamp()
        ELSE NULL
      END,
      "updatedAt" = clock_timestamp()
    FROM expired
    WHERE j."id" = expired."id"
    RETURNING j."status"
  `;

  let requeuedCount = 0;
  let cancelledCount = 0;
  let failedCount = 0;
  for (const row of rows) {
    if (row.status === 'QUEUED') requeuedCount += 1;
    else if (row.status === 'CANCELLED') cancelledCount += 1;
    else if (row.status === 'FAILED') failedCount += 1;
  }

  return { requeuedCount, cancelledCount, failedCount };
}

/**
 * Implements `J13`: Bounded periodic reconciliation.
 * 1. Recovers expired `MatchFanoutRequest` and `MatchRecalculationJob` leases.
 * 2. Scans `Profile × Opportunity` directly (independent of any previous fanout `cursorId`) for
 *    missing or stale pairs without an active `QUEUED`/`RUNNING` job or active un-reset suppression,
 *    explicitly including pairs whose prior job ended in `STALE_DEFERRAL_EXHAUSTED`.
 */
export async function reconcileMatchingState(
  db: PrismaClient = defaultPrisma,
  options: {
    matchingConfigVersion?: string;
    activeModelId?: string | null;
    promptVersion?: string;
    batchLimit?: number;
    maxAttempts?: number;
    maxFanoutRetries?: number;
    staleExhaustedCooldownMs?: number;
  } = {},
): Promise<{
  fanoutRequeued: number;
  fanoutFailed: number;
  jobsRequeued: number;
  jobsCancelled: number;
  jobsFailed: number;
  pairsEnqueued: number;
}> {
  const configVersion = options.matchingConfigVersion ?? DEFAULT_MATCHING_CONFIG_VERSION;
  const effectiveActiveModel = resolveConfiguredModelId(options.activeModelId);
  const equivalentModelIds =
    effectiveActiveModel !== null ? getEquivalentSemanticModelIds(effectiveActiveModel) : [];
  const activePromptVersion = options.promptVersion ?? SEMANTIC_PROMPT_VERSION;
  const batchLimit = Math.max(1, Math.min(500, Math.floor(options.batchLimit ?? DEFAULT_RECONCILE_BATCH_LIMIT)));
  const staleCooldownMs = Math.max(0, Math.floor(options.staleExhaustedCooldownMs ?? 0));

  const fanoutRecovery = await recoverExpiredFanoutRequests(db, {
    maxFanoutRetries: options.maxFanoutRetries,
  });
  const jobRecovery = await recoverExpiredMatchRecalculationJobs(db, {
    maxAttempts: options.maxAttempts,
  });

  // Backfill any profiles/opportunities missing cached `contentDigest` cleanly outside long locks.
  const [nullDigestProfiles, nullDigestOpps] = await Promise.all([
    db.profile.findMany({
      where: { contentDigest: null },
      include: JOB_PROFILE_INCLUDE,
      take: 25,
    }),
    db.opportunity.findMany({
      where: { contentDigest: null },
      include: JOB_OPPORTUNITY_INCLUDE,
      take: 25,
    }),
  ]);

  for (const p of nullDigestProfiles) {
    const digest = computeProfileContentDigest(p);
    await db.profile.updateMany({
      where: { id: p.id, contentDigest: null },
      data: { contentDigest: digest },
    });
  }
  for (const o of nullDigestOpps) {
    const digest = computeOpportunityContentDigest(o);
    await db.opportunity.updateMany({
      where: { id: o.id, contentDigest: null },
      data: { contentDigest: digest },
    });
  }

  // Reconcile missing or stale (Profile, Opportunity) pairs up to `batchLimit`.
  const pairsToEnqueue = await db.$queryRaw<RawPairDigestRow[]>`
    SELECT /* match:reconcile_pairs */
      p."id" AS "profileId",
      o."id" AS "opportunityId",
      p."contentDigest" AS "profileDigest",
      o."contentDigest" AS "opportunityDigest"
    FROM "Profile" p
    CROSS JOIN "Opportunity" o
    WHERE p."contentDigest" IS NOT NULL
      AND o."contentDigest" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM "MatchRecalculationJob" j
        WHERE j."profileId" = p."id"
          AND j."opportunityId" = o."id"
          AND j."status" IN ('QUEUED'::"MatchRecalculationJobStatus", 'RUNNING'::"MatchRecalculationJobStatus")
      )
      AND (
        ${staleCooldownMs} <= 0
        OR NOT EXISTS (
          SELECT 1
          FROM "MatchRecalculationJob" jf
          WHERE jf."profileId" = p."id"
            AND jf."opportunityId" = o."id"
            AND jf."status" = 'FAILED'::"MatchRecalculationJobStatus"
            AND jf."failureCode" = 'STALE_DEFERRAL_EXHAUSTED'
            AND jf."finishedAt" > clock_timestamp() - (${staleCooldownMs} * interval '1 millisecond')
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM "OpportunityMatch" om
        WHERE om."profileId" = p."id"
          AND om."opportunityId" = o."id"
          AND om."profileDigest" = p."contentDigest"
          AND om."opportunityDigest" = o."contentDigest"
          AND om."matchingConfigVersion" = ${configVersion}
          AND (
            om."eligibilityStatus" = 'INELIGIBLE'::"MatchEligibilityStatus"
            OR o."applicationDeadline" IS NULL
            OR o."applicationDeadline" > clock_timestamp()
          )
          AND (
            (om."eligibilityStatus" = 'INELIGIBLE'::"MatchEligibilityStatus" AND om."scoringVersion" = ${DETERMINISTIC_SCORING_VERSION})
            OR (
              om."scoringVersion" = ${HYBRID_SCORING_VERSION}
              AND om."aiEvaluationStatus" = 'EVALUATED'::"MatchAiEvaluationStatus"
              AND om."promptVersion" = ${activePromptVersion}
              AND (${effectiveActiveModel === null}::boolean OR om."modelId" = ANY(${equivalentModelIds}::text[]))
            )
            OR (
              om."aiEvaluationStatus" = 'FALLBACK_DETERMINISTIC'::"MatchAiEvaluationStatus"
              AND om."scoringVersion" = ${DETERMINISTIC_SCORING_VERSION}
              AND (om."verifiedEvidence"->'aiFallback'->>'reasonCode') = 'NO_SEMANTIC_COMPONENTS_AVAILABLE'
            )
          )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM "MatchFallbackSuppression" s
        WHERE s."profileId" = p."id"
          AND s."opportunityId" = o."id"
          AND s."profileDigest" = p."contentDigest"
          AND s."opportunityDigest" = o."contentDigest"
          AND s."matchingConfigVersion" = ${configVersion}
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
      )
    ORDER BY p."id" ASC, o."id" ASC
    LIMIT ${batchLimit}
  `;

  let pairsEnqueued = 0;
  if (pairsToEnqueue.length > 0) {
    await runWithTransientDbRetry(() =>
      db.$transaction(async (tx) => {
        await applyTransactionTimeouts(tx);
        for (const pair of pairsToEnqueue) {
          await enqueueMatchRecalculationJobInTx(tx, {
            profileId: pair.profileId,
            opportunityId: pair.opportunityId,
            targetProfileDigest: pair.profileDigest,
            targetOpportunityDigest: pair.opportunityDigest,
            matchingConfigVersion: configVersion,
            priority: 0,
          });
          pairsEnqueued += 1;
        }
      }, NEON_MATCHING_TX_OPTIONS),
    );
  }

  return {
    fanoutRequeued: fanoutRecovery.requeuedCount,
    fanoutFailed: fanoutRecovery.failedCount,
    jobsRequeued: jobRecovery.requeuedCount,
    jobsCancelled: jobRecovery.cancelledCount,
    jobsFailed: jobRecovery.failedCount,
    pairsEnqueued,
  };
}
