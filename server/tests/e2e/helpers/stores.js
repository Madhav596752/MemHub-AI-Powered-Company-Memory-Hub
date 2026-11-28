// Direct, read-mostly access to the REAL stores so the tests can verify what the server wrote, independently of the API:
//   PostgreSQL  via a Prisma client bound to E2E_DATABASE_URL
//   Neo4j       via neo4j-driver bound to E2E_NEO4J_*
//   ChromaDB    via the embedding service's own HTTP API (Chroma runs embedded in that service; it has no other door)
//
// Everything is scoped by the companyIds the CURRENT run created. The only deletes in here are cleanupRun() and they
// are keyed by those ids (see "ownership" below).
import { chunkDocument } from '../../../src/utils/chunker.js'
import { staticGateReason } from './e2eConfig.js'

const http = async (url, init = {}) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30000) })
  const body = await res.json().catch(() => null)
  return { status: res.status, ok: res.ok, body }
}

export async function openPrisma(cfg) {
  const { PrismaClient } = await import('@prisma/client')
  const prisma = new PrismaClient({ datasources: { db: { url: cfg.databaseUrl } }, log: [] })
  await prisma.$connect()
  return prisma
}

export async function openNeo4j(cfg) {
  const neo4j = (await import('neo4j-driver')).default
  const driver = neo4j.driver(cfg.neo4j.uri, neo4j.auth.basic(cfg.neo4j.username, cfg.neo4j.password), { connectionTimeout: 8000 })
  await driver.verifyConnectivity({ database: cfg.neo4j.database || undefined })
  const toNative = (v) => (neo4j.isInt(v) ? v.toNumber() : Array.isArray(v) ? v.map(toNative) : v)
  return {
    driver,
    async run(cypher, params = {}) {
      const session = driver.session({ database: cfg.neo4j.database || undefined, defaultAccessMode: neo4j.session.WRITE })
      try {
        const result = await session.run(cypher, params)
        return result.records.map((r) => Object.fromEntries(r.keys.map((k) => [k, toNative(r.get(k))])))
      } finally {
        await session.close()
      }
    },
    close: () => driver.close(),
  }
}

// ---------------------------------------------------------------- ChromaDB (through the real embedding service)

export function chromaClient(cfg) {
  const headers = { 'X-Internal-Token': cfg.embedding.token, 'Content-Type': 'application/json' }
  return {
    health: () => http(`${cfg.embedding.url}/health`),
    search: async (companyId, query, topK = 20) => {
      const r = await http(`${cfg.embedding.url}/search`, { method: 'POST', headers, body: JSON.stringify({ companyId, query, topK }) })
      if (!r.ok) throw new Error(`embedding service /search answered ${r.status}`)
      return r.body.results // [{ text, metadata, distance }]
    },
    // Used only by cleanupRun(), for documents of companies created by this run.
    deleteDocument: (companyId, documentId) =>
      http(`${cfg.embedding.url}/documents/${encodeURIComponent(documentId)}?companyId=${encodeURIComponent(companyId)}`, { method: 'DELETE', headers }),
  }
}

// Every chunk of the document must be findable in ChromaDB by its own exact text, for THIS company.
// -> { expected, found, missing: [chunkIndex], foreign: number }   foreign = hits that belong to another company (must be 0)
export async function verifyDocumentVectors(chroma, doc) {
  const chunks = chunkDocument(doc)
  const missing = []
  let foreign = 0
  for (const chunk of chunks) {
    const hits = await chroma.search(doc.companyId, chunk.text, 20)
    foreign += hits.filter((h) => h.metadata?.companyId !== doc.companyId).length
    const hit = hits.find((h) => h.metadata?.documentId === doc.id && h.metadata?.chunkIndex === chunk.chunkIndex)
    // An exact-text query must find its own chunk essentially at distance 0 (cosine). A loose bound keeps it robust to float noise.
    if (!hit || hit.distance > 0.05 || hit.text !== chunk.text) missing.push(chunk.chunkIndex)
  }
  return { expected: chunks.length, found: chunks.length - missing.length, missing, foreign }
}

// ---------------------------------------------------------------- Neo4j counts for ONE company

export async function neoCounts(neo, companyId) {
  const one = async (cypher) => (await neo.run(cypher, { companyId }))[0]?.n ?? 0
  return {
    documents: await one('MATCH (n:Document {companyId: $companyId}) RETURN count(n) AS n'),
    chunks: await one('MATCH (n:Chunk {companyId: $companyId}) RETURN count(n) AS n'),
    entities: await one('MATCH (n:Entity {companyId: $companyId}) RETURN count(n) AS n'),
    relationships: await one('MATCH (:Entity {companyId: $companyId})-[r]->(:Entity {companyId: $companyId}) WHERE r.companyId = $companyId RETURN count(r) AS n'),
  }
}

// ---------------------------------------------------------------- ownership + cleanup

// A run only ever deletes what it created: the companies registered by the test (ids recorded in `owned`).
// Deleting a Company cascades to its users, documents, GitHub connection/repositories and knowledge-change rows
// (see prisma/schema.prisma). ChromaDB and Neo4j data of those companies is removed through the server's own delete
// endpoints during the tests; cleanupRun() then sweeps anything left, filtered by the same company ids.
export class Ownership {
  constructor() { this.companyIds = new Set() }
  add(companyId) { if (typeof companyId === 'string' && companyId) this.companyIds.add(companyId) }
  has(companyId) { return this.companyIds.has(companyId) }
}

export async function cleanupRun({ owned, prisma, neo, chroma, log = () => {} }) {
  const report = { companies: 0, errors: [] }
  for (const companyId of owned.companyIds) {
    try {
      if (neo) {
        // Neo4j: only nodes whose companyId is one of ours.
        await neo.run('MATCH (n {companyId: $companyId}) DETACH DELETE n', { companyId })
      }
      if (prisma) {
        const docs = await prisma.document.findMany({ where: { companyId }, select: { id: true } })
        for (const doc of docs) {
          // vectors: the embedding service delete endpoint, scoped by company + document
          if (chroma) await chroma.deleteDocument(companyId, doc.id).catch((e) => report.errors.push(`chroma delete ${doc.id}: ${e.message}`))
        }
        await prisma.company.deleteMany({ where: { id: companyId } })
        report.companies += 1
      }
    } catch (err) {
      report.errors.push(`${companyId}: ${err.message}`)
    }
  }
  log(`cleanup: removed ${report.companies} test compan${report.companies === 1 ? 'y' : 'ies'}; errors=${report.errors.length}`)
  return report
}

export { staticGateReason }
