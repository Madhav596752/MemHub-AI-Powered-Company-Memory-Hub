// Node client for the Python transcription service (server/transcription-service).
//
// The shared secret (TRANSCRIPTION_SERVICE_TOKEN) and the Groq key stay on the server: the browser never talks to the
// service and never sees either value. The service only keeps jobs in memory; this client is how the backend submits a
// recording, polls its progress and fetches the result. It has no database code, so it can be tested on its own.
import fs from 'node:fs'

export class TranscriptionError extends Error {
  // code: TRANSCRIPTION_NOT_CONFIGURED | TRANSCRIPTION_UNAVAILABLE | TRANSCRIPTION_MISCONFIGURED | JOB_LOST | <service code>
  constructor(message, code = 'TRANSCRIPTION_FAILED', { status = 502, retryable = true } = {}) {
    super(message)
    this.name = 'TranscriptionError'
    this.code = code
    this.status = status
    this.retryable = retryable
  }
}

const serviceUrl = () => (process.env.TRANSCRIPTION_SERVICE_URL || 'http://localhost:8003').replace(/\/+$/, '')
export const transcriptionToken = () => (process.env.TRANSCRIPTION_SERVICE_TOKEN || '').trim()
export const isTranscriptionConfigured = () => Boolean(transcriptionToken())

const num = (name, fallback) => {
  const v = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isInteger(v) && v > 0 ? v : fallback
}

// Service error code -> a message that is safe to show to a user (never provider detail, never a key).
const MESSAGES = {
  invalid_media: 'This file could not be read as audio or video. It may be corrupted.',
  no_audio_stream: 'This file has no audio track to transcribe.',
  empty_audio: 'The recording is empty.',
  empty_transcript: 'No speech was found in this recording.',
  ffmpeg_failed: 'The audio could not be extracted from this file.',
  ffmpeg_missing: 'ffmpeg is not installed on the transcription server.',
  provider_auth: 'The speech-to-text provider rejected the server credentials. An administrator must check GROQ_API_KEY.',
  provider_unreachable: 'The speech-to-text provider could not be reached. Please retry in a moment.',
  provider_rate_limited: 'The speech-to-text provider is busy. Please retry in a moment.',
  provider_failed: 'The speech-to-text provider failed. Please retry.',
  provider_too_large: 'An audio chunk was too large for the speech-to-text provider.',
  provider_missing: 'The local Whisper engine is not installed on the transcription server.',
  chunk_failed: null, // the service message names the failing part ("Part 2 of 5 ...") and is safe
  cancelled: 'Transcription was cancelled.',
  internal_error: 'The transcription service hit an unexpected error. Please retry.',
}
const NON_RETRYABLE = new Set(['invalid_media', 'no_audio_stream', 'empty_audio', 'empty_transcript', 'ffmpeg_missing', 'provider_auth', 'provider_missing'])

export function describeServiceError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'internal_error'
  const known = Object.prototype.hasOwnProperty.call(MESSAGES, code)
  const message = known ? MESSAGES[code] ?? String(error?.message || '').slice(0, 300) : MESSAGES.internal_error
  return { code, message: message || MESSAGES.internal_error, retryable: !NON_RETRYABLE.has(code) }
}

async function call(method, path, { body, timeoutMs }) {
  let res
  try {
    res = await fetch(`${serviceUrl()}${path}`, {
      method,
      headers: { 'X-Internal-Token': transcriptionToken() },
      body,
      signal: AbortSignal.timeout(timeoutMs),
      ...(body ? { duplex: 'half' } : {}),
    })
  } catch (err) {
    console.error(`[transcription] service unreachable (${method} ${path}):`, err?.name === 'TimeoutError' ? 'timeout' : err?.message)
    throw new TranscriptionError('The transcription service is not reachable. Please try again later.', 'TRANSCRIPTION_UNAVAILABLE', { status: 503 })
  }
  const data = await res.json().catch(() => null)
  if (res.status === 401 || res.status === 403) {
    if (!transcriptionToken()) throw new TranscriptionError('TRANSCRIPTION_SERVICE_TOKEN is not set in server/.env.', 'TRANSCRIPTION_MISCONFIGURED', { retryable: false })
    throw new TranscriptionError('The transcription service rejected this server. TRANSCRIPTION_SERVICE_TOKEN must be identical in server/.env and for the service.', 'TRANSCRIPTION_MISCONFIGURED', { retryable: false })
  }
  if (res.status === 404 && path.startsWith('/jobs/')) {
    throw new TranscriptionError('The transcription job is no longer known to the service.', 'JOB_LOST')
  }
  if (!res.ok) {
    console.error(`[transcription] service error (${method} ${path}) ${res.status}:`, data?.detail)
    throw new TranscriptionError('The transcription service could not accept the recording.', 'TRANSCRIPTION_FAILED', { status: 502, retryable: res.status >= 500 })
  }
  return data
}

// fs.openAsBlob (streams from disk) only exists on Node >= 19.8. On older Node it is undefined and used to crash every job with
// "Processing failed unexpectedly", so fall back to reading the file into memory.
async function blobFromFile(filePath) {
  if (typeof fs.openAsBlob === 'function') return fs.openAsBlob(filePath)
  return new Blob([await fs.promises.readFile(filePath)])
}

// Asks the service's /health (no token needed). Never throws: -> { ok, message }. Used at start-up so a missing or
// misconfigured service is reported in the server console instead of only as a failed meeting.
export async function checkTranscriptionService() {
  if (!isTranscriptionConfigured()) return { ok: false, message: 'TRANSCRIPTION_SERVICE_TOKEN is not set in server/.env: recording upload is disabled.' }
  try {
    const res = await fetch(`${serviceUrl()}/health`, { signal: AbortSignal.timeout(5000) })
    const h = await res.json().catch(() => null)
    if (!res.ok || !h) return { ok: false, message: `Transcription service answered ${res.status} at ${serviceUrl()}/health.` }
    const problems = []
    if (!h.ffmpeg) problems.push('ffmpeg/ffprobe missing on the service host')
    if (h.provider === 'groq' && !h.groqConfigured) problems.push('GROQ_API_KEY not set for the service')
    return problems.length ? { ok: false, message: `Transcription service is up but: ${problems.join('; ')}.` } : { ok: true, message: `Transcription service OK (${h.provider}).` }
  } catch {
    return { ok: false, message: `Transcription service is not reachable at ${serviceUrl()}. Start it: cd server/transcription-service && uvicorn app:app --port 8003` }
  }
}

// Submits a recording from disk (streamed, never loaded into memory). jobKey makes it idempotent on the service side.
// -> { jobId }
export async function submitJob({ filePath, filename, jobKey, language = 'auto' }) {
  const form = new FormData()
  form.set('jobKey', jobKey)
  form.set('language', language)
  form.set('file', await blobFromFile(filePath), filename)
  const data = await call('POST', '/jobs', { body: form, timeoutMs: num('TRANSCRIPTION_UPLOAD_TIMEOUT_MS', 10 * 60_000) })
  if (typeof data?.jobId !== 'string') throw new TranscriptionError('The transcription service sent an unexpected answer.', 'TRANSCRIPTION_FAILED')
  return { jobId: data.jobId }
}

// -> { status: 'queued'|'running'|'done'|'failed', stage, progress, error?, result? }
export async function getJob(jobId) {
  const data = await call('GET', `/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 30_000 })
  if (!data || typeof data.status !== 'string') throw new TranscriptionError('The transcription service sent an unexpected answer.', 'TRANSCRIPTION_FAILED')
  return data
}

// Best effort: frees the result held in the service's memory. Never throws.
export async function deleteJob(jobId) {
  try {
    await call('DELETE', `/jobs/${encodeURIComponent(jobId)}`, { timeoutMs: 15_000 })
  } catch {
    /* the service forgets finished jobs by itself after an hour */
  }
}

// Validates the service's result before anything is stored: a malformed answer must never reach PostgreSQL.
export function validateResult(result) {
  const segs = Array.isArray(result?.segments) ? result.segments : null
  if (!segs || segs.length === 0) throw new TranscriptionError('No speech was found in this recording.', 'empty_transcript', { retryable: false })
  const out = []
  for (const s of segs) {
    const start = Number(s?.start)
    const end = Number(s?.end)
    const text = typeof s?.text === 'string' ? s.text : ''
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || !text.trim()) continue
    out.push({ start, end, text, language: typeof s.language === 'string' ? s.language.slice(0, 16) : null })
  }
  if (out.length === 0) throw new TranscriptionError('No speech was found in this recording.', 'empty_transcript', { retryable: false })
  return {
    language: typeof result.language === 'string' ? result.language.slice(0, 32) : null,
    durationSec: Number.isFinite(Number(result.durationSec)) ? Number(result.durationSec) : out[out.length - 1].end,
    provider: typeof result.provider === 'string' ? result.provider.slice(0, 40) : 'unknown',
    model: typeof result.model === 'string' ? result.model.slice(0, 80) : null,
    warnings: Array.isArray(result.warnings) ? result.warnings.filter((w) => typeof w === 'string').slice(0, 5) : [],
    segments: out,
  }
}