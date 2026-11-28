// Safe configuration for the REAL-service end-to-end tests (tests/e2e/*.e2e.test.js, scripts/seed-e2e-github-repo.js).
//
// Rules enforced here (see docs/TEST_TIERS.md):
//   * Only variables that start with E2E_ are ever read. The normal DATABASE_URL, NEO4J_*, GROQ_API_KEY, ... of a
//     developer's shell or of server/.env are never used, and server/.env is never loaded (see childServer.js).
//   * Nothing runs unless E2E_ENABLE is exactly "true".
//   * The PostgreSQL database name must contain "test" or "e2e" (checked here on the URL and again on the live
//     connection in probe.js). Remote hosts are refused unless E2E_ALLOW_REMOTE_SERVICES=true.
//   * The GitHub repository NAME must contain "test" or "e2e".
//
// A configuration that is missing or unsafe never makes a test pass: gateReason() turns it into a
// "BLOCKED: ..." skip reason, which the report runner lists as BLOCKED (not passed).
import { randomBytes } from 'node:crypto'

export const E2E_PREFIX = 'E2E_'
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const SAFE_NAME = /(test|e2e)/i

export const isE2EName = (name) => typeof name === 'string' && SAFE_NAME.test(name)

// "owner/name" where the repository NAME (not the owner) contains test|e2e.
export function validateRepoName(fullName) {
  if (typeof fullName !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fullName)) {
    return { ok: false, reason: 'E2E_GITHUB_REPO must look like "owner/name"' }
  }
  const [, name] = fullName.split('/')
  if (name === '.' || name === '..') return { ok: false, reason: 'E2E_GITHUB_REPO has an invalid name' }
  if (!isE2EName(name)) {
    return { ok: false, reason: `repository name "${name}" does not contain "test" or "e2e"; refusing to touch it` }
  }
  return { ok: true }
}

export function validateDatabaseUrl(url, { allowRemote = false } = {}) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, reason: 'E2E_DATABASE_URL is not a valid URL' }
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return { ok: false, reason: 'E2E_DATABASE_URL must be a postgresql:// URL' }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ''))
  if (!isE2EName(dbName)) {
    return { ok: false, reason: `database name "${dbName}" does not contain "test" or "e2e"; refusing to use it` }
  }
  if (!allowRemote && !LOCAL_HOSTS.has(parsed.hostname)) {
    return { ok: false, reason: `database host "${parsed.hostname}" is not local (set E2E_ALLOW_REMOTE_SERVICES=true to allow a disposable remote database)` }
  }
  return { ok: true, dbName }
}

function checkHost(urlText, label, allowRemote) {
  try {
    const u = new URL(urlText)
    if (!allowRemote && !LOCAL_HOSTS.has(u.hostname)) {
      return `${label} host "${u.hostname}" is not local (set E2E_ALLOW_REMOTE_SERVICES=true to allow it)`
    }
    return null
  } catch {
    return `${label} is not a valid URL`
  }
}

const random = (bytes = 32) => randomBytes(bytes).toString('hex')

// env: usually process.env. Only E2E_* keys are looked at.
// -> { enabled, missing: [names], unsafe: [reasons], cfg }
//    cfg is always filled as far as possible so individual tests can still be gated by capability.
export function readE2EConfig(env = process.env) {
  const get = (name) => {
    if (!name.startsWith(E2E_PREFIX)) throw new Error(`refusing to read non-E2E variable ${name}`)
    const v = env[name]
    return typeof v === 'string' && v.trim() ? v.trim() : ''
  }
  const allowRemote = get('E2E_ALLOW_REMOTE_SERVICES') === 'true'
  const managed = get('E2E_START_SERVICES') === 'true'
  const unsafe = []

  const cfg = {
    allowRemote,
    managedServices: managed, // the harness starts (and later stops) its own embedding + NLP services with a temp Chroma folder
    python: get('E2E_PYTHON') || 'python3',
    databaseUrl: get('E2E_DATABASE_URL'),
    neo4j: { uri: get('E2E_NEO4J_URI'), username: get('E2E_NEO4J_USERNAME'), password: get('E2E_NEO4J_PASSWORD'), database: get('E2E_NEO4J_DATABASE') },
    embedding: {
      url: get('E2E_EMBEDDING_SERVICE_URL') || (managed ? 'http://127.0.0.1:18001' : ''),
      token: get('E2E_EMBEDDING_SERVICE_TOKEN') || (managed ? random(16) : ''),
    },
    nlp: {
      url: get('E2E_NLP_SERVICE_URL') || (managed ? 'http://127.0.0.1:18002' : ''),
      token: get('E2E_NLP_SERVICE_TOKEN') || (managed ? random(16) : ''),
    },
    github: {
      token: get('E2E_GITHUB_TOKEN'),
      seedToken: get('E2E_GITHUB_SEED_TOKEN') || get('E2E_GITHUB_TOKEN'),
      repo: get('E2E_GITHUB_REPO'),
      apiUrl: (get('E2E_GITHUB_API_URL') || 'https://api.github.com').replace(/\/+$/, ''),
      revokedToken: get('E2E_GITHUB_REVOKED_TOKEN'), // a PAT that was ALREADY revoked by its owner (optional)
      deniedRepo: get('E2E_GITHUB_DENIED_REPO'), // a repository the PAT cannot access (optional; default: a name that does not exist)
    },
    groqApiKey: get('E2E_GROQ_API_KEY'),
    llmModel: get('E2E_LLM_MODEL'),
    serverPort: Number.parseInt(get('E2E_SERVER_PORT'), 10) || 0, // 0 = pick a free port
    // Secrets of the throw-away server process: generated per run unless given.
    jwtAccessSecret: get('E2E_JWT_ACCESS_SECRET') || random(32),
    jwtRefreshSecret: get('E2E_JWT_REFRESH_SECRET') || random(32),
    tokenEncryptionKey: get('E2E_GITHUB_TOKEN_ENCRYPTION_KEY') || random(32),
  }

  const enabled = get('E2E_ENABLE') === 'true'
  const missing = []

  if (cfg.databaseUrl) {
    const db = validateDatabaseUrl(cfg.databaseUrl, { allowRemote })
    if (!db.ok) unsafe.push(db.reason)
  }
  if (cfg.github.repo) {
    const repo = validateRepoName(cfg.github.repo)
    if (!repo.ok) unsafe.push(repo.reason)
  }
  if (cfg.github.deniedRepo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cfg.github.deniedRepo)) unsafe.push('E2E_GITHUB_DENIED_REPO must look like "owner/name"')
  if (cfg.neo4j.uri) { const m = checkHost(cfg.neo4j.uri.replace(/^(bolt|neo4j)(\+s(sc)?)?:/, 'http:'), 'E2E_NEO4J_URI', allowRemote); if (m) unsafe.push(m) }
  if (cfg.embedding.url) { const m = checkHost(cfg.embedding.url, 'E2E_EMBEDDING_SERVICE_URL', allowRemote); if (m) unsafe.push(m) }
  if (cfg.nlp.url) { const m = checkHost(cfg.nlp.url, 'E2E_NLP_SERVICE_URL', allowRemote); if (m) unsafe.push(m) }
  if (cfg.github.apiUrl !== 'https://api.github.com') { const m = checkHost(cfg.github.apiUrl, 'E2E_GITHUB_API_URL', allowRemote); if (m) unsafe.push(m) }

  return { enabled, missing, unsafe, cfg }
}

// Static (no network) check of what a group of tests needs. Returns null when the configuration is present and safe,
// otherwise "BLOCKED: ..." (never an empty string, so it can be passed straight to node:test's `skip`).
//   caps: any of 'postgres' | 'neo4j' | 'chroma' | 'nlp' | 'github' | 'githubapi' | 'groq'
export function staticGateReason(parsed, caps) {
  const { enabled, unsafe, cfg } = parsed
  if (!enabled) return 'BLOCKED: E2E tests are not enabled (set E2E_ENABLE=true; see docs/TEST_TIERS.md)'
  if (unsafe.length) return `BLOCKED: unsafe E2E configuration: ${unsafe.join('; ')}`
  const need = []
  for (const cap of caps) {
    if (cap === 'postgres' && !cfg.databaseUrl) need.push('E2E_DATABASE_URL')
    if (cap === 'neo4j' && !(cfg.neo4j.uri && cfg.neo4j.username && cfg.neo4j.password)) need.push('E2E_NEO4J_URI / E2E_NEO4J_USERNAME / E2E_NEO4J_PASSWORD')
    if (cap === 'chroma' && !(cfg.embedding.url && cfg.embedding.token)) need.push('E2E_EMBEDDING_SERVICE_URL / E2E_EMBEDDING_SERVICE_TOKEN (or E2E_START_SERVICES=true)')
    if (cap === 'nlp' && !(cfg.nlp.url && cfg.nlp.token)) need.push('E2E_NLP_SERVICE_URL / E2E_NLP_SERVICE_TOKEN (or E2E_START_SERVICES=true)')
    // 'githubapi' = only needs to reach api.github.com (e.g. an invalid-token test); no token or repository needed
    if (cap === 'github' && !(cfg.github.token && cfg.github.repo)) need.push('E2E_GITHUB_TOKEN / E2E_GITHUB_REPO')
    if (cap === 'groq' && !cfg.groqApiKey) need.push('E2E_GROQ_API_KEY')
  }
  return need.length ? `BLOCKED: missing E2E configuration: ${need.join('; ')}` : null
}

// Removes every given secret from a text (used for server logs and failure messages: tokens must never be printed).
export function redact(text, secrets) {
  let out = String(text ?? '')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('***')
  }
  return out
}

// All secret values of a configuration (for redact() and for the "no token leaked" assertions).
export function secretsOf(cfg) {
  return [
    cfg.github.token, cfg.github.seedToken, cfg.github.revokedToken, cfg.groqApiKey,
    cfg.neo4j.password, cfg.embedding.token, cfg.nlp.token,
    cfg.jwtAccessSecret, cfg.jwtRefreshSecret, cfg.tokenEncryptionKey,
  ].filter(Boolean)
}
