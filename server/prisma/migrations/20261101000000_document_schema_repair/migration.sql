-- Document schema repair (corrective, idempotent, data-preserving).
--
-- HISTORY BUG: 20261008000000_init created "Document" with (filename, fileType, status), but schema.prisma and
-- all application code use (originalName, fileName, mimeType, extractedText, uploadedBy, cloudinaryUrl,
-- cloudinaryPublicId). No migration ever bridged the two, so 20261128000000_github_integration failed on a fresh
-- database with: column "cloudinaryUrl" of relation "Document" does not exist.
--
-- WHY THIS MIGRATION SITS BEFORE 20261128: on a fresh database the GitHub migration fails before anything dated
-- after it could run, so the repair has to run first. The already-applied migration files are NOT edited
-- (their checksums in _prisma_migrations stay valid).
--
-- IDEMPOTENT BY DESIGN. It handles three populations:
--   1. Fresh database              -> init shape is converted; later migrations then apply cleanly.
--   2. Old-shape database          -> same conversion, existing rows preserved (see mapping below).
--   3. Database already in the     -> every statement is a no-op (e.g. created via `prisma db push`, or the
--      schema.prisma shape            columns were fixed by hand).
--
-- DATA MAPPING for old-shape rows:
--   filename  -> originalName   (renamed, values kept)
--   fileType  -> mimeType       (renamed; the legacy labels PDF/DOCX/TXT are converted to MIME types)
--   fileName  <- originalName   (the stored-file name was never recorded in the old shape; originalName is the
--                                closest honest value. It is only used for its extension.)
--   extractedText <- ''         (never stored in the old shape. Those documents must be re-uploaded or
--                                re-indexed to regain searchable text.)
--   cloudinaryUrl / cloudinaryPublicId -> NULL (never stored in the old shape)
--   status                      DROPPED. It is not in schema.prisma, so no generated-client code can read or
--                                write it; it only ever held its 'PENDING' default.

DO $repair$
DECLARE
  s text := current_schema();
BEGIN
  -- filename -> originalName
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'Document' AND column_name = 'filename')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'Document' AND column_name = 'originalName') THEN
    ALTER TABLE "Document" RENAME COLUMN "filename" TO "originalName";
  END IF;

  -- fileType -> mimeType (and convert the legacy labels to real MIME types)
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'Document' AND column_name = 'fileType')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'Document' AND column_name = 'mimeType') THEN
    ALTER TABLE "Document" RENAME COLUMN "fileType" TO "mimeType";
    UPDATE "Document" SET "mimeType" = CASE upper("mimeType")
      WHEN 'PDF'  THEN 'application/pdf'
      WHEN 'DOCX' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      WHEN 'TXT'  THEN 'text/plain'
      ELSE "mimeType" END;
  END IF;

  -- Legacy status column: not part of schema.prisma, never written or read by the application.
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'Document' AND column_name = 'status') THEN
    ALTER TABLE "Document" DROP COLUMN "status";
  END IF;
END
$repair$;

-- fileName: add nullable, backfill from originalName, then enforce NOT NULL (schema: String, required).
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "fileName" TEXT;
UPDATE "Document" SET "fileName" = "originalName" WHERE "fileName" IS NULL;
ALTER TABLE "Document" ALTER COLUMN "fileName" SET NOT NULL;

-- extractedText: required in schema.prisma, no database default. A temporary default backfills old rows.
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "extractedText" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Document" ALTER COLUMN "extractedText" DROP DEFAULT;

-- Storage references. Nullable here: the GitHub migration that follows runs DROP NOT NULL on them, which is a
-- harmless no-op on a nullable column.
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "cloudinaryUrl" TEXT;
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "cloudinaryPublicId" TEXT;

-- Uploader relation (User.documents @relation("DocumentUploader")): column, index and FK (SET NULL / CASCADE).
ALTER TABLE "Document" ADD COLUMN IF NOT EXISTS "uploadedBy" TEXT;
CREATE INDEX IF NOT EXISTS "Document_uploadedBy_idx" ON "Document"("uploadedBy");

DO $fk$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'Document_uploadedBy_fkey' AND conrelid = '"Document"'::regclass
  ) THEN
    ALTER TABLE "Document" ADD CONSTRAINT "Document_uploadedBy_fkey"
      FOREIGN KEY ("uploadedBy") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END
$fk$;
