-- Meeting intelligence: transcription jobs, transcripts + segments, AI summaries, action items.
-- Additive only: no existing table or column is changed. Every new table hangs off "Document" (a meeting is a
-- Document with source = 'MEETING') and is removed with it (ON DELETE CASCADE).

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ActionItemStatus" AS ENUM ('OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "ActionItemPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL');

-- CreateTable
CREATE TABLE "TranscriptionJob" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "stage" TEXT NOT NULL DEFAULT 'queued',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "language" TEXT,
    "remoteJobId" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "stageStatus" JSONB,
    "lockedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TranscriptionJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Transcript" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "language" TEXT,
    "durationSec" DOUBLE PRECISION,
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "segmentCount" INTEGER NOT NULL DEFAULT 0,
    "wordCount" INTEGER NOT NULL DEFAULT 0,
    "bodyStartChar" INTEGER NOT NULL DEFAULT 0,
    "bodyEndChar" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Transcript_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TranscriptSegment" (
    "id" TEXT NOT NULL,
    "transcriptId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "idx" INTEGER NOT NULL,
    "startSec" DOUBLE PRECISION NOT NULL,
    "endSec" DOUBLE PRECISION NOT NULL,
    "startChar" INTEGER NOT NULL,
    "endChar" INTEGER NOT NULL,
    "speaker" TEXT,
    "language" TEXT,

    CONSTRAINT "TranscriptSegment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MeetingSummary" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "overview" TEXT NOT NULL,
    "discussionPoints" JSONB NOT NULL,
    "decisions" JSONB NOT NULL,
    "problems" JSONB NOT NULL,
    "solutions" JSONB NOT NULL,
    "announcements" JSONB NOT NULL,
    "pendingTasks" JSONB NOT NULL,
    "nextSteps" JSONB NOT NULL,
    "insights" JSONB,
    "model" TEXT,
    "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeetingSummary_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ActionItem" (
    "id" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "assignee" TEXT,
    "deadlineText" TEXT,
    "dueDate" TIMESTAMP(3),
    "project" TEXT,
    "priority" "ActionItemPriority",
    "status" "ActionItemStatus" NOT NULL DEFAULT 'OPEN',
    "evidence" TEXT,
    "startSec" DOUBLE PRECISION,
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ActionItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TranscriptionJob_documentId_key" ON "TranscriptionJob"("documentId");

-- CreateIndex
CREATE INDEX "TranscriptionJob_companyId_status_idx" ON "TranscriptionJob"("companyId", "status");

-- CreateIndex
CREATE INDEX "TranscriptionJob_status_heartbeatAt_idx" ON "TranscriptionJob"("status", "heartbeatAt");

-- CreateIndex
CREATE UNIQUE INDEX "Transcript_documentId_key" ON "Transcript"("documentId");

-- CreateIndex
CREATE INDEX "Transcript_companyId_idx" ON "Transcript"("companyId");

-- CreateIndex
CREATE INDEX "TranscriptSegment_companyId_documentId_startChar_idx" ON "TranscriptSegment"("companyId", "documentId", "startChar");

-- CreateIndex
CREATE UNIQUE INDEX "TranscriptSegment_transcriptId_idx_key" ON "TranscriptSegment"("transcriptId", "idx");

-- CreateIndex
CREATE UNIQUE INDEX "MeetingSummary_documentId_key" ON "MeetingSummary"("documentId");

-- CreateIndex
CREATE INDEX "MeetingSummary_companyId_generatedAt_idx" ON "MeetingSummary"("companyId", "generatedAt");

-- CreateIndex
CREATE INDEX "ActionItem_companyId_status_idx" ON "ActionItem"("companyId", "status");

-- CreateIndex
CREATE INDEX "ActionItem_companyId_documentId_idx" ON "ActionItem"("companyId", "documentId");

-- CreateIndex
CREATE INDEX "ActionItem_companyId_dueDate_idx" ON "ActionItem"("companyId", "dueDate");

-- CreateIndex
CREATE INDEX "ActionItem_companyId_assignee_idx" ON "ActionItem"("companyId", "assignee");

-- AddForeignKey
ALTER TABLE "TranscriptionJob" ADD CONSTRAINT "TranscriptionJob_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transcript" ADD CONSTRAINT "Transcript_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TranscriptSegment" ADD CONSTRAINT "TranscriptSegment_transcriptId_fkey" FOREIGN KEY ("transcriptId") REFERENCES "Transcript"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MeetingSummary" ADD CONSTRAINT "MeetingSummary_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ActionItem" ADD CONSTRAINT "ActionItem_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
