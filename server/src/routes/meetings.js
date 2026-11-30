// Meeting ingestion routes mounted at /api/meetings.
//
//   POST   /api/meetings        add a meeting: JSON { title, date, attendees, kind, transcript, ... }
//                               or multipart/form-data with the same fields plus an optional "file":
//                                 text   .txt .md .vtt .srt .docx .pdf  -> stored + indexed at once (201)
//                                 media  .mp3 .wav .m4a .mp4 .webm      -> queued for transcription (202, see utils/meetingPipeline.js)
//   GET    /api/meetings        meetings of the caller's company (with processing status of recordings)
//   GET    /api/meetings/:id    one meeting with its text, AI summary, action items and processing status
//   DELETE /api/meetings/:id    ADMIN only (document:delete); also removes the recording file
// More meeting endpoints (search, dashboard, transcript, retry, ...) are in routes/meetingIntel.js.
//
// A meeting is a Document with source = 'MEETING', so search, questions, citations and the knowledge graph already
// work on it. Every query carries req.user.companyId (from the JWT); companyId / uploadedBy are never read from the body.
// Audio / video are transcribed in the background by the Python transcription service (Whisper).
import { Router } from 'express'
import multer from 'multer'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import prisma from '../prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { extractText, PDF_MIME, DOCX_MIME } from '../utils/textExtractor.js'
import { MeetingInputError, createMeeting, deleteMeeting, maxContentChars, normalizeMeeting, normalizeRecording, parseTranscript } from '../utils/meetings.js'
import { ALL_EXTENSIONS, ALLOWED_TYPES_MESSAGE, MEDIA_TYPES, maxMediaBytes, maxTextBytes, parseLanguage, validateMediaFile } from '../utils/mediaValidation.js'
import { removeMedia, storeMedia } from '../utils/mediaStorage.js'
import { isTranscriptionConfigured } from '../utils/transcriptionClient.js'
import { kickMeetingWorker } from '../utils/jobQueue.js'
import { runInTransaction } from '../utils/tx.js'
import { meetingUploadLimiter } from '../middleware/rateLimit.js'
import { publicActionItem, publicJob, publicMeeting, publicSummary } from '../utils/meetingPublic.js'
import { RagError } from '../utils/vectorStore.js'
import { GraphError } from '../utils/neo4j.js'

const router = Router()

const MAX_TEXT_SIZE = maxTextBytes() // 5 MB: a transcript is text; the character limit in meetings.js is the real bound
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TMP_DIR = path.join(os.tmpdir(), 'memhub-uploads')

// Allowed by file extension only (never by anything the client calls the file).
const FILE_TYPES = {
  '.txt': { label: 'TXT', read: 'text' },
  '.md': { label: 'MD', read: 'text' },
  '.vtt': { label: 'VTT', read: 'text' },
  '.srt': { label: 'SRT', read: 'text' },
  '.docx': { label: 'DOCX', read: 'extract', mime: DOCX_MIME },
  '.pdf': { label: 'PDF', read: 'extract', mime: PDF_MIME },
}

// Recordings are far bigger than transcripts, so multer's own ceiling is the media limit (MEETING_MAX_MEDIA_MB, read at start-up);
// a text file is held to MAX_TEXT_SIZE right after the upload (see the POST handler). Files go to a temp folder, never to memory.
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      fs.mkdir(TMP_DIR, { recursive: true }).then(() => cb(null, TMP_DIR), cb)
    },
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase()
      cb(null, `${randomUUID()}${ALL_EXTENSIONS.includes(ext) ? ext : ''}`)
    },
  }),
  limits: { fileSize: maxMediaBytes(), files: 1, fields: 20, fieldSize: 2 * 1024 * 1024 },
  defParamCharset: 'utf8',
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (!FILE_TYPES[ext] && !MEDIA_TYPES[ext]) {
      const err = new Error(ALLOWED_TYPES_MESSAGE)
      err.status = 400
      return cb(err)
    }
    cb(null, true)
  },
})

// multipart -> multer; JSON (already parsed by express.json) -> straight through.
function handleUpload(req, res, next) {
  if (!req.is('multipart/form-data')) return next()
  upload.single('file')(req, res, (err) => {
    if (!err) return next()
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ success: false, message: `File is too large (maximum ${Math.floor(maxMediaBytes() / 1024 / 1024)} MB)` })
    if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
      return res.status(400).json({ success: false, message: 'Upload at most one file, in the "file" field' })
    }
    if (err.status === 400 || err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, message: err.status ? err.message : 'Invalid upload' })
    }
    if (err.message && /multipart|boundary|Unexpected end of form/i.test(err.message)) {
      return res.status(400).json({ success: false, message: 'Invalid upload request' })
    }
    console.error('Meeting upload error:', err?.code || err?.message)
    res.status(500).json({ success: false, message: 'Something went wrong' })
  })
}

// The real content must match the extension (a renamed binary must not pass as a transcript).
async function contentLooksValid(filePath, ext) {
  const handle = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(1024)
    const { bytesRead } = await handle.read(buf, 0, 1024, 0)
    const head = buf.subarray(0, bytesRead)
    if (ext === '.pdf') return head.includes('%PDF-')
    if (ext === '.docx') return head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04
    return !head.includes(0) // text formats never contain NUL bytes
  } finally {
    await handle.close()
  }
}

// ---------- shapes sent to the browser ----------
// publicMeeting / publicJob / publicSummary / publicActionItem live in utils/meetingPublic.js (one place decides what leaves the server).

const uploaderSelect = { select: { id: true, name: true } }
const graphIngestionSelect = { select: { status: true, entityCount: true, relationshipCount: true, errorCode: true, processedAt: true, updatedAt: true } }
const jobSelect = { select: { status: true, stage: true, progress: true, attempts: true, errorCode: true, errorMessage: true, stageStatus: true, startedAt: true, finishedAt: true, updatedAt: true } }
const transcriptSelect = { select: { language: true, durationSec: true, segmentCount: true, wordCount: true } }

function publicGraphResult(g) {
  return { status: g.status, entities: g.entities, relationships: g.relationships, relationshipStatus: g.relationshipStatus, ...(g.code ? { code: g.code, message: g.message } : {}) }
}

function fail(res, label, err) {
  if (err instanceof MeetingInputError) return res.status(err.status).json({ success: false, message: err.message, code: err.code })
  if (err instanceof RagError || err instanceof GraphError) return res.status(err.status).json({ success: false, message: err.message, code: err.code })
  console.error(label, err?.code || err?.message)
  res.status(500).json({ success: false, message: 'Something went wrong' })
}

// ---------- POST /api/meetings ----------
// Recording (audio / video): validated, stored OUTSIDE the database, then a PENDING job is queued and the call returns 202 at once.
// The worker does the rest (transcribe -> summary -> index). Text / JSON: unchanged, stored and indexed during the request (201).
// Media uploads are rate limited per user; the temp file is always removed in `finally`.
const mediaOnlyLimiter = (req, res, next) => (req.file && MEDIA_TYPES[path.extname(req.file.originalname).toLowerCase()] ? meetingUploadLimiter(req, res, next) : next())

async function createRecording(req, res, file, ext) {
  const body = req.body && typeof req.body === 'object' ? req.body : {}
  if (!isTranscriptionConfigured()) {
    return res.status(503).json({ success: false, code: 'TRANSCRIPTION_NOT_CONFIGURED', message: 'Recording upload is not configured on this server. An administrator must set up the transcription service (TRANSCRIPTION_SERVICE_TOKEN).' })
  }
  const type = await validateMediaFile(file.path, ext, file.size)
  const language = parseLanguage(body.language)
  const documentId = randomUUID()
  const key = await storeMedia({ companyId: req.user.companyId, documentId, tmpPath: file.path, ext })
  file.path = null // moved into storage: nothing left for `finally` to remove
  try {
    const item = normalizeRecording(body, { key, kind: type.kind, mime: type.mime, size: file.size, originalName: file.originalname, ext })
    const { doc, job } = await runInTransaction(prisma, async (tx) => {
      const doc = await tx.document.create({
        data: {
          id: documentId, companyId: req.user.companyId, uploadedBy: req.user.userId || null, source: 'MEETING', externalId: item.externalId,
          sourceType: item.sourceType, sourceUrl: item.sourceUrl, sourceMetadata: item.sourceMetadata, originalName: item.originalName,
          fileName: item.fileName, mimeType: item.mimeType, fileSize: file.size, cloudinaryUrl: null, cloudinaryPublicId: null, extractedText: item.extractedText,
        },
        include: { uploader: uploaderSelect },
      })
      const job = await tx.transcriptionJob.create({ data: { companyId: req.user.companyId, documentId, language, status: 'PENDING', stage: 'queued', progress: 0 } })
      return { doc, job }
    })
    console.log(`[meeting] company=${req.user.companyId} recording kind=${type.kind} bytes=${file.size} queued job=${job.id}`)
    kickMeetingWorker()
    return res.status(202).json({ success: true, meeting: publicMeeting({ ...doc, transcriptionJob: job }), job: publicJob(job) })
  } catch (err) {
    await removeMedia(key).catch(() => {}) // no orphan recording when the database write failed
    throw err
  }
}

router.post('/', requireAuth, handleUpload, mediaOnlyLimiter, async (req, res) => {
  const file = req.file
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {}

    // Where the text comes from: an uploaded file, or the "transcript" (also accepted as "notes" / "content") field.
    let raw
    let ext = ''
    if (file) {
      ext = path.extname(file.originalname).toLowerCase()
      if (MEDIA_TYPES[ext]) return await createRecording(req, res, file, ext)
      const type = FILE_TYPES[ext]
      if (file.size === 0) throw new MeetingInputError('The file is empty', 'NO_TEXT')
      if (file.size > MAX_TEXT_SIZE) throw new MeetingInputError('File is too large (maximum 5 MB)', 'TOO_LARGE')
      if (!(await contentLooksValid(file.path, ext))) throw new MeetingInputError(`This file is not a valid ${type.label} file`)
      try {
        raw = type.read === 'text' ? await fs.readFile(file.path, 'utf8') : (await extractText(file.path, type.mime)).text
      } catch (err) {
        console.error('Meeting text extraction failed:', err?.message)
        throw new MeetingInputError(`Could not read text from this ${type.label} file. It may be corrupted or password-protected`)
      }
      if (!String(raw).trim()) throw new MeetingInputError('No readable text found in this file (scanned documents are not supported)', 'NO_TEXT')
    } else {
      raw = body.transcript ?? body.notes ?? body.content
      if (typeof raw !== 'string') throw new MeetingInputError('Provide the transcript or notes as text, or upload a file')
    }

    const content = parseTranscript(raw, ext)
    const item = normalizeMeeting({ ...body, content })
    console.log(`[meeting] company=${req.user.companyId} kind=${item.sourceType} textLength=${item.extractedText.length}`)

    const { doc, indexing, graph } = await createMeeting({ companyId: req.user.companyId, userId: req.user.userId, item })
    res.status(201).json({ success: true, meeting: publicMeeting(doc), indexing, graph: publicGraphResult(graph) })
  } catch (err) {
    fail(res, 'Create meeting error:', err)
  } finally {
    if (file?.path) await fs.unlink(file.path).catch(() => {})
  }
})

// ---------- GET /api/meetings ----------
router.get('/', requireAuth, async (req, res) => {
  try {
    const docs = await prisma.document.findMany({
      where: { companyId: req.user.companyId, source: 'MEETING' },
      select: {
        id: true, originalName: true, sourceType: true, sourceUrl: true, sourceMetadata: true, createdAt: true,
        uploader: uploaderSelect, graphIngestion: graphIngestionSelect, transcriptionJob: jobSelect, transcript: transcriptSelect, summary: { select: { documentId: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
    const meetings = docs.map(publicMeeting).sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')))
    res.json({ success: true, meetings })
  } catch (err) {
    fail(res, 'List meetings error:', err)
  }
})

// ---------- GET /api/meetings/:id ----------
// One response with everything the details view needs (text, AI summary, action items, processing status), so the page makes a single call.
// The transcript SEGMENTS (can be thousands) are a separate call: GET /api/meetings/:id/transcript.
router.get('/:id', requireAuth, async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid meeting ID' })
    // Found by id AND company AND source: another company's meeting (or a non-meeting document) is "not found".
    const doc = await prisma.document.findFirst({
      where: { id: req.params.id, companyId: req.user.companyId, source: 'MEETING' },
      include: { uploader: uploaderSelect, graphIngestion: graphIngestionSelect, transcriptionJob: jobSelect, transcript: transcriptSelect, summary: true },
    })
    if (!doc) return res.status(404).json({ success: false, message: 'Meeting not found' })
    const items = typeof prisma.actionItem?.findMany === 'function'
      ? await prisma.actionItem.findMany({ where: { documentId: doc.id, companyId: req.user.companyId }, orderBy: { createdAt: 'asc' } })
      : []
    res.json({
      success: true,
      meeting: {
        ...publicMeeting(doc),
        text: doc.extractedText.slice(0, maxContentChars() + 60000),
        summary: publicSummary(doc.summary),
        actionItems: items.map((a) => publicActionItem(a, doc)),
      },
    })
  } catch (err) {
    fail(res, 'Get meeting error:', err)
  }
})

// ---------- DELETE /api/meetings/:id ----------
// ADMIN only (document:delete). Never reaches across companies, and never deletes a document that is not a meeting.
router.delete('/:id', requireAuth, requirePermission('document:delete'), async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid meeting ID' })
    const removed = await deleteMeeting(req.user.companyId, req.params.id)
    if (!removed) return res.status(404).json({ success: false, message: 'Meeting not found' })
    res.json({ success: true, message: 'Meeting deleted' })
  } catch (err) {
    fail(res, 'Delete meeting error:', err)
  }
})

export default router
