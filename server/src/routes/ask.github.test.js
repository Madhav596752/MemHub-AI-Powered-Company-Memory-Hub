// GitHub citations in POST /api/ask. REAL route + REAL JWT middleware, fake vector service (HTTP), fake LLM (HTTP),
// in-memory PostgreSQL stand-in that applies the same companyId filter as the real query.
// Checks: sources carry source / sourceType / sourceUrl / sourceMetadata from PostgreSQL, only for the caller's company;
// uploaded documents keep their old citation shape; unsafe URLs and unknown metadata are not passed through.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import jwt from 'jsonwebtoken'

process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
delete process.env.REDIS_URL
process.env.GROQ_API_KEY = 'sk-test-not-a-real-key'
process.env.LLM_MODEL = 'test-model'
process.env.RATE_LIMIT_ASK_MAX = '100000'
delete process.env.RAG_MIN_SCORE
delete process.env.NEO4J_URI

const GH_URL = 'https://github.com/acme/widgets/issues/7'
const DOCS = [
  { id: 'doc-gh-issue', companyId: 'company-A', originalName: 'acme/widgets Issue #7: Login fails', source: 'GITHUB', sourceType: 'issue', sourceUrl: GH_URL,
    sourceMetadata: { resourceType: 'issue', repoName: 'acme/widgets', issueNumber: 7, state: 'open', labels: ['bug'], author: 'priya', originalUrl: GH_URL, internalSecret: 'MUST-NOT-LEAK', nested: { a: 1 } } },
  { id: 'doc-gh-readme', companyId: 'company-A', originalName: 'acme/widgets — README.md', source: 'GITHUB', sourceType: 'readme', sourceUrl: 'javascript:alert(1)',
    sourceMetadata: { resourceType: 'readme', repoName: 'acme/widgets', filePath: 'README.md' } },
  { id: 'doc-upload', companyId: 'company-A', originalName: 'refund-policy.txt', source: 'UPLOAD', sourceType: null, sourceUrl: null, sourceMetadata: null },
  { id: 'doc-b-gh', companyId: 'company-B', originalName: 'b/secret Issue #1', source: 'GITHUB', sourceType: 'issue', sourceUrl: 'https://github.com/b/secret/issues/1',
    sourceMetadata: { resourceType: 'issue', repoName: 'b/secret' } },
]
const SELECTS = []
mock.module('../prisma.js', {
  defaultExport: {
    document: {
      findMany: async ({ where, select }) => {
        SELECTS.push(select)
        return DOCS.filter((d) => where.id.in.includes(d.id) && d.companyId === where.companyId)
          .map((d) => Object.fromEntries(Object.entries(d).filter(([k]) => (select ? select[k] : true))))
      },
    },
  },
})

const { default: express } = await import('express')
const { default: askRouter } = await import('./ask.js')

const CHUNKS = [
  { companyId: 'company-A', documentId: 'doc-gh-issue', documentName: 'STALE.md', chunkIndex: 0, startChar: 0, endChar: 90,
    text: 'The deploy broke login: users cannot log in after the Friday deploy.',
    // hostile vector metadata: must never be used as provenance
    sourceUrl: 'https://evil.example/phish', source: 'GITHUB', sourceType: 'commit' },
  { companyId: 'company-A', documentId: 'doc-gh-readme', documentName: 'README.md', chunkIndex: 0, startChar: 0, endChar: 60, text: 'Widgets deploy every Friday by the Widget Team.' },
  { companyId: 'company-A', documentId: 'doc-upload', documentName: 'refund-policy.txt', chunkIndex: 0, startChar: 0, endChar: 60, text: 'Customers can request a refund within 14 days of purchase.' },
  { companyId: 'company-B', documentId: 'doc-b-gh', documentName: 'b-secret', chunkIndex: 0, startChar: 0, endChar: 60, text: 'CONFIDENTIAL-B deploy credentials rotate monthly.' },
]
const STOP = new Set(['the', 'and', 'for', 'are', 'what', 'how', 'can', 'does', 'our', 'with', 'that', 'from', 'was', 'who'])
const words = (s) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g)?.filter((w) => !STOP.has(w)) ?? [])
const vector = { leaky: false }
const vectorServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const q = words(body.query || '')
    const pool = vector.leaky ? CHUNKS : CHUNKS.filter((c) => c.companyId === body.companyId)
    const results = pool
      .map((c) => ({ c, distance: 1 - (q.size ? [...words(c.text)].filter((w) => q.has(w)).length / q.size : 0) }))
      .sort((a, b) => a.distance - b.distance).slice(0, body.topK)
      .map(({ c, distance }) => ({ text: c.text, distance, metadata: { ...c } }))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ results }))
  })
})
await new Promise((r) => vectorServer.listen(0, '127.0.0.1', r))

// LLM: cites every excerpt in the prompt that mentions the word asked about
const llmServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const body = JSON.parse(raw)
    const user = body.messages.find((m) => m.role === 'user').content
    const ex = [...user.matchAll(/<document number="(\d+)"[^>]*>\n([\s\S]*?)\n<\/document>/g)]
    const hits = ex.filter((m) => /deploy|refund/i.test(m[2])).map((m) => Number(m[1]))
    const content = hits.length
      ? JSON.stringify({ answerable: true, answer: `Answer ${hits.map((n) => `[${n}]`).join(' ')}`, citations: hits })
      : JSON.stringify({ answerable: false, answer: '', citations: [] })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
})
await new Promise((r) => llmServer.listen(0, '127.0.0.1', r))
process.env.EMBEDDING_SERVICE_URL = `http://127.0.0.1:${vectorServer.address().port}`
process.env.LLM_API_URL = `http://127.0.0.1:${llmServer.address().port}/openai/v1/chat/completions`

const app = express()
app.use(express.json())
app.use('/api/ask', askRouter)
const appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
test.after(() => { for (const s of [appServer, vectorServer, llmServer]) { s.closeAllConnections?.(); s.close() } })

const token = (companyId) => jwt.sign({ userId: `u-${companyId}`, companyId, role: 'MEMBER' }, process.env.JWT_ACCESS_SECRET)
const ask = async (companyId, question) => {
  const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/ask`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(companyId)}` }, body: JSON.stringify({ question }),
  })
  return { status: res.status, body: await res.json() }
}

test('GitHub citation: source, sourceType, sourceUrl and sourceMetadata come from PostgreSQL', async () => {
  vector.leaky = false
  const { status, body } = await ask('company-A', 'Why did the deploy break login on Friday?')
  assert.equal(status, 200)
  assert.equal(body.grounded, true)
  const issue = body.sources.find((s) => s.documentId === 'doc-gh-issue')
  assert.ok(issue, 'the issue is cited')
  assert.equal(issue.source, 'GITHUB')
  assert.equal(issue.sourceType, 'issue') // not "commit" as the hostile vector metadata claims
  assert.equal(issue.sourceUrl, GH_URL) // not the evil.example URL from the vector store
  assert.equal(issue.sourceMetadata.repoName, 'acme/widgets')
  assert.equal(issue.sourceMetadata.issueNumber, 7)
  assert.deepEqual(issue.sourceMetadata.labels, ['bug'])
  assert.equal(issue.documentName, 'acme/widgets Issue #7: Login fails') // PostgreSQL name, not "STALE.md"
  // unknown / nested metadata keys are not passed to the browser
  assert.equal(issue.sourceMetadata.internalSecret, undefined)
  assert.equal(issue.sourceMetadata.nested, undefined)
  assert.ok(!JSON.stringify(body).includes('MUST-NOT-LEAK'))
  assert.ok(!JSON.stringify(body).includes('evil.example'))
  // the route asked PostgreSQL for exactly these provenance fields
  assert.ok(SELECTS.every((s) => s.source && s.sourceType && s.sourceUrl && s.sourceMetadata))
})

test('a non-web sourceUrl (javascript:) is never returned as a link', async () => {
  const { body } = await ask('company-A', 'Which team does the widgets deploy?')
  const readme = body.sources.find((s) => s.documentId === 'doc-gh-readme')
  assert.ok(readme)
  assert.equal(readme.source, 'GITHUB')
  assert.equal(readme.sourceType, 'readme')
  assert.equal(readme.sourceUrl, null)
  assert.equal(readme.sourceMetadata.filePath, 'README.md')
})

test('uploaded documents keep their existing citation fields and get source "UPLOAD" with no URL', async () => {
  const { body } = await ask('company-A', 'How long do I have to request a refund?')
  assert.equal(body.sources.length, 1)
  const [src] = body.sources
  assert.equal(src.documentId, 'doc-upload')
  assert.equal(src.documentName, 'refund-policy.txt')
  for (const key of ['ref', 'kind', 'chunkIndex', 'text', 'startChar', 'endChar', 'score']) assert.ok(key in src, key)
  assert.equal(src.kind, 'chunk')
  assert.equal(src.source, 'UPLOAD')
  assert.equal(src.sourceType, null)
  assert.equal(src.sourceUrl, null)
  assert.equal(src.sourceMetadata, null)
})

test('company isolation: another company\'s GitHub document is never cited, even if the vector service leaks it', async () => {
  vector.leaky = true
  try {
    const { body } = await ask('company-A', 'deploy credentials rotate monthly CONFIDENTIAL-B')
    const text = JSON.stringify(body)
    assert.ok(!text.includes('doc-b-gh'))
    assert.ok(!text.includes('github.com/b/secret'))
    assert.ok(!text.includes('CONFIDENTIAL-B deploy'))
  } finally {
    vector.leaky = false
  }
  // and company B sees its own GitHub source, with its own URL
  const b = await ask('company-B', 'deploy credentials rotate monthly')
  const own = b.body.sources.find((s) => s.documentId === 'doc-b-gh')
  assert.equal(own.sourceUrl, 'https://github.com/b/secret/issues/1')
  assert.ok(!JSON.stringify(b.body).includes('doc-gh-issue'))
})
