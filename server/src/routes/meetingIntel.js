// Meeting endpoints beyond create / list / read / delete (those are in routes/meetings.js). Mounted at /api/meetings BEFORE
// that router, so the fixed paths below ("search", "dashboard", ...) are never mistaken for a meeting id.
//
//   GET  /config                  limits and capabilities the page needs (no secrets)
//   GET  /search                  q, attendee, project, technology, from, to, scope, limit   (keyword + semantic + filters)
//   GET  /dashboard               meeting analytics for the dashboard
//   GET  /intelligence            recurring topics, open questions, people / projects / technologies, dependencies
//   GET  /:id/transcript          timestamped segments
//   GET  /:id/related             company documents and other meetings related to this one
//   GET  /:id/job                 processing status (for polling)
//   POST /:id/retry               re-queue a FAILED job (continues at the first unfinished stage)
//   POST /:id/media-token         short-lived URL for playing the recording
//   GET  /:id/media?token=...     streams the recording (the token is the credential)
// All of them are scoped by req.user.companyId; another company's meeting is "not found". Any company member may use them
// (like uploading a document); deleting stays ADMIN only.
import { Router } from 'express'
import prisma from '../prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { meetingSearchLimiter, meetingUploadLimiter } from '../middleware/rateLimit.js'
import { dashboardStats, intelligenceOverview, searchMeetings, SEARCH_SCOPES } from '../utils/meetingQueries.js'
import { publicJob } from '../utils/meetingPublic.js'
import { ALL_EXTENSIONS, LANGUAGE_CHOICES, MEDIA_EXTENSIONS, maxMediaBytes, maxMediaMinutes, maxTextBytes } from '../utils/mediaValidation.js'
import { isTranscriptionConfigured } from '../utils/transcriptionClient.js'
import { llmConfig } from '../utils/llm.js'
import { kickMeetingWorker } from '../utils/jobQueue.js'
import { mediaExists, mediaPath } from '../utils/mediaStorage.js'
import { MEDIA_TOKEN_TTL_SECONDS, signMediaToken, verifyMediaToken } from '../utils/mediaToken.js'
import { searchChunks } from '../utils/vectorStore.js'
import { CITATION_SELECT } from '../utils/citations.js'
import { formatTimestamp } from '../utils/transcriptBuilder.js'

const router = Router()
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/
const MAX_ATTEMPTS = 10
const bad = (res, message) => res.status(400).json({ success: false, message })
const fail = (res, label, err) => {
  if (err?.status && err?.code) return res.status(err.status).json({ success: false, message: err.message, code: err.code })
  console.error(label, err?.code || err?.message)
  return res.status(500).json({ success: false, message: 'Something went wrong' })
}
const one = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined)

// A meeting of the caller's company, or null.
const findMeeting = (req, extra = {}) => prisma.document.findFirst({ where: { id: req.params.id, companyId: req.user.companyId, source: 'MEETING' }, ...extra })
const validId = (req, res) => (UUID_REGEX.test(req.params.id) ? true : (bad(res, 'Invalid meeting ID'), false))

router.get('/config', requireAuth, (req, res) => {
  res.json({
    success: true,
    config: {
      transcriptionEnabled: isTranscriptionConfigured(),
      analysisEnabled: Boolean(llmConfig().apiKey),
      maxMediaMb: Math.floor(maxMediaBytes() / 1024 / 1024),
      maxTextMb: Math.floor(maxTextBytes() / 1024 / 1024),
      maxMediaMinutes: maxMediaMinutes(),
      mediaExtensions: MEDIA_EXTENSIONS,
      allExtensions: ALL_EXTENSIONS,
      languages: LANGUAGE_CHOICES,
    },
  })
})

router.get('/search', requireAuth, meetingSearchLimiter, async (req, res) => {
  try {
    const text = (name, max) => {
      const v = one(req.query[name])
      if (v === undefined || v === '') return ''
      if (typeof v !== 'string' || v.length > max) throw Object.assign(new Error(`${name} is too long`), { status: 400, code: 'INVALID_QUERY' })
      return v.trim()
    }
    const q = text('q', 200)
    const attendee = text('attendee', 100)
    const project = text('project', 100)
    const technology = text('technology', 100)
    const from = text('from', 10)
    const to = text('to', 10)
    if ((from && !DATE_REGEX.test(from)) || (to && !DATE_REGEX.test(to))) return bad(res, 'Dates must be YYYY-MM-DD')
    const scope = one(req.query.scope) || 'all'
    if (!SEARCH_SCOPES.includes(scope)) return bad(res, `scope must be one of ${SEARCH_SCOPES.join(', ')}`)
    const limit = req.query.limit === undefined ? 20 : Number.parseInt(String(one(req.query.limit)), 10)
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return bad(res, 'limit must be 1 to 50')
    res.json({ success: true, ...(await searchMeetings(prisma, req.user.companyId, { q, attendee, project, technology, from, to, scope, limit })) })
  } catch (err) {
    fail(res, 'Meeting search error:', err)
  }
})

router.get('/dashboard', requireAuth, async (req, res) => {
  try {
    res.json({ success: true, stats: await dashboardStats(prisma, req.user.companyId) })
  } catch (err) {
    fail(res, 'Meeting dashboard error:', err)
  }
})

router.get('/intelligence', requireAuth, async (req, res) => {
  try {
    res.json({ success: true, intelligence: await intelligenceOverview(prisma, req.user.companyId) })
  } catch (err) {
    fail(res, 'Meeting intelligence error:', err)
  }
})

router.get('/:id/transcript', requireAuth, async (req, res) => {
  try {
    if (!validId(req, res)) return
    const doc = await findMeeting(req)
    if (!doc) return res.status(404).json({ success: false, message: 'Meeting not found' })
    const transcript = await prisma.transcript.findFirst({ where: { documentId: doc.id, companyId: req.user.companyId } })
    if (!transcript) return res.json({ success: true, transcript: null, segments: [] })
    const rows = await prisma.transcriptSegment.findMany({ where: { transcriptId: transcript.id, companyId: req.user.companyId }, orderBy: { idx: 'asc' }, take: 50000 })
    let prevEnd = null
    const segments = rows.map((r) => {
      const paragraphBreak = prevEnd !== null && doc.extractedText.slice(prevEnd, r.startChar).includes('\n')
      prevEnd = r.endChar
      return { idx: r.idx, startSec: r.startSec, endSec: r.endSec, timestamp: formatTimestamp(r.startSec), text: doc.extractedText.slice(r.startChar, r.endChar), speaker: r.speaker, language: r.language, paragraphBreak }
    })
    res.json({ success: true, transcript: { language: transcript.language, durationSec: transcript.durationSec, provider: transcript.provider, model: transcript.model, wordCount: transcript.wordCount }, segments })
  } catch (err) {
    fail(res, 'Meeting transcript error:', err)
  }
})

router.get('/:id/related', requireAuth, async (req, res) => {
  try {
    if (!validId(req, res)) return
    const doc = await findMeeting(req)
    if (!doc) return res.status(404).json({ success: false, message: 'Meeting not found' })
    const summary = await prisma.meetingSummary.findFirst({ where: { documentId: doc.id, companyId: req.user.companyId } })
    const query = String(summary?.overview || doc.sourceMetadata?.meetingTitle || doc.originalName).slice(0, 500)
    let hits
    try {
      hits = await searchChunks(req.user.companyId, query, 20)
    } catch (err) {
      console.warn('[meetings] related lookup unavailable:', err?.code || err?.message)
      return res.json({ success: true, status: 'unavailable', documents: [], meetings: [] })
    }
    const ids = [...new Set(hits.map((h) => h.documentId).filter((id) => id !== doc.id))]
    const rows = ids.length ? await prisma.document.findMany({ where: { id: { in: ids }, companyId: req.user.companyId }, select: CITATION_SELECT }) : []
    const byId = new Map(rows.map((r) => [r.id, r]))
    const best = new Map()
    for (const h of hits) {
      if (h.score < 0.3 || !byId.has(h.documentId)) continue
      if (!best.has(h.documentId) || best.get(h.documentId).score < h.score) best.set(h.documentId, h)
    }
    const shape = (h) => ({ id: h.documentId, name: byId.get(h.documentId).originalName, source: byId.get(h.documentId).source, score: Number(h.score.toFixed(3)), excerpt: String(h.text).replace(/\s+/g, ' ').slice(0, 240) })
    const all = [...best.values()].sort((a, b) => b.score - a.score)
    res.json({
      success: true, status: 'ok',
      documents: all.filter((h) => byId.get(h.documentId).source !== 'MEETING').slice(0, 5).map(shape),
      meetings: all.filter((h) => byId.get(h.documentId).source === 'MEETING').slice(0, 5).map(shape),
    })
  } catch (err) {
    fail(res, 'Related lookup error:', err)
  }
})

router.get('/:id/job', requireAuth, async (req, res) => {
  try {
    if (!validId(req, res)) return
    const job = await prisma.transcriptionJob.findFirst({ where: { documentId: req.params.id, companyId: req.user.companyId } })
    if (!job) return res.status(404).json({ success: false, message: 'This meeting has no processing job' })
    res.json({ success: true, job: publicJob(job) })
  } catch (err) {
    fail(res, 'Meeting job error:', err)
  }
})

// Re-queues a FAILED job. Atomic: only a row that is still FAILED changes, so two clicks (or two users) queue it once.
router.post('/:id/retry', requireAuth, meetingUploadLimiter, async (req, res) => {
  try {
    if (!validId(req, res)) return
    const job = await prisma.transcriptionJob.findFirst({ where: { documentId: req.params.id, companyId: req.user.companyId } })
    if (!job) return res.status(404).json({ success: false, message: 'This meeting has no processing job' })
    if (job.status !== 'FAILED') return res.status(409).json({ success: false, code: 'NOT_FAILED', message: 'Only a failed job can be retried' })
    if (job.attempts >= MAX_ATTEMPTS) return res.status(409).json({ success: false, code: 'TOO_MANY_ATTEMPTS', message: 'This recording has failed too many times. Upload it again or contact an administrator.' })
    const needsTranscription = !(await prisma.transcript.findFirst({ where: { documentId: job.documentId, companyId: req.user.companyId } }))
    if (needsTranscription && !isTranscriptionConfigured()) {
      return res.status(503).json({ success: false, code: 'TRANSCRIPTION_NOT_CONFIGURED', message: 'The transcription service is not configured on this server.' })
    }
    const claimed = await prisma.transcriptionJob.updateMany({
      where: { id: job.id, companyId: req.user.companyId, status: 'FAILED' },
      data: { status: 'PENDING', stage: 'queued', progress: 0, errorCode: null, errorMessage: null, finishedAt: null, lockedAt: null, remoteJobId: null },
    })
    if (claimed.count !== 1) return res.status(409).json({ success: false, code: 'NOT_FAILED', message: 'Only a failed job can be retried' })
    kickMeetingWorker()
    const fresh = await prisma.transcriptionJob.findFirst({ where: { id: job.id, companyId: req.user.companyId } })
    res.status(202).json({ success: true, job: publicJob(fresh) })
  } catch (err) {
    fail(res, 'Meeting retry error:', err)
  }
})

router.post('/:id/media-token', requireAuth, async (req, res) => {
  try {
    if (!validId(req, res)) return
    const doc = await findMeeting(req)
    const key = doc?.sourceMetadata?.media?.key
    if (!doc || !key || !(await mediaExists(key))) return res.status(404).json({ success: false, message: 'This meeting has no recording' })
    const { token, expiresAt } = signMediaToken({ documentId: doc.id, companyId: req.user.companyId })
    res.json({ success: true, url: `/api/meetings/${doc.id}/media?token=${token}`, expiresAt, ttlSeconds: MEDIA_TOKEN_TTL_SECONDS })
  } catch (err) {
    fail(res, 'Media token error:', err)
  }
})

// No requireAuth: the signed token is the credential (see utils/mediaToken.js). It must be for THIS meeting, and the meeting is
// looked up again with the token's company, so a valid token can never read another company's file.
router.get('/:id/media', async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) return bad(res, 'Invalid meeting ID')
    const grant = verifyMediaToken(one(req.query.token))
    if (!grant || grant.documentId !== req.params.id) return res.status(401).json({ success: false, message: 'This link is invalid or has expired' })
    const doc = await prisma.document.findFirst({ where: { id: grant.documentId, companyId: grant.companyId, source: 'MEETING' } })
    const media = doc?.sourceMetadata?.media
    if (!doc || !media?.key || !(await mediaExists(media.key))) return res.status(404).json({ success: false, message: 'Recording not found' })
    res.sendFile(mediaPath(media.key), {
      dotfiles: 'allow',
      acceptRanges: true,
      headers: { 'Content-Type': media.mime || 'application/octet-stream', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' },
    }, (err) => {
      if (err && !res.headersSent) res.status(err.status || 500).json({ success: false, message: 'Recording could not be read' })
    })
  } catch (err) {
    fail(res, 'Media stream error:', err)
  }
})

export default router
