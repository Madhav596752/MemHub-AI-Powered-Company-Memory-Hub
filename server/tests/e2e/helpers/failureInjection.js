// Helpers for tests/e2e/githubFailures.e2e.test.js.
//
//   Proof                  a failure test must CONFIRM that the intended failure really happened. A test that never
//                          confirmed anything fails (see failureTest() in the test file), so "nothing went wrong" can
//                          never be mistaken for "the failure was handled".
//   startForwardingProxy   a tiny HTTP proxy between the server under test and ONE real upstream (real GitHub, real NLP
//                          service). By default it forwards every request unchanged; the test can switch it, at any time,
//                          to delaying, hanging, or answering with a canned response. Everything it does is recorded in
//                          `hits`, so a test can prove the server really called the (failing) dependency.
//                          Anything that goes through setBehavior()/setDelay() is an INJECTED failure and the tests that
//                          use it carry "[INJECTED ...]" in their name.
//
// The proxy never records headers or bodies (so no token can end up in a test report); only method, path and outcome.
import http from 'node:http'
import { sleep } from './processes.js'

// ---------------------------------------------------------------- Proof

export class Proof {
  constructor() { this.items = [] }

  // Throws (= the test fails) when the condition does not hold. `what` names the evidence, `detail` helps debugging
  // (never put a secret in it).
  confirm(what, condition, detail = '') {
    if (!condition) {
      throw new Error(`The intended failure was NOT observed: ${what}${detail ? ` (${detail})` : ''}. The test refuses to pass without it.`)
    }
    this.items.push(what)
  }

  get count() { return this.items.length }
}

// ---------------------------------------------------------------- proxy behaviours

export const FORWARD = 'forward'
export const HANG = 'hang' // accept the request, never answer: the client's own timeout must fire

// A canned answer. body may be an object (sent as JSON) or a string.
export const respond = (status, body = {}, headers = {}) => ({ status, body, headers })

// The first `n` requests after setBehavior() are forwarded, every later one gets `then` (HANG or respond(...)).
export const forwardFirst = (n, then) => ({ n: seen }) => (seen <= n ? FORWARD : then)

// GitHub's own wording and headers for the two ways a rate limit is signalled (the client must recognise both).
export const githubRateLimited = (kind = 'primary-403') => {
  const reset = String(Math.floor(Date.now() / 1000) + 3600)
  if (kind === 'secondary-429') {
    return respond(429, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' }, { 'retry-after': '60' })
  }
  return respond(403, { message: 'API rate limit exceeded for user ID 1.' }, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset })
}

// A 403 that is NOT a rate limit (remaining > 0, no rate-limit wording): "this token may not touch that resource".
export const githubForbidden = () =>
  respond(403, { message: 'Resource not accessible by personal access token' }, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990' })

export const githubBadCredentials = () => respond(401, { message: 'Bad credentials' })

// ---------------------------------------------------------------- the proxy

const DROP_REQUEST_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding', 'keep-alive'])
const RELAY_RESPONSE_HEADERS = ['content-type', 'link', 'retry-after', 'etag', 'x-oauth-scopes', 'x-accepted-oauth-scopes', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'x-ratelimit-resource', 'x-ratelimit-used']

// target: base URL of the real upstream, e.g. "https://api.github.com" or "http://127.0.0.1:18002".
// hits:   [{ n, method, url, action: 'forward' | 'hang' | 'respond', status?, upstreamStatus? }] in arrival order.
export async function startForwardingProxy({ target, label = 'proxy', delayMs = 0 }) {
  const base = String(target).replace(/\/+$/, '')
  const hits = []
  const sockets = new Set()
  // `count` = requests seen since the behaviour was last set, so forwardFirst(n, ...) always means "the first n requests FROM NOW".
  const state = { behavior: () => FORWARD, delayMs, upstreamErrors: [], count: 0 }
  let selfUrl = ''

  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = Buffer.concat(chunks)

    const hit = { n: hits.length + 1, method: req.method, url: req.url, action: 'forward' }
    hits.push(hit)
    try {
      if (state.delayMs > 0) await sleep(state.delayMs)
      const decision = await state.behavior({ n: ++state.count, method: req.method, url: req.url })

      if (decision === HANG) { hit.action = 'hang'; return } // never answered; closed with the sockets

      if (decision && typeof decision === 'object') {
        hit.action = 'respond'
        hit.status = decision.status
        const text = typeof decision.body === 'string' ? decision.body : JSON.stringify(decision.body ?? {})
        res.writeHead(decision.status, { 'Content-Type': 'application/json', ...(decision.headers || {}) })
        return res.end(text)
      }

      const headers = {}
      for (const [k, v] of Object.entries(req.headers)) if (!DROP_REQUEST_HEADERS.has(k)) headers[k] = v
      const upstream = await fetch(`${base}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        signal: AbortSignal.timeout(60000),
      })
      const buf = Buffer.from(await upstream.arrayBuffer())
      hit.upstreamStatus = upstream.status
      const out = {}
      for (const k of RELAY_RESPONSE_HEADERS) {
        const v = upstream.headers.get(k)
        if (v === null) continue
        // GitHub pagination links point at the real host: keep following them THROUGH this proxy.
        out[k] = k === 'link' ? v.split(base).join(selfUrl) : v
      }
      res.writeHead(upstream.status, out)
      res.end(buf)
    } catch (err) {
      // The REAL upstream could not be reached: that is not one of the injected failures. Tests assert this stays empty.
      hit.action = 'upstream-error'
      state.upstreamErrors.push(`${req.method} ${req.url}: ${err?.message}`)
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ message: `${label}: upstream unreachable` }))
    }
  })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  selfUrl = `http://127.0.0.1:${server.address().port}`

  return {
    url: selfUrl,
    hits,
    get upstreamErrors() { return state.upstreamErrors },
    setBehavior: (fn) => { state.behavior = typeof fn === 'function' ? fn : () => fn; state.count = 0 },
    setDelay: (ms) => { state.delayMs = ms },
    reset: () => { state.behavior = () => FORWARD; state.delayMs = delayMs; state.count = 0 },
    // Hits that arrived after `mark` (= hits.length taken earlier).
    since: (mark) => hits.slice(mark),
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()) }),
  }
}
