// GitHub integration routes mounted at /api/github.
// Every endpoint requires an authenticated company ADMIN (requirePermission('integration:manage')).
// companyId always comes from req.user.companyId (JWT + PostgreSQL verified). Access tokens are
// encrypted at rest and never returned in API responses or written to logs.
import { Router } from 'express'
import prisma from '../prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { requirePermission } from '../middleware/permissions.js'
import { decryptToken, encryptToken, TokenCryptoError } from '../utils/tokenCrypto.js'
import {
  GitHubApiError,
  getRepository,
  listAccessibleRepositories,
  parseRepositoryInput,
  validateToken,
} from '../utils/githubClient.js'
import { enqueueRepositorySync, purgeRepositoryDocuments, recoverStaleSyncs } from '../utils/githubSync.js'

const router = Router()
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// All GitHub integration management routes require authentication + ADMIN permission.
router.use(requireAuth, requirePermission('integration:manage'))

const connectionSelect = {
  id: true,
  status: true,
  githubUserId: true,
  githubLogin: true,
  tokenScopes: true,
  lastValidatedAt: true,
  createdAt: true,
  updatedAt: true,
}

function publicConnection(conn) {
  if (!conn) return null
  return {
    id: conn.id,
    status: conn.status,
    githubUserId: conn.githubUserId ?? null,
    githubLogin: conn.githubLogin ?? null,
    tokenScopes: conn.tokenScopes ? conn.tokenScopes.split(',').map((s) => s.trim()).filter(Boolean) : [],
    lastValidatedAt: conn.lastValidatedAt ?? null,
    createdAt: conn.createdAt,
    updatedAt: conn.updatedAt,
  }
}

function publicRepository(repo) {
  return {
    id: repo.id,
    githubRepoId: repo.githubRepoId,
    name: repo.name,
    owner: repo.owner,
    fullName: repo.fullName,
    repoUrl: repo.repoUrl,
    description: repo.description ?? null,
    defaultBranch: repo.defaultBranch,
    isPrivate: Boolean(repo.isPrivate),
    lastSyncedAt: repo.lastSyncedAt ?? null,
    syncStatus: repo.syncStatus,
    syncError: repo.syncError ?? null,
    syncStartedAt: repo.syncStartedAt ?? null,
    lastSyncStats: repo.lastSyncStats ?? null,
    documentCount: repo._count?.documents ?? repo.documentCount ?? 0,
    createdAt: repo.createdAt,
    updatedAt: repo.updatedAt,
  }
}

function handleError(res, label, err) {
  if (err instanceof TokenCryptoError || err instanceof GitHubApiError) {
    return res.status(err.status).json({ success: false, message: err.message, code: err.code })
  }
  console.error(label, err?.code || err?.message)
  return res.status(500).json({ success: false, message: 'Something went wrong' })
}

async function getActiveConnectionToken(companyId) {
  const conn = await prisma.gitHubConnection.findUnique({
    where: { companyId },
    select: { id: true, status: true, encryptedAccessToken: true },
  })
  if (!conn || conn.status !== 'CONNECTED' || !conn.encryptedAccessToken) {
    throw new GitHubApiError('GitHub is not connected. Connect a Personal Access Token first.', 400, 'GITHUB_NOT_CONNECTED')
  }
  return { connectionId: conn.id, token: decryptToken(conn.encryptedAccessToken) }
}

// ---------- POST /api/github/connect ----------
// Body: { token: "<PAT>" }
router.post('/connect', async (req, res) => {
  try {
    const rawToken = typeof req.body?.token === 'string' ? req.body.token.trim() : ''
    if (!rawToken) {
      return res.status(400).json({ success: false, message: 'GitHub Personal Access Token is required' })
    }
    if (rawToken.length > 500) {
      return res.status(400).json({ success: false, message: 'Access token is too long' })
    }

    // Ensure encryption works before calling GitHub or storing anything.
    const encryptedAccessToken = encryptToken(rawToken)
    const ghUser = await validateToken(rawToken)
    const now = new Date()
    const tokenScopes = ghUser.scopes.length ? ghUser.scopes.join(', ') : null

    const existing = await prisma.gitHubConnection.findUnique({
      where: { companyId: req.user.companyId },
      select: { id: true },
    })

    const data = {
      encryptedAccessToken,
      status: 'CONNECTED',
      githubUserId: ghUser.id,
      githubLogin: ghUser.login,
      tokenScopes,
      lastValidatedAt: now,
    }

    const conn = existing
      ? await prisma.gitHubConnection.update({
          where: { companyId: req.user.companyId },
          data,
          select: connectionSelect,
        })
      : await prisma.gitHubConnection.create({
          data: { companyId: req.user.companyId, ...data },
          select: connectionSelect,
        })

    // Re-link any repositories from an earlier connection for this company.
    await prisma.gitHubRepository.updateMany({
      where: { companyId: req.user.companyId, connectionId: null },
      data: { connectionId: conn.id },
    })

    res.status(existing ? 200 : 201).json({
      success: true,
      connected: true,
      connection: publicConnection(conn),
    })
  } catch (err) {
    if (err instanceof GitHubApiError && err.code === 'GITHUB_AUTH_FAILED') {
      return res.status(400).json({
        success: false,
        code: 'GITHUB_AUTH_FAILED',
        message: 'Invalid or expired GitHub Personal Access Token.',
      })
    }
    handleError(res, 'GitHub connect error:', err)
  }
})

// ---------- GET /api/github/connection ----------
router.get('/connection', async (req, res) => {
  try {
    const conn = await prisma.gitHubConnection.findUnique({
      where: { companyId: req.user.companyId },
      select: connectionSelect,
    })
    res.json({
      success: true,
      connected: Boolean(conn && conn.status === 'CONNECTED'),
      connection: publicConnection(conn),
    })
  } catch (err) {
    handleError(res, 'GitHub get connection error:', err)
  }
})

// ---------- DELETE /api/github/disconnect ----------
router.delete('/disconnect', async (req, res) => {
  try {
    const existing = await prisma.gitHubConnection.findUnique({
      where: { companyId: req.user.companyId },
      select: { id: true },
    })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'No GitHub connection found' })
    }

    await recoverStaleSyncs({ companyId: req.user.companyId })
    const syncing = await prisma.gitHubRepository.findFirst({
      where: { companyId: req.user.companyId, syncStatus: { in: ['QUEUED', 'SYNCING'] } },
      select: { id: true },
    })
    if (syncing) {
      return res.status(409).json({ success: false, message: 'Cannot disconnect while a repository sync is in progress' })
    }

    // Clear encrypted token and mark disconnected (never leaving credentials in PostgreSQL).
    await prisma.gitHubConnection.update({
      where: { companyId: req.user.companyId },
      data: {
        encryptedAccessToken: null,
        status: 'DISCONNECTED',
      },
      select: { id: true },
    })

    res.json({ success: true, connected: false, message: 'GitHub disconnected' })
  } catch (err) {
    handleError(res, 'GitHub disconnect error:', err)
  }
})

// ---------- GET /api/github/available-repositories ----------
// Lists repositories the stored PAT can access so the Settings UI can offer a picker.
router.get('/available-repositories', async (req, res) => {
  try {
    const { token } = await getActiveConnectionToken(req.user.companyId)
    const page = Number.parseInt(req.query.page ?? '1', 10) || 1
    const repos = await listAccessibleRepositories(token, { page, perPage: 50 })
    res.json({ success: true, repositories: repos })
  } catch (err) {
    if (err instanceof GitHubApiError && err.code === 'GITHUB_AUTH_FAILED') {
      await prisma.gitHubConnection.updateMany({
        where: { companyId: req.user.companyId },
        data: { status: 'INVALID' },
      }).catch(() => {})
    }
    handleError(res, 'GitHub list available repos error:', err)
  }
})

// ---------- GET /api/github/repositories ----------
router.get('/repositories', async (req, res) => {
  try {
    await recoverStaleSyncs({ companyId: req.user.companyId }) // an orphaned SYNCING row becomes FAILED, not "stuck"
    const repos = await prisma.gitHubRepository.findMany({
      where: { companyId: req.user.companyId },
      include: { _count: { select: { documents: true } } },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ success: true, repositories: repos.map(publicRepository) })
  } catch (err) {
    handleError(res, 'GitHub list repositories error:', err)
  }
})

// ---------- POST /api/github/repositories ----------
// Body: { repository: "owner/repo" } OR { owner, name } OR { url: "https://github.com/owner/repo" }
router.post('/repositories', async (req, res) => {
  try {
    const parsed = parseRepositoryInput(req.body?.repository || req.body?.url || req.body)
    if (!parsed) {
      return res.status(400).json({
        success: false,
        message: 'Provide a valid GitHub repository as "owner/name" or a GitHub URL',
      })
    }

    const { connectionId, token } = await getActiveConnectionToken(req.user.companyId)
    const ghRepo = await getRepository(token, parsed.owner, parsed.name)

    const existing = await prisma.gitHubRepository.findFirst({
      where: { companyId: req.user.companyId, githubRepoId: ghRepo.githubRepoId },
      select: { id: true },
    })
    if (existing) {
      return res.status(409).json({
        success: false,
        message: `Repository "${ghRepo.fullName}" is already connected`,
      })
    }

    const created = await prisma.gitHubRepository.create({
      data: {
        companyId: req.user.companyId,
        connectionId,
        githubRepoId: ghRepo.githubRepoId,
        name: ghRepo.name,
        owner: ghRepo.owner,
        fullName: ghRepo.fullName,
        repoUrl: ghRepo.repoUrl,
        description: ghRepo.description,
        defaultBranch: ghRepo.defaultBranch,
        isPrivate: ghRepo.isPrivate,
        syncStatus: 'IDLE',
      },
      include: { _count: { select: { documents: true } } },
    })

    res.status(201).json({ success: true, repository: publicRepository(created) })
  } catch (err) {
    if (err instanceof GitHubApiError && err.code === 'GITHUB_AUTH_FAILED') {
      await prisma.gitHubConnection.updateMany({
        where: { companyId: req.user.companyId },
        data: { status: 'INVALID' },
      }).catch(() => {})
    }
    if (err?.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'This repository is already connected' })
    }
    handleError(res, 'GitHub add repository error:', err)
  }
})

// ---------- DELETE /api/github/repositories/:id ----------
router.delete('/repositories/:id', async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid repository ID' })
    }
    await recoverStaleSyncs({ companyId: req.user.companyId })

    const repo = await prisma.gitHubRepository.findFirst({
      where: { id: req.params.id, companyId: req.user.companyId },
      select: { id: true, fullName: true, syncStatus: true },
    })
    if (!repo) {
      return res.status(404).json({ success: false, message: 'Repository not found' })
    }
    if (repo.syncStatus === 'SYNCING' || repo.syncStatus === 'QUEUED') {
      return res.status(409).json({ success: false, message: 'Cannot remove a repository while sync is in progress' })
    }

    await purgeRepositoryDocuments(req.user.companyId, repo.id)
    await prisma.gitHubRepository.deleteMany({
      where: { id: repo.id, companyId: req.user.companyId },
    })

    res.json({ success: true, message: `Repository "${repo.fullName}" removed` })
  } catch (err) {
    handleError(res, 'GitHub delete repository error:', err)
  }
})

// ---------- POST /api/github/repositories/:id/sync ----------
router.post('/repositories/:id/sync', async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid repository ID' })
    }

    // Verify active connection before starting background sync.
    await getActiveConnectionToken(req.user.companyId)

    const result = await enqueueRepositorySync({
      companyId: req.user.companyId,
      repoId: req.params.id,
      triggeredByUserId: req.user.userId,
    })

    if (!result.started) {
      if (result.reason === 'NOT_FOUND') {
        return res.status(404).json({ success: false, message: 'Repository not found' })
      }
      if (result.reason === 'ALREADY_SYNCING') {
        return res.status(409).json({ success: false, message: 'Synchronization is already in progress for this repository' })
      }
    }

    const updated = await prisma.gitHubRepository.findFirst({
      where: { id: req.params.id, companyId: req.user.companyId },
      include: { _count: { select: { documents: true } } },
    })

    res.status(202).json({
      success: true,
      message: 'Synchronization started',
      repository: updated ? publicRepository(updated) : null,
    })
  } catch (err) {
    handleError(res, 'GitHub sync repository error:', err)
  }
})

// ---------- GET /api/github/repositories/:id/sync-status ----------
router.get('/repositories/:id/sync-status', async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid repository ID' })
    }
    await recoverStaleSyncs({ companyId: req.user.companyId })

    const repo = await prisma.gitHubRepository.findFirst({
      where: { id: req.params.id, companyId: req.user.companyId },
      include: { _count: { select: { documents: true } } },
    })
    if (!repo) {
      return res.status(404).json({ success: false, message: 'Repository not found' })
    }

    res.json({
      success: true,
      syncStatus: repo.syncStatus,
      syncStartedAt: repo.syncStartedAt ?? null,
      lastSyncedAt: repo.lastSyncedAt ?? null,
      syncError: repo.syncError ?? null,
      lastSyncStats: repo.lastSyncStats ?? null,
      documentCount: repo._count?.documents ?? 0,
    })
  } catch (err) {
    handleError(res, 'GitHub sync status error:', err)
  }
})

export default router
