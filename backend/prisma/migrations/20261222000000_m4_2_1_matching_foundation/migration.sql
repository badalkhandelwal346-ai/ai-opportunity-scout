-- CreateEnum
CREATE TYPE "DegreeLevel" AS ENUM ('HIGH_SCHOOL', 'ASSOCIATE', 'BACHELORS', 'MASTERS', 'PHD', 'POSTDOC', 'OTHER');

-- CreateEnum
CREATE TYPE "MatchEligibilityStatus" AS ENUM ('ELIGIBLE', 'ELIGIBILITY_UNKNOWN', 'INELIGIBLE');

-- CreateEnum
CREATE TYPE "MatchConfidence" AS ENUM ('HIGH', 'MEDIUM', 'LOW');

-- AlterTable
ALTER TABLE "Profile" ADD COLUMN     "contentDigest" TEXT;

-- AlterTable
ALTER TABLE "Opportunity" ADD COLUMN     "contentDigest" TEXT;

-- CreateTable
CREATE TABLE "ProfilePreference" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "preferredCategories" "OpportunityCategory"[] DEFAULT ARRAY[]::"OpportunityCategory"[],
    "preferredWorkModes" "OpportunityWorkMode"[] DEFAULT ARRAY[]::"OpportunityWorkMode"[],
    "preferredCountryCodes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "preferredLocations" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "willingToRelocate" BOOLEAN,
    "citizenshipCountryCode" TEXT,
    "workAuthorizationCountries" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "targetGraduationYear" INTEGER,
    "currentDegreeLevel" "DegreeLevel",
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProfilePreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OpportunityMatch" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "opportunityId" TEXT NOT NULL,
    "eligibilityStatus" "MatchEligibilityStatus" NOT NULL,
    "eligibilityChecks" JSONB NOT NULL,
    "overallScore" INTEGER NOT NULL,
    "componentScores" JSONB,
    "confidence" "MatchConfidence" NOT NULL,
    "evidenceCoverage" DOUBLE PRECISION NOT NULL,
    "matchingSkills" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "missingSkills" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "strengths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "weaknesses" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "explanation" TEXT NOT NULL,
    "verifiedEvidence" JSONB NOT NULL,
    "scoringVersion" TEXT NOT NULL,
    "promptVersion" TEXT,
    "modelId" TEXT,
    "profileDigest" TEXT NOT NULL,
    "opportunityDigest" TEXT NOT NULL,
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OpportunityMatch_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProfilePreference_profileId_key" ON "ProfilePreference"("profileId");

-- CreateIndex
CREATE INDEX "ProfilePreference_citizenshipCountryCode_idx" ON "ProfilePreference"("citizenshipCountryCode");

-- CreateIndex
CREATE INDEX "ProfilePreference_targetGraduationYear_idx" ON "ProfilePreference"("targetGraduationYear");

-- CreateIndex
CREATE INDEX "ProfilePreference_currentDegreeLevel_idx" ON "ProfilePreference"("currentDegreeLevel");

-- CreateIndex
CREATE INDEX "OpportunityMatch_profileId_eligibilityStatus_overallScore_idx" ON "OpportunityMatch"("profileId", "eligibilityStatus", "overallScore");

-- CreateIndex
CREATE INDEX "OpportunityMatch_profileId_computedAt_idx" ON "OpportunityMatch"("profileId", "computedAt");

-- CreateIndex
CREATE INDEX "OpportunityMatch_opportunityId_idx" ON "OpportunityMatch"("opportunityId");

-- CreateIndex
CREATE UNIQUE INDEX "OpportunityMatch_profileId_opportunityId_key" ON "OpportunityMatch"("profileId", "opportunityId");

-- AddForeignKey
ALTER TABLE "ProfilePreference" ADD CONSTRAINT "ProfilePreference_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpportunityMatch" ADD CONSTRAINT "OpportunityMatch_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OpportunityMatch" ADD CONSTRAINT "OpportunityMatch_opportunityId_fkey" FOREIGN KEY ("opportunityId") REFERENCES "Opportunity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
