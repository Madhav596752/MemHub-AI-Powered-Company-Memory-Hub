// Crash-point exploration of GitHub synchronization.
//
// The question: "if the server process dies at ANY point of a sync, does the next sync leave PostgreSQL, ChromaDB and Neo4j
// consistent with each other, with no duplicates, no orphans and no document skipped as 'unchanged'?"
//
// Method (deterministic, no timing):
//   1. Every PostgreSQL call, every ChromaDB step (delete-old-chunks, THEN add - exactly like embedding-service/app.py), every
//      Neo4j commit, every graph-status write and every GitHub request is one numbered OPERATION.
//   2. A crash-free run counts the operations (N). Then, for EVERY k in 1..N: run the sync again in a fresh world and let the
//      process "die" right before operation k. After death EVERY later operation throws too, so nothing a dead process could not
//      have done is done (this includes the sync's own "mark FAILED" bookkeeping: the row stays SYNCING, as after a real kill).
//   3. "Restart": recoverInterruptedSyncs(), then the normal enqueue path until the repository is SUCCEEDED.
//   4. The recovered world must contain exactly what a crash-free run produces, ChromaDB and Neo4j must hold exactly what the
//      PostgreSQL documents imply, and one more sync must do no work at all.
//
// What this does NOT prove: the behaviour of the real PostgreSQL / ChromaDB / Neo4j servers (see the integration tests for that).
// The stand-ins here copy their documented semantics: unique (companyId, source, externalId); chunk ids
// "<companyId>:<documentId>:<chunkIndex>" replaced by delete-then-add; graph facts replaced in ONE transaction.
import test, { mock, after } from 'node:test'
import assert from 'node:assert/strict'
import { ENCRYPTION_KEY, FakeGitHub, VALID_PAT, makeFakeDb } from '../test-helpers/githubWorld.js'
import { makeRepoFixture } from '../test-helpers/githubWorld.js'
import { chunkDocument } from './chunker.js'

process.env.GITHUB_TOKEN_ENCRYPTION_KEY = ENCRYPTION_KEY
delete process.env.REDIS_URL
delete process.env.GITHUB_MAX_DELETE_CHECKS

// ---------------------------------------------------------------- the "process": numbered operations + death
class ProcessDeath extends Error {}
const proc = { ops: 0, crashAt: Infinity, failAt: Infinity, dead: false, crashLabel: null }

// A transient failure (the process stays alive): the operation throws once, with the error code the real client would give.
function transientFailure(label) {
  const err = new Error(`simulated transient failure of ${label}`)
  if (label.startsWith('chroma.')) err.code = 'VECTOR_STORE_FAILED'
  else if (label.startsWith('neo4j.')) err.code = 'GRAPH_UNAVAILABLE'
  return err
}

function tick(label) {
  if (proc.dead) throw new ProcessDeath(`process is dead (${label})`)
  proc.ops += 1
  if (proc.ops === proc.crashAt) {
    proc.dead = true
    proc.crashLabel = label
    throw new ProcessDeath(`simulated process death before ${label}`)
  }
  if (proc.ops === proc.failAt) {
    proc.crashLabel = label
    throw transientFailure(label)
  }
}

const db = makeFakeDb()
const A = 'company-A'

// every Prisma call is an operation
const prisma = {}
for (const [model, methods] of Object.entries(db.prisma)) {
  prisma[model] = {}
  for (const [name, fn] of Object.entries(methods)) {
    prisma[model][name] = async (...args) => {
      tick(`pg.${model}.${name}`)
      return fn(...args)
    }
  }
}

// ---------------------------------------------------------------- stateful ChromaDB / Neo4j stand-ins
const world = { vec: new Map(), graph: new Map(), indexCalls: 0, graphCalls: 0 }
const chunkId = (doc, i) => `${doc.companyId}:${doc.id}:${i}`

const vector = {
  RagError: class RagError extends Error {},
  MAX_SEARCH_LIMIT: 20,
  searchChunks: async () => [],
  indexDocument: async (doc) => {
    const chunks = chunkDocument(doc)
    world.indexCalls += 1
    tick('chroma.delete-old-chunks')
    for (const id of [...world.vec.keys()]) if (id.startsWith(`${doc.companyId}:${doc.id}:`)) world.vec.delete(id)
    tick('chroma.add')
    for (const c of chunks) if (!world.vec.has(chunkId(doc, c.chunkIndex))) world.vec.set(chunkId(doc, c.chunkIndex), c.text)
    return chunks.length
  },
  deleteDocumentChunks: async (companyId, documentId) => {
    tick('chroma.delete')
    for (const id of [...world.vec.keys()]) if (id.startsWith(`${companyId}:${documentId}:`)) world.vec.delete(id)
  },
}
// Like the real processDocumentGraph: never throws, stores its outcome in PostgreSQL (GraphIngestion).
const graphIngest = {
  processDocumentGraph: async (doc) => {
    world.graphCalls += 1
    let result
    try {
      tick('neo4j.replace-document-graph')
      world.graph.set(`${doc.companyId}:${doc.id}`, doc.extractedText)
      result = { status: 'processed' }
    } catch {
      result = { status: 'failed', code: 'GRAPH_UNAVAILABLE' }
    }
    try {
      tick('pg.graphIngestion.upsert')
      db.state.graph.set(doc.id, result.status)
    } catch { /* recordStatus() swallows this too */ }
    return result
  },
}
const graphStore = {
  deleteDocumentGraph: async (companyId, documentId) => {
    tick('neo4j.delete-document-graph')
    world.graph.delete(`${companyId}:${documentId}`)
    return { skipped: false }
  },
  getEntityDetail: async () => null,
  getGraphOverview: async () => ({ nodes: [], edges: [], stats: {}, truncated: false }),
}

mock.module('../prisma.js', { defaultExport: prisma })
mock.module('./vectorStore.js', { namedExports: vector })
mock.module('./graphIngest.js', { namedExports: graphIngest })
mock.module('./graphStore.js', { namedExports: graphStore })

const gh = new FakeGitHub()
gh.install()
const rawFetch = globalThis.fetch
globalThis.fetch = (url, init) => { tick('github.request'); return rawFetch(url, init) }
after(() => { globalThis.fetch = rawFetch; gh.uninstall() })

const { encryptToken } = await import('./tokenCrypto.js')
const sync = await import('./githubSync.js')

// ---------------------------------------------------------------- scenarios
const LONG_README_V1 = `# Widgets\n\n${Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: widgets are produced by the Widget Team and deployed every Friday.`).join('\n\n')}`
const SHORT_README_V2 = '# Widgets v2\n\nShort now.'

const issue = (n, extra = {}) => ({
  number: n, title: `Issue ${n}`, state: 'open', body: `Body of issue ${n}`, user: { login: 'sam' }, labels: [],
  created_at: '2026-10-19T09:00:00Z', updated_at: '2026-10-19T09:00:00Z', html_url: `https://github.com/acme/widgets/issues/${n}`, comments: 0, ...extra,
})

function seedUpstream() {
  const repo = makeRepoFixture()
  repo.blobs['sha-readme-1'] = LONG_README_V1 // several chunks: a later shrink must not leave stale chunks behind
  repo.tree.find((t) => t.path === 'README.md').size = LONG_README_V1.length
  repo.issues.push(issue(9)) // will be deleted on GitHub in the incremental scenario
  gh.repos = { 'acme/widgets': repo }
  return repo
}

// What happens on GitHub between the first and the second sync: a changed README (shorter), a deleted documentation file,
// an updated issue, a new issue, a deleted issue (410), an updated pull request and a new commit.
function changeUpstream(repo) {
  repo.tree.find((t) => t.path === 'README.md').sha = 'sha-readme-2'
  repo.blobs['sha-readme-2'] = SHORT_README_V2
  repo.tree = repo.tree.filter((t) => t.path !== 'docs/guide.md')
  repo.issues = repo.issues.filter((i) => i.number !== 9)
  repo.deletedIssues = [9]
  repo.issues.find((i) => i.number === 7).title = 'Login fails (reproduced)'
  repo.issues.find((i) => i.number === 7).updated_at = '2026-11-02T09:00:00Z'
  repo.issues.push(issue(10, { created_at: '2026-11-02T10:00:00Z', updated_at: '2026-11-02T10:00:00Z' }))
  repo.prs[0].body = 'Fixes #7. Also touches the redirect.'
  repo.prs[0].updated_at = '2026-11-02T11:00:00Z'
  repo.commits.unshift({
    sha: 'beef000000000001', html_url: 'https://github.com/acme/widgets/commit/beef000000000001', author: { login: 'omar' },
    commit: { message: 'Follow-up to login fix', author: { name: 'Omar', date: '2026-11-02T12:00:00Z' } },
  })
}

let repoRow
function resetWorld() {
  db.state.connections.length = 0
  db.state.repos.length = 0
  db.state.docs.length = 0
  db.state.graph.clear()
  db.state.raceOnCreate = null
  db.state.seq = 0
  db.kb.state.leases.length = 0
  world.vec.clear()
  world.graph.clear()
  world.indexCalls = 0
  world.graphCalls = 0
  Object.assign(proc, { ops: 0, crashAt: Infinity, failAt: Infinity, dead: false, crashLabel: null })
  gh.calls.length = 0
  gh.rateLimited = false
  gh.failTree = false
  db.state.connections.push({ id: `conn-${A}`, companyId: A, status: 'CONNECTED', encryptedAccessToken: encryptToken(VALID_PAT) })
  repoRow = {
    id: '00000000-0000-4000-8000-000000000100', companyId: A, connectionId: null, githubRepoId: '4242', name: 'widgets', owner: 'acme',
    fullName: 'acme/widgets', repoUrl: 'https://github.com/acme/widgets', description: null, defaultBranch: 'main', isPrivate: false,
    syncStatus: 'IDLE', syncError: null, syncStartedAt: null, lastSyncedAt: null, lastSyncStats: null, syncCursor: null,
    createdAt: new Date(), updatedAt: new Date(),
  }
  db.state.repos.push(repoRow)
}

// "Sync now": the PRODUCTION path (claim the row, run the background job). Used for the sync that gets interrupted AND for the retries.
const runViaQueue = async () => {
  const started = await sync.enqueueRepositorySync({ companyId: A, repoId: repoRow.id, triggeredByUserId: 'user-1' })
  assert.equal(started.started, true, `"Sync now" was refused (${started.reason}); repository status is ${repoRow.syncStatus}: ${repoRow.syncError}`)
  return sync.waitForSync(repoRow.id)
}
// The interrupted / failing sync. A dead process reports nothing, so any rejection here is simply swallowed.
const runInterrupted = async () => {
  try {
    await sync.enqueueRepositorySync({ companyId: A, repoId: repoRow.id, triggeredByUserId: 'user-1' })
    return await sync.waitForSync(repoRow.id)
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- invariants
const githubDocs = () => db.state.docs.filter((d) => d.companyId === A && d.source === 'GITHUB')
const sortedEntries = (map) => [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

function pgView() {
  return sortedEntries(new Map(githubDocs().map((d) => [d.externalId, d.extractedText])))
}

function assertStoresMatchPostgres(label) {
  const docs = githubDocs()
  // PostgreSQL: one row per (company, source, externalId)
  assert.equal(new Set(docs.map((d) => d.externalId)).size, docs.length, `${label}: duplicate PostgreSQL rows`)

  // ChromaDB: exactly the chunks of the CURRENT text of every PostgreSQL document: nothing missing, nothing stale, nothing orphaned
  const expectedChunks = new Map()
  for (const d of docs) for (const c of chunkDocument(d)) expectedChunks.set(chunkId(d, c.chunkIndex), c.text)
  assert.deepEqual(sortedEntries(world.vec), sortedEntries(expectedChunks), `${label}: ChromaDB differs from what PostgreSQL implies`)

  // Neo4j: exactly one graph contribution per PostgreSQL document, built from its CURRENT text
  const expectedGraph = new Map(docs.map((d) => [`${d.companyId}:${d.id}`, d.extractedText]))
  assert.deepEqual(sortedEntries(world.graph), sortedEntries(expectedGraph), `${label}: Neo4j differs from what PostgreSQL implies`)

  // GraphIngestion status of every document
  // (A missing row is tolerated: recordStatus() deliberately swallows a failed status write because the graph itself is correct.
  // Only a row saying 'failed' / anything else would be wrong, as it would make the document look broken.)
  for (const d of docs) assert.ok(['processed', undefined].includes(db.state.graph.get(d.id)), `${label}: ${d.externalId} graph status is ${db.state.graph.get(d.id)}`)
}

async function recoverAndSettle(label) {
  proc.dead = false
  proc.crashAt = Infinity
  await sync.recoverInterruptedSyncs()
  const rounds = []
  for (let i = 0; i < 3; i += 1) {
    const res = await runViaQueue()
    rounds.push(res.status)
    if (res.status === 'SUCCEEDED') return rounds
  }
  assert.fail(`${label}: not SUCCEEDED after ${rounds.length} recovery syncs (${rounds.join(', ')}): ${repoRow.syncError}`)
}

// The process is ALIVE (no restart, no recoverInterruptedSyncs): the user simply clicks "Sync now" again.
async function retryUntilSucceeded(label) {
  proc.failAt = Infinity
  const rounds = []
  for (let i = 0; i < 3; i += 1) {
    const res = await runViaQueue()
    rounds.push(res.status)
    if (res.status === 'SUCCEEDED') return rounds
  }
  assert.fail(`${label}: not SUCCEEDED after ${rounds.length} retries (${rounds.join(', ')}): ${repoRow.syncError}`)
}

async function assertNothingLeftToDo(label) {
  const before = { index: world.indexCalls, graph: world.graphCalls }
  const res = await runViaQueue()
  assert.equal(res.status, 'SUCCEEDED', `${label}: follow-up sync`)
  assert.equal(res.stats.created + res.stats.updated + res.stats.repaired + res.stats.removed + res.stats.deletedUpstream, 0, `${label}: follow-up sync must do no work`)
  assert.equal(world.indexCalls - before.index, 0, `${label}: follow-up sync re-indexed something`)
  assert.equal(world.graphCalls - before.graph, 0, `${label}: follow-up sync re-processed a graph`)
  assert.deepEqual(repoRow.syncCursor.pendingRepair, [])
  assert.deepEqual(repoRow.syncCursor.pendingCleanup, [])
}

// ---------------------------------------------------------------- the two scenarios
const SCENARIOS = {
  'first sync of a repository': {
    prepare: () => seedUpstream(),
    interrupted: () => runInterrupted(),
  },
  'incremental sync (changed README, deleted file, updated + new + deleted issue, updated PR, new commit)': {
    prepare: async () => {
      const repo = seedUpstream()
      const first = await runViaQueue()
      assert.equal(first.status, 'SUCCEEDED')
      changeUpstream(repo)
    },
    interrupted: () => runInterrupted(),
  },
}

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  // Reference: the same scenario without any crash. Its outcome is what every recovered world must equal.
  const reference = {}

  test(`${name}: crash-free reference run (counts the operations)`, async () => {
    resetWorld()
    await scenario.prepare()
    proc.ops = 0
    const res = await scenario.interrupted()
    assert.equal(res.status, 'SUCCEEDED')
    reference.operations = proc.ops
    reference.pg = pgView()
    reference.docs = githubDocs().length
    assertStoresMatchPostgres('reference')
    assert.ok(reference.operations > 40, `expected a realistic number of operations, got ${reference.operations}`)
    assert.ok(reference.docs >= 6)
    console.log(`# crash-free reference: ${reference.operations} operations, ${reference.docs} documents`)
  })

  test(`${name}: a process death before EACH operation is fully recovered by the next syncs`, async () => {
    assert.ok(reference.operations, 'the reference run must have executed')
    const failures = []
    const recoveryRounds = new Map() // how many syncs recovery needed -> count
    for (let k = 1; k <= reference.operations + 1; k += 1) {
      resetWorld()
      await scenario.prepare()
      Object.assign(proc, { ops: 0, crashAt: k, dead: false })
      await scenario.interrupted()
      const label = `${name} | death #${k}${proc.crashLabel ? ` before ${proc.crashLabel}` : ' (no crash reached)'}`
      try {
        const rounds = await recoverAndSettle(label)
        recoveryRounds.set(rounds.length, (recoveryRounds.get(rounds.length) || 0) + 1)
        assert.deepEqual(pgView(), reference.pg, `${label}: PostgreSQL differs from the crash-free outcome`)
        assertStoresMatchPostgres(label)
        await assertNothingLeftToDo(label)
      } catch (err) {
        failures.push(`${label}\n    ${String(err.message).split('\n')[0]}`)
      }
    }
    console.log(`# ${name}: ${reference.operations + 1} crash points checked, recovery syncs needed -> ${JSON.stringify(Object.fromEntries(recoveryRounds))}`)
    assert.equal(failures.length, 0, `${failures.length} crash point(s) are NOT recovered:\n  - ${failures.slice(0, 12).join('\n  - ')}`)
  })

  test(`${name}: a transient failure of EACH operation (process stays alive) is retried by "Sync now" and converges`, async () => {
    assert.ok(reference.operations, 'the reference run must have executed')
    const failures = []
    const retries = new Map() // how many syncs after the failing one were needed -> count
    for (let k = 1; k <= reference.operations; k += 1) {
      resetWorld()
      await scenario.prepare()
      Object.assign(proc, { ops: 0, failAt: k })
      await runInterrupted()
      const failedAt = proc.crashLabel
      const label = `${name} | failure #${k} of ${failedAt}`
      try {
        // Whatever the failure was, the repository must not stay "syncing" with no job behind it.
        assert.notEqual(repoRow.syncStatus, 'SYNCING', `${label}: the repository is stuck in SYNCING although no job runs`)
        const rounds = await retryUntilSucceeded(label)
        retries.set(rounds.length, (retries.get(rounds.length) || 0) + 1)
        assert.deepEqual(pgView(), reference.pg, `${label}: PostgreSQL differs from the failure-free outcome`)
        assertStoresMatchPostgres(label)
        await assertNothingLeftToDo(label)
      } catch (err) {
        failures.push(`${label}\n    ${String(err.message).split('\n')[0]}`)
      }
    }
    console.log(`# ${name}: ${reference.operations} transient failures checked, retries needed -> ${JSON.stringify(Object.fromEntries(retries))}`)
    assert.equal(failures.length, 0, `${failures.length} transient failure(s) are NOT recovered by a retry:\n  - ${failures.slice(0, 12).join('\n  - ')}`)
  })
}
