// Process helpers for the E2E tests: free ports, the real Express server as a CHILD PROCESS, the optional managed Python
// services (embedding + ChromaDB, NLP) and the clearly-labelled failure-injection stubs.
//
// The Express server is started from a scrubbed environment: NOTHING is inherited from the developer's shell except PATH-like
// basics, so a production DATABASE_URL / GROQ_API_KEY / NEO4J_* can never leak into a test run. server/.env is never read:
// the child runs in an empty temp directory AND DOTENV_CONFIG_PATH points at an empty file.
import { spawn } from 'node:child_process'
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { redact, secretsOf } from './e2eConfig.js'

const here = path.dirname(fileURLToPath(import.meta.url))
export const SERVER_DIR = path.resolve(here, '../../..') // .../server
const SERVER_ENTRY = path.join(SERVER_DIR, 'src', 'index.js')

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

// A port on which NOTHING listens: connecting gives a real ECONNREFUSED.
export const closedPort = freePort

export async function waitFor(fn, { timeoutMs = 30000, intervalMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const v = await fn()
      if (v) return v
    } catch (err) {
      last = err
    }
    await sleep(intervalMs)
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}${last ? ` (last error: ${last.message})` : ''}`)
}

// Only basics from the parent environment. Never DATABASE_URL, NEO4J_*, GROQ_API_KEY, GITHUB_*, JWT_* ...
function baseEnv() {
  const keep = ['PATH', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'HOME', 'USERPROFILE', 'HF_HOME', 'TRANSFORMERS_CACHE', 'SENTENCE_TRANSFORMERS_HOME', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy']
  const out = {}
  for (const k of keep) if (process.env[k] !== undefined) out[k] = process.env[k]
  return out
}

// The complete environment of the throw-away Express server. overrides win (used by the failure tests).
// A value of `null` in overrides REMOVES the variable.
export function buildServerEnv(cfg, { port, emptyEnvFile, overrides = {} }) {
  const env = {
    ...baseEnv(),
    PORT: String(port),
    FRONTEND_URL: 'http://localhost:5173',
    DOTENV_CONFIG_PATH: emptyEnvFile, // dotenv/config reads this file instead of server/.env
    DOTENV_CONFIG_QUIET: 'true',
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
    DATABASE_URL: cfg.databaseUrl,
    JWT_ACCESS_SECRET: cfg.jwtAccessSecret,
    JWT_REFRESH_SECRET: cfg.jwtRefreshSecret,
    GITHUB_TOKEN_ENCRYPTION_KEY: cfg.tokenEncryptionKey,
    EMBEDDING_SERVICE_URL: cfg.embedding.url,
    EMBEDDING_SERVICE_TOKEN: cfg.embedding.token,
    NLP_SERVICE_URL: cfg.nlp.url,
    NLP_SERVICE_TOKEN: cfg.nlp.token,
    NEO4J_URI: cfg.neo4j.uri,
    NEO4J_USERNAME: cfg.neo4j.username,
    NEO4J_PASSWORD: cfg.neo4j.password,
    ...(cfg.neo4j.database ? { NEO4J_DATABASE: cfg.neo4j.database } : {}),
    GROQ_API_KEY: cfg.groqApiKey,
    ...(cfg.llmModel ? { LLM_MODEL: cfg.llmModel } : {}),
    ...(cfg.github.apiUrl !== 'https://api.github.com' ? { GITHUB_API_URL: cfg.github.apiUrl } : {}),
    CHUNK_SIZE: '1000',
    CHUNK_OVERLAP: '200',
    // Many registrations from one IP in a test run must not trip the limiter.
    RATE_LIMIT_REGISTER_MAX: '1000',
    RATE_LIMIT_ASK_MAX: '1000',
    RAG_TOP_K: '8',
    GRAPH_MAX_FACTS: '30',
    GITHUB_MAX_DOCS: '20',
    GITHUB_MAX_ISSUES: '20',
    GITHUB_MAX_PRS: '20',
    GITHUB_MAX_COMMITS: '20',
    INDEX_TIMEOUT_MS: '120000',
    NLP_TIMEOUT_MS: '120000',
    LLM_TIMEOUT_MS: '60000',
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null || v === undefined) delete env[k]
    else env[k] = String(v)
  }
  return env
}

// ---------------------------------------------------------------- the real Express server (child process)

export class ServerProcess {
  constructor(cfg, { label = 'server', overrides = {} } = {}) {
    this.cfg = cfg
    this.label = label
    this.overrides = overrides
    this.child = null
    this.port = 0
    this.lines = []
    this.exit = null // { code, signal } once the process ended
    this.tmpDir = null
  }

  get baseUrl() { return `http://127.0.0.1:${this.port}` }
  get alive() { return Boolean(this.child) && this.exit === null }
  get logText() { return redact(this.lines.join('\n'), secretsOf(this.cfg)) }

  async start({ timeoutMs = 90000 } = {}) {
    this.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memhub-e2e-server-'))
    const emptyEnvFile = path.join(this.tmpDir, 'empty.env')
    fs.writeFileSync(emptyEnvFile, '')
    this.port = this.cfg.serverPort || (await freePort())
    this.exit = null
    this.lines = []

    this.child = spawn(process.execPath, [SERVER_ENTRY], {
      cwd: this.tmpDir, // an empty folder: a stray ./.env cannot be picked up either
      env: buildServerEnv(this.cfg, { port: this.port, emptyEnvFile, overrides: this.overrides }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const onData = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) this.lines.push(line)
      if (this.lines.length > 4000) this.lines.splice(0, this.lines.length - 4000)
    }
    this.child.stdout.on('data', onData)
    this.child.stderr.on('data', onData)
    this.child.once('exit', (code, signal) => { this.exit = { code, signal } })

    try {
      await waitFor(async () => {
        if (this.exit) throw new Error(`server exited early (code=${this.exit.code} signal=${this.exit.signal})`)
        const res = await fetch(`${this.baseUrl}/api/health`).catch(() => null)
        return res?.ok
      }, { timeoutMs, intervalMs: 300, label: `${this.label} to answer /api/health` })
    } catch (err) {
      const tail = this.logText.split('\n').slice(-25).join('\n')
      await this.stop()
      throw new Error(`${err.message}\n--- last server log lines (secrets redacted) ---\n${tail}`)
    }
    return this
  }

  // Graceful stop (SIGTERM) or hard kill (SIGKILL = a crash: no cleanup code runs in the server).
  async stop(signal = 'SIGTERM') {
    const child = this.child
    if (child && this.exit === null) {
      child.kill(signal)
      await waitFor(() => this.exit !== null, { timeoutMs: 15000, label: `${this.label} to exit` }).catch(() => child.kill('SIGKILL'))
      await waitFor(() => this.exit !== null, { timeoutMs: 5000, label: `${this.label} to exit after SIGKILL` }).catch(() => {})
    }
    if (this.tmpDir) fs.rmSync(this.tmpDir, { recursive: true, force: true })
    this.tmpDir = null
  }

  kill9() { return this.stop('SIGKILL') }
}

// ---------------------------------------------------------------- managed Python services (E2E_START_SERVICES=true)

// Starts server/embedding-service (real sentence-transformers model + real ChromaDB in a TEMP folder, so no existing
// Chroma data is touched) and server/nlp-service (real spaCy pipeline). Requires their Python dependencies.
export class PythonService {
  constructor(cfg, kind) {
    this.cfg = cfg
    this.kind = kind // 'embedding' | 'nlp'
    this.child = null
    this.exit = null
    this.lines = []
    this.chromaDir = null
  }

  get conf() { return this.kind === 'embedding' ? this.cfg.embedding : this.cfg.nlp }
  get logText() { return redact(this.lines.join('\n'), secretsOf(this.cfg)) }
  get alive() { return Boolean(this.child) && this.exit === null }

  async start({ timeoutMs = 240000 } = {}) {
    const port = new URL(this.conf.url).port
    const dir = path.join(SERVER_DIR, `${this.kind}-service`)
    const env = { ...baseEnv(), PYTHONUNBUFFERED: '1' }
    if (this.kind === 'embedding') {
      this.chromaDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'memhub-e2e-chroma-')) // kept across restarts of THIS run
      env.EMBEDDING_SERVICE_TOKEN = this.conf.token
      env.CHROMA_PATH = this.chromaDir
    } else {
      env.NLP_SERVICE_TOKEN = this.conf.token
    }
    this.exit = null
    this.lines = []
    this.child = spawn(this.cfg.python, ['-m', 'uvicorn', 'app:app', '--host', '127.0.0.1', '--port', port], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const onData = (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) this.lines.push(line)
      if (this.lines.length > 1000) this.lines.splice(0, this.lines.length - 1000)
    }
    this.child.stdout.on('data', onData)
    this.child.stderr.on('data', onData)
    this.child.once('exit', (code, signal) => { this.exit = { code, signal } })
    try {
      await waitFor(async () => {
        if (this.exit) throw new Error(`${this.kind} service exited early (code=${this.exit.code})`)
        const res = await fetch(`${this.conf.url}/health`).catch(() => null)
        return res?.ok
      }, { timeoutMs, intervalMs: 500, label: `${this.kind} service to become healthy` })
    } catch (err) {
      const tail = this.logText.split('\n').slice(-15).join('\n')
      await this.stop()
      throw new Error(`${err.message}\n--- last ${this.kind} service log lines ---\n${tail}`)
    }
    return this
  }

  async stop({ removeData = false } = {}) {
    const child = this.child
    if (child && this.exit === null) {
      child.kill('SIGTERM')
      await waitFor(() => this.exit !== null, { timeoutMs: 15000, label: `${this.kind} service to exit` }).catch(() => child.kill('SIGKILL'))
      await waitFor(() => this.exit !== null, { timeoutMs: 5000, label: `${this.kind} exit` }).catch(() => {})
    }
    if (removeData && this.chromaDir) {
      fs.rmSync(this.chromaDir, { recursive: true, force: true }) // only the temp folder THIS run created
      this.chromaDir = null
    }
  }
}

// ---------------------------------------------------------------- INJECTED failure stubs (always labelled in the tests)

// [INJECTED] accepts the TCP connection and the request, then never answers: the client's own timeout must fire.
export async function startBlackholeServer() {
  const sockets = new Set()
  const hits = []
  const server = http.createServer((req) => { hits.push(`${req.method} ${req.url}`); req.resume() /* never respond */ })
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits, // every request the server received (proves the server under test really called the dead endpoint)
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()) }),
  }
}

// [INJECTED] answers every request with the given status/headers/body (e.g. GitHub's rate-limit response).
export async function startFixedResponseServer({ status, headers = {}, body = {} }) {
  const hits = []
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    req.resume()
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
    res.end(JSON.stringify(body))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((r) => server.close(() => r())),
  }
}
