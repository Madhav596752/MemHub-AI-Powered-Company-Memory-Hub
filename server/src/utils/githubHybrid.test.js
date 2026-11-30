// GitHub documents through the EXISTING hybrid GraphRAG pipeline, end to end:
//
//   GitHub normalizers -> chunker -> indexDocument (embedding/Chroma HTTP service)  -> searchChunks
//                                 -> processDocumentGraph (NLP HTTP service -> Neo4j) -> retrieveGraphFacts
//   retrieveHybridContext(): vector + graph + PostgreSQL ownership verification (the retrieval half of POST /api/ask)
//
// REAL code: githubSync normalizers, chunker, vectorStore, nlpClient, githubGraph, graphIngest, graphStore, graphRetrieval,
//            hybridRetrieval, citations.
// FAKE (no network, no credentials): the embedding/Chroma service (HTTP, applies the company filter like the real one),
//            the NLP service (HTTP), Neo4j (in-memory, test-helpers/fakeGraphDb.js) and PostgreSQL (in-memory).
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { clearGraphEnv, setGraphEnv } from '../test-helpers/fakeNeo4j.js'
import { makeFakeGraphDb } from '../test-helpers/fakeGraphDb.js'

process.env.EMBEDDING_SERVICE_TOKEN = 'embed-token'
process.env.NLP_SERVICE_TOKEN = 'nlp-token'
process.env.CHUNK_SIZE = '1000'
process.env.CHUNK_OVERLAP = '200'

// ---------- in-memory PostgreSQL: documents + the same companyId rule as the real query ----------
const DOCS = []
const prismaFake = {
  document: {
    findMany: async ({ where, select }) =>
      // like Prisma: a `where` WITHOUT companyId matches the rows of every company
      DOCS.filter((d) => where.id.in.includes(d.id) && (where.companyId === undefined || d.companyId === where.companyId))
        .map((d) => Object.fromEntries(Object.entries(d).filter(([k]) => (select ? select[k] : true)))),
  },
  graphIngestion: { upsert: async () => {} },
}
mock.module('../prisma.js', { defaultExport: prismaFake })

const { normalizeDocFile, normalizeIssue, normalizePullRequest, normalizeCommit } = await import('./githubSync.js')
const { chunkDocument } = await import('./chunker.js')
const { indexDocument } = await import('./vectorStore.js')
const { processDocumentGraph } = await import('./graphIngest.js')
const { retrieveHybridContext } = await import('./hybridRetrieval.js')
const { retrieveGraphFacts } = await import('./graphRetrieval.js')
const { setDriverForTests } = await import('./neo4j.js')

// ---------- fake embedding / Chroma service ----------
const chroma = { records: [], leaky: false }
const STOP = new Set(['the', 'and', 'for', 'are', 'what', 'how', 'can', 'does', 'our', 'with', 'that', 'from', 'was', 'who', 'which'])
const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((w) => !STOP.has(w)) ?? [])
const embedServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.headers['x-internal-token'] !== 'embed-token') return send(401, { detail: 'invalid internal token' })
    const body = JSON.parse(raw || '{}')
    if (req.url === '/index') {
      chroma.records = chroma.records.filter((r) => !(r.metadata.companyId === body.companyId && r.metadata.documentId === body.documentId))
      for (const c of body.chunks) {
        chroma.records.push({
          id: `${body.companyId}:${body.documentId}:${c.chunkIndex}`, text: c.text,
          metadata: { companyId: body.companyId, documentId: body.documentId, documentName: body.documentName, chunkIndex: c.chunkIndex, startChar: c.startChar, endChar: c.endChar },
        })
      }
      return send(200, { chunksStored: body.chunks.length })
    }
    if (req.url === '/search') {
      const q = words(body.query)
      const pool = chroma.leaky ? chroma.records : chroma.records.filter((r) => r.metadata.companyId === body.companyId)
      const results = pool
        .map((r) => ({ r, distance: 1 - (q.size ? [...words(r.text)].filter((w) => q.has(w)).length / q.size : 0) }))
        .sort((a, b) => a.distance - b.distance).slice(0, body.topK)
        .map(({ r, distance }) => ({ text: r.text, metadata: r.metadata, distance }))
      return send(200, { results })
    }
    return send(404, { detail: 'not found' })
  })
})
await new Promise((r) => embedServer.listen(0, '127.0.0.1', r))
process.env.EMBEDDING_SERVICE_URL = `http://127.0.0.1:${embedServer.address().port}`

// ---------- fake NLP service: prose facts only (what the real service would find in the README text) ----------
const nlpServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const body = JSON.parse(raw)
    const results = body.chunks.map((c) => {
      const entities = []
      const relationships = []
      if (c.text.includes('The Widget Team worked on Project Phoenix')) {
        entities.push({ id: 'entity_1', text: 'Widget Team', type: 'TEAM', normalized: 'Widget Team', confidence: 0.95 })
        entities.push({ id: 'entity_2', text: 'Project Phoenix', type: 'PROJECT', normalized: 'Project Phoenix', confidence: 0.95 })
        relationships.push({ source: 'entity_1', target: 'entity_2', type: 'WORKED_ON', confidence: 0.95, evidence: 'The Widget Team worked on Project Phoenix, the widget factory.' })
      }
      const issue = /# Issue #(\d+)/.exec(c.text)
      if (issue) entities.push({ id: 'entity_9', text: `Issue #${issue[1]}`, type: 'ISSUE', normalized: `Issue #${issue[1]}`, confidence: 0.9 })
      const pr = /# Pull Request #(\d+)/.exec(c.text)
      if (pr) entities.push({ id: 'entity_8', text: `Pull Request #${pr[1]}`, type: 'ISSUE', normalized: `Pull Request #${pr[1]}`, confidence: 0.9 })
      return { chunkId: c.chunkId, chunkIndex: c.chunkIndex, entities, relationships }
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results, failed: [] }))
  })
})
await new Promise((r) => nlpServer.listen(0, '127.0.0.1', r))
process.env.NLP_SERVICE_URL = `http://127.0.0.1:${nlpServer.address().port}`

const { db: graph, driver } = makeFakeGraphDb()
setGraphEnv()
setDriverForTests(driver)
test.after(() => {
  for (const s of [embedServer, nlpServer]) { s.closeAllConnections?.(); s.close() }
  setDriverForTests(null)
  clearGraphEnv()
})

// ---------- the GitHub world: two companies, one of them with the SAME repository name and issue number ----------
const repo = (id, fullName) => {
  const [owner, name] = fullName.split('/')
  return { id, fullName, owner, name, repoUrl: `https://github.com/${fullName}`, defaultBranch: 'main' }
}
const WIDGETS = repo('r1', 'acme/widgets')
const GADGETS = repo('r2', 'acme/gadgets')
const B_WIDGETS = repo('r3', 'acme/widgets') // company B's own repository that happens to have the same name

let seq = 0
function toRow(companyId, repoDb, item) {
  const id = `doc-${(seq += 1)}`
  const row = {
    id, companyId, source: 'GITHUB', externalId: item.externalId, originalName: item.originalName, extractedText: item.extractedText,
    sourceType: item.sourceType, sourceUrl: item.sourceUrl, sourceMetadata: item.sourceMetadata, githubRepositoryId: repoDb.id,
  }
  DOCS.push(row)
  return row
}
const issue = (r, n, title, body, login) => normalizeIssue(r, { number: n, title, state: 'open', body, user: { login }, labels: [{ name: 'bug' }], created_at: '2026-10-20T09:00:00Z', updated_at: '2026-10-21T09:00:00Z', html_url: `${r.repoUrl}/issues/${n}` }, [])
const pr = (r, n, title, body, login) => normalizePullRequest(r, { number: n, title, state: 'closed', merged_at: '2026-10-22T08:00:00Z', body, user: { login }, labels: [], head: { ref: 'fix' }, base: { ref: 'main' }, created_at: '2026-10-21T12:00:00Z', updated_at: '2026-10-22T08:00:00Z', html_url: `${r.repoUrl}/pull/${n}` }, [])

const A = 'company-A'
const B = 'company-B'
const readme = toRow(A, WIDGETS, normalizeDocFile(WIDGETS, 'README.md', '# Widgets\n\nWidgets are produced by the Widget Team. The Widget Team worked on Project Phoenix, the widget factory. Deploys run every Friday.', null, '2026-11-01T10:00:00Z'))
const guide = toRow(A, WIDGETS, normalizeDocFile(WIDGETS, 'docs/guide.md', '# Guide\n\nRun make widgets to build the widgets.', null, '2026-11-01T10:00:00Z'))
const issue7 = toRow(A, WIDGETS, issue(WIDGETS, 7, 'Login fails', 'Users cannot log in after the Friday deploy.', 'priya'))
const pr12 = toRow(A, WIDGETS, pr(WIDGETS, 12, 'Fix login', 'Fixes #7\n\nReverts the redirect change.', 'omar'))
const commit = toRow(A, WIDGETS, normalizeCommit(WIDGETS, { sha: 'c0ffee1234567890', html_url: `${WIDGETS.repoUrl}/commit/c0ffee1234567890`, author: { login: 'omar' }, commit: { message: 'Fix login redirect\n\nCloses #7 by restoring the old redirect.', author: { name: 'Omar', date: '2026-10-22T07:59:00Z' } } }))
const gadgetsIssue7 = toRow(A, GADGETS, issue(GADGETS, 7, 'Gadget battery drains', 'The gadget battery drains overnight.', 'sam'))
const bIssue7 = toRow(B, B_WIDGETS, issue(B_WIDGETS, 7, 'Secret rotation', 'CONFIDENTIAL-B credentials rotate monthly after the deploy.', 'mallory'))
const bPr = toRow(B, B_WIDGETS, pr(B_WIDGETS, 12, 'Rotate keys', 'Fixes #7 for company B only.', 'mallory'))

const ingestStats = { vectors: new Map(), graph: new Map() }
await (async () => {
  for (const d of DOCS) {
    ingestStats.vectors.set(d.id, await indexDocument(d))
    ingestStats.graph.set(d.id, await processDocumentGraph(d))
  }
})()

const SETTINGS = { topK: 5, minScore: 0.25, maxContextChars: 6000, graphConfig: { maxFacts: 8, maxContextChars: 1500, evidenceChars: 500 } }
const hybrid = (companyId, question, over = {}) => retrieveHybridContext({ prisma: prismaFake, companyId, question, ...SETTINGS, ...over })

// =====================================================================================================
// STEP 2 - verify the indexing really happened (stored data, not "the function was called")
// =====================================================================================================

test('indexing: every GitHub document produced chunks, embeddings records and a processed graph', () => {
  for (const d of DOCS) {
    const expected = chunkDocument(d).length
    assert.ok(expected >= 1, `${d.originalName} has chunks`)
    assert.equal(ingestStats.vectors.get(d.id), expected, `${d.originalName}: all chunks stored`)
    const stored = chroma.records.filter((r) => r.metadata.companyId === d.companyId && r.metadata.documentId === d.id)
    assert.equal(stored.length, expected, `${d.originalName}: Chroma records exist`)
    assert.deepEqual(stored.map((r) => r.metadata.chunkIndex).sort((a, b) => a - b), [...Array(expected).keys()])
    assert.ok(stored.every((r) => r.id === `${d.companyId}:${d.id}:${r.metadata.chunkIndex}`), 'record id = companyId:documentId:chunkIndex')
    assert.equal(ingestStats.graph.get(d.id).status, 'processed', `${d.originalName}: graph processed`)
  }
})

test('indexing: the indexed text carries the GitHub provenance a human (and the LLM) can read', () => {
  const text = (doc) => chroma.records.filter((r) => r.metadata.documentId === doc.id).map((r) => r.text).join('\n')
  assert.match(text(readme), /Repository: acme\/widgets/)
  assert.match(text(readme), /URL: https:\/\/github\.com\/acme\/widgets\/blob\/main\/README\.md/)
  assert.match(text(issue7), /# Issue #7: Login fails/)
  assert.match(text(issue7), /URL: https:\/\/github\.com\/acme\/widgets\/issues\/7/)
  assert.match(text(pr12), /Fixes #7/)
  assert.match(text(commit), /Commit SHA: c0ffee1234567890/)
})

test('indexing: the graph holds the GitHub documents, chunks, entities and relationships under the right company', () => {
  for (const d of DOCS) {
    const node = graph.documents.get(`${d.companyId}:${d.id}`)
    assert.ok(node, `${d.originalName}: Document node`)
    assert.equal(node.companyId, d.companyId)
  }
  assert.ok([...graph.chunks.values()].every((c) => c.uid.startsWith(`${c.companyId}:`)), 'chunk uids carry their company')
  assert.ok([...graph.entities.values()].every((e) => e.uid.startsWith(`${e.companyId}:`)), 'entity uids carry their company')
  assert.ok(graph.edges.every((e) => e.sourceUid.startsWith(`${e.companyId}:`) && e.targetUid.startsWith(`${e.companyId}:`)), 'edges never cross companies')
  const names = (companyId) => new Set([...graph.entities.values()].filter((e) => e.companyId === companyId).map((e) => e.name))
  for (const n of ['Widget Team', 'Project Phoenix', 'Issue #7', 'PR #12', '@priya', '@omar', 'Commit c0ffee1']) assert.ok(names(A).has(n), `company A graph has ${n}`)
  assert.ok(!names(A).has('@mallory'), 'company B people are not in A')
  const fact = (from, type, to, doc) => graph.edges.find((e) => e.type === type && graph.entities.get(e.sourceUid)?.name === from && graph.entities.get(e.targetUid)?.name === to && e.documentId === doc.id)
  assert.ok(fact('Widget Team', 'WORKED_ON', 'Project Phoenix', readme), 'prose relationship from the README')
  assert.ok(fact('@priya', 'CREATED', 'Issue #7', issue7), 'issue author (GitHub metadata)')
  assert.ok(fact('@omar', 'CREATED', 'PR #12', pr12), 'PR author (GitHub metadata)')
  assert.ok(fact('PR #12', 'RESOLVED', 'Issue #7', pr12), '"Fixes #7" in the PR')
  assert.ok(fact('Commit c0ffee1', 'RESOLVED', 'Issue #7', commit), '"Closes #7" in the commit message')
})

test('indexing: every graph relationship keeps its source document and a line that really occurs in that document', () => {
  for (const e of graph.edges) {
    const doc = DOCS.find((d) => d.id === e.documentId)
    assert.ok(doc, 'edge points at a PostgreSQL document')
    assert.equal(doc.companyId, e.companyId)
    assert.ok(typeof e.chunkIndex === 'number')
    assert.ok(doc.extractedText.includes(e.evidence), `evidence is a real excerpt of ${doc.originalName}: "${e.evidence}"`)
  }
})

test('indexing: every Neo4j statement is company-scoped', () => {
  const calls = driver.state.calls
  assert.ok(calls.length > 0)
  for (const c of calls) {
    assert.match(c.cypher, /companyId/, 'statement filters on companyId')
    assert.ok(c.params.companyId === A || c.params.companyId === B, 'companyId parameter present')
  }
})

test('identity: "issue #7" of two repositories (same company) are different graph entities; the same repo shares one', () => {
  const issueEntities = [...graph.entities.values()].filter((e) => e.companyId === A && e.name === 'Issue #7')
  assert.equal(issueEntities.length, 2, 'widgets #7 and gadgets #7')
  const widgetsIssue = graph.edges.find((e) => e.documentId === issue7.id && e.type === 'CREATED').targetUid
  const prTarget = graph.edges.find((e) => e.documentId === pr12.id && e.type === 'RESOLVED').targetUid
  const commitTarget = graph.edges.find((e) => e.documentId === commit.id && e.type === 'RESOLVED').targetUid
  const gadgetsTarget = graph.edges.find((e) => e.documentId === gadgetsIssue7.id && e.type === 'CREATED').targetUid
  assert.equal(prTarget, widgetsIssue, 'the PR resolves the issue of ITS repository')
  assert.equal(commitTarget, widgetsIssue)
  assert.notEqual(gadgetsTarget, widgetsIssue, 'another repository\'s issue #7 is not merged in')
  // a PR and an issue that share a number are different things
  assert.equal(new Set([...graph.entities.values()].filter((e) => e.companyId === A && (e.name === 'Issue #7' || e.name === 'PR #12')).map((e) => e.uid)).size, 3)
})

test('identity: the NLP mention "Pull Request #12" and the structured "PR #12" are ONE entity', () => {
  const prEntities = [...graph.entities.values()].filter((e) => e.companyId === A && e.type === 'ISSUE' && /^(pr|pull request) #12$/.test(e.key))
  assert.equal(prEntities.length, 1)
})

// =====================================================================================================
// STEP 3 - GitHub content through vector search, graph search and the hybrid combination
// =====================================================================================================

test('vector search: README / issue / PR / commit text is retrievable, with chunk position', async () => {
  const off = async (question) => { clearGraphEnv(); try { return await hybrid(A, question) } finally { setGraphEnv() } }

  const r1 = await off('When does the widget team deploy?')
  assert.equal(r1.retrieval.graph.status, 'disabled')
  const readmeHit = r1.context.find((c) => c.documentId === readme.id)
  assert.ok(readmeHit, 'README chunk retrieved by vector search')
  assert.equal(readmeHit.kind, 'chunk')
  assert.equal(readmeHit.chunkIndex, 0)
  assert.equal(typeof readmeHit.startChar, 'number')
  assert.match(readmeHit.text, /Widget Team/)
  assert.equal(readmeHit.documentName, 'acme/widgets — README.md')

  const r2 = await off('Why can users not log in after the Friday deploy?')
  assert.ok(r2.context.some((c) => c.documentId === issue7.id && /cannot log in/.test(c.text)), 'issue description retrieved')

  const r3 = await off('Which commit restored the old redirect?')
  assert.ok(r3.context.some((c) => c.documentId === commit.id), 'commit message retrieved')

  const r4 = await off('What changed in the redirect revert?')
  assert.ok(r4.context.some((c) => c.documentId === pr12.id), 'PR description retrieved')
})

test('graph search: GitHub entities and relationships are retrieved from the question alone (no vector chunk needed)', async () => {
  const g = await retrieveGraphFacts({ companyId: A, question: 'Who created issue #7 and what resolved it?', chunks: [] })
  assert.equal(g.status, 'ok')
  assert.ok(g.seeds >= 1)
  const has = (from, rel, to, doc) => g.facts.some((f) => f.fromName === from && f.rel === rel && f.toName === to && f.documentId === doc.id)
  assert.ok(has('@priya', 'CREATED', 'Issue #7', issue7), 'person -> issue')
  assert.ok(has('PR #12', 'RESOLVED', 'Issue #7', pr12), 'pull request -> issue')
  assert.ok(has('Commit c0ffee1', 'RESOLVED', 'Issue #7', commit), 'commit -> issue')
  assert.ok(g.facts.every((f) => f.documentId !== gadgetsIssue7.id || f.toName !== 'Issue #7' || f.fromName !== '@omar'), 'no cross-repo links')

  const team = await retrieveGraphFacts({ companyId: A, question: 'What did the Widget Team work on?', chunks: [] })
  assert.ok(team.facts.some((f) => f.fromName === 'Widget Team' && f.rel === 'WORKED_ON' && f.toName === 'Project Phoenix' && f.documentId === readme.id), 'technical/project relationship from the README')

  const person = await retrieveGraphFacts({ companyId: A, question: 'What did priya create?', chunks: [] })
  assert.ok(person.facts.some((f) => f.fromName === '@priya' && f.documentId === issue7.id), 'a GitHub login in a question finds the person')
  const pullRequest = await retrieveGraphFacts({ companyId: A, question: 'What does pull request #12 resolve?', chunks: [] })
  assert.ok(pullRequest.facts.some((f) => f.fromName === 'PR #12' && f.rel === 'RESOLVED'), '"pull request #12" in a question finds the PR entity')
})

test('hybrid: ONE answer context combines the vector excerpt AND graph evidence from a different GitHub document', async () => {
  // topK 1 -> vector search alone can only surface the issue. The PR that fixes it is reachable only through the graph.
  const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
  assert.equal(r.retrieval.vector.chunks, 1)
  assert.equal(r.retrieval.graph.status, 'ok')
  assert.ok(r.retrieval.graph.facts >= 2, `graph facts used: ${r.retrieval.graph.facts}`)

  const vectorItem = r.context.find((c) => c.documentId === issue7.id)
  assert.equal(vectorItem.kind, 'chunk', 'the issue came from vector search')
  assert.ok(vectorItem.graphFacts.some((f) => f.subject === '@priya' && f.relationship === 'CREATED'), 'its graph facts are attached to the excerpt')

  const graphItem = r.context.find((c) => c.documentId === pr12.id)
  assert.ok(graphItem, 'the PR is in the context although vector search did not return it')
  assert.equal(graphItem.kind, 'graph')
  assert.match(graphItem.text, /Fixes #7/, 'graph evidence is the real sentence from the PR')
  assert.equal(graphItem.chunkIndex, 0)
  assert.ok(graphItem.graphFacts.some((f) => f.subject === 'PR #12' && f.relationship === 'RESOLVED' && f.object === 'Issue #7'))

  assert.deepEqual(r.context.map((c) => c.ref), r.context.map((_, i) => i + 1), 'refs are consecutive: citations [n] map 1:1 to items')
})

test('hybrid: with the graph disabled the answer is vector-only and says so', async () => {
  clearGraphEnv()
  try {
    const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
    assert.equal(r.retrieval.graph.status, 'disabled')
    assert.ok(r.context.every((c) => c.kind === 'chunk'))
  } finally { setGraphEnv() }
})

test('hybrid: a Neo4j outage degrades to vector-only and is reported as unavailable (not as an empty success)', async () => {
  driver.state.failWith = Object.assign(new Error('down'), { code: 'ServiceUnavailable' })
  try {
    const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
    assert.equal(r.retrieval.graph.status, 'unavailable')
    assert.ok(r.context.length >= 1 && r.context.every((c) => c.kind === 'chunk'))
  } finally { driver.state.failWith = null }
})

// =====================================================================================================
// STEP 4 - evidence: every retrieved GitHub item resolves to verified PostgreSQL provenance
// =====================================================================================================

test('evidence: repo, resource type, URL, identifier, document id and chunk index survive for vector AND graph items', async () => {
  const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
  const expect = [
    [issue7, { resourceType: 'issue', issueNumber: 7, url: 'https://github.com/acme/widgets/issues/7' }],
    [pr12, { resourceType: 'pull_request', prNumber: 12, url: 'https://github.com/acme/widgets/pull/12' }],
  ]
  for (const [doc, want] of expect) {
    const item = r.context.find((c) => c.documentId === doc.id)
    assert.ok(item, `${doc.originalName} retrieved`)
    assert.equal(typeof item.chunkIndex, 'number')
    const p = r.provenanceById.get(doc.id)
    assert.equal(p.source, 'GITHUB')
    assert.equal(p.sourceType, doc.sourceType)
    assert.equal(p.sourceUrl, want.url)
    assert.equal(p.sourceMetadata.repoName, 'acme/widgets')
    assert.equal(p.sourceMetadata.resourceType, want.resourceType)
    assert.equal(p.sourceMetadata.issueNumber ?? p.sourceMetadata.prNumber, want.issueNumber ?? want.prNumber)
  }
  const rd = await hybrid(A, 'When does the widget team deploy?')
  assert.equal(rd.provenanceById.get(readme.id).sourceMetadata.filePath, 'README.md')
  const cm = await hybrid(A, 'Which commit restored the old redirect?')
  assert.equal(cm.provenanceById.get(commit.id).sourceMetadata.commitSha, 'c0ffee1234567890')
  assert.equal(cm.provenanceById.get(commit.id).sourceUrl, 'https://github.com/acme/widgets/commit/c0ffee1234567890')
})

test('evidence: unverified vector metadata is never used as provenance', async () => {
  // A poisoned chunk record claims another URL / name / type for the issue document.
  const rec = chroma.records.find((x) => x.metadata.documentId === issue7.id)
  const original = rec.metadata
  rec.metadata = { ...original, documentName: 'STALE.md', sourceUrl: 'https://evil.example/phish', sourceType: 'commit', repoName: 'evil/repo' }
  try {
    const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
    const item = r.context.find((c) => c.documentId === issue7.id)
    assert.equal(item.documentName, 'acme/widgets Issue #7: Login fails')
    const p = r.provenanceById.get(issue7.id)
    assert.equal(p.sourceUrl, 'https://github.com/acme/widgets/issues/7')
    assert.equal(p.sourceType, 'issue')
    assert.equal(p.sourceMetadata.repoName, 'acme/widgets')
    assert.ok(!JSON.stringify([...r.provenanceById.values()]).includes('evil'))
  } finally { rec.metadata = original }
})

// =====================================================================================================
// STEP 5 - company isolation
// =====================================================================================================

test('isolation: company A never retrieves company B (same repo name, same issue number), and vice versa', async () => {
  const secrets = ['CONFIDENTIAL-B', 'mallory', 'Secret rotation', bIssue7.id, bPr.id]
  for (const q of ['Who fixed issue #7?', 'What happens after the deploy?', 'Who created issue #7 in acme/widgets?', 'credentials rotate monthly']) {
    const r = await hybrid(A, q)
    const dump = JSON.stringify([r.context, [...r.provenanceById.entries()]])
    for (const s of secrets) assert.ok(!dump.includes(s), `A must not see "${s}" (question: ${q})`)
  }
  const b = await hybrid(B, 'Who fixed issue #7?')
  const dumpB = JSON.stringify(b.context)
  assert.ok(b.context.some((c) => c.documentId === bIssue7.id || c.documentId === bPr.id), 'B retrieves its own documents')
  assert.ok(b.context.every((c) => DOCS.find((d) => d.id === c.documentId).companyId === B))
  for (const s of ['priya', 'omar', 'Login fails', 'Project Phoenix']) assert.ok(!dumpB.includes(s), `B must not see "${s}"`)
})

test('isolation: if the vector store FAILED to filter by company, PostgreSQL ownership verification still removes the foreign chunks', async () => {
  chroma.leaky = true
  try {
    const r = await hybrid(A, 'CONFIDENTIAL-B credentials rotate monthly after the deploy', { topK: 10, minScore: -1 })
    assert.ok(r.hitCount > r.validHitCount, 'the leaky store did return foreign chunks')
    assert.ok(r.context.every((c) => DOCS.find((d) => d.id === c.documentId).companyId === A))
    assert.ok(!JSON.stringify(r.context).includes('CONFIDENTIAL-B'))
  } finally { chroma.leaky = false }
})

test('isolation: if the graph FAILED to filter by company, PostgreSQL ownership verification still removes the foreign facts', async () => {
  graph.leakAcrossCompanies = true
  try {
    // company B's graph holds "Issue #7" facts too; with the leak on, A's graph query can see them
    const raw = await retrieveGraphFacts({ companyId: A, question: 'Who created issue #7?', chunks: [] })
    assert.ok(raw.facts.some((f) => f.documentId === bIssue7.id), 'the leaky graph returned a foreign fact')
    const r = await hybrid(A, 'Who created issue #7?')
    assert.ok(r.context.every((c) => DOCS.find((d) => d.id === c.documentId).companyId === A))
    assert.ok(!JSON.stringify(r.context).includes('mallory'))
  } finally { graph.leakAcrossCompanies = false }
})

test('isolation: a deleted PostgreSQL document disappears from retrieval even if its vectors / graph facts linger', async () => {
  const idx = DOCS.findIndex((d) => d.id === pr12.id)
  const [removed] = DOCS.splice(idx, 1)
  try {
    const r = await hybrid(A, 'Who fixed issue #7?', { topK: 1 })
    assert.ok(!r.context.some((c) => c.documentId === pr12.id))
    assert.ok(!r.provenanceById.has(pr12.id))
  } finally { DOCS.splice(idx, 0, removed) }
})

test('reprocessing a GitHub document replaces its graph facts, it never duplicates them', async () => {
  const count = () => graph.edges.filter((e) => e.documentId === pr12.id).length
  const before = count()
  assert.ok(before >= 2)
  assert.equal((await processDocumentGraph(pr12)).status, 'processed')
  assert.equal(count(), before)
  assert.equal([...graph.entities.values()].filter((e) => e.companyId === A && e.name === 'PR #12').length, 1)
})

test('a GitHub document loaded WITHOUT its provenance columns (the old reprocess selects) would lose the structured facts - guard', async () => {
  const bare = { id: pr12.id, companyId: A, originalName: pr12.originalName, extractedText: pr12.extractedText }
  await processDocumentGraph(bare)
  assert.ok(!graph.edges.some((e) => e.documentId === pr12.id && ['github_metadata', 'github_closing_keyword'].includes(e.trigger)), 'without provenance there are no structured facts (this is why the reprocess selects now load them)')
  await processDocumentGraph(pr12) // restore
  assert.ok(graph.edges.some((e) => e.documentId === pr12.id && e.trigger === 'github_closing_keyword'))
})
