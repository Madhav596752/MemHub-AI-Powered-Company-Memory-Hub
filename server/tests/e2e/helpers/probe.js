// Live prerequisite probes. Each one answers "can this capability REALLY be used right now?" and, when not, returns a
// "BLOCKED: <reason>" string. The tests pass that string to node:test's `skip`, so an unavailable service is reported as
// BLOCKED by the report runner, never as passed.
//
// Probes only READ (a connectivity check, a health call, GET /user ...). They never create or delete anything.
import { staticGateReason } from './e2eConfig.js'
import { SEED_MARKER } from './fixtures.js'

const timed = (ms) => AbortSignal.timeout(ms)

async function dependency(name) {
  try {
    return await import(name)
  } catch {
    return null
  }
}

// Returns { postgres, neo4j, chroma, nlp, github, groq } -> null (usable) | 'BLOCKED: ...'
export const ALL_CAPS = ['postgres', 'neo4j', 'chroma', 'nlp', 'github', 'githubapi', 'groq']

export async function probeCapabilities(parsed, caps = ALL_CAPS) {
  const { cfg } = parsed
  const out = {}
  for (const cap of ALL_CAPS) {
    if (!caps.includes(cap)) { out[cap] = null; continue }
    const staticReason = staticGateReason(parsed, [cap])
    if (staticReason) { out[cap] = staticReason; continue }
    try {
      out[cap] = await PROBES[cap](cfg)
    } catch (err) {
      out[cap] = `BLOCKED: ${cap} probe failed unexpectedly: ${String(err?.message || err).slice(0, 200)}`
    }
  }
  return out
}

// Combine capability results for a group of tests: first reason wins (null = all usable).
export const reasonFor = (probed, needs) => needs.map((n) => probed[n]).find(Boolean) || null

const PROBES = {
  async postgres(cfg) {
    if (!(await dependency('@prisma/client'))) return 'BLOCKED: server dependencies are not installed (@prisma/client missing; run `npm install && npx prisma generate` in server/)'
    const { PrismaClient } = await import('@prisma/client')
    const prisma = new PrismaClient({ datasources: { db: { url: cfg.databaseUrl } }, log: [] })
    try {
      await prisma.$connect()
      const [{ db }] = await prisma.$queryRaw`SELECT current_database() AS db`
      // Second safety check, on the LIVE connection (the URL could point through a pooler/alias).
      if (!/(test|e2e)/i.test(db)) return `BLOCKED: connected database "${db}" does not contain "test" or "e2e"; refusing to use it`
      const [{ t }] = await prisma.$queryRaw`SELECT to_regclass('"GitHubRepository"')::text AS t`
      if (!t) return 'BLOCKED: the E2E database has no GitHub tables (run `DATABASE_URL=<E2E_DATABASE_URL> npx prisma migrate deploy` in server/)'
      return null
    } catch (err) {
      return `BLOCKED: PostgreSQL (E2E_DATABASE_URL) is not reachable: ${String(err?.message || err).split('\n').pop().slice(0, 160)}`
    } finally {
      await prisma.$disconnect().catch(() => {})
    }
  },

  async neo4j(cfg) {
    const mod = await dependency('neo4j-driver')
    if (!mod) return 'BLOCKED: server dependencies are not installed (neo4j-driver missing; run `npm install` in server/)'
    const neo4j = mod.default
    const driver = neo4j.driver(cfg.neo4j.uri, neo4j.auth.basic(cfg.neo4j.username, cfg.neo4j.password), { connectionTimeout: 5000 })
    try {
      await driver.verifyConnectivity({ database: cfg.neo4j.database || undefined })
      return null
    } catch (err) {
      return `BLOCKED: Neo4j (E2E_NEO4J_URI) is not usable: ${err?.code || ''} ${String(err?.message || '').slice(0, 120)}`.trim()
    } finally {
      await driver.close().catch(() => {})
    }
  },

  async chroma(cfg) {
    const health = await fetch(`${cfg.embedding.url}/health`, { signal: timed(8000) }).catch(() => null)
    if (!health?.ok) return `BLOCKED: embedding/ChromaDB service is not reachable at ${cfg.embedding.url}/health (start it, or set E2E_START_SERVICES=true)`
    const body = await health.json().catch(() => null)
    if (body?.vectorStore !== 'chromadb' || body?.distanceMetric !== 'cosine') return 'BLOCKED: the service at E2E_EMBEDDING_SERVICE_URL is not the MemHub embedding service with a cosine ChromaDB collection'
    const auth = await fetch(`${cfg.embedding.url}/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Token': cfg.embedding.token },
      body: JSON.stringify({ companyId: '00000000-0000-0000-0000-000000000000', query: 'probe', topK: 1 }), signal: timed(60000),
    }).catch(() => null)
    if (!auth?.ok) return `BLOCKED: embedding service rejected E2E_EMBEDDING_SERVICE_TOKEN or could not search (HTTP ${auth?.status ?? 'no answer'})`
    return null
  },

  async nlp(cfg) {
    const health = await fetch(`${cfg.nlp.url}/health`, { signal: timed(8000) }).catch(() => null)
    if (!health?.ok) return `BLOCKED: NLP service is not reachable at ${cfg.nlp.url}/health (start it, or set E2E_START_SERVICES=true)`
    const body = await health.json().catch(() => null)
    if (body?.nerMode === 'heuristic-fallback') {
      // The service works, but without spaCy's English model prose extraction is much weaker. Not a block: the
      // GitHub-structured facts do not depend on it. The tests only assert on those (see githubGraphRag.e2e.test.js).
    }
    const auth = await fetch(`${cfg.nlp.url}/extract`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Internal-Token': cfg.nlp.token },
      body: JSON.stringify({ documentId: 'probe', chunks: [{ chunkId: 'probe:0', chunkIndex: 0, text: 'Priya fixed the login issue.' }] }), signal: timed(60000),
    }).catch(() => null)
    if (!auth?.ok) return `BLOCKED: NLP service rejected E2E_NLP_SERVICE_TOKEN or could not extract (HTTP ${auth?.status ?? 'no answer'})`
    return null
  },

  async github(cfg) {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'MemHub-E2E-probe', Authorization: `Bearer ${cfg.github.token}` }
    const user = await fetch(`${cfg.github.apiUrl}/user`, { headers, signal: timed(15000) }).catch(() => null)
    if (!user) return 'BLOCKED: GitHub API is not reachable from this machine'
    if (user.status === 401) return 'BLOCKED: E2E_GITHUB_TOKEN was rejected by GitHub (invalid, expired or revoked)'
    if (!user.ok) return `BLOCKED: GitHub /user answered HTTP ${user.status}`
    const readme = await fetch(`${cfg.github.apiUrl}/repos/${cfg.github.repo}/readme`, { headers, signal: timed(15000) }).catch(() => null)
    if (!readme?.ok) return `BLOCKED: E2E_GITHUB_REPO "${cfg.github.repo}" is not readable with this token (create it with \`npm run e2e:seed -- --create\`)`
    const data = await readme.json().catch(() => null)
    const text = Buffer.from(String(data?.content || '').replace(/\n/g, ''), 'base64').toString('utf8')
    if (!text.includes(SEED_MARKER)) return `BLOCKED: "${cfg.github.repo}" has not been seeded with the E2E fixture (run \`npm run e2e:seed\`)`
    return null
  },

  async githubapi(cfg) {
    // Unauthenticated, free of rate-limit cost: only proves the GitHub API host can be reached from here.
    const res = await fetch(`${cfg.github.apiUrl}/rate_limit`, { headers: { 'User-Agent': 'MemHub-E2E-probe' }, signal: timed(15000) }).catch(() => null)
    return res ? null : 'BLOCKED: GitHub API is not reachable from this machine (no outbound network?)'
  },

  async groq(cfg) {
    // No call is made (it would cost quota); a bad key surfaces in the ask test itself as a real failure.
    return cfg.groqApiKey ? null : 'BLOCKED: E2E_GROQ_API_KEY is not set'
  },
}
