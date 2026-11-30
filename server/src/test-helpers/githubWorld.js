// Shared fakes for the GitHub integration tests. NOTHING here talks to GitHub, PostgreSQL, ChromaDB or Neo4j and no
// real credential is needed:
//   FakeGitHub   replaces globalThis.fetch and answers the GitHub REST endpoints that githubClient.js calls
//   makeFakeDb   in-memory stand-in for the Prisma models the GitHub code uses (same companyId / unique-key rules)
//   makeStores   spies standing in for vectorStore.js / graphIngest.js / graphStore.js with failure switches
import { fakeKnowledgeState } from './fakeKnowledgeState.js'

export const VALID_PAT = 'ghp_TESTONLYvalidtoken000000000000000000'
export const OTHER_PAT = 'ghp_TESTONLYothertoken000000000000000000'
export const ENCRYPTION_KEY = 'test-only-encryption-key-0123456789abcdef'

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

// ---------------------------------------------------------------- fake GitHub

export function makeRepoFixture(fullName = 'acme/widgets', id = 4242) {
  const [owner, name] = fullName.split('/')
  return {
    id, owner, name, fullName, description: 'Widget factory', defaultBranch: 'main', private: false,
    updatedAt: '2026-11-01T10:00:00Z', pushedAt: '2026-11-01T10:00:00Z',
    tree: [
      { path: 'README.md', type: 'blob', sha: 'sha-readme-1', size: 120 },
      { path: 'docs/guide.md', type: 'blob', sha: 'sha-guide-1', size: 80 },
      { path: 'src/index.js', type: 'blob', sha: 'sha-code', size: 50 }, // not documentation: must be ignored
      { path: 'node_modules/pkg/README.md', type: 'blob', sha: 'sha-nm', size: 50 }, // excluded directory
    ],
    treeTruncated: false,
    blobs: {
      'sha-readme-1': '# Widgets\n\nWidgets are produced by the Widget Team. Deploys run every Friday.',
      'sha-guide-1': '# Guide\n\nRun `make widgets` to build.',
      'sha-code': 'console.log(1)',
      'sha-nm': '# ignored',
    },
    issues: [
      { number: 7, title: 'Login fails', state: 'open', body: 'Users cannot log in after the deploy.', user: { login: 'priya' },
        labels: [{ name: 'bug' }], created_at: '2026-10-20T09:00:00Z', updated_at: '2026-10-21T09:00:00Z',
        html_url: `https://github.com/${fullName}/issues/7`, comments: 1 },
    ],
    prs: [
      { number: 12, title: 'Fix login', state: 'closed', merged_at: '2026-10-22T08:00:00Z', body: 'Fixes #7', user: { login: 'omar' },
        labels: [], head: { ref: 'fix-login' }, base: { ref: 'main' }, created_at: '2026-10-21T12:00:00Z', updated_at: '2026-10-22T08:00:00Z',
        html_url: `https://github.com/${fullName}/pull/12`, comments: 0, review_comments: 1 },
    ],
    commits: [
      { sha: 'c0ffee1234567890', html_url: `https://github.com/${fullName}/commit/c0ffee1234567890`,
        author: { login: 'omar' }, commit: { message: 'Fix login redirect\n\nDetails here', author: { name: 'Omar', date: '2026-10-22T07:59:00Z' } } },
    ],
    issueComments: { 7: [{ body: 'Reproduced on staging.', user: { login: 'sam' }, created_at: '2026-10-21T10:00:00Z' }] },
    reviewComments: { 12: [{ body: 'Looks good.', user: { login: 'sam' }, path: 'src/login.js', created_at: '2026-10-22T07:00:00Z' }] },
  }
}

export class FakeGitHub {
  constructor() {
    this.users = { [VALID_PAT]: { id: 1, login: 'octo', scopes: 'repo, read:org' }, [OTHER_PAT]: { id: 2, login: 'other-co', scopes: 'repo' } }
    this.repos = {}
    this.calls = []
    this.rateLimited = false
    this.failTree = false
    this.issueLookupStatus = null // e.g. 500 / 429: every GET /issues/:number answers with this status
    this.revokedTokens = new Set()
    this.addRepo(makeRepoFixture())
  }

  addRepo(repo) { this.repos[repo.fullName] = repo; return repo }

  install() {
    this._orig = globalThis.fetch
    globalThis.fetch = (url, init) => this.handle(String(url), init)
  }

  uninstall() { if (this._orig) globalThis.fetch = this._orig }

  handle(rawUrl, init = {}) {
    const url = new URL(rawUrl)
    const auth = init.headers?.Authorization || ''
    const token = auth.replace(/^Bearer /, '')
    this.calls.push({ path: url.pathname, search: url.search, token })
    if (this.rateLimited) return json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' })
    const user = this.users[token]
    if (!user || this.revokedTokens.has(token)) return json(401, { message: 'Bad credentials' })

    const p = url.pathname
    if (p === '/user') return json(200, { id: user.id, login: user.login, name: 'Octo' }, { 'x-oauth-scopes': user.scopes })
    if (p === '/user/repos') return json(200, Object.values(this.repos).map((r) => this.repoJson(r)))

    const m = p.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/)
    if (!m) return json(404, { message: 'Not Found' })
    const repo = this.repos[`${m[1]}/${m[2]}`]
    if (!repo) return json(404, { message: 'Not Found' })
    const rest = m[3] || ''
    if (rest === '') return json(200, this.repoJson(repo))
    if (rest.startsWith('/git/trees/')) {
      if (this.failTree) return json(404, { message: 'Not Found' })
      return json(200, { sha: 'tree', truncated: repo.treeTruncated, tree: repo.tree })
    }
    let b = rest.match(/^\/git\/blobs\/(.+)$/)
    if (b) {
      const text = repo.blobs[decodeURIComponent(b[1])]
      return text === undefined ? json(404, { message: 'Not Found' }) : json(200, { content: b64(text), encoding: 'base64' })
    }
    if (rest === '/readme') {
      const entry = repo.tree.find((t) => /^readme/i.test(t.path))
      if (!entry) return json(404, { message: 'Not Found' })
      return json(200, { path: entry.path, sha: entry.sha, content: b64(repo.blobs[entry.sha]), html_url: `https://github.com/${repo.fullName}/blob/main/${entry.path}` })
    }
    if (rest === '/issues') {
      const since = url.searchParams.get('since')
      // the real /issues endpoint also returns pull requests, flagged with a pull_request key
      const all = [...repo.issues, ...repo.prs.map((pr) => ({ ...pr, pull_request: { url: 'x' } }))]
      return json(200, all.filter((i) => !since || new Date(i.updated_at) >= new Date(since)).sort((a, b2) => new Date(b2.updated_at) - new Date(a.updated_at)))
    }
    // GET /issues/:number. Like GitHub: a deleted issue answers 410 Gone, an issue the token cannot see answers 404, and a pull
    // request is also an issue. repo.deletedIssues / repo.hiddenIssues hold numbers; repo.hasIssues === false = Issues feature off.
    b = rest.match(/^\/issues\/(\d+)$/)
    if (b) {
      const n = Number(b[1])
      if (this.issueLookupStatus) return json(this.issueLookupStatus, { message: 'simulated failure' })
      if ((repo.deletedIssues || []).includes(n) || repo.hasIssues === false) return json(410, { message: 'This issue was deleted' })
      if ((repo.hiddenIssues || []).includes(n)) return json(404, { message: 'Not Found' })
      const found = repo.issues.find((i) => i.number === n) || repo.prs.find((p2) => p2.number === n)
      return found ? json(200, { ...found }) : json(404, { message: 'Not Found' })
    }
    b = rest.match(/^\/issues\/(\d+)\/comments$/)
    if (b) return json(200, repo.issueComments[b[1]] || [])
    if (rest === '/pulls') return json(200, [...repo.prs].sort((a, b2) => new Date(b2.updated_at) - new Date(a.updated_at)))
    b = rest.match(/^\/pulls\/(\d+)\/comments$/)
    if (b) return json(200, repo.reviewComments[b[1]] || [])
    if (rest === '/commits') return json(200, repo.commits)
    return json(404, { message: 'Not Found' })
  }

  repoJson(r) {
    return {
      id: r.id, name: r.name, full_name: r.fullName, owner: { login: r.owner }, html_url: `https://github.com/${r.fullName}`,
      description: r.description, default_branch: r.defaultBranch, private: r.private, has_issues: r.hasIssues !== false, updated_at: r.updatedAt, pushed_at: r.pushedAt,
    }
  }
}

// ---------------------------------------------------------------- fake database

const matchOne = (actual, cond) => {
  if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
    if ('in' in cond) return cond.in.includes(actual)
    if ('notIn' in cond) return !cond.notIn.includes(actual)
    if ('lt' in cond) return actual instanceof Date && actual < cond.lt
    if ('not' in cond) return actual !== cond.not
  }
  return actual === cond
}
const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => matchOne(row[k], v))
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : { ...row })

export function makeFakeDb() {
  const kb = fakeKnowledgeState()
  const state = {
    users: [], // { id, companyId, role }: the permission middleware re-reads role + company from PostgreSQL
    connections: [],
    repos: [],
    docs: [],
    graph: new Map(), // documentId -> graphIngestion status
    seq: 0,
    raceOnCreate: null, // (data) => row | null : simulates a concurrent writer that inserts first
  }
  // UUID-shaped ids because the routes validate :id with a UUID regex
  const uuid = () => `00000000-0000-4000-8000-${String(++state.seq).padStart(12, '0')}`
  const withCount = (r) => ({ ...r, _count: { documents: state.docs.filter((d) => d.githubRepositoryId === r.id).length } })

  const prisma = {
    ...kb.models,
    user: {
      findUnique: async ({ where, select }) => {
        const row = state.users.find((u) => u.id === where.id)
        return row ? pick(row, select) : null
      },
    },
    gitHubConnection: {
      findUnique: async ({ where, select }) => {
        const row = state.connections.find((c) => c.companyId === where.companyId)
        return row ? pick(row, select) : null
      },
      create: async ({ data, select }) => {
        const row = { id: uuid(), createdAt: new Date(), updatedAt: new Date(), ...data }
        state.connections.push(row)
        return pick(row, select)
      },
      update: async ({ where, data, select }) => {
        const row = state.connections.find((c) => c.companyId === where.companyId)
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' })
        Object.assign(row, data, { updatedAt: new Date() })
        return pick(row, select)
      },
      updateMany: async ({ where, data }) => {
        const rows = state.connections.filter((c) => matches(c, where))
        rows.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }))
        return { count: rows.length }
      },
    },
    gitHubRepository: {
      findFirst: async ({ where, include, select }) => {
        const row = state.repos.find((r) => matches(r, where))
        if (!row) return null
        return include?._count ? withCount(row) : pick(row, select)
      },
      findMany: async ({ where, include, select }) => {
        const rows = state.repos.filter((r) => matches(r, where))
        return rows.map((r) => (include?._count ? withCount(r) : pick(r, select)))
      },
      create: async ({ data, include }) => {
        if (state.repos.some((r) => r.companyId === data.companyId && r.githubRepoId === data.githubRepoId)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' })
        }
        const row = { id: uuid(), createdAt: new Date(), updatedAt: new Date(), lastSyncedAt: null, syncError: null, syncStartedAt: null, lastSyncStats: null, syncCursor: null, ...data }
        state.repos.push(row)
        return include?._count ? withCount(row) : row
      },
      updateMany: async ({ where, data }) => {
        const rows = state.repos.filter((r) => matches(r, where))
        rows.forEach((r) => Object.assign(r, data, { updatedAt: new Date() }))
        return { count: rows.length }
      },
      deleteMany: async ({ where }) => {
        const before = state.repos.length
        state.repos = state.repos.filter((r) => !matches(r, where))
        return { count: before - state.repos.length }
      },
    },
    document: {
      findFirst: async ({ where }) => {
        const row = state.docs.find((d) => matches(d, where))
        return row ? { ...row, graphIngestion: state.graph.has(row.id) ? { status: state.graph.get(row.id) } : null } : null
      },
      findMany: async ({ where, select }) => state.docs.filter((d) => matches(d, where)).map((d) => pick(d, select)),
      create: async ({ data }) => {
        if (state.raceOnCreate) {
          const rival = state.raceOnCreate(data)
          state.raceOnCreate = null
          if (rival) state.docs.push({ id: uuid(), createdAt: new Date(), updatedAt: new Date(), ...rival })
        }
        if (state.docs.some((d) => d.companyId === data.companyId && d.source === data.source && d.externalId === data.externalId)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
        }
        const row = { id: uuid(), createdAt: new Date(), updatedAt: new Date(), ...data }
        state.docs.push(row)
        return { ...row }
      },
      update: async ({ where, data }) => {
        const row = state.docs.find((d) => d.id === where.id)
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' })
        Object.assign(row, data, { updatedAt: new Date() })
        return { ...row }
      },
      deleteMany: async ({ where }) => {
        const before = state.docs.length
        state.docs = state.docs.filter((d) => !matches(d, where))
        return { count: before - state.docs.length }
      },
    },
  }
  return { prisma, state, kb }
}

// ---------------------------------------------------------------- fake vector + graph stores

export function makeStores() {
  const s = {
    indexed: [], // [companyId, docId, text] every time indexDocument ran
    vectorDeleted: [],
    graphDeleted: [],
    graphRuns: [],
    failIndexFor: (doc) => false, // (doc) => boolean
    graphResult: (doc) => ({ status: 'processed', code: undefined }),
    failVectorDelete: () => false,
  }
  const vector = {
    RagError: class RagError extends Error { constructor(m, status = 502, code = 'VECTOR_STORE_FAILED') { super(m); this.status = status; this.code = code } },
    MAX_SEARCH_LIMIT: 20,
    searchChunks: async () => [],
    indexDocument: async (doc) => {
      if (s.failIndexFor(doc)) throw Object.assign(new Error('index failed'), { code: 'VECTOR_STORE_FAILED', status: 502 })
      s.indexed.push([doc.companyId, doc.id, doc.extractedText])
      return 1
    },
    deleteDocumentChunks: async (companyId, documentId) => {
      if (s.failVectorDelete(documentId)) throw Object.assign(new Error('delete failed'), { code: 'VECTOR_STORE_FAILED' })
      s.vectorDeleted.push([companyId, documentId])
    },
  }
  const graphIngest = {
    processDocumentGraph: async (doc) => {
      s.graphRuns.push([doc.companyId, doc.id])
      return s.graphResult(doc)
    },
  }
  const graphStore = {
    deleteDocumentGraph: async (companyId, documentId) => { s.graphDeleted.push([companyId, documentId]); return { skipped: false } },
    getEntityDetail: async () => null,
    getGraphOverview: async () => ({ nodes: [], edges: [], stats: {}, truncated: false }),
  }
  return { s, vector, graphIngest, graphStore }
}
