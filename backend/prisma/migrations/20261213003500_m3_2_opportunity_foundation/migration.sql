-- CreateEnum
CREATE TYPE "SourceProviderType" AS ENUM ('GREENHOUSE', 'LEVER', 'ASHBY', 'SMARTRECRUITERS', 'USAJOBS', 'EURAXESS', 'RSS_ATOM', 'GITHUB_REPO', 'CURATED_PROGRAM', 'OTHER');

-- CreateEnum
CREATE TYPE "IngestionRunStatus" AS ENUM ('RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED');

-- CreateEnum
CREATE TYPE "OpportunityCategory" AS ENUM ('INTERNSHIP', 'FELLOWSHIP', 'OTHER', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "OpportunityWorkMode" AS ENUM ('REMOTE', 'ONSITE', 'HYBRID', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "OpportunityStatus" AS ENUM ('OPEN', 'CLOSED', 'EXPIRED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "SourceRecordAvailability" AS ENUM ('ACTIVE', 'MISSING', 'CLOSED', 'ERROR');

-- CreateTable
CREATE TABLE "SourceDefinition" (
    "id" TEXT NOT NULL,
    "sourceKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "provider" "SourceProviderType" NOT NULL,
    "baseUrl" TEXT,
    "boardUrl" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "pollIntervalMinutes" INTEGER NOT NULL DEFAULT 360,
    "config" JSONB,
    "lastAttemptedRunAt" TIMESTAMP(3),
    "lastSuccessfulRunAt" TIMESTAMP(3),
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lastErrorSummary" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SourceDefinition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IngestionRun" (
    "id" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "status" "IngestionRunStatus" NOT NULL DEFAULT 'RUNNING',
    "completedCompletely" BOOLEAN NOT NULL DEFAULT false,
    "fetchedCount" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "errorSummary" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "IngestionRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Opportunity" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "organization" TEXT,
    "category" "OpportunityCategory" NOT NULL DEFAULT 'UNKNOWN',
    "description" TEXT NOT NULL,
    "applicationUrl" TEXT NOT NULL,
    "canonicalApplicationUrl" TEXT NOT NULL,
    "countryCode" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "location" TEXT,
    "workMode" "OpportunityWorkMode" NOT NULL DEFAULT 'UNKNOWN',
    "employmentType" TEXT,
    "eligibilityCriteria" TEXT,
    "degreeRequirements" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "graduationYears" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
    "applicationDeadline" TIMESTAMP(3),
    "sourceDeadlineText" TEXT,
    "publishedAt" TIMESTAMP(3),
    "firstDiscoveredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastVerifiedAt" TIMESTAMP(3),
    "status" "OpportunityStatus" NOT NULL DEFAULT 'OPEN',
    "statusReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Opportunity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpportunitySkill" (
    "id" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OpportunitySkill_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpportunitySourceRecord" (
    "id" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "externalId" TEXT NOT NULL,
    "sourceTitle" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "sourcePublishedAt" TIMESTAMP(3),
    "sourceUpdatedAt" TIMESTAMP(3),
    "rawPayload" JSONB,
    "rawChecksum" TEXT,
    "availability" "SourceRecordAvailability" NOT NULL DEFAULT 'ACTIVE',
    "consecutiveMissingRuns" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpportunitySourceRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SourceDefinition_sourceKey_key" ON "SourceDefinition"("sourceKey");

-- CreateIndex
CREATE INDEX "SourceDefinition_enabled_provider_idx" ON "SourceDefinition"("enabled", "provider");

-- CreateIndex
CREATE INDEX "SourceDefinition_enabled_lastAttemptedRunAt_idx" ON "SourceDefinition"("enabled", "lastAttemptedRunAt");

-- CreateIndex
CREATE INDEX "IngestionRun_sourceId_startedAt_idx" ON "IngestionRun"("sourceId", "startedAt");

-- CreateIndex
CREATE INDEX "IngestionRun_status_completedCompletely_idx" ON "IngestionRun"("status", "completedCompletely");

-- CreateIndex
CREATE UNIQUE INDEX "Opportunity_dedupeKey_key" ON "Opportunity"("dedupeKey");

-- CreateIndex
CREATE INDEX "Opportunity_canonicalApplicationUrl_idx" ON "Opportunity"("canonicalApplicationUrl");

-- CreateIndex
CREATE INDEX "Opportunity_status_category_idx" ON "Opportunity"("status", "category");

-- CreateIndex
CREATE INDEX "Opportunity_countryCode_status_idx" ON "Opportunity"("countryCode", "status");

-- CreateIndex
CREATE INDEX "Opportunity_applicationDeadline_idx" ON "Opportunity"("applicationDeadline");

-- CreateIndex
CREATE INDEX "Opportunity_firstDiscoveredAt_idx" ON "Opportunity"("firstDiscoveredAt");

-- CreateIndex
CREATE INDEX "Opportunity_workMode_status_idx" ON "Opportunity"("workMode", "status");

-- CreateIndex
CREATE INDEX "OpportunitySkill_opportunityId_idx" ON "OpportunitySkill"("opportunityId");

-- CreateIndex
CREATE INDEX "OpportunitySkill_normalizedName_idx" ON "OpportunitySkill"("normalizedName");

-- CreateIndex
CREATE UNIQUE INDEX "OpportunitySkill_opportunityId_normalizedName_key" ON "OpportunitySkill"("opportunityId", "normalizedName");

-- CreateIndex
CREATE INDEX "OpportunitySourceRecord_opportunityId_idx" ON "OpportunitySourceRecord"("opportunityId");

-- CreateIndex
CREATE INDEX "OpportunitySourceRecord_sourceId_availability_idx" ON "OpportunitySourceRecord"("sourceId", "availability");

-- CreateIndex
CREATE INDEX "OpportunitySourceRecord_lastSeenAt_idx" ON "OpportunitySourceRecord"("lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "OpportunitySourceRecord_sourceId_externalId_key" ON "OpportunitySourceRecord"("sourceId", "externalId");

-- AddForeignKey
ALTER TABLE "IngestionRun" ADD CONSTRAINT "IngestionRun_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "SourceDefinition"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpportunitySkill" ADD CONSTRAINT "OpportunitySkill_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpportunitySourceRecord" ADD CONSTRAINT "OpportunitySourceRecord_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpportunitySourceRecord" ADD CONSTRAINT "OpportunitySourceRecord_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "SourceDefinition"("id") ON DELETE CASCADE ON UPDATE CASCADE;
