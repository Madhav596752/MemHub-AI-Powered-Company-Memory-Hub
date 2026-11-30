# MemHub: NLP + Knowledge Graph + Hybrid GraphRAG

```
Upload -> text extraction -> chunking (JS) -> embeddings + ChromaDB          (unchanged)
                                   |
                                   +-> NLP service (Python, localhost, token) -> entities + relationships
                                         -> Neo4j (company-scoped, with evidence + document/chunk provenance)

Question -> /api/ask -> ChromaDB chunks ---------------+
                     -> Neo4j facts around their entities  -> PostgreSQL ownership check
                        and around entities named in the question -> dedupe, limit -> ONE Groq call -> answer + citations
```

The graph is **optional**. Without `NEO4J_*` / `NLP_SERVICE_TOKEN` everything else works exactly as before.

## Setup

1. `cd server && npm install` (adds `neo4j-driver`)
2. Apply the new table: `npx prisma migrate deploy` (migration `20261014000000_graph_ingestion`), then `npx prisma generate`
3. Neo4j 5.x (Community is enough), e.g. Docker: `docker run -p 7687:7687 -p 7474:7474 -e NEO4J_AUTH=neo4j/<password> neo4j:5`
4. `server/.env`: set `NEO4J_URI`, `NEO4J_USERNAME`, `NEO4J_PASSWORD`, `NLP_SERVICE_URL`, `NLP_SERVICE_TOKEN` (see `.env.example`)
5. Constraints/indexes: created automatically at server start; or `npm run graph:setup`
6. NLP service: see `server/nlp-service/README.md`
7. Existing documents: `npm run graph:reprocess` (safe to repeat)

## Run (4 terminals)

```bash
# 1 embedding service (unchanged)    cd server/embedding-service && EMBEDDING_SERVICE_TOKEN=... uvicorn app:app --host 127.0.0.1 --port 8001
# 2 NLP service                      cd server/nlp-service && NLP_SERVICE_TOKEN=... uvicorn app:app --host 127.0.0.1 --port 8002
# 3 API                              cd server && npm run dev
# 4 frontend                         npm run dev
```

## Graph model

`(:Document)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS {surfaces, startChars, endChars, confidence}]->(:Entity {uid, companyId, type, name, normalizedKey})`
and `(:Entity)-[:RESOLVED|WORKED_ON|BELONGS_TO|CREATED|ASSIGNED_TO|DECIDED|AFFECTED|PART_OF|USED|DEPENDS_ON|MIGRATED_TO|MENTIONED_IN {documentId, chunkId, chunkIndex, evidence, confidence}]->(:Entity)`
(exactly the 12 relationship types of the NLP pipeline; one edge per supporting chunk, so each fact keeps its own evidence and document).

Entity identity = company + type + normalized name. **Not merged across documents** (kept per document): first-name-only
people, decisions, meetings, descriptive issues ("login issue"), generic "the team", relative dates. Merged company-wide:
technologies, organisations, projects, multi-word people, named teams, ticket numbers, absolute dates.
Limitation: two genuinely different projects with the same name in one company are merged (mentions stay traceable).

## API

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/graph?limit=80` | most connected entities + relationships (company from JWT) |
| GET | `/api/graph/status` | graph enabled/connected, per-status document counts |
| GET | `/api/graph/nodes/:id` | one entity: relationships with evidence + documents, mentions |
| POST | `/api/graph/documents/:id/reprocess` | re-run NLP + graph for one document (**ADMIN only**) |
| POST | `/api/ask` | unchanged shape + `sources[].kind` (`chunk`/`graph`), `graphFacts`, `retrieval` |
| POST | `/api/documents` | response gains `graph: { status, entities, relationships }` |
| * | `/api/github/*` | GitHub integration (ADMIN only), see "GitHub integration -> API" |
| POST / GET / DELETE | `/api/meetings`, `/api/meetings/:id` | meeting ingestion (add: any member, delete: ADMIN), see "Meeting ingestion" |

## Roles and permissions (RBAC)

Roles are the Prisma `Role` enum (`ADMIN`, `MEMBER`). The rules live in ONE place: `server/src/middleware/permissions.js`
(`PERMISSIONS` + `requirePermission(name)`, built on `requireRole`). An unknown permission name throws when the route is defined.

| | MEMBER | ADMIN |
|---|---|---|
| Upload, list, read documents; search; ask; read the graph; list teammates (`GET /api/users`) | yes | yes |
| `DELETE /api/documents/:id`, `POST /api/documents/:id/reindex`, `POST /api/graph/documents/:id/reprocess` | no (403) | yes |
| `PATCH /api/users/:id/role`, `DELETE /api/users/:id` | no (403) | yes |
| GitHub integration: everything under `/api/github` (`integration:manage`) | no (403) | yes |
| Add / list / read meetings (`/api/meetings`), like uploading a document | yes | yes |
| `DELETE /api/meetings/:id` (`document:delete`) | no (403) | yes |
| Reserved for routes that do not exist yet: `company:configure`, `credentials:manage`; `integration:manage` is also reserved for any future third-party meeting connection (Zoom / Meet / Teams account, webhooks) | no | yes |

- Role is never read from a request body. It is set only at registration (`MEMBER` when joining, `ADMIN` only for the creator of a NEW company) and by `PATCH /api/users/:id/role`.
- Privileged routes check the role in the JWT **and** re-read role + company from PostgreSQL, so a demoted or removed user loses these powers immediately (not after the 15-minute token expiry).
- A role never grants access across companies: every resource is looked up by id AND `req.user.companyId`; another company's document or user is `404`.
- A company always keeps at least one `ADMIN` (last-admin demotion is `409`; you cannot remove yourself).
- `scripts/reindex-all.js` and `scripts/reprocess-graph.js` are operator tools run on the server with database access; they are not reachable over HTTP.

## Tests

```bash
cd server && npm test                 # node:test (unit + route tests; Neo4j tests are skipped without a database)
cd server && npm run test:neo4j       # REAL Neo4j: set NEO4J_* first (throw-away database)
cd server && npm run test:e2e        # REAL GitHub/PostgreSQL/ChromaDB/Neo4j/NLP/Groq, opt-in (E2E_*), see "GitHub integration -> Testing"
cd server/nlp-service && python -m pytest -q
npm test && npm run build             # frontend (vitest) + production build
```

## Not done (see final report)
Speech-to-text for meeting audio / video, live meeting-platform connections (Zoom / Meet / Teams), editing a saved meeting, BiLSTM classifier. (Redis caching, GitHub ingestion and meeting transcript / notes ingestion are implemented, see below.)


## GitHub integration

Imports the content of GitHub repositories into the same pipeline as uploaded documents, so it is searchable (`/api/search`),
answerable (`/api/ask`) and part of the knowledge graph. Management is **ADMIN only** (permission `integration:manage`, enforced on
every `/api/github` route and hidden from members in *Settings → Integrations*). One Personal Access Token (PAT) is stored per
company.

What is imported from each connected repository (default branch only):

| Resource | `sourceType` | Content |
|---|---|---|
| Repository overview | `repo_info` | name, owner, visibility, default branch, description, URL |
| README and documentation | `readme` / `doc` | `README*`, `*.md`, `*.mdx`, `*.rst`; `*.txt` only in the repository root or under `docs/`; `node_modules/`, `.git/`, `vendor/`, `dist/`, `build/`, `coverage/`, `.venv/`, `venv/`, `__pycache__/`, `.next/`, `.nuxt/` are skipped. Order of priority when the limit is reached: root README, other root files, `docs/`, everything else |
| Issues | `issue` | title, state, author, labels, body, comments |
| Pull requests | `pull_request` | title, state (`merged` when merged), author, branches, labels, body, discussion + inline review comments |
| Commits | `commit` | SHA, author, timestamp, commit message (no diff, no file list) |

Not imported: source code, diffs, wikis, discussions, releases, Actions, review summaries, attachments.

### Setup

1. **Migration.** `cd server && npx prisma migrate deploy && npx prisma generate`. Migration `20261128000000_github_integration` is
   additive: it adds `GitHubConnection`, `GitHubRepository`, the `DocumentSource` enum (`UPLOAD` | `GITHUB`) and the columns
   `source`, `sourceType`, `sourceUrl`, `externalId`, `sourceMetadata`, `githubRepositoryId` on `Document`. Existing documents
   become `source = UPLOAD`. `cloudinaryUrl` / `cloudinaryPublicId` are now nullable (GitHub documents are not stored in Cloudinary).
2. **Encryption key.** Generate one and put it in `server/.env`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   # GITHUB_TOKEN_ENCRYPTION_KEY=<64 hex characters>
   ```
   Without it the server still starts (it logs a warning) but `POST /api/github/connect` answers `503 GITHUB_ENCRYPTION_NOT_CONFIGURED`.
   Keep the key out of version control.
3. **Create a PAT** on GitHub (see *PAT permissions* below). Read-only access is enough.
4. **Run the services** the pipeline needs (see *Run (4 terminals)* above): PostgreSQL, the embedding service (ChromaDB) and, for graph
   facts, Neo4j + the NLP service. Documents are always stored and indexed for search; the graph step is skipped (not an error) when
   `NEO4J_*` / `NLP_SERVICE_TOKEN` are not set.
5. **Connect.** Sign in as an ADMIN → *Settings → Integrations* → paste the PAT → **Connect**. The PAT is sent once, validated against
   `GET /user`, encrypted and never shown again.
6. **Add a repository** from the list of repositories the token can see (first 50, most recently updated) or type `owner/name` /
   `https://github.com/owner/name`. Adding does not import anything yet.
7. **Click "Sync now".** The first sync imports the content; later syncs are incremental.
8. **Existing GitHub documents after an upgrade:** run `npm run graph:reprocess` once (see *GitHub data in hybrid retrieval* below).

### PAT permissions

MemHub only sends `GET` requests; it never needs write access. Use a dedicated token for a service account where possible.

**Fine-grained PAT** (recommended): set *Resource owner* to the user or organization that owns the repositories, choose *Only select
repositories* (or all), and grant these **repository** permissions:

| Permission | Access | Needed for |
|---|---|---|
| Metadata | Read (always added by GitHub) | repository lookup, repository list |
| Contents | Read | file tree, README, documentation files, commits |
| Issues | Read | issues, issue comments, PR discussion comments, deletion check |
| Pull requests | Read | pull requests, inline review comments |

**Classic PAT:** scope `repo` for private repositories, or `public_repo` if only public repositories are connected. For an
organization that enforces SAML SSO, authorize the token for that organization on GitHub. Fine-grained tokens owned by an
organization may need an owner's approval before they work.

GitHub REST endpoints used: `GET /user`, `GET /user/repos`, `GET /repos/{owner}/{repo}`, `GET .../git/trees/{branch}?recursive=1`,
`GET .../git/blobs/{sha}`, `GET .../readme`, `GET .../issues`, `GET .../issues/{n}`, `GET .../issues/{n}/comments`,
`GET .../pulls`, `GET .../pulls/{n}/comments`, `GET .../commits`.

Token handling: encrypted with AES-256-GCM (random IV per encryption, format `v1:iv:tag:ciphertext`) using
`GITHUB_TOKEN_ENCRYPTION_KEY`; max 500 characters; never returned by any endpoint and never logged; erased on disconnect. Changing the
key makes stored tokens undecryptable (`GITHUB_TOKEN_DECRYPT_FAILED`): reconnect with the PAT afterwards.

How a problem with the token shows up:

| GitHub answers | MemHub | What to do |
|---|---|---|
| 401 | `GITHUB_AUTH_FAILED`, connection becomes `INVALID`, the UI asks for a new PAT | create a new PAT, **Connect** again (repositories are re-linked automatically) |
| 403 (permissions) | `GITHUB_PERMISSION_DENIED` | add the missing permission from the table above |
| 403 / 429 (rate limit) | `GITHUB_RATE_LIMITED`, message contains the reset time | wait, then **Sync now** |
| 404 | `GITHUB_NOT_FOUND` ("not found or not accessible with this token"; GitHub uses 404 for "no access" too) | check the name and that the token can see the repository |
| timeout / network | `GITHUB_TIMEOUT` / `GITHUB_NETWORK_ERROR` | retry |

### Environment variables

All in `server/.env` (see `.env.example`). GitHub documents also use the existing `DATABASE_URL`, `JWT_*`,
`EMBEDDING_SERVICE_*` and, for the graph, `NEO4J_*` / `NLP_SERVICE_*`. Cloudinary is **not** needed for GitHub documents.
A value that is not a number inside the shown range is ignored and the default is used.

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `GITHUB_TOKEN_ENCRYPTION_KEY` | none (**required**) | 64 hex chars, 44-char base64, or any secret of at least 32 characters | key that encrypts stored PATs |
| `GITHUB_API_URL` | `https://api.github.com` | URL | GitHub REST base URL (only `github.com` has been tested) |
| `GITHUB_API_TIMEOUT_MS` | `15000` | > 0 | timeout of one GitHub request |
| `GITHUB_MAX_DOCS` | `60` | 1 to 500 | documentation files imported per repository |
| `GITHUB_MAX_ISSUES` | `50` | 1 to 500 | issues imported per sync (newest updated first) |
| `GITHUB_MAX_PRS` | `50` | 1 to 500 | pull requests imported per sync |
| `GITHUB_MAX_COMMITS` | `50` | 1 to 500 | commits imported per sync |
| `GITHUB_MAX_DOC_BYTES` | `524288` | 1024 to 5242880 | largest documentation file imported |
| `GITHUB_MAX_DELETE_CHECKS` | `100` | 0 to 1000 | stored issues/PRs looked up per sync to find ones deleted on GitHub (`0` = off) |
| `GITHUB_SYNC_STALE_MINUTES` | `15` | 1 to 1440 | a `QUEUED`/`SYNCING` row nobody is working on for this long is failed as "interrupted" |

Example `server/.env` block:

```env
GITHUB_TOKEN_ENCRYPTION_KEY=<64 hex characters>
# GITHUB_MAX_ISSUES=200
# GITHUB_MAX_PRS=200
# GITHUB_SYNC_STALE_MINUTES=15
```

### API (`/api/github`, ADMIN only)

| Method | Path | Purpose |
|---|---|---|
| POST | `/connect` | body `{ "token": "<PAT>" }`; validates, encrypts and stores it (`201` first time, `200` when replacing) |
| GET | `/connection` | status (`CONNECTED`, `INVALID`, `DISCONNECTED`), GitHub login, token scopes (empty for fine-grained tokens), last validation |
| DELETE | `/disconnect` | erases the stored token; `409` while a sync runs. Imported documents stay |
| GET | `/available-repositories?page=1` | repositories the token can see (50 per page) |
| GET | `/repositories` | connected repositories with status, last sync stats, document count |
| POST | `/repositories` | body `{ "repository": "owner/name" }` or `{ "url": "..." }`; `409` if already connected |
| DELETE | `/repositories/:id` | removes the repository and all documents, vectors and graph facts it imported; `409` while syncing |
| POST | `/repositories/:id/sync` | starts a background sync, `202`; `409` if one is already running |
| GET | `/repositories/:id/sync-status` | status, `syncError`, `lastSyncedAt`, `lastSyncStats`, document count |

Every query carries `req.user.companyId`; another company's repository is `404`.

### Synchronization

```
Sync now -> claim repository (IDLE/SUCCEEDED/PARTIAL/FAILED -> SYNCING, atomic) -> background job
  -> GitHub: repository, doc tree, issues, PRs, commits (incremental, see cursor)
  -> normalize -> PostgreSQL Document (create / update / skip unchanged)
  -> chunk + embed (ChromaDB) -> NLP + Neo4j graph      (same code as uploads)
  -> remove what was deleted on GitHub -> status + stats + new cursor
```

**Statuses** (`syncStatus`): `IDLE` (added, never synced), `SYNCING`, `SUCCEEDED`, `PARTIAL`, `FAILED` (`QUEUED` is also treated as
"in progress" but is not set by the current code path).
`SUCCEEDED` means every document was stored, embedded and, when the graph is configured, processed, and every removal worked. Then
`lastSyncedAt` ("last successful sync") moves. Any indexing / graph / removal failure gives `PARTIAL`, a readable `syncError`, and
`lastSyncedAt` does **not** move. `FAILED` means the run itself stopped (bad token, rate limit, GitHub unreachable, ...).

**Incremental cursor** (`GitHubRepository.syncCursor`, written only when a run completes):

| Resource | How the next sync knows what is new |
|---|---|
| Documentation | blob SHA per path: unchanged files are not downloaded again |
| Issues | `since = lastIssueUpdatedAt` |
| Pull requests | stops at the first PR not updated after `lastPrUpdatedAt` |
| Commits | `since = lastCommitDate`, stops at `lastCommitSha` |

**Idempotency.** A document is keyed by (`companyId`, `source`, `externalId`): `github:<repoId>:overview`, `...:doc:<path>`,
`...:issue:<n>`, `...:pr:<n>`, `...:commit:<sha>`. Unchanged content is skipped. Chunks and graph facts are *replaced* per document, never
appended, so repeating a sync (or a crash in the middle of one) cannot create duplicates.

**Retry of failed documents.** Failed documents are listed in the cursor (`pendingRepair`) and re-indexed by the next sync even if
their GitHub content did not change. Before any write, the run records the documents it is about to write (write-ahead), so a crash or
restart cannot leave PostgreSQL ahead of ChromaDB / Neo4j: the next sync repairs them.

**Deleted on GitHub:**

* Documentation files that left the tree (deleted, renamed, moved out of the supported set, or beyond `GITHUB_MAX_DOCS`) are removed
  from ChromaDB, Neo4j and PostgreSQL. Nothing is removed when the tree is truncated or could not be read.
* Issues and PRs: up to `GITHUB_MAX_DELETE_CHECKS` stored ones are probed per sync (round-robin, so all are reached over several
  syncs). Only GitHub's `410 Gone` counts as deleted; `404` (no access / transferred) never does. Their PostgreSQL row is removed
  first, so they disappear from answers, search and the graph immediately even if ChromaDB or Neo4j is down; vector/graph cleanup is
  retried by the next sync (`pendingCleanup`). Not checked when the repository has Issues switched off.
* Commits are never removed (GitHub has no reliable deletion signal; a force-push leaves commits reachable by SHA).
* Removing the repository in MemHub removes everything it imported.

**Cache.** Each sync that changes data runs inside a knowledge-base change (`knowledgeVersion.js`), so cached `/api/ask` answers and
graph reads of that company are invalidated.

**Progress and stats.** The UI shows an indeterminate progress bar and polls every 3 s; the server does not report a percentage.
`lastSyncStats` holds: `fetched`, `created`, `updated`, `skippedUnchanged`, `repaired`, `removed`, `removalFailed`, `deleteChecked`,
`deletedUpstream`, `deleteCleanupFailed`, `deleteCheckIncomplete`, `indexed`, `indexingFailed`, `graphProcessed`, `graphFailed`,
`resources { docs, issues, pullRequests, commits }`, `finishedAt`.

**Crash and restart recovery.** A sync is an in-memory background Promise (no durable job queue):

1. while running, the job heartbeats (`updatedAt`) every 15 s;
2. on server start `recoverInterruptedSyncs()` fails every `QUEUED`/`SYNCING` row ("interrupted"): assumes **one** API instance;
3. at any time (listing, status, sync, disconnect, remove) a row not touched for `GITHUB_SYNC_STALE_MINUTES` and not owned by a live
   job in this process is failed the same way. This rule is safe with several instances.

Just click **Sync now** again; syncs are idempotent and resume from the last saved cursor.

### Testing

**Tier 1 and 2: unit and route tests (no external services).** GitHub, PostgreSQL, ChromaDB and Neo4j are replaced by in-memory fakes
(`src/test-helpers/githubWorld.js`).

```bash
cd server && npm test        # whole backend (node:test). Last run: 578 tests, 518 passed, 60 skipped (Redis / Neo4j tests need a database), 0 failed
# GitHub only:
node --experimental-test-module-mocks --test src/utils/githubSync.test.js src/utils/githubSync.crash.test.js \
  src/utils/githubClient.test.js src/utils/githubGraph.test.js src/utils/githubHybrid.test.js \
  src/utils/tokenCrypto.test.js src/utils/citations.test.js src/routes/github.test.js src/routes/ask.github.test.js
npm test && npm run build    # in the project root: frontend (vitest, includes GitHubIntegrations.test.jsx) + production build
```

| File | Covers |
|---|---|
| `utils/tokenCrypto.test.js` | AES-GCM round trip, random IV, wrong key, tampered ciphertext, malformed payloads, fails closed without a key |
| `utils/githubClient.test.js` | repository input parsing (URLs, `.git`, path traversal, other hosts), token validation, 401 / 404 / rate-limit mapping, token only in the `Authorization` header and never in errors |
| `routes/github.test.js` | every `/api/github` route: authentication, ADMIN-only (also for demoted/removed users), company isolation, token encrypted and never returned, 409 rules, PARTIAL / FAILED / interrupted syncs |
| `utils/githubSync.test.js` | normalization, limits, incremental sync, unchanged skip, repair, deletions, PARTIAL/FAILED statuses, stale recovery |
| `utils/githubSync.crash.test.js` | "process dies before operation k" for **every** k, then restart: databases must end identical to a crash-free run, and a transient failure of every operation converges |
| `utils/githubGraph.test.js` | `@author -CREATED->`, `Fixes #N` facts with real evidence lines |
| `utils/githubHybrid.test.js`, `routes/ask.github.test.js` | GitHub documents through hybrid retrieval; citations built from PostgreSQL only, non-web URLs never returned as links, company isolation |

The crash test models PostgreSQL / ChromaDB / Neo4j semantics; it does not prove the behaviour of the real servers (tier 4 does).

**Tier 3: real Neo4j / Redis.** `npm run test:neo4j` (set `NEO4J_*` for a throw-away database), `npm run test:redis`.

**Tier 4: real end-to-end tests (real GitHub, PostgreSQL, ChromaDB, Neo4j, NLP service, Groq).** Nothing inside MemHub is mocked: the
Express server runs as a child process and is only reached over HTTP; the test process also reads the stores directly to verify what
the server wrote.

```bash
cd server
# one-time: seed a dedicated test repository (name MUST contain "test" or "e2e"); --create makes it under your account
E2E_ENABLE=true E2E_GITHUB_TOKEN=<PAT> E2E_GITHUB_REPO=<you>/memhub-e2e-fixture npm run e2e:seed -- --create
# happy path (sync -> vectors -> graph -> /api/ask)
E2E_ENABLE=true E2E_DATABASE_URL=postgresql://.../memhub_e2e E2E_NEO4J_URI=bolt://localhost:7687 \
  E2E_NEO4J_USERNAME=neo4j E2E_NEO4J_PASSWORD=... E2E_GITHUB_TOKEN=<PAT> E2E_GITHUB_REPO=<you>/memhub-e2e-fixture \
  E2E_GROQ_API_KEY=... E2E_START_SERVICES=true npm run test:e2e
# failure scenarios (bad PAT, wrong Neo4j password, killed server, rate limit, timeouts, ...)
... npm run test:e2e:failures
```

| Variable | Purpose |
|---|---|
| `E2E_ENABLE` | must be exactly `true`, otherwise every test is skipped as `BLOCKED` |
| `E2E_DATABASE_URL` | PostgreSQL URL; the **database name must contain `test` or `e2e`** |
| `E2E_NEO4J_URI` / `_USERNAME` / `_PASSWORD` / `_DATABASE` | throw-away Neo4j |
| `E2E_START_SERVICES=true` | harness starts its own embedding + NLP services (temporary Chroma folder, random tokens, ports 18001/18002); `E2E_PYTHON` selects the interpreter |
| `E2E_EMBEDDING_SERVICE_URL` / `_TOKEN`, `E2E_NLP_SERVICE_URL` / `_TOKEN` | use services you started yourself instead |
| `E2E_GITHUB_TOKEN`, `E2E_GITHUB_REPO` | PAT and `owner/name` of the test repository (**name must contain `test` or `e2e`**) |
| `E2E_GITHUB_SEED_TOKEN` | optional separate PAT used only by `e2e:seed` (defaults to `E2E_GITHUB_TOKEN`) |
| `E2E_GITHUB_REVOKED_TOKEN`, `E2E_GITHUB_DENIED_REPO` | optional: an already-revoked PAT, a repository the PAT cannot access (otherwise that failure test is blocked / uses a non-existent name) |
| `E2E_GROQ_API_KEY`, `E2E_LLM_MODEL` | needed for the tests that expect a real LLM answer |
| `E2E_GITHUB_API_URL`, `E2E_SERVER_PORT`, `E2E_JWT_*`, `E2E_GITHUB_TOKEN_ENCRYPTION_KEY` | optional overrides (secrets are generated per run when not given) |
| `E2E_ALLOW_REMOTE_SERVICES=true` | allow non-local hosts (disposable remote services only) |

Safety rules: only `E2E_*` variables are read (the normal `DATABASE_URL`, `NEO4J_*`, `GROQ_API_KEY` and `server/.env` are never used);
unsafe or missing configuration makes tests `BLOCKED: <reason>`, which is never a pass; real GitHub quota is never exhausted and no
real token is revoked: rate-limit and similar failures are produced by a stand-in proxy and labelled `[INJECTED: ...]` in the test name.
The source comments refer to `docs/TEST_TIERS.md`; that file is not part of this repository snapshot (`docs/` is empty), so this
section is the reference.

### Known limitations

* **Manual sync only.** No webhooks and no scheduler: content changes when an admin clicks **Sync now**.
* **No durable job queue.** A restart loses the running job (see recovery above). With several API instances do not rely on the
  start-up rule; the stale-minutes rule still applies.
* **No backfill beyond the limits.** Each sync takes the newest `GITHUB_MAX_ISSUES` / `GITHUB_MAX_PRS` / `GITHUB_MAX_COMMITS` items and
  then moves the cursor to the newest one. Older items that were not imported are not picked up later unless they change, and when more
  items than the limit changed between two syncs, the oldest surplus is skipped. Raise the limits **before the first sync**, or
  remove and re-add the repository to start over with a fresh cursor.
* **Comment caps.** At most 200 comments (2 pages of 100) are read per issue, per PR discussion and per PR inline-review list.
* **Pull-request comments depend on GitHub's list response.** PR comments are fetched only when the PR list reports a non-zero
  `comments` / `review_comments` count. The test fakes return these counts; whether GitHub's list-pull-requests endpoint does is not
  verified here. Check with a PR that has comments (the E2E test repository seeds one) before relying on PR comments.
* **Default branch only**, commits as message text only (no diffs, no changed-file lists). Commits are never removed.
* **Deletion detection is best effort**: issues and PRs only, `GITHUB_MAX_DELETE_CHECKS` per sync, only `410 Gone` counts, not run when
  Issues are disabled, incomplete after a rate limit (`deleteCheckIncomplete`). Documentation removal needs a complete (not truncated)
  file tree; very large repositories whose tree GitHub truncates are never cleaned up by file.
* **Documentation limits.** Only the first `GITHUB_MAX_DOCS` supported files (by priority), each at most `GITHUB_MAX_DOC_BYTES`; images
  and other formats are ignored.
* **Company-wide visibility.** Imported documents belong to the company: every member can find them through search and `/api/ask`,
  including content from private repositories, whether or not that member has access on GitHub. Per-repository access control does not
  exist. Connect only repositories whose content the whole company may read.
* **One PAT per company**, shared by all admins and acting as the token owner. If the owner loses access or the token expires, syncs
  fail with `GITHUB_AUTH_FAILED` until an admin reconnects. Disconnecting keeps already imported documents searchable.
* **github.com only.** GitHub Enterprise Server / other hosts are untested; repository URLs must use `github.com` (`owner/name`
  works with any `GITHUB_API_URL`).
* **Repository picker shows the 50 most recently updated repositories**; type `owner/name` for others.
* **GitHub rate limits apply** per token; a sync that hits one ends as `FAILED` with the reset time and can be repeated later.
* **Graph is optional.** Without Neo4j / NLP configuration a sync can end `SUCCEEDED` with no graph facts; if the embedding service is
  down, documents are stored but the sync ends `PARTIAL`.
* The graph merges two different projects with the same name in one company (see *Graph model*); `@login` is one person company-wide.

---

## GitHub data in hybrid retrieval (GraphRAG)

GitHub documents are ordinary `Document` rows (`source = GITHUB`) and use the **same** pipeline as uploads: `chunkDocument` →
`indexDocument` (ChromaDB) → `processDocumentGraph` (NLP → Neo4j). `POST /api/ask` retrieves them through the existing
hybrid path, now in `server/src/utils/hybridRetrieval.js` (moved out of the route unchanged, so tests run the same code).

* **Vector side**: README, docs, issues, PRs and commits are chunked with a readable header (`Repository:`, `URL:` …).
* **Graph side**: besides what the NLP service finds in prose, `utils/githubGraph.js` adds facts that GitHub *states in
  structure*: `@author -CREATED-> Issue #N / PR #N / Commit abc1234` and `PR/Commit -RESOLVED-> Issue #N` for
  `Fixes|Closes|Resolves #N`. Each fact's evidence is a line that really occurs in the document. They go through the same
  `buildIngestPayload` / `replaceDocumentGraph`, so re-sync and delete replace them like any other fact.
* **Identity**: `issue #7` / `PR #12` are scoped to their repository (`repo` scope in `graphIdentity.js`); `@login` is one
  person company-wide. Uploaded documents keep their previous identity rules.
* **Citations** (`/api/ask` and `/api/search`): built only from the PostgreSQL row (`utils/citations.js`): repository,
  resource type, original URL, file path / issue / PR / commit identifier (in `sourceMetadata`), document id, chunk index.
* **Security**: ChromaDB and Neo4j are filtered by `companyId`; every document id they return is re-checked in
  PostgreSQL with that `companyId` before it can reach the prompt or a citation.

**After deploying, rebuild the graph of existing GitHub documents once** (new facts + repo-scoped identities):
`cd server && npm run graph:reprocess` (NLP service + Neo4j running). It invalidates cached answers by itself.

Tests: `src/utils/githubHybrid.test.js` (end to end), `githubGraph.test.js`, `citations.test.js`, `graphIdentity.test.js`.


## Meeting ingestion

Adds meeting **transcripts and notes** to the same pipeline as uploaded documents, so they are searchable (`/api/search`),
answerable (`/api/ask`, with a citation that says which meeting and date) and part of the knowledge graph (decisions, action
owners, who attended). A meeting is stored as a `Document` with `source = 'MEETING'`: no new table, no second pipeline.

```
paste text / .txt .md .vtt .srt .docx .pdf  ->  parse (captions -> "Speaker: text")  ->  header + body (one Markdown document)
  -> PostgreSQL Document (source MEETING)  ->  chunking -> embeddings -> ChromaDB
                                           ->  NLP service -> Neo4j  (+ header facts: attendees, organizer)
```

**Not included:** audio / video are not transcribed (MemHub has no speech-to-text service); the text must already exist
(Zoom / Meet / Teams export captions as `.vtt`). Saved meetings cannot be edited: delete and add again.

### Setup

1. `cd server && npx prisma migrate deploy && npx prisma generate`. Migration `20261129000000_meeting_ingestion` only adds the value
   `MEETING` to the `DocumentSource` enum (existing rows are untouched). It needs PostgreSQL 12+.
2. Nothing else: no new environment variables are required. Optional: `MEETING_MAX_CHARS` (default `300000`) limits the text of one meeting.
3. Sidebar -> **Meetings** -> **Add meeting**.

### What is stored

The document text always starts with a header, followed by the summary (if any) and the content:

```
# Meeting: Sprint Planning

- Date: 2026-11-27
- Attendees: Priya Rao, Sam Lee
- Organizer: Priya Rao
- Platform: Zoom
- Link: https://...
- Type: Transcript

## Transcript

Priya Rao: We decided to adopt Redis. ...
```

`sourceType` is `meeting_transcript` or `meeting_notes`, `externalId` is `meeting:<uuid>`, `sourceMetadata` holds
`meetingTitle`, `meetingDate`, `contentKind`, `attendees`, `organizer`, `platform` (only these display-safe keys are ever sent
back in citations). Timestamps and cue numbers of `.vtt` / `.srt` files are removed; consecutive lines of one speaker are joined.

### Knowledge graph

The NLP service finds facts in the spoken text as for any document. In addition, the header gives two structured facts per
meeting (confidence 0.6, so they never outrank facts found in prose), each with the real header line as evidence:
`attendee -MENTIONED_IN-> Meeting` and `organizer -CREATED-> Meeting`. Identity rules are unchanged: the meeting node belongs to its
own document, multi-word people are merged company-wide, first names are not.

### API

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/api/meetings` | any member | JSON `{ title, date, attendees, kind, transcript, platform?, meetingUrl?, organizer?, summary? }` or `multipart/form-data` with the same fields and an optional `file`. `201` + `meeting`, `indexing`, `graph` (like `POST /api/documents`: the meeting is saved even if indexing fails, and `indexing.status` says so) |
| GET | `/api/meetings` | any member | the company's meetings, newest meeting date first |
| GET | `/api/meetings/:id` | any member | one meeting with its indexed text |
| DELETE | `/api/meetings/:id` | ADMIN | removes vectors, graph facts and the row (the row stays if a cleanup step fails, so it can be retried) |

Rules: `title` and `date` (`YYYY-MM-DD` or ISO date-time) are required; `kind` is `transcript` (default) or `notes`; at most 50
attendees; files up to 5 MB, content checked against the extension; `meetingUrl` must be http(s). `companyId`, `uploadedBy` and
`source` are never read from the request. Another company's meeting, or a document that is not a meeting, is `404`.
A meeting that failed to index is repaired with `POST /api/documents/:id/reindex` (ADMIN), a failed graph step with
`POST /api/graph/documents/:id/reprocess` (ADMIN).

### Tests

`server/src/utils/meetings.test.js` (parsing, validation, header, graph facts, three-store write and delete),
`server/src/routes/meetings.test.js` (authentication, tenant isolation, RBAC, JSON / file input), a meeting case in
`server/src/utils/graphIngest.test.js`, and `src/pages/Meetings.test.jsx` (page, roles, add flows).
