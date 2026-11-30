// /api/meetings through the REAL Express router, the REAL JWT + permission middleware and the REAL meetings.js /
// knowledgeVersion.js, with an in-memory PostgreSQL stand-in (filters by companyId / source like the real queries) and
// spies for ChromaDB / Neo4j. Covers: authentication, tenant isolation, RBAC, JSON and file input, validation, and
// that nothing internal reaches the browser.
import test, { mock, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { makeFakeDb, makeStores } from '../test-helpers/githubWorld.js'

process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
delete process.env.REDIS_URL

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY_A = id(1)
const COMPANY_B = id(2)
const ADMIN_A = id(11)
const MEMBER_A = id(13)
const ADMIN_B = id(21)
const UPLOAD_A = id(501)

const db = makeFakeDb()
const stores = makeStores()
const docs = []
let seq = 0
const uploaders = { [ADMIN_A]: 'Alice Admin', [MEMBER_A]: 'Mia Member', [ADMIN_B]: 'Bob Boss' }

const matches = (d, where) => (!where.id || d.id === where.id) && (!where.companyId || d.companyId === where.companyId) && (!where.source || d.source === where.source)
const withUploader = (d) => ({ ...d, uploader: d.uploadedBy ? { id: d.uploadedBy, name: uploaders[d.uploadedBy] ?? 'x' } : null })
db.prisma.document = {
  create: async ({ data }) => {
    const row = { id: id(900 + ++seq), createdAt: new Date(Date.UTC(2026, 10, 28, 10, seq)), updatedAt: new Date(), graphIngestion: null, ...data }
    docs.push(row)
    return withUploader(row)
  },
  findMany: async ({ where }) => docs.filter((d) => matches(d, where)).map(withUploader).reverse(),
  findFirst: async ({ where }) => { const d = docs.find((x) => matches(x, where)); return d ? withUploader(d) : null },
  deleteMany: async ({ where }) => {
    const before = docs.length
    for (let i = docs.length - 1; i >= 0; i -= 1) if (matches(docs[i], where)) docs.splice(i, 1)
    return { count: before - docs.length }
  },
}
const dbReads = []
db.prisma.user = {
  findUnique: async ({ where, select }) => {
    dbReads.push(where.id)
    const u = db.state.users.find((x) => x.id === where.id)
    return u ? { id: u.id, companyId: u.companyId, role: u.role } : null
  },
}
mock.module('../prisma.js', { defaultExport: db.prisma })
mock.module('../utils/vectorStore.js', { namedExports: stores.vector })
mock.module('../utils/graphIngest.js', { namedExports: stores.graphIngest })
mock.module('../utils/graphStore.js', { namedExports: stores.graphStore })

const { default: express } = await import('express')
const { default: meetingsRouter } = await import('./meetings.js')

const app = express()
app.use(express.json())
app.use('/api/meetings', meetingsRouter)
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
const base = `http://127.0.0.1:${server.address().port}`
after(() => { server.closeAllConnections?.(); server.close() })

const tokenFor = (userId, companyId, role) => jwt.sign({ userId, companyId, role }, process.env.JWT_ACCESS_SECRET, { algorithm: 'HS256' })
const adminA = tokenFor(ADMIN_A, COMPANY_A, 'ADMIN')
const memberA = tokenFor(MEMBER_A, COMPANY_A, 'MEMBER')
const adminB = tokenFor(ADMIN_B, COMPANY_B, 'ADMIN')

async function call(method, url, tok, body) {
  const headers = { ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }
  let payload
  if (body instanceof FormData) payload = body
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
  const res = await fetch(base + url, { method, headers, body: payload })
  return { status: res.status, body: await res.json() }
}

const valid = { title: 'Sprint Planning', date: '2026-11-27', attendees: 'Priya Rao, Sam Lee', transcript: 'Priya: We decided to adopt Redis.\nSam: I will update the runbook.' }

beforeEach(() => {
  docs.length = 0
  seq = 0
  dbReads.length = 0
  db.state.users.length = 0
  db.state.users.push(
    { id: ADMIN_A, companyId: COMPANY_A, role: 'ADMIN' },
    { id: MEMBER_A, companyId: COMPANY_A, role: 'MEMBER' },
    { id: ADMIN_B, companyId: COMPANY_B, role: 'ADMIN' },
  )
  db.kb.state.leases.length = 0
  db.kb.state.advances.length = 0
  Object.assign(stores.s, { indexed: [], vectorDeleted: [], graphDeleted: [], graphRuns: [] })
  stores.s.failIndexFor = () => false
  stores.s.failVectorDelete = () => false
  stores.s.graphResult = () => ({ status: 'processed', entities: 4, relationships: 3, relationshipStatus: 'extracted' })
  docs.push({ id: UPLOAD_A, companyId: COMPANY_A, source: 'UPLOAD', originalName: 'handbook.pdf', extractedText: 'handbook text', cloudinaryPublicId: 'pid', createdAt: new Date('2026-11-01T00:00:00Z'), uploadedBy: null, graphIngestion: null })
})

// ================================================================ authentication

test('every route requires authentication and unauthenticated requests never reach the database', async () => {
  const before = docs.length
  for (const [method, url, body] of [['POST', '/api/meetings', valid], ['GET', '/api/meetings'], ['GET', `/api/meetings/${id(1)}`], ['DELETE', `/api/meetings/${id(1)}`]]) {
    assert.equal((await call(method, url, null, body)).status, 401, `${method} ${url}`)
    assert.equal((await call(method, url, 'not-a-token', body)).status, 401, `${method} ${url} bad token`)
  }
  assert.equal(docs.length, before)
  assert.deepEqual(stores.s.indexed, [])
})

// ================================================================ create

test('POST (JSON): any member can add a meeting; it is stored for the JWT company and goes through index + graph', async () => {
  const r = await call('POST', '/api/meetings', memberA, { ...valid, companyId: COMPANY_B, uploadedBy: ADMIN_B, source: 'UPLOAD' }) // forged fields are ignored
  assert.equal(r.status, 201)
  assert.equal(r.body.success, true)
  assert.equal(r.body.meeting.title, 'Sprint Planning')
  assert.equal(r.body.meeting.kind, 'transcript')
  assert.deepEqual(r.body.meeting.attendees, ['Priya Rao', 'Sam Lee'])
  assert.equal(r.body.meeting.date, '2026-11-27T00:00:00.000Z')
  assert.deepEqual(r.body.meeting.uploader, { id: MEMBER_A, name: 'Mia Member' })
  assert.deepEqual(r.body.indexing, { status: 'indexed', chunks: 1 })
  assert.deepEqual(r.body.graph, { status: 'processed', entities: 4, relationships: 3, relationshipStatus: 'extracted' })

  const row = docs.find((d) => d.source === 'MEETING')
  assert.equal(row.companyId, COMPANY_A)
  assert.equal(row.uploadedBy, MEMBER_A)
  assert.equal(row.sourceType, 'meeting_transcript')
  assert.match(row.extractedText, /^# Meeting: Sprint Planning\n\n- Date: 2026-11-27\n- Attendees: Priya Rao, Sam Lee\n/)
  assert.deepEqual(stores.s.indexed.map(([c, d]) => [c, d]), [[COMPANY_A, row.id]])
  assert.deepEqual(stores.s.graphRuns.map(([c, d]) => [c, d]), [[COMPANY_A, row.id]])
  assert.deepEqual(db.kb.state.advances, [COMPANY_A])
  // nothing internal reaches the browser
  const text = JSON.stringify(r.body)
  for (const secret of [COMPANY_A, 'cloudinary', 'externalId', 'fileName', 'sourceMetadata', 'extractedText']) assert.ok(!text.includes(secret), `leaked: ${secret}`)
})

test('POST (multipart): a .vtt file is parsed to speaker lines; form fields carry the details', async () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Priya Rao>We decided to adopt Redis.</v>\n\n00:00:05.000 --> 00:00:06.000\n<v Sam Lee>I will update the runbook.</v>\n'
  const form = new FormData()
  form.set('title', 'Architecture Review')
  form.set('date', '2026-11-20')
  form.set('attendees', 'Priya Rao, Sam Lee')
  form.set('platform', 'Teams')
  form.set('file', new Blob([vtt], { type: 'text/vtt' }), 'review.vtt')
  const r = await call('POST', '/api/meetings', adminA, form)
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const row = docs.find((d) => d.source === 'MEETING')
  assert.match(row.extractedText, /## Transcript\n\nPriya Rao: We decided to adopt Redis\.\nSam Lee: I will update the runbook\.$/)
  assert.ok(!row.extractedText.includes('-->'))
  assert.equal(row.sourceMetadata.platform, 'Teams')
  // the temporary upload is always removed
  const left = (await fs.readdir(path.join(os.tmpdir(), 'memhub-uploads')).catch(() => [])).filter((f) => f.endsWith('.vtt'))
  assert.deepEqual(left, [])
})

test('POST: invalid input is a clear 400 and writes nothing anywhere', async () => {
  const cases = [
    [{ ...valid, title: '' }, /Title is required/],
    [{ ...valid, date: 'tomorrow' }, /not a valid date/],
    [{ ...valid, date: undefined }, /date is required/],
    [{ ...valid, kind: 'video' }, /transcript" or "notes/],
    [{ ...valid, meetingUrl: 'javascript:alert(1)' }, /http\(s\)/],
    [{ ...valid, transcript: '   ' }, /empty/],
    [{ title: 'x', date: '2026-11-27' }, /transcript or notes as text/],
    [{ ...valid, transcript: 42 }, /transcript or notes as text/],
    [{ ...valid, attendees: [1, 2] }, /must be text/],
  ]
  for (const [body, re] of cases) {
    const r = await call('POST', '/api/meetings', adminA, body)
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80))
    assert.match(r.body.message, re)
  }
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 0)
  assert.deepEqual([stores.s.indexed, stores.s.graphRuns, db.kb.state.advances], [[], [], []])
})

test('POST (multipart): wrong type, fake content and empty files are rejected', async () => {
  const send = async (name, content, type = 'application/octet-stream') => {
    const form = new FormData()
    form.set('title', 'T'); form.set('date', '2026-11-27')
    form.set('file', new Blob([content], { type }), name)
    return call('POST', '/api/meetings', adminA, form)
  }
  assert.match((await send('x.exe', 'MZ')).body.message, /Only MP3, WAV, M4A, MP4, WEBM, TXT, MD, VTT, SRT, DOCX and PDF/)
  assert.match((await send('x.pdf', 'not a pdf')).body.message, /not a valid PDF/)
  assert.match((await send('x.docx', 'not a zip')).body.message, /not a valid DOCX/)
  assert.match((await send('x.txt', Buffer.from([104, 105, 0, 1, 2]))).body.message, /not a valid TXT/)
  assert.match((await send('x.txt', '')).body.message, /empty/)
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 0)
})

test('POST: vector indexing down -> 201 with indexing.status failed; the meeting is saved and the graph step still ran', async () => {
  stores.s.failIndexFor = () => true
  const r = await call('POST', '/api/meetings', adminA, valid)
  assert.equal(r.status, 201)
  assert.equal(r.body.indexing.status, 'failed')
  assert.equal(r.body.indexing.code, 'VECTOR_STORE_FAILED')
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 1)
})

// ================================================================ list + detail + tenant isolation

test('GET list: only MEETING documents of the JWT company, newest meeting date first; no uploads, no other company', async () => {
  await call('POST', '/api/meetings', adminA, { ...valid, title: 'Older', date: '2026-10-01' })
  await call('POST', '/api/meetings', adminA, { ...valid, title: 'Newer', date: '2026-11-27' })
  await call('POST', '/api/meetings', adminB, { ...valid, title: 'Company B secret', date: '2026-11-30' })

  const a = await call('GET', '/api/meetings', memberA)
  assert.equal(a.status, 200)
  assert.deepEqual(a.body.meetings.map((m) => m.title), ['Newer', 'Older'])
  assert.ok(!JSON.stringify(a.body).includes('Company B secret'))
  assert.ok(!JSON.stringify(a.body).includes('handbook'))
  assert.deepEqual((await call('GET', '/api/meetings', adminB)).body.meetings.map((m) => m.title), ['Company B secret'])
})

test('GET detail: full text for a company member; another company, an upload, a bad id: not found / 400', async () => {
  const created = await call('POST', '/api/meetings', adminA, valid)
  const mid = created.body.meeting.id
  const ok = await call('GET', `/api/meetings/${mid}`, memberA)
  assert.equal(ok.status, 200)
  assert.match(ok.body.meeting.text, /Priya: We decided to adopt Redis\./)
  assert.equal((await call('GET', `/api/meetings/${mid}`, adminB)).status, 404) // even an admin of another company
  assert.equal((await call('GET', `/api/meetings/${UPLOAD_A}`, adminA)).status, 404) // an upload is not a meeting
  assert.equal((await call('GET', '/api/meetings/not-a-uuid', adminA)).status, 400)
  assert.equal((await call('GET', `/api/meetings/${id(404)}`, adminA)).status, 404)
})

// ================================================================ delete (RBAC + isolation)

test('DELETE: ADMIN only; members get 403 and nothing is touched', async () => {
  const mid = (await call('POST', '/api/meetings', adminA, valid)).body.meeting.id
  stores.s.vectorDeleted.length = 0
  const denied = await call('DELETE', `/api/meetings/${mid}`, memberA)
  assert.equal(denied.status, 403)
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 1)
  assert.deepEqual([stores.s.vectorDeleted, stores.s.graphDeleted], [[], []])

  const ok = await call('DELETE', `/api/meetings/${mid}`, adminA)
  assert.equal(ok.status, 200)
  assert.deepEqual(stores.s.vectorDeleted, [[COMPANY_A, mid]])
  assert.deepEqual(stores.s.graphDeleted, [[COMPANY_A, mid]])
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 0)
  assert.equal((await call('GET', `/api/meetings/${mid}`, adminA)).status, 404)
})

test('DELETE: never reaches across companies and never deletes a document that is not a meeting', async () => {
  const mid = (await call('POST', '/api/meetings', adminA, valid)).body.meeting.id
  stores.s.vectorDeleted.length = 0
  assert.equal((await call('DELETE', `/api/meetings/${mid}`, adminB)).status, 404)
  assert.equal((await call('DELETE', `/api/meetings/${UPLOAD_A}`, adminA)).status, 404)
  assert.equal((await call('DELETE', '/api/meetings/not-a-uuid', adminA)).status, 400)
  assert.equal(docs.length, 2) // the upload and the meeting are both still there
  assert.deepEqual(stores.s.vectorDeleted, [])
})

test('DELETE: a stale token (demoted since the token was issued) loses the power immediately', async () => {
  const mid = (await call('POST', '/api/meetings', adminA, valid)).body.meeting.id
  db.state.users.find((u) => u.id === ADMIN_A).role = 'MEMBER'
  assert.equal((await call('DELETE', `/api/meetings/${mid}`, adminA)).status, 403)
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 1)
})

test('DELETE: vector cleanup failure -> error, the row is kept for a retry', async () => {
  const mid = (await call('POST', '/api/meetings', adminA, valid)).body.meeting.id
  stores.s.failVectorDelete = () => true
  const r = await call('DELETE', `/api/meetings/${mid}`, adminA)
  assert.equal(r.status, 500)
  assert.equal(r.body.message, 'Something went wrong')
  assert.equal(docs.filter((d) => d.source === 'MEETING').length, 1)
  assert.equal(db.kb.state.leases.length, 0)
})
