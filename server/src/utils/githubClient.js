// GitHub REST API v3 client using native fetch (zero external dependencies).
// Never logs access tokens or Authorization headers.

const DEFAULT_API_URL = 'https://api.github.com'
const DEFAULT_TIMEOUT_MS = 15000
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/

export class GitHubApiError extends Error {
  constructor(message, status = 502, code = 'GITHUB_API_ERROR', extra = {}) {
    super(message)
    this.name = 'GitHubApiError'
    this.status = status
    this.code = code
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter
    if (extra.upstreamStatus !== undefined) this.upstreamStatus = extra.upstreamStatus
  }
}

export function githubConfig() {
  const timeout = Number.parseInt(process.env.GITHUB_API_TIMEOUT_MS ?? '', 10)
  return {
    apiUrl: (process.env.GITHUB_API_URL || DEFAULT_API_URL).trim().replace(/\/+$/, ''),
    timeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  }
}

// Parses "owner/repo" or "https://github.com/owner/repo(.git)" into { owner, name, fullName }.
// Rejects malformed values or path-traversal segments.
export function parseRepositoryInput(input) {
  let owner = ''
  let name = ''

  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) return null
    if (/^https?:\/\//i.test(trimmed)) {
      let url
      try {
        url = new URL(trimmed)
      } catch {
        return null
      }
      if (!/^(www\.)?github\.com$/i.test(url.hostname)) return null
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
      if (parts.length < 2) return null
      owner = parts[0]
      name = parts[1].replace(/\.git$/i, '')
    } else {
      const parts = trimmed.replace(/^\/+|\/+$/g, '').split('/')
      if (parts.length !== 2) return null
      owner = parts[0]
      name = parts[1].replace(/\.git$/i, '')
    }
  } else if (input && typeof input === 'object') {
    if (typeof input.url === 'string' && input.url.trim()) return parseRepositoryInput(input.url)
    if (typeof input.repository === 'string' && input.repository.trim()) return parseRepositoryInput(input.repository)
    owner = typeof input.owner === 'string' ? input.owner.trim() : ''
    name = typeof input.name === 'string' ? input.name.trim().replace(/\.git$/i, '') : ''
  }

  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') return null
  if (!SEGMENT_RE.test(owner) || !SEGMENT_RE.test(name)) return null
  return { owner, name, fullName: `${owner}/${name}` }
}

function parseNextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="([^"]+)"/)
    if (match && match[2] === 'next') return match[1]
  }
  return null
}

function formatResetTime(headers) {
  const reset = Number.parseInt(headers?.get?.('x-ratelimit-reset') ?? '', 10)
  if (!Number.isFinite(reset) || reset <= 0) return ''
  return ` (resets at ${new Date(reset * 1000).toISOString()})`
}

async function request(token, pathOrUrl) {
  if (typeof token !== 'string' || !token.trim()) {
    throw new GitHubApiError('GitHub access token is missing.', 401, 'GITHUB_AUTH_FAILED')
  }
  const { apiUrl, timeoutMs } = githubConfig()
  const url = pathOrUrl.startsWith('http://') || pathOrUrl.startsWith('https://')
    ? pathOrUrl
    : `${apiUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`

  let res
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'MemHub-Knowledge-Sync/1.0',
        Authorization: `Bearer ${token.trim()}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new GitHubApiError('GitHub API request timed out. Please try again.', 504, 'GITHUB_TIMEOUT')
    }
    throw new GitHubApiError('Could not reach GitHub API. Please check network connectivity and try again.', 502, 'GITHUB_NETWORK_ERROR')
  }

  const data = await res.json().catch(() => null)
  if (!res.ok) {
    const upstreamMsg = typeof data?.message === 'string' ? data.message : ''
    if (res.status === 401) {
      throw new GitHubApiError('GitHub rejected the Personal Access Token (invalid or expired).', 401, 'GITHUB_AUTH_FAILED', { upstreamStatus: 401 })
    }
    const remaining = res.headers?.get?.('x-ratelimit-remaining')
    const retryAfter = res.headers?.get?.('retry-after')
    if (res.status === 429 || (res.status === 403 && (remaining === '0' || retryAfter || /rate limit/i.test(upstreamMsg)))) {
      throw new GitHubApiError(
        `GitHub API rate limit exceeded${formatResetTime(res.headers)}. Please try again later.`,
        429,
        'GITHUB_RATE_LIMITED',
        { upstreamStatus: res.status, retryAfter: retryAfter ? Number.parseInt(retryAfter, 10) || undefined : undefined }
      )
    }
    if (res.status === 403) {
      throw new GitHubApiError(
        'GitHub denied access to this resource. Check that your Personal Access Token has the required repository permissions.',
        403,
        'GITHUB_PERMISSION_DENIED',
        { upstreamStatus: 403 }
      )
    }
    if (res.status === 404) {
      throw new GitHubApiError('GitHub resource was not found or is not accessible with this token.', 404, 'GITHUB_NOT_FOUND', { upstreamStatus: 404 })
    }
    if (res.status === 422) {
      throw new GitHubApiError(upstreamMsg || 'GitHub rejected the request parameters.', 400, 'GITHUB_VALIDATION_ERROR', { upstreamStatus: 422 })
    }
    throw new GitHubApiError('GitHub API returned an unexpected error. Please try again later.', 502, 'GITHUB_UPSTREAM_ERROR', { upstreamStatus: res.status })
  }

  return { data, headers: res.headers }
}

// Validates a PAT against GET /user and returns safe account metadata.
export async function validateToken(token) {
  const { data, headers } = await request(token, '/user')
  if (!data || typeof data.login !== 'string') {
    throw new GitHubApiError('GitHub returned an unexpected user response.', 502, 'GITHUB_UPSTREAM_ERROR')
  }
  const rawScopes = headers?.get?.('x-oauth-scopes') || ''
  const scopes = rawScopes
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    id: data.id,
    login: data.login,
    name: data.name || data.login,
    scopes,
  }
}

export async function getRepository(token, owner, repo) {
  const { data } = await request(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`)
  if (!data || !data.id || typeof data.full_name !== 'string') {
    throw new GitHubApiError('GitHub returned an unexpected repository response.', 502, 'GITHUB_UPSTREAM_ERROR')
  }
  return {
    githubRepoId: String(data.id),
    name: data.name,
    owner: data.owner?.login || owner,
    fullName: data.full_name,
    repoUrl: data.html_url,
    description: data.description || null,
    defaultBranch: data.default_branch || 'main',
    isPrivate: Boolean(data.private),
    // false = the Issues feature is switched off. GitHub then answers 410 for EVERY issue number, which must never be
    // mistaken for "that issue was deleted" (see probeIssue()).
    hasIssues: data.has_issues !== false,
    updatedAt: data.updated_at || null,
    pushedAt: data.pushed_at || null,
  }
}

export async function listAccessibleRepositories(token, { page = 1, perPage = 50 } = {}) {
  const safePage = Math.max(1, Math.min(Number(page) || 1, 20))
  const safePerPage = Math.max(1, Math.min(Number(perPage) || 50, 100))
  const { data } = await request(token, `/user/repos?sort=updated&direction=desc&per_page=${safePerPage}&page=${safePage}`)
  if (!Array.isArray(data)) return []
  return data.map((r) => ({
    githubRepoId: String(r.id),
    name: r.name,
    owner: r.owner?.login || '',
    fullName: r.full_name,
    repoUrl: r.html_url,
    description: r.description || null,
    defaultBranch: r.default_branch || 'main',
    isPrivate: Boolean(r.private),
  }))
}

// Generic paginated fetch following GitHub's Link rel="next" header, bounded by maxPages and optional stopWhen.
export async function fetchPaginated(token, initialPath, { maxPages = 5, stopWhen } = {}) {
  const items = []
  let nextUrl = initialPath
  let page = 0

  while (nextUrl && page < maxPages) {
    page += 1
    const { data, headers } = await request(token, nextUrl)
    if (!Array.isArray(data) || data.length === 0) break

    let stop = false
    for (const item of data) {
      if (stopWhen && stopWhen(item)) {
        stop = true
        break
      }
      items.push(item)
    }
    if (stop) break
    nextUrl = parseNextLink(headers?.get?.('link'))
  }

  return items
}

export async function getRepoTree(token, owner, repo, branch) {
  const { data } = await request(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(branch)}?recursive=1`
  )
  return {
    sha: data?.sha || null,
    truncated: Boolean(data?.truncated),
    tree: Array.isArray(data?.tree) ? data.tree : [],
  }
}

export async function getReadme(token, owner, repo, ref) {
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
  const { data } = await request(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme${query}`)
  if (!data || typeof data.content !== 'string') return null
  return {
    path: data.path || 'README.md',
    sha: data.sha || null,
    size: data.size ?? 0,
    htmlUrl: data.html_url || null,
    text: Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8'),
  }
}

export async function getBlobText(token, owner, repo, sha) {
  const { data } = await request(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(sha)}`)
  if (!data || typeof data.content !== 'string') return ''
  if (data.encoding === 'base64') {
    return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8')
  }
  return data.content
}

export async function listRepoIssues(token, owner, repo, { since, maxPages = 5 } = {}) {
  const params = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'desc', per_page: '100' })
  if (since) params.set('since', since)
  const items = await fetchPaginated(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params}`, { maxPages })
  // GitHub's /issues endpoint includes pull requests; exclude them here so PRs are handled separately.
  return items.filter((item) => !item.pull_request)
}

// Does one issue / pull request (a pull request is also an issue to GitHub) still exist?  -> 'exists' | 'deleted' | 'unknown'
//   'exists'   200. A transferred issue is a 301 that fetch follows to the new repository: it still exists, so it is kept.
//   'deleted'  410 Gone, which GitHub documents as the answer for an issue that was deleted from a repository the token can
//              read. This is the ONLY proof of deletion. The caller must already know that the repository itself is readable
//              and that its Issues feature is on (410 is also what every issue number answers when Issues are switched off).
//   'unknown'  404: GitHub uses it for "no access" and for "transferred to / deleted from a repository you cannot read", so
//              it is NOT evidence of deletion.
// Every other failure (rate limit, rejected token, 5xx, network) is thrown unchanged: the caller treats it as "could not check".
export async function probeIssue(token, owner, repo, issueNumber) {
  try {
    await request(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(issueNumber)}`)
    return 'exists'
  } catch (err) {
    if (err instanceof GitHubApiError) {
      if (err.upstreamStatus === 410) return 'deleted'
      if (err.code === 'GITHUB_NOT_FOUND') return 'unknown'
    }
    throw err
  }
}

export async function listIssueComments(token, owner, repo, issueNumber, { maxPages = 2 } = {}) {
  return fetchPaginated(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${encodeURIComponent(issueNumber)}/comments?per_page=100`,
    { maxPages }
  )
}

export async function listRepoPullRequests(token, owner, repo, { since, maxPages = 5 } = {}) {
  const params = new URLSearchParams({ state: 'all', sort: 'updated', direction: 'desc', per_page: '100' })
  const sinceMs = since ? new Date(since).getTime() : null
  return fetchPaginated(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${params}`, {
    maxPages,
    stopWhen: sinceMs ? (pr) => new Date(pr.updated_at).getTime() <= sinceMs : undefined,
  })
}

export async function listPullReviewComments(token, owner, repo, prNumber, { maxPages = 2 } = {}) {
  return fetchPaginated(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${encodeURIComponent(prNumber)}/comments?per_page=100`,
    { maxPages }
  )
}

export async function listRepoCommits(token, owner, repo, { sha, since, stopSha, maxPages = 2 } = {}) {
  const params = new URLSearchParams({ per_page: '100' })
  if (sha) params.set('sha', sha)
  if (since) params.set('since', since)
  return fetchPaginated(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?${params}`, {
    maxPages,
    stopWhen: stopSha ? (commit) => commit.sha === stopSha : undefined,
  })
}
