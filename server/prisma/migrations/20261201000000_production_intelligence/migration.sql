-- Production intelligence upgrade:
--   - Document contentHash, version, previousVersionId, and full-text searchVector (GIN indexed + trigger)
--   - Speaker diarization metadata (MeetingSpeaker table, Transcript.diarizationProvider/speakerCount, TranscriptSegment.speakerKey)
--   - MeetingSummary executiveSummary, version, regeneratedBy, regeneratedAt
--   - TranscriptionJob reanalyzeMode, requestedBy
--   - Additional ActionItem and Document indexes for scalable filtering

-- Document columns
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "contentHash" TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "previousVersionId" TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "searchVector" tsvector;

-- Backfill searchVector for existing rows
UPDATE "Document"
SET "searchVector" = setweight(to_tsvector('simple', COALESCE("originalName", '')), 'A') ||
                     setweight(to_tsvector('simple', COALESCE("extractedText", '')), 'B')
WHERE "searchVector" IS NULL;

-- Keep searchVector updated automatically on INSERT / UPDATE
CREATE OR REPLACE FUNCTION memhub_document_search_vector_trigger() RETURNS trigger AS $$
BEGIN
  NEW."searchVector" :=
    setweight(to_tsvector('simple', COALESCE(NEW."originalName", '')), 'A') ||
    setweight(to_tsvector('simple', COALESCE(NEW."extractedText", '')), 'B');
  RETURN NEW;
END
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "Document_searchVector_update" ON "Document";
CREATE TRIGGER "Document_searchVector_update"
BEFORE INSERT OR UPDATE OF "originalName", "extractedText" ON "Document"
FOR EACH ROW EXECUTE FUNCTION memhub_document_search_vector_trigger();

-- TranscriptionJob columns
ALTER TABLE "TranscriptionJob" ADD COLUMN IF NOT EXISTS "reanalyzeMode" TEXT;
ALTER TABLE "TranscriptionJob" ADD COLUMN IF NOT EXISTS "requestedBy" TEXT;

-- Transcript columns
ALTER TABLE "Transcript" ADD COLUMN IF NOT EXISTS "diarizationProvider" TEXT;
ALTER TABLE "Transcript" ADD COLUMN IF NOT EXISTS "speakerCount" INTEGER NOT NULL DEFAULT 0;

-- TranscriptSegment columns
ALTER TABLE "TranscriptSegment" ADD COLUMN IF NOT EXISTS "speakerKey" TEXT;

-- MeetingSummary columns
ALTER TABLE "MeetingSummary" ADD COLUMN IF NOT EXISTS "executiveSummary" TEXT;
ALTER TABLE "MeetingSummary" ADD COLUMN IF NOT EXISTS "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "MeetingSummary" ADD COLUMN IF NOT EXISTS "regeneratedBy" TEXT;
ALTER TABLE "MeetingSummary" ADD COLUMN IF NOT EXISTS "regeneratedAt" TIMESTAMP(3);

-- CreateTable MeetingSpeaker
CREATE TABLE IF NOT EXISTS "MeetingSpeaker" (
    "id" TEXT NOT NULL,
    "transcriptId" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "speakerKey" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "segmentCount" INTEGER NOT NULL DEFAULT 0,
    "speakingSec" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MeetingSpeaker_pkey" PRIMARY KEY ("id")
);

-- Indexes
CREATE INDEX IF NOT EXISTS "Document_companyId_source_createdAt_idx" ON "Document"("companyId", "source", "createdAt");
CREATE INDEX IF NOT EXISTS "Document_companyId_contentHash_idx" ON "Document"("companyId", "contentHash");
CREATE INDEX IF NOT EXISTS "Document_searchVector_idx" ON "Document" USING GIN ("searchVector");

CREATE UNIQUE INDEX IF NOT EXISTS "MeetingSpeaker_transcriptId_speakerKey_key" ON "MeetingSpeaker"("transcriptId", "speakerKey");
CREATE INDEX IF NOT EXISTS "MeetingSpeaker_companyId_documentId_idx" ON "MeetingSpeaker"("companyId", "documentId");

CREATE INDEX IF NOT EXISTS "ActionItem_companyId_priority_idx" ON "ActionItem"("companyId", "priority");
CREATE INDEX IF NOT EXISTS "ActionItem_companyId_project_idx" ON "ActionItem"("companyId", "project");

-- ForeignKey
DO $fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'MeetingSpeaker_transcriptId_fkey' AND conrelid = '"MeetingSpeaker"'::regclass
  ) THEN
    ALTER TABLE "MeetingSpeaker" ADD CONSTRAINT "MeetingSpeaker_transcriptId_fkey"
      FOREIGN KEY ("transcriptId") REFERENCES "Transcript"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$fk$;
