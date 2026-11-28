// In-memory stand-in for the Neo4j statements graphStore.js runs, for tests that need the graph to actually
// STORE what was written and ANSWER what retrieval asks (fakeNeo4j.js only records statements).
//
// It recognises the statements by their text and applies the same company rule the Cypher has: every write is
// stored under $companyId and every read only sees rows of $companyId. It does not interpret Cypher, so what it
// proves is that the JS code passes the right company, uids, types and evidence - the Cypher itself is covered by
// graphStore.integration.test.js against a live Neo4j.
import { makeFakeDriver } from './fakeNeo4j.js'

const num = (v) => (typeof v === 'number' ? v : typeof v?.toNumber === 'function' ? v.toNumber() : Number(v)) // neo4j.int() values

export function makeFakeGraphDb() {
  const db = { entities: new Map(), chunks: new Map(), mentions: [], edges: [], documents: new Map(), leakAcrossCompanies: false }
  const visible = (params, row) => db.leakAcrossCompanies || row.companyId === params.companyId

  const handler = (cypher, p) => {
    if (cypher.includes('collect(DISTINCT e.uid)')) {
      const chunkUids = new Set([...db.chunks.values()].filter((c) => c.companyId === p.companyId && c.documentId === p.documentId).map((c) => c.uid))
      const uids = [...new Set(db.mentions.filter((m) => m.companyId === p.companyId && chunkUids.has(m.chunkUid)).map((m) => m.entityUid))]
      return [{ uids }]
    }
    if (cypher.includes('DELETE r') && cypher.includes('r.documentId = $documentId')) {
      db.edges = db.edges.filter((e) => !(e.companyId === p.companyId && e.documentId === p.documentId))
      return []
    }
    if (cypher.includes('DETACH DELETE c')) {
      const gone = new Set([...db.chunks.values()].filter((c) => c.companyId === p.companyId && c.documentId === p.documentId).map((c) => c.uid))
      for (const uid of gone) db.chunks.delete(uid)
      db.mentions = db.mentions.filter((m) => !gone.has(m.chunkUid))
      return []
    }
    if (cypher.includes('DETACH DELETE d')) { db.documents.delete(p.docUid); return [] }
    if (cypher.includes('DETACH DELETE e')) {
      for (const uid of p.uids) {
        const stillMentioned = db.mentions.some((m) => m.entityUid === uid)
        if (!stillMentioned) db.entities.delete(uid)
      }
      return []
    }
    if (cypher.includes('MERGE (d:Document')) { db.documents.set(p.docUid, { companyId: p.companyId, documentId: p.documentId, name: p.name }); return [] }
    if (cypher.includes('MERGE (c:Chunk')) {
      for (const ch of p.chunks) db.chunks.set(ch.uid, { companyId: p.companyId, documentId: p.documentId, ...ch })
      return []
    }
    if (cypher.includes('MERGE (e:Entity')) {
      for (const ent of p.entities) db.entities.set(ent.uid, { companyId: p.companyId, ...ent })
      return []
    }
    if (cypher.includes('MERGE (c)-[r:MENTIONS]->(e)')) {
      for (const m of p.mentions) {
        db.mentions = db.mentions.filter((x) => !(x.chunkUid === m.chunkUid && x.entityUid === m.entityUid))
        db.mentions.push({ companyId: p.companyId, documentId: p.documentId, ...m })
      }
      return []
    }
    const rel = /MERGE \(s\)-\[r:`(\w+)` \{relId/.exec(cypher)
    if (rel) {
      for (const r of p.rels) {
        db.edges = db.edges.filter((e) => e.relId !== r.relId)
        db.edges.push({ companyId: p.companyId, documentId: p.documentId, type: rel[1], ...r })
      }
      return []
    }
    if (cypher.includes('UNWIND $chunkUids')) {
      const want = new Set(p.chunkUids)
      const uids = new Set(db.mentions.filter((m) => visible(p, m) && want.has(m.chunkUid)).map((m) => m.entityUid))
      return [...uids].filter((uid) => visible(p, db.entities.get(uid) ?? {})).slice(0, num(p.seedLimit)).map((uid) => ({ uid }))
    }
    if (cypher.includes('e.normalizedKey IN $keys')) {
      return [...db.entities.values()].filter((e) => visible(p, e) && p.keys.includes(e.key)).slice(0, num(p.seedLimit)).map((e) => ({ uid: e.uid }))
    }
    if (cypher.includes('RETURN r.relId AS relId')) {
      const seeds = new Set(p.seedUids)
      const rows = []
      for (const e of db.edges) {
        if (!visible(p, e) || !p.relTypes.includes(e.type)) continue
        const a = db.entities.get(e.sourceUid)
        const b = db.entities.get(e.targetUid)
        if (!a || !b || !visible(p, a) || !visible(p, b)) continue
        for (const end of [e.sourceUid, e.targetUid]) {
          if (!seeds.has(end)) continue
          rows.push({
            relId: e.relId, rel: e.type, fromUid: a.uid, fromName: a.name, fromType: a.type, toUid: b.uid, toName: b.name, toType: b.type,
            evidence: e.evidence, documentId: e.documentId, chunkIndex: e.chunkIndex, confidence: e.confidence,
          })
        }
      }
      return rows.sort((x, y) => (y.confidence ?? 0) - (x.confidence ?? 0)).slice(0, num(p.factLimit))
    }
    return []
  }

  const driver = makeFakeDriver(handler)
  return { db, driver }
}
