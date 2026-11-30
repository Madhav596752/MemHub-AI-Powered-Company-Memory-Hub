-- GitHub integration: additive schema changes only.
-- Existing Document rows are preserved and automatically get source = 'UPLOAD'.

-- CreateEnum
CREATE TYPE "DocumentSource" AS ENUM ('UPLOAD', 'GITHUB');

-- CreateTable
CREATE TABLE "GitHubConnection" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "encryptedAccessToken" TEXT,
    "status" TEXT NOT NULL DEFAULT 'CONNECTED',
    "githubUserId" INTEGER,
    "githubLogin" TEXT,
    "tokenScopes" TEXT,
    "lastValidatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitHubConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GitHubRepository" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "connectionId" TEXT,
    "githubRepoId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "repoUrl" TEXT NOT NULL,
    "description" TEXT,
    "defaultBranch" TEXT NOT NULL,
    "isPrivate" BOOLEAN NOT NULL DEFAULT false,
    "lastSyncedAt" TIMESTAMP(3),
    "syncStatus" TEXT NOT NULL DEFAULT 'IDLE',
    "syncError" TEXT,
    "syncStartedAt" TIMESTAMP(3),
    "lastSyncStats" JSONB,
    "syncCursor" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "GitHubRepository_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Document"
    ADD COLUMN "source" "DocumentSource" NOT NULL DEFAULT 'UPLOAD',
    ADD COLUMN "sourceType" TEXT,
    ADD COLUMN "sourceUrl" TEXT,
    ADD COLUMN "externalId" TEXT,
    ADD COLUMN "sourceMetadata" JSONB,
    ADD COLUMN "githubRepositoryId" TEXT,
    ALTER COLUMN "cloudinaryUrl" DROP NOT NULL,
    ALTER COLUMN "cloudinaryPublicId" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "GitHubConnection_companyId_key" ON "GitHubConnection"("companyId");

-- CreateIndex
CREATE INDEX "GitHubRepository_companyId_idx" ON "GitHubRepository"("companyId");

-- CreateIndex
CREATE INDEX "GitHubRepository_connectionId_idx" ON "GitHubRepository"("connectionId");

-- CreateIndex
CREATE UNIQUE INDEX "GitHubRepository_companyId_githubRepoId_key" ON "GitHubRepository"("companyId", "githubRepoId");

-- CreateIndex
CREATE INDEX "Document_companyId_source_idx" ON "Document"("companyId", "source");

-- CreateIndex
CREATE INDEX "Document_githubRepositoryId_idx" ON "Document"("githubRepositoryId");

-- CreateIndex
CREATE UNIQUE INDEX "Document_companyId_source_externalId_key" ON "Document"("companyId", "source", "externalId");

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_githubRepositoryId_fkey" FOREIGN KEY ("githubRepositoryId") REFERENCES "GitHubRepository"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubConnection" ADD CONSTRAINT "GitHubConnection_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubRepository" ADD CONSTRAINT "GitHubRepository_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GitHubRepository" ADD CONSTRAINT "GitHubRepository_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "GitHubConnection"("id") ON DELETE SET NULL ON UPDATE CASCADE;
