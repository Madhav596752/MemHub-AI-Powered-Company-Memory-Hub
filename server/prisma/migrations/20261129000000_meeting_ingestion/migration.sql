-- Meeting ingestion: additive change only.
-- A meeting (transcript or notes) is stored as a Document with source = 'MEETING', so it goes through the same
-- indexing / knowledge-graph / retrieval pipeline as uploads and GitHub content. No new tables or columns are needed:
-- sourceType ('meeting_transcript' | 'meeting_notes'), externalId ('meeting:<uuid>') and sourceMetadata
-- (title, date, attendees, ...) already exist on "Document".

-- AlterEnum
ALTER TYPE "DocumentSource" ADD VALUE 'MEETING';
