// Tiny HTTP client for the E2E tests. Records every raw response body so the tests can assert that no secret (GitHub PAT,
// Groq key, token-encryption key) ever appears in anything the API returned.
let counter = 0

export class ApiClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl
    this.transcript = [] // [{ method, path, status, text }]
  }

  async request(method, path, { token, body, timeoutMs = 120000 } = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    this.transcript.push({ method, path, status: res.status, text })
    let json = null
    try { json = JSON.parse(text) } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, body: json }
  }

  get = (path, opts) => this.request('GET', path, opts)
  post = (path, body, opts) => this.request('POST', path, { ...opts, body })
  del = (path, opts) => this.request('DELETE', path, opts)

  // Registers a NEW company with its ADMIN and returns { token, userId, companyId, email, companyName }.
  async registerCompany(label) {
    counter += 1
    const stamp = `${Date.now().toString(36)}${counter}`
    const email = `e2e-${label.toLowerCase()}-${stamp}@example.test`
    const companyName = `E2E ${label} ${stamp}`
    const res = await this.post('/api/auth/register', {
      name: `E2E Admin ${label}`, email, password: `E2e-${stamp}-Pass!9`, companyName,
    })
    if (res.status !== 201) throw new Error(`register ${label} failed: HTTP ${res.status} ${res.text.slice(0, 200)}`)
    return { token: res.body.accessToken, userId: res.body.user.id, companyId: res.body.user.companyId, email, companyName }
  }

  allText() { return this.transcript.map((t) => t.text).join('\n') }
}
