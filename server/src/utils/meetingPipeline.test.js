// The background pipeline and worker against the in-memory database: stage results are kept, retries resume where they stopped,
// nothing is processed twice, crashed jobs are recovered, and a meeting deleted mid-run is abandoned quietly.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { makeMeetingDb, newId } from '../test-helpers/fakeMeetingDb.js'

const db = makeMeetingDb()
mock.module('../prisma.js', { defaultExport: db.prisma })
const { runMeetingJob } = await import('./meetingPipeline.js')
const { createMeetingWorker } = await import('./jobQueue.js')
const { normalizeRecording } = await import('./meetings.js')
const { TranscriptionError } = await import('./transcriptionClient.js')
const { LlmError } = await import('./llm.js')
const { cleanText } = await import('./textExtractor.js')

const COMPANY = '11111111-1111-4111-8111-111111111111'
const RESULT = { language: 'hi', durationSec: 75, provider: 'groq', model: 'whisper-large-v3', segments: [
  { start: 0, end: 3, text: 'Welcome everyone, let us start with Apollo.', language: 'en' },
  { start: 10, end: 14, text: 'Priya, please update the runbook by 5 December.', language: 'en' },
  { start: 40, end: 44, text: 'आज हम database migration पर बात करेंगे।', language: 'hi' },
] }
const ANALYSIS = {
  summary: { overview: 'Apollo planning.', discussionPoints: ['Apollo'], decisions: [{ text: 'Adopt PostgreSQL', evidence: 'x', startSec: 40 }], problems: [], solutions: [], announcements: [], pendingTasks: [], nextSteps: ['Ship'] },
  insights: { topics: ['Apollo'], people: [{ name: 'Priya Rao' }], projects: [{ name: 'Apollo' }], technologies: [], unresolvedQuestions: [], dependencies: [] },
  actionItems: [{ description: 'Update the runbook', assignee: 'Priya Rao', deadlineText: '5 December', dueDate: new Date('2026-12-05'), project: 'Apollo', priority: null, evidence: 'Priya, please update the runbook by 5 December.', startSec: 10 }],
  model: 'test-model', windows: 1, dropped: {},
}

function makeDeps(over = {}) {
  const calls = { submit: 0, analyze: 0, update: 0, delete: 0, texts: [] }
  const deps = {
    submitJob: async () => { calls.submit += 1; return { jobId: `remote-${calls.submit}` } },
    getJob: async () => ({ status: 'done', progress: 100, result: RESULT }),
    deleteJob: async () => { calls.delete += 1 },
    analyzeTranscript: async () => { calls.analyze += 1; return ANALYSIS },
    // behaves like updateMeetingContent without the vector / graph stores: saves the text, reports the stage results
    updateMeetingContent: async ({ companyId, documentId, extractedText }) => {
      calls.update += 1; calls.texts.push(extractedText)
      const res = await db.prisma.document.updateMany({ where: { id: documentId, companyId, source: 'MEETING' }, data: { extractedText } })
      if (res.count !== 1) return null
      return { doc: {}, indexing: deps.indexing ?? { status: 'indexed', chunks: 3 }, graph: { status: 'processed' } }
    },
    mediaExists: async () => true, llmConfigured: () => true, sleep: async () => {}, pollMs: () => 0, maxWaitMs: () => 60_000,
    ...over,
  }
  return { deps, calls }
}

// A recording as the upload route leaves it, with its job already claimed (PROCESSING, attempt 1).
async function seed({ companyId = COMPANY, status = 'PROCESSING', language = 'auto' } = {}) {
  const documentId = newId()
  const item = normalizeRecording({ title: 'Sprint planning', date: '2026-11-27', attendees: ['Priya Rao', 'Sam Lee'], organizer: 'Sam Lee', platform: 'Zoom' },
    { key: `${companyId}/${documentId}.wav`, kind: 'audio', mime: 'audio/wav', size: 1000, originalName: 'standup.wav', ext: '.wav' })
  await db.prisma.document.create({ data: { id: documentId, companyId, source: 'MEETING', externalId: item.externalId, sourceType: item.sourceType, sourceUrl: item.sourceUrl, sourceMetadata: item.sourceMetadata, originalName: item.originalName, fileName: item.fileName, mimeType: item.mimeType, fileSize: 1000, extractedText: item.extractedText } })
  const job = await db.prisma.transcriptionJob.create({ data: { companyId, documentId, status, language, attempts: status === 'PROCESSING' ? 1 : 0, heartbeatAt: new Date() } })
  return { documentId, job }
}
const rowsOf = (t, documentId) => t.rows.filter((r) => r.documentId === documentId)
const jobOf = (documentId) => db.tables.jobs.rows.find((j) => j.documentId === documentId)
const docOf = (documentId) => db.tables.documents.rows.find((d) => d.id === documentId)
const requeue = (documentId) => Object.assign(jobOf(documentId), { status: 'PROCESSING', attempts: jobOf(documentId).attempts + 1, errorCode: null, errorMessage: null, remoteJobId: null })

test('happy path: transcript + segments + summary + action items are stored, the text is indexed, the job is COMPLETED', async () => {
  const { documentId, job } = await seed({ language: 'hinglish' })
  const { deps, calls } = makeDeps()
  const out = await runMeetingJob(job, deps)
  assert.deepEqual(out, { status: 'completed' })

  const j = jobOf(documentId)
  assert.equal(j.status, 'COMPLETED'); assert.equal(j.progress, 100); assert.equal(j.stage, 'done'); assert.equal(j.errorCode, null)
  assert.deepEqual(j.stageStatus, { transcription: 'ok', analysis: 'ok', indexing: 'ok', graph: 'ok' })
  assert.equal(j.remoteJobId, 'remote-1'); assert.equal(calls.delete, 1, 'the service is told to forget the job')

  const t = rowsOf(db.tables.transcripts, documentId)[0]
  assert.equal(t.language, 'hi'); assert.equal(t.durationSec, 75); assert.equal(t.provider, 'groq'); assert.equal(t.segmentCount, 3)
  const segs = rowsOf(db.tables.segments, documentId).sort((a, b) => a.idx - b.idx)
  const text = docOf(documentId).extractedText
  assert.deepEqual(segs.map((s) => text.slice(s.startChar, s.endChar)), RESULT.segments.map((s) => s.text), 'offsets point at the exact segment text in the stored document')
  assert.deepEqual(segs.map((s) => s.startSec), [0, 10, 40])
  assert.ok(text.slice(t.bodyStartChar, t.bodyEndChar).startsWith('Welcome everyone') && text.slice(t.bodyStartChar, t.bodyEndChar).endsWith('बात करेंगे।'))

  assert.ok(text.includes('## Transcript') && text.includes('## AI Summary') && text.includes('## Action Items'))
  assert.ok(text.includes('- [Priya Rao] Update the runbook (deadline: 5 December; project: Apollo)'))
  assert.equal(rowsOf(db.tables.summaries, documentId).length, 1)
  const items = rowsOf(db.tables.actions, documentId)
  assert.deepEqual([items.length, items[0].assignee, items[0].status, items[0].startSec], [1, 'Priya Rao', 'OPEN', 10])
  assert.equal(calls.update, 1, 'one indexing pass for the final text')
})

test('progress only moves forward and is saved while the service is still working', async () => {
  const { documentId, job } = await seed()
  const seen = []
  const orig = db.tables.jobs.updateMany
  db.tables.jobs.updateMany = async (a) => { if (a.data.progress !== undefined) seen.push(a.data.progress); return orig(a) }
  let polls = 0
  const { deps } = makeDeps({ getJob: async () => (++polls < 4 ? { status: 'running', progress: polls * 25, stage: 'transcribing' } : { status: 'done', progress: 100, result: RESULT }) })
  await runMeetingJob(job, deps)
  db.tables.jobs.updateMany = orig
  assert.ok(seen.includes(18) && seen.includes(35) && seen.includes(53), `service progress is scaled into 0-70: ${seen}`)
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b))
  assert.equal(jobOf(documentId).progress, 100)
})

test('transcription failure from the service: job FAILED with a safe message, nothing half-stored', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ getJob: async () => ({ status: 'failed', error: { code: 'no_audio_stream', message: 'x' } }) })
  const out = await runMeetingJob(job, deps)
  assert.deepEqual([out.status, out.code, out.retryable], ['failed', 'no_audio_stream', false])
  const j = jobOf(documentId)
  assert.equal(j.status, 'FAILED'); assert.equal(j.errorMessage, 'This file has no audio track to transcribe.'); assert.equal(j.stageStatus.transcription, 'failed')
  assert.equal(rowsOf(db.tables.transcripts, documentId).length, 0)
  assert.ok(docOf(documentId).extractedText.includes('Transcription is in progress'), 'the placeholder is untouched')
})

test('service down at submit time: FAILED and retryable', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ submitJob: async () => { throw new TranscriptionError('The transcription service is not reachable. Please try again later.', 'TRANSCRIPTION_UNAVAILABLE', { status: 503 }) } })
  const out = await runMeetingJob(job, deps)
  assert.deepEqual([out.status, out.code, out.retryable], ['failed', 'TRANSCRIPTION_UNAVAILABLE', true])
  assert.match(jobOf(documentId).errorMessage, /not reachable/)
})

test('the service forgot the job (it restarted): the recording is submitted again, once', async () => {
  const { documentId, job } = await seed()
  let polls = 0
  const { deps, calls } = makeDeps({ getJob: async (id) => { polls += 1; if (id === 'remote-1') throw new TranscriptionError('lost', 'JOB_LOST'); return { status: 'done', progress: 100, result: RESULT } } })
  assert.equal((await runMeetingJob(job, deps)).status, 'completed')
  assert.equal(calls.submit, 2)

  const second = await seed()
  const { deps: d2, calls: c2 } = makeDeps({ getJob: async () => { throw new TranscriptionError('lost', 'JOB_LOST') } })
  const out = await runMeetingJob(second.job, d2)
  assert.equal(out.status, 'failed'); assert.equal(c2.submit, 2, 'resubmitted once, then gave up')
})

test('a poll that never finishes times out with a retryable error', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ getJob: async () => ({ status: 'running', progress: 5 }), maxWaitMs: () => -1 })
  const out = await runMeetingJob(job, deps)
  assert.equal(out.code, 'TRANSCRIPTION_TIMEOUT')
  assert.equal(jobOf(documentId).status, 'FAILED')
})

test('empty transcript and missing recording are reported as non-retryable problems with clear messages', async () => {
  const a = await seed()
  const { deps } = makeDeps({ getJob: async () => ({ status: 'done', result: { segments: [] } }) })
  const out = await runMeetingJob(a.job, deps)
  assert.deepEqual([out.code, out.retryable], ['empty_transcript', false])
  assert.match(jobOf(a.documentId).errorMessage, /No speech was found/)

  const b = await seed()
  const { deps: d2 } = makeDeps({ mediaExists: async () => false })
  assert.equal((await runMeetingJob(b.job, d2)).code, 'MEDIA_MISSING')
})

test('FAILED SUMMARY never destroys the transcript: it is saved and indexed, the job is FAILED at "summarizing", and RETRY resumes without transcribing again', async () => {
  const { documentId, job } = await seed()
  const { deps, calls } = makeDeps({ analyzeTranscript: async () => { calls.analyze += 1; throw new LlmError('The AI provider is busy. Please try again in a moment.', 429, 'LLM_RATE_LIMITED') } })
  const out = await runMeetingJob(job, deps)
  assert.deepEqual([out.status, out.stage], ['failed', 'analysis'])
  const j = jobOf(documentId)
  assert.deepEqual([j.status, j.stage, j.errorCode], ['FAILED', 'summarizing', 'LLM_RATE_LIMITED'])
  assert.deepEqual(j.stageStatus, { transcription: 'ok', analysis: 'failed', indexing: 'ok', graph: 'ok' })
  assert.match(j.errorMessage, /transcript is saved and searchable/)
  assert.equal(rowsOf(db.tables.transcripts, documentId).length, 1)
  assert.equal(rowsOf(db.tables.segments, documentId).length, 3)
  assert.ok(docOf(documentId).extractedText.includes('Welcome everyone') && !docOf(documentId).extractedText.includes('## AI Summary'))
  assert.equal(calls.update, 1, 'the transcript was indexed even though the summary failed')

  // Retry: the same row goes back to PROCESSING (the route + worker do this), and only the missing stage runs.
  const retry = makeDeps()
  const out2 = await runMeetingJob(requeue(documentId), retry.deps)
  assert.equal(out2.status, 'completed')
  assert.deepEqual([retry.calls.submit, retry.calls.analyze], [0, 1], 'no second transcription, one analysis')
  assert.equal(rowsOf(db.tables.transcripts, documentId).length, 1)
  assert.equal(rowsOf(db.tables.actions, documentId).length, 1)
  assert.ok(docOf(documentId).extractedText.includes('## AI Summary'))
})

test('FAILED INDEXING keeps transcript, summary and action items; retry only re-indexes', async () => {
  const { documentId, job } = await seed()
  const first = makeDeps()
  first.deps.indexing = { status: 'failed', code: 'EMBEDDING_UNAVAILABLE', message: 'The search index is not available.' }
  const out = await runMeetingJob(job, first.deps)
  assert.deepEqual([out.status, out.stage], ['failed', 'indexing'])
  const j = jobOf(documentId)
  assert.deepEqual([j.status, j.errorCode, j.stageStatus.indexing], ['FAILED', 'EMBEDDING_UNAVAILABLE', 'failed'])
  assert.match(j.errorMessage, /transcript is saved/)
  assert.equal(rowsOf(db.tables.summaries, documentId).length, 1)
  assert.equal(rowsOf(db.tables.actions, documentId).length, 1)
  assert.equal(rowsOf(db.tables.transcripts, documentId).length, 1)

  const retry = makeDeps()
  assert.equal((await runMeetingJob(requeue(documentId), retry.deps)).status, 'completed')
  assert.deepEqual([retry.calls.submit, retry.calls.analyze, retry.calls.update], [0, 0, 1])
  assert.equal(rowsOf(db.tables.actions, documentId).length, 1, 'no duplicate action items')
})

test('a retry never overwrites what users did to action items', async () => {
  const { documentId, job } = await seed()
  const first = makeDeps()
  first.deps.indexing = { status: 'failed', code: 'X', message: 'x' }
  await runMeetingJob(job, first.deps)
  rowsOf(db.tables.actions, documentId)[0].status = 'COMPLETED'
  await runMeetingJob(requeue(documentId), makeDeps().deps)
  const items = rowsOf(db.tables.actions, documentId)
  assert.deepEqual([items.length, items[0].status], [1, 'COMPLETED'])
})

test('no LLM key: analysis is "skipped", the transcript is indexed and the job still COMPLETES', async () => {
  const { documentId, job } = await seed()
  const { deps, calls } = makeDeps({ llmConfigured: () => false })
  assert.equal((await runMeetingJob(job, deps)).status, 'completed')
  assert.equal(jobOf(documentId).stageStatus.analysis, 'skipped')
  assert.equal(calls.analyze, 0); assert.equal(rowsOf(db.tables.summaries, documentId).length, 0)
  assert.ok(!docOf(documentId).extractedText.includes('## AI Summary'))
})

test('graph step trouble never fails the job; it is only reported', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps()
  const upd = deps.updateMeetingContent
  deps.updateMeetingContent = async (a) => ({ ...(await upd(a)), graph: { status: 'failed' } })
  assert.equal((await runMeetingJob(job, deps)).status, 'completed')
  assert.equal(jobOf(documentId).stageStatus.graph, 'failed')
})

test('a meeting deleted while its job runs is abandoned quietly (no rows created, no crash)', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ getJob: async () => { await db.prisma.document.deleteMany({ where: { id: documentId } }); return { status: 'done', result: RESULT } } })
  const out = await runMeetingJob(job, deps)
  assert.equal(out.status, 'aborted')
  assert.equal(rowsOf(db.tables.transcripts, documentId).length + rowsOf(db.tables.segments, documentId).length + rowsOf(db.tables.jobs, documentId).length, 0)
})

test('a job whose lease was lost (status changed by someone else) stops without writing results', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ getJob: async () => { jobOf(documentId).status = 'PENDING'; return { status: 'running', progress: 10 } } })
  assert.equal((await runMeetingJob(job, deps)).status, 'aborted')
  assert.equal(rowsOf(db.tables.transcripts, documentId).length, 0)
})

test('a crash inside a stage becomes a FAILED job with a generic message (no stack, no internals)', async () => {
  const { documentId, job } = await seed()
  const { deps } = makeDeps({ analyzeTranscript: async () => { throw new TypeError("Cannot read properties of undefined (reading 'secret')") } })
  const out = await runMeetingJob(job, deps)
  assert.equal(out.status, 'failed') // analysis failures are contained; the transcript stays
  assert.ok(!JSON.stringify(jobOf(documentId)).includes('secret'))
  const second = await seed()
  const d2 = makeDeps({ getJob: async () => { throw new RangeError('boom internal detail') } })
  assert.equal((await runMeetingJob(second.job, d2.deps)).code, 'PROCESSING_FAILED')
  assert.equal(jobOf(second.documentId).errorMessage, 'Processing failed unexpectedly. Please retry.')
})

test('data isolation: results are written with the job\'s company and a job can only touch its own company\'s meeting', async () => {
  const OTHER = '99999999-9999-4999-8999-999999999999'
  const mine = await seed()
  const theirs = await seed({ companyId: OTHER })
  const crossJob = { ...mine.job, documentId: theirs.documentId } // a job row pointing at another company's meeting
  const { deps } = makeDeps()
  assert.equal((await runMeetingJob(crossJob, deps)).status, 'aborted')
  assert.equal(rowsOf(db.tables.transcripts, theirs.documentId).length, 0)
  assert.ok(docOf(theirs.documentId).extractedText.includes('Transcription is in progress'))
})

// ------------------------------------------------------------------ worker

const worker = (over = {}) => createMeetingWorker({ db: db.prisma, pollMs: 50, staleMs: 120_000, ...over })
const clearJobs = () => { db.tables.jobs.rows.length = 0 }
// Waits for a condition instead of sleeping a fixed time (a fixed sleep is what makes timing tests flaky on a slow machine).
const until = async (cond, ms = 5000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out waiting for condition'); await new Promise((r) => setTimeout(r, 10)) } }

test('worker: claims the OLDEST pending job atomically and marks it PROCESSING with attempts + heartbeat', async () => {
  clearJobs()
  const a = await seed({ status: 'PENDING' }); const b = await seed({ status: 'PENDING' })
  jobOf(a.documentId).createdAt = new Date(Date.now() - 5000)
  const claimed = await worker().claim()
  assert.equal(claimed.documentId, a.documentId)
  assert.deepEqual([claimed.status, claimed.attempts], ['PROCESSING', 1])
  assert.ok(claimed.heartbeatAt && claimed.startedAt)
  assert.equal(jobOf(b.documentId).status, 'PENDING')
})

test('worker: two workers racing for one job - exactly one runs it', async () => {
  clearJobs()
  await seed({ status: 'PENDING' })
  const results = await Promise.all([worker().claim(), worker().claim(), worker().claim()])
  assert.equal(results.filter(Boolean).length, 1)
})

test('worker: a finished or failed job is never picked up again on its own (no duplicate processing)', async () => {
  clearJobs()
  const done = await seed({ status: 'COMPLETED' }); const failed = await seed({ status: 'FAILED' })
  assert.equal(await worker().claim(), null)
  assert.equal(jobOf(done.documentId).attempts, 0); assert.equal(jobOf(failed.documentId).status, 'FAILED')
})

test('worker: runs jobs up to the concurrency limit, and the next one starts when a slot frees up', async () => {
  clearJobs()
  for (let i = 0; i < 3; i += 1) await seed({ status: 'PENDING' })
  let active = 0, peak = 0; const finished = []
  const releases = []
  const w = worker({ concurrency: 2, run: (job) => new Promise((resolve) => { active += 1; peak = Math.max(peak, active); releases.push(() => { active -= 1; finished.push(job.id); jobOf(job.documentId).status = 'COMPLETED'; resolve() }) }) })
  w.start()
  await until(() => releases.length === 2)
  await new Promise((r) => setTimeout(r, 100)) // give a (wrongly) unlimited worker the chance to start the third job
  assert.equal(peak, 2); assert.equal(releases.length, 2)
  releases.shift()()
  await until(() => releases.length === 2) // the third job starts once a slot is free
  assert.equal(releases.length, 2, 'the third job started after a slot freed')
  releases.splice(0).forEach((f) => f())
  await w.stop()
  assert.equal(finished.length, 3)
})

test('worker: RESTART SAFETY - a PROCESSING job with a stale or missing heartbeat is re-queued; a live one is left alone', async () => {
  clearJobs()
  const stale = await seed(); const none = await seed(); const live = await seed()
  jobOf(stale.documentId).heartbeatAt = new Date(Date.now() - 10 * 60_000)
  jobOf(none.documentId).heartbeatAt = null
  assert.equal(await worker().recoverStale(), 2)
  assert.equal(jobOf(stale.documentId).status, 'PENDING'); assert.equal(jobOf(stale.documentId).stage, 'queued')
  assert.equal(jobOf(none.documentId).status, 'PENDING')
  assert.equal(jobOf(live.documentId).status, 'PROCESSING')
})

test('worker: a crashed job run is marked FAILED, the worker keeps going', async () => {
  clearJobs()
  const a = await seed({ status: 'PENDING' }); const b = await seed({ status: 'PENDING' })
  jobOf(b.documentId).createdAt = new Date(Date.now() + 1000)
  const ran = []
  const w = worker({ run: async (job) => { ran.push(job.documentId); if (job.documentId === a.documentId) throw new Error('kaboom'); jobOf(job.documentId).status = 'COMPLETED' } })
  w.start(); await until(() => ran.length === 2 && jobOf(b.documentId).status === 'COMPLETED'); await w.stop()
  assert.equal(jobOf(a.documentId).status, 'FAILED'); assert.equal(jobOf(a.documentId).errorCode, 'PROCESSING_FAILED')
  assert.equal(jobOf(b.documentId).status, 'COMPLETED'); assert.equal(ran.length, 2)
})

test('worker + pipeline end to end: a PENDING job becomes COMPLETED with its transcript stored, and is not run again', async () => {
  clearJobs()
  const { documentId } = await seed({ status: 'PENDING' })
  const { deps, calls } = makeDeps()
  const w = worker({ run: (job) => runMeetingJob(job, deps) })
  w.start(); await until(() => jobOf(documentId).status === 'COMPLETED')
  assert.equal(jobOf(documentId).status, 'COMPLETED'); assert.equal(rowsOf(db.tables.transcripts, documentId).length, 1)
  await new Promise((r) => setTimeout(r, 200)); await w.stop()
  assert.equal(calls.submit, 1, 'ticks after completion do not reprocess')
})
