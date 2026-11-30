// File validation (type, size, magic bytes), safe storage paths, secure deletion, and signed media URLs.
import test, { mock, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
mock.module('../prisma.js', { defaultExport: {} })
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'memhub-media-test-'))
process.env.MEDIA_STORAGE_DIR = path.join(tmp, 'store')
after(() => fs.rm(tmp, { recursive: true, force: true }))

const V = await import('./mediaValidation.js')
const S = await import('./mediaStorage.js')
const T = await import('./mediaToken.js')

const write = async (name, bytes) => { const p = path.join(tmp, name); await fs.writeFile(p, bytes); return p }
const wav = () => Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt '), Buffer.alloc(20)])
const mp4 = () => Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(20)])
const webm = () => Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(20)])
const mp3id3 = () => Buffer.concat([Buffer.from('ID3'), Buffer.alloc(20)])
const mp3frame = () => Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(20)])

// ------------------------------------------------------------ validation

test('every supported recording format passes when its bytes match its extension', async () => {
  for (const [ext, bytes] of [['.wav', wav()], ['.mp4', mp4()], ['.m4a', mp4()], ['.webm', webm()], ['.mp3', mp3id3()], ['.mp3', mp3frame()]]) {
    const p = await write(`ok${ext}`, bytes)
    const type = await V.validateMediaFile(p, ext, bytes.length)
    assert.ok(type.kind === 'audio' || type.kind === 'video', ext)
  }
  assert.equal(V.MEDIA_TYPES['.mp4'].kind, 'video')
  assert.equal(V.MEDIA_TYPES['.mp3'].kind, 'audio')
})

test('a file whose bytes do not match its extension is rejected (renamed text / executable / wrong format)', async () => {
  const cases = [['.mp3', Buffer.from('just some text, not audio at all')], ['.wav', mp4()], ['.mp4', wav()], ['.webm', mp3id3()], ['.m4a', Buffer.from('MZ\x90\x00 executable')]]
  for (const [ext, bytes] of cases) {
    const p = await write(`bad${ext}`, bytes)
    await assert.rejects(V.validateMediaFile(p, ext, bytes.length), (e) => e.status === 400 && e.code === 'INVALID_MEDIA', ext)
  }
})

test('empty, oversize and unknown-extension files are rejected with a clear code', async () => {
  const p = await write('x.wav', wav())
  await assert.rejects(V.validateMediaFile(p, '.wav', 0), (e) => e.code === 'NO_TEXT')
  process.env.MEETING_MAX_MEDIA_MB = '1'
  await assert.rejects(V.validateMediaFile(p, '.wav', 2 * 1024 * 1024), (e) => e.code === 'TOO_LARGE' && /1 MB/.test(e.message))
  await V.validateMediaFile(p, '.wav', 1024 * 1024) // exactly at the limit is fine
  delete process.env.MEETING_MAX_MEDIA_MB
  await assert.rejects(V.validateMediaFile(p, '.exe', 10), (e) => e.code === 'UNSUPPORTED_TYPE')
  await assert.rejects(V.validateMediaFile(p, '.mp3.exe', 10), (e) => e.code === 'UNSUPPORTED_TYPE')
})

test('extension handling is by the LAST extension and case-insensitive; classification covers every required format', () => {
  assert.equal(V.extensionOf('Standup.FINAL.MP3'), '.mp3')
  assert.equal(V.extensionOf('evil.mp3.exe'), '.exe')
  assert.equal(V.extensionOf('noext'), '')
  for (const e of ['.mp3', '.wav', '.m4a', '.mp4', '.webm']) assert.equal(V.classifyExtension(e), 'media', e)
  for (const e of ['.vtt', '.srt', '.txt', '.pdf', '.docx']) assert.equal(V.classifyExtension(e), 'text', e)
  assert.equal(V.classifyExtension('.exe'), null)
  assert.equal(V.classifyExtension('.svg'), null)
})

test('language choice is a closed list', () => {
  assert.equal(V.parseLanguage(undefined), 'auto')
  assert.equal(V.parseLanguage('HI'), 'hi')
  assert.equal(V.parseLanguage('hinglish'), 'hinglish')
  for (const bad of ['english', 'en; rm -rf /', '../x']) assert.throws(() => V.parseLanguage(bad), (e) => e.code === 'INVALID_LANGUAGE')
})

// ------------------------------------------------------------ storage

const C = '11111111-1111-4111-8111-111111111111'
const D = '22222222-2222-4222-8222-222222222222'

test('storeMedia moves the upload into <root>/<company>/<document><ext> with private permissions', async () => {
  const src = await write('upload.tmp', wav())
  const key = await S.storeMedia({ companyId: C, documentId: D, tmpPath: src, ext: '.wav' })
  assert.equal(key, `${C}/${D}.wav`)
  const full = S.mediaPath(key)
  assert.ok(full.startsWith(S.storageRoot() + path.sep))
  assert.deepEqual(await fs.readFile(full), wav())
  assert.equal((await fs.stat(full)).mode & 0o777, 0o600)
  await assert.rejects(fs.stat(src), { code: 'ENOENT' }) // the temp file is gone
  assert.equal(await S.mediaExists(key), true)
})

test('storage keys cannot escape the storage root or name another kind of file', () => {
  for (const key of ['../../etc/passwd', `${C}/../${D}.wav`, `/etc/passwd`, `${C}/${D}.wav/../../x`, `${C}\\${D}.wav`, 'not-a-key', `${C}/${D}.sh`, '']) {
    assert.throws(() => S.mediaPath(key), { code: 'MEDIA_KEY_INVALID' }, key)
  }
  assert.throws(() => S.mediaKey('../x', D, '.wav'), { code: 'MEDIA_KEY_INVALID' })
  assert.throws(() => S.mediaKey(C, D, '.exe'), { code: 'MEDIA_KEY_INVALID' })
})

test('removeMedia deletes the file, treats a missing file as deleted, and ignores invalid keys', async () => {
  const key = `${C}/${D}.wav`
  assert.equal(await S.removeMedia(key), true)
  assert.equal(await S.mediaExists(key), false)
  assert.equal(await S.removeMedia(key), true) // already gone
  assert.equal(await S.removeMedia('../../etc/passwd'), false) // refused, nothing touched
})

// ------------------------------------------------------------ signed media URLs

test('a media token verifies for its own meeting + company and nothing else', () => {
  const { token, expiresAt } = T.signMediaToken({ documentId: D, companyId: C })
  assert.deepEqual(T.verifyMediaToken(token), { documentId: D, companyId: C })
  assert.ok(Date.parse(expiresAt) > Date.now())
})

test('expired, tampered, truncated and foreign-secret tokens are all rejected', () => {
  const now = Date.now()
  const { token } = T.signMediaToken({ documentId: D, companyId: C, ttlSeconds: 60, now })
  assert.ok(T.verifyMediaToken(token, now + 30_000))
  assert.equal(T.verifyMediaToken(token, now + 61_000), null) // expired
  const [payload, sig] = token.split('.')
  const forged = Buffer.from(JSON.stringify({ d: D, c: '33333333-3333-4333-8333-333333333333', e: Math.floor(now / 1000) + 600 })).toString('base64url')
  assert.equal(T.verifyMediaToken(`${forged}.${sig}`), null) // payload swapped to another company
  assert.equal(T.verifyMediaToken(`${payload}.${sig.slice(0, -2)}AA`), null)
  assert.equal(T.verifyMediaToken(payload), null)
  assert.equal(T.verifyMediaToken(`${token}.extra`), null)
  for (const junk of [undefined, null, 42, '', 'a.b', 'x'.repeat(1000)]) assert.equal(T.verifyMediaToken(junk), null)
  process.env.JWT_ACCESS_SECRET = 'a-different-secret'
  assert.equal(T.verifyMediaToken(token), null) // tokens do not survive a secret rotation
  process.env.JWT_ACCESS_SECRET = 'unit-test-access-secret'
})
