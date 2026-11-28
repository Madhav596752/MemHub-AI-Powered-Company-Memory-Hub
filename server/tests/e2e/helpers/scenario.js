// Reusable end-to-end flows against the REAL server process (HTTP only; no mocks).
import { waitFor } from './processes.js'

export const FINAL_SYNC_STATES = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'IDLE']

// POST /api/github/connect -> response. The PAT only ever travels in this request body.
export async function connectGithub(api, company, token) {
  return api.post('/api/github/connect', { token }, { token: company.token })
}

// Adds the repository and returns the repository row from the API ({ id, githubRepoId, fullName, ... }).
export async function addRepository(api, company, repoFullName) {
  const res = await api.post('/api/github/repositories', { repository: repoFullName }, { token: company.token })
  if (res.status !== 201) throw new Error(`adding ${repoFullName} failed: HTTP ${res.status} ${res.text.slice(0, 200)}`)
  return res.body.repository
}

// Starts a synchronization (202) and returns immediately.
export async function startSync(api, company, repoId) {
  const res = await api.post(`/api/github/repositories/${repoId}/sync`, {}, { token: company.token })
  if (res.status !== 202) throw new Error(`starting the sync failed: HTTP ${res.status} ${res.text.slice(0, 200)}`)
  return res
}

// Polls the sync-status endpoint until the repository leaves QUEUED/SYNCING. Returns the last status body.
export async function waitForSyncEnd(api, company, repoId, { timeoutMs = 300000 } = {}) {
  let last = null
  await waitFor(async () => {
    const res = await api.get(`/api/github/repositories/${repoId}/sync-status`, { token: company.token })
    if (res.status !== 200) throw new Error(`sync-status HTTP ${res.status}`)
    last = res.body
    return !['QUEUED', 'SYNCING'].includes(last.syncStatus)
  }, { timeoutMs, intervalMs: 1500, label: 'the synchronization to finish' })
  return last
}

export async function syncAndWait(api, company, repoId, opts) {
  await startSync(api, company, repoId)
  return waitForSyncEnd(api, company, repoId, opts)
}

// connect + add + (optionally) sync in one call, for tests whose subject is something else.
export async function setUpCompanyWithRepo(api, company, cfg, { sync = true, timeoutMs } = {}) {
  const connected = await connectGithub(api, company, cfg.github.token)
  if (connected.status !== 201 && connected.status !== 200) throw new Error(`connect failed: HTTP ${connected.status} ${connected.text.slice(0, 160)}`)
  const repo = await addRepository(api, company, cfg.github.repo)
  const status = sync ? await syncAndWait(api, company, repo.id, { timeoutMs }) : null
  return { repo, status }
}

// PostgreSQL snapshot of one company's GitHub documents.
export async function githubDocuments(prisma, companyId) {
  return prisma.document.findMany({
    where: { companyId, source: 'GITHUB' },
    include: { graphIngestion: { select: { status: true, errorCode: true, entityCount: true, relationshipCount: true } } },
    orderBy: { externalId: 'asc' },
  })
}

export const docsOfType = (docs, sourceType) => docs.filter((d) => d.sourceType === sourceType)

// Message helper: a test that asserts a failure must say what it was waiting for.
export function observed(condition, what) {
  if (!condition) throw new Error(`The intended failure was NOT observed (${what}); the test refuses to pass without it.`)
}
