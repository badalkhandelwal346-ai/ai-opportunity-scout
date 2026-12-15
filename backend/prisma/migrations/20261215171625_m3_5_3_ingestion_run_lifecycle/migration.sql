-- AlterTable
ALTER TABLE "IngestionRun" ADD COLUMN     "durationMs" INTEGER,
ADD COLUMN     "errorCode" TEXT,
ADD COLUMN     "invalidCount" INTEGER NOT NULL DEFAULT 0;
