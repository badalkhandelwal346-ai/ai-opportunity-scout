-- AlterTable
ALTER TABLE "Project" ADD COLUMN     "endDate" TEXT,
ADD COLUMN     "startDate" TEXT,
ADD COLUMN     "status" TEXT;

-- CreateTable
CREATE TABLE "ProfileLink" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "label" TEXT,
    "url" TEXT NOT NULL,

    CONSTRAINT "ProfileLink_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ResearchWork" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "type" TEXT,
    "domain" TEXT,
    "status" TEXT,
    "startDate" TEXT,
    "endDate" TEXT,
    "description" TEXT NOT NULL,

    CONSTRAINT "ResearchWork_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LeadershipRole" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "organization" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "location" TEXT,
    "startDate" TEXT,
    "endDate" TEXT,
    "description" TEXT NOT NULL,

    CONSTRAINT "LeadershipRole_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExtracurricularActivity" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "category" TEXT,
    "description" TEXT NOT NULL,
    "startDate" TEXT,
    "endDate" TEXT,

    CONSTRAINT "ExtracurricularActivity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CompetitiveProgrammingProfile" (
    "id" TEXT NOT NULL,
    "profileId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "handle" TEXT,
    "profileUrl" TEXT,
    "problemsSolved" INTEGER,
    "rating" INTEGER,
    "details" TEXT,

    CONSTRAINT "CompetitiveProgrammingProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProfileLink_profileId_idx" ON "ProfileLink"("profileId");

-- CreateIndex
CREATE INDEX "ProfileLink_profileId_platform_idx" ON "ProfileLink"("profileId", "platform");

-- CreateIndex
CREATE UNIQUE INDEX "ProfileLink_profileId_url_key" ON "ProfileLink"("profileId", "url");

-- CreateIndex
CREATE INDEX "ResearchWork_profileId_idx" ON "ResearchWork"("profileId");

-- CreateIndex
CREATE INDEX "LeadershipRole_profileId_idx" ON "LeadershipRole"("profileId");

-- CreateIndex
CREATE INDEX "LeadershipRole_profileId_kind_idx" ON "LeadershipRole"("profileId", "kind");

-- CreateIndex
CREATE INDEX "ExtracurricularActivity_profileId_idx" ON "ExtracurricularActivity"("profileId");

-- CreateIndex
CREATE INDEX "CompetitiveProgrammingProfile_profileId_idx" ON "CompetitiveProgrammingProfile"("profileId");

-- CreateIndex
CREATE UNIQUE INDEX "CompetitiveProgrammingProfile_profileId_platform_key" ON "CompetitiveProgrammingProfile"("profileId", "platform");

-- AddForeignKey
ALTER TABLE "ProfileLink" ADD CONSTRAINT "ProfileLink_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ResearchWork" ADD CONSTRAINT "ResearchWork_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LeadershipRole" ADD CONSTRAINT "LeadershipRole_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ExtracurricularActivity" ADD CONSTRAINT "ExtracurricularActivity_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CompetitiveProgrammingProfile" ADD CONSTRAINT "CompetitiveProgrammingProfile_profileId_fkey" FOREIGN KEY ("profileId") REFERENCES "Profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
