-- M4.4 Automated Match Recalculation & Background Orchestration

-- CreateEnum
CREATE TYPE "MatchAiEvaluationStatus" AS ENUM ('EVALUATED', 'SKIPPED_INELIGIBLE', 'FALLBACK_DETERMINISTIC');

-- CreateEnum
CREATE TYPE "MatchFanoutTargetType" AS ENUM ('PROFILE', 'OPPORTUNITY');

-- CreateEnum
CREATE TYPE "MatchFanoutStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MatchRecalculationJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "MatchCancellationReason" AS ENUM ('OBSOLETE_CANCELLED', 'MANUAL_CANCELLED', 'OPPORTUNITY_INELIGIBLE_CANCELLED');

-- CreateEnum
CREATE TYPE "MatchSuppressionResetScope" AS ENUM ('GLOBAL', 'PAIR', 'CONFIG');

-- CreateEnum
CREATE TYPE "AiProviderCircuitState" AS ENUM ('CLOSED', 'OPEN', 'HALF_OPEN');

-- CreateEnum
CREATE TYPE "AiRequestPriorityClass" AS ENUM ('INTERACTIVE', 'BACKGROUND');

-- AlterTable
ALTER TABLE "OpportunityMatch"
ADD COLUMN "matchingConfigVersion" TEXT NOT NULL DEFAULT 'm4.2.3-hybrid-v1|m4.2.3-prompt-v1',
ADD COLUMN "aiEvaluationStatus" "MatchAiEvaluationStatus" NOT NULL DEFAULT 'EVALUATED';

-- Backfill OpportunityMatch.aiEvaluationStatus cleanly from historical rows
UPDATE "OpportunityMatch"
SET "aiEvaluationStatus" = CASE
  WHEN ("verifiedEvidence"->>'aiEvaluationStatus') = 'EVALUATED' THEN 'EVALUATED'::"MatchAiEvaluationStatus"
  WHEN ("verifiedEvidence"->>'aiEvaluationStatus') = 'SKIPPED_INELIGIBLE' THEN 'SKIPPED_INELIGIBLE'::"MatchAiEvaluationStatus"
  WHEN ("verifiedEvidence"->>'aiEvaluationStatus') = 'FALLBACK_DETERMINISTIC' THEN 'FALLBACK_DETERMINISTIC'::"MatchAiEvaluationStatus"
  WHEN "eligibilityStatus" = 'INELIGIBLE' THEN 'SKIPPED_INELIGIBLE'::"MatchAiEvaluationStatus"
  WHEN "scoringVersion" = 'm4.2.3-hybrid-v1' THEN 'EVALUATED'::"MatchAiEvaluationStatus"
  ELSE 'FALLBACK_DETERMINISTIC'::"MatchAiEvaluationStatus"
END;

-- CreateTable
CREATE TABLE "MatchFanoutRequest" (
    "id" TEXT NOT NULL,
    "targetType" "MatchFanoutTargetType" NOT NULL,
    "profileId" TEXT,
    "opportunityId" TEXT,
    "targetDigest" TEXT NOT NULL,
    "matchingConfigVersion" TEXT NOT NULL DEFAULT 'm4.2.3-hybrid-v1|m4.2.3-prompt-v1',
    "generation" BIGINT NOT NULL DEFAULT 1,
    "cursorId" TEXT,
    "status" "MatchFanoutStatus" NOT NULL DEFAULT 'PENDING',
    "triggerReason" TEXT NOT NULL,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "workerId" TEXT,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "errorCode" TEXT,
    "errorSummary" TEXT,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchFanoutRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchRecalculationJob" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "matchingConfigVersion" TEXT NOT NULL DEFAULT 'm4.2.3-hybrid-v1|m4.2.3-prompt-v1',
    "targetProfileDigest" TEXT,
    "targetOpportunityDigest" TEXT,
    "snapshotProfileDigest" TEXT,
    "snapshotOpportunityDigest" TEXT,
    "baselineEpoch" BIGINT,
    "triggerGeneration" BIGINT NOT NULL DEFAULT 1,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "status" "MatchRecalculationJobStatus" NOT NULL DEFAULT 'QUEUED',
    "outcomeCode" TEXT,
    "failureCode" TEXT,
    "errorSummary" TEXT,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "staleDeferralCount" INTEGER NOT NULL DEFAULT 0,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "cancellationReason" "MatchCancellationReason",
    "workerId" TEXT,
    "leaseToken" TEXT,
    "lastHeartbeatAt" TIMESTAMP(3),
    "leaseExpiresAt" TIMESTAMP(3),
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchRecalculationJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchSuppressionState" (
    "key" TEXT NOT NULL,
    "currentEpoch" BIGINT NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MatchSuppressionState_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "MatchSuppressionResetEvent" (
    "id" TEXT NOT NULL,
    "scope" "MatchSuppressionResetScope" NOT NULL,
    "profileId" TEXT,
    "opportunityId" TEXT,
    "targetProfileIdSnapshot" TEXT,
    "targetOpportunityIdSnapshot" TEXT,
    "matchingConfigVersion" TEXT,
    "epoch" BIGINT NOT NULL,
    "reason" TEXT NOT NULL,
    "triggeredByUserId" TEXT,
    "triggeredByEmailSnapshot" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MatchSuppressionResetEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchFallbackSuppression" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "profileDigest" TEXT NOT NULL,
    "opportunityDigest" TEXT NOT NULL,
    "matchingConfigVersion" TEXT NOT NULL DEFAULT 'm4.2.3-hybrid-v1|m4.2.3-prompt-v1',
    "baselineEpoch" BIGINT NOT NULL,
    "observedCommitEpoch" BIGINT NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "jobId" TEXT,
    "suppressUntil" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MatchFallbackSuppression_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AiProviderBudgetState" (
    "providerKey" TEXT NOT NULL,
    "circuitState" "AiProviderCircuitState" NOT NULL DEFAULT 'CLOSED',
    "circuitEpoch" BIGINT NOT NULL DEFAULT 1,
    "maxConcurrent" INTEGER NOT NULL DEFAULT 4,
    "interactiveReservedSlice" INTEGER NOT NULL DEFAULT 1,
    "rpmLimit" INTEGER NOT NULL DEFAULT 40,
    "tpmLimit" INTEGER NOT NULL DEFAULT 120000,
    "windowStartedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "windowRequestCount" INTEGER NOT NULL DEFAULT 0,
    "windowTokenCount" INTEGER NOT NULL DEFAULT 0,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "consecutive429s" INTEGER NOT NULL DEFAULT 0,
    "openUntil" TIMESTAMP(3),
    "halfOpenProbeInFlight" BOOLEAN NOT NULL DEFAULT false,
    "halfOpenProbeLeaseId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiProviderBudgetState_pkey" PRIMARY KEY ("providerKey")
);

-- CreateTable
CREATE TABLE "AiProviderRequestLease" (
    "id" TEXT NOT NULL,
    "providerKey" TEXT NOT NULL,
    "leaseToken" TEXT NOT NULL,
    "priorityClass" "AiRequestPriorityClass" NOT NULL,
    "circuitEpoch" BIGINT NOT NULL,
    "isHalfOpenProbe" BOOLEAN NOT NULL DEFAULT false,
    "estimatedTokens" INTEGER NOT NULL DEFAULT 0,
    "ownerId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiProviderRequestLease_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OpportunityMatch_pair_config_status_idx"
ON "OpportunityMatch"("profileId", "opportunityId", "matchingConfigVersion", "aiEvaluationStatus");

-- CreateIndex
CREATE INDEX "MatchFanoutRequest_status_availableAt_idx" ON "MatchFanoutRequest"("status", "availableAt");
CREATE INDEX "MatchFanoutRequest_profileId_status_idx" ON "MatchFanoutRequest"("profileId", "status");
CREATE INDEX "MatchFanoutRequest_opportunityId_status_idx" ON "MatchFanoutRequest"("opportunityId", "status");
CREATE INDEX "MatchFanoutRequest_status_leaseExpiresAt_idx" ON "MatchFanoutRequest"("status", "leaseExpiresAt");

-- Partial unique indexes (Prisma cannot express declaratively)
CREATE UNIQUE INDEX "MatchFanoutRequest_active_profile_key"
ON "MatchFanoutRequest"("profileId")
WHERE "targetType" = 'PROFILE' AND "status" IN ('PENDING', 'PROCESSING');

CREATE UNIQUE INDEX "MatchFanoutRequest_active_opportunity_key"
ON "MatchFanoutRequest"("opportunityId")
WHERE "targetType" = 'OPPORTUNITY' AND "status" IN ('PENDING', 'PROCESSING');

-- CreateIndex
CREATE INDEX "MatchRecalculationJob_status_priority_availableAt_idx" ON "MatchRecalculationJob"("status", "priority", "availableAt");
CREATE INDEX "MatchRecalculationJob_status_leaseExpiresAt_idx" ON "MatchRecalculationJob"("status", "leaseExpiresAt");
CREATE INDEX "MatchRecalculationJob_profileId_opportunityId_status_idx" ON "MatchRecalculationJob"("profileId", "opportunityId", "status");

CREATE UNIQUE INDEX "MatchRecalculationJob_active_pair_key"
ON "MatchRecalculationJob"("profileId", "opportunityId")
WHERE "status" IN ('QUEUED', 'RUNNING');

-- CreateIndex
CREATE UNIQUE INDEX "MatchSuppressionResetEvent_epoch_key" ON "MatchSuppressionResetEvent"("epoch");
CREATE INDEX "MatchSuppressionResetEvent_scope_epoch_idx" ON "MatchSuppressionResetEvent"("scope", "epoch");
CREATE INDEX "MatchSuppressionResetEvent_profileId_opportunityId_epoch_idx" ON "MatchSuppressionResetEvent"("profileId", "opportunityId", "epoch");
CREATE INDEX "MatchSuppressionResetEvent_matchingConfigVersion_epoch_idx" ON "MatchSuppressionResetEvent"("matchingConfigVersion", "epoch");

-- CreateIndex
CREATE INDEX "MatchFallbackSuppression_pair_lookup_idx"
ON "MatchFallbackSuppression"("profileId", "opportunityId", "profileDigest", "opportunityDigest", "matchingConfigVersion", "suppressUntil");
CREATE INDEX "MatchFallbackSuppression_baselineEpoch_idx" ON "MatchFallbackSuppression"("baselineEpoch");

-- CreateIndex
CREATE UNIQUE INDEX "AiProviderRequestLease_leaseToken_key" ON "AiProviderRequestLease"("leaseToken");
CREATE INDEX "AiProviderRequestLease_providerKey_expiresAt_idx" ON "AiProviderRequestLease"("providerKey", "expiresAt");
CREATE INDEX "AiProviderRequestLease_providerKey_priorityClass_expiresAt_idx" ON "AiProviderRequestLease"("providerKey", "priorityClass", "expiresAt");

-- AddForeignKey
ALTER TABLE "MatchFanoutRequest" ADD CONSTRAINT "MatchFanoutRequest_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MatchFanoutRequest" ADD CONSTRAINT "MatchFanoutRequest_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MatchRecalculationJob" ADD CONSTRAINT "MatchRecalculationJob_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MatchRecalculationJob" ADD CONSTRAINT "MatchRecalculationJob_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MatchSuppressionResetEvent" ADD CONSTRAINT "MatchSuppressionResetEvent_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "MatchSuppressionResetEvent" ADD CONSTRAINT "MatchSuppressionResetEvent_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MatchFallbackSuppression" ADD CONSTRAINT "MatchFallbackSuppression_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MatchFallbackSuppression" ADD CONSTRAINT "MatchFallbackSuppression_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AiProviderRequestLease" ADD CONSTRAINT "AiProviderRequestLease_providerKey_fkey" FOREIGN KEY ("providerKey") REFERENCES "AiProviderBudgetState"("providerKey") ON DELETE CASCADE ON UPDATE CASCADE;

-- Check constraints
ALTER TABLE "MatchFanoutRequest"
ADD CONSTRAINT "MatchFanoutRequest_target_check" CHECK (
  ("targetType" = 'PROFILE' AND "profileId" IS NOT NULL AND "opportunityId" IS NULL)
  OR ("targetType" = 'OPPORTUNITY' AND "opportunityId" IS NOT NULL AND "profileId" IS NULL)
),
ADD CONSTRAINT "MatchFanoutRequest_counts_check" CHECK (
  "generation" >= 1 AND "retryCount" >= 0
);

ALTER TABLE "MatchRecalculationJob"
ADD CONSTRAINT "MatchRecalculationJob_counts_check" CHECK (
  "triggerGeneration" >= 1 AND "attemptCount" >= 0 AND "staleDeferralCount" >= 0
);

ALTER TABLE "MatchSuppressionState"
ADD CONSTRAINT "MatchSuppressionState_epoch_check" CHECK ("currentEpoch" >= 0);

ALTER TABLE "MatchSuppressionResetEvent"
ADD CONSTRAINT "MatchSuppressionResetEvent_scope_check" CHECK (
  (
    "scope" = 'GLOBAL'
    AND "profileId" IS NULL
    AND "opportunityId" IS NULL
    AND "targetProfileIdSnapshot" IS NULL
    AND "targetOpportunityIdSnapshot" IS NULL
    AND "matchingConfigVersion" IS NULL
  )
  OR (
    "scope" = 'CONFIG'
    AND "matchingConfigVersion" IS NOT NULL
    AND "profileId" IS NULL
    AND "opportunityId" IS NULL
    AND "targetProfileIdSnapshot" IS NULL
    AND "targetOpportunityIdSnapshot" IS NULL
  )
  OR (
    "scope" = 'PAIR'
    AND "targetProfileIdSnapshot" IS NOT NULL
    AND "targetOpportunityIdSnapshot" IS NOT NULL
    AND ("profileId" IS NULL OR "profileId" = "targetProfileIdSnapshot")
    AND ("opportunityId" IS NULL OR "opportunityId" = "targetOpportunityIdSnapshot")
  )
);

ALTER TABLE "AiProviderBudgetState"
ADD CONSTRAINT "AiProviderBudgetState_bounds_check" CHECK (
  "circuitEpoch" >= 1
  AND "maxConcurrent" >= 1
  AND "interactiveReservedSlice" >= 0
  AND "interactiveReservedSlice" < "maxConcurrent"
  AND "rpmLimit" >= 1
  AND "tpmLimit" >= 1
  AND "windowRequestCount" >= 0
  AND "windowTokenCount" >= 0
  AND "consecutiveFailures" >= 0
  AND "consecutive429s" >= 0
);

ALTER TABLE "AiProviderRequestLease"
ADD CONSTRAINT "AiProviderRequestLease_tokens_check" CHECK (
  "circuitEpoch" >= 1 AND "estimatedTokens" >= 0
);

-- Enforce PAIR initial non-null FK integrity + append-only immutability on MatchSuppressionResetEvent
-- while permitting PostgreSQL ON DELETE SET NULL referential updates on profileId / opportunityId.
CREATE OR REPLACE FUNCTION "enforce_match_suppression_reset_event_insert"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."scope" = 'PAIR' THEN
    IF NEW."profileId" IS NULL
       OR NEW."opportunityId" IS NULL
       OR NEW."profileId" IS DISTINCT FROM NEW."targetProfileIdSnapshot"
       OR NEW."opportunityId" IS DISTINCT FROM NEW."targetOpportunityIdSnapshot" THEN
      RAISE EXCEPTION 'PAIR reset events require non-null profileId and opportunityId matching their snapshot IDs on insert.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "MatchSuppressionResetEvent_before_insert_guard"
BEFORE INSERT ON "MatchSuppressionResetEvent"
FOR EACH ROW
EXECUTE FUNCTION "enforce_match_suppression_reset_event_insert"();

CREATE OR REPLACE FUNCTION "enforce_match_suppression_reset_event_append_only_update"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD."id" IS DISTINCT FROM NEW."id"
     OR OLD."scope" IS DISTINCT FROM NEW."scope"
     OR OLD."targetProfileIdSnapshot" IS DISTINCT FROM NEW."targetProfileIdSnapshot"
     OR OLD."targetOpportunityIdSnapshot" IS DISTINCT FROM NEW."targetOpportunityIdSnapshot"
     OR OLD."matchingConfigVersion" IS DISTINCT FROM NEW."matchingConfigVersion"
     OR OLD."epoch" IS DISTINCT FROM NEW."epoch"
     OR OLD."reason" IS DISTINCT FROM NEW."reason"
     OR OLD."triggeredByUserId" IS DISTINCT FROM NEW."triggeredByUserId"
     OR OLD."triggeredByEmailSnapshot" IS DISTINCT FROM NEW."triggeredByEmailSnapshot"
     OR OLD."createdAt" IS DISTINCT FROM NEW."createdAt"
     OR (OLD."profileId" IS DISTINCT FROM NEW."profileId" AND NEW."profileId" IS NOT NULL)
     OR (OLD."opportunityId" IS DISTINCT FROM NEW."opportunityId" AND NEW."opportunityId" IS NOT NULL) THEN
    RAISE EXCEPTION 'MatchSuppressionResetEvent is append-only; only ON DELETE SET NULL of profileId/opportunityId is permitted.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "MatchSuppressionResetEvent_before_update_guard"
BEFORE UPDATE ON "MatchSuppressionResetEvent"
FOR EACH ROW
EXECUTE FUNCTION "enforce_match_suppression_reset_event_append_only_update"();

CREATE OR REPLACE FUNCTION "enforce_match_suppression_reset_event_no_delete"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'MatchSuppressionResetEvent is append-only; rows cannot be deleted.';
END;
$$;

CREATE TRIGGER "MatchSuppressionResetEvent_before_delete_guard"
BEFORE DELETE ON "MatchSuppressionResetEvent"
FOR EACH ROW
EXECUTE FUNCTION "enforce_match_suppression_reset_event_no_delete"();

-- Seed singleton MatchSuppressionState coordination row
INSERT INTO "MatchSuppressionState" ("key", "currentEpoch", "updatedAt")
VALUES ('default', 0, clock_timestamp())
ON CONFLICT ("key") DO NOTHING;
