// Short-lived signed URLs for playing a recording in the browser.
//
// An <audio>/<video> element cannot send an Authorization header, so the page first asks (authenticated) for a token and then
// uses /api/meetings/:id/media?token=... as the element's src. The token is an HMAC-SHA256 over { document, company, expiry }
// with a key derived from JWT_ACCESS_SECRET (so it needs no extra secret and is rotated with it). It grants exactly ONE meeting
// of ONE company for TTL seconds (default 10 minutes); the route still checks the meeting against PostgreSQL.
import crypto from 'node:crypto'

const key = () => crypto.createHmac('sha256', String(process.env.JWT_ACCESS_SECRET || '')).update('memhub-media-token-v1').digest()
const b64 = (buf) => Buffer.from(buf).toString('base64url')

export const MEDIA_TOKEN_TTL_SECONDS = 600

export function signMediaToken({ documentId, companyId, ttlSeconds = MEDIA_TOKEN_TTL_SECONDS, now = Date.now() }) {
  const payload = b64(JSON.stringify({ d: documentId, c: companyId, e: Math.floor(now / 1000) + ttlSeconds }))
  const sig = b64(crypto.createHmac('sha256', key()).update(payload).digest())
  return { token: `${payload}.${sig}`, expiresAt: new Date((Math.floor(now / 1000) + ttlSeconds) * 1000).toISOString() }
}

// -> { documentId, companyId } or null (malformed, wrong signature, or expired)
export function verifyMediaToken(token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 600) return null
  const [payload, sig, extra] = token.split('.')
  if (!payload || !sig || extra !== undefined) return null
  const expected = crypto.createHmac('sha256', key()).update(payload).digest()
  let given
  try { given = Buffer.from(sig, 'base64url') } catch { return null }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  try {
    const v = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (typeof v.d !== 'string' || typeof v.c !== 'string' || !Number.isInteger(v.e) || v.e * 1000 < now) return null
    return { documentId: v.d, companyId: v.c }
  } catch {
    return null
  }
}
