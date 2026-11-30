// Meeting recordings, transcripts, action items, search, dashboard and retry through the REAL routers (meetings.js, meetingIntel.js,
// actionItems.js), the REAL JWT / permission / rate-limit middleware and the REAL pipeline helpers, with an in-memory database and
// spies for ChromaDB / Neo4j. Two companies are in play so every endpoint is also checked for tenant isolation.
import test, { mock, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { makeStores } from '../test-helpers/githubWorld.js'
import { makeMeetingDb } from '../test-helpers/fakeMeetingDb.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memhub-route-test-'))
process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
process.env.MEDIA_STORAGE_DIR = path.join(tmp, 'store')
process.env.TRANSCRIPTION_SERVICE_TOKEN = 'service-token-value-123'
process.env.MEETING_MAX_MEDIA_MB = '1'
process.env.RATE_LIMIT_MEETING_UPLOAD_MAX = '1000'
delete process.env.REDIS_URL
delete process.env.GROQ_API_KEY

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY_A = id(1), COMPANY_B = id(2)
const ADMIN_A = id(11), MEMBER_A = id(13), MEMBER_A2 = id(14), ADMIN_B = id(21)

const db = makeMeetingDb()
const stores = makeStores()
mock.module('../prisma.js', { defaultExport: db.prisma })
// mock.module snapshots its exports, so searchChunks delegates to a swappable function.
const searchImpl = { fn: async () => [] }
mock.module('../utils/vectorStore.js', { namedExports: { ...stores.vector, searchChunks: (...args) => searchImpl.fn(...args) } })
mock.module('../utils/graphIngest.js', { namedExports: stores.graphIngest })
mock.module('../utils/graphStore.js', { namedExports: stores.graphStore })

const { default: express } = await import('express')
const { default: meetingsRouter } = await import('./meetings.js')
const { default: intelRouter } = await import('./meetingIntel.js')
const { default: actionsRouter } = await import('./actionItems.js')
const { signMediaToken } = await import('../utils/mediaToken.js')
const { buildTranscriptBody } = await import('../utils/transcriptBuilder.js')

const app = express()
app.use(express.json())
app.use('/api/meetings', intelRouter)
app.use('/api/meetings', meetingsRouter)
app.use('/api/action-items', actionsRouter)
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
const base = `http://127.0.0.1:${server.address().port}`
after(async () => { server.closeAllConnections?.(); server.close(); await fs.rm(tmp, { recursive: true, force: true }) })

const tokenFor = (userId, companyId, role) => jwt.sign({ userId, companyId, role }, process.env.JWT_ACCESS_SECRET, { algorithm: 'HS256' })
const adminA = tokenFor(ADMIN_A, COMPANY_A, 'ADMIN'), memberA = tokenFor(MEMBER_A, COMPANY_A, 'MEMBER'), memberA2 = tokenFor(MEMBER_A2, COMPANY_A, 'MEMBER'), adminB = tokenFor(ADMIN_B, COMPANY_B, 'ADMIN')

async function call(method, url, tok, body) {
  const headers = { ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }
  let payload
  if (body instanceof FormData) payload = body
  else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
  const res = await fetch(base + url, { method, headers, body: payload })
  return { status: res.status, body: await res.json().catch(() => null) }
}

const MARK = 'UNIQUEAUDIOPAYLOADMARKER'
const FILES = {
  wav: () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.from(MARK), Buffer.alloc(2000)]),
  mp3: () => Buffer.concat([Buffer.from('ID3'), Buffer.from(MARK), Buffer.alloc(2000)]),
  m4a: () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A '), Buffer.from(MARK), Buffer.alloc(2000)]),
  mp4: () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.from(MARK), Buffer.alloc(2000)]),
  webm: () => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from(MARK), Buffer.alloc(2000)]),
}
const form = (name, bytes, fields = {}) => {
  const f = new FormData()
  for (const [k, v] of Object.entries({ title: 'Sprint planning', date: '2026-11-27', attendees: 'Priya Rao, Sam Lee', platform: 'Zoom', ...fields })) if (v !== null) f.set(k, v)
  if (bytes) f.set('file', new Blob([bytes]), name)
  return f
}
const upload = (tok, name, bytes, fields) => call('POST', '/api/meetings', tok, form(name, bytes, fields))
const storedFiles = async (companyId) => fs.readdir(path.join(process.env.MEDIA_STORAGE_DIR, companyId)).catch(() => [])

// Direct seeding of finished meetings (what the pipeline leaves behind).
async function seedMeeting({ companyId = COMPANY_A, title = 'Sprint planning', date = '2026-11-27', attendees = ['Priya Rao', 'Sam Lee'], lines = null, summary = null, actions = [], job = null, media = false } = {}) {
  const body = lines ? buildTranscriptBody(lines.map(([s, t]) => ({ start: s, end: s + 3, text: t }))) : null
  const header = `# Meeting: ${title}\n\n## Transcript\n\n`
  const docId = id(2000 + db.tables.documents.rows.length)
  if (media) { await fs.mkdir(path.join(process.env.MEDIA_STORAGE_DIR, companyId), { recursive: true }); await fs.writeFile(path.join(process.env.MEDIA_STORAGE_DIR, companyId, `${docId}.wav`), FILES.wav()) }
  const sourceMetadata = { resourceType: 'meeting', meetingTitle: title, meetingDate: `${date}T00:00:00.000Z`, attendees, contentKind: media ? 'recording' : 'transcript', ...(media ? { media: { key: `${companyId}/${docId}.wav`, kind: 'audio', mime: 'audio/wav', size: 100, originalName: 'x.wav' } } : {}) }
  const doc = await db.prisma.document.create({ data: { id: docId, companyId, source: 'MEETING', externalId: `meeting:${docId}`, sourceType: media ? 'meeting_recording' : 'meeting_transcript', sourceMetadata, originalName: title, fileName: 'm.md', mimeType: 'text/markdown', fileSize: 1, extractedText: header + (body?.text ?? 'Plain notes text about Redis.') } })
  if (body) {
    const t = await db.prisma.transcript.create({ data: { documentId: docId, companyId, language: 'en', durationSec: 3600, provider: 'groq', model: 'whisper-large-v3', segmentCount: body.segments.length, wordCount: body.wordCount, bodyStartChar: header.length, bodyEndChar: header.length + body.text.length } })
    await db.prisma.transcriptSegment.createMany({ data: body.segments.map((s) => ({ transcriptId: t.id, companyId, documentId: docId, idx: s.idx, startSec: s.startSec, endSec: s.endSec, startChar: s.startChar + header.length, endChar: s.endChar + header.length })) })
  }
  if (summary) await db.prisma.meetingSummary.create({ data: { documentId: docId, companyId, overview: 'Overview', discussionPoints: [], decisions: [], problems: [], solutions: [], announcements: [], pendingTasks: [], nextSteps: [], insights: null, ...summary } })
  for (const a of actions) await db.prisma.actionItem.create({ data: { companyId, documentId: docId, ...a } })
  if (job) await db.prisma.transcriptionJob.create({ data: { companyId, documentId: docId, ...job } })
  return docId
}

beforeEach(async () => {
  for (const t of Object.values(db.tables)) t.rows.length = 0
  db.users.length = 0
  db.users.push(
    { id: ADMIN_A, companyId: COMPANY_A, role: 'ADMIN', name: 'Alice Admin' }, { id: MEMBER_A, companyId: COMPANY_A, role: 'MEMBER', name: 'Mia Member' },
    { id: MEMBER_A2, companyId: COMPANY_A, role: 'MEMBER', name: 'Max Member' }, { id: ADMIN_B, companyId: COMPANY_B, role: 'ADMIN', name: 'Bob Boss' },
  )
  db.kb.state.leases.length = 0; db.kb.state.advances.length = 0; db.kb.state.versions.clear()
  stores.s.indexed.length = 0; stores.s.vectorDeleted.length = 0; stores.s.graphDeleted.length = 0
  searchImpl.fn = async () => []
  process.env.TRANSCRIPTION_SERVICE_TOKEN = 'service-token-value-123'
  process.env.RATE_LIMIT_MEETING_UPLOAD_MAX = '1000'
  await fs.rm(process.env.MEDIA_STORAGE_DIR, { recursive: true, force: true })
})

// ================================================================== authentication

test('every new endpoint requires authentication', async () => {
  const some = id(5)
  for (const [m, url] of [['GET', '/api/meetings/config'], ['GET', '/api/meetings/search?q=x'], ['GET', '/api/meetings/dashboard'], ['GET', '/api/meetings/intelligence'],
    ['GET', `/api/meetings/${some}/transcript`], ['GET', `/api/meetings/${some}/related`], ['GET', `/api/meetings/${some}/job`], ['POST', `/api/meetings/${some}/retry`],
    ['POST', `/api/meetings/${some}/media-token`], ['GET', '/api/action-items'], ['PATCH', `/api/action-items/${some}`]]) {
    assert.equal((await call(m, url, null)).status, 401, `${m} ${url}`)
  }
  assert.equal((await call('GET', '/api/meetings/config', 'not-a-jwt')).status, 401)
  assert.equal((await upload(null, 'a.wav', FILES.wav())).status, 401)
  assert.equal(await storedFiles(COMPANY_A).then((f) => f.length), 0)
})

// ================================================================== upload

for (const [ext, kind] of [['wav', 'audio'], ['mp3', 'audio'], ['m4a', 'audio'], ['mp4', 'video'], ['webm', 'video']]) {
  test(`upload .${ext}: stored on disk (not in the database), queued as PENDING, answered with 202`, async () => {
    const bytes = FILES[ext]()
    const r = await upload(memberA, `Standup Recording.${ext.toUpperCase()}`, bytes, { language: 'hinglish' })
    assert.equal(r.status, 202, JSON.stringify(r.body))
    const { meeting, job } = r.body
    assert.deepEqual([meeting.kind, meeting.hasRecording, meeting.mediaKind, meeting.title, meeting.platform], ['recording', true, kind, 'Sprint planning', 'Zoom'])
    assert.deepEqual([job.status, job.stage, job.progress], ['PENDING', 'queued', 0])
    assert.equal(meeting.processing.status, 'PENDING')

    const files = await storedFiles(COMPANY_A)
    assert.equal(files.length, 1); assert.match(files[0], new RegExp(`^${meeting.id}\\.${ext}$`))
    assert.deepEqual(await fs.readFile(path.join(process.env.MEDIA_STORAGE_DIR, COMPANY_A, files[0])), bytes)
    assert.equal((await fs.stat(path.join(process.env.MEDIA_STORAGE_DIR, COMPANY_A, files[0]))).mode & 0o777, 0o600)

    const dbJson = JSON.stringify([db.tables.documents.rows, db.tables.jobs.rows])
    assert.ok(!dbJson.includes(MARK), 'raw audio / video never reaches PostgreSQL')
    const doc = db.tables.documents.rows[0]
    assert.deepEqual([doc.companyId, doc.source, doc.uploadedBy, doc.cloudinaryUrl], [COMPANY_A, 'MEETING', MEMBER_A, null])
    assert.equal(db.tables.jobs.rows[0].language, 'hinglish'); assert.equal(db.tables.jobs.rows[0].companyId, COMPANY_A)
    assert.equal(stores.s.indexed.length, 0, 'nothing is indexed before there is a transcript')
  })
}

test('the response and the list never expose internals (company id, storage key / path, remote job id, secrets)', async () => {
  const r = await upload(memberA, 'a.wav', FILES.wav())
  const list = await call('GET', '/api/meetings', memberA)
  const detail = await call('GET', `/api/meetings/${r.body.meeting.id}`, memberA)
  for (const body of [r.body, list.body, detail.body]) {
    const text = JSON.stringify(body)
    for (const secret of [COMPANY_A, process.env.MEDIA_STORAGE_DIR, 'service-token-value', 'remoteJobId', '"key"', 'cloudinary', 'companyId', 'stageStatus']) assert.ok(!text.includes(secret), `leaked ${secret}`)
  }
})

test('invalid uploads are rejected with a clear message and leave NOTHING behind (no file, no row, no job)', async () => {
  const cases = [
    ['renamed text file', 'fake.mp3', Buffer.from('this is plain text, not audio'), {}, /not a valid MP3/],
    ['video bytes in a wav', 'x.wav', FILES.mp4(), {}, /not a valid WAV/],
    ['executable', 'evil.exe', Buffer.from('MZ....'), {}, /Only MP3, WAV, M4A, MP4, WEBM/],
    ['double extension', 'evil.mp3.exe', FILES.mp3(), {}, /Only MP3, WAV/],
    ['empty file', 'empty.wav', Buffer.alloc(0), {}, /empty/i],
    ['over the size limit', 'big.wav', Buffer.concat([FILES.wav(), Buffer.alloc(1.2 * 1024 * 1024)]), {}, /too large \(maximum 1 MB\)/],
    ['missing title', 'a.wav', FILES.wav(), { title: null }, /title/i],
    ['bad date', 'a.wav', FILES.wav(), { date: 'yesterday' }, /date/i],
    ['bad language', 'a.wav', FILES.wav(), { language: 'klingon' }, /Language must be/],
  ]
  for (const [label, name, bytes, fields, message] of cases) {
    const r = await upload(memberA, name, bytes, fields)
    assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.body)}`)
    assert.match(r.body.message, message, label)
    assert.equal((await storedFiles(COMPANY_A)).length, 0, `${label}: file left behind`)
    assert.equal(db.tables.documents.rows.length + db.tables.jobs.rows.length, 0, `${label}: rows left behind`)
  }
})

test('if the database write fails after the file was stored, the file is removed again (no orphan recording)', async () => {
  const orig = db.tables.documents.create
  db.tables.documents.create = async () => { throw new Error('db down') }
  const r = await upload(memberA, 'a.wav', FILES.wav())
  db.tables.documents.create = orig
  assert.equal(r.status, 500)
  assert.equal((await storedFiles(COMPANY_A)).length, 0)
  assert.ok(!JSON.stringify(r.body).includes('db down'))
})

test('without TRANSCRIPTION_SERVICE_TOKEN a recording is refused up front (503), and text transcripts still work', async () => {
  delete process.env.TRANSCRIPTION_SERVICE_TOKEN
  const r = await upload(memberA, 'a.wav', FILES.wav())
  assert.equal(r.status, 503); assert.equal(r.body.code, 'TRANSCRIPTION_NOT_CONFIGURED')
  assert.equal((await storedFiles(COMPANY_A)).length, 0)
  const text = await call('POST', '/api/meetings', memberA, { title: 'Notes', date: '2026-11-27', transcript: 'Priya: We decided to adopt Redis.' })
  assert.equal(text.status, 201, 'the original text flow is unchanged')
  assert.equal(stores.s.indexed.length, 1)
})

test('uploads of recordings are rate limited per user; other users are unaffected', async () => {
  process.env.RATE_LIMIT_MEETING_UPLOAD_MAX = '2'
  const codes = []
  for (let i = 0; i < 4; i += 1) codes.push((await upload(memberA2, 'a.wav', FILES.wav())).status)
  assert.deepEqual(codes, [202, 202, 429, 429])
  assert.equal((await upload(adminB, 'a.wav', FILES.wav())).status, 202, 'a different user has their own allowance')
  assert.equal((await storedFiles(COMPANY_A)).length, 2, 'rejected uploads stored nothing')
})

test('config tells the page the limits and capabilities, and contains no secret', async () => {
  const r = await call('GET', '/api/meetings/config', memberA)
  assert.equal(r.status, 200)
  assert.deepEqual([r.body.config.transcriptionEnabled, r.body.config.analysisEnabled, r.body.config.maxMediaMb], [true, false, 1])
  for (const e of ['.mp3', '.wav', '.m4a', '.mp4', '.webm', '.vtt', '.srt', '.txt', '.pdf', '.docx']) assert.ok(r.body.config.allExtensions.includes(e), e)
  assert.ok(!JSON.stringify(r.body).includes('service-token-value'))
})

// ================================================================== list / detail / delete

test('list shows processing status of recordings; detail returns the summary and action items in one call', async () => {
  const pending = await upload(memberA, 'a.wav', FILES.wav(), { title: 'Pending one' })
  const done = await seedMeeting({ title: 'Finished one', date: '2026-11-20', lines: [[0, 'Sam: Hello.']], summary: { overview: 'It went well.', decisions: [{ text: 'Adopt Redis', evidence: 'x', startSec: 5 }] }, actions: [{ description: 'Update runbook', assignee: 'Priya Rao' }], job: { status: 'COMPLETED', stage: 'done', progress: 100, stageStatus: { transcription: 'ok', analysis: 'ok', indexing: 'ok', graph: 'ok' } }, media: true })
  const list = await call('GET', '/api/meetings', memberA)
  const byTitle = Object.fromEntries(list.body.meetings.map((m) => [m.title, m]))
  assert.equal(byTitle['Pending one'].processing.status, 'PENDING')
  assert.deepEqual([byTitle['Finished one'].processing.status, byTitle['Finished one'].hasSummary, byTitle['Finished one'].transcript.durationSec], ['COMPLETED', true, 3600])
  assert.deepEqual(byTitle['Finished one'].processing.stages, { transcription: 'ok', analysis: 'ok', indexing: 'ok', graph: 'ok' })
  assert.equal(pending.body.meeting.id, byTitle['Pending one'].id)

  const detail = await call('GET', `/api/meetings/${done}`, memberA)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.meeting.summary.overview, 'It went well.')
  assert.equal(detail.body.meeting.summary.decisions[0].text, 'Adopt Redis')
  assert.deepEqual(detail.body.meeting.actionItems.map((a) => [a.description, a.assignee, a.status, a.meeting.title]), [['Update runbook', 'Priya Rao', 'OPEN', 'Finished one']])
  assert.match(detail.body.meeting.text, /Sam: Hello\./)
})

test('delete (ADMIN only) removes the recording FILE, the transcript, segments, summary, action items and job, and the search / graph entries', async () => {
  const up = await upload(memberA, 'a.wav', FILES.wav())
  const docId = up.body.meeting.id
  await db.prisma.transcript.create({ data: { documentId: docId, companyId: COMPANY_A, provider: 'groq' } })
  await db.prisma.meetingSummary.create({ data: { documentId: docId, companyId: COMPANY_A, overview: 'o', discussionPoints: [], decisions: [], problems: [], solutions: [], announcements: [], pendingTasks: [], nextSteps: [] } })
  await db.prisma.actionItem.create({ data: { companyId: COMPANY_A, documentId: docId, description: 'x' } })

  assert.equal((await call('DELETE', `/api/meetings/${docId}`, memberA)).status, 403)
  assert.equal((await storedFiles(COMPANY_A)).length, 1, 'a member cannot delete the recording')
  assert.equal((await call('DELETE', `/api/meetings/${docId}`, adminB)).status, 404, 'another company cannot either')
  assert.equal((await storedFiles(COMPANY_A)).length, 1)

  assert.equal((await call('DELETE', `/api/meetings/${docId}`, adminA)).status, 200)
  assert.equal((await storedFiles(COMPANY_A)).length, 0)
  for (const t of Object.values(db.tables)) assert.equal(t.rows.length, 0)
  assert.deepEqual(stores.s.vectorDeleted, [[COMPANY_A, docId]]); assert.deepEqual(stores.s.graphDeleted, [[COMPANY_A, docId]])
})

test('if the recording file cannot be deleted the meeting is KEPT (never reported deleted while audio remains)', async () => {
  const up = await upload(memberA, 'a.wav', FILES.wav())
  const dir = path.join(process.env.MEDIA_STORAGE_DIR, COMPANY_A)
  await fs.chmod(dir, 0o500) // read-only directory: unlink fails
  const r = await call('DELETE', `/api/meetings/${up.body.meeting.id}`, adminA)
  await fs.chmod(dir, 0o700)
  if (process.getuid?.() === 0) return // root ignores directory permissions; the guarantee is then not testable here
  assert.notEqual(r.status, 200)
  assert.equal(db.tables.documents.rows.length, 1)
})

// ================================================================== tenant isolation

test('company B cannot read, poll, retry, stream or delete company A\'s meeting through ANY endpoint', async () => {
  const docId = await seedMeeting({ lines: [[0, 'Secret roadmap discussion.']], summary: { overview: 'Secret' }, actions: [{ description: 'Secret task' }], media: true, job: { status: 'FAILED', stage: 'summarizing', attempts: 1 } })
  const own = [['GET', `/api/meetings/${docId}`], ['GET', `/api/meetings/${docId}/transcript`], ['GET', `/api/meetings/${docId}/related`], ['GET', `/api/meetings/${docId}/job`], ['POST', `/api/meetings/${docId}/retry`], ['POST', `/api/meetings/${docId}/media-token`], ['DELETE', `/api/meetings/${docId}`]]
  for (const [m, url] of own) {
    const a = await call(m, url, m === 'DELETE' ? adminA : memberA)
    assert.notEqual(a.status, 404, `${m} ${url} works for the owner (${a.status})`)
  }
  await seedMeeting({ lines: [[0, 'Secret roadmap discussion.']], summary: { overview: 'Secret' }, actions: [{ description: 'Secret task' }], media: true, job: { status: 'FAILED', stage: 'summarizing', attempts: 1 } })
  const again = db.tables.documents.rows.find((d) => d.companyId === COMPANY_A).id
  for (const [m, url] of [['GET', `/api/meetings/${again}`], ['GET', `/api/meetings/${again}/transcript`], ['GET', `/api/meetings/${again}/related`], ['GET', `/api/meetings/${again}/job`], ['POST', `/api/meetings/${again}/retry`], ['POST', `/api/meetings/${again}/media-token`]]) {
    const b = await call(m, url, adminB)
    assert.equal(b.status, 404, `${m} ${url} must be 404 for another company`)
    assert.ok(!JSON.stringify(b.body).includes('Secret'))
  }
  assert.equal(db.tables.jobs.rows.find((j) => j.documentId === again).status, 'FAILED', 'B could not retry A\'s job')
  // lists are scoped too
  for (const url of ['/api/meetings', '/api/meetings/search?q=Secret', '/api/action-items']) {
    const r = await call('GET', url, adminB)
    assert.equal(r.status, 200); assert.ok(!JSON.stringify(r.body).includes('Secret'), url)
  }
  const dash = await call('GET', '/api/meetings/dashboard', adminB)
  assert.deepEqual([dash.body.stats.totalMeetings, dash.body.stats.totalActionItems, dash.body.stats.transcriptionHours], [0, 0, 0])
})

test('ids are validated before any query runs', async () => {
  for (const [m, url] of [['GET', '/api/meetings/not-a-uuid/transcript'], ['POST', '/api/meetings/xyz/retry'], ['GET', '/api/meetings/1/job'], ['POST', '/api/meetings/..%2F..%2Fetc/media-token']]) {
    assert.equal((await call(m, url, memberA)).status, 400, url)
  }
})

// ================================================================== transcript

test('transcript endpoint returns timestamped segments with their text and paragraph breaks', async () => {
  const docId = await seedMeeting({ lines: [[0, 'Welcome everyone.'], [4, 'Let us begin.'], [90, 'आज हम migration पर बात करेंगे।']] })
  const r = await call('GET', `/api/meetings/${docId}/transcript`, memberA)
  assert.equal(r.status, 200)
  assert.deepEqual(r.body.segments.map((s) => [s.timestamp, s.text, s.paragraphBreak]), [['00:00', 'Welcome everyone.', false], ['00:04', 'Let us begin.', false], ['01:30', 'आज हम migration पर बात करेंगे।', true]])
  assert.deepEqual([r.body.transcript.language, r.body.transcript.provider], ['en', 'groq'])
  const noTranscript = await seedMeeting({ title: 'Typed notes' })
  assert.deepEqual((await call('GET', `/api/meetings/${noTranscript}/transcript`, memberA)).body, { success: true, transcript: null, segments: [] })
})

// ================================================================== retry

test('retry: only a FAILED job can be retried, atomically; it goes back to PENDING with its error cleared', async () => {
  const failed = await seedMeeting({ job: { status: 'FAILED', stage: 'transcribing', progress: 40, attempts: 1, errorCode: 'provider_failed', errorMessage: 'The provider failed', remoteJobId: 'r1' }, media: true })
  const [a, b] = await Promise.all([call('POST', `/api/meetings/${failed}/retry`, memberA), call('POST', `/api/meetings/${failed}/retry`, adminA)])
  assert.deepEqual([a.status, b.status].sort(), [202, 409], 'two simultaneous clicks queue the job once')
  const job = db.tables.jobs.rows.find((j) => j.documentId === failed)
  assert.deepEqual([job.status, job.stage, job.progress, job.errorCode, job.errorMessage, job.remoteJobId], ['PENDING', 'queued', 0, null, null, null])
  assert.equal((await call('POST', `/api/meetings/${failed}/retry`, memberA)).body.code, 'NOT_FAILED')

  const running = await seedMeeting({ title: 'R', job: { status: 'PROCESSING' }, media: true })
  const done = await seedMeeting({ title: 'D', job: { status: 'COMPLETED' }, media: true })
  const textOnly = await seedMeeting({ title: 'T' })
  assert.equal((await call('POST', `/api/meetings/${running}/retry`, memberA)).status, 409)
  assert.equal((await call('POST', `/api/meetings/${done}/retry`, memberA)).status, 409)
  assert.equal((await call('POST', `/api/meetings/${textOnly}/retry`, memberA)).status, 404)
})

test('retry is refused after too many attempts, and without the service when the transcript still has to be made', async () => {
  const many = await seedMeeting({ title: 'many', job: { status: 'FAILED', attempts: 10 }, media: true })
  assert.equal((await call('POST', `/api/meetings/${many}/retry`, memberA)).body.code, 'TOO_MANY_ATTEMPTS')
  const noSvc = await seedMeeting({ title: 'nosvc', job: { status: 'FAILED', attempts: 1 }, media: true })
  delete process.env.TRANSCRIPTION_SERVICE_TOKEN
  const r = await call('POST', `/api/meetings/${noSvc}/retry`, memberA)
  assert.equal(r.status, 503)
  assert.equal(db.tables.jobs.rows.find((j) => j.documentId === noSvc).status, 'FAILED')
  // a meeting that already HAS its transcript (only the summary failed) can be retried without the service
  const withTranscript = await seedMeeting({ title: 'has transcript', lines: [[0, 'Hello there.']], job: { status: 'FAILED', attempts: 1 }, media: true })
  assert.equal((await call('POST', `/api/meetings/${withTranscript}/retry`, memberA)).status, 202)
})

test('job endpoint returns the processing state for polling', async () => {
  const docId = await seedMeeting({ job: { status: 'PROCESSING', stage: 'transcribing', progress: 37, attempts: 1, remoteJobId: 'secret-remote' }, media: true })
  const r = await call('GET', `/api/meetings/${docId}/job`, memberA)
  assert.deepEqual([r.body.job.status, r.body.job.stage, r.body.job.progress], ['PROCESSING', 'transcribing', 37])
  assert.ok(!JSON.stringify(r.body).includes('secret-remote'))
})

// ================================================================== playback

test('playback: a signed URL streams the file (with Range support); wrong, expired or cross-company tokens do not', async () => {
  const up = await upload(memberA, 'a.wav', FILES.wav())
  const docId = up.body.meeting.id
  assert.equal((await call('GET', `/api/meetings/${docId}/media`, null)).status, 401, 'no token')
  const t = await call('POST', `/api/meetings/${docId}/media-token`, memberA)
  assert.equal(t.status, 200); assert.match(t.body.url, new RegExp(`^/api/meetings/${docId}/media\\?token=`))
  const res = await fetch(base + t.body.url)
  assert.equal(res.status, 200); assert.equal(res.headers.get('content-type'), 'audio/wav'); assert.match(res.headers.get('cache-control'), /no-store/)
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), FILES.wav())
  const part = await fetch(base + t.body.url, { headers: { Range: 'bytes=0-3' } })
  assert.equal(part.status, 206); assert.equal(Buffer.from(await part.arrayBuffer()).toString(), 'RIFF')

  const other = (await seedMeeting({ media: true }))
  assert.equal((await fetch(`${base}/api/meetings/${other}/media?token=${t.body.url.split('token=')[1]}`)).status, 401, 'a token is for ONE meeting')
  const expired = signMediaToken({ documentId: docId, companyId: COMPANY_A, ttlSeconds: 60, now: Date.now() - 120_000 }).token
  assert.equal((await fetch(`${base}/api/meetings/${docId}/media?token=${expired}`)).status, 401)
  const foreign = signMediaToken({ documentId: docId, companyId: COMPANY_B }).token
  assert.equal((await fetch(`${base}/api/meetings/${docId}/media?token=${foreign}`)).status, 404, 'a token for the wrong company finds nothing')
  assert.equal((await fetch(`${base}/api/meetings/${docId}/media?token=${t.body.url.split('token=')[1]}x`)).status, 401, 'tampered')
})

// ================================================================== action items

async function seedTasks() {
  const m1 = await seedMeeting({ title: 'Sprint planning', date: '2026-11-27', actions: [
    { description: 'Update the deployment runbook', assignee: 'Priya Rao', project: 'Apollo', deadlineText: '5 December', dueDate: new Date('2099-12-05'), priority: 'HIGH' },
    { description: 'Book the conference room', assignee: null },
  ] })
  const m2 = await seedMeeting({ title: 'Retro', date: '2026-11-20', actions: [{ description: 'Review the Redis cache setup', assignee: 'Sam Lee', project: 'Apollo', status: 'COMPLETED', completedAt: new Date() }, { description: 'Old overdue item', assignee: 'Sam Lee', dueDate: new Date('2020-01-01') }] })
  await seedMeeting({ companyId: COMPANY_B, title: 'B meeting', actions: [{ description: 'B private task', assignee: 'Priya Rao' }] })
  return { m1, m2 }
}

test('action items: list with search, filters and the meeting each task came from', async () => {
  const { m1 } = await seedTasks()
  const all = await call('GET', '/api/action-items', memberA)
  assert.equal(all.body.total, 4); assert.ok(!JSON.stringify(all.body).includes('B private task'))
  const q = (qs) => call('GET', `/api/action-items?${qs}`, memberA).then((r) => r.body.actionItems.map((a) => a.description))
  assert.deepEqual(await q('q=redis'), ['Review the Redis cache setup'])
  assert.deepEqual(await q('assignee=priya'), ['Update the deployment runbook'])
  assert.deepEqual((await q('project=apollo')).sort(), ['Review the Redis cache setup', 'Update the deployment runbook'])
  assert.deepEqual(await q('status=COMPLETED'), ['Review the Redis cache setup'])
  assert.equal((await q(`meetingId=${m1}`)).length, 2)
  assert.deepEqual(await q('due=overdue'), ['Old overdue item'])
  assert.deepEqual(await q('due=upcoming'), ['Update the deployment runbook'])
  const task = all.body.actionItems.find((a) => a.description.startsWith('Update'))
  assert.deepEqual([task.meeting.id, task.meeting.title, task.priority, task.deadlineText], [m1, 'Sprint planning', 'HIGH', '5 December'])
  assert.ok(!('companyId' in task) && !('documentId' in task))
  assert.equal(all.body.actionItems[0].description, 'Old overdue item', 'nearest deadline first')
})

test('action items: invalid filters are 400', async () => {
  for (const qs of ['status=DONE', 'meetingId=abc', 'limit=0', 'limit=500', 'offset=-1', 'due=soon', `q=${'x'.repeat(201)}`]) assert.equal((await call('GET', `/api/action-items?${qs}`, memberA)).status, 400, qs)
})

test('action items: any member can update the status; COMPLETED stamps completedAt, reopening clears it; Ask AI cache is invalidated', async () => {
  await seedTasks()
  const item = db.tables.actions.rows.find((a) => a.description.startsWith('Update'))
  const done = await call('PATCH', `/api/action-items/${item.id}`, memberA, { status: 'COMPLETED' })
  assert.equal(done.status, 200); assert.equal(done.body.actionItem.status, 'COMPLETED'); assert.ok(done.body.actionItem.completedAt)
  assert.deepEqual(db.kb.state.advances, [COMPANY_A], 'the company knowledge version moved, so cached answers about task status are not reused')
  const prog = await call('PATCH', `/api/action-items/${item.id}`, memberA, { status: 'IN_PROGRESS' })
  assert.deepEqual([prog.body.actionItem.status, prog.body.actionItem.completedAt], ['IN_PROGRESS', null])
  for (const bad of [{ status: 'DONE' }, { status: 5 }, {}, { status: 'completed' }]) assert.equal((await call('PATCH', `/api/action-items/${item.id}`, memberA, bad)).status, 400)
  assert.equal((await call('PATCH', `/api/action-items/${item.id}`, memberA, { status: 'OPEN', description: 'rewritten', assignee: 'Mallory' })).body.actionItem.assignee, 'Priya Rao', 'only the status can be changed')
})

test('action items: another company cannot read or change them', async () => {
  await seedTasks()
  const item = db.tables.actions.rows.find((a) => a.companyId === COMPANY_A)
  const r = await call('PATCH', `/api/action-items/${item.id}`, adminB, { status: 'COMPLETED' })
  assert.equal(r.status, 404); assert.equal(db.tables.actions.rows.find((a) => a.id === item.id).status, item.status === 'COMPLETED' ? 'COMPLETED' : 'OPEN')
  assert.equal(db.kb.state.advances.length, 0)
  assert.equal((await call('PATCH', '/api/action-items/not-a-uuid', memberA, { status: 'OPEN' })).status, 400)
})

// ================================================================== search

async function seedSearchWorld() {
  const apollo = await seedMeeting({ title: 'Apollo kickoff', date: '2026-11-25', attendees: ['Priya Rao', 'Sam Lee'], lines: [[0, 'We will migrate the database to PostgreSQL next month.'], [30, 'Priya owns the authentication module.']],
    summary: { overview: 'Kickoff of Project Apollo and the database migration.', decisions: [{ text: 'Adopt PostgreSQL for the audit store', evidence: 'x', startSec: 0 }], discussionPoints: ['React migration plan'], insights: { topics: ['database migration'], people: [{ name: 'Priya Rao' }], projects: [{ name: 'Apollo' }], technologies: [{ name: 'PostgreSQL' }, { name: 'React' }], unresolvedQuestions: [], dependencies: [] } },
    actions: [{ description: 'Draft the migration runbook', assignee: 'Priya Rao', project: 'Apollo', startSec: 30 }] })
  const retro = await seedMeeting({ title: 'Team retro', date: '2026-10-02', attendees: ['Mia Member'], lines: [[0, 'We talked about the cafeteria.']], summary: { overview: 'A relaxed retro.', insights: { topics: [], people: [], projects: [], technologies: [], unresolvedQuestions: [], dependencies: [] } } })
  await seedMeeting({ companyId: COMPANY_B, title: 'Apollo secret B', date: '2026-11-25', lines: [[0, 'B only: database migration']], summary: { overview: 'B overview' } })
  return { apollo, retro }
}
const search = (qs, tok = memberA) => call('GET', `/api/meetings/search?${new URLSearchParams(qs)}`, tok)
const titles = (r) => r.body.results.map((x) => x.meeting.title)

test('search by title, attendee, project, technology and date range', async () => {
  await seedSearchWorld()
  assert.deepEqual(titles(await search({ q: 'apollo' })), ['Apollo kickoff'])
  assert.deepEqual(titles(await search({ attendee: 'mia' })), ['Team retro'])
  assert.deepEqual(titles(await search({ attendee: 'priya' })), ['Apollo kickoff'])
  assert.deepEqual(titles(await search({ project: 'Apollo' })), ['Apollo kickoff'])
  assert.deepEqual(titles(await search({ technology: 'react' })), ['Apollo kickoff'])
  assert.deepEqual(titles(await search({ from: '2026-11-01', to: '2026-11-30' })), ['Apollo kickoff'])
  assert.deepEqual(titles(await search({ from: '2026-10-01', to: '2026-10-31' })), ['Team retro'])
  assert.deepEqual(titles(await search({})).sort(), ['Apollo kickoff', 'Team retro'], 'no query = recent meetings')
  assert.deepEqual(titles(await search({ attendee: 'priya', from: '2026-10-01', to: '2026-10-31' })), [], 'filters combine')
})

test('search by keyword finds decisions, action items, topics and transcript text, with the kind of match and a timestamp', async () => {
  await seedSearchWorld()
  const dec = await search({ q: 'audit store', scope: 'decisions' })
  assert.deepEqual(dec.body.results[0].matches.map((m) => m.kind), ['decision'])
  const act = await search({ q: 'runbook', scope: 'actions' })
  assert.deepEqual([act.body.results[0].matches[0].kind, act.body.results[0].matches[0].timestamp], ['action', '00:30'])
  const text = await search({ q: 'authentication module', scope: 'transcript' })
  assert.deepEqual([titles(text), text.body.results[0].matches[0].kind, text.body.results[0].matches[0].timestamp], [['Apollo kickoff'], 'transcript', '00:30'])
  assert.match(text.body.results[0].matches[0].text, /authentication module/)
  const topic = await search({ q: 'database migration' })
  assert.ok(topic.body.results[0].matches.some((m) => m.kind === 'topic'))
  assert.deepEqual(titles(await search({ q: 'cafeteria' })), ['Team retro'])
  assert.deepEqual(titles(await search({ q: 'zzzz-nothing' })), [])
})

test('semantic search uses the vector index, only for THIS company\'s meetings, and falls back to keywords when the index is down', async () => {
  const { apollo } = await seedSearchWorld()
  let asked
  searchImpl.fn = async (companyId, query) => { asked = [companyId, query]; return [
    { documentId: apollo, documentName: 'Apollo kickoff', chunkIndex: 0, text: 'We will migrate the database to PostgreSQL next month.', startChar: 0, endChar: 60, score: 0.82 },
    { documentId: 'doc-of-company-B', documentName: 'x', chunkIndex: 0, text: 'leak', startChar: 0, endChar: 4, score: 0.99 },
    { documentId: apollo, documentName: 'Apollo kickoff', chunkIndex: 1, text: 'weak match', startChar: 0, endChar: 5, score: 0.1 },
  ] }
  const r = await search({ q: 'moving our data store' })
  assert.deepEqual(asked, [COMPANY_A, 'moving our data store'])
  assert.equal(r.body.semantic.status, 'ok'); assert.deepEqual(titles(r), ['Apollo kickoff'])
  assert.deepEqual(r.body.results[0].matches.map((m) => m.kind), ['semantic']); assert.equal(r.body.results[0].matches[0].score, 0.82)
  assert.ok(!JSON.stringify(r.body).includes('leak'))

  searchImpl.fn = async () => { throw new Error('chroma down') }
  const down = await search({ q: 'cafeteria' })
  assert.equal(down.status, 200); assert.equal(down.body.semantic.status, 'unavailable'); assert.deepEqual(titles(down), ['Team retro'])
})

test('search is scoped to the caller\'s company and validates its input', async () => {
  await seedSearchWorld()
  const b = await search({ q: 'Apollo' }, adminB)
  assert.deepEqual(titles(b), ['Apollo secret B'])
  assert.ok(!JSON.stringify(b.body).includes('Apollo kickoff'))
  for (const qs of [{ from: '27-11-2026' }, { to: 'x' }, { scope: 'everything' }, { limit: '0' }, { limit: '51' }, { q: 'x'.repeat(201) }, { attendee: 'x'.repeat(101) }]) assert.equal((await search(qs)).status, 400, JSON.stringify(qs).slice(0, 40))
})

// ================================================================== dashboard + intelligence

test('dashboard: totals, this week, transcription hours, tasks, recent meetings, decisions, deadlines', async () => {
  const today = new Date().toISOString().slice(0, 10)
  const m = await seedMeeting({ title: 'Today standup', date: today, lines: [[0, 'Hello team.']], summary: { overview: 'o', decisions: [{ text: 'Ship on Friday', evidence: 'x', startSec: 0 }] }, job: { status: 'COMPLETED' }, actions: [
    { description: 'Open future task', dueDate: new Date(Date.now() + 3 * 86_400_000), status: 'OPEN' }, { description: 'Done task', status: 'COMPLETED' }, { description: 'Overdue task', dueDate: new Date('2020-01-01'), status: 'IN_PROGRESS' }, { description: 'No deadline', status: 'OPEN' },
  ] })
  await seedMeeting({ title: 'Ancient', date: '2020-01-01' })
  await seedMeeting({ title: 'Processing', date: today, job: { status: 'PROCESSING' }, media: true })
  await seedMeeting({ title: 'Broken', date: today, job: { status: 'FAILED' }, media: true })
  const s = (await call('GET', '/api/meetings/dashboard', memberA)).body.stats
  assert.deepEqual([s.totalMeetings, s.meetingsThisWeek, s.transcriptionHours], [4, 3, 1])
  assert.deepEqual([s.totalActionItems, s.pendingActionItems, s.completedActionItems, s.overdueActionItems], [4, 3, 1, 1])
  assert.deepEqual(s.processing, { active: 1, failed: 1 })
  assert.deepEqual(s.upcomingDeadlines.map((a) => a.description), ['Open future task'])
  assert.deepEqual(s.recentDecisions.map((d) => [d.text, d.meeting.id]), [['Ship on Friday', m]])
  assert.equal(s.recentMeetings.length, 4); assert.equal(s.recentMeetings[3].title, 'Ancient')
  assert.ok(!JSON.stringify(s).includes(COMPANY_A))
})

test('intelligence: recurring topics, most mentioned entities, open questions and dependencies across meetings', async () => {
  const ins = (extra) => ({ topics: [], people: [], projects: [], technologies: [], unresolvedQuestions: [], dependencies: [], ...extra })
  await seedMeeting({ title: 'M1', date: '2026-11-01', summary: { insights: ins({ topics: ['Database Migration', 'Hiring'], projects: [{ name: 'Apollo' }], unresolvedQuestions: [{ question: 'Who owns auth?', evidence: 'x', startSec: 65 }], dependencies: [{ from: { name: 'Apollo', type: 'PROJECT' }, to: { name: 'Redis', type: 'TECHNOLOGY' }, description: 'cache' }] }) } })
  await seedMeeting({ title: 'M2', date: '2026-11-08', summary: { insights: ins({ topics: ['database  migration'], projects: [{ name: 'apollo' }] }) } })
  await seedMeeting({ companyId: COMPANY_B, title: 'B', summary: { insights: ins({ topics: ['database migration'] }) } })
  const r = (await call('GET', '/api/meetings/intelligence', memberA)).body.intelligence
  assert.equal(r.meetingsAnalysed, 2)
  assert.deepEqual(r.recurringTopics.map((t) => [t.topic.toLowerCase().replace(/\s+/g, ' '), t.count]), [['database migration', 2]], 'a topic must occur in 2+ meetings; spelling variants are merged')
  assert.deepEqual(r.projects.map((p) => [p.name, p.count]), [['apollo', 2]], 'the same project is ONE entity across meetings')
  assert.deepEqual(r.unresolvedQuestions.map((q) => [q.question, q.timestamp, q.meeting.title]), [['Who owns auth?', '01:05', 'M1']])
  assert.deepEqual(r.dependencies.map((d) => [d.from.name, d.to.name]), [['Apollo', 'Redis']])
})

// ================================================================== related documents

test('related: company documents and other meetings similar to this meeting, from the vector index, scoped to the company', async () => {
  const { apollo, retro } = await seedSearchWorld()
  const handbook = id(4001)
  await db.prisma.document.create({ data: { id: handbook, companyId: COMPANY_A, source: 'UPLOAD', originalName: 'migration-handbook.pdf', fileName: 'h.pdf', mimeType: 'application/pdf', fileSize: 1, extractedText: 'handbook' } })
  searchImpl.fn = async () => [
    { documentId: apollo, text: 'self', score: 0.9 }, { documentId: handbook, text: 'Database migration steps and rollback plan.', score: 0.7 }, { documentId: retro, text: 'retro', score: 0.4 }, { documentId: id(9999), text: 'someone else', score: 0.95 },
  ]
  const r = await call('GET', `/api/meetings/${apollo}/related`, memberA)
  assert.deepEqual(r.body.documents.map((d) => [d.name, d.score]), [['migration-handbook.pdf', 0.7]])
  assert.deepEqual(r.body.meetings.map((d) => d.name), ['Team retro'])
  searchImpl.fn = async () => { throw new Error('down') }
  assert.equal((await call('GET', `/api/meetings/${apollo}/related`, memberA)).body.status, 'unavailable')
})
