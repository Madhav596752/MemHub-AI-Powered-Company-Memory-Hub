// Ask AI about meetings through the REAL POST /api/ask route, real auth, real retrieval + citation code. Fakes: vector service and LLM
// provider (HTTP, the LLM records its prompts), in-memory database. Checks: meeting citations (title, date, transcript segment,
// timestamp), questions that need structured data (last meeting, tasks of a person, deadlines, all meetings of a project) with the
// LIVE task status, tenant isolation of everything injected, and that meeting lookups only happen for meeting-like questions.
import test, { mock, beforeEach, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import jwt from 'jsonwebtoken'
import { makeMeetingDb } from '../test-helpers/fakeMeetingDb.js'

process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
delete process.env.REDIS_URL
process.env.GROQ_API_KEY = 'sk-test-not-a-real-key'
process.env.LLM_MODEL = 'test-model'
for (const k of ['RAG_MIN_SCORE', 'RAG_TOP_K', 'MEETING_CONTEXT_MAX_CHARS', 'NEO4J_URI', 'NEO4J_PASSWORD', 'NEO4J_USER']) delete process.env[k]

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY_A = id(1), COMPANY_B = id(2), USER_A = id(11), USER_B = id(21)
const db = makeMeetingDb()
mock.module('../prisma.js', { defaultExport: db.prisma })
const { default: express } = await import('express')
const { default: askRouter } = await import('./ask.js')
const { buildTranscriptBody } = await import('../utils/transcriptBuilder.js')

const vector = { hits: [], requests: 0 }
const vectorServer = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    vector.requests += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ results: vector.hits.map((h) => ({ text: h.text, distance: h.distance ?? 0.2, metadata: { companyId: COMPANY_A, documentId: h.documentId, documentName: h.documentName ?? 'x', chunkIndex: h.chunkIndex ?? 0, startChar: h.startChar, endChar: h.endChar } })) }))
  })
})
const llm = { requests: [], mode: 'cite-all' }
const llmServer = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (d) => (raw += d))
  req.on('end', () => {
    const body = JSON.parse(raw)
    llm.requests.push(body)
    const numbers = [...body.messages[1].content.matchAll(/<document number="(\d+)"/g)].map((m) => Number(m[1]))
    const content = llm.mode === 'unanswerable' ? { answerable: false, answer: '', citations: [] } : { answerable: true, answer: `Answer ${numbers.map((n) => `[${n}]`).join('')}`, citations: numbers }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }))
  })
})
await Promise.all([vectorServer, llmServer].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))))
process.env.EMBEDDING_SERVICE_URL = `http://127.0.0.1:${vectorServer.address().port}`
process.env.EMBEDDING_SERVICE_TOKEN = 'vec-token'
process.env.LLM_API_URL = `http://127.0.0.1:${llmServer.address().port}/v1/chat/completions`

const app = express()
app.use(express.json())
app.use('/api/ask', askRouter)
const appServer = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
after(() => { for (const s of [appServer, vectorServer, llmServer]) { s.closeAllConnections?.(); s.close() } })

const tok = (userId, companyId) => jwt.sign({ userId, companyId, role: 'MEMBER' }, process.env.JWT_ACCESS_SECRET, { algorithm: 'HS256' })
const ask = async (question, token = tok(USER_A, COMPANY_A)) => {
  const res = await fetch(`http://127.0.0.1:${appServer.address().port}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ question }) })
  return { status: res.status, body: await res.json() }
}
const prompt = () => llm.requests.at(-1).messages[1].content

// ---------- fixtures: meetings as the pipeline leaves them ----------
const HEADER = '# Meeting: Apollo kickoff\n\n## Transcript\n\n'
async function seedMeeting({ companyId = COMPANY_A, title, date, attendees = ['Priya Rao', 'Sam Lee'], lines, summary, actions = [], sections = '' }) {
  const docId = id(3000 + db.tables.documents.rows.length)
  const header = `# Meeting: ${title}\n\n## Transcript\n\n`
  const body = lines ? buildTranscriptBody(lines.map(([s, t]) => ({ start: s, end: s + 3, text: t }))) : null
  const text = body ? header + body.text + (sections ? `\n\n${sections}` : '') : 'Typed notes: we agreed to keep Redis.'
  await db.prisma.document.create({ data: { id: docId, companyId, source: 'MEETING', externalId: `meeting:${docId}`, sourceType: 'meeting_recording', originalName: title, fileName: 'm.md', mimeType: 'text/markdown', fileSize: 1, extractedText: text,
    sourceMetadata: { resourceType: 'meeting', meetingTitle: title, meetingDate: `${date}T00:00:00.000Z`, attendees } } })
  if (body) {
    const t = await db.prisma.transcript.create({ data: { documentId: docId, companyId, provider: 'groq', bodyStartChar: header.length, bodyEndChar: header.length + body.text.length } })
    await db.prisma.transcriptSegment.createMany({ data: body.segments.map((s) => ({ transcriptId: t.id, companyId, documentId: docId, idx: s.idx, startSec: s.startSec, endSec: s.endSec, startChar: s.startChar + header.length, endChar: s.endChar + header.length })) })
  }
  if (summary) await db.prisma.meetingSummary.create({ data: { documentId: docId, companyId, overview: '', discussionPoints: [], decisions: [], problems: [], solutions: [], announcements: [], pendingTasks: [], nextSteps: [], insights: null, ...summary } })
  for (const a of actions) await db.prisma.actionItem.create({ data: { companyId, documentId: docId, ...a } })
  return { docId, text, header, body }
}

let apollo, sprint, noTranscript, otherCompany
beforeEach(async () => {
  for (const t of Object.values(db.tables)) t.rows.length = 0
  db.users.length = 0
  db.users.push({ id: USER_A, companyId: COMPANY_A, role: 'MEMBER' }, { id: USER_B, companyId: COMPANY_B, role: 'MEMBER' })
  db.kb.state.versions.clear(); db.kb.state.leases.length = 0
  vector.hits = []; vector.requests = 0; llm.requests = []; llm.mode = 'cite-all'

  apollo = await seedMeeting({ title: 'Apollo kickoff', date: '2026-11-20', lines: [[0, 'Welcome to the Apollo kickoff.'], [75, 'We decided to migrate the database to PostgreSQL by January.'], [140, 'Priya owns the authentication module.']],
    summary: { overview: 'Kickoff of Apollo.', decisions: [{ text: 'Migrate the database to PostgreSQL', evidence: 'x', startSec: 75 }], insights: { topics: ['database migration'], people: [{ name: 'Priya Rao' }], projects: [{ name: 'Apollo' }], technologies: [{ name: 'PostgreSQL' }], unresolvedQuestions: [], dependencies: [] } },
    actions: [{ description: 'Draft the migration runbook', assignee: 'Priya Rao', project: 'Apollo', deadlineText: 'by 5 December', evidence: 'Priya will draft the migration runbook', startSec: 140 }],
    sections: '## AI Summary\n\n### Overview\nKickoff of Apollo and the database migration.' })
  sprint = await seedMeeting({ title: 'Sprint review', date: '2026-11-27', attendees: ['Sam Lee', 'Priya Rao'], lines: [[0, 'The sprint had two incidents with login.'], [20, 'Priya will fix the login timeout.']],
    summary: { overview: 'Sprint review: two login incidents were reported.', problems: ['Two login incidents'], solutions: ['Increase the session timeout'], nextSteps: ['Fix the login timeout'], insights: { topics: ['login incidents'], people: [{ name: 'Priya Rao' }], projects: [], technologies: [], unresolvedQuestions: [], dependencies: [] } },
    actions: [{ description: 'Fix the login timeout', assignee: 'Priya Rao', evidence: 'Priya will fix the login timeout.', startSec: 20 }, { description: 'Write the incident report', assignee: 'Sam Lee', deadlineText: 'Friday' }] })
  noTranscript = await seedMeeting({ title: 'Hallway chat', date: '2026-11-10' })
  otherCompany = await seedMeeting({ companyId: COMPANY_B, title: 'Competitor secret meeting', date: '2026-11-28', summary: { overview: 'B top secret plan' }, actions: [{ description: 'B secret task for Priya', assignee: 'Priya Rao' }] })
})

// the vector chunk that covers segment `i` of a meeting
const chunkOf = (m, i, extra = {}) => {
  const rows = db.tables.segments.rows.filter((r) => r.documentId === m.docId).sort((a, b) => a.idx - b.idx)
  const r = rows[i]
  return { documentId: m.docId, documentName: 'x', chunkIndex: i, startChar: r.startChar, endChar: r.endChar, text: m.text.slice(r.startChar, r.endChar), ...extra }
}

test('a transcript excerpt is cited with meeting title, date, the transcript segment and its TIMESTAMP', async () => {
  vector.hits = [chunkOf(apollo, 1)]
  const { status, body } = await ask('What did we decide about the database migration?')
  assert.equal(status, 200); assert.equal(body.grounded, true)
  const src = body.sources[0]
  assert.equal(src.kind, 'chunk'); assert.equal(src.source, 'MEETING')
  assert.deepEqual(src.meeting, {
    meetingId: apollo.docId, title: 'Apollo kickoff', date: '2026-11-20T00:00:00.000Z', section: 'transcript',
    segment: { text: 'We decided to migrate the database to PostgreSQL by January.', startSec: 75, endSec: 78, timestamp: '01:15' },
  })
})

test('a chunk spanning several segments is cited at its FIRST segment; the quoted text is only the part inside the chunk', async () => {
  const rows = db.tables.segments.rows.filter((r) => r.documentId === apollo.docId).sort((a, b) => a.idx - b.idx)
  vector.hits = [{ documentId: apollo.docId, chunkIndex: 0, startChar: rows[0].startChar, endChar: rows[2].endChar, text: apollo.text.slice(rows[0].startChar, rows[2].endChar) }]
  const { body } = await ask('What happened in the Apollo kickoff?')
  assert.deepEqual([body.sources[0].meeting.segment.timestamp, body.sources[0].meeting.segment.text, body.sources[0].meeting.segment.endSec], ['00:00', 'Welcome to the Apollo kickoff.', 143])
})

test('a chunk from the AI-summary part has no segment or timestamp (nothing is invented); typed notes are cited as notes', async () => {
  const start = apollo.text.indexOf('## AI Summary')
  vector.hits = [{ documentId: apollo.docId, chunkIndex: 5, startChar: start, endChar: apollo.text.length, text: apollo.text.slice(start) }, { documentId: noTranscript.docId, chunkIndex: 0, startChar: 0, endChar: 20, text: noTranscript.text.slice(0, 20) }]
  const { body } = await ask('Summarize the Apollo kickoff and the hallway chat')
  const [summarySrc, notesSrc] = body.sources
  assert.deepEqual([summarySrc.meeting.section, summarySrc.meeting.segment, summarySrc.meeting.title], ['ai_summary', null, 'Apollo kickoff'])
  assert.deepEqual([notesSrc.meeting.section, notesSrc.meeting.segment, notesSrc.meeting.title, notesSrc.meeting.date], ['notes', null, 'Hallway chat', '2026-11-10T00:00:00.000Z'])
})

test('"tasks assigned to Priya": structured action items are added with their CURRENT status and cited by meeting (+ timestamp of the quote)', async () => {
  const task = db.tables.actions.rows.find((a) => a.description === 'Fix the login timeout')
  Object.assign(task, { status: 'COMPLETED' }) // a teammate completed it after the meeting
  const { body } = await ask('What tasks were assigned to Priya?')
  assert.equal(body.grounded, true)
  const p = prompt()
  assert.ok(p.includes('Draft the migration runbook') && p.includes('Fix the login timeout'))
  assert.ok(/Fix the login timeout — status COMPLETED/.test(p), 'live status from the task list, not from the indexed text')
  assert.ok(/Draft the migration runbook — status OPEN; deadline as stated: by 5 December; project Apollo/.test(p))
  assert.ok(!p.includes('Write the incident report'), 'Sam\'s task is not part of Priya\'s tasks')
  assert.equal(body.retrieval.meetings.items, 2)
  const byTitle = Object.fromEntries(body.sources.map((s) => [s.meeting.title, s]))
  assert.deepEqual([byTitle['Apollo kickoff'].kind, byTitle['Apollo kickoff'].meeting.section, byTitle['Apollo kickoff'].meeting.segment.timestamp], ['meeting', 'action_items', '02:20'])
  assert.equal(byTitle['Sprint review'].meeting.date, '2026-11-27T00:00:00.000Z')
})

test('"deadlines": tasks with their deadline wording, for meetings of this company', async () => {
  const { body } = await ask('What deadlines were discussed?')
  assert.equal(body.grounded, true)
  assert.ok(prompt().includes('deadline as stated: Friday') && prompt().includes('deadline as stated: by 5 December'))
})

test('"last meeting": the MOST RECENT meeting summary is added, not an older one', async () => {
  const { body } = await ask('What happened in the last project meeting?')
  assert.equal(body.grounded, true)
  const p = prompt()
  assert.ok(p.includes('Sprint review: two login incidents were reported.'))
  assert.ok(!p.includes('Kickoff of Apollo.'))
  assert.ok(p.includes('Problems: Two login incidents') && p.includes('Next steps: Fix the login timeout'))
  assert.equal(body.sources[0].meeting.title, 'Sprint review')
})

test('"summarize all meetings related to Apollo": every meeting that mentions the project is included, others are not', async () => {
  const { body } = await ask('Summarize all meetings related to Apollo')
  assert.equal(body.grounded, true)
  const p = prompt()
  assert.ok(p.includes('Apollo kickoff') && p.includes('Kickoff of Apollo.'))
  assert.ok(!p.includes('Sprint review: two login incidents'), 'a meeting that never mentions Apollo is not included')
})

test('"who is responsible for the authentication module?" combines vector evidence with the meeting context', async () => {
  vector.hits = [chunkOf(apollo, 2)]
  const { body } = await ask('Who is responsible for the authentication module in the meetings?')
  assert.equal(body.grounded, true)
  assert.ok(body.sources.some((s) => s.kind === 'chunk' && s.meeting.segment.timestamp === '02:20'))
})

test('TENANT ISOLATION: another company\'s meetings, summaries and tasks never reach the prompt or the sources', async () => {
  for (const q of ['What tasks were assigned to Priya?', 'What happened in the last meeting?', 'Summarize all meetings', 'What deadlines were discussed?']) {
    const { body } = await ask(q)
    assert.ok(!prompt().includes('Competitor') && !prompt().includes('B top secret') && !prompt().includes('B secret task'), q)
    assert.ok(!JSON.stringify(body).includes('Competitor'), q)
  }
  const b = await ask('What happened in the last meeting?', tok(USER_B, COMPANY_B))
  assert.ok(prompt().includes('B top secret plan') && !prompt().includes('Sprint review') && !prompt().includes('Apollo'))
  assert.equal(b.body.sources[0].meeting.title, 'Competitor secret meeting')
})

test('questions that are not about meetings do not touch the meeting tables at all', async () => {
  const spy = []
  for (const t of ['meetingSummary', 'actionItem']) { const orig = db.prisma[t].findMany; db.prisma[t].findMany = async (a) => { spy.push(t); return orig(a) } }
  vector.hits = [{ documentId: noTranscript.docId, chunkIndex: 0, startChar: 0, endChar: 10, text: 'Refund policy: 30 days.' }]
  await ask('What is the refund policy?')
  assert.deepEqual(spy, [])
})

test('nothing found anywhere: the answer is "not grounded", no invented meeting content', async () => {
  await db.tables.documents.deleteMany({ where: { companyId: COMPANY_A } })
  llm.mode = 'unanswerable'
  const { body } = await ask('What happened in the last meeting?')
  assert.equal(body.grounded, false)
  assert.equal(llm.requests.length, 0, 'with no context the LLM is not even asked')
})

test('a failure while reading meeting data never breaks Ask AI: the normal answer is still given', async () => {
  const orig = db.prisma.meetingSummary.findMany
  db.prisma.meetingSummary.findMany = async () => { throw new Error('db hiccup') }
  vector.hits = [chunkOf(apollo, 1)]
  const { status, body } = await ask('What did we decide about the database in the meeting?')
  db.prisma.meetingSummary.findMany = orig
  assert.equal(status, 200); assert.equal(body.grounded, true); assert.equal(body.sources[0].kind, 'chunk')
})
