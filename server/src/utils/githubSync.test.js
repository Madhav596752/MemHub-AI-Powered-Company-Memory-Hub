// GitHub synchronization through the REAL githubSync.js / githubClient.js / knowledgeVersion.js with:
//   - a mocked GitHub REST API (globalThis.fetch), - an in-memory stand-in for PostgreSQL (Prisma),
//   - spies for vector indexing (ChromaDB) and graph processing (NLP + Neo4j).
// No GitHub credentials, database or network are used.
import test, { mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { ENCRYPTION_KEY, FakeGitHub, VALID_PAT, makeFakeDb, makeRepoFixture, makeStores } from '../test-helpers/githubWorld.js'

process.env.GITHUB_TOKEN_ENCRYPTION_KEY = ENCRYPTION_KEY
delete process.env.REDIS_URL

const db = makeFakeDb()
const stores = makeStores()
mock.module('../prisma.js', { defaultExport: db.prisma })
mock.module('./vectorStore.js', { namedExports: stores.vector })
mock.module('./graphIngest.js', { namedExports: stores.graphIngest })
mock.module('./graphStore.js', { namedExports: stores.graphStore })

const gh = new FakeGitHub()
gh.install()
after(() => gh.uninstall())

const { encryptToken } = await import('./tokenCrypto.js')
const sync = await import('./githubSync.js')

const A = 'company-A'
const B = 'company-B'
let repoA

function freshRepo(companyId = A, fullName = 'acme/widgets', githubRepoId = '4242') {
  const [owner, name] = fullName.split('/')
  const row = {
    id: `00000000-0000-4000-8000-${String(100 + db.state.repos.length).padStart(12, '0')}`,
    companyId, connectionId: null, githubRepoId, name, owner, fullName, repoUrl: `https://github.com/${fullName}`,
    description: null, defaultBranch: 'main', isPrivate: false, syncStatus: 'IDLE', syncError: null, syncStartedAt: null,
    lastSyncedAt: null, lastSyncStats: null, syncCursor: null, createdAt: new Date(), updatedAt: new Date(),
  }
  db.state.repos.push(row)
  return row
}

beforeEach(() => {
  db.state.connections.length = 0
  db.state.repos.length = 0
  db.state.docs.length = 0
  db.state.graph.clear()
  db.state.raceOnCreate = null
  db.kb.state.leases.length = 0
  for (const co of [A, B]) db.state.connections.push({ id: `conn-${co}`, companyId: co, status: 'CONNECTED', encryptedAccessToken: encryptToken(VALID_PAT) })
  Object.assign(stores.s, { indexed: [], vectorDeleted: [], graphDeleted: [], graphRuns: [] })
  stores.s.failIndexFor = () => false
  stores.s.graphResult = () => ({ status: 'processed' })
  stores.s.failVectorDelete = () => false
  gh.repos = {}
  gh.addRepo(makeRepoFixture())
  gh.rateLimited = false
  gh.failTree = false
  gh.revokedTokens.clear()
  gh.calls.length = 0
  repoA = freshRepo()
})

const run = (repo = repoA, companyId = A) => sync.runRepositorySync({ companyId, repoId: repo.id, triggeredByUserId: 'user-1' })
const docsOf = (companyId = A) => db.state.docs.filter((d) => d.companyId === companyId)
const byExternal = (suffix, companyId = A) => docsOf(companyId).find((d) => d.externalId.endsWith(suffix))
const repoRow = (repo = repoA) => db.state.repos.find((r) => r.id === repo.id)

// ================================================================ document normalization

test('normalizeDocFile: README vs doc, URL, metadata, header, empty -> null', () => {
  const repo = { id: 'r1', fullName: 'acme/widgets', owner: 'acme', name: 'widgets', repoUrl: 'https://github.com/acme/widgets', defaultBranch: 'main' }
  const readme = sync.normalizeDocFile(repo, 'README.md', '# Hi\r\n\r\n\r\n\r\nText')
  assert.equal(readme.externalId, 'github:r1:doc:README.md')
  assert.equal(readme.sourceType, 'readme')
  assert.equal(readme.sourceUrl, 'https://github.com/acme/widgets/blob/main/README.md')
  assert.equal(readme.sourceMetadata.resourceType, 'readme')
  assert.equal(readme.sourceMetadata.filePath, 'README.md')
  assert.match(readme.extractedText, /^Repository: acme\/widgets\nDocument: README\.md/)
  assert.ok(!readme.extractedText.includes('\r'))
  assert.ok(!/\n{3,}/.test(readme.extractedText))

  const doc = sync.normalizeDocFile(repo, 'docs/my guide.md', 'body')
  assert.equal(doc.sourceType, 'doc')
  assert.equal(doc.sourceUrl, 'https://github.com/acme/widgets/blob/main/docs/my%20guide.md') // path segments are URL-encoded
  assert.equal(doc.fileName, 'my guide.md')

  assert.equal(sync.normalizeDocFile(repo, 'docs/empty.md', '  \n\n '), null)
})

test('normalizeIssue: header fields, labels, comments, metadata', () => {
  const repo = { id: 'r1', fullName: 'acme/widgets', owner: 'acme', name: 'widgets', repoUrl: 'https://github.com/acme/widgets' }
  const n = sync.normalizeIssue(repo, gh.repos['acme/widgets'].issues[0], gh.repos['acme/widgets'].issueComments[7])
  assert.equal(n.externalId, 'github:r1:issue:7')
  assert.equal(n.sourceType, 'issue')
  assert.equal(n.sourceUrl, 'https://github.com/acme/widgets/issues/7')
  assert.match(n.extractedText, /^# Issue #7: Login fails/)
  assert.match(n.extractedText, /Labels: bug/)
  assert.match(n.extractedText, /Comment by @sam/)
  assert.match(n.extractedText, /Reproduced on staging/)
  assert.deepEqual(n.sourceMetadata.labels, ['bug'])
  assert.equal(n.sourceMetadata.issueNumber, 7)
  assert.equal(n.sourceMetadata.originalUrl, n.sourceUrl)
})

test('normalizePullRequest: merged state, branches, review comments', () => {
  const repo = { id: 'r1', fullName: 'acme/widgets', owner: 'acme', name: 'widgets', repoUrl: 'https://github.com/acme/widgets' }
  const f = gh.repos['acme/widgets']
  const n = sync.normalizePullRequest(repo, f.prs[0], f.reviewComments[12])
  assert.equal(n.externalId, 'github:r1:pr:12')
  assert.equal(n.sourceType, 'pull_request')
  assert.equal(n.sourceMetadata.state, 'merged')
  assert.match(n.extractedText, /Branches: fix-login -> main/)
  assert.match(n.extractedText, /\(on src\/login\.js\)/)
})

test('normalizeCommit: short sha, title, url, metadata; missing html_url falls back to repo URL', () => {
  const repo = { id: 'r1', fullName: 'acme/widgets', owner: 'acme', name: 'widgets', repoUrl: 'https://github.com/acme/widgets' }
  const c = gh.repos['acme/widgets'].commits[0]
  const n = sync.normalizeCommit(repo, c)
  assert.equal(n.externalId, 'github:r1:commit:c0ffee1234567890')
  assert.equal(n.sourceType, 'commit')
  assert.match(n.extractedText, /^# Commit c0ffee1: Fix login redirect/)
  assert.equal(n.sourceMetadata.commitSha, 'c0ffee1234567890')
  const noUrl = sync.normalizeCommit(repo, { ...c, html_url: undefined })
  assert.equal(noUrl.sourceUrl, 'https://github.com/acme/widgets/commit/c0ffee1234567890')
})

test('isSupportedDocPath: docs yes; code, node_modules, oversize no', () => {
  assert.equal(sync.isSupportedDocPath('README.md', 10), true)
  assert.equal(sync.isSupportedDocPath('docs/a/b.mdx', 10), true)
  assert.equal(sync.isSupportedDocPath('notes.rst', 10), true)
  assert.equal(sync.isSupportedDocPath('src/a.js', 10), false)
  assert.equal(sync.isSupportedDocPath('node_modules/x/README.md', 10), false)
  assert.equal(sync.isSupportedDocPath('a/dist/guide.md', 10), false)
  assert.equal(sync.isSupportedDocPath('README.md', 10 * 1024 * 1024), false)
  assert.equal(sync.isSupportedDocPath('src/random.txt', 10), false)
})

// ================================================================ first sync: README, docs, issues, PRs, commits

test('first sync ingests overview, README, docs, issue, PR and commit into PostgreSQL, vectors and graph', async () => {
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  const types = docsOf().map((d) => d.sourceType).sort()
  assert.deepEqual(types, ['commit', 'doc', 'issue', 'pull_request', 'readme', 'repo_info'])

  for (const d of docsOf()) {
    assert.equal(d.source, 'GITHUB')
    assert.equal(d.companyId, A)
    assert.equal(d.githubRepositoryId, repoA.id)
    assert.equal(d.cloudinaryUrl, null)
    assert.ok(d.sourceUrl.startsWith('https://github.com/acme/widgets'))
    assert.ok(d.extractedText.length > 0)
  }
  // README text came from the mocked blob; the code file and node_modules README were ignored
  assert.match(byExternal(':doc:README.md').extractedText, /Widget Team/)
  assert.ok(!docsOf().some((d) => /index\.js|node_modules/.test(d.externalId)))
  // the PR is not ingested twice via the /issues endpoint
  assert.equal(docsOf().filter((d) => /:(issue|pr):12$/.test(d.externalId)).length, 1)

  // every document was embedded and sent to graph processing, all for company A
  assert.equal(stores.s.indexed.length, 6)
  assert.equal(stores.s.graphRuns.length, 6)
  assert.ok(stores.s.indexed.every(([co]) => co === A))

  const row = repoRow()
  assert.equal(row.syncStatus, 'SUCCEEDED')
  assert.ok(row.lastSyncedAt instanceof Date)
  assert.equal(row.syncError, null)
  assert.equal(row.lastSyncStats.created, 6)
  assert.equal(row.lastSyncStats.indexed, 6)
  assert.equal(row.lastSyncStats.graphProcessed, 6)
  assert.equal(row.lastSyncStats.indexingFailed, 0)
  assert.equal(row.syncCursor.lastCommitSha, 'c0ffee1234567890')
  assert.deepEqual(row.syncCursor.pendingRepair, [])
  // the knowledge-base version advanced so cached answers are invalidated
  assert.ok(db.kb.state.advances.includes(A))
  assert.equal(db.kb.state.leases.length, 0)
})

test('the token is never sent anywhere except the Authorization header', async () => {
  await run()
  assert.ok(gh.calls.length > 5)
  assert.ok(gh.calls.every((c) => c.token === VALID_PAT && !c.search.includes(VALID_PAT)))
})

// ================================================================ duplicate prevention + incremental sync

test('a repeated sync with no changes creates no duplicates and re-indexes nothing', async () => {
  await run()
  const ids = docsOf().map((d) => d.id).sort()
  const indexedBefore = stores.s.indexed.length
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.deepEqual(docsOf().map((d) => d.id).sort(), ids) // same rows, same ids
  assert.equal(docsOf().length, 6)
  assert.equal(res.stats.created, 0)
  assert.equal(res.stats.updated, 0)
  assert.equal(stores.s.indexed.length, indexedBefore) // no duplicate chunks: nothing was re-embedded
  assert.ok(res.stats.skippedUnchanged >= 1)
  // README blob was not downloaded again (blob SHA unchanged)
  const blobCallsAfterSecond = gh.calls.filter((c) => c.path.includes('/git/blobs/sha-readme-1'))
  assert.equal(blobCallsAfterSecond.length, 1)
})

test('incremental sync: only new/changed resources are written', async () => {
  await run()
  const f = gh.repos['acme/widgets']
  f.issues.unshift({ number: 8, title: 'Typo', state: 'open', body: 'typo in docs', user: { login: 'sam' }, labels: [], created_at: '2026-11-02T09:00:00Z', updated_at: '2026-11-02T09:00:00Z', html_url: 'https://github.com/acme/widgets/issues/8', comments: 0 })
  f.tree.find((t) => t.path === 'README.md').sha = 'sha-readme-2'
  f.blobs['sha-readme-2'] = '# Widgets v2\n\nNow with more widgets.'
  f.commits.unshift({ sha: 'beef000000000001', html_url: 'https://github.com/acme/widgets/commit/beef000000000001', author: { login: 'sam' }, commit: { message: 'Docs typo', author: { name: 'Sam', date: '2026-11-02T10:00:00Z' } } })
  const indexedBefore = stores.s.indexed.length

  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.created, 2) // issue 8 + commit beef
  assert.equal(res.stats.updated, 1) // README
  assert.equal(docsOf().length, 8)
  assert.equal(stores.s.indexed.length - indexedBefore, 3)
  assert.match(byExternal(':doc:README.md').extractedText, /Widgets v2/)
  assert.equal(repoRow().syncCursor.lastCommitSha, 'beef000000000001')
  // the cursor made the commit fetch stop at the already known commit: the old one was not re-created
  assert.equal(docsOf().filter((d) => d.sourceType === 'commit').length, 2)
})

test('a concurrent writer that creates the document first (unique key) is updated, not duplicated', async () => {
  db.state.raceOnCreate = (data) => (data.externalId.endsWith(':doc:README.md') ? { ...data, extractedText: 'older text' } : null)
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(docsOf().filter((d) => d.externalId.endsWith(':doc:README.md')).length, 1)
  assert.match(byExternal(':doc:README.md').extractedText, /Widget Team/)
})

// ================================================================ deleted documentation

test('a documentation file deleted on GitHub is removed from PostgreSQL, ChromaDB and the graph', async () => {
  await run()
  const guide = byExternal(':doc:docs/guide.md')
  assert.ok(guide)
  const f = gh.repos['acme/widgets']
  f.tree = f.tree.filter((t) => t.path !== 'docs/guide.md')

  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.removed, 1)
  assert.equal(byExternal(':doc:docs/guide.md'), undefined)
  assert.ok(stores.s.vectorDeleted.some(([co, id]) => co === A && id === guide.id))
  assert.ok(stores.s.graphDeleted.some(([co, id]) => co === A && id === guide.id))
  assert.equal(repoRow().syncCursor.docBlobShas['docs/guide.md'], undefined)
  assert.ok(byExternal(':doc:README.md')) // others untouched
})

test('a truncated file tree never deletes anything (missing files are unknown, not deleted)', async () => {
  await run()
  const f = gh.repos['acme/widgets']
  f.treeTruncated = true
  f.tree = f.tree.filter((t) => t.path !== 'docs/guide.md')
  const res = await run()
  assert.equal(res.stats.removed, 0)
  assert.ok(byExternal(':doc:docs/guide.md'))
})

test('when the file tree cannot be read, nothing is deleted', async () => {
  await run()
  gh.failTree = true
  const res = await run()
  assert.equal(res.stats.removed, 0)
  assert.ok(byExternal(':doc:docs/guide.md'))
})

test('if cleanup of a removed file fails, the row is kept and the removal is retried (and reported)', async () => {
  await run()
  const guide = byExternal(':doc:docs/guide.md')
  gh.repos['acme/widgets'].tree = gh.repos['acme/widgets'].tree.filter((t) => t.path !== 'docs/guide.md')
  stores.s.failVectorDelete = (id) => id === guide.id

  const res = await run()
  assert.equal(res.status, 'PARTIAL')
  assert.equal(res.stats.removalFailed, 1)
  assert.ok(byExternal(':doc:docs/guide.md')) // still there: not silently half-deleted
  assert.match(repoRow().syncError, /could not be cleaned up/)
  assert.ok(repoRow().syncCursor.docBlobShas['docs/guide.md']) // kept so the next sync retries

  stores.s.failVectorDelete = () => false
  const again = await run()
  assert.equal(again.status, 'SUCCEEDED')
  assert.equal(byExternal(':doc:docs/guide.md'), undefined)
})

// ================================================================ failed indexing / graph processing

test('failed vector indexing is NOT reported as success: status PARTIAL, error shown, lastSyncedAt unchanged', async () => {
  stores.s.failIndexFor = (doc) => doc.externalId.endsWith(':doc:README.md')
  const res = await run()
  assert.equal(res.status, 'PARTIAL')
  assert.equal(res.stats.indexingFailed, 1)
  assert.equal(res.stats.indexed, 5)
  const row = repoRow()
  assert.equal(row.syncStatus, 'PARTIAL')
  assert.match(row.syncError, /1 document\(s\) could not be indexed/)
  assert.equal(row.lastSyncedAt, null) // "last successful sync" did not move
  assert.deepEqual(row.syncCursor.pendingRepair, [byExternal(':doc:README.md').externalId])
  assert.equal(docsOf().length, 6) // the document itself is stored
})

test('a document whose indexing failed is retried on the next sync even though GitHub content is unchanged', async () => {
  stores.s.failIndexFor = (doc) => doc.externalId.endsWith(':doc:README.md')
  await run()
  stores.s.failIndexFor = () => false
  const before = stores.s.indexed.length

  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.repaired, 1)
  assert.equal(stores.s.indexed.length - before, 1)
  assert.equal(stores.s.indexed.at(-1)[1], byExternal(':doc:README.md').id)
  assert.deepEqual(repoRow().syncCursor.pendingRepair, [])
  assert.ok(repoRow().lastSyncedAt instanceof Date)
  assert.equal(docsOf().length, 6) // repaired in place, no duplicate row
})

test('failed graph processing (NLP/Neo4j) is reported as PARTIAL, then retried on the next sync', async () => {
  stores.s.graphResult = (doc) => (doc.externalId.endsWith(':issue:7') ? { status: 'failed', code: 'NLP_SERVICE_UNAVAILABLE' } : { status: 'processed' })
  const res = await run()
  assert.equal(res.status, 'PARTIAL')
  assert.equal(res.stats.graphFailed, 1)
  assert.equal(res.stats.graphProcessed, 5)
  assert.match(repoRow().syncError, /knowledge-graph/)
  assert.equal(repoRow().lastSyncedAt, null)

  stores.s.graphResult = () => ({ status: 'processed' })
  const runsBefore = stores.s.graphRuns.length
  const again = await run()
  assert.equal(again.status, 'SUCCEEDED')
  assert.equal(stores.s.graphRuns.length - runsBefore, 1) // only the failed document was reprocessed
  assert.equal(docsOf().length, 6)
})

test('graph "skipped" (Neo4j not configured) is not a failure', async () => {
  stores.s.graphResult = () => ({ status: 'skipped', code: 'GRAPH_NOT_CONFIGURED' })
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.graphFailed, 0)
  assert.equal(res.stats.graphProcessed, 0)
})

test('a graph row left "failed" by an earlier run (graphIngestion.status) is reprocessed even when text is unchanged', async () => {
  await run()
  const issue = byExternal(':issue:7')
  db.state.graph.set(issue.id, 'failed')
  const runsBefore = stores.s.graphRuns.length
  const res = await run()
  assert.equal(res.stats.repaired, 1)
  assert.equal(stores.s.graphRuns.length - runsBefore, 1)
})

// ================================================================ GitHub-side failures

test('a token that GitHub rejects fails the sync, marks the connection INVALID and stores a safe message', async () => {
  gh.revokedTokens.add(VALID_PAT)
  const res = await run()
  assert.equal(res.status, 'FAILED')
  assert.equal(repoRow().syncStatus, 'FAILED')
  assert.ok(!repoRow().syncError.includes(VALID_PAT))
  assert.equal(db.state.connections.find((c) => c.companyId === A).status, 'INVALID')
  assert.equal(docsOf().length, 0)
})

test('rate limiting fails the sync with a readable message and keeps existing documents', async () => {
  await run()
  gh.rateLimited = true
  const res = await run()
  assert.equal(res.status, 'FAILED')
  assert.match(repoRow().syncError, /rate limit/i)
  assert.equal(docsOf().length, 6)
})

test('a disconnected company cannot sync', async () => {
  db.state.connections.find((c) => c.companyId === A).status = 'DISCONNECTED'
  db.state.connections.find((c) => c.companyId === A).encryptedAccessToken = null
  const res = await run()
  assert.equal(res.status, 'FAILED')
  assert.equal(gh.calls.length, 0)
})

// ================================================================ company isolation

test('syncing company A never reads, updates or deletes company B documents (even with the same externalId)', async () => {
  const repoB = freshRepo(B, 'acme/widgets', '4242')
  // company B already has documents, one of them with an externalId identical to what A will produce
  db.state.docs.push({ id: 'doc-b-1', companyId: B, source: 'GITHUB', externalId: `github:${repoA.id}:doc:README.md`, githubRepositoryId: repoB.id, originalName: 'B readme', fileName: 'README.md', mimeType: 'text/markdown', fileSize: 1, extractedText: 'B SECRET', sourceType: 'readme', sourceUrl: 'https://github.com/b/b' })
  db.state.docs.push({ id: 'doc-b-2', companyId: B, source: 'GITHUB', externalId: `github:${repoA.id}:doc:docs/guide.md`, githubRepositoryId: repoB.id, originalName: 'B guide', fileName: 'guide.md', mimeType: 'text/markdown', fileSize: 1, extractedText: 'B SECRET 2', sourceType: 'doc', sourceUrl: 'https://github.com/b/b' })

  await run()
  gh.repos['acme/widgets'].tree = gh.repos['acme/widgets'].tree.filter((t) => t.path !== 'docs/guide.md')
  await run() // removes A's guide

  const b1 = db.state.docs.find((d) => d.id === 'doc-b-1')
  const b2 = db.state.docs.find((d) => d.id === 'doc-b-2')
  assert.equal(b1.extractedText, 'B SECRET') // not overwritten
  assert.ok(b2) // not deleted
  assert.equal(docsOf(A).length, 5)
  assert.ok(stores.s.vectorDeleted.every(([co, id]) => co === A && id !== 'doc-b-2'))
})

test('a repository id of another company cannot be synced', async () => {
  const repoB = freshRepo(B, 'acme/other', '999')
  const res = await sync.runRepositorySync({ companyId: A, repoId: repoB.id })
  assert.equal(res, null)
  assert.equal(gh.calls.length, 0)
})

test('purgeRepositoryDocuments removes only that repository\'s documents of that company', async () => {
  await run()
  const repoB = freshRepo(B, 'acme/other', '999')
  db.state.docs.push({ id: 'doc-b-9', companyId: B, source: 'GITHUB', externalId: 'x', githubRepositoryId: repoB.id, extractedText: 't' })
  const out = await sync.purgeRepositoryDocuments(A, repoA.id)
  assert.equal(out.deleted, 6)
  assert.equal(docsOf(A).length, 0)
  assert.ok(db.state.docs.some((d) => d.id === 'doc-b-9'))
  assert.equal((await sync.purgeRepositoryDocuments(A, repoB.id)).deleted, 0) // wrong company: nothing happens
  assert.ok(db.state.docs.some((d) => d.id === 'doc-b-9'))
})

// ================================================================ stale SYNCING recovery

test('recoverStaleSyncs: an old SYNCING row with no running job becomes FAILED ("interrupted"); a fresh one is left alone', async () => {
  const stale = freshRepo(A, 'acme/stale', '1')
  const fresh = freshRepo(A, 'acme/fresh', '2')
  Object.assign(stale, { syncStatus: 'SYNCING', syncStartedAt: new Date(Date.now() - 3600_000), updatedAt: new Date(Date.now() - 3600_000) })
  Object.assign(fresh, { syncStatus: 'SYNCING', syncStartedAt: new Date(), updatedAt: new Date() })
  // the fake's updateMany bumps updatedAt, so restore the old timestamp after reading
  const n = await sync.recoverStaleSyncs({ companyId: A })
  assert.equal(n, 1)
  assert.equal(stale.syncStatus, 'FAILED')
  assert.match(stale.syncError, /interrupted/)
  assert.equal(fresh.syncStatus, 'SYNCING')
})

test('recoverStaleSyncs only touches the given company', async () => {
  const other = freshRepo(B, 'acme/otherco', '3')
  Object.assign(other, { syncStatus: 'SYNCING', updatedAt: new Date(Date.now() - 3600_000) })
  assert.equal(await sync.recoverStaleSyncs({ companyId: A }), 0)
  assert.equal(other.syncStatus, 'SYNCING')
})

test('recoverInterruptedSyncs (server start): every orphaned QUEUED/SYNCING row fails immediately, whatever its age', async () => {
  const a = freshRepo(A, 'acme/a', '4')
  const b = freshRepo(B, 'acme/b', '5')
  Object.assign(a, { syncStatus: 'SYNCING', updatedAt: new Date() })
  Object.assign(b, { syncStatus: 'QUEUED', updatedAt: new Date() })
  assert.equal(await sync.recoverInterruptedSyncs(), 2)
  assert.equal(a.syncStatus, 'FAILED')
  assert.equal(b.syncStatus, 'FAILED')
  assert.equal(repoA.syncStatus, 'IDLE')
})

test('a repository stuck in SYNCING after a restart can be synced again', async () => {
  Object.assign(repoA, { syncStatus: 'SYNCING', syncStartedAt: new Date(Date.now() - 3600_000), updatedAt: new Date(Date.now() - 3600_000) })
  const res = await sync.enqueueRepositorySync({ companyId: A, repoId: repoA.id })
  assert.equal(res.started, true)
  const finished = await sync.waitForSync(repoA.id)
  assert.equal(finished.status, 'SUCCEEDED')
  assert.equal(repoRow().syncStatus, 'SUCCEEDED')
})

test('a second sync request while one is running is refused (no parallel duplicate work)', async () => {
  const first = await sync.enqueueRepositorySync({ companyId: A, repoId: repoA.id })
  assert.equal(first.started, true)
  const second = await sync.enqueueRepositorySync({ companyId: A, repoId: repoA.id })
  assert.deepEqual(second, { started: false, reason: 'ALREADY_SYNCING' })
  await sync.waitForSync(repoA.id)
  assert.equal(docsOf().length, 6)
})

test('enqueue for a repository of another company -> NOT_FOUND', async () => {
  const repoB = freshRepo(B, 'acme/b2', '6')
  const res = await sync.enqueueRepositorySync({ companyId: A, repoId: repoB.id })
  assert.deepEqual(res, { started: false, reason: 'NOT_FOUND' })
})

// ================================================================ deleted issues / pull requests
//
// GitHub answers GET /issues/:number with 410 Gone for an issue that was deleted (the repository itself stays readable).
// 404 is NOT proof of deletion (it also means "no access" / "transferred away"), so it never removes anything.
// A deleted resource must disappear from PostgreSQL (the gate every answer, search and graph read passes), ChromaDB and Neo4j.

const issueFixture = (n, extra = {}) => ({
  number: n, title: `Issue ${n}`, state: 'open', body: `Body of issue ${n}`, user: { login: 'sam' }, labels: [],
  created_at: '2026-10-25T09:00:00Z', updated_at: '2026-10-25T09:00:00Z', html_url: `https://github.com/acme/widgets/issues/${n}`, comments: 0, ...extra,
})
const fx = () => gh.repos['acme/widgets']
const singleIssueCalls = () => gh.calls.filter((c) => /\/issues\/\d+$/.test(c.path))

test('a deleted issue (410 Gone) is removed from PostgreSQL, ChromaDB and the graph; other resources stay', async () => {
  fx().issues.push(issueFixture(8))
  await run()
  const gone = byExternal(':issue:8')
  assert.ok(gone)
  fx().issues = fx().issues.filter((i) => i.number !== 8)
  fx().deletedIssues = [8]

  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.deletedUpstream, 1)
  assert.equal(byExternal(':issue:8'), undefined)
  assert.ok(stores.s.vectorDeleted.some(([co, id]) => co === A && id === gone.id))
  assert.ok(stores.s.graphDeleted.some(([co, id]) => co === A && id === gone.id))
  assert.ok(byExternal(':issue:7') && byExternal(':pr:12') && byExternal(':doc:README.md') && byExternal(':commit:c0ffee1234567890'))
  assert.equal(docsOf().length, 6)
  assert.ok(db.kb.state.advances.includes(A)) // cached answers of the company are invalidated
})

test('a deleted pull request (410 Gone) is removed the same way', async () => {
  await run()
  const pr = byExternal(':pr:12')
  fx().prs = []
  fx().deletedIssues = [12]
  const res = await run()
  assert.equal(res.stats.deletedUpstream, 1)
  assert.equal(byExternal(':pr:12'), undefined)
  assert.ok(stores.s.vectorDeleted.some(([, id]) => id === pr.id))
})

test('a 404 is not proof of deletion: nothing is removed (no access / transferred away)', async () => {
  await run()
  fx().issues = [] // not listed any more, so it IS looked up, and the lookup answers 404
  fx().hiddenIssues = [7]
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.deletedUpstream, 0)
  assert.ok(byExternal(':issue:7'))
  assert.equal(stores.s.vectorDeleted.length, 0)
})

test('a failing lookup (rate limit / server error) deletes nothing, does not fail the sync and is reported as incomplete', async () => {
  await run()
  fx().issues = [] // a deleted issue is no longer listed by GitHub
  fx().deletedIssues = [7]
  gh.issueLookupStatus = 500
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.deletedUpstream, 0)
  assert.equal(res.stats.deleteCheckIncomplete, true)
  assert.ok(byExternal(':issue:7')) // unknown is never "deleted"

  gh.issueLookupStatus = null // next sync checks again and now finds the deletion
  const again = await run()
  assert.equal(again.stats.deletedUpstream, 1)
  assert.equal(byExternal(':issue:7'), undefined)
})

test('a repository with Issues switched off never has its issues or PRs removed (GitHub answers 410 for every number)', async () => {
  await run()
  fx().hasIssues = false
  const res = await run()
  assert.equal(res.status, 'SUCCEEDED')
  assert.equal(res.stats.deletedUpstream, 0)
  assert.equal(singleIssueCalls().length, 0)
  assert.ok(byExternal(':issue:7') && byExternal(':pr:12'))
})

test('resources fetched in this very sync are not looked up again (they obviously exist)', async () => {
  await run()
  fx().issues[0].updated_at = '2026-11-03T09:00:00Z' // issue 7 changed: it is in the list this time
  gh.calls.length = 0
  await run()
  assert.ok(!singleIssueCalls().some((c) => c.path.endsWith('/issues/7')))
  assert.ok(singleIssueCalls().some((c) => c.path.endsWith('/issues/12'))) // the untouched PR is verified
})

test('commits are intentionally never removed or looked up (force-pushed commits stay addressable on GitHub)', async () => {
  await run()
  fx().commits = []
  gh.calls.length = 0
  const res = await run()
  assert.equal(res.stats.deletedUpstream, 0)
  assert.ok(byExternal(':commit:c0ffee1234567890'))
  assert.ok(!gh.calls.some((c) => /\/commits\/[0-9a-f]+$/.test(c.path)))
})

test('deleting an issue never touches another company\'s document, even with an identical externalId', async () => {
  await run()
  const mine = byExternal(':issue:7')
  db.state.docs.push({ ...mine, companyId: B }) // same id AND externalId: only the companyId filter keeps it apart
  fx().issues = []
  fx().deletedIssues = [7]
  await run()
  assert.equal(byExternal(':issue:7'), undefined)
  assert.ok(db.state.docs.some((d) => d.companyId === B && d.id === mine.id))
  assert.ok(stores.s.vectorDeleted.every(([co]) => co === A))
  assert.ok(stores.s.graphDeleted.every(([co]) => co === A))
})

test('the document disappears from PostgreSQL FIRST: if ChromaDB cleanup fails it is already hidden, reported PARTIAL and retried', async () => {
  await run()
  const issue = byExternal(':issue:7')
  fx().issues = []
  fx().deletedIssues = [7]
  stores.s.failVectorDelete = (id) => id === issue.id

  const res = await run()
  assert.equal(res.status, 'PARTIAL')
  assert.equal(res.stats.deletedUpstream, 1)
  assert.equal(res.stats.deleteCleanupFailed, 1)
  assert.equal(byExternal(':issue:7'), undefined) // hidden from answers, search and the graph overview right away
  assert.match(repoRow().syncError, /deleted on GitHub/)
  assert.deepEqual(repoRow().syncCursor.pendingCleanup, [issue.id])

  stores.s.failVectorDelete = () => false
  const again = await run()
  assert.equal(again.status, 'SUCCEEDED')
  assert.deepEqual(repoRow().syncCursor.pendingCleanup, [])
  assert.ok(stores.s.vectorDeleted.some(([co, id]) => co === A && id === issue.id))
  assert.ok(stores.s.graphDeleted.some(([co, id]) => co === A && id === issue.id))
})

test('GITHUB_MAX_DELETE_CHECKS bounds the lookups per sync and rotates, so every stored resource is eventually checked', async () => {
  fx().issues.push(issueFixture(8), issueFixture(9))
  await run() // stores issues 7, 8, 9 and PR 12
  fx().issues = fx().issues.filter((i) => i.number !== 9)
  fx().deletedIssues = [9]
  process.env.GITHUB_MAX_DELETE_CHECKS = '2'
  try {
    let removed = 0
    let checked = 0
    for (let i = 0; i < 3 && !removed; i += 1) {
      gh.calls.length = 0
      const res = await run()
      removed += res.stats.deletedUpstream
      checked += singleIssueCalls().length
      assert.ok(singleIssueCalls().length <= 2)
    }
    assert.equal(removed, 1)
    assert.equal(byExternal(':issue:9'), undefined)
    assert.ok(checked <= 6)
  } finally {
    delete process.env.GITHUB_MAX_DELETE_CHECKS
  }
})

test('GITHUB_MAX_DELETE_CHECKS=0 switches deletion detection off', async () => {
  await run()
  fx().issues = []
  fx().deletedIssues = [7]
  process.env.GITHUB_MAX_DELETE_CHECKS = '0'
  try {
    gh.calls.length = 0
    const res = await run()
    assert.equal(res.stats.deletedUpstream, 0)
    assert.equal(singleIssueCalls().length, 0)
    assert.ok(byExternal(':issue:7'))
  } finally {
    delete process.env.GITHUB_MAX_DELETE_CHECKS
  }
})

// ================================================================ interrupted synchronization: data recovery
//
// A process that dies in the middle of a sync leaves PostgreSQL ahead of ChromaDB / Neo4j: the document row is written, its
// vectors / graph facts are not (yet). The next sync must finish that work, not skip the document as "unchanged".

function crashOnGraphFor(suffix) {
  const done = new Set() // documents whose graph processing really completed
  let armed = true
  stores.s.graphResult = (doc) => {
    if (armed && doc.externalId.endsWith(suffix)) throw new Error('simulated process crash')
    done.add(doc.id)
    return { status: 'processed' }
  }
  return { done, disarm: () => { armed = false } }
}

test('interrupted sync: the document written just before the crash is fully processed by the next sync (not skipped as unchanged)', async () => {
  const crash = crashOnGraphFor(':doc:docs/guide.md')
  const first = await run()
  assert.equal(first.status, 'FAILED')
  const guide = byExternal(':doc:docs/guide.md')
  assert.ok(guide) // written to PostgreSQL before the crash
  assert.ok(!crash.done.has(guide.id)) // ...but never reached the graph
  assert.equal(repoRow().syncStatus, 'FAILED')

  crash.disarm()
  stores.s.indexed.length = 0
  const second = await run()
  assert.equal(second.status, 'SUCCEEDED')
  assert.ok(crash.done.has(guide.id), 'the interrupted document must be graph-processed by the next sync')
  assert.ok(stores.s.indexed.some(([, id]) => id === guide.id), 'and re-embedded')
  assert.equal(docsOf().length, 6)
  assert.equal(new Set(docsOf().map((d) => d.externalId)).size, 6) // no duplicate rows
  for (const d of docsOf()) assert.ok(crash.done.has(d.id), `${d.externalId} must end up graph-processed`)
})

test('interrupted sync: a changed document whose row was updated before the crash is re-processed with its NEW text', async () => {
  await run()
  fx().tree.find((t) => t.path === 'README.md').sha = 'sha-readme-2'
  fx().blobs['sha-readme-2'] = '# Widgets v2\n\nNow with more widgets.'
  const crash = crashOnGraphFor(':doc:README.md')
  const first = await run()
  assert.equal(first.status, 'FAILED')
  assert.match(byExternal(':doc:README.md').extractedText, /Widgets v2/) // new text already stored

  crash.disarm()
  const second = await run()
  assert.equal(second.status, 'SUCCEEDED')
  assert.ok(crash.done.has(byExternal(':doc:README.md').id))
})

test('after an interrupted sync has been recovered, the following sync does no work at all', async () => {
  const crash = crashOnGraphFor(':doc:docs/guide.md')
  await run()
  crash.disarm()
  await run()
  stores.s.indexed.length = 0
  stores.s.graphRuns.length = 0
  stores.s.vectorDeleted.length = 0
  const third = await run()
  assert.equal(third.status, 'SUCCEEDED')
  assert.equal(third.stats.created + third.stats.updated + third.stats.repaired, 0)
  assert.equal(stores.s.indexed.length, 0)
  assert.equal(stores.s.graphRuns.length, 0)
  assert.deepEqual(repoRow().syncCursor.pendingRepair, [])
})

test('a repository left SYNCING by a crash is failed on restart, then a new sync completes the interrupted work', async () => {
  const crash = crashOnGraphFor(':issue:7')
  await run()
  Object.assign(repoRow(), { syncStatus: 'SYNCING', updatedAt: new Date() }) // what a hard kill leaves behind
  assert.equal(await sync.recoverInterruptedSyncs(), 1)
  assert.match(repoRow().syncError, /interrupted/)

  crash.disarm()
  const started = await sync.enqueueRepositorySync({ companyId: A, repoId: repoA.id })
  assert.equal(started.started, true)
  const res = await sync.waitForSync(repoA.id)
  assert.equal(res.status, 'SUCCEEDED')
  assert.ok(crash.done.has(byExternal(':issue:7').id))
})

// ================================================================ duplicate prevention (what Node can prove)

test('re-indexing always targets the SAME document id (ChromaDB/Neo4j replace by company+document), and never creates a second row', async () => {
  await run()
  const readme = byExternal(':doc:README.md')
  fx().tree.find((t) => t.path === 'README.md').sha = 'sha-readme-3'
  fx().blobs['sha-readme-3'] = '# Widgets v3'
  await run()
  stores.s.failIndexFor = (doc) => doc.externalId.endsWith(':doc:README.md')
  fx().blobs['sha-readme-3'] = '# Widgets v3 changed again'
  await run()
  stores.s.failIndexFor = () => false
  await run()
  const ids = new Set(stores.s.indexed.filter(([, , text]) => /Widgets v3/.test(text)).map(([, id]) => id))
  assert.deepEqual([...ids], [readme.id])
  assert.equal(docsOf().filter((d) => d.externalId.endsWith(':doc:README.md')).length, 1)
  assert.equal(byExternal(':doc:README.md').id, readme.id)
})
