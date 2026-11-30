// The retrieval half of POST /api/ask: vector search (ChromaDB) + knowledge-graph facts (Neo4j), combined into one
// numbered context. This is the code that used to sit inline in routes/ask.js, moved here UNCHANGED so the route and
// the tests run the very same logic (no second retrieval pipeline).
//
// Trust model
//   * ChromaDB and Neo4j are both queried with the caller's companyId.
//   * Neither store is trusted for provenance: every document id they return is looked up in PostgreSQL with
//     companyId = the caller's company. A hit or fact whose document is not found there is dropped before it can
//     reach the prompt or a citation. Names / URLs / metadata of citations come from that PostgreSQL row only.
import { searchChunks } from './vectorStore.js'
import { mergeGraphIntoContext, retrieveGraphFacts } from './graphRetrieval.js'
import { CITATION_SELECT, provenance } from './citations.js'

// -> {
//   context:           numbered items for the prompt: vector excerpts first, then graph-only evidence (kind 'chunk' | 'graph')
//   retrieval:         { vector: { status, chunks }, graph: { status, facts } }
//   provenanceById:    Map(documentId -> verified PostgreSQL provenance)
//   hitCount / validHitCount: vector hits returned / vector hits whose document PostgreSQL confirmed for this company
//   graph:             raw graph retrieval result (status, seeds, facts)
//   scores:            scores of the valid vector hits (for logging)
// }
export async function retrieveHybridContext({ prisma, companyId, question, topK, minScore, maxContextChars, graphConfig }) {
  // 1. Retrieve. The vector database filters by this company itself ...
  const hits = await searchChunks(companyId, question, topK)

  // 2. ... and we check again against PostgreSQL: only chunks whose document exists for THIS
  // company may continue. A chunk from another company (or a deleted document) is dropped
  // here, before anything reaches the LLM prompt or a citation.
  const ids = [...new Set(hits.map((hit) => hit.documentId))]
  const docs = ids.length
    ? await prisma.document.findMany({ where: { id: { in: ids }, companyId }, select: CITATION_SELECT })
    : []
  const names = new Map(docs.map((doc) => [doc.id, doc.originalName]))
  const provenanceById = new Map(docs.map((doc) => [doc.id, provenance(doc)]))
  const validHits = hits.filter((hit) => names.has(hit.documentId))

  // 3. Keep only relevant chunks, best first, within the context budget.
  const context = []
  let usedChars = 0
  for (const hit of validHits) {
    if (hit.score < minScore) continue
    if (context.length > 0 && usedChars + hit.text.length > maxContextChars) break
    usedChars += hit.text.length
    context.push({
      kind: 'chunk',
      ref: context.length + 1, // the number the LLM cites, e.g. [1]
      documentId: hit.documentId,
      documentName: names.get(hit.documentId), // from PostgreSQL, not from the vector metadata
      chunkIndex: hit.chunkIndex,
      text: hit.text,
      startChar: hit.startChar,
      endChar: hit.endChar,
      score: hit.score,
    })
  }

  const scores = validHits.map((h) => h.score)
  console.log(
    `[ask] retrieved=${hits.length} validForCompany=${validHits.length} minScore=${minScore} ` +
      `scores=[${scores.map((s) => s.toFixed(3)).join(', ')}] keptAsContext=${context.length}`
  )

  // 3b. Knowledge graph: facts around the entities of the kept chunks and of the question.
  // It never throws; if Neo4j is down the answer is vector-only and `retrieval` says so.
  const graph = await retrieveGraphFacts({ companyId, question, chunks: context })
  if (graph.status === 'unavailable') {
    console.warn(`[ask] graph retrieval unavailable (${graph.code}) -> vector-only answer`)
  }
  if (graph.facts.length > 0) {
    // Same ownership rule as for chunks: a fact whose document is not this company's PostgreSQL
    // document is dropped before it reaches the prompt or a citation.
    const unknown = [...new Set(graph.facts.map((f) => f.documentId).filter((id) => typeof id === 'string' && !names.has(id)))]
    if (unknown.length) {
      const more = await prisma.document.findMany({ where: { id: { in: unknown }, companyId }, select: CITATION_SELECT })
      for (const doc of more) {
        names.set(doc.id, doc.originalName)
        provenanceById.set(doc.id, provenance(doc))
      }
    }
  }
  const merged = mergeGraphIntoContext(context, graph.facts, names, graphConfig)
  const retrieval = {
    vector: { status: 'ok', chunks: context.length },
    graph: { status: graph.status, facts: merged.factsUsed },
  }
  console.log(`[ask] graph=${graph.status} seeds=${graph.seeds} factsRetrieved=${graph.facts.length} factsUsed=${merged.factsUsed} contextItems=${merged.context.length}`)

  return { context: merged.context, retrieval, provenanceById, hitCount: hits.length, validHitCount: validHits.length, graph, scores }
}
