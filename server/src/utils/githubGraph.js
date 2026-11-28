// Structured GitHub facts for the EXISTING knowledge graph (no second graph, no second pipeline).
//
// The NLP service reads prose. A GitHub document also states facts as structured header lines that prose
// extraction does not understand ("- Author: @priya") and as closing keywords ("Fixes #7"). This module turns
// exactly those into the same {entities, relationships} shape the NLP service returns, so they go through the
// SAME buildIngestPayload() -> replaceDocumentGraph() path, with the same company scoping and the same
// per-document replacement (re-sync / delete leave no stale facts).
//
// Trust: everything here is derived from the PostgreSQL Document row (sourceMetadata written by githubSync)
// and from the chunk text that is being indexed. Every relationship carries, as evidence, a line that really
// occurs in the chunk, so the fact can be shown next to (and checked against) the original text.
//
// Pure functions, no I/O.

const LINE_MAX = 300
const AUTHOR_CONFIDENCE = 0.6 // below typical NLP confidence: structured hub facts must not crowd out prose facts
const REFERENCE_CONFIDENCE = 0.8
const CLOSING = /\b(?:fix(?:e[sd])?|close[sd]?|resolve[sd]?)\s+#(\d{1,7})\b/gi

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Repository a GitHub document belongs to ("acme/widgets"), from the verified row; null for every other document.
export function repoScopeOf(doc) {
  if (!doc || doc.source !== 'GITHUB' || !isObj(doc.sourceMetadata)) return null
  const repo = doc.sourceMetadata.repoName
  return typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null
}

function itemOf(meta) {
  if (meta.resourceType === 'issue' && Number.isInteger(meta.issueNumber) && meta.issueNumber > 0) {
    return { type: 'ISSUE', text: `Issue #${meta.issueNumber}`, number: meta.issueNumber, kind: 'issue' }
  }
  if (meta.resourceType === 'pull_request' && Number.isInteger(meta.prNumber) && meta.prNumber > 0) {
    return { type: 'ISSUE', text: `PR #${meta.prNumber}`, number: meta.prNumber, kind: 'pr' }
  }
  if (meta.resourceType === 'commit' && typeof meta.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(meta.commitSha)) {
    return { type: 'DOCUMENT', text: `Commit ${meta.commitSha.slice(0, 7).toLowerCase()}`, kind: 'commit' }
  }
  return null
}

// "@priya" / "priya" -> "@priya"; anything that is not a plain GitHub login is not treated as a handle.
function handleOf(value) {
  const login = typeof value === 'string' ? value.trim().replace(/^@/, '') : ''
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login) && login.toLowerCase() !== 'unknown' ? `@${login}` : null
}

// The whole line of `text` that contains `index`, trimmed and bounded.
function lineAround(text, index) {
  const start = text.lastIndexOf('\n', index) + 1
  const endAt = text.indexOf('\n', index)
  return text.slice(start, endAt === -1 ? text.length : endAt).trim().slice(0, LINE_MAX)
}

// doc:    Document row ({ source, sourceMetadata, ... })
// chunks: the chunks that are being sent to NLP and written to the graph ([{ chunkIndex, text }])
// -> [{ chunkIndex, entities, relationships }]  (same shape as nlpClient's validated extractions; ids start with "gh_")
export function githubStructuredExtractions(doc, chunks) {
  if (!repoScopeOf(doc)) return []
  const item = itemOf(doc.sourceMetadata)
  if (!item) return []

  const byChunk = new Map()
  const slot = (chunk) => {
    let ex = byChunk.get(chunk.chunkIndex)
    if (!ex) {
      ex = { chunkIndex: chunk.chunkIndex, entities: [{ id: 'gh_item', text: item.text, type: item.type, normalized: item.text, confidence: 1, startChar: null, endChar: null }], relationships: [], refs: new Set() }
      byChunk.set(chunk.chunkIndex, ex)
    }
    return ex
  }

  // 1. author -CREATED-> the issue / pull request / commit. Evidence: the real "Author:" line of the document.
  const author = handleOf(doc.sourceMetadata.author)
  if (author) {
    for (const chunk of chunks) {
      const m = /^- Author: .*$/m.exec(chunk.text)
      if (!m) continue
      const ex = slot(chunk)
      ex.entities.push({ id: 'gh_author', text: author, type: 'PERSON', normalized: author, confidence: 1, startChar: null, endChar: null })
      ex.relationships.push({ source: 'gh_author', target: 'gh_item', type: 'CREATED', confidence: AUTHOR_CONFIDENCE, evidence: m[0].trim().slice(0, LINE_MAX), trigger: 'github_metadata' })
      break // the header (and so the author line) exists once
    }
  }

  // 2. pull request / commit -RESOLVED-> Issue #N for "Fixes #N" / "Closes #N" / "Resolves #N".
  if (item.kind === 'pr' || item.kind === 'commit') {
    for (const chunk of chunks) {
      for (const m of chunk.text.matchAll(CLOSING)) {
        const number = Number.parseInt(m[1], 10)
        if (!(number > 0)) continue
        const ex = slot(chunk)
        if (ex.refs.has(number)) continue
        ex.refs.add(number)
        const text = `Issue #${number}`
        ex.entities.push({ id: `gh_ref_${number}`, text, type: 'ISSUE', normalized: text, confidence: 1, startChar: null, endChar: null })
        ex.relationships.push({ source: 'gh_item', target: `gh_ref_${number}`, type: 'RESOLVED', confidence: REFERENCE_CONFIDENCE, evidence: lineAround(chunk.text, m.index), trigger: 'github_closing_keyword' })
      }
    }
  }

  // A chunk only gets an extraction if it has a relationship: the item entity alone would add nothing but noise.
  return [...byChunk.values()]
    .filter((ex) => ex.relationships.length > 0)
    .map(({ chunkIndex, entities, relationships }) => ({ chunkIndex, entities, relationships }))
}

// Adds the structured extractions to the NLP extractions of the same chunks (ids cannot collide: "gh_" prefix).
export function mergeStructuredExtractions(nlpExtractions, structured) {
  if (!structured.length) return nlpExtractions
  const out = nlpExtractions.map((ex) => ({ ...ex, entities: [...ex.entities], relationships: [...ex.relationships] }))
  for (const s of structured) {
    const target = out.find((ex) => ex.chunkIndex === s.chunkIndex)
    if (target) {
      // Structured entities first: when NLP found the same thing ("Pull Request #12") the canonical GitHub name ("PR #12")
      // is the one that is stored and displayed.
      target.entities.unshift(...s.entities)
      target.relationships.push(...s.relationships)
    }
    // A chunk the NLP step did not answer for is never invented here: ingestion requires every chunk to be processed.
  }
  return out
}
