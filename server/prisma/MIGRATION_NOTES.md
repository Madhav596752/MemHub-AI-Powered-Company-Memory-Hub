# Migration history repair — `20261101000000_document_schema_repair`

## The problem
`20261008000000_init` created `Document` with `filename`, `fileType`, `status`. `schema.prisma` and the application use
`originalName`, `fileName`, `mimeType`, `extractedText`, `uploadedBy`, `cloudinaryUrl`, `cloudinaryPublicId`. No migration
bridged the two, so on a **fresh** database `20261128000000_github_integration` failed with
`column "cloudinaryUrl" of relation "Document" does not exist`, and `prisma migrate deploy` could not build a new install.

## The fix
A new, **idempotent** forward migration placed between `knowledge_versioning` (20261031) and `github_integration`
(20261128). No already-applied migration file was edited, so their checksums in `_prisma_migrations` stay valid.
It is placed *before* the GitHub migration because on a fresh database that migration fails before anything dated
after it could run.

| Database you have | What happens |
|---|---|
| Fresh | Init shape is converted, later migrations apply cleanly. |
| Old shape (never reached the GitHub migration) | Same conversion; rows preserved (mapping below). |
| Already in the `schema.prisma` shape (e.g. built with `prisma db push`) | Every statement is a no-op. |

Old-shape row mapping: `filename`→`originalName`; `fileType`→`mimeType` (PDF/DOCX/TXT labels become MIME types, unknown
labels are kept); `fileName`←`originalName`; `extractedText`=`''`; `cloudinaryUrl`/`cloudinaryPublicId`=NULL.

## Decisions to review
1. **`Document.status` is dropped.** It is not in `schema.prisma`, so no generated-client code can read or write it; it only
   ever held its `'PENDING'` default. If you want it kept, remove that `IF EXISTS … DROP COLUMN "status"` block *and* add
   the field to `schema.prisma`, otherwise `prisma migrate dev` will want to drop it.
2. **Old-shape documents have empty `extractedText`.** The old schema never stored it. Re-upload or re-index those
   documents (`npm run reindex`) to regain searchable text.

## Manual steps
* Databases that already match the schema need nothing; the migration is a no-op there. If you prefer not to run it at
  all on such a database: `npx prisma migrate resolve --applied 20261101000000_document_schema_repair`.
* **Back up before upgrading any real database** (`pg_dump`). The migration runs in one transaction, but it does drop a column.

## How this was verified (PostgreSQL 16.15, disposable databases)
* Fresh DB, all 8 migrations applied in order: success.
* Old-shape DB with 4 seeded documents across 2 companies, upgraded: all rows kept, company ownership intact, labels converted.
* Re-running the repair twice on an upgraded DB and on a final-shape DB with data: md5 of rows, columns, indexes and
  constraints identical before/after.
* `node scripts/check-schema-drift.js` (compares `schema.prisma` to the live catalog: columns, types, nullability,
  defaults, indexes, unique constraints, FKs, Prisma-convention names): 0 differences on all three databases, 13 models.
  Negative controls (dropped index, changed nullability, wrong FK action, extra column, renamed index) were all caught.

## NOT verified here
The Prisma schema engine could not be downloaded in the sandbox (`binaries.prisma.sh` blocked), so these were **not** run:
`npx prisma validate`, `npx prisma generate`, `npx prisma migrate deploy`, `npx prisma migrate dev`.
`migrate deploy` simply applies each `migration.sql` in order (which was done directly with `psql`), but Prisma's own
handling of a migration that is *older* than already-applied ones on an upgraded database was not exercised. Please run on
your machine against a disposable database:
```
npx prisma validate && npx prisma generate
DATABASE_URL=<fresh disposable db> npx prisma migrate deploy
DATABASE_URL=<same db> npx prisma migrate dev --name check   # must report "Already in sync" / create nothing
```
