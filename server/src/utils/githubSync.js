// GitHub repository synchronization and normalization into MemHub's existing ingestion pipeline:
//   GitHub REST API -> normalize text + source metadata -> PostgreSQL Document -> chunk + embed (ChromaDB)
//   -> NLP + Neo4j Knowledge Graph -> beginKnowledgeChange() / settle() cache invalidation.
//
// Idempotent: repeated syncs update existing Document rows (keyed by companyId + source + externalId)
// and reuse indexDocument() / processDocumentGraph(), which atomically replace chunks and graph facts.
import path from 'node:path'
import prisma from '../prisma.js'
import { cleanText } from './textExtractor.js'
import { indexDocument, deleteDocumentChunks } from './vectorStore.js'
import { processDocumentGraph } from './graphIngest.js'
import { deleteDocumentGraph } from './graphStore.js'
import {
  beginKnowledgeChange,
  graphResultEffect,
  graphWriteEffect,
  vectorDeleteEffect,
  vectorWriteEffect,
} from './knowledgeVersion.js'
import { decryptToken, TokenCryptoError } from './tokenCrypto.js'
import {
  GitHubApiError,
  getBlobText,
  getReadme,
  getRepoTree,
  getRepository,
  listIssueComments,
  listPullReviewComments,
  listRepoCommits,
  listRepoIssues,
  listRepoPullRequests,
  probeIssue,
} from './githubClient.js'

const EXCLUDED_DIRS = [
  'node_modules/', '.git/', 'vendor/', 'dist/', 'build/', 'coverage/',
  '.venv/', 'venv/', '__pycache__/', '.next/', '.nuxt/',
]
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst'])

function readLimit(name, fallback, min, max) {
  const v = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback
}

export function syncLimits() {
  return {
    maxDocs: readLimit('GITHUB_MAX_DOCS', 60, 1, 500),
    maxIssues: readLimit('GITHUB_MAX_ISSUES', 50, 1, 500),
    maxPrs: readLimit('GITHUB_MAX_PRS', 50, 1, 500),
    maxCommits: readLimit('GITHUB_MAX_COMMITS', 50, 1, 500),
    maxDocBytes: readLimit('GITHUB_MAX_DOC_BYTES', 512 * 1024, 1024, 5 * 1024 * 1024),
    // Most stored issues / pull requests looked up per sync to find ones deleted on GitHub (0 = detection off).
    maxDeleteChecks: readLimit('GITHUB_MAX_DELETE_CHECKS', 100, 0, 1000),
  }
}

export function isSupportedDocPath(filePath, size = 1, maxDocBytes = 512 * 1024) {
  if (typeof filePath !== 'string' || !filePath) return false
  if (typeof size === 'number' && (size <= 0 || size > maxDocBytes)) return false

  const normalized = filePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const lower = normalized.toLowerCase()
  if (EXCLUDED_DIRS.some((dir) => lower.startsWith(dir) || lower.includes(`/${dir}`))) {
    return false
  }

  const base = path.posix.basename(lower)
  const ext = path.posix.extname(lower)

  if (/^readme(\.(md|mdx|txt|rst))?$/.test(base)) return true
  if (DOC_EXTENSIONS.has(ext)) return true
  if (ext === '.txt') {
    // Allow root txt docs (e.g. CHANGELOG.txt) or anything under docs/
    return !lower.includes('/') || /^(docs?|documentation)\//.test(lower)
  }
  return false
}

function docPriority(filePath) {
  const lower = filePath.toLowerCase()
  const base = path.posix.basename(lower)
  if (!lower.includes('/') && base.startsWith('readme')) return 0
  if (!lower.includes('/')) return 1
  if (/^(docs?|documentation)\//.test(lower)) return 2
  return 3
}

function encodeGitHubPath(filePath) {
  return String(filePath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

// ---------- normalizers (GitHub resource -> Document input) ----------

export function normalizeRepoInfo(repoData, repoDb) {
  const lines = [
    `# Repository Overview: ${repoData.fullName}`,
    '',
    `- Repository: ${repoData.fullName}`,
    `- Owner: ${repoData.owner}`,
    `- Name: ${repoData.name}`,
    `- Default Branch: ${repoData.defaultBranch}`,
    `- Visibility: ${repoData.isPrivate ? 'Private' : 'Public'}`,
    `- URL: ${repoData.repoUrl}`,
    repoData.updatedAt ? `- Last Updated: ${repoData.updatedAt}` : null,
    '',
    '## Description',
    repoData.description ? repoData.description : 'No description provided.',
  ].filter((l) => l !== null)

  const extractedText = cleanText(lines.join('\n'))
  return {
    externalId: `github:${repoDb.id}:overview`,
    sourceType: 'repo_info',
    sourceUrl: repoData.repoUrl,
    originalName: `${repoData.fullName} — Repository Overview`.slice(0, 200),
    fileName: 'repository-overview.md',
    mimeType: 'text/markdown',
    extractedText,
    sourceMetadata: {
      resourceType: 'repo_info',
      repoName: repoData.fullName,
      owner: repoData.owner,
      repository: repoData.name,
      repoUrl: repoData.repoUrl,
      defaultBranch: repoData.defaultBranch,
      originalUrl: repoData.repoUrl,
      updatedAt: repoData.updatedAt || new Date().toISOString(),
    },
  }
}

export function normalizeDocFile(repoDb, filePath, rawContent, htmlUrl = null, updatedAt = null) {
  const base = path.posix.basename(filePath)
  const isReadme = /^readme(\.|$)/i.test(base)
  const url = htmlUrl || `${repoDb.repoUrl}/blob/${encodeURIComponent(repoDb.defaultBranch)}/${encodeGitHubPath(filePath)}`
  const header = [
    `Repository: ${repoDb.fullName}`,
    `Document: ${filePath}`,
    `Branch: ${repoDb.defaultBranch}`,
    `URL: ${url}`,
    '',
  ].join('\n')
  const cleanedBody = cleanText(rawContent)
  if (!cleanedBody) return null

  const ext = path.posix.extname(filePath).toLowerCase()
  return {
    externalId: `github:${repoDb.id}:doc:${filePath}`,
    sourceType: isReadme ? 'readme' : 'doc',
    sourceUrl: url,
    originalName: `${repoDb.fullName} — ${filePath}`.slice(0, 200),
    fileName: base || 'README.md',
    mimeType: ext === '.txt' ? 'text/plain' : 'text/markdown',
    extractedText: cleanText(`${header}\n${cleanedBody}`),
    sourceMetadata: {
      resourceType: isReadme ? 'readme' : 'doc',
      repoName: repoDb.fullName,
      owner: repoDb.owner,
      repository: repoDb.name,
      repoUrl: repoDb.repoUrl,
      filePath,
      originalUrl: url,
      updatedAt: updatedAt || new Date().toISOString(),
    },
  }
}

function formatCommentsSection(comments) {
  if (!Array.isArray(comments) || comments.length === 0) return ''
  const sorted = [...comments].sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0))
  const parts = sorted
    .filter((c) => c?.body && String(c.body).trim())
    .map((c) => {
      const author = c.user?.login || 'unknown'
      const when = c.created_at || ''
      const location = c.path ? ` (on ${c.path})` : ''
      return `### Comment by @${author}${location} (${when})\n${String(c.body).trim()}`
    })
  return parts.length ? `\n\n## Comments\n\n${parts.join('\n\n')}` : ''
}

export function normalizeIssue(repoDb, issue, comments = []) {
  const labels = Array.isArray(issue.labels)
    ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
    : []
  const author = issue.user?.login || 'unknown'
  const header = [
    `# Issue #${issue.number}: ${issue.title || 'Untitled'}`,
    '',
    `- Repository: ${repoDb.fullName}`,
    `- State: ${issue.state || 'open'}`,
    `- Author: @${author}`,
    `- Labels: ${labels.length ? labels.join(', ') : 'none'}`,
    `- Created: ${issue.created_at || ''}`,
    `- Updated: ${issue.updated_at || ''}`,
    `- URL: ${issue.html_url}`,
    '',
    '## Description',
    issue.body ? String(issue.body).trim() : 'No description provided.',
  ].join('\n')

  const extractedText = cleanText(`${header}${formatCommentsSection(comments)}`)
  return {
    externalId: `github:${repoDb.id}:issue:${issue.number}`,
    sourceType: 'issue',
    sourceUrl: issue.html_url,
    originalName: `${repoDb.fullName} Issue #${issue.number}: ${issue.title || 'Untitled'}`.slice(0, 200),
    fileName: `issue-${issue.number}.md`,
    mimeType: 'text/markdown',
    extractedText,
    sourceMetadata: {
      resourceType: 'issue',
      repoName: repoDb.fullName,
      owner: repoDb.owner,
      repository: repoDb.name,
      repoUrl: repoDb.repoUrl,
      issueNumber: issue.number,
      state: issue.state || 'open',
      labels,
      author,
      originalUrl: issue.html_url,
      createdAt: issue.created_at || null,
      updatedAt: issue.updated_at || null,
    },
  }
}

export function normalizePullRequest(repoDb, pr, comments = []) {
  const author = pr.user?.login || 'unknown'
  const state = pr.merged_at ? 'merged' : (pr.state || 'open')
  const labels = Array.isArray(pr.labels)
    ? pr.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
    : []
  const branchInfo = pr.head?.ref && pr.base?.ref ? `${pr.head.ref} -> ${pr.base.ref}` : ''

  const header = [
    `# Pull Request #${pr.number}: ${pr.title || 'Untitled'}`,
    '',
    `- Repository: ${repoDb.fullName}`,
    `- State: ${state}`,
    `- Author: @${author}`,
    branchInfo ? `- Branches: ${branchInfo}` : null,
    `- Labels: ${labels.length ? labels.join(', ') : 'none'}`,
    `- Created: ${pr.created_at || ''}`,
    `- Updated: ${pr.updated_at || ''}`,
    pr.merged_at ? `- Merged: ${pr.merged_at}` : null,
    `- URL: ${pr.html_url}`,
    '',
    '## Description',
    pr.body ? String(pr.body).trim() : 'No description provided.',
  ].filter((l) => l !== null).join('\n')

  const extractedText = cleanText(`${header}${formatCommentsSection(comments)}`)
  return {
    externalId: `github:${repoDb.id}:pr:${pr.number}`,
    sourceType: 'pull_request',
    sourceUrl: pr.html_url,
    originalName: `${repoDb.fullName} PR #${pr.number}: ${pr.title || 'Untitled'}`.slice(0, 200),
    fileName: `pr-${pr.number}.md`,
    mimeType: 'text/markdown',
    extractedText,
    sourceMetadata: {
      resourceType: 'pull_request',
      repoName: repoDb.fullName,
      owner: repoDb.owner,
      repository: repoDb.name,
      repoUrl: repoDb.repoUrl,
      prNumber: pr.number,
      state,
      labels,
      author,
      originalUrl: pr.html_url,
      createdAt: pr.created_at || null,
      updatedAt: pr.updated_at || null,
    },
  }
}

export function normalizeCommit(repoDb, commit) {
  const sha = commit.sha || ''
  const shortSha = sha.slice(0, 7)
  const message = String(commit.commit?.message || '').trim()
  const titleLine = message.split('\n')[0] || shortSha
  const authorName = commit.commit?.author?.name || commit.author?.login || 'unknown'
  const authorLogin = commit.author?.login ? `@${commit.author.login}` : authorName
  const timestamp = commit.commit?.author?.date || commit.commit?.committer?.date || null
  const url = commit.html_url || `${repoDb.repoUrl}/commit/${sha}`

  const text = [
    `# Commit ${shortSha}: ${titleLine}`,
    '',
    `- Repository: ${repoDb.fullName}`,
    `- Commit SHA: ${sha}`,
    `- Author: ${authorName}${commit.author?.login ? ` (${authorLogin})` : ''}`,
    timestamp ? `- Timestamp: ${timestamp}` : null,
    `- URL: ${url}`,
    '',
    '## Message',
    message || '(empty commit message)',
  ].filter((l) => l !== null).join('\n')

  return {
    externalId: `github:${repoDb.id}:commit:${sha}`,
    sourceType: 'commit',
    sourceUrl: url,
    originalName: `${repoDb.fullName} Commit ${shortSha}: ${titleLine}`.slice(0, 200),
    fileName: `commit-${shortSha}.md`,
    mimeType: 'text/markdown',
    extractedText: cleanText(text),
    sourceMetadata: {
      resourceType: 'commit',
      repoName: repoDb.fullName,
      owner: repoDb.owner,
      repository: repoDb.name,
      repoUrl: repoDb.repoUrl,
      commitSha: sha,
      author: authorLogin,
      originalUrl: url,
      updatedAt: timestamp,
    },
  }
}

// ---------- ingestion into PostgreSQL + ChromaDB + Neo4j ----------

// Vector indexing + graph processing of one stored Document. Both are idempotent REPLACEMENTS (indexDocument
// swaps all chunks of the document, processDocumentGraph swaps all graph facts of the document), so running this
// again for the same document never duplicates chunks or graph records.
// Returns { vectorOk, graphOk }. A failure is counted in stats and reported, never swallowed silently.
async function indexAndGraph(doc, change, stats) {
  let vectorOk = true
  try {
    await change.step(() => indexDocument(doc), { onError: vectorWriteEffect })
    stats.indexed += 1
  } catch (err) {
    vectorOk = false
    stats.indexingFailed += 1
    console.error(`[github-sync] vector indexing failed for document=${doc.id}:`, err?.code || err?.message)
  }

  let graphOk = true
  const graph = await processDocumentGraph(doc)
  change.record(graphResultEffect(graph))
  if (graph?.status === 'processed') stats.graphProcessed += 1
  else if (graph?.status === 'failed') {
    graphOk = false
    stats.graphFailed += 1
  }
  // 'skipped' = knowledge graph not configured: not a failure, but also not counted as processed.
  return { vectorOk, graphOk }
}

async function upsertAndIngestDocument({ companyId, repoId, triggeredByUserId, item, change, stats, failedIds, repairIds }) {
  if (!item || !item.extractedText) return null

  const fileSize = Buffer.byteLength(item.extractedText, 'utf8')
  const existing = await prisma.document.findFirst({
    where: { companyId, source: 'GITHUB', externalId: item.externalId },
    include: { graphIngestion: { select: { status: true } } },
  })

  if (
    existing &&
    existing.extractedText === item.extractedText &&
    existing.originalName === item.originalName &&
    existing.sourceUrl === item.sourceUrl
  ) {
    // Content unchanged. Only re-run indexing when an earlier sync failed to index it or its graph processing failed.
    const needsRepair = repairIds.has(item.externalId) || existing.graphIngestion?.status === 'failed'
    if (!needsRepair) {
      stats.skippedUnchanged += 1
      return existing
    }
    stats.repaired += 1
    change.record('changed')
    const r = await indexAndGraph(existing, change, stats)
    if (!r.vectorOk || !r.graphOk) failedIds.add(item.externalId)
    return existing
  }

  const fields = {
    originalName: item.originalName,
    fileName: item.fileName,
    mimeType: item.mimeType,
    fileSize,
    sourceType: item.sourceType,
    sourceUrl: item.sourceUrl,
    sourceMetadata: item.sourceMetadata,
    githubRepositoryId: repoId,
    extractedText: item.extractedText,
  }

  let doc = null
  if (existing) {
    doc = await prisma.document.update({ where: { id: existing.id }, data: fields })
    stats.updated += 1
  } else {
    try {
      doc = await prisma.document.create({
        data: {
          companyId,
          uploadedBy: triggeredByUserId || null,
          source: 'GITHUB',
          externalId: item.externalId,
          cloudinaryUrl: null,
          cloudinaryPublicId: null,
          ...fields,
        },
      })
      stats.created += 1
    } catch (err) {
      // Unique (companyId, source, externalId): a concurrent writer created it first. Update instead of duplicating.
      if (err?.code !== 'P2002') throw err
      const raced = await prisma.document.findFirst({ where: { companyId, source: 'GITHUB', externalId: item.externalId } })
      if (!raced) throw err
      doc = await prisma.document.update({ where: { id: raced.id }, data: fields })
      stats.updated += 1
    }
  }
  change.record('changed')

  const r = await indexAndGraph(doc, change, stats)
  if (!r.vectorOk || !r.graphOk) failedIds.add(item.externalId)
  return doc
}

// Removes documents of ONE repository by externalId: vectors, graph and the PostgreSQL row, in that order.
// A document whose vector/graph cleanup failed keeps its row (so the removal is retried by the next sync)
// and is reported in `failed`. companyId is part of every query.
export async function removeRepositoryDocumentsByExternalId(companyId, repoId, externalIds, change) {
  const removed = []
  const failed = []
  if (!externalIds.length) return { removed, failed }
  const docs = await prisma.document.findMany({
    where: { companyId, source: 'GITHUB', githubRepositoryId: repoId, externalId: { in: externalIds } },
    select: { id: true, externalId: true },
  })
  for (const doc of docs) {
    try {
      await change.step(() => deleteDocumentChunks(companyId, doc.id), { onError: vectorDeleteEffect })
      await change.step(() => deleteDocumentGraph(companyId, doc.id), {
        onError: graphWriteEffect,
        onSuccess: (r) => (r?.skipped ? 'none' : 'changed'),
      })
      await change.step(() => prisma.document.deleteMany({ where: { id: doc.id, companyId } }), { onError: () => 'none' })
      removed.push(doc.externalId)
    } catch (err) {
      console.error(`[github-sync] could not remove document=${doc.id}:`, err?.code || err?.message)
      failed.push(doc.externalId)
    }
  }
  // Externals that no longer have a row at all are already gone: treat as removed.
  const found = new Set(docs.map((d) => d.externalId))
  for (const id of externalIds) if (!found.has(id)) removed.push(id)
  return { removed, failed }
}

// Removes documents whose GitHub resource is confirmed deleted (see detectDeletedResources). Unlike
// removeRepositoryDocumentsByExternalId (documentation files: row last, kept while cleanup fails) the PostgreSQL row goes FIRST:
// every answer, search and graph read only trusts vectors / graph facts whose Document row exists for the company, so the deleted
// resource is hidden everywhere immediately, even when ChromaDB or Neo4j cannot be reached right now. The vectors and graph facts
// are then removed one document at a time; a document whose cleanup failed is returned in `failed` and must be retried (the sync
// keeps its id in the cursor as pendingCleanup). Every query and store call carries companyId.
export async function removeDeletedDocuments(companyId, repoId, docIds, change) {
  const removed = []
  const failed = []
  if (!docIds.length) return { removed, failed }

  await change.step(
    () => prisma.document.deleteMany({ where: { companyId, source: 'GITHUB', githubRepositoryId: repoId, id: { in: docIds } } }),
    { onError: () => 'none', onSuccess: (r) => (r?.count ? 'changed' : 'none') }
  )
  for (const id of docIds) {
    try {
      await change.step(() => deleteDocumentChunks(companyId, id), { onError: vectorDeleteEffect })
      await change.step(() => deleteDocumentGraph(companyId, id), {
        onError: graphWriteEffect,
        onSuccess: (r) => (r?.skipped ? 'none' : 'changed'),
      })
      removed.push(id)
    } catch (err) {
      console.error(`[github-sync] cleanup of deleted document=${id} failed (already hidden, will be retried):`, err?.code || err?.message)
      failed.push(id)
    }
  }
  return { removed, failed }
}

// Deletes all MemHub documents (vectors, graph, DB rows) belonging to one GitHub repository.
export async function purgeRepositoryDocuments(companyId, repoId) {
  const docs = await prisma.document.findMany({
    where: { companyId, githubRepositoryId: repoId },
    select: { id: true },
  })
  if (docs.length === 0) return { deleted: 0 }

  const change = await beginKnowledgeChange(prisma, companyId, 'github-repo-delete')
  try {
    for (const doc of docs) {
      await change.step(() => deleteDocumentChunks(companyId, doc.id), { onError: vectorDeleteEffect })
      await change.step(() => deleteDocumentGraph(companyId, doc.id), {
        onError: graphWriteEffect,
        onSuccess: (r) => (r?.skipped ? 'none' : 'changed'),
      })
    }
    await change.step(
      () => prisma.document.deleteMany({ where: { companyId, githubRepositoryId: repoId } }),
      { onError: () => 'none' }
    )
  } finally {
    await change.settle()
  }
  return { deleted: docs.length }
}

function safeSyncErrorMessage(err) {
  if (err instanceof GitHubApiError || err instanceof TokenCryptoError) return err.message
  return 'Repository synchronization failed. Please check the connection and try again.'
}

// ---------- synchronization orchestrator ----------

const activeSyncs = new Map() // repoId -> Promise

export function waitForSync(repoId) {
  return activeSyncs.get(repoId) || null
}

async function fetchDocumentationItems(token, repoData, repoDb, prevCursor, limits) {
  const items = []
  const prevShas = (prevCursor && typeof prevCursor.docBlobShas === 'object' && prevCursor.docBlobShas) || {}
  const nextShas = { ...prevShas }
  let treeTruncated = false
  let treeComplete = false // true only when the FULL file tree was read: only then may missing files be treated as deleted
  const removedPaths = []

  try {
    const treeResult = await getRepoTree(token, repoData.owner, repoData.name, repoData.defaultBranch)
    treeTruncated = treeResult.truncated
    treeComplete = !treeResult.truncated
    const candidates = treeResult.tree
      .filter((entry) => entry?.type === 'blob' && isSupportedDocPath(entry.path, entry.size, limits.maxDocBytes))
      .sort((a, b) => docPriority(a.path) - docPriority(b.path) || a.path.localeCompare(b.path))
      .slice(0, limits.maxDocs)

    if (treeComplete) {
      // Files that were imported before but are no longer in the tree (deleted, renamed, moved out of the
      // supported set, or no longer within the import limit) are removed from MemHub too.
      const current = new Set(candidates.map((c) => c.path))
      for (const p of Object.keys(prevShas)) {
        if (!current.has(p)) removedPaths.push(p)
      }
    }

    for (const entry of candidates) {
      if (prevShas[entry.path] && prevShas[entry.path] === entry.sha) {
        // Blob unchanged since last sync; preserve SHA and skip re-downloading.
        continue
      }
      const rawText = await getBlobText(token, repoData.owner, repoData.name, entry.sha)
      const normalized = normalizeDocFile(repoDb, entry.path, rawText, null, repoData.pushedAt || repoData.updatedAt)
      if (normalized) {
        items.push(normalized)
        nextShas[entry.path] = entry.sha
      }
    }
  } catch (err) {
    removedPaths.length = 0 // a half-read tree is never a basis for deleting anything
    treeComplete = false
    // Empty repos or restricted trees can still fall back to /readme (unless auth/rate limit failed).
    if (err instanceof GitHubApiError && (err.code === 'GITHUB_AUTH_FAILED' || err.code === 'GITHUB_RATE_LIMITED')) {
      throw err
    }
    try {
      const readme = await getReadme(token, repoData.owner, repoData.name, repoData.defaultBranch)
      if (readme && (!prevShas[readme.path] || prevShas[readme.path] !== readme.sha)) {
        const normalized = normalizeDocFile(repoDb, readme.path, readme.text, readme.htmlUrl, repoData.pushedAt || repoData.updatedAt)
        if (normalized) {
          items.push(normalized)
          if (readme.sha) nextShas[readme.path] = readme.sha
        }
      }
    } catch (readmeErr) {
      if (readmeErr instanceof GitHubApiError && readmeErr.code !== 'GITHUB_NOT_FOUND') {
        throw readmeErr
      }
    }
  }

  return { items, nextShas, treeTruncated, treeComplete, removedPaths }
}

const RESOURCE_NUMBER_RE = /^github:[^:]+:(?:issue|pr):(\d+)$/

// Finds stored issues / pull requests that GitHub reports as deleted (410 Gone, see probeIssue()). Returns what it learned and
// never throws: any problem means "could not check", never "deleted".
//   * Only documents of THIS repository and company are candidates; resources fetched in this very sync obviously exist.
//   * At most maxDeleteChecks lookups per sync. The documents are walked in externalId order starting after the last one checked
//     (cursor.deleteCheckAfter), so with more stored documents than the budget every one is still reached over several syncs.
//   * Not run at all when the Issues feature is off (every number answers 410 then) or when detection is switched off.
//   * Commits are deliberately NOT checked: GitHub never deletes a commit, a force-push only makes it unreachable from the branch
//     while it stays addressable by SHA, so there is no reliable "deleted" signal.
async function detectDeletedResources({ token, repoData, companyId, repoId, freshIds, prevCursor, limits }) {
  const result = { deleted: [], checked: 0, incomplete: false, skipped: null, nextAfter: null }
  if (limits.maxDeleteChecks === 0) return { ...result, skipped: 'disabled' }
  if (repoData.hasIssues === false) return { ...result, skipped: 'issues_disabled' }

  try {
    const rows = await prisma.document.findMany({
      where: { companyId, source: 'GITHUB', githubRepositoryId: repoId, sourceType: { in: ['issue', 'pull_request'] } },
      select: { id: true, externalId: true },
    })
    const sorted = rows
      .filter((r) => RESOURCE_NUMBER_RE.test(r.externalId) && !freshIds.has(r.externalId))
      .sort((a, b) => (a.externalId < b.externalId ? -1 : a.externalId > b.externalId ? 1 : 0))
    if (sorted.length === 0) return result

    const after = typeof prevCursor.deleteCheckAfter === 'string' ? prevCursor.deleteCheckAfter : ''
    let start = sorted.findIndex((r) => r.externalId > after)
    if (start === -1) start = 0 // everything after the last one was checked: wrap around
    const count = Math.min(sorted.length, limits.maxDeleteChecks)

    let lastBeat = Date.now()
    for (let i = 0; i < count; i += 1) {
      const row = sorted[(start + i) % sorted.length]
      const number = Number.parseInt(row.externalId.match(RESOURCE_NUMBER_RE)[1], 10)
      const verdict = await probeIssue(token, repoData.owner, repoData.name, number)
      result.checked += 1
      result.nextAfter = row.externalId
      if (verdict === 'deleted') result.deleted.push({ id: row.id, externalId: row.externalId })
      if (Date.now() - lastBeat > HEARTBEAT_MS) {
        lastBeat = Date.now()
        await touchSync(companyId, repoId)
      }
    }
  } catch (err) {
    // Rate limit, 5xx, network ... Whatever was confirmed before this point stays confirmed; the rest is checked next sync.
    result.incomplete = true
    console.error('[github-sync] deletion check stopped early:', err?.code || err?.message)
  }
  return result
}

export async function runRepositorySync({ companyId, repoId, triggeredByUserId = null }) {
  const repoDb = await prisma.gitHubRepository.findFirst({
    where: { id: repoId, companyId },
  })
  if (!repoDb) return null

  let change = null
  try {
    const connection = await prisma.gitHubConnection.findUnique({
      where: { companyId },
      select: { id: true, status: true, encryptedAccessToken: true },
    })
    if (!connection || connection.status !== 'CONNECTED' || !connection.encryptedAccessToken) {
      throw new GitHubApiError('GitHub is not connected for this company.', 400, 'GITHUB_NOT_CONNECTED')
    }

    const token = decryptToken(connection.encryptedAccessToken)
    const limits = syncLimits()
    const prevCursor = (repoDb.syncCursor && typeof repoDb.syncCursor === 'object') ? repoDb.syncCursor : {}

    // 1. Repository info
    const repoData = await getRepository(token, repoDb.owner, repoDb.name)
    const workingRepo = { ...repoDb, ...repoData, id: repoDb.id }

    const items = []
    items.push(normalizeRepoInfo(repoData, workingRepo))

    // 2. README & documentation
    const docsResult = await fetchDocumentationItems(token, repoData, workingRepo, prevCursor, limits)
    items.push(...docsResult.items)

    // 3. Issues (incremental via `since`)
    const issues = (await listRepoIssues(token, repoData.owner, repoData.name, {
      since: prevCursor.lastIssueUpdatedAt || undefined,
      maxPages: Math.max(1, Math.ceil(limits.maxIssues / 100)),
    })).slice(0, limits.maxIssues)

    let maxIssueUpdatedAt = prevCursor.lastIssueUpdatedAt || null
    for (const issue of issues) {
      const comments = issue.comments > 0
        ? await listIssueComments(token, repoData.owner, repoData.name, issue.number)
        : []
      items.push(normalizeIssue(workingRepo, issue, comments))
      if (issue.updated_at && (!maxIssueUpdatedAt || new Date(issue.updated_at) > new Date(maxIssueUpdatedAt))) {
        maxIssueUpdatedAt = issue.updated_at
      }
    }

    // 4. Pull Requests (incremental via updated_at comparison)
    const prs = (await listRepoPullRequests(token, repoData.owner, repoData.name, {
      since: prevCursor.lastPrUpdatedAt || undefined,
      maxPages: Math.max(1, Math.ceil(limits.maxPrs / 100)),
    })).slice(0, limits.maxPrs)

    let maxPrUpdatedAt = prevCursor.lastPrUpdatedAt || null
    for (const pr of prs) {
      const comments = []
      if (pr.comments > 0) {
        comments.push(...await listIssueComments(token, repoData.owner, repoData.name, pr.number))
      }
      if (pr.review_comments > 0) {
        comments.push(...await listPullReviewComments(token, repoData.owner, repoData.name, pr.number))
      }
      items.push(normalizePullRequest(workingRepo, pr, comments))
      if (pr.updated_at && (!maxPrUpdatedAt || new Date(pr.updated_at) > new Date(maxPrUpdatedAt))) {
        maxPrUpdatedAt = pr.updated_at
      }
    }

    // 5. Commits (incremental via stopSha + since)
    const commits = (await listRepoCommits(token, repoData.owner, repoData.name, {
      sha: repoData.defaultBranch,
      since: prevCursor.lastCommitDate || undefined,
      stopSha: prevCursor.lastCommitSha || undefined,
      maxPages: Math.max(1, Math.ceil(limits.maxCommits / 100)),
    })).slice(0, limits.maxCommits)

    for (const commit of commits) {
      if (commit?.sha) items.push(normalizeCommit(workingRepo, commit))
    }

    const newestCommitSha = commits[0]?.sha || prevCursor.lastCommitSha || null
    const newestCommitDate = commits[0]?.commit?.author?.date || commits[0]?.commit?.committer?.date || prevCursor.lastCommitDate || null

    // 6. Ingest all normalized items into MemHub's existing pipeline inside a KnowledgeChange lease
    const stats = {
      fetched: items.length,
      created: 0,
      updated: 0,
      skippedUnchanged: 0,
      repaired: 0,
      removed: 0,
      removalFailed: 0,
      deleteChecked: 0,
      deletedUpstream: 0,
      deleteCleanupFailed: 0,
      deleteCheckIncomplete: false,
      indexed: 0,
      indexingFailed: 0,
      graphProcessed: 0,
      graphFailed: 0,
      resources: {
        docs: docsResult.items.length,
        issues: issues.length,
        pullRequests: prs.length,
        commits: commits.length,
      },
    }

    // 5b. Which stored issues / pull requests were deleted on GitHub? (lookups only; nothing is changed yet)
    const deletion = await detectDeletedResources({
      token, repoData, companyId, repoId: repoDb.id, freshIds: new Set(items.map((i) => i.externalId)), prevCursor, limits,
    })
    stats.deleteChecked = deletion.checked
    stats.deleteCheckIncomplete = deletion.incomplete

    change = await beginKnowledgeChange(prisma, companyId, 'github-sync')

    // Documents whose vector indexing / graph processing failed in an earlier sync are retried first, even though
    // their GitHub content did not change (otherwise a failed indexing would be skipped as "unchanged" forever).
    const repairIds = new Set(Array.isArray(prevCursor.pendingRepair) ? prevCursor.pendingRepair : [])
    const failedIds = new Set()
    const itemIds = new Set(items.map((i) => i.externalId))

    // WRITE-AHEAD, before anything is changed: remember in the cursor which documents this run is about to write (they are
    // treated like failed ones until the run finishes) and which deleted documents still need their vectors / graph removed.
    // The cursor itself only advances when the run completes, so after a crash or restart the next sync re-fetches the same
    // resources, finds their rows already stored and unchanged, and without this marker would skip them: PostgreSQL would be
    // ahead of ChromaDB / Neo4j for good. Re-indexing is an idempotent replacement, so doing it again is always safe.
    const cleanupIds = [...new Set([
      ...(Array.isArray(prevCursor.pendingCleanup) ? prevCursor.pendingCleanup : []),
      ...deletion.deleted.map((d) => d.id),
    ])]
    await prisma.gitHubRepository.updateMany({
      where: { id: repoDb.id, companyId },
      data: { syncCursor: { ...prevCursor, pendingRepair: [...new Set([...repairIds, ...itemIds])], pendingCleanup: cleanupIds } },
    })

    // Issues / pull requests deleted on GitHub leave MemHub first (PostgreSQL row, then vectors, then graph facts).
    const cleanup = await removeDeletedDocuments(companyId, repoDb.id, cleanupIds, change)
    stats.deletedUpstream = deletion.deleted.length
    stats.deleteCleanupFailed = cleanup.failed.length

    const leftover = [...repairIds].filter((id) => !itemIds.has(id))
    if (leftover.length) {
      const docs = await prisma.document.findMany({
        where: { companyId, source: 'GITHUB', githubRepositoryId: repoDb.id, externalId: { in: leftover } },
      })
      for (const doc of docs) {
        stats.repaired += 1
        change.record('changed')
        const r = await indexAndGraph(doc, change, stats)
        if (!r.vectorOk || !r.graphOk) failedIds.add(doc.externalId)
      }
    }

    // Documentation files deleted on GitHub are removed from MemHub (vectors, graph, PostgreSQL).
    const removedNextShas = { ...docsResult.nextShas }
    if (docsResult.removedPaths.length) {
      const ids = docsResult.removedPaths.map((p) => `github:${repoDb.id}:doc:${p}`)
      const { removed, failed } = await removeRepositoryDocumentsByExternalId(companyId, repoDb.id, ids, change)
      const failedSet = new Set(failed)
      docsResult.removedPaths.forEach((p, i) => {
        if (failedSet.has(ids[i])) stats.removalFailed += 1
        else delete removedNextShas[p] // keep the path while removal failed, so the next sync retries it
      })
      stats.removed = removed.length
    }
    docsResult.nextShas = removedNextShas

    let lastBeat = Date.now()
    for (const item of items) {
      await upsertAndIngestDocument({
        companyId,
        repoId: repoDb.id,
        triggeredByUserId,
        item,
        change,
        stats,
        failedIds,
        repairIds,
      })
      if (Date.now() - lastBeat > HEARTBEAT_MS) {
        lastBeat = Date.now()
        await touchSync(companyId, repoDb.id)
      }
    }
    await change.settle()

    // Honest status: SUCCEEDED only when every document was indexed AND every graph step that ran succeeded AND
    // every removal worked. Anything else is PARTIAL with a readable reason; failed documents are retried next sync.
    const problems = []
    if (stats.indexingFailed > 0) problems.push(`${stats.indexingFailed} document(s) could not be indexed for search`)
    if (stats.graphFailed > 0) problems.push(`${stats.graphFailed} document(s) failed knowledge-graph processing`)
    if (stats.removalFailed > 0) problems.push(`${stats.removalFailed} removed file(s) could not be cleaned up`)
    if (stats.deleteCleanupFailed > 0) problems.push(`${stats.deleteCleanupFailed} issue/pull request(s) deleted on GitHub are already hidden but could not be fully removed from search or the graph`)
    const finalStatus = problems.length ? 'PARTIAL' : 'SUCCEEDED'
    stats.finishedAt = new Date().toISOString()

    const now = new Date()
    const nextCursor = {
      docBlobShas: docsResult.nextShas,
      lastIssueUpdatedAt: maxIssueUpdatedAt,
      lastPrUpdatedAt: maxPrUpdatedAt,
      lastCommitSha: newestCommitSha,
      lastCommitDate: newestCommitDate,
      pendingRepair: [...failedIds],
      pendingCleanup: cleanup.failed,
      deleteCheckAfter: deletion.nextAfter ?? prevCursor.deleteCheckAfter ?? null,
    }

    await prisma.gitHubRepository.updateMany({
      where: { id: repoDb.id, companyId },
      data: {
        name: repoData.name,
        owner: repoData.owner,
        fullName: repoData.fullName,
        repoUrl: repoData.repoUrl,
        description: repoData.description,
        defaultBranch: repoData.defaultBranch,
        isPrivate: repoData.isPrivate,
        // lastSyncedAt means "last FULLY successful sync"; a partial sync does not move it.
        ...(finalStatus === 'SUCCEEDED' ? { lastSyncedAt: now } : {}),
        syncStatus: finalStatus,
        syncError: problems.length ? `${problems.join('; ')}. They will be retried on the next sync.` : null,
        lastSyncStats: stats,
        syncCursor: nextCursor,
      },
    })

    console.log(`[github-sync] repo=${repoData.fullName} status=${finalStatus} created=${stats.created} updated=${stats.updated} skipped=${stats.skippedUnchanged} removed=${stats.removed} indexed=${stats.indexed} indexFailed=${stats.indexingFailed} graphFailed=${stats.graphFailed}`)
    return { status: finalStatus, stats }
  } catch (err) {
    const message = safeSyncErrorMessage(err)
    console.error(`[github-sync] failed for repo=${repoDb.fullName}:`, err?.code || err?.message)

    if (err instanceof GitHubApiError && err.code === 'GITHUB_AUTH_FAILED') {
      await prisma.gitHubConnection.updateMany({
        where: { companyId },
        data: { status: 'INVALID' },
      }).catch(() => {})
    }

    await prisma.gitHubRepository.updateMany({
      where: { id: repoDb.id, companyId },
      data: {
        syncStatus: 'FAILED',
        syncError: message,
      },
    }).catch(() => {})

    return { status: 'FAILED', error: message }
  } finally {
    if (change) await change.settle()
  }
}

// ---------- stale SYNCING recovery ----------
//
// LIMITATION (documented, by design in this phase): a sync runs as an in-memory background Promise inside the
// API process. It is NOT a durable job queue. If the process restarts or crashes mid-sync the job is lost and the
// repository row would stay in SYNCING. To keep that safe without adding a queue dependency:
//   1. the running job refreshes the row (heartbeat -> updatedAt) while it works;
//   2. recoverStaleSyncs() marks a QUEUED/SYNCING row FAILED ("interrupted") when NO job in this process owns it
//      AND it has not been touched for GITHUB_SYNC_STALE_MINUTES (default 15);
//   3. on server start, recoverInterruptedSyncs() fails every orphaned row immediately (assumes ONE API instance;
//      with several instances use only the stale-minutes rule, i.e. do not call it at startup).
// Interrupted syncs are safe to repeat: the next sync is idempotent and resumes from the last saved cursor.
const HEARTBEAT_MS = 15_000

export function staleSyncMs() {
  return readLimit('GITHUB_SYNC_STALE_MINUTES', 15, 1, 24 * 60) * 60_000
}

const INTERRUPTED_MESSAGE = 'The previous synchronization was interrupted (server restart or crash). Run "Sync now" again; nothing was lost.'

async function touchSync(companyId, repoId) {
  await prisma.gitHubRepository
    .updateMany({ where: { id: repoId, companyId, syncStatus: 'SYNCING' }, data: { syncError: null } })
    .catch(() => {})
}

async function failOrphans({ companyId, olderThan }) {
  const rows = await prisma.gitHubRepository.findMany({
    where: {
      ...(companyId ? { companyId } : {}),
      syncStatus: { in: ['QUEUED', 'SYNCING'] },
      ...(olderThan ? { updatedAt: { lt: olderThan } } : {}),
    },
    select: { id: true, companyId: true },
  })
  let recovered = 0
  for (const row of rows) {
    if (activeSyncs.has(row.id)) continue // a live job in this process owns it
    const res = await prisma.gitHubRepository.updateMany({
      where: { id: row.id, companyId: row.companyId, syncStatus: { in: ['QUEUED', 'SYNCING'] } },
      data: { syncStatus: 'FAILED', syncError: INTERRUPTED_MESSAGE },
    })
    recovered += res.count
  }
  if (recovered) console.warn(`[github-sync] recovered ${recovered} interrupted sync(s)`)
  return recovered
}

// Stale rule (safe at any time, also with several instances).
export function recoverStaleSyncs({ companyId } = {}) {
  return failOrphans({ companyId, olderThan: new Date(Date.now() - staleSyncMs()) }).catch((err) => {
    console.error('[github-sync] stale recovery failed:', err?.code || err?.message)
    return 0
  })
}

// Startup rule: this process has no running jobs yet, so every QUEUED/SYNCING row is orphaned.
export function recoverInterruptedSyncs() {
  return failOrphans({}).catch((err) => {
    console.error('[github-sync] startup recovery failed:', err?.code || err?.message)
    return 0
  })
}

// Atomically transitions repository into SYNCING and schedules background execution without blocking HTTP.
export async function enqueueRepositorySync({ companyId, repoId, triggeredByUserId = null }) {
  // A SYNCING row that no live job owns (process restarted) must not block the repository forever.
  await recoverStaleSyncs({ companyId })
  if (activeSyncs.has(repoId)) return { started: false, reason: 'ALREADY_SYNCING' }
  const claimed = await prisma.gitHubRepository.updateMany({
    where: {
      id: repoId,
      companyId,
      syncStatus: { notIn: ['QUEUED', 'SYNCING'] },
    },
    data: {
      syncStatus: 'SYNCING',
      syncStartedAt: new Date(),
      syncError: null,
    },
  })

  if (claimed.count === 0) {
    const exists = await prisma.gitHubRepository.findFirst({
      where: { id: repoId, companyId },
      select: { id: true, syncStatus: true },
    })
    if (!exists) return { started: false, reason: 'NOT_FOUND' }
    return { started: false, reason: 'ALREADY_SYNCING' }
  }

  const job = new Promise((resolve) => {
    setImmediate(() => {
      runRepositorySync({ companyId, repoId, triggeredByUserId })
        .then(resolve)
        .catch(async (err) => {
          console.error('[github-sync] unexpected background error:', err?.message)
          // runRepositorySync() threw before its own error handling (e.g. a database blip on the very first lookup). The row
          // was claimed as SYNCING, so without this it would stay SYNCING with no job behind it until the stale timer fires.
          await prisma.gitHubRepository
            .updateMany({
              where: { id: repoId, companyId, syncStatus: { in: ['QUEUED', 'SYNCING'] } },
              data: { syncStatus: 'FAILED', syncError: 'Repository synchronization failed unexpectedly. Run "Sync now" again.' },
            })
            .catch(() => {})
          resolve({ status: 'FAILED', error: 'Unexpected sync error' })
        })
        .finally(() => {
          activeSyncs.delete(repoId)
        })
    })
  })
  activeSyncs.set(repoId, job)
  return { started: true }
}
