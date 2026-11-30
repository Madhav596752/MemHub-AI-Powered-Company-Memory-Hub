// One recording, start to finish. Called by the background worker (jobQueue.js) with a TranscriptionJob row.
//
//   1 transcription  Python service (Whisper) -> segments            -> Transcript + TranscriptSegment + Document.extractedText
//   2 analysis       LLM summary / decisions / action items          -> MeetingSummary + ActionItem          (needs GROQ_API_KEY)
//   3 indexing       text -> chunks -> embeddings -> ChromaDB, then NLP -> Neo4j (done by the existing pipeline)
//
// EVERY STAGE IS STORED BEFORE THE NEXT ONE STARTS, and a stage that already has its result is skipped on a retry. So:
//   - a failed summary never removes the transcript; a failed index never removes the transcript or the summary;
//   - "Retry" continues at the first stage that has no result (it never transcribes twice, never duplicates action items);
//   - after a crash / restart the worker simply runs the job again and it resumes the same way.
// Job status: COMPLETED when transcription + analysis (or "skipped" because no LLM key is set) + indexing all succeeded.
// FAILED (retryable) when transcription or indexing failed, or analysis failed. The knowledge-graph step reports its own
// status and never fails a job (it can be re-run from Knowledge Base / POST /api/graph/documents/:id/reprocess).
import prisma from '../prisma.js'
import { cleanText } from './textExtractor.js'
import { normalizeMeeting, updateMeetingContent, MeetingInputError } from './meetings.js'
import { mediaPath, mediaExists } from './mediaStorage.js'
import { buildTranscriptBody, countWords } from './transcriptBuilder.js'
import { analyzeTranscript, renderAnalysisSections } from './meetingAnalysis.js'
import { TranscriptionError, deleteJob, describeServiceError, getJob, submitJob, validateResult } from './transcriptionClient.js'
import { LlmError, llmConfig } from './llm.js'
import { runInTransaction } from './tx.js'

export class PipelineError extends Error {
  constructor(stage, code, message, retryable = true) {
    super(message)
    this.name = 'PipelineError'
    this.stage = stage
    this.code = code
    this.retryable = retryable
  }
}
// The job row no longer belongs to this run (meeting deleted, or the job was taken over): stop quietly.
class Aborted extends Error {}

const TRANSCRIPT_HEADING = '\n## Transcript\n\n'
const SEGMENT_BATCH = 1000

const defaultDeps = {
  submitJob, getJob, deleteJob, analyzeTranscript, updateMeetingContent, mediaExists,
  llmConfigured: () => Boolean(llmConfig().apiKey),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  pollMs: () => Number.parseInt(process.env.TRANSCRIPTION_POLL_MS ?? '', 10) || 2000,
  maxWaitMs: () => (Number.parseInt(process.env.MEETING_TRANSCRIBE_TIMEOUT_MIN ?? '', 10) || 180) * 60_000,
}

const PROGRESS = { transcribeEnd: 70, stored: 72, analysisStart: 75, analysisEnd: 90, indexing: 92 }

// ---------------------------------------------------------------- helpers

function metaOf(doc) {
  const m = doc.sourceMetadata && typeof doc.sourceMetadata === 'object' ? doc.sourceMetadata : {}
  return m
}

// Rebuilds the item fields of the meeting header from the stored row (the same values normalizeMeeting wrote at upload).
function headerInput(doc) {
  const m = metaOf(doc)
  return { title: m.meetingTitle, date: m.meetingDate, attendees: m.attendees ?? [], organizer: m.organizer, platform: m.platform, meetingUrl: doc.sourceUrl }
}

function rowsToRelative(rows, bodyStart) {
  return rows.map((r) => ({ idx: r.idx, startSec: r.startSec, endSec: r.endSec, startChar: r.startChar - bodyStart, endChar: r.endChar - bodyStart }))
}

// ---------------------------------------------------------------- stage 1: transcription

async function transcribe({ job, doc, media, deps, report }) {
  const key = media?.key
  if (!key || !(await deps.mediaExists(key))) {
    throw new PipelineError('transcription', 'MEDIA_MISSING', 'The recording file is no longer on the server. Upload the meeting again.', false)
  }
  const filePath = mediaPath(key)
  let remoteId = job.remoteJobId || null
  let resubmitted = false
  const started = Date.now()

  for (;;) {
    if (!remoteId) {
      try {
        const sent = await deps.submitJob({ filePath, filename: media.originalName || `recording${key.slice(key.lastIndexOf('.'))}`, jobKey: `meeting:${doc.id}:${job.attempts}`, language: job.language || 'auto' })
        remoteId = sent.jobId
      } catch (err) {
        if (err instanceof TranscriptionError) throw new PipelineError('transcription', err.code, err.message, err.retryable)
        throw err
      }
      await report({ remoteJobId: remoteId })
    }
    try {
      for (;;) {
        let st
        st = await deps.getJob(remoteId)
        if (st.status === 'done') {
          let result
          try {
            result = validateResult(st.result)
          } catch (err) {
            throw new PipelineError('transcription', err.code || 'TRANSCRIPTION_FAILED', err.message, err.retryable ?? true)
          }
          await deps.deleteJob(remoteId)
          return result
        }
        if (st.status === 'failed') {
          const d = describeServiceError(st.error)
          await deps.deleteJob(remoteId)
          throw new PipelineError('transcription', d.code, d.message, d.retryable)
        }
        await report({ stage: 'transcribing', progress: Math.round((Math.min(100, Math.max(0, Number(st.progress) || 0)) / 100) * PROGRESS.transcribeEnd) })
        if (Date.now() - started > deps.maxWaitMs()) {
          throw new PipelineError('transcription', 'TRANSCRIPTION_TIMEOUT', 'Transcription took too long and was stopped. Please retry.', true)
        }
        await deps.sleep(deps.pollMs())
      }
    } catch (err) {
      if (err instanceof TranscriptionError && err.code === 'JOB_LOST' && !resubmitted) {
        // The service restarted and forgot the job. We still have the recording: submit it again (once).
        resubmitted = true
        remoteId = null
        await report({ remoteJobId: null })
        continue
      }
      if (err instanceof TranscriptionError) throw new PipelineError('transcription', err.code, err.message, err.retryable)
      throw err
    }
  }
}

// Stores the transcript: text in Document.extractedText, segments with offsets into it. One transaction.
async function storeTranscript({ doc, result }) {
  const body = buildTranscriptBody(result.segments)
  if (!body.text) throw new PipelineError('transcription', 'empty_transcript', 'No speech was found in this recording.', false)
  let item
  try {
    item = normalizeMeeting({ ...headerInput(doc), kind: 'transcript', content: body.text }, { externalId: doc.externalId, createdAt: metaOf(doc).createdAt })
  } catch (err) {
    if (err instanceof MeetingInputError) throw new PipelineError('transcription', err.code, `${err.message}. Raise MEETING_MAX_CHARS or split the recording.`, false)
    throw err
  }
  const bodyStart = item.extractedText.indexOf(TRANSCRIPT_HEADING) + TRANSCRIPT_HEADING.length
  if (bodyStart < TRANSCRIPT_HEADING.length || item.extractedText.slice(bodyStart, bodyStart + body.text.length) !== body.text) {
    throw new PipelineError('transcription', 'OFFSET_MISMATCH', 'The transcript could not be stored consistently. Please retry.', true)
  }
  const meta = metaOf(doc)
  const sourceMetadata = { ...item.sourceMetadata, contentKind: 'recording', media: meta.media, ...(result.language ? { language: result.language } : {}) }

  await runInTransaction(prisma, async (tx) => {
    await tx.transcript.deleteMany({ where: { documentId: doc.id, companyId: doc.companyId } }) // segments cascade
    const t = await tx.transcript.create({
      data: {
        documentId: doc.id, companyId: doc.companyId, language: result.language, durationSec: result.durationSec, provider: result.provider, model: result.model,
        segmentCount: body.segments.length, wordCount: body.wordCount, bodyStartChar: bodyStart, bodyEndChar: bodyStart + body.text.length,
      },
    })
    for (let i = 0; i < body.segments.length; i += SEGMENT_BATCH) {
      await tx.transcriptSegment.createMany({
        data: body.segments.slice(i, i + SEGMENT_BATCH).map((s) => ({
          transcriptId: t.id, companyId: doc.companyId, documentId: doc.id, idx: s.idx, startSec: s.startSec, endSec: s.endSec,
          startChar: s.startChar + bodyStart, endChar: s.endChar + bodyStart, speaker: s.speaker, language: s.language,
        })),
      })
    }
    const res = await tx.document.updateMany({ where: { id: doc.id, companyId: doc.companyId, source: 'MEETING' }, data: { extractedText: item.extractedText, sourceMetadata } })
    if (res.count !== 1) throw new Aborted('meeting deleted')
  })
}

// ---------------------------------------------------------------- stage 2: analysis

const arr = (v) => (Array.isArray(v) ? v : [])

async function storeAnalysis({ doc, analysis }) {
  const data = {
    documentId: doc.id, companyId: doc.companyId, overview: analysis.summary.overview || '',
    discussionPoints: analysis.summary.discussionPoints, decisions: analysis.summary.decisions, problems: analysis.summary.problems,
    solutions: analysis.summary.solutions, announcements: analysis.summary.announcements, pendingTasks: analysis.summary.pendingTasks,
    nextSteps: analysis.summary.nextSteps, insights: analysis.insights, model: analysis.model, generatedAt: new Date(),
  }
  await runInTransaction(prisma, async (tx) => {
    await tx.meetingSummary.deleteMany({ where: { documentId: doc.id, companyId: doc.companyId } })
    await tx.meetingSummary.create({ data })
    // Action items are only created when the meeting has none: a user's status changes must never be overwritten by a re-run.
    const existing = await tx.actionItem.count({ where: { documentId: doc.id, companyId: doc.companyId } })
    if (existing === 0 && analysis.actionItems.length) {
      await tx.actionItem.createMany({
        data: analysis.actionItems.map((a) => ({
          companyId: doc.companyId, documentId: doc.id, description: a.description, assignee: a.assignee, deadlineText: a.deadlineText,
          dueDate: a.dueDate, project: a.project, priority: a.priority, evidence: a.evidence, startSec: a.startSec,
        })),
      })
    }
  })
}

function sectionsFromDb(summary, items) {
  if (!summary && items.length === 0) return ''
  return renderAnalysisSections({
    summary: summary && {
      overview: summary.overview, discussionPoints: arr(summary.discussionPoints), decisions: arr(summary.decisions), problems: arr(summary.problems),
      solutions: arr(summary.solutions), announcements: arr(summary.announcements), pendingTasks: arr(summary.pendingTasks), nextSteps: arr(summary.nextSteps),
    },
    insights: summary?.insights ?? null,
    actionItems: items.map((a) => ({ description: a.description, assignee: a.assignee, deadlineText: a.deadlineText, project: a.project, priority: a.priority })),
  })
}

// ---------------------------------------------------------------- the job

// job: a TranscriptionJob row that this worker has just claimed (status PROCESSING, attempts already incremented).
export async function runMeetingJob(job, overrides = {}) {
  const deps = { ...defaultDeps, ...overrides }
  const { id: jobId, companyId, documentId } = job
  const stageStatus = { ...(job.stageStatus && typeof job.stageStatus === 'object' ? job.stageStatus : {}) }
  let current = { stage: 'queued', progress: 0 }

  // Every progress write doubles as the heartbeat and as the lease check: if the row is no longer PROCESSING (meeting deleted,
  // job taken over) updateMany matches nothing and this run stops.
  const report = async (fields = {}) => {
    current = { ...current, ...(fields.stage ? { stage: fields.stage } : {}), ...(fields.progress !== undefined ? { progress: fields.progress } : {}) }
    const res = await prisma.transcriptionJob.updateMany({
      where: { id: jobId, status: 'PROCESSING' },
      data: { ...fields, stageStatus, heartbeatAt: new Date() },
    })
    if (res.count !== 1) throw new Aborted('job no longer active')
  }
  const beat = setInterval(() => { prisma.transcriptionJob.updateMany({ where: { id: jobId, status: 'PROCESSING' }, data: { heartbeatAt: new Date() } }).catch(() => {}) }, 10_000)
  beat.unref?.()

  const finish = (status, extra = {}) => prisma.transcriptionJob.updateMany({
    where: { id: jobId, status: 'PROCESSING' },
    data: { status, stageStatus, finishedAt: new Date(), heartbeatAt: new Date(), ...extra },
  })

  try {
    let doc = await prisma.document.findFirst({ where: { id: documentId, companyId, source: 'MEETING' } })
    if (!doc) return { status: 'aborted' }
    await report({ errorCode: null, errorMessage: null })

    // ---- 1. transcription (skipped when the transcript already exists: retry after a later stage failed)
    let transcript = await prisma.transcript.findFirst({ where: { documentId, companyId } })
    if (!transcript) {
      await report({ stage: 'transcribing', progress: 1 })
      const result = await transcribe({ job, doc, media: metaOf(doc).media, deps, report })
      await report({ stage: 'saving', progress: PROGRESS.transcribeEnd })
      await storeTranscript({ doc, result })
      transcript = await prisma.transcript.findFirst({ where: { documentId, companyId } })
      doc = await prisma.document.findFirst({ where: { id: documentId, companyId, source: 'MEETING' } })
      if (!doc || !transcript) return { status: 'aborted' }
    }
    stageStatus.transcription = 'ok'
    await report({ stage: 'saving', progress: PROGRESS.stored })

    // ---- 2. analysis (summary + action items)
    let summary = await prisma.meetingSummary.findFirst({ where: { documentId, companyId } })
    let analysisError = null
    if (summary) {
      stageStatus.analysis = 'ok'
    } else if (!deps.llmConfigured()) {
      stageStatus.analysis = 'skipped' // no GROQ_API_KEY: the transcript is still indexed and searchable
    } else {
      await report({ stage: 'summarizing', progress: PROGRESS.analysisStart })
      const segRows = await prisma.transcriptSegment.findMany({ where: { transcriptId: transcript.id, companyId }, orderBy: { idx: 'asc' } })
      const bodyText = doc.extractedText.slice(transcript.bodyStartChar, transcript.bodyEndChar)
      const m = metaOf(doc)
      try {
        const analysis = await deps.analyzeTranscript({
          meta: { title: m.meetingTitle, date: m.meetingDate, attendees: m.attendees ?? [] },
          bodyText, rows: rowsToRelative(segRows, transcript.bodyStartChar),
          onProgress: (f) => { report({ progress: Math.round(PROGRESS.analysisStart + f * (PROGRESS.analysisEnd - PROGRESS.analysisStart)) }).catch(() => {}) },
        })
        await storeAnalysis({ doc, analysis })
        summary = await prisma.meetingSummary.findFirst({ where: { documentId, companyId } })
        stageStatus.analysis = 'ok'
      } catch (err) {
        if (err instanceof Aborted) throw err
        stageStatus.analysis = 'failed'
        analysisError = err instanceof LlmError
          ? { code: err.code, message: err.message }
          : { code: 'ANALYSIS_FAILED', message: 'The AI summary could not be generated.' }
        console.error(`[meeting-job] ${jobId} analysis failed:`, err?.code || err?.message)
      }
    }

    // ---- 3. indexing + graph. The transcript (and summary) are already safe in PostgreSQL whatever happens here.
    await report({ stage: 'indexing', progress: PROGRESS.indexing })
    const items = await prisma.actionItem.findMany({ where: { documentId, companyId }, orderBy: { createdAt: 'asc' } })
    const base = doc.extractedText.slice(0, transcript.bodyEndChar)
    const sections = sectionsFromDb(summary, items)
    const text = cleanText(sections ? `${base}\n\n${sections}` : base)
    const updated = await deps.updateMeetingContent({ companyId, documentId, extractedText: text })
    if (!updated) return { status: 'aborted' }
    stageStatus.indexing = updated.indexing.status === 'indexed' ? 'ok' : 'failed'
    stageStatus.graph = updated.graph?.status === 'processed' ? 'ok' : updated.graph?.status === 'failed' ? 'failed' : 'skipped'

    if (stageStatus.indexing === 'failed') {
      await finish('FAILED', { stage: 'indexing', errorCode: updated.indexing.code || 'INDEXING_FAILED', errorMessage: `The transcript is saved, but it could not be indexed for search. ${updated.indexing.message || ''}`.trim() })
      return { status: 'failed', stage: 'indexing' }
    }
    if (analysisError) {
      await finish('FAILED', { stage: 'summarizing', errorCode: analysisError.code, errorMessage: `The transcript is saved and searchable, but the AI summary failed: ${analysisError.message}` })
      return { status: 'failed', stage: 'analysis' }
    }
    await finish('COMPLETED', { stage: 'done', progress: 100, errorCode: null, errorMessage: null })
    return { status: 'completed' }
  } catch (err) {
    if (err instanceof Aborted) return { status: 'aborted' }
    const known = err instanceof PipelineError
    if (!known) console.error(`[meeting-job] ${jobId} crashed:`, err?.stack || err?.message)
    stageStatus.transcription = stageStatus.transcription === 'ok' ? 'ok' : 'failed'
    await finish('FAILED', {
      stage: known ? err.stage : current.stage,
      errorCode: known ? err.code : 'PROCESSING_FAILED',
      errorMessage: known ? err.message : 'Processing failed unexpectedly. Please retry.',
    }).catch(() => {})
    return { status: 'failed', code: known ? err.code : 'PROCESSING_FAILED', retryable: known ? err.retryable : true }
  } finally {
    clearInterval(beat)
  }
}
