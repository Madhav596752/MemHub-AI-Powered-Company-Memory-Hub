// /api/github routes through the REAL Express router, REAL JWT + permission middleware and REAL githubSync/githubClient,
// with a mocked GitHub API, an in-memory PostgreSQL stand-in and spies for ChromaDB / Neo4j.
// Covers: authentication, ADMIN-only access (MEMBER -> 403), invalid PAT, token never exposed, repository connection,
// company isolation and the manual-sync flow. No GitHub credentials are used.
import test, { mock, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import jwt from 'jsonwebtoken'
import { ENCRYPTION_KEY, FakeGitHub, OTHER_PAT, VALID_PAT, makeFakeDb, makeRepoFixture, makeStores } from '../test-helpers/githubWorld.js'

process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = ENCRYPTION_KEY
delete process.env.REDIS_URL

const db = makeFakeDb()
const stores = makeStores()
mock.module('../prisma.js', { defaultExport: db.prisma })
mock.module('../utils/vectorStore.js', { namedExports: stores.vector })
mock.module('../utils/graphIngest.js', { namedExports: stores.graphIngest })
mock.module('../utils/graphStore.js', { namedExports: stores.graphStore })

const gh = new FakeGitHub()
// a second repository that only company B's token (OTHER_PAT) is meant to use
gh.addRepo(makeRepoFixture('acme/other', 777))

const { default: express } = await import('express')
const { default: githubRouter } = await import('./github.js')
const { waitForSync } = await import('../utils/githubSync.js')
const { decryptToken } = await import('../utils/tokenCrypto.js')

const app = express()
app.use(express.json())
app.use('/api/github', githubRouter)
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
const base = `http://127.0.0.1:${server.address().port}`
const realFetch = globalThis.fetch // captured BEFORE the GitHub fake is installed: used to call our own server
gh.install()
after(() => { gh.uninstall(); server.closeAllConnections?.(); server.close() })

const CA = 'company-A'
const CB = 'company-B'
const tok = (userId, companyId, role) => jwt.sign({ userId, companyId, role }, process.env.JWT_ACCESS_SECRET, { algorithm: 'HS256' })
const adminA = tok('admin-a', CA, 'ADMIN')
const memberA = tok('member-a', CA, 'MEMBER')
const adminB = tok('admin-b', CB, 'ADMIN')
const memberB = tok('member-b', CB, 'MEMBER')

async function call(method, path, token, body) {
  const res = await realFetch(`${base}/api/github${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, text, body: text ? JSON.parse(text) : null }
}

beforeEach(() => {
  db.state.users.length = 0
  db.state.users.push(
    { id: 'admin-a', companyId: CA, role: 'ADMIN' },
    { id: 'member-a', companyId: CA, role: 'MEMBER' },
    { id: 'admin-b', companyId: CB, role: 'ADMIN' },
    { id: 'member-b', companyId: CB, role: 'MEMBER' },
  )
  db.state.connections.length = 0
  db.state.repos.length = 0
  db.state.docs.length = 0
  db.state.graph.clear()
  db.kb.state.leases.length = 0
  Object.assign(stores.s, { indexed: [], vectorDeleted: [], graphDeleted: [], graphRuns: [] })
  stores.s.failIndexFor = () => false
  stores.s.graphResult = () => ({ status: 'processed' })
  gh.rateLimited = false
  gh.calls.length = 0
  gh.revokedTokens.clear()
  process.env.GITHUB_TOKEN_ENCRYPTION_KEY = ENCRYPTION_KEY
})

const connectA = () => call('POST', '/connect', adminA, { token: VALID_PAT })
const connectB = () => call('POST', '/connect', adminB, { token: OTHER_PAT })

// ---------------------------------------------------------------- authentication + authorization

const ENDPOINTS = [
  ['POST', '/connect', { token: VALID_PAT }],
  ['GET', '/connection'],
  ['DELETE', '/disconnect'],
  ['GET', '/available-repositories'],
  ['GET', '/repositories'],
  ['POST', '/repositories', { repository: 'acme/widgets' }],
  ['DELETE', '/repositories/00000000-0000-4000-8000-000000000001'],
  ['POST', '/repositories/00000000-0000-4000-8000-000000000001/sync'],
  ['GET', '/repositories/00000000-0000-4000-8000-000000000001/sync-status'],
]

test('every endpoint requires authentication (401)', async () => {
  for (const [m, p, b] of ENDPOINTS) {
    const r = await call(m, p, null, b)
    assert.equal(r.status, 401, `${m} ${p}`)
  }
  assert.equal((await call('GET', '/connection', 'garbage.token.value')).status, 401)
})

test('MEMBER authorization: every endpoint answers 403 and nothing happens', async () => {
  for (const [m, p, b] of ENDPOINTS) {
    const r = await call(m, p, memberA, b)
    assert.equal(r.status, 403, `${m} ${p}`)
  }
  assert.equal(db.state.connections.length, 0) // a member could not connect GitHub
  assert.equal(gh.calls.length, 0) // and never caused a GitHub call
})

test('a stale ADMIN token is refused: demoted users (403) and removed users (401) lose access immediately', async () => {
  db.state.users.find((u) => u.id === 'admin-a').role = 'MEMBER' // demoted after the JWT was issued
  assert.equal((await call('GET', '/connection', adminA)).status, 403)
  db.state.users.length = 0 // removed from the company
  assert.equal((await call('GET', '/connection', adminA)).status, 401)
  assert.equal((await call('POST', '/connect', adminA, { token: VALID_PAT })).status, 401)
  assert.equal(db.state.connections.length, 0)
})

test('a token whose company no longer matches the database is refused', async () => {
  const forged = tok('admin-a', CB, 'ADMIN') // claims company B, but the user belongs to A
  assert.equal((await call('GET', '/repositories', forged)).status, 403)
})

test('a MEMBER cannot sync or remove an existing repository of the company', async () => {
  await connectA()
  const added = await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  const id = added.body.repository.id
  assert.equal((await call('POST', `/repositories/${id}/sync`, memberA)).status, 403)
  assert.equal((await call('DELETE', `/repositories/${id}`, memberA)).status, 403)
  assert.equal(db.state.repos.length, 1)
})

// ---------------------------------------------------------------- connect / PAT

test('invalid PAT -> 400 GITHUB_AUTH_FAILED, nothing is stored, token is not echoed', async () => {
  const r = await call('POST', '/connect', adminA, { token: 'ghp_this_is_not_valid' })
  assert.equal(r.status, 400)
  assert.equal(r.body.code, 'GITHUB_AUTH_FAILED')
  assert.equal(db.state.connections.length, 0)
  assert.ok(!r.text.includes('ghp_this_is_not_valid'))
})

test('missing / oversized token -> 400 without calling GitHub', async () => {
  assert.equal((await call('POST', '/connect', adminA, {})).status, 400)
  assert.equal((await call('POST', '/connect', adminA, { token: '   ' })).status, 400)
  assert.equal((await call('POST', '/connect', adminA, { token: 'x'.repeat(501) })).status, 400)
  assert.equal(gh.calls.length, 0)
})

test('without the server encryption key the PAT is refused (503) and not stored', async () => {
  delete process.env.GITHUB_TOKEN_ENCRYPTION_KEY
  const r = await connectA()
  assert.equal(r.status, 503)
  assert.equal(db.state.connections.length, 0)
  assert.equal(gh.calls.length, 0)
})

test('valid PAT: connected account is returned, the token is encrypted at rest and never exposed', async () => {
  const r = await connectA()
  assert.equal(r.status, 201)
  assert.equal(r.body.connection.githubLogin, 'octo')
  assert.deepEqual(r.body.connection.tokenScopes, ['repo', 'read:org'])
  assert.ok(!r.text.includes(VALID_PAT))
  assert.ok(!('encryptedAccessToken' in r.body.connection))

  const stored = db.state.connections[0]
  assert.notEqual(stored.encryptedAccessToken, VALID_PAT)
  assert.ok(!stored.encryptedAccessToken.includes(VALID_PAT))
  assert.equal(decryptToken(stored.encryptedAccessToken), VALID_PAT)

  for (const [path, token] of [['/connection', adminA], ['/repositories', adminA], ['/available-repositories', adminA]]) {
    const g = await call('GET', path, token)
    assert.equal(g.status, 200)
    assert.ok(!g.text.includes(VALID_PAT), path)
    assert.ok(!g.text.includes('encryptedAccessToken'), path)
  }
  assert.equal((await call('GET', '/connection', adminA)).body.connected, true)
})

test('reconnecting replaces the token (200) instead of creating a second connection', async () => {
  await connectA()
  const again = await connectA()
  assert.equal(again.status, 200)
  assert.equal(db.state.connections.length, 1)
})

test('disconnect erases the stored token; repositories and documents are kept', async () => {
  await connectA()
  await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  const r = await call('DELETE', '/disconnect', adminA)
  assert.equal(r.status, 200)
  assert.equal(db.state.connections[0].encryptedAccessToken, null)
  assert.equal(db.state.connections[0].status, 'DISCONNECTED')
  assert.equal((await call('GET', '/connection', adminA)).body.connected, false)
  assert.equal(db.state.repos.length, 1)
  // syncing is impossible afterwards
  const id = db.state.repos[0].id
  const s = await call('POST', `/repositories/${id}/sync`, adminA)
  assert.equal(s.status, 400)
  assert.equal(s.body.code, 'GITHUB_NOT_CONNECTED')
})

test('disconnect is refused while a sync is running', async () => {
  await connectA()
  const added = await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  db.state.repos[0].syncStatus = 'SYNCING'
  db.state.repos[0].updatedAt = new Date()
  const r = await call('DELETE', '/disconnect', adminA)
  assert.equal(r.status, 409)
  assert.ok(added.body.repository.id)
})

// ---------------------------------------------------------------- repository connection

test('repositories can be added as owner/name, by URL and listed as available', async () => {
  await connectA()
  const avail = await call('GET', '/available-repositories', adminA)
  assert.ok(avail.body.repositories.some((r) => r.fullName === 'acme/widgets'))

  const byName = await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  assert.equal(byName.status, 201)
  assert.equal(byName.body.repository.fullName, 'acme/widgets')
  assert.equal(byName.body.repository.syncStatus, 'IDLE')
  assert.equal(byName.body.repository.documentCount, 0)

  const byUrl = await call('POST', '/repositories', adminA, { url: 'https://github.com/acme/other' })
  assert.equal(byUrl.status, 201)
  assert.equal((await call('GET', '/repositories', adminA)).body.repositories.length, 2)
})

test('invalid repository input -> 400; unknown repository -> 404; duplicate -> 409; not connected -> 400', async () => {
  const notConnected = await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  assert.equal(notConnected.status, 400)
  assert.equal(notConnected.body.code, 'GITHUB_NOT_CONNECTED')

  await connectA()
  assert.equal((await call('POST', '/repositories', adminA, { repository: '../../etc/passwd' })).status, 400)
  assert.equal((await call('POST', '/repositories', adminA, { repository: 'https://evil.com/a/b' })).status, 400)
  assert.equal((await call('POST', '/repositories', adminA, { repository: 'acme/missing' })).status, 404)
  assert.equal((await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).status, 201)
  assert.equal((await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).status, 409)
  assert.equal(db.state.repos.length, 1)
})

// ---------------------------------------------------------------- manual sync flow

test('manual sync: 202 + SYNCING, then SUCCEEDED with statistics and the imported document count', async () => {
  await connectA()
  const added = await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })
  const id = added.body.repository.id

  const started = await call('POST', `/repositories/${id}/sync`, adminA)
  assert.equal(started.status, 202)
  assert.equal(started.body.repository.syncStatus, 'SYNCING')
  await waitForSync(id)

  const status = await call('GET', `/repositories/${id}/sync-status`, adminA)
  assert.equal(status.body.syncStatus, 'SUCCEEDED')
  assert.equal(status.body.documentCount, 6)
  assert.equal(status.body.lastSyncStats.created, 6)
  assert.ok(status.body.lastSyncedAt)
  assert.equal(status.body.syncError, null)
  assert.ok(!status.text.includes('syncCursor'))
})

test('manual sync with failing indexing reports PARTIAL and the reason through the API', async () => {
  await connectA()
  const id = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  stores.s.failIndexFor = (doc) => doc.externalId.endsWith(':issue:7')
  await call('POST', `/repositories/${id}/sync`, adminA)
  await waitForSync(id)
  const status = await call('GET', `/repositories/${id}/sync-status`, adminA)
  assert.equal(status.body.syncStatus, 'PARTIAL')
  assert.match(status.body.syncError, /could not be indexed/)
  assert.equal(status.body.lastSyncStats.indexingFailed, 1)
  assert.equal(status.body.lastSyncedAt, null)
})

test('a sync that finds GitHub rejecting the token fails visibly and flags the connection', async () => {
  await connectA()
  const id = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  gh.revokedTokens.add(VALID_PAT)
  await call('POST', `/repositories/${id}/sync`, adminA)
  await waitForSync(id)
  const status = await call('GET', `/repositories/${id}/sync-status`, adminA)
  assert.equal(status.body.syncStatus, 'FAILED')
  assert.equal((await call('GET', '/connection', adminA)).body.connection.status, 'INVALID')
})

test('sync of a repository stuck in SYNCING after a restart: the listing shows FAILED(interrupted) and Sync works again', async () => {
  await connectA()
  const id = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  Object.assign(db.state.repos[0], { syncStatus: 'SYNCING', syncStartedAt: new Date(Date.now() - 3600_000), updatedAt: new Date(Date.now() - 3600_000) })
  const list = await call('GET', '/repositories', adminA)
  assert.equal(list.body.repositories[0].syncStatus, 'FAILED')
  assert.match(list.body.repositories[0].syncError, /interrupted/)
  const again = await call('POST', `/repositories/${id}/sync`, adminA)
  assert.equal(again.status, 202)
  await waitForSync(id)
  assert.equal(db.state.repos[0].syncStatus, 'SUCCEEDED')
})

test('removing a repository deletes its documents (vectors, graph, rows) but not another repository\'s', async () => {
  await connectA()
  const r1 = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  const r2 = (await call('POST', '/repositories', adminA, { repository: 'acme/other' })).body.repository.id
  await call('POST', `/repositories/${r1}/sync`, adminA); await waitForSync(r1)
  await call('POST', `/repositories/${r2}/sync`, adminA); await waitForSync(r2)
  const before = db.state.docs.length
  assert.equal(before, 12)

  const del = await call('DELETE', `/repositories/${r1}`, adminA)
  assert.equal(del.status, 200)
  assert.equal(db.state.docs.length, 6)
  assert.ok(db.state.docs.every((d) => d.githubRepositoryId === r2))
  assert.equal(db.state.repos.length, 1)
  assert.equal(stores.s.vectorDeleted.length, 6)
  assert.equal(stores.s.graphDeleted.length, 6)
})

test('removal is refused while the repository is syncing', async () => {
  await connectA()
  const id = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  Object.assign(db.state.repos[0], { syncStatus: 'SYNCING', updatedAt: new Date() })
  assert.equal((await call('DELETE', `/repositories/${id}`, adminA)).status, 409)
})

test('malformed repository ids -> 400', async () => {
  await connectA()
  assert.equal((await call('DELETE', '/repositories/not-a-uuid', adminA)).status, 400)
  assert.equal((await call('POST', '/repositories/not-a-uuid/sync', adminA)).status, 400)
  assert.equal((await call('GET', '/repositories/not-a-uuid/sync-status', adminA)).status, 400)
})

// ---------------------------------------------------------------- company isolation

test('company isolation: B cannot see, sync, inspect or delete A\'s repositories; connections are separate', async () => {
  await connectA()
  await connectB()
  const idA = (await call('POST', '/repositories', adminA, { repository: 'acme/widgets' })).body.repository.id
  await call('POST', `/repositories/${idA}/sync`, adminA); await waitForSync(idA)

  assert.equal((await call('GET', '/repositories', adminB)).body.repositories.length, 0)
  assert.equal((await call('POST', `/repositories/${idA}/sync`, adminB)).status, 404)
  assert.equal((await call('GET', `/repositories/${idA}/sync-status`, adminB)).status, 404)
  assert.equal((await call('DELETE', `/repositories/${idA}`, adminB)).status, 404)
  assert.equal(db.state.repos.length, 1)
  assert.equal(db.state.docs.length, 6)

  const connB = (await call('GET', '/connection', adminB)).body.connection
  assert.equal(connB.githubLogin, 'other-co')
  assert.equal((await call('GET', '/connection', adminA)).body.connection.githubLogin, 'octo')
  // B disconnecting does not disconnect A
  await call('DELETE', '/disconnect', adminB)
  assert.equal((await call('GET', '/connection', adminA)).body.connected, true)
})

test('company isolation: a companyId in the request body or query is ignored', async () => {
  await connectA()
  const r = await call('POST', '/connect', adminB, { token: OTHER_PAT, companyId: CA })
  assert.equal(r.status, 201)
  assert.equal(db.state.connections.find((c) => c.companyId === CB).githubLogin, 'other-co')
  assert.equal(db.state.connections.find((c) => c.companyId === CA).githubLogin, 'octo')
})
