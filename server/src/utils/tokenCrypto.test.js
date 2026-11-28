// GitHub PAT encryption (AES-256-GCM). No GitHub, no database.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decryptToken, encryptToken, isTokenEncryptionConfigured, TokenCryptoError } from './tokenCrypto.js'

const KEY = 'test-only-encryption-key-0123456789abcdef'
const PAT = 'ghp_TESTONLYvalidtoken000000000000000000'

test('encrypt -> decrypt round trip returns the original token', () => {
  const encrypted = encryptToken(PAT, KEY)
  assert.equal(decryptToken(encrypted, KEY), PAT)
})

test('ciphertext never contains the plaintext and differs on every call (random IV)', () => {
  const a = encryptToken(PAT, KEY)
  const b = encryptToken(PAT, KEY)
  assert.notEqual(a, b)
  assert.ok(!a.includes(PAT))
  assert.ok(!Buffer.from(a.split(':')[3], 'base64').toString('utf8').includes('ghp_'))
  assert.match(a, /^v1:/)
})

test('a wrong key cannot decrypt', () => {
  const encrypted = encryptToken(PAT, KEY)
  assert.throws(() => decryptToken(encrypted, 'a-completely-different-key-0123456789abc'), (e) => e instanceof TokenCryptoError && e.code === 'GITHUB_TOKEN_DECRYPT_FAILED')
})

test('tampered ciphertext or tag is rejected (authenticated encryption)', () => {
  const [v, iv, tag, data] = encryptToken(PAT, KEY).split(':')
  const flip = (b64) => { const buf = Buffer.from(b64, 'base64'); buf[0] ^= 0xff; return buf.toString('base64') }
  assert.throws(() => decryptToken([v, iv, tag, flip(data)].join(':'), KEY), TokenCryptoError)
  assert.throws(() => decryptToken([v, iv, flip(tag), data].join(':'), KEY), TokenCryptoError)
})

test('malformed payloads are rejected without leaking details', () => {
  for (const bad of [null, '', 'nonsense', 'v2:a:b:c', 'v1:only:three']) {
    assert.throws(() => decryptToken(bad, KEY), (e) => e instanceof TokenCryptoError && !String(e.message).includes(KEY))
  }
})

test('missing or short key refuses to encrypt (fail closed)', () => {
  assert.throws(() => encryptToken(PAT, ''), (e) => e.code === 'GITHUB_ENCRYPTION_NOT_CONFIGURED')
  assert.throws(() => encryptToken(PAT, 'too-short'), (e) => e.code === 'GITHUB_ENCRYPTION_NOT_CONFIGURED')
  assert.equal(isTokenEncryptionConfigured(''), false)
  assert.equal(isTokenEncryptionConfigured(KEY), true)
})

test('empty token is refused', () => {
  assert.throws(() => encryptToken('   ', KEY), (e) => e.code === 'INVALID_TOKEN')
})
