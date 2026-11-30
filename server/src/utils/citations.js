// Verified citation provenance, shared by POST /api/ask and POST /api/search.
//
// Everything here is built ONLY from a PostgreSQL Document row that was fetched with companyId = the caller's
// company. Vector-store metadata and graph properties are never a source for these fields.

// Fields read from PostgreSQL for every document that may be cited. sourceType / sourceUrl / sourceMetadata
// describe where a document came from (GitHub README, issue, PR, commit ...); uploads have source UPLOAD and no URL.
export const CITATION_SELECT = { id: true, originalName: true, source: true, sourceType: true, sourceUrl: true, sourceMetadata: true }

// Only web links may become clickable citations (never javascript: / data: URLs).
export function safeHttpUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null
  } catch {
    return null
  }
}

const METADATA_KEYS = [
  'resourceType', 'repoName', 'owner', 'repository', 'repoUrl', 'filePath', 'issueNumber', 'prNumber',
  'commitSha', 'state', 'labels', 'author', 'originalUrl', 'createdAt', 'updatedAt', 'defaultBranch',
  // meetings
  'meetingTitle', 'meetingDate', 'organizer', 'platform', 'contentKind', 'attendees',
]

// Array-of-strings keys and how many entries are kept (everything else must be a primitive).
const LIST_LIMITS = { labels: 20, attendees: 50 }

// Keeps only known, display-safe metadata keys with primitive values (labels / attendees: array of strings).
export function publicMetadata(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const out = {}
  for (const key of METADATA_KEYS) {
    const value = meta[key]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') out[key] = value
    else if (LIST_LIMITS[key] && Array.isArray(value)) out[key] = value.filter((v) => typeof v === 'string').slice(0, LIST_LIMITS[key])
  }
  return Object.keys(out).length ? out : null
}

// Verified provenance of one cited document, built ONLY from the PostgreSQL row that was fetched with
// companyId = the caller's company (never from vector or graph metadata).
export function provenance(doc) {
  if (!doc) return { source: 'UPLOAD', sourceType: null, sourceUrl: null, sourceMetadata: null }
  return {
    source: doc.source || 'UPLOAD',
    sourceType: doc.sourceType ?? null,
    sourceUrl: safeHttpUrl(doc.sourceUrl),
    sourceMetadata: publicMetadata(doc.sourceMetadata),
  }
}
