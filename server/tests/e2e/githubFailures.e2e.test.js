// REAL-service FAILURE tests for the GitHub GraphRAG pipeline. Companion of githubGraphRag.e2e.test.js (same harness,
// same rules: nothing mocked inside MemHub, the Express server runs as a child process and is only reached over HTTP).
//
// HOW FAILURES ARE PRODUCED - every test name starts with one of these labels:
//
//   [REAL]                         the failure is produced by the real system: GitHub really answers 401 to a bad PAT,
//                                  Neo4j really rejects a wrong password, a port nobody listens on really refuses the
//                                  connection, the server process is really killed with SIGKILL, a 1 ms client timeout
//                                  really fires against the real endpoint.
//   [INJECTED: <how>]              the failure CANNOT be produced safely or deterministically with the real service, so
//                                  a stand-in made by this test produces it (a proxy that answers GitHub's rate-limit
//                                  response, an endpoint that accepts the connection and never answers, a delaying
//                                  proxy). Real GitHub quota is never exhausted and no real token is ever revoked.
//   [RECOVERY]                     not a failure: proves the system works again after the failure before it.
//
// THE RULE: a test never passes without confirming that the intended failure OCCURRED. failureTest() hands every test a
// `proof`; each proof.confirm() checks independent evidence (what the real upstream answered, what the stand-in
// received, the server log line, the row in PostgreSQL, the HTTP answer). A failure test with no confirmation fails.
//
// Services that are missing or unsafe make EVERY test below skip with "BLOCKED: <reason>" (reported as BLOCKED, never as
// passed). Run:  E2E_ENABLE=true ... npm run test:e2e:failures      (see the header of githubGraphRag.e2e.test.js)
//
// Optional configuration used here:
//   E2E_GITHUB_REVOKED_TOKEN   a PAT its owner already revoked (without it the revoked-token test is BLOCKED)
//   E2E_GITHUB_DENIED_REPO     a repository the PAT cannot access (without it a repository that does not exist is used;
//                              GitHub deliberately answers 404 for both)
//   E2E_GROQ_API_KEY           a valid key; only needed for the checks that expect a GOOD answer from Groq
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { ApiClient } from './helpers/api.js'
import { prepareEnvironment } from './helpers/environment.js'
import { secretsOf } from './helpers/e2eConfig.js'
import { FORWARD, HANG, Proof, forwardFirst, githubBadCredentials, githubForbidden, githubRateLimited, startForwardingProxy } from './helpers/failureInjection.js'
import { QUESTIONS } from './helpers/fixtures.js'
import { ServerProcess, closedPort, startBlackholeServer, startFixedResponseServer, waitFor } from './helpers/processes.js'
import { addRepository, connectGithub, githubDocuments, startSync, syncAndWait } from './helpers/scenario.js'
import { Ownership, chromaClient, cleanupRun, neoCounts, openNeo4j, openPrisma, verifyDocumentVectors } from './helpers/stores.js'

const env = await prepareEnvironment(['postgres', 'neo4j', 'chroma', 'nlp', 'github'])
const { cfg } = env
const SKIP = env.skipReason || false // "BLOCKED: ..." or false
const TIMEOUT = 900000

process.env.CHUNK_SIZE = '1000'
process.env.CHUNK_OVERLAP = '200'

// Real Groq is only needed to be REACHABLE for the invalid-key test (an unauthenticated request must get any HTTP answer).
const groqReachable = SKIP ? false : Boolean(await fetch('https://api.groq.com/openai/v1/models', { signal: AbortSignal.timeout(10000) }).catch(() => null))
const GROQ_SKIP = SKIP || (groqReachable ? false : 'BLOCKED: api.groq.com is not reachable from this machine (needed to see the real Groq rejection)')
const GROQ_KEY_SKIP = SKIP || (cfg.groqApiKey ? false : 'BLOCKED: E2E_GROQ_API_KEY is not set (needed to see a GOOD answer from Groq)')
const REVOKED_SKIP = SKIP || (cfg.github.revokedToken ? false : 'BLOCKED: E2E_GITHUB_REVOKED_TOKEN is not set (a PAT that its owner already revoked; this suite never revokes a real token itself)')

// Placeholder used for servers whose test never reaches the LLM (the assertion proves that by the error code).
const PLACEHOLDER_GROQ_KEY = 'gsk_e2e_placeholder_never_sent'
// Keeps the retry-heavy scenarios short (Neo4j retries every write for 10 s while it is unreachable).
const SMALL = { GITHUB_MAX_DOCS: 1, GITHUB_MAX_ISSUES: 1, GITHUB_MAX_PRS: 1, GITHUB_MAX_COMMITS: 1 }
const rand = (bytes = 12) => randomBytes(bytes).toString('hex')

const ctx = {
  prisma: null, neo: null, chroma: null, owned: new Ownership(),
  procs: [], apis: [], closers: [], // everything started by this file (stopped in `after`, inspected by the secret-leak test)
  ghProxy: null, gh: null,
  // Secrets INVENTED by this file for the failure paths: they must not leak either.
  bad: { pat: `ghp_${rand(18)}`, groq: `gsk_${rand(24)}`, neoPassword: `wrong-${rand(10)}`, embeddingToken: `wrong-${rand(10)}` },
  base: null, // { company, repo, docs } - a fully synchronized company, shared by the GitHub and Groq checks
  nlp: null, neoCo: null, chromaCo: null, kill: null,
}

// ---------------------------------------------------------------- test wrappers

function failureTest(label, name, fn, { skip = SKIP, timeout = TIMEOUT } = {}) {
  test(`[${label}] ${name}`, { skip, timeout }, async (t) => {
    const proof = new Proof()
    await fn(proof, t)
    assert.ok(proof.count > 0, 'no confirmation of the intended failure was recorded: a failure test must prove that the failure happened')
    t.diagnostic(`failure confirmed by: ${proof.items.join(' | ')}`)
  })
}
const recoveryTest = (name, fn, { skip = SKIP, timeout = TIMEOUT } = {}) => test(`[RECOVERY] ${name}`, { skip, timeout }, async (t) => { await fn(t) })
const plainTest = (name, fn, { skip = SKIP, timeout = TIMEOUT } = {}) => test(name, { skip, timeout }, async (t) => { await fn(t) })

const need = (value, what) => {
  if (!value) throw new Error(`This test depends on an earlier test that did not complete: ${what}`)
  return value
}

// ---------------------------------------------------------------- servers + data helpers

async function startServer(label, overrides = {}) {
  const proc = new ServerProcess(cfg, { label, overrides: { JWT_ACCESS_EXPIRES_IN: '6h', GROQ_API_KEY: cfg.groqApiKey || PLACEHOLDER_GROQ_KEY, ...overrides } })
  ctx.procs.push(proc)
  await proc.start()
  const api = new ApiClient(proc.baseUrl)
  ctx.apis.push(api)
  return { proc, api }
}

async function withServer(label, overrides, fn) {
  const server = await startServer(label, overrides)
  try { return await fn(server) } finally { await server.proc.stop() }
}

async function newCompany(api, label) {
  const company = await api.registerCompany(label)
  ctx.owned.add(company.companyId)
  return company
}

async function newCompanyWithRepo(api, label) {
  const company = await newCompany(api, label)
  const res = await connectGithub(api, company, cfg.github.token)
  if (res.status !== 201) throw new Error(`connecting the real PAT failed: HTTP ${res.status} ${res.text.slice(0, 160)}`)
  const repo = await addRepository(api, company, cfg.github.repo)
  return { company, repo }
}

const logCount = (proc, re) => proc.lines.filter((l) => re.test(l)).length
const docsOf = (companyId) => githubDocuments(ctx.prisma, companyId)
const ingestionOf = (companyId) => ctx.prisma.graphIngestion.findMany({ where: { companyId }, select: { documentId: true, status: true, errorCode: true } })
const repoRow = (id) => ctx.prisma.gitHubRepository.findUnique({ where: { id } })

async function vectorCount(doc) {
  const hits = await ctx.chroma.search(doc.companyId, doc.extractedText.slice(0, 400), 20)
  return hits.filter((h) => h.metadata?.documentId === doc.id).length
}
async function assertNoVectors(docs, why) {
  for (const doc of docs) assert.equal(await vectorCount(doc), 0, `${doc.externalId} has vectors in ChromaDB although ${why}`)
}
async function assertAllVectors(docs) {
  for (const doc of docs) {
    const v = await verifyDocumentVectors(ctx.chroma, doc)
    assert.deepEqual(v.missing, [], `${doc.externalId}: chunks missing in ChromaDB: ${v.missing}`)
  }
}

// Everything a failed synchronization must NOT have touched.
async function snapshot(companyId, repoId) {
  const docs = await docsOf(companyId)
  const repo = await repoRow(repoId)
  return {
    docs: docs.map((d) => ({ id: d.id, externalId: d.externalId, updatedAt: d.updatedAt.getTime(), text: d.extractedText, graph: d.graphIngestion?.status ?? null })),
    cursor: repo.syncCursor,
    lastSyncedAt: repo.lastSyncedAt?.getTime() ?? null,
  }
}

// After wrong-password attempts Neo4j locks the account for a few seconds ("AuthenticationRateLimit"); the real
// credentials only work again once the lock expired.
async function waitForNeo4jLogin() {
  await waitFor(async () => {
    const neo = await openNeo4j(cfg).catch(() => null)
    if (!neo) return false
    await neo.close()
    return true
  }, { timeoutMs: 120000, intervalMs: 3000, label: 'Neo4j to accept the real credentials again (account lock after the wrong-password attempts)' })
}

// Statuses/codes that prove the sync really ran into the failure (not just that "something" ended up non-green).
function assertPartial(status, what) {
  assert.equal(status.syncStatus, 'PARTIAL', `${what}: expected PARTIAL, got ${status.syncStatus} (${status.syncError})`)
  assert.equal(status.lastSyncedAt, null, 'lastSyncedAt must not move on a sync that was not fully successful')
}

// -----------------------------------------------------------------------------------------------------------------------

describe('GitHub GraphRAG: failure handling against real services', { skip: false }, () => {
  before(async () => {
    if (SKIP) return
    ctx.prisma = await openPrisma(cfg)
    ctx.neo = await openNeo4j(cfg)
    ctx.chroma = chromaClient(cfg)
    // Every GitHub-level test talks to real GitHub THROUGH this proxy. It forwards unchanged (so the real answers are
    // visible in `hits`) until a test switches it to an injected failure.
    ctx.ghProxy = await startForwardingProxy({ target: cfg.github.apiUrl, label: 'github-proxy' })
    ctx.closers.push(() => ctx.ghProxy.close())
    ctx.gh = await startServer('server-github', { GITHUB_API_URL: ctx.ghProxy.url })
  })

  after(async () => {
    if (SKIP) return
    for (const close of ctx.closers) await close().catch(() => {})
    for (const proc of ctx.procs) await proc.stop().catch(() => {})
    await waitForNeo4jLogin().catch(() => {}) // the cleanup below talks to Neo4j
    const report = await cleanupRun({ owned: ctx.owned, prisma: ctx.prisma, neo: ctx.neo, chroma: ctx.chroma })
    if (report.errors.length) console.error('cleanup errors:', report.errors.join(' | '))
    await ctx.neo?.close().catch(() => {})
    await ctx.prisma?.$disconnect().catch(() => {})
    await env.stopServices({ removeData: true })
  })

  // ================================================================================================ GitHub

  failureTest('REAL', 'GitHub: an invalid PAT is rejected by the real GitHub API; nothing is stored', async (proof) => {
    const { api } = ctx.gh
    const company = await newCompany(api, 'gh-invalid-pat')
    const mark = ctx.ghProxy.hits.length
    const res = await connectGithub(api, company, ctx.bad.pat)

    const user = ctx.ghProxy.since(mark).find((h) => h.url === '/user')
    proof.confirm('real GitHub answered GET /user with 401', user?.upstreamStatus === 401, `upstream status: ${user?.upstreamStatus}`)
    proof.confirm('the API answered 400 GITHUB_AUTH_FAILED', res.status === 400 && res.body?.code === 'GITHUB_AUTH_FAILED', `HTTP ${res.status} ${res.text.slice(0, 120)}`)
    assert.ok(!res.text.includes(ctx.bad.pat), 'the rejected PAT was echoed in the response')
    assert.equal(await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } }), null, 'a rejected PAT must not create a connection')
    const add = await api.post('/api/github/repositories', { repository: cfg.github.repo }, { token: company.token })
    assert.equal(add.status, 400)
    assert.equal(add.body?.code, 'GITHUB_NOT_CONNECTED', 'without a valid connection no repository can be added')
    assert.deepEqual(ctx.ghProxy.upstreamErrors, [], 'the real upstream must have been reachable')
  })

  failureTest('REAL', 'GitHub: a PAT that was already revoked by its owner is rejected by the real GitHub API', async (proof) => {
    const { api } = ctx.gh
    assert.notEqual(cfg.github.revokedToken, cfg.github.token, 'E2E_GITHUB_REVOKED_TOKEN must not be the working token')
    const company = await newCompany(api, 'gh-revoked-pat')
    const mark = ctx.ghProxy.hits.length
    const res = await connectGithub(api, company, cfg.github.revokedToken)
    const user = ctx.ghProxy.since(mark).find((h) => h.url === '/user')
    proof.confirm('real GitHub answered GET /user with 401 for the revoked PAT', user?.upstreamStatus === 401, `upstream status: ${user?.upstreamStatus}`)
    proof.confirm('the API answered 400 GITHUB_AUTH_FAILED', res.status === 400 && res.body?.code === 'GITHUB_AUTH_FAILED', `HTTP ${res.status}`)
    assert.ok(!res.text.includes(cfg.github.revokedToken))
    assert.equal(await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } }), null)
  }, { skip: REVOKED_SKIP })

  failureTest('INJECTED: the GitHub proxy answers 401 "Bad credentials" after a valid connection (simulated revocation; a real token is never revoked)', 'GitHub: a PAT that stops working after it was connected fails the sync cleanly and marks the connection INVALID', async (proof) => {
    const { api } = ctx.gh
    const { company, repo } = await newCompanyWithRepo(api, 'base') // REAL connect + add: the PAT is valid at this point
    ctx.base = { company, repo, docs: null }
    ctx.ghProxy.setBehavior(githubBadCredentials())
    try {
      const mark = ctx.ghProxy.hits.length
      const status = await syncAndWait(api, company, repo.id, { timeoutMs: 120000 })
      proof.confirm('the proxy served 401 to the synchronization', ctx.ghProxy.since(mark).some((h) => h.action === 'respond' && h.status === 401))
      proof.confirm('the sync ended FAILED with the PAT message', status.syncStatus === 'FAILED' && /rejected the Personal Access Token/i.test(status.syncError ?? ''), `${status.syncStatus}: ${status.syncError}`)
      const conn = await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })
      proof.confirm('the connection was marked INVALID in PostgreSQL', conn.status === 'INVALID', `status ${conn.status}`)
      assert.equal((await api.get('/api/github/connection', { token: company.token })).body.connected, false)
      assert.equal(await ctx.prisma.document.count({ where: { companyId: company.companyId } }), 0, 'a failed first sync must not leave documents behind')
      const again = await api.post(`/api/github/repositories/${repo.id}/sync`, {}, { token: company.token })
      proof.confirm('"Sync now" is refused while the connection is INVALID', again.status === 400 && again.body?.code === 'GITHUB_NOT_CONNECTED', `HTTP ${again.status}`)
    } finally {
      ctx.ghProxy.reset()
    }
  })

  recoveryTest('GitHub: reconnecting with the real PAT restores the connection and the first full synchronization succeeds (this company is the baseline for the checks below)', async () => {
    const { api } = ctx.gh
    const { company, repo } = need(ctx.base, 'the simulated-revocation test')
    const reconnect = await connectGithub(api, company, cfg.github.token)
    assert.equal(reconnect.status, 200, reconnect.text) // 200 = the existing connection was updated
    assert.equal((await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })).status, 'CONNECTED')
    const status = await syncAndWait(api, company, repo.id)
    assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
    assert.equal(status.lastSyncStats.indexingFailed, 0)
    assert.equal(status.lastSyncStats.graphFailed, 0)
    ctx.base.docs = await docsOf(company.companyId)
    assert.ok(ctx.base.docs.length >= 5, `expected the seeded repository's documents, got ${ctx.base.docs.length}`)
    assert.ok(ctx.base.docs.every((d) => d.graphIngestion?.status === 'processed'))
    await assertAllVectors(ctx.base.docs)
  })

  failureTest('INJECTED: the GitHub proxy answers GitHub\'s own rate-limit responses (real GitHub quota is never exhausted)', 'GitHub: rate limiting (primary 403 + x-ratelimit-remaining 0, and secondary 429 + retry-after) is reported as 429 GITHUB_RATE_LIMITED on connect', async (proof) => {
    const { api } = ctx.gh
    try {
      for (const kind of ['primary-403', 'secondary-429']) {
        const company = await newCompany(api, `gh-rate-${kind}`)
        ctx.ghProxy.setBehavior(githubRateLimited(kind))
        const mark = ctx.ghProxy.hits.length
        const res = await connectGithub(api, company, cfg.github.token)
        const served = ctx.ghProxy.since(mark).find((h) => h.url === '/user')
        proof.confirm(`[${kind}] the proxy served the rate-limit response to GET /user`, served?.action === 'respond' && served.status === (kind === 'primary-403' ? 403 : 429))
        proof.confirm(`[${kind}] the API answered 429 GITHUB_RATE_LIMITED`, res.status === 429 && res.body?.code === 'GITHUB_RATE_LIMITED', `HTTP ${res.status} ${res.text.slice(0, 120)}`)
        assert.match(res.body.message, /rate limit/i)
        if (kind === 'primary-403') assert.match(res.body.message, /resets at \d{4}-\d{2}-\d{2}T/, 'the reset time from x-ratelimit-reset is reported')
        assert.equal(await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } }), null, 'a rate-limited connect must not store anything')
      }
    } finally {
      ctx.ghProxy.reset()
    }
  })

  failureTest('INJECTED: the GitHub proxy rate-limits every request after the first one', 'GitHub: rate limiting during a synchronization fails it cleanly, keeps the PAT valid and leaves the already-synchronized data untouched', async (proof) => {
    const { api } = ctx.gh
    const { company, repo, docs } = need(ctx.base, 'the baseline synchronization')
    need(docs, 'the baseline synchronization')
    const before = await snapshot(company.companyId, repo.id)
    ctx.ghProxy.setBehavior(forwardFirst(1, githubRateLimited('primary-403')))
    try {
      const mark = ctx.ghProxy.hits.length
      const status = await syncAndWait(api, company, repo.id, { timeoutMs: 120000 })
      proof.confirm('the proxy served rate-limit responses to the sync', ctx.ghProxy.since(mark).some((h) => h.action === 'respond' && h.status === 403))
      proof.confirm('the sync ended FAILED with the rate-limit message', status.syncStatus === 'FAILED' && /rate limit exceeded/i.test(status.syncError ?? ''), `${status.syncStatus}: ${status.syncError}`)
      proof.confirm('the server logged GITHUB_RATE_LIMITED', logCount(ctx.gh.proc, /\[github-sync\] failed for repo=.*GITHUB_RATE_LIMITED/) >= 1)
      const conn = await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })
      assert.equal(conn.status, 'CONNECTED', 'a rate limit is not an authentication failure: the PAT must stay CONNECTED')
      assert.deepEqual(await snapshot(company.companyId, repo.id), before, 'documents, graph status, cursor and lastSyncedAt must be untouched')
    } finally {
      ctx.ghProxy.reset()
    }
  })

  failureTest('REAL: 1 ms client timeout against the real GitHub API', 'GitHub: an API timeout is reported as 504 GITHUB_TIMEOUT on connect', async (proof) => {
    await withServer('server-gh-timeout-real', { GITHUB_API_URL: cfg.github.apiUrl, GITHUB_API_TIMEOUT_MS: 1 }, async ({ api }) => {
      const company = await newCompany(api, 'gh-timeout-real')
      const res = await connectGithub(api, company, cfg.github.token)
      proof.confirm('the API answered 504 GITHUB_TIMEOUT (this code only exists for a client-side timeout)', res.status === 504 && res.body?.code === 'GITHUB_TIMEOUT', `HTTP ${res.status} ${res.text.slice(0, 120)}`)
      assert.match(res.body.message, /timed out/i)
      assert.equal(await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } }), null)
    })
  })

  failureTest('INJECTED: an endpoint that accepts the connection and never answers (blackhole)', 'GitHub: a GitHub API that never answers makes connect fail after the configured timeout, not hang', async (proof) => {
    const blackhole = await startBlackholeServer()
    ctx.closers.push(() => blackhole.close())
    await withServer('server-gh-timeout-blackhole', { GITHUB_API_URL: blackhole.url, GITHUB_API_TIMEOUT_MS: 1500 }, async ({ api }) => {
      const company = await newCompany(api, 'gh-timeout-blackhole')
      const started = Date.now()
      const res = await connectGithub(api, company, cfg.github.token)
      const elapsed = Date.now() - started
      proof.confirm('the blackhole received the request (the server really called the dead endpoint)', blackhole.hits.includes('GET /user'), blackhole.hits.join(','))
      proof.confirm('the API answered 504 GITHUB_TIMEOUT', res.status === 504 && res.body?.code === 'GITHUB_TIMEOUT', `HTTP ${res.status}`)
      proof.confirm('the server really waited for the timeout (>= 1.4 s) and then gave up (< 10 s)', elapsed >= 1400 && elapsed < 10000, `${elapsed} ms`)
    })
  })

  failureTest('INJECTED: the GitHub proxy stops answering after the first request', 'GitHub: a timeout during a synchronization ends it FAILED (not stuck in SYNCING) and keeps the data untouched', async (proof) => {
    const { company, repo, docs } = need(ctx.base, 'the baseline synchronization')
    need(docs, 'the baseline synchronization')
    const before = await snapshot(company.companyId, repo.id)
    await withServer('server-gh-timeout-sync', { GITHUB_API_URL: ctx.ghProxy.url, GITHUB_API_TIMEOUT_MS: 2000 }, async ({ proc, api }) => {
      ctx.ghProxy.setBehavior(forwardFirst(1, HANG))
      try {
        const mark = ctx.ghProxy.hits.length
        const started = Date.now()
        const status = await syncAndWait(api, company, repo.id, { timeoutMs: 120000 })
        proof.confirm('the proxy left at least one request unanswered', ctx.ghProxy.since(mark).some((h) => h.action === 'hang'))
        proof.confirm('the sync ended FAILED with the timeout message', status.syncStatus === 'FAILED' && /timed out/i.test(status.syncError ?? ''), `${status.syncStatus}: ${status.syncError}`)
        proof.confirm('the sync waited for the 2 s timeout', Date.now() - started >= 1800, `${Date.now() - started} ms`)
        proof.confirm('the server logged GITHUB_TIMEOUT', logCount(proc, /\[github-sync\] failed for repo=.*GITHUB_TIMEOUT/) >= 1)
        assert.equal((await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })).status, 'CONNECTED')
        assert.deepEqual(await snapshot(company.companyId, repo.id), before)
      } finally {
        ctx.ghProxy.reset()
      }
    })
  })

  failureTest('REAL', 'GitHub: a repository the PAT cannot access is refused (404/403 from the real GitHub API); no repository row is created', async (proof, t) => {
    const { api } = ctx.gh
    const { company } = need(ctx.base, 'the baseline synchronization')
    const [owner] = cfg.github.repo.split('/')
    const target = cfg.github.deniedRepo || `${owner}/e2e-no-access-${rand(6)}`
    t.diagnostic(cfg.github.deniedRepo
      ? `using E2E_GITHUB_DENIED_REPO=${target}`
      : `E2E_GITHUB_DENIED_REPO is not set: using the non-existent repository ${target} (GitHub answers 404 both for "does not exist" and "no access", so the API path is the same)`)
    const mark = ctx.ghProxy.hits.length
    const res = await api.post('/api/github/repositories', { repository: target }, { token: company.token })
    const [, name] = target.split('/')
    const upstream = ctx.ghProxy.since(mark).find((h) => h.url.startsWith(`/repos/${owner}/${name}`))
    proof.confirm('real GitHub refused the repository (404 or 403)', [403, 404].includes(upstream?.upstreamStatus), `upstream status ${upstream?.upstreamStatus}`)
    const expectedCode = upstream.upstreamStatus === 404 ? 'GITHUB_NOT_FOUND' : 'GITHUB_PERMISSION_DENIED'
    proof.confirm(`the API answered ${upstream.upstreamStatus} ${expectedCode}`, res.status === upstream.upstreamStatus && res.body?.code === expectedCode, `HTTP ${res.status} ${res.text.slice(0, 120)}`)
    assert.equal(await ctx.prisma.gitHubRepository.count({ where: { companyId: company.companyId, fullName: { equals: target, mode: 'insensitive' } } }), 0)
    assert.equal((await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })).status, 'CONNECTED', 'no access to one repository must not invalidate the PAT')
  })

  failureTest('INJECTED: the GitHub proxy answers 403 "Resource not accessible by personal access token"', 'GitHub: a 403 that is NOT a rate limit is reported as GITHUB_PERMISSION_DENIED, on add-repository and during a synchronization (data untouched, PAT stays CONNECTED)', async (proof) => {
    const { api } = ctx.gh
    const { company, repo, docs } = need(ctx.base, 'the baseline synchronization')
    need(docs, 'the baseline synchronization')
    ctx.ghProxy.setBehavior(({ url }) => (url.startsWith('/repos/') ? githubForbidden() : FORWARD))
    try {
      // (a) adding a repository
      let mark = ctx.ghProxy.hits.length
      const add = await api.post('/api/github/repositories', { repository: `${cfg.github.repo.split('/')[0]}/e2e-forbidden-${rand(4)}` }, { token: company.token })
      proof.confirm('[add] the proxy served 403 for the repository lookup', ctx.ghProxy.since(mark).some((h) => h.action === 'respond' && h.status === 403))
      proof.confirm('[add] the API answered 403 GITHUB_PERMISSION_DENIED (not a rate limit)', add.status === 403 && add.body?.code === 'GITHUB_PERMISSION_DENIED', `HTTP ${add.status} ${add.text.slice(0, 120)}`)
      // (b) synchronizing
      const before = await snapshot(company.companyId, repo.id)
      mark = ctx.ghProxy.hits.length
      const status = await syncAndWait(api, company, repo.id, { timeoutMs: 120000 })
      proof.confirm('[sync] the proxy served 403 to the synchronization', ctx.ghProxy.since(mark).some((h) => h.action === 'respond' && h.status === 403))
      proof.confirm('[sync] the sync ended FAILED with the access-denied message', status.syncStatus === 'FAILED' && /denied access/i.test(status.syncError ?? ''), `${status.syncStatus}: ${status.syncError}`)
      assert.equal((await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: company.companyId } })).status, 'CONNECTED')
      assert.deepEqual(await snapshot(company.companyId, repo.id), before)
    } finally {
      ctx.ghProxy.reset()
    }
  })

  recoveryTest('GitHub: after the rate-limit, timeout and access-denied failures the next synchronization succeeds and is idempotent (nothing duplicated)', async () => {
    const { api } = ctx.gh
    const { company, repo, docs } = need(ctx.base, 'the baseline synchronization')
    need(docs, 'the baseline synchronization')
    assert.equal((await repoRow(repo.id)).syncStatus, 'FAILED', 'the previous failure test must have left the repository FAILED')
    const status = await syncAndWait(api, company, repo.id)
    assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
    assert.equal(status.syncError, null)
    assert.ok(status.lastSyncedAt)
    const after = await docsOf(company.companyId)
    assert.deepEqual(after.map((d) => d.id).sort(), docs.map((d) => d.id).sort(), 'same documents, none duplicated, none lost')
    assert.equal(status.lastSyncStats.created, 0)
    assert.equal(status.lastSyncStats.indexingFailed, 0)
    assert.deepEqual(ctx.ghProxy.upstreamErrors, [], 'the real GitHub upstream must have been reachable throughout')
  })

  // ================================================================================================ NLP

  failureTest('REAL: connection refused on a port nobody listens on', 'NLP: service unavailable -> documents are stored and indexed, graph processing fails per document, sync ends PARTIAL', async (proof) => {
    const port = await closedPort()
    const { proc, api } = await startServer('server-nlp-down', { ...SMALL, NLP_SERVICE_URL: `http://127.0.0.1:${port}` })
    try {
      const { company, repo } = await newCompanyWithRepo(api, 'nlp')
      ctx.nlp = { company, repo, docs: null }
      const status = await syncAndWait(api, company, repo.id)
      const docs = await docsOf(company.companyId)
      ctx.nlp.docs = docs
      assertPartial(status, 'NLP down')
      const rows = await ingestionOf(company.companyId)
      proof.confirm('every document has a FAILED graph row with code NLP_SERVICE_UNAVAILABLE', docs.length >= 3 && rows.length === docs.length && rows.every((r) => r.status === 'failed' && r.errorCode === 'NLP_SERVICE_UNAVAILABLE'), JSON.stringify(rows.map((r) => `${r.status}/${r.errorCode}`)))
      proof.confirm('the server logged a refused connection to /extract (not a timeout)', logCount(proc, /NLP service unreachable \(\/extract\):/) >= docs.length && logCount(proc, /NLP service unreachable \(\/extract\): TimeoutError/) === 0)
      proof.confirm('the sync statistics count the graph failures', status.lastSyncStats.graphFailed === docs.length && status.lastSyncStats.graphProcessed === 0, JSON.stringify(status.lastSyncStats))
      assert.match(status.syncError, /knowledge-graph processing/)
      assert.equal(status.lastSyncStats.indexingFailed, 0, 'the vector side is independent of the NLP service')
      await assertAllVectors(docs)
      assert.deepEqual(await neoCounts(ctx.neo, company.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 }, 'nothing is written to the graph when NLP failed')
      const graph = await api.get('/api/graph/status', { token: company.token })
      assert.equal(graph.body.connected, true, 'Neo4j itself is fine')
      assert.equal(graph.body.documents.failed, docs.length)
    } finally {
      await proc.stop()
    }
  })

  failureTest('REAL: 1 ms client timeout against the real NLP service', 'NLP: a request timeout fails graph processing with NLP_SERVICE_UNAVAILABLE and the log says TimeoutError', async (proof) => {
    const { company, repo, docs } = need(ctx.nlp, 'the NLP-unavailable test')
    await withServer('server-nlp-timeout-real', { ...SMALL, NLP_TIMEOUT_MS: 1 }, async ({ proc, api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assertPartial(status, 'NLP timeout')
      const rows = await ingestionOf(company.companyId)
      proof.confirm('the server logged TimeoutError for POST /extract', logCount(proc, /NLP service unreachable \(\/extract\): TimeoutError/) >= 1)
      proof.confirm('the graph rows are FAILED with NLP_SERVICE_UNAVAILABLE', rows.length === docs.length && rows.every((r) => r.status === 'failed' && r.errorCode === 'NLP_SERVICE_UNAVAILABLE'), JSON.stringify(rows.map((r) => `${r.status}/${r.errorCode}`)))
      proof.confirm('the failed documents were retried by this sync (repaired > 0) and failed again', status.lastSyncStats.repaired >= 1 && status.lastSyncStats.graphFailed >= 1, JSON.stringify(status.lastSyncStats))
    })
  })

  failureTest('INJECTED: an endpoint that accepts the connection and never answers (blackhole)', 'NLP: a service that never answers is cut off after NLP_TIMEOUT_MS; every document fails, the sync still ends', async (proof) => {
    const { company, repo, docs } = need(ctx.nlp, 'the NLP-unavailable test')
    const blackhole = await startBlackholeServer()
    ctx.closers.push(() => blackhole.close())
    await withServer('server-nlp-timeout-blackhole', { ...SMALL, NLP_SERVICE_URL: blackhole.url, NLP_TIMEOUT_MS: 1500 }, async ({ proc, api }) => {
      const started = Date.now()
      const status = await syncAndWait(api, company, repo.id)
      const elapsed = Date.now() - started
      assertPartial(status, 'NLP blackhole')
      proof.confirm('the blackhole received POST /extract requests', blackhole.hits.filter((h) => h === 'POST /extract').length >= docs.length, blackhole.hits.join(','))
      proof.confirm('the server logged TimeoutError for each of them', logCount(proc, /NLP service unreachable \(\/extract\): TimeoutError/) >= docs.length)
      proof.confirm('the sync spent at least one full timeout per document waiting', elapsed >= docs.length * 1400, `${elapsed} ms for ${docs.length} documents`)
      assert.ok((await ingestionOf(company.companyId)).every((r) => r.status === 'failed' && r.errorCode === 'NLP_SERVICE_UNAVAILABLE'))
    })
  })

  recoveryTest('NLP: with the real NLP service back, the next synchronization repairs every failed document (graph rebuilt in Neo4j)', async () => {
    const { company, repo, docs } = need(ctx.nlp, 'the NLP-unavailable test')
    await withServer('server-nlp-recovered', { ...SMALL }, async ({ api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
      assert.ok(status.lastSyncStats.repaired >= 1, 'failed documents are retried although their GitHub content did not change')
      assert.equal(status.lastSyncStats.graphFailed, 0)
      const after = await docsOf(company.companyId)
      assert.equal(after.length, docs.length, 'no document lost or duplicated')
      assert.ok(after.every((d) => d.graphIngestion?.status === 'processed'), JSON.stringify(after.map((d) => d.graphIngestion?.status)))
      assert.equal((await neoCounts(ctx.neo, company.companyId)).documents, after.length)
    })
  })

  // ================================================================================================ Neo4j

  failureTest('REAL: connection refused on a port nobody listens on', 'Neo4j: connection failure -> graph writes fail with GRAPH_UNAVAILABLE, documents and vectors are kept, sync ends PARTIAL, /api/ask degrades to vector-only', async (proof, t) => {
    const port = await closedPort()
    const { proc, api } = await startServer('server-neo-down', { ...SMALL, NEO4J_URI: `bolt://127.0.0.1:${port}` })
    try {
      await waitFor(() => logCount(proc, /Neo4j schema setup failed: GRAPH_UNAVAILABLE/) >= 1, { timeoutMs: 60000, label: 'the startup schema setup to fail' })
      proof.confirm('at startup the driver reported ServiceUnavailable', logCount(proc, /Neo4j error: ServiceUnavailable/) >= 1)
      const { company, repo } = await newCompanyWithRepo(api, 'neo-down')
      ctx.neoCo = { company, repo, docs: null }
      const status = await syncAndWait(api, company, repo.id)
      const docs = await docsOf(company.companyId)
      ctx.neoCo.docs = docs
      assertPartial(status, 'Neo4j down')
      const rows = await ingestionOf(company.companyId)
      proof.confirm('every document has a FAILED graph row with code GRAPH_UNAVAILABLE', docs.length >= 3 && rows.length === docs.length && rows.every((r) => r.status === 'failed' && r.errorCode === 'GRAPH_UNAVAILABLE'), JSON.stringify(rows.map((r) => `${r.status}/${r.errorCode}`)))
      proof.confirm('the sync statistics count the graph failures', status.lastSyncStats.graphFailed === docs.length, JSON.stringify(status.lastSyncStats))
      assert.equal(status.lastSyncStats.indexingFailed, 0, 'ChromaDB is independent of Neo4j')
      await assertAllVectors(docs)

      const gs = await api.get('/api/graph/status', { token: company.token })
      proof.confirm('/api/graph/status reports enabled but not connected', gs.status === 200 && gs.body.enabled === true && gs.body.connected === false, gs.text.slice(0, 160))
      const overview = await api.get('/api/graph', { token: company.token })
      proof.confirm('/api/graph answers 503 GRAPH_UNAVAILABLE', overview.status === 503 && overview.body?.code === 'GRAPH_UNAVAILABLE', `HTTP ${overview.status} ${overview.text.slice(0, 120)}`)

      if (cfg.groqApiKey) {
        const ask = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
        assert.equal(ask.status, 200, ask.text)
        assert.equal(ask.body.retrieval.graph.status, 'unavailable', 'the answer must say that the graph was unavailable')
        assert.equal(ask.body.retrieval.vector.status, 'ok')
        assert.equal(ask.body.grounded, true, `vector-only answer expected: ${ask.body.answer}`)
      } else {
        t.diagnostic('NOT VERIFIED: /api/ask degradation to vector-only (E2E_GROQ_API_KEY is not set)')
      }
    } finally {
      await proc.stop()
    }
  })

  failureTest('REAL: the real Neo4j is given a wrong password', 'Neo4j: authentication failure -> GRAPH_AUTH_FAILED everywhere, the real data is not touched, sync ends PARTIAL', async (proof) => {
    const { company, repo, docs } = need(ctx.neoCo, 'the Neo4j connection-failure test')
    await withServer('server-neo-auth', { ...SMALL, NEO4J_PASSWORD: ctx.bad.neoPassword }, async ({ proc, api }) => {
      await waitFor(() => logCount(proc, /Neo4j schema setup failed: GRAPH_AUTH_FAILED/) >= 1, { timeoutMs: 60000, label: 'the startup schema setup to fail' })
      proof.confirm('the real Neo4j rejected the credentials (Security.Unauthorized / AuthenticationRateLimit)', logCount(proc, /Neo4j error: Neo\.ClientError\.Security\.(Unauthorized|AuthenticationRateLimit)/) >= 1)
      const status = await syncAndWait(api, company, repo.id)
      assertPartial(status, 'Neo4j auth')
      const rows = await ingestionOf(company.companyId)
      proof.confirm('every document has a FAILED graph row with code GRAPH_AUTH_FAILED', rows.length === docs.length && rows.every((r) => r.status === 'failed' && r.errorCode === 'GRAPH_AUTH_FAILED'), JSON.stringify(rows.map((r) => `${r.status}/${r.errorCode}`)))
      const overview = await api.get('/api/graph', { token: company.token })
      proof.confirm('/api/graph answers 502 GRAPH_AUTH_FAILED', overview.status === 502 && overview.body?.code === 'GRAPH_AUTH_FAILED', `HTTP ${overview.status} ${overview.text.slice(0, 120)}`)
      const gs = await api.get('/api/graph/status', { token: company.token })
      assert.equal(gs.body.connected, false)
      assert.ok(!overview.text.includes(ctx.bad.neoPassword) && !gs.text.includes(ctx.bad.neoPassword))
    })
    await waitForNeo4jLogin() // see waitForNeo4jLogin(): Neo4j locks the account briefly after the wrong attempts
    assert.deepEqual(await neoCounts(ctx.neo, company.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 }, 'a rejected login must not have written anything')
  })

  recoveryTest('Neo4j: with the real connection and credentials back, the next synchronization builds the whole graph', async () => {
    const { company, repo, docs } = need(ctx.neoCo, 'the Neo4j connection-failure test')
    await withServer('server-neo-recovered', { ...SMALL }, async ({ api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
      assert.ok(status.lastSyncStats.repaired >= 1)
      assert.equal(status.lastSyncStats.graphFailed, 0)
      const after = await docsOf(company.companyId)
      assert.equal(after.length, docs.length)
      assert.ok(after.every((d) => d.graphIngestion?.status === 'processed'))
      const counts = await neoCounts(ctx.neo, company.companyId)
      assert.equal(counts.documents, after.length)
      assert.ok(counts.entities > 0)
    })
  })

  // ================================================================================================ ChromaDB

  failureTest('REAL: connection refused on a port nobody listens on', 'ChromaDB: vector service unavailable -> nothing is indexed, sync ends PARTIAL, search and ask answer 503 EMBEDDING_SERVICE_UNAVAILABLE', async (proof) => {
    const port = await closedPort()
    const { proc, api } = await startServer('server-chroma-down', { EMBEDDING_SERVICE_URL: `http://127.0.0.1:${port}` })
    try {
      const { company, repo } = await newCompanyWithRepo(api, 'chroma')
      ctx.chromaCo = { company, repo, docs: null }
      const status = await syncAndWait(api, company, repo.id)
      const docs = await docsOf(company.companyId)
      ctx.chromaCo.docs = docs
      assertPartial(status, 'ChromaDB down')
      proof.confirm('every document failed indexing', docs.length >= 5 && status.lastSyncStats.indexingFailed === docs.length && status.lastSyncStats.indexed === 0, JSON.stringify(status.lastSyncStats))
      proof.confirm('the server logged a refused connection to POST /index', logCount(proc, /Vector service unreachable \(POST \/index\)/) >= docs.length)
      assert.match(status.syncError, /could not be indexed for search/)
      await assertNoVectors(docs, 'the vector service was unreachable') // asked from the OUTSIDE, through the real service
      assert.equal(await ctx.prisma.gitHubRepository.findUnique({ where: { id: repo.id } }).then((r) => r.syncCursor.pendingRepair.length), docs.length, 'every failed document is queued for repair')
      assert.ok((await ingestionOf(company.companyId)).every((r) => r.status === 'processed'), 'the graph side is independent of ChromaDB')

      const search = await api.post('/api/search', { query: 'Orion Billing Payments Guild' }, { token: company.token })
      proof.confirm('/api/search answers 503 EMBEDDING_SERVICE_UNAVAILABLE', search.status === 503 && search.body?.code === 'EMBEDDING_SERVICE_UNAVAILABLE', `HTTP ${search.status} ${search.text.slice(0, 120)}`)
      const ask = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
      proof.confirm('/api/ask answers 503 EMBEDDING_SERVICE_UNAVAILABLE (retrieval failed before the LLM was called)', ask.status === 503 && ask.body?.code === 'EMBEDDING_SERVICE_UNAVAILABLE', `HTTP ${ask.status} ${ask.text.slice(0, 120)}`)
    } finally {
      await proc.stop()
    }
  })

  failureTest('REAL: the real embedding service rejects the server\'s token (wrong EMBEDDING_SERVICE_TOKEN)', 'ChromaDB: an indexing request the real service refuses (401) -> VECTOR_SERVICE_MISCONFIGURED, nothing indexed, sync ends PARTIAL', async (proof) => {
    const { company, repo, docs } = need(ctx.chromaCo, 'the ChromaDB-unavailable test')
    await withServer('server-chroma-token', { EMBEDDING_SERVICE_TOKEN: ctx.bad.embeddingToken }, async ({ proc, api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assertPartial(status, 'ChromaDB token')
      proof.confirm('the real service answered 401 to POST /index', logCount(proc, /Vector service error \(POST \/index\) 401/) >= docs.length)
      if (env.services.embedding) proof.confirm('the real embedding service logged the rejected token itself', /Rejected request: X-Internal-Token does not match/.test(env.services.embedding.logText))
      proof.confirm('every document failed indexing', status.lastSyncStats.indexingFailed === docs.length && status.lastSyncStats.indexed === 0, JSON.stringify(status.lastSyncStats))
      await assertNoVectors(docs, 'the service refused every index request')
      const search = await api.post('/api/search', { query: 'Orion Billing Payments Guild' }, { token: company.token })
      assert.equal(search.status, 502)
      assert.equal(search.body.code, 'VECTOR_SERVICE_MISCONFIGURED')
      assert.ok(!search.text.includes(ctx.bad.embeddingToken))
    })
  })

  failureTest('INJECTED: a stand-in vector service that answers 500 {"detail":"chroma_failed"} to every request (a real ChromaDB failure cannot be forced safely)', 'ChromaDB: an indexing failure inside the vector database -> VECTOR_STORE_FAILED, nothing indexed, sync ends PARTIAL', async (proof) => {
    const { company, repo, docs } = need(ctx.chromaCo, 'the ChromaDB-unavailable test')
    const stub = await startFixedResponseServer({ status: 500, body: { detail: 'chroma_failed' } })
    ctx.closers.push(() => stub.close())
    await withServer('server-chroma-500', { EMBEDDING_SERVICE_URL: stub.url }, async ({ proc, api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assertPartial(status, 'ChromaDB chroma_failed')
      proof.confirm('the stand-in received POST /index for every document', stub.hits.filter((h) => h === 'POST /index').length >= docs.length, stub.hits.join(','))
      proof.confirm('the server logged the 500 chroma_failed answer', logCount(proc, /Vector service error \(POST \/index\) 500: chroma_failed/) >= docs.length)
      proof.confirm('every document failed indexing', status.lastSyncStats.indexingFailed === docs.length, JSON.stringify(status.lastSyncStats))
      await assertNoVectors(docs, 'indexing failed')
    })
  })

  failureTest('INJECTED: a stand-in vector service that answers 200 but says it stored 0 chunks', 'ChromaDB: a "successful" index call that stored fewer chunks than sent is treated as a failure (never counted as indexed)', async (proof) => {
    const { company, repo, docs } = need(ctx.chromaCo, 'the ChromaDB-unavailable test')
    const stub = await startFixedResponseServer({ status: 200, body: { chunksStored: 0 } })
    ctx.closers.push(() => stub.close())
    await withServer('server-chroma-partial', { EMBEDDING_SERVICE_URL: stub.url }, async ({ proc, api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assertPartial(status, 'ChromaDB partial store')
      proof.confirm('the stand-in answered 200 to POST /index', stub.hits.filter((h) => h === 'POST /index').length >= docs.length)
      proof.confirm('the server detected the unexpected chunk count', logCount(proc, /Vector service stored an unexpected number of chunks: 0 expected/) >= docs.length)
      proof.confirm('no document was counted as indexed', status.lastSyncStats.indexed === 0 && status.lastSyncStats.indexingFailed === docs.length, JSON.stringify(status.lastSyncStats))
      await assertNoVectors(docs, 'the service stored nothing')
    })
  })

  recoveryTest('ChromaDB: with the real vector service back, the next synchronization indexes every document that failed before', async () => {
    const { company, repo, docs } = need(ctx.chromaCo, 'the ChromaDB-unavailable test')
    await withServer('server-chroma-recovered', {}, async ({ api }) => {
      const status = await syncAndWait(api, company, repo.id)
      assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
      assert.ok(status.lastSyncStats.repaired >= 1)
      assert.equal(status.lastSyncStats.indexingFailed, 0)
      const after = await docsOf(company.companyId)
      assert.equal(after.length, docs.length)
      await assertAllVectors(after)
      assert.equal((await repoRow(repo.id)).syncCursor.pendingRepair.length, 0, 'the repair queue is empty again')
      const search = await api.post('/api/search', { query: 'Orion Billing Payments Guild' }, { token: company.token })
      assert.equal(search.status, 200)
      assert.ok(search.body.results.length > 0)
    })
  })

  // ================================================================================================ Groq

  failureTest('REAL: an invalid API key sent to the real Groq API', 'Groq: invalid API key -> 502 LLM_AUTH_FAILED; retrieval worked, the key is never echoed', async (proof) => {
    const { company } = need(ctx.base, 'the baseline synchronization')
    await withServer('server-groq-invalid-key', { GROQ_API_KEY: ctx.bad.groq }, async ({ proc, api }) => {
      const res = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
      proof.confirm('the API answered 502 LLM_AUTH_FAILED (only produced after retrieval, from the provider\'s 401/403)', res.status === 502 && res.body?.code === 'LLM_AUTH_FAILED', `HTTP ${res.status} ${res.text.slice(0, 160)}`)
      proof.confirm('the server logged the real provider rejection (401/403)', logCount(proc, /LLM provider error (401|403):/) >= 1)
      assert.ok(!res.text.includes(ctx.bad.groq), 'the API key must never be echoed')
      assert.notEqual(res.body.grounded, true)
    })
  }, { skip: GROQ_SKIP })

  failureTest('REAL: 1 ms client timeout against the real Groq endpoint', 'Groq: a request timeout -> 504 LLM_TIMEOUT', async (proof) => {
    const { company } = need(ctx.base, 'the baseline synchronization')
    await withServer('server-groq-timeout-real', { LLM_TIMEOUT_MS: 1 }, async ({ proc, api }) => {
      const res = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
      proof.confirm('the API answered 504 LLM_TIMEOUT', res.status === 504 && res.body?.code === 'LLM_TIMEOUT', `HTTP ${res.status} ${res.text.slice(0, 160)}`)
      proof.confirm('the server logged the client-side timeout', logCount(proc, /LLM request timed out after 1 ms/) === 1)
    })
  }, { skip: GROQ_SKIP })

  failureTest('INJECTED: an endpoint that accepts the connection and never answers (blackhole)', 'Groq: a provider that never answers -> 504 LLM_TIMEOUT after the configured timeout, not a hang', async (proof) => {
    const { company } = need(ctx.base, 'the baseline synchronization')
    const blackhole = await startBlackholeServer()
    ctx.closers.push(() => blackhole.close())
    await withServer('server-groq-timeout-blackhole', { LLM_API_URL: blackhole.url, LLM_TIMEOUT_MS: 1500 }, async ({ proc, api }) => {
      const started = Date.now()
      const res = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
      const elapsed = Date.now() - started
      proof.confirm('the blackhole received the chat-completion request (retrieval had succeeded)', blackhole.hits.some((h) => h.startsWith('POST ')), blackhole.hits.join(','))
      proof.confirm('the API answered 504 LLM_TIMEOUT', res.status === 504 && res.body?.code === 'LLM_TIMEOUT', `HTTP ${res.status} ${res.text.slice(0, 160)}`)
      proof.confirm('the server waited for the timeout (>= 1.4 s) and gave up', elapsed >= 1400 && elapsed < 30000, `${elapsed} ms`)
      assert.equal(logCount(proc, /LLM request timed out after 1500 ms/), 1)
    })
  })

  recoveryTest('Groq: with the valid key the same question is answered (grounded, with citations) after all Groq failures', async () => {
    const { company, docs } = need(ctx.base, 'the baseline synchronization')
    need(docs, 'the baseline synchronization')
    await withServer('server-groq-recovered', {}, async ({ api }) => {
      const res = await api.post('/api/ask', { question: QUESTIONS.ownership.text }, { token: company.token })
      assert.equal(res.status, 200, res.text)
      assert.equal(res.body.grounded, true, `${res.body.reason} ${res.body.answer}`)
      assert.match(res.body.answer, QUESTIONS.ownership.expect)
      const ids = new Set(docs.map((d) => d.id))
      assert.ok(res.body.sources.length >= 1 && res.body.sources.every((s) => ids.has(s.documentId)))
    })
  }, { skip: GROQ_KEY_SKIP })

  // ================================================================================================ Synchronization: kill + restart

  failureTest('REAL: the server process is killed with SIGKILL in the middle of a synchronization (slow GitHub + slow NLP proxies only widen the window; they add no failure)', 'Synchronization: killing the server mid-sync leaves the repository SYNCING with partial data', async (proof) => {
    const baseDocs = need(ctx.base?.docs, 'the baseline synchronization').length
    const gh = await startForwardingProxy({ target: cfg.github.apiUrl, label: 'kill-github-proxy', delayMs: 700 })
    const nlp = await startForwardingProxy({ target: cfg.nlp.url, label: 'kill-nlp-proxy', delayMs: 2500 })
    ctx.closers.push(() => gh.close(), () => nlp.close())
    const overrides = { GITHUB_API_URL: gh.url, NLP_SERVICE_URL: nlp.url }
    const first = await startServer('server-kill-1', overrides)
    const { company, repo } = await newCompanyWithRepo(first.api, 'kill')
    ctx.kill = { company, repo, overrides, gh, nlp, baseDocs, first }

    await startSync(first.api, company, repo.id)
    // Wait until the sync is really inside the ingestion phase: at least one document stored, the sync still running.
    await waitFor(async () => (await ctx.prisma.document.count({ where: { companyId: company.companyId } })) >= 1, { timeoutMs: 240000, intervalMs: 100, label: 'the first document to be stored' })
    await first.proc.kill9()

    const row = await repoRow(repo.id)
    const stored = await ctx.prisma.document.count({ where: { companyId: company.companyId } })
    ctx.kill.storedAtKill = stored
    proof.confirm('the server process died from SIGKILL (a crash: no shutdown code ran)', first.proc.exit?.signal === 'SIGKILL', JSON.stringify(first.proc.exit))
    proof.confirm('the repository is still SYNCING in PostgreSQL (the job was lost, not finished)', row.syncStatus === 'SYNCING', `status ${row.syncStatus}`)
    proof.confirm('the sync was interrupted part-way: some documents stored, fewer than a complete sync', stored >= 1 && stored < baseDocs, `${stored} stored, a full sync has ${baseDocs}`)
    proof.confirm('the dead server never logged a finished sync', logCount(first.proc, /\[github-sync\] repo=.* status=/) === 0)
    assert.equal(row.lastSyncedAt, null)
    await assert.rejects(() => fetch(`${first.proc.baseUrl}/api/health`, { signal: AbortSignal.timeout(3000) }), 'the killed server must not answer any more')
  })

  recoveryTest('Synchronization: after the restart the interrupted job is detected and the repository becomes FAILED ("interrupted"), not SYNCING forever', async () => {
    const k = need(ctx.kill, 'the SIGKILL test')
    k.gh.setDelay(0) // the restarted server runs at full speed
    k.nlp.setDelay(0)
    k.second = await startServer('server-kill-2', k.overrides) // same database, same secrets: the old JWT stays valid
    const { proc, api } = k.second
    const status = await waitFor(async () => {
      const res = await api.get(`/api/github/repositories/${k.repo.id}/sync-status`, { token: k.company.token })
      return res.status === 200 && res.body.syncStatus === 'FAILED' ? res.body : null
    }, { timeoutMs: 60000, label: 'the interrupted sync to be marked FAILED' })
    assert.match(status.syncError, /interrupted/i)
    assert.equal(status.lastSyncedAt, null)
    // The startup rule (not the 15-minute stale rule) did it: the restarted process says so in its log.
    await waitFor(() => logCount(proc, /\[github-sync\] recovered \d+ interrupted sync\(s\)/) >= 1, { timeoutMs: 10000, label: 'the recovery log line of the restarted server' })
    const list = await api.get('/api/github/repositories', { token: k.company.token })
    assert.equal(list.body.repositories.find((r) => r.id === k.repo.id).syncStatus, 'FAILED')
  })

  recoveryTest('Synchronization: a new synchronization after the crash runs to SUCCEEDED and gets the complete document set', async (t) => {
    const k = need(ctx.kill, 'the SIGKILL test')
    const { api } = need(k.second, 'the restart test')
    const status = await syncAndWait(api, k.company, k.repo.id)
    assert.equal(status.syncStatus, 'SUCCEEDED', `${status.syncStatus} ${status.syncError}`)
    assert.equal(status.syncError, null)
    assert.ok(status.lastSyncedAt)
    k.syncedAfterCrash = true
    const docs = await docsOf(k.company.companyId)
    assert.equal(docs.length, k.baseDocs, 'the same repository gives the same documents as the baseline company: none missing, none duplicated')
    assert.equal(new Set(docs.map((d) => d.externalId)).size, docs.length)
    t.diagnostic(`documents stored before the crash: ${k.storedAtKill}; this sync: created=${status.lastSyncStats.created} skippedUnchanged=${status.lastSyncStats.skippedUnchanged} repaired=${status.lastSyncStats.repaired}`)
  })

  recoveryTest('Synchronization: after the crash NO document is left unindexed (every document has vectors in ChromaDB AND a processed graph in Neo4j)', async () => {
    // A document stored right before the kill but not yet indexed looks "unchanged" to the next sync. If a crash can
    // leave such a document behind for good, this test fails and lists it.
    const k = need(ctx.kill, 'the SIGKILL test')
    need(k.syncedAfterCrash, 'the post-crash synchronization')
    const docs = await docsOf(k.company.companyId)
    const notProcessed = docs.filter((d) => d.graphIngestion?.status !== 'processed').map((d) => `${d.externalId} (graph: ${d.graphIngestion?.status ?? 'no row'})`)
    assert.deepEqual(notProcessed, [], `documents without a processed graph after the post-crash sync: ${notProcessed.join(' | ')}`)
    const noVectors = []
    for (const doc of docs) {
      const v = await verifyDocumentVectors(ctx.chroma, doc)
      if (v.missing.length) noVectors.push(`${doc.externalId} (missing chunks ${v.missing})`)
    }
    assert.deepEqual(noVectors, [], `documents without complete vectors after the post-crash sync: ${noVectors.join(' | ')}`)
    assert.equal((await neoCounts(ctx.neo, k.company.companyId)).documents, docs.length, 'one Document node per document in Neo4j')
  })

  // ================================================================================================ secrets

  plainTest('no secret leaked on any failure path: no real or invented credential appears in any API response or server log of this file', async () => {
    const haystack = `${ctx.apis.map((a) => a.allText()).join('\n')}\n${ctx.procs.map((p) => p.lines.join('\n')).join('\n')}` // RAW log lines
    const secrets = [
      ...secretsOf(cfg).filter((s) => s.length >= 8).map((s) => ['a configured secret', s]),
      ['invented invalid GitHub PAT', ctx.bad.pat], ['invented invalid Groq key', ctx.bad.groq],
      ['invented wrong Neo4j password', ctx.bad.neoPassword], ['invented wrong embedding token', ctx.bad.embeddingToken],
    ]
    for (const [name, secret] of secrets) assert.ok(!haystack.includes(secret), `${name} (${secret.slice(0, 4)}...) was found in an API response or a server log`)
    assert.ok(ctx.apis.length >= 2 && ctx.procs.length >= 2, 'the scan must have covered the servers started by this file')
  })
})
