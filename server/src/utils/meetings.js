// Meeting ingestion: turns a meeting transcript or notes plus its details (title, date, attendees ...) into ONE
// Document-shaped item for the EXISTING pipeline (PostgreSQL row -> chunking -> ChromaDB -> NLP -> Neo4j).
// No second pipeline: a meeting is a Document with source = 'MEETING'.
//
//   parseTranscript()   .txt / .md / .vtt / .srt text -> readable "Speaker: text" lines (timestamps and cue numbers removed)
//   normalizeMeeting()  validated input -> { externalId, sourceType, originalName, fileName, mimeType, extractedText, sourceMetadata }
//   createMeeting() / deleteMeeting()   the three-store write, with the same knowledge-change bookkeeping as /api/documents
//
// Audio / video are NOT transcribed here (no speech-to-text service exists in MemHub yet): the text must already exist.
import { randomUUID } from 'node:crypto'
import prisma from '../prisma.js'
import { cleanText } from './textExtractor.js'
import { indexDocument, deleteDocumentChunks } from './vectorStore.js'
import { processDocumentGraph } from './graphIngest.js'
import { deleteDocumentGraph } from './graphStore.js'
import { safeHttpUrl } from './citations.js'
import { removeMedia } from './mediaStorage.js'
import {
  beginKnowledgeChange, graphResultEffect, graphWriteEffect, vectorDeleteEffect, vectorWriteEffect,
} from './knowledgeVersion.js'

export const TITLE_MAX = 200
export const ATTENDEES_MAX = 50
export const ATTENDEE_MAX = 100
export const FIELD_MAX = 100 // organizer, platform
export const SUMMARY_MAX = 5000
export const CONTENT_KINDS = Object.freeze(['transcript', 'notes'])

export function maxContentChars() {
  const value = Number.parseInt(process.env.MEETING_MAX_CHARS ?? '', 10)
  return Number.isInteger(value) && value >= 1000 ? value : 300_000
}

// Thrown for input the caller must fix. status 400; message is safe to show.
export class MeetingInputError extends Error {
  constructor(message, code = 'INVALID_MEETING') {
    super(message)
    this.name = 'MeetingInputError'
    this.status = 400
    this.code = code
  }
}

// ---------- transcript parsing ----------

const CUE_TIME = /^\s*(?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}.*$/
const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

// One caption cue -> { speaker, text }. WebVTT voice tags (<v Priya Rao>text</v>) name the speaker.
function parseCue(lines) {
  const raw = lines.join(' ')
  const voice = /<v(?:\.[^\s>]+)?\s+([^>]+)>/.exec(raw)
  const speaker = voice ? voice[1].trim().slice(0, ATTENDEE_MAX) : null
  const text = raw
    .replace(/<[^>]*>/g, '') // <v ...>, </v>, <c>, <00:00:01.000>
    .replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENTITIES[m])
    .replace(/\s+/g, ' ')
    .trim()
  return { speaker, text }
}

// WebVTT / SRT -> plain lines. Returns '' when the text has no cue at all (the caller then keeps the raw text).
function parseCaptions(raw) {
  const cues = []
  for (const block of cleanText(raw).split(/\n{2,}/)) {
    const lines = block.split('\n')
    const at = lines.findIndex((l) => CUE_TIME.test(l))
    if (at === -1) continue // WEBVTT header, NOTE / STYLE blocks, stray text
    const cue = parseCue(lines.slice(at + 1))
    if (cue.text) cues.push(cue)
  }
  if (cues.length === 0) return ''

  const out = []
  let last = null // { speaker, text } being built
  for (const cue of cues) {
    if (last && cue.speaker && cue.speaker === last.speaker) {
      last.text += ` ${cue.text}` // same speaker keeps talking
    } else if (last && !cue.speaker && !last.speaker && !/[.!?]["')\]]?$/.test(last.text)) {
      last.text += ` ${cue.text}` // a sentence split across two cues
    } else {
      last = { speaker: cue.speaker, text: cue.text }
      out.push(last)
    }
  }
  return out.map((c) => (c.speaker ? `${c.speaker}: ${c.text}` : c.text)).join('\n')
}

// ext: file extension WITH the dot (".vtt", ".srt", ".txt", ".md" ...) or '' for pasted text.
export function parseTranscript(raw, ext = '') {
  const text = cleanText(raw)
  const lower = String(ext).toLowerCase()
  if (lower === '.vtt' || lower === '.srt' || /^WEBVTT\b/.test(text)) {
    const parsed = parseCaptions(text)
    if (parsed) return parsed
  }
  return text
}

// ---------- input validation ----------

const stripControl = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()

function cleanLine(value, max, label, { required = false } = {}) {
  const v = stripControl(value)
  if (!v) {
    if (required) throw new MeetingInputError(`${label} is required`)
    return null
  }
  if (v.length > max) throw new MeetingInputError(`${label} is too long (maximum ${max} characters)`)
  return v
}

// "Priya Rao, Sam Lee; Alex" | ['Priya Rao', 'Sam Lee'] -> ['Priya Rao', 'Sam Lee', 'Alex'] (deduplicated, order kept)
export function parseAttendees(value) {
  if (value === undefined || value === null || value === '') return []
  const list = Array.isArray(value) ? value : String(value).split(/[,;\n]/)
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') throw new MeetingInputError('Attendees must be text')
    const name = stripControl(item)
    if (!name) continue
    if (name.length > ATTENDEE_MAX) throw new MeetingInputError(`An attendee name is too long (maximum ${ATTENDEE_MAX} characters)`)
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(name)
  }
  if (out.length > ATTENDEES_MAX) throw new MeetingInputError(`Too many attendees (maximum ${ATTENDEES_MAX})`)
  return out
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

// "2026-11-27" or an ISO date-time -> { iso, label, dateOnly }. label is what the document text shows.
export function parseMeetingDate(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new MeetingInputError('Meeting date is required')
  const dateOnly = DATE_ONLY.test(text)
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) throw new MeetingInputError('Meeting date is not a valid date (use YYYY-MM-DD)')
  const year = date.getUTCFullYear()
  if (year < 1970 || year > 2100) throw new MeetingInputError('Meeting date is out of range')
  const iso = date.toISOString()
  return { iso, dateOnly, label: dateOnly ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` }
}

// ---------- normalization ----------

// input: { title, date, attendees, organizer?, platform?, meetingUrl?, kind?, summary?, content }
//   content: transcript or notes text (already parsed). Throws MeetingInputError for anything the caller must fix.
// existing: { externalId, createdAt } when an existing meeting is being rebuilt (keeps its identity).
export function normalizeMeeting(input, existing = null) {
  const title = cleanLine(input.title, TITLE_MAX, 'Title', { required: true })
  const when = parseMeetingDate(input.date)
  const attendees = parseAttendees(input.attendees)
  const organizer = cleanLine(input.organizer, FIELD_MAX, 'Organizer')
  const platform = cleanLine(input.platform, FIELD_MAX, 'Platform')
  const kind = input.kind === undefined || input.kind === null || input.kind === '' ? 'transcript' : String(input.kind).toLowerCase()
  if (!CONTENT_KINDS.includes(kind)) throw new MeetingInputError('Type must be "transcript" or "notes"')

  let meetingUrl = null
  if (input.meetingUrl !== undefined && input.meetingUrl !== null && String(input.meetingUrl).trim() !== '') {
    meetingUrl = safeHttpUrl(String(input.meetingUrl).trim())
    if (!meetingUrl) throw new MeetingInputError('Meeting link must be a valid http(s) URL')
  }

  const summary = input.summary ? cleanText(input.summary) : ''
  if (summary.length > SUMMARY_MAX) throw new MeetingInputError(`Summary is too long (maximum ${SUMMARY_MAX} characters)`)

  const content = cleanText(input.content)
  if (!content) throw new MeetingInputError(`The ${kind} is empty`, 'NO_TEXT')
  if (content.length > maxContentChars()) {
    throw new MeetingInputError(`The ${kind} is too long (maximum ${maxContentChars().toLocaleString('en-US')} characters)`, 'TOO_LONG')
  }

  const lines = [
    `# Meeting: ${title}`,
    '',
    `- Date: ${when.label}`,
    attendees.length ? `- Attendees: ${attendees.join(', ')}` : null,
    organizer ? `- Organizer: ${organizer}` : null,
    platform ? `- Platform: ${platform}` : null,
    meetingUrl ? `- Link: ${meetingUrl}` : null,
    `- Type: ${kind === 'notes' ? 'Meeting notes' : 'Transcript'}`,
    summary ? '' : null,
    summary ? '## Summary' : null,
    summary || null,
    '',
    kind === 'notes' ? '## Notes' : '## Transcript',
    '',
    content,
  ].filter((l) => l !== null)
  const extractedText = cleanText(lines.join('\n'))

  const uuid = existing?.externalId ? existing.externalId.replace(/^meeting:/, '') : randomUUID()
  const nowIso = new Date().toISOString()
  return {
    externalId: `meeting:${uuid}`,
    sourceType: kind === 'notes' ? 'meeting_notes' : 'meeting_transcript',
    sourceUrl: meetingUrl,
    originalName: `${title} — Meeting ${when.iso.slice(0, 10)}`.slice(0, 200),
    fileName: `meeting-${uuid}.md`,
    mimeType: 'text/markdown',
    extractedText,
    sourceMetadata: {
      resourceType: 'meeting',
      meetingTitle: title,
      meetingDate: when.iso,
      contentKind: kind,
      attendees,
      ...(organizer ? { organizer } : {}),
      ...(platform ? { platform } : {}),
      ...(meetingUrl ? { originalUrl: meetingUrl } : {}),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    },
  }
}

// ---------- writing to the three stores ----------

// Creates the meeting and makes it searchable + part of the graph. Same order and bookkeeping as POST /api/documents
// (Module 9.4): the answer / graph caches are bypassed while the stores may disagree and the knowledge version advances
// once at the end. The row is saved first; if indexing or the graph step fails the meeting still exists and the
// failure is reported (POST /api/documents/:id/reindex and POST /api/graph/documents/:id/reprocess retry them).
// -> { doc, indexing: { status, chunks? | code, message }, graph }
export async function createMeeting({ companyId, userId, item }) {
  const change = await beginKnowledgeChange(prisma, companyId, 'meeting-create')
  try {
    const doc = await prisma.document.create({
      data: {
        companyId,
        uploadedBy: userId || null,
        source: 'MEETING',
        externalId: item.externalId,
        sourceType: item.sourceType,
        sourceUrl: item.sourceUrl,
        sourceMetadata: item.sourceMetadata,
        originalName: item.originalName,
        fileName: item.fileName,
        mimeType: item.mimeType,
        fileSize: Buffer.byteLength(item.extractedText, 'utf8'),
        cloudinaryUrl: null,
        cloudinaryPublicId: null,
        extractedText: item.extractedText,
      },
      include: { uploader: { select: { id: true, name: true } } },
    })
    change.record('changed')

    let indexing
    try {
      indexing = { status: 'indexed', chunks: await change.step(() => indexDocument(doc), { onError: vectorWriteEffect }) }
    } catch (err) {
      console.error('[meeting] indexing failed for document', doc.id, err?.code || err?.message)
      indexing = {
        status: 'failed',
        code: err?.code || 'INDEXING_FAILED',
        message: err?.name === 'RagError' ? err.message : 'The meeting could not be indexed.',
      }
    }

    const graph = await processDocumentGraph(doc)
    change.record(graphResultEffect(graph))
    await change.settle() // before answering: a question asked right after the 201 can never see the old knowledge base
    return { doc, indexing, graph }
  } finally {
    await change.settle() // idempotent
  }
}

// Removes a meeting: vectors, graph, then the row (kept if a step fails, so the delete can simply be retried).
// Returns false when no such MEETING exists for this company (uploads / GitHub documents are never deleted here).
export async function deleteMeeting(companyId, documentId) {
  const doc = await prisma.document.findFirst({
    where: { id: documentId, companyId, source: 'MEETING' },
    select: { id: true, sourceMetadata: true },
  })
  if (!doc) return false
  const mediaKey = typeof doc.sourceMetadata?.media?.key === 'string' ? doc.sourceMetadata.media.key : null

  const change = await beginKnowledgeChange(prisma, companyId, 'meeting-delete')
  try {
    await change.step(() => deleteDocumentChunks(companyId, doc.id), { onError: vectorDeleteEffect })
    await change.step(() => deleteDocumentGraph(companyId, doc.id), {
      onError: graphWriteEffect,
      onSuccess: (r) => (r?.skipped ? 'none' : 'changed'),
    })
    // The recording (if any) goes before the row: if the file cannot be removed the meeting is kept and the delete can be retried,
    // so a meeting is never reported as deleted while its audio is still on disk. Transcript, segments, summary, action items
    // and the job row are removed by the database with the document (ON DELETE CASCADE).
    if (mediaKey) await removeMedia(mediaKey)
    await change.step(() => prisma.document.deleteMany({ where: { id: doc.id, companyId, source: 'MEETING' } }), { onError: () => 'none' })
  } finally {
    await change.settle()
  }
  return true
}

// ---------------------------------------------------------------- recordings (audio / video that must be transcribed)

export const RECORDING_PLACEHOLDER = 'Transcription is in progress. The transcript will appear here when it is ready.'

// The Document row of a recording that is about to be transcribed: same header (title, date, attendees ...) as every other
// meeting, a placeholder instead of a transcript, and the recording's storage details in sourceMetadata.media. It is NOT
// indexed yet: there is nothing to search until the transcript exists (see meetingPipeline.js).
// media: { key, kind, mime, size, originalName, ext }
export function normalizeRecording(input, media) {
  const item = normalizeMeeting({ ...input, kind: 'transcript', content: RECORDING_PLACEHOLDER })
  return {
    ...item,
    sourceType: 'meeting_recording',
    fileName: `meeting-${item.externalId.replace(/^meeting:/, '')}${media.ext}`,
    mimeType: media.mime,
    sourceMetadata: {
      ...item.sourceMetadata,
      contentKind: 'recording',
      media: { key: media.key, kind: media.kind, mime: media.mime, size: media.size, originalName: String(media.originalName ?? '').slice(0, 200) },
    },
  }
}

// Replaces a meeting's text (after transcription / analysis) and brings the search index and the knowledge graph in line
// with it, with the same knowledge-change bookkeeping as createMeeting(). The text is saved FIRST: if indexing or the graph
// step fails the new text is still stored and the failure is reported, never thrown (the caller records it and may retry).
// -> { doc, indexing: { status, chunks? | code, message }, graph } , or null when the meeting no longer exists for this company.
export async function updateMeetingContent({ companyId, documentId, extractedText, sourceMetadata }) {
  const change = await beginKnowledgeChange(prisma, companyId, 'meeting-update')
  try {
    const where = { id: documentId, companyId, source: 'MEETING' }
    const res = await prisma.document.updateMany({ where, data: { extractedText, ...(sourceMetadata ? { sourceMetadata } : {}) } })
    if (res.count !== 1) return null
    change.record('changed')
    const doc = await prisma.document.findFirst({ where })
    if (!doc) return null

    let indexing
    try {
      indexing = { status: 'indexed', chunks: await change.step(() => indexDocument(doc), { onError: vectorWriteEffect }) }
    } catch (err) {
      console.error('[meeting] indexing failed for document', doc.id, err?.code || err?.message)
      indexing = { status: 'failed', code: err?.code || 'INDEXING_FAILED', message: err?.name === 'RagError' ? err.message : 'The meeting could not be indexed.' }
    }
    const graph = await processDocumentGraph(doc)
    change.record(graphResultEffect(graph))
    await change.settle()
    return { doc, indexing, graph }
  } finally {
    await change.settle()
  }
}
