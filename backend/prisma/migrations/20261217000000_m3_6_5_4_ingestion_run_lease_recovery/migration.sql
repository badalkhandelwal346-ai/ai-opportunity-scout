-- AlterTable
ALTER TABLE "IngestionRun"
ADD COLUMN "leaseOwnerId" TEXT,
ADD COLUMN "leaseToken" TEXT,
ADD COLUMN "lastHeartbeatAt" TIMESTAMP(3),
ADD COLUMN "leaseExpiresAt" TIMESTAMP(3),
ADD COLUMN "recoveredAt" TIMESTAMP(3),
ADD COLUMN "recoveryReason" TEXT;

-- CreateIndex
CREATE INDEX "IngestionRun_sourceId_status_idx" ON "IngestionRun"("sourceId", "status");

-- CreateIndex
CREATE INDEX "IngestionRun_status_leaseExpiresAt_idx" ON "IngestionRun"("status", "leaseExpiresAt");
