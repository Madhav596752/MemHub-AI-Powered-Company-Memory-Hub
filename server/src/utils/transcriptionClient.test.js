// The Node client against a REAL local HTTP server that plays the Python service: token header, multipart upload,
// polling, error mapping, result validation. No secret may reach an error message.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import * as C from './transcriptionClient.js'

const svc = { seen: [], reply: null }
const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    svc.seen.push({ method: req.method, url: req.url, token: req.headers['x-internal-token'], body: Buffer.concat(chunks).toString('latin1') })
    const r = svc.reply(req) ?? { status: 200, json: {} }
    res.writeHead(r.status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(r.json))
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
process.env.TRANSCRIPTION_SERVICE_URL = `http://127.0.0.1:${server.address().port}`
process.env.TRANSCRIPTION_SERVICE_TOKEN = '  shared-secret-token  '
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memhub-tc-'))
const file = path.join(dir, 'a.wav')
await fs.writeFile(file, Buffer.from('RIFFxxxxWAVEdata'))
after(async () => { server.closeAllConnections?.(); server.close(); await fs.rm(dir, { recursive: true, force: true }) })

test('configuration: the client is configured only when a token is set; the token is trimmed', () => {
  assert.equal(C.isTranscriptionConfigured(), true)
  assert.equal(C.transcriptionToken(), 'shared-secret-token')
  const keep = process.env.TRANSCRIPTION_SERVICE_TOKEN
  process.env.TRANSCRIPTION_SERVICE_TOKEN = '   '
  assert.equal(C.isTranscriptionConfigured(), false)
  process.env.TRANSCRIPTION_SERVICE_TOKEN = keep
})

test('submitJob streams the file as multipart with the key, language and the (trimmed) token', async () => {
  svc.seen.length = 0
  svc.reply = () => ({ status: 202, json: { jobId: 'job123', status: 'queued' } })
  const out = await C.submitJob({ filePath: file, filename: 'standup.wav', jobKey: 'meeting:abc:1', language: 'hi' })
  assert.deepEqual(out, { jobId: 'job123' })
  const s = svc.seen[0]
  assert.equal(s.method, 'POST'); assert.equal(s.url, '/jobs'); assert.equal(s.token, 'shared-secret-token')
  for (const needle of ['name="jobKey"', 'meeting:abc:1', 'name="language"', 'hi', 'filename="standup.wav"', 'RIFFxxxxWAVEdata']) assert.ok(s.body.includes(needle), needle)
})

test('getJob returns status, progress and result; deleteJob never throws', async () => {
  svc.reply = () => ({ status: 200, json: { status: 'running', progress: 42, stage: 'transcribing' } })
  assert.deepEqual(await C.getJob('job123'), { status: 'running', progress: 42, stage: 'transcribing' })
  svc.reply = () => ({ status: 500, json: {} })
  await C.deleteJob('job123')
})

test('a 404 for a job means the service restarted and forgot it (JOB_LOST)', async () => {
  svc.reply = () => ({ status: 404, json: { detail: 'job not found' } })
  await assert.rejects(C.getJob('gone'), (e) => e.code === 'JOB_LOST')
})

test('401 from the service is reported as a misconfiguration that names the setting, never the secret', async () => {
  svc.reply = () => ({ status: 401, json: { detail: 'invalid internal token' } })
  await assert.rejects(C.getJob('x'), (e) => e.code === 'TRANSCRIPTION_MISCONFIGURED' && /TRANSCRIPTION_SERVICE_TOKEN/.test(e.message) && !e.message.includes('shared-secret') && e.retryable === false)
})

test('an unreachable service is a retryable 503, not a crash', async () => {
  const keep = process.env.TRANSCRIPTION_SERVICE_URL
  process.env.TRANSCRIPTION_SERVICE_URL = 'http://127.0.0.1:1'
  await assert.rejects(C.getJob('x'), (e) => e.code === 'TRANSCRIPTION_UNAVAILABLE' && e.status === 503 && e.retryable)
  process.env.TRANSCRIPTION_SERVICE_URL = keep
})

test('service error codes map to safe messages and retryability; unknown codes never leak provider text', () => {
  assert.deepEqual(C.describeServiceError({ code: 'no_audio_stream', message: 'x' }), { code: 'no_audio_stream', message: 'This file has no audio track to transcribe.', retryable: false })
  assert.equal(C.describeServiceError({ code: 'provider_rate_limited' }).retryable, true)
  assert.equal(C.describeServiceError({ code: 'provider_auth' }).retryable, false)
  const chunk = C.describeServiceError({ code: 'chunk_failed', message: 'Part 2 of 5 (starting at 10:00) could not be transcribed' })
  assert.match(chunk.message, /Part 2 of 5/)
  const odd = C.describeServiceError({ code: 'weird', message: 'Bearer gsk_SECRET leaked' })
  assert.ok(!odd.message.includes('gsk_SECRET'))
  assert.equal(C.describeServiceError(undefined).code, 'internal_error')
})

test('validateResult keeps valid segments, drops malformed ones and rejects an empty transcript', () => {
  const ok = C.validateResult({ language: 'hi', durationSec: 12.5, provider: 'groq', model: 'whisper-large-v3', segments: [
    { start: 0, end: 2, text: 'नमस्ते', language: 'hi' }, { start: 'x', end: 3, text: 'bad' }, { start: 5, end: 4, text: 'backwards' }, { start: 3, end: 4, text: '   ' }, { start: 4, end: 6, text: 'ok' },
  ] })
  assert.deepEqual(ok.segments.map((s) => s.text), ['नमस्ते', 'ok'])
  assert.equal(ok.language, 'hi'); assert.equal(ok.durationSec, 12.5)
  for (const bad of [null, {}, { segments: [] }, { segments: [{ start: 1, end: 0, text: 'x' }] }]) {
    assert.throws(() => C.validateResult(bad), (e) => e.code === 'empty_transcript' && e.retryable === false)
  }
})
