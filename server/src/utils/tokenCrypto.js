// Symmetric encryption for third-party integration credentials (GitHub PATs).
// Uses AES-256-GCM with a random 96-bit IV per encryption and an authentication tag.
// The key comes exclusively from GITHUB_TOKEN_ENCRYPTION_KEY in the server environment.
// Never log plaintext tokens, keys, or ciphertext.
import crypto from 'node:crypto'

const VERSION = 'v1'
const IV_BYTES = 12
const MIN_SECRET_LENGTH = 32

export class TokenCryptoError extends Error {
  constructor(message, status = 503, code = 'GITHUB_ENCRYPTION_NOT_CONFIGURED') {
    super(message)
    this.name = 'TokenCryptoError'
    this.status = status
    this.code = code
  }
}

function resolveKey(raw = process.env.GITHUB_TOKEN_ENCRYPTION_KEY) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) {
    throw new TokenCryptoError(
      'GitHub integration encryption key is not configured on the server (GITHUB_TOKEN_ENCRYPTION_KEY).',
      503,
      'GITHUB_ENCRYPTION_NOT_CONFIGURED'
    )
  }

  // Exact 32-byte hex key (64 hex characters)
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    return Buffer.from(value, 'hex')
  }

  // Exact 32-byte base64 key
  if (/^[A-Za-z0-9+/=]{43,44}$/.test(value)) {
    const decoded = Buffer.from(value, 'base64')
    if (decoded.length === 32) return decoded
  }

  if (value.length < MIN_SECRET_LENGTH) {
    throw new TokenCryptoError(
      'GITHUB_TOKEN_ENCRYPTION_KEY must be at least 32 characters (or a 64-character hex / 32-byte base64 key).',
      503,
      'GITHUB_ENCRYPTION_NOT_CONFIGURED'
    )
  }

  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

export function isTokenEncryptionConfigured(raw = process.env.GITHUB_TOKEN_ENCRYPTION_KEY) {
  try {
    resolveKey(raw)
    return true
  } catch {
    return false
  }
}

export function encryptToken(plaintext, rawKey) {
  if (typeof plaintext !== 'string' || !plaintext.trim()) {
    throw new TokenCryptoError('Access token is required', 400, 'INVALID_TOKEN')
  }
  const key = resolveKey(rawKey)
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

export function decryptToken(payload, rawKey) {
  if (typeof payload !== 'string' || !payload) {
    throw new TokenCryptoError('Stored GitHub credentials are missing or invalid.', 500, 'GITHUB_TOKEN_DECRYPT_FAILED')
  }
  const parts = payload.split(':')
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new TokenCryptoError('Stored GitHub credentials have an unsupported format.', 500, 'GITHUB_TOKEN_DECRYPT_FAILED')
  }
  const key = resolveKey(rawKey)
  try {
    const iv = Buffer.from(parts[1], 'base64')
    const tag = Buffer.from(parts[2], 'base64')
    const ciphertext = Buffer.from(parts[3], 'base64')
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    return decrypted.toString('utf8')
  } catch {
    throw new TokenCryptoError(
      'Stored GitHub credentials could not be decrypted. Please reconnect GitHub.',
      500,
      'GITHUB_TOKEN_DECRYPT_FAILED'
    )
  }
}
