// REAL END-TO-END TEST of the GitHub GraphRAG pipeline. Tier 4 in docs/TEST_TIERS.md.
//
//   Nothing is mocked. This file starts the actual Express server as a CHILD PROCESS and talks to it only over HTTP:
//
//     test process --HTTP--> node src/index.js (child) --> real PostgreSQL     (E2E_DATABASE_URL, name must contain test|e2e)
//                                                      --> real ChromaDB        (inside the real embedding service)
//                                                      --> real Neo4j           (E2E_NEO4J_*)
//                                                      --> real NLP service     (spaCy pipeline)
//                                                      --> real GitHub REST API (real PAT, dedicated test repository)
//                                                      --> real Groq LLM        (E2E_GROQ_API_KEY)
//
//   The test process also reads the three stores DIRECTLY to verify what the server wrote.
//
// Run:   E2E_ENABLE=true E2E_DATABASE_URL=... (see docs/TEST_TIERS.md)  npm run test:e2e
// When any prerequisite is missing, EVERY test below is skipped with a "BLOCKED: <reason>" and the report runner lists
// them as BLOCKED. A blocked test is never counted as passed.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiClient } from './helpers/api.js'
import { prepareEnvironment } from './helpers/environment.js'
import { ISSUE_TITLE, PR_TITLE, QUESTIONS } from './helpers/fixtures.js'
import { ServerProcess } from './helpers/processes.js'
import { addRepository, connectGithub, githubDocuments, docsOfType, startSync, waitForSyncEnd } from './helpers/scenario.js'
import { Ownership, chromaClient, cleanupRun, neoCounts, openNeo4j, openPrisma, verifyDocumentVectors } from './helpers/stores.js'
import { secretsOf } from './helpers/e2eConfig.js'

const env = await prepareEnvironment(['postgres', 'neo4j', 'chroma', 'nlp', 'github', 'groq'])
const { cfg } = env
const SKIP = env.skipReason || false // "BLOCKED: ..." or false
const TIMEOUT = 600000

// Same chunking as the server child (the chunker reads these at call time).
process.env.CHUNK_SIZE = '1000'
process.env.CHUNK_OVERLAP = '200'

const ctx = {
  server: null, api: null, prisma: null, neo: null, chroma: null, owned: new Ownership(),
  A: null, B: null, C: null, // companies { token, companyId, ... }
  repoA: null, repoB: null,
  docsA: [], docsB: [], neoB: null, issueNumber: null, prNumber: null,
}
const t = (name, fn) => test(name, { skip: SKIP, timeout: TIMEOUT }, fn)
const repoLower = cfg.github.repo.toLowerCase()

describe('GitHub GraphRAG: real-service end-to-end', { skip: false }, () => {
  before(async () => {
    if (SKIP) return
    ctx.prisma = await openPrisma(cfg)
    ctx.neo = await openNeo4j(cfg)
    ctx.chroma = chromaClient(cfg)
    ctx.server = await new ServerProcess(cfg, { label: 'e2e-server' }).start()
    ctx.api = new ApiClient(ctx.server.baseUrl)
  })

  after(async () => {
    if (SKIP) return
    // Best-effort sweep (the last test already did the verified cleanup). Only companies registered by THIS run.
    const report = await cleanupRun({ owned: ctx.owned, prisma: ctx.prisma, neo: ctx.neo, chroma: ctx.chroma })
    if (report.errors.length) console.error('cleanup errors:', report.errors.join(' | '))
    await ctx.server?.stop()
    await ctx.neo?.close().catch(() => {})
    await ctx.prisma?.$disconnect().catch(() => {})
    await env.stopServices({ removeData: true })
  })

  t('the Express server runs as a separate real process and answers /api/health', async () => {
    assert.ok(ctx.server.child.pid && ctx.server.child.pid !== process.pid, 'server must be a child process')
    const res = await ctx.api.get('/api/health')
    assert.equal(res.status, 200)
    assert.equal(res.body.status, 'ok')
    assert.match(ctx.server.logText, /MemHub API running/)
    assert.doesNotMatch(ctx.server.logText, /Redis cache: connected/, 'no Redis in this run (cache must be off so every ask is a real retrieval)')
  })

  t('registers two companies and one empty company (real PostgreSQL)', async () => {
    ctx.A = await ctx.api.registerCompany('A')
    ctx.B = await ctx.api.registerCompany('B')
    ctx.C = await ctx.api.registerCompany('C-empty')
    for (const c of [ctx.A, ctx.B, ctx.C]) ctx.owned.add(c.companyId)
    assert.equal(new Set([ctx.A.companyId, ctx.B.companyId, ctx.C.companyId]).size, 3)
    const rows = await ctx.prisma.company.findMany({ where: { id: { in: [...ctx.owned.companyIds] } } })
    assert.equal(rows.length, 3)
    const graph = await ctx.api.get('/api/graph/status', { token: ctx.A.token })
    assert.equal(graph.body.enabled, true, 'Neo4j must be configured in the server under test')
    assert.equal(graph.body.connected, true, 'the server must reach the real Neo4j')
  })

  t('connects a real GitHub PAT for A and B; the token is encrypted and never returned', async () => {
    for (const c of [ctx.A, ctx.B]) {
      const res = await connectGithub(ctx.api, c, cfg.github.token)
      assert.equal(res.status, 201, res.text)
      assert.equal(res.body.connected, true)
      assert.ok(res.body.connection.githubLogin, 'GitHub login comes from the real GET /user')
      assert.ok(!res.text.includes(cfg.github.token), 'PAT must not be in the connect response')
      const row = await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: c.companyId } })
      assert.equal(row.status, 'CONNECTED')
      assert.ok(row.encryptedAccessToken && row.encryptedAccessToken !== cfg.github.token)
      assert.ok(!row.encryptedAccessToken.includes(cfg.github.token), 'PAT must not be stored in clear text')
      const view = await ctx.api.get('/api/github/connection', { token: c.token })
      assert.ok(!view.text.includes(cfg.github.token))
      assert.ok(!view.text.includes(row.encryptedAccessToken), 'ciphertext is not exposed either')
    }
    const none = await ctx.prisma.gitHubConnection.findUnique({ where: { companyId: ctx.C.companyId } })
    assert.equal(none, null, 'the empty company has no GitHub connection')
  })

  t('connects the SAME test repository to both companies', async () => {
    ctx.repoA = await addRepository(ctx.api, ctx.A, cfg.github.repo)
    ctx.repoB = await addRepository(ctx.api, ctx.B, cfg.github.repo)
    assert.equal(ctx.repoA.githubRepoId, ctx.repoB.githubRepoId, 'same GitHub repository')
    assert.notEqual(ctx.repoA.id, ctx.repoB.id, 'but one row per company')
    assert.equal(ctx.repoA.fullName.toLowerCase(), repoLower)
    const rows = await ctx.prisma.gitHubRepository.findMany({ where: { githubRepoId: ctx.repoA.githubRepoId, companyId: { in: [ctx.A.companyId, ctx.B.companyId] } } })
    assert.equal(rows.length, 2)
    const dup = await ctx.api.post('/api/github/repositories', { repository: cfg.github.repo }, { token: ctx.A.token })
    assert.equal(dup.status, 409, 'adding it twice to the same company is rejected')
  })

  t('synchronizes the repository for both companies (real GitHub -> PostgreSQL -> ChromaDB -> Neo4j)', async () => {
    await Promise.all([startSync(ctx.api, ctx.A, ctx.repoA.id), startSync(ctx.api, ctx.B, ctx.repoB.id)])
    const [a, b] = await Promise.all([
      waitForSyncEnd(ctx.api, ctx.A, ctx.repoA.id),
      waitForSyncEnd(ctx.api, ctx.B, ctx.repoB.id),
    ])
    for (const [label, s] of [['A', a], ['B', b]]) {
      assert.equal(s.syncStatus, 'SUCCEEDED', `company ${label}: ${s.syncStatus} - ${s.syncError} - ${JSON.stringify(s.lastSyncStats)}`)
      assert.equal(s.syncError, null)
      const st = s.lastSyncStats
      assert.ok(st.resources.docs >= 2, `README + runbook expected, got ${st.resources.docs}`)
      assert.ok(st.resources.issues >= 1 && st.resources.pullRequests >= 1 && st.resources.commits >= 1, JSON.stringify(st.resources))
      assert.equal(st.indexingFailed, 0)
      assert.equal(st.graphFailed, 0)
      assert.ok(st.indexed >= st.created, 'every created document was indexed')
      assert.ok(st.graphProcessed >= st.created, 'every created document was processed by NLP + Neo4j')
      assert.ok(s.lastSyncedAt, 'lastSyncedAt moves on a fully successful sync')
    }
  })

  t('PostgreSQL: GitHub documents, provenance metadata and graph-ingestion rows are correct and company-scoped', async () => {
    ctx.docsA = await githubDocuments(ctx.prisma, ctx.A.companyId)
    ctx.docsB = await githubDocuments(ctx.prisma, ctx.B.companyId)
    for (const [label, docs, company, repo, other] of [['A', ctx.docsA, ctx.A, ctx.repoA, ctx.repoB], ['B', ctx.docsB, ctx.B, ctx.repoB, ctx.repoA]]) {
      const types = new Set(docs.map((d) => d.sourceType))
      for (const type of ['repo_info', 'readme', 'doc', 'issue', 'pull_request', 'commit']) assert.ok(types.has(type), `company ${label} is missing a "${type}" document (has: ${[...types].join(', ')})`)
      assert.equal(new Set(docs.map((d) => d.externalId)).size, docs.length, 'externalIds are unique')
      for (const d of docs) {
        assert.equal(d.companyId, company.companyId)
        assert.equal(d.githubRepositoryId, repo.id)
        assert.ok(d.externalId.startsWith(`github:${repo.id}:`), d.externalId)
        assert.ok(!d.externalId.includes(other.id), 'no reference to the other company repository row')
        assert.equal(d.source, 'GITHUB')
        assert.equal(d.cloudinaryUrl, null)
        assert.equal(String(d.sourceMetadata.repoName).toLowerCase(), repoLower)
        assert.match(d.sourceUrl, new RegExp(`^https://github\\.com/${repoLower.replace(/[.]/g, '\\.')}`, 'i'))
        assert.ok(d.extractedText.length > 20)
        assert.equal(d.graphIngestion?.status, 'processed', `${d.externalId}: graph status ${d.graphIngestion?.status} ${d.graphIngestion?.errorCode ?? ''}`)
      }
      const readme = docsOfType(docs, 'readme')[0]
      assert.match(readme.extractedText, /Payments Guild/)
      const runbook = docs.find((d) => d.sourceType === 'doc' && d.sourceMetadata.filePath === 'docs/runbook.md')
      assert.ok(runbook, 'docs/runbook.md was imported')
      const issue = docs.find((d) => d.sourceType === 'issue' && d.originalName.includes(ISSUE_TITLE))
      const pr = docs.find((d) => d.sourceType === 'pull_request' && d.originalName.includes(PR_TITLE))
      assert.ok(issue && pr, 'seeded issue and pull request were imported')
      assert.match(pr.extractedText, new RegExp(`Fixes #${issue.sourceMetadata.issueNumber}\\b`))
      assert.ok(docsOfType(docs, 'commit').length >= 1)
      assert.match(issue.extractedText, /Reproduced on staging/, 'issue comments are imported')
      if (label === 'A') { ctx.issueNumber = issue.sourceMetadata.issueNumber; ctx.prNumber = pr.sourceMetadata.prNumber }
      else assert.equal(issue.sourceMetadata.issueNumber, ctx.issueNumber, 'same repository gives the same issue number')
    }
    const idsA = new Set(ctx.docsA.map((d) => d.id))
    assert.ok(ctx.docsB.every((d) => !idsA.has(d.id)), 'the two companies share no Document row')
    assert.equal(ctx.docsA.length, ctx.docsB.length, 'same repository -> same number of documents')
    assert.equal(await ctx.prisma.document.count({ where: { companyId: ctx.C.companyId } }), 0, 'the empty company has no documents')
  })

  t('ChromaDB: every chunk of every document is indexed under the right company (and only there)', async () => {
    let chunks = 0
    for (const docs of [ctx.docsA, ctx.docsB]) {
      for (const doc of docs) {
        const v = await verifyDocumentVectors(ctx.chroma, doc)
        assert.deepEqual(v.missing, [], `${doc.externalId}: chunks not found in ChromaDB: ${v.missing}`)
        assert.equal(v.foreign, 0, 'a search for this company returned a chunk of another company')
        assert.ok(v.expected >= 1)
        chunks += v.expected
      }
    }
    assert.ok(chunks >= ctx.docsA.length * 2 - 1)
    const readme = docsOfType(ctx.docsA, 'readme')[0]
    assert.deepEqual(await ctx.chroma.search(ctx.C.companyId, readme.extractedText.slice(0, 300), 20), [], 'the empty company sees no vectors at all')
    const hitsA = await ctx.chroma.search(ctx.A.companyId, 'Orion Billing Payments Guild deployment', 20)
    const idsA = new Set(ctx.docsA.map((d) => d.id))
    assert.ok(hitsA.length > 0 && hitsA.every((h) => h.metadata.companyId === ctx.A.companyId && idsA.has(h.metadata.documentId)))
  })

  t('Neo4j: documents, chunks, entities and GitHub relationships (CREATED, RESOLVED) exist per company with real evidence', async () => {
    for (const [label, company, docs] of [['A', ctx.A, ctx.docsA], ['B', ctx.B, ctx.docsB]]) {
      const c = company.companyId
      const counts = await neoCounts(ctx.neo, c)
      assert.equal(counts.documents, docs.length, `company ${label}: one Document node per synced document`)
      assert.ok(counts.chunks >= docs.length)
      assert.ok(counts.entities > 0)
      assert.ok(counts.relationships >= 2, `company ${label}: expected at least CREATED + RESOLVED, got ${counts.relationships}`)
      const byId = new Map(docs.map((d) => [d.id, d]))

      // PR -RESOLVED-> Issue, from "Fixes #N" in the PR body.
      const resolved = await ctx.neo.run(
        `MATCH (s:Entity {companyId: $c})-[r:RESOLVED]->(t:Entity {companyId: $c})
         WHERE r.companyId = $c AND r.trigger = 'github_closing_keyword'
         RETURN s.normalizedKey AS source, t.normalizedKey AS target, t.scope AS targetScope, r.evidence AS evidence, r.documentId AS documentId`, { c })
      // normalizedKey is the stable identity ("pr #12", "issue #7"); the display name may differ in capitalisation.
      const fix = resolved.find((r) => r.source === `pr #${ctx.prNumber}` && r.target === `issue #${ctx.issueNumber}`)
      assert.ok(fix, `company ${label}: expected PR #${ctx.prNumber} -RESOLVED-> Issue #${ctx.issueNumber}; found ${JSON.stringify(resolved.map((r) => `${r.source}->${r.target}`))}`)
      assert.equal(fix.targetScope, 'repo', 'issue numbers are scoped to their repository')
      assert.equal(byId.get(fix.documentId)?.sourceType, 'pull_request', 'the fact points at the PR document of THIS company')
      assert.match(fix.evidence, new RegExp(`Fixes #${ctx.issueNumber}\\b`))

      // @author -CREATED-> Issue, from the "- Author:" line.
      const issueDoc = docs.find((d) => d.sourceType === 'issue' && d.originalName.includes(ISSUE_TITLE))
      const created = await ctx.neo.run(
        `MATCH (p:Entity {companyId: $c, type: 'PERSON'})-[r:CREATED]->(i:Entity {companyId: $c, normalizedKey: $issue})
         WHERE r.companyId = $c AND r.trigger = 'github_metadata'
         RETURN p.normalizedKey AS author, p.scope AS scope, r.evidence AS evidence, r.documentId AS documentId`, { c, issue: `issue #${ctx.issueNumber}` })
      assert.ok(created.length >= 1, `company ${label}: no CREATED relationship into Issue #${ctx.issueNumber}`)
      assert.ok(created.some((r) => r.author === String(issueDoc.sourceMetadata.author).toLowerCase() && r.documentId === issueDoc.id), JSON.stringify(created))
      assert.equal(created[0].scope, 'company', '@login identifies one person company-wide')

      // Every structured fact's evidence is a line that really occurs in the PostgreSQL document it points at.
      const facts = [...resolved, ...created]
      for (const f of facts) assert.ok(byId.get(f.documentId)?.extractedText.includes(f.evidence), `evidence not found in its document: ${f.evidence}`)

      // Tenant isolation inside Neo4j: no node or edge of this company touches another company's data.
      const leaks = await ctx.neo.run(
        `MATCH (a)-[r]->(b) WHERE r.companyId = $c AND (a.companyId <> $c OR b.companyId <> $c) RETURN count(r) AS n`, { c })
      assert.equal(leaks[0].n, 0, 'relationship crossing company boundary')
      const foreign = await ctx.neo.run(`MATCH (e:Entity {companyId: $c}) WHERE NOT e.uid STARTS WITH $prefix RETURN count(e) AS n`, { c, prefix: `${c}:` })
      assert.equal(foreign[0].n, 0, 'entity uid not prefixed with its company id')
      if (label === 'B') ctx.neoB = counts
    }
    assert.deepEqual(await neoCounts(ctx.neo, ctx.C.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 }, 'the empty company has no graph data')
  })

  t('/api/search: GitHub citations come from PostgreSQL provenance (repository, type, URL, identifiers)', async () => {
    const res = await ctx.api.post('/api/search', { query: 'Orion Billing gateway timeout pull request', limit: 8 }, { token: ctx.A.token })
    assert.equal(res.status, 200)
    assert.ok(res.body.results.length > 0)
    const idsA = new Set(ctx.docsA.map((d) => d.id))
    for (const r of res.body.results) {
      assert.ok(idsA.has(r.documentId), 'search result belongs to company A')
      assert.equal(r.source, 'GITHUB')
      assert.match(r.sourceUrl, /^https:\/\/github\.com\//)
      assert.equal(String(r.sourceMetadata.repoName).toLowerCase(), repoLower)
    }
    const pr = res.body.results.find((r) => r.sourceType === 'pull_request')
    if (pr) {
      assert.equal(pr.sourceMetadata.prNumber, ctx.prNumber)
      assert.equal(pr.sourceUrl.toLowerCase(), `https://github.com/${repoLower}/pull/${ctx.prNumber}`)
    }
  })

  const askAs = (company, question) => ctx.api.post('/api/ask', { question: question.text }, { token: company.token })
  const assertGithubSources = (res, docs, label) => {
    const ids = new Set(docs.map((d) => d.id))
    assert.ok(res.body.sources.length >= 1, `${label}: at least one citation`)
    for (const s of res.body.sources) {
      assert.ok(ids.has(s.documentId), `${label}: citation ${s.documentId} is not a document of this company`)
      assert.equal(s.source, 'GITHUB')
      assert.match(s.sourceUrl, /^https:\/\/github\.com\//)
      assert.equal(String(s.sourceMetadata.repoName).toLowerCase(), repoLower)
      assert.ok(['repo_info', 'readme', 'doc', 'issue', 'pull_request', 'commit'].includes(s.sourceType), s.sourceType)
      assert.ok(['chunk', 'graph'].includes(s.kind))
    }
  }

  t('/api/ask (company A): grounded answer with GitHub evidence and citations (real Groq)', async () => {
    const res = await askAs(ctx.A, QUESTIONS.ownership)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.grounded, true, `not grounded: ${res.body.reason} ${res.body.answer}`)
    assert.match(res.body.answer, QUESTIONS.ownership.expect, `unexpected answer: ${res.body.answer}`)
    assert.equal(res.body.retrieval.vector.status, 'ok')
    assert.ok(res.body.retrieval.vector.chunks >= 1)
    assert.equal(res.body.retrieval.graph.status, 'ok')
    assertGithubSources(res, ctx.docsA, 'ownership question')
    assert.ok(res.body.sources.some((s) => ['readme', 'doc'].includes(s.sourceType)), 'the README or runbook is cited')
    assert.ok(res.body.sources.every((s) => s.chunkIndex >= 0 && typeof s.text === 'string' && s.text.length > 0))
  })

  t('/api/ask: GraphRAG evidence - the PR -RESOLVED-> Issue fact reaches the answer context and the citations', async () => {
    const res = await askAs(ctx.A, QUESTIONS.fix)
    assert.equal(res.status, 200, res.text)
    assert.equal(res.body.grounded, true, `not grounded: ${res.body.reason} ${res.body.answer}`)
    assert.match(res.body.answer, QUESTIONS.fix.expect)
    assertGithubSources(res, ctx.docsA, 'fix question')
    assert.equal(res.body.retrieval.graph.status, 'ok')
    assert.ok(res.body.retrieval.graph.facts >= 1, 'graph facts were used')
    const pr = res.body.sources.find((s) => s.sourceType === 'pull_request')
    assert.ok(pr, `the pull request is cited; got ${res.body.sources.map((s) => s.sourceType)}`)
    assert.equal(pr.sourceMetadata.prNumber, ctx.prNumber)
    assert.equal(pr.sourceUrl.toLowerCase(), `https://github.com/${repoLower}/pull/${ctx.prNumber}`)
    const facts = res.body.sources.flatMap((s) => s.graphFacts || [])
    const prName = new RegExp(`^(pr|pull request) #${ctx.prNumber}$`, 'i')
    const issueName = new RegExp(`^issue #${ctx.issueNumber}$`, 'i')
    assert.ok(facts.some((f) => f.relationship === 'RESOLVED' && prName.test(f.subject) && issueName.test(f.object)), `graph facts: ${JSON.stringify(facts)}`)
  })

  t('cross-company isolation: B only ever sees B documents; the empty company gets "not indexed" and no sources', async () => {
    const b = await askAs(ctx.B, QUESTIONS.ownership)
    assert.equal(b.status, 200, b.text)
    assert.equal(b.body.grounded, true)
    assertGithubSources(b, ctx.docsB, 'company B')
    const idsA = new Set(ctx.docsA.map((d) => d.id))
    assert.ok(b.body.sources.every((s) => !idsA.has(s.documentId)), 'company B cited a company A document')

    const c = await askAs(ctx.C, QUESTIONS.ownership)
    assert.equal(c.status, 200, c.text)
    assert.equal(c.body.grounded, false)
    assert.equal(c.body.reason, 'not_indexed')
    assert.deepEqual(c.body.sources, [])
    const search = await ctx.api.post('/api/search', { query: 'Orion Billing Payments Guild' }, { token: ctx.C.token })
    assert.deepEqual(search.body.results, [])

    // Company C (an admin, but of ANOTHER company) cannot reach company A's resources by id.
    const aDoc = ctx.docsA[0]
    const [entity] = await ctx.neo.run('MATCH (e:Entity {companyId: $c}) RETURN e.uid AS uid LIMIT 1', { c: ctx.A.companyId })
    const attempts = [
      ['GET', `/api/github/repositories/${ctx.repoA.id}/sync-status`, [404]],
      ['DELETE', `/api/github/repositories/${ctx.repoA.id}`, [404]],
      ['POST', `/api/github/repositories/${ctx.repoA.id}/sync`, [400, 404]], // 400: C has no GitHub connection; either way not started
      ['GET', `/api/documents/${aDoc.id}`, [404]],
      ['GET', `/api/graph/nodes/${encodeURIComponent(entity.uid)}`, [404]],
    ]
    for (const [method, path, ok] of attempts) {
      const res = await ctx.api.request(method, path, { token: ctx.C.token, body: method === 'POST' ? {} : undefined })
      assert.ok(ok.includes(res.status), `${method} ${path} as company C answered ${res.status}, expected ${ok}`)
    }
    // ... and the attempts changed nothing.
    assert.equal((await githubDocuments(ctx.prisma, ctx.A.companyId)).length, ctx.docsA.length)
    assert.equal(await ctx.prisma.gitHubRepository.count({ where: { id: ctx.repoA.id } }), 1)
  })

  t('deleting Company A\'s repository removes A everywhere (PostgreSQL, ChromaDB, Neo4j) and leaves Company B untouched', async () => {
    const before = { docsB: ctx.docsB.length, neoB: ctx.neoB }
    const del = await ctx.api.del(`/api/github/repositories/${ctx.repoA.id}`, { token: ctx.A.token })
    assert.equal(del.status, 200, del.text)

    // PostgreSQL
    assert.equal(await ctx.prisma.document.count({ where: { companyId: ctx.A.companyId } }), 0)
    assert.equal(await ctx.prisma.gitHubRepository.count({ where: { id: ctx.repoA.id } }), 0)
    assert.equal(await ctx.prisma.graphIngestion.count({ where: { companyId: ctx.A.companyId } }), 0)
    // ChromaDB: not a single chunk of A is found any more, whatever we search for
    for (const doc of ctx.docsA) {
      const hits = await ctx.chroma.search(ctx.A.companyId, doc.extractedText.slice(0, 400), 20)
      assert.deepEqual(hits.filter((h) => h.metadata.documentId === doc.id), [], `${doc.externalId} still has vectors`)
    }
    assert.deepEqual(await ctx.chroma.search(ctx.A.companyId, 'Orion Billing Payments Guild', 20), [], 'no vector of company A remains')
    // Neo4j
    assert.deepEqual(await neoCounts(ctx.neo, ctx.A.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 }, 'no graph data of company A remains')
    const ask = await askAs(ctx.A, QUESTIONS.ownership)
    assert.equal(ask.body.grounded, false)
    assert.equal(ask.body.reason, 'not_indexed')

    // Company B: identical to before.
    const docsB = await githubDocuments(ctx.prisma, ctx.B.companyId)
    assert.equal(docsB.length, before.docsB)
    assert.deepEqual(docsB.map((d) => d.id).sort(), ctx.docsB.map((d) => d.id).sort())
    for (const doc of docsB) {
      const v = await verifyDocumentVectors(ctx.chroma, doc)
      assert.deepEqual(v.missing, [], `company B lost vectors of ${doc.externalId}`)
    }
    assert.deepEqual(await neoCounts(ctx.neo, ctx.B.companyId), before.neoB, 'company B graph unchanged')
    const askB = await askAs(ctx.B, QUESTIONS.ownership)
    assert.equal(askB.body.grounded, true, `company B can still be answered: ${askB.text}`)
    assertGithubSources(askB, ctx.docsB, 'company B after A was deleted')
  })

  t('no secret leaked: the GitHub PAT, Groq key and encryption key appear in no API response and no server log', async () => {
    const haystack = `${ctx.api.allText()}\n${ctx.server.lines.join('\n')}` // RAW log lines, not the redacted view
    for (const [name, secret] of [['GitHub PAT', cfg.github.token], ['Groq API key', cfg.groqApiKey], ['token encryption key', cfg.tokenEncryptionKey], ['JWT access secret', cfg.jwtAccessSecret]]) {
      assert.ok(!haystack.includes(secret), `${name} was found in an API response or in the server log`)
    }
    for (const secret of secretsOf(cfg)) {
      if (secret === cfg.neo4j.password || secret === cfg.embedding.token || secret === cfg.nlp.token) assert.ok(!haystack.includes(secret), 'an internal service secret was found in an API response or the server log')
    }
  })

  t('cleanup: removes only what this run created, and verifies it', async () => {
    const del = await ctx.api.del(`/api/github/repositories/${ctx.repoB.id}`, { token: ctx.B.token })
    assert.equal(del.status, 200, del.text)
    assert.deepEqual(await neoCounts(ctx.neo, ctx.B.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 })
    const report = await cleanupRun({ owned: ctx.owned, prisma: ctx.prisma, neo: ctx.neo, chroma: ctx.chroma })
    assert.deepEqual(report.errors, [])
    assert.equal(report.companies, 3)
    for (const c of [ctx.A, ctx.B, ctx.C]) {
      assert.equal(await ctx.prisma.company.count({ where: { id: c.companyId } }), 0)
      assert.equal(await ctx.prisma.user.count({ where: { companyId: c.companyId } }), 0)
      assert.deepEqual(await neoCounts(ctx.neo, c.companyId), { documents: 0, chunks: 0, entities: 0, relationships: 0 })
      assert.deepEqual(await ctx.chroma.search(c.companyId, 'Orion Billing', 20), [])
    }
    ctx.owned.companyIds.clear() // the `after` sweep has nothing left to do
  })
})
