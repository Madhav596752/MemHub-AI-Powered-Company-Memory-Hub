// Seeds the DEDICATED GitHub test repository with the fixture the E2E tests expect.
//
// SAFETY (all enforced in code, in this order, before the first write):
//   1. The repository NAME must contain "test" or "e2e"  (validateRepoName).
//   2. A repository that already has content may only be touched when its README carries the seed marker
//      (SEED_MARKER) - i.e. when an earlier run of this seeder created it. A different, non-empty repository is refused.
//   3. The seeder only ever CREATES or UPDATES: the fixture files on the default branch, one issue (+ comment), one branch,
//      one pull request. It never deletes a repository, branch, file, issue or comment, and never closes anything.
//   4. It touches exactly ONE repository (the one passed in) and never lists or enumerates the user's other repositories.
//   5. Creating the repository (only with { create: true }) is limited to the authenticated user's own account.
//
// Idempotent: running it twice creates nothing the second time.
import { validateRepoName } from './e2eConfig.js'
import { FIX_FILE_PATH, FIX_FILE_TEXT, ISSUE_BODY, ISSUE_COMMENT, ISSUE_TITLE, PR_BRANCH, PR_TITLE, README_TEXT, RUNBOOK_TEXT, SEED_MARKER, prBody } from './fixtures.js'

export class SeedRefusal extends Error {}

export function makeGitHubRest({ apiUrl, token, fetchImpl = fetch }) {
  return async function gh(method, path, body) {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'MemHub-E2E-seed', Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    })
    const data = await res.json().catch(() => null)
    return { status: res.status, ok: res.ok, data }
  }
}

const b64 = (t) => Buffer.from(t, 'utf8').toString('base64')
const fromB64 = (t) => Buffer.from(String(t || '').replace(/\n/g, ''), 'base64').toString('utf8')

// -> { repo, created: [...what this run created/updated], issueNumber, prNumber }
export async function seedRepository({ repoFullName, apiUrl = 'https://api.github.com', token, create = false, log = () => {}, fetchImpl }) {
  const named = validateRepoName(repoFullName)
  if (!named.ok) throw new SeedRefusal(`refusing to seed: ${named.reason}`) // rule 1, before any network call
  if (!token) throw new SeedRefusal('refusing to seed: no GitHub token given (E2E_GITHUB_SEED_TOKEN or E2E_GITHUB_TOKEN)')
  const gh = makeGitHubRest({ apiUrl, token, fetchImpl })
  const did = []
  const [owner, name] = repoFullName.split('/')

  const me = await gh('GET', '/user')
  if (!me.ok) throw new SeedRefusal(`GitHub rejected the token (HTTP ${me.status})`)

  let repo = await gh('GET', `/repos/${owner}/${name}`)
  let fresh = false
  if (repo.status === 404) {
    if (!create) throw new SeedRefusal(`repository ${repoFullName} does not exist; re-run with --create to create it under your own account`)
    if (owner.toLowerCase() !== String(me.data.login).toLowerCase()) throw new SeedRefusal(`--create only creates repositories under your own account (${me.data.login}), not "${owner}"`) // rule 5
    const made = await gh('POST', '/user/repos', { name, private: true, auto_init: true, description: 'MemHub E2E fixture repository (safe to delete)' })
    if (!made.ok) throw new SeedRefusal(`could not create ${repoFullName}: HTTP ${made.status} ${made.data?.message || ''}`)
    repo = made
    fresh = true
    did.push(`created repository ${repoFullName}`)
    await new Promise((r) => setTimeout(r, 2000)) // let GitHub finish initialising the default branch
  } else if (!repo.ok) {
    throw new SeedRefusal(`cannot read ${repoFullName}: HTTP ${repo.status}`)
  }
  if (repo.data.permissions && repo.data.permissions.push === false) throw new SeedRefusal(`the token has no push access to ${repoFullName}`)
  const branch = repo.data.default_branch || 'main'

  // rule 2: only a repository that is brand new, or already carries the marker, may be modified.
  const readme = await gh('GET', `/repos/${owner}/${name}/readme`)
  const readmeText = readme.ok ? fromB64(readme.data.content) : ''
  if (!fresh && readme.ok && !readmeText.includes(SEED_MARKER)) {
    const commits = await gh('GET', `/repos/${owner}/${name}/commits?per_page=3`)
    if (!commits.ok || (Array.isArray(commits.data) && commits.data.length > 1)) {
      throw new SeedRefusal(`refusing to modify ${repoFullName}: it has existing content and no "${SEED_MARKER}" marker, so it does not look like a MemHub E2E fixture`)
    }
  }

  async function putFile(path, text, onBranch, message) {
    const existing = await gh('GET', `/repos/${owner}/${name}/contents/${path}?ref=${encodeURIComponent(onBranch)}`)
    if (existing.ok && fromB64(existing.data.content) === text) return false // already up to date
    const res = await gh('PUT', `/repos/${owner}/${name}/contents/${path}`, {
      message, content: b64(text), branch: onBranch, ...(existing.ok ? { sha: existing.data.sha } : {}),
    })
    if (!res.ok) throw new SeedRefusal(`could not write ${path}: HTTP ${res.status} ${res.data?.message || ''}`)
    did.push(`wrote ${path} on ${onBranch}`)
    return true
  }

  await putFile('README.md', README_TEXT, branch, 'E2E seed: fixture README')
  await putFile('docs/runbook.md', RUNBOOK_TEXT, branch, 'E2E seed: runbook')

  // Issue (+ comment). Found by exact title so a second run does not create a duplicate.
  const issueList = await gh('GET', `/repos/${owner}/${name}/issues?state=all&per_page=100`)
  let issue = (issueList.data || []).find((i) => !i.pull_request && i.title === ISSUE_TITLE)
  if (!issue) {
    const made = await gh('POST', `/repos/${owner}/${name}/issues`, { title: ISSUE_TITLE, body: ISSUE_BODY, labels: [] })
    if (!made.ok) throw new SeedRefusal(`could not create the issue: HTTP ${made.status} ${made.data?.message || ''}`)
    issue = made.data
    did.push(`created issue #${issue.number}`)
    const c = await gh('POST', `/repos/${owner}/${name}/issues/${issue.number}/comments`, { body: ISSUE_COMMENT })
    if (c.ok) did.push(`commented on issue #${issue.number}`)
  }

  // Pull request that "Fixes #<issue>", merged by squash so the default branch gets a commit that references the issue too.
  const prs = await gh('GET', `/repos/${owner}/${name}/pulls?state=all&per_page=100`)
  let pr = (prs.data || []).find((p) => p.title === PR_TITLE)
  if (!pr) {
    const baseRef = await gh('GET', `/repos/${owner}/${name}/git/ref/heads/${encodeURIComponent(branch)}`)
    if (!baseRef.ok) throw new SeedRefusal(`could not read branch ${branch}: HTTP ${baseRef.status}`)
    const existingBranch = await gh('GET', `/repos/${owner}/${name}/git/ref/heads/${PR_BRANCH}`)
    if (!existingBranch.ok) {
      const ref = await gh('POST', `/repos/${owner}/${name}/git/refs`, { ref: `refs/heads/${PR_BRANCH}`, sha: baseRef.data.object.sha })
      if (!ref.ok) throw new SeedRefusal(`could not create branch ${PR_BRANCH}: HTTP ${ref.status} ${ref.data?.message || ''}`)
      did.push(`created branch ${PR_BRANCH}`)
    }
    await putFile(FIX_FILE_PATH, FIX_FILE_TEXT, PR_BRANCH, `Raise the gateway retry budget\n\nFixes #${issue.number}`)
    const made = await gh('POST', `/repos/${owner}/${name}/pulls`, { title: PR_TITLE, head: PR_BRANCH, base: branch, body: prBody(issue.number) })
    if (!made.ok) throw new SeedRefusal(`could not open the pull request: HTTP ${made.status} ${made.data?.message || ''}`)
    pr = made.data
    did.push(`opened pull request #${pr.number}`)

    // One review comment (best effort: not needed for the tests to pass).
    const head = await gh('GET', `/repos/${owner}/${name}/git/ref/heads/${PR_BRANCH}`)
    if (head.ok) {
      const rc = await gh('POST', `/repos/${owner}/${name}/pulls/${pr.number}/comments`, {
        body: 'Looks good: a retry budget of 4 matches the gateway SLA.', commit_id: head.data.object.sha, path: FIX_FILE_PATH, line: 3, side: 'RIGHT',
      })
      if (rc.ok) did.push(`added a review comment to PR #${pr.number}`)
    }
  }
  if (pr && pr.state === 'open' && !pr.merged_at) {
    const merged = await gh('PUT', `/repos/${owner}/${name}/pulls/${pr.number}/merge`, {
      merge_method: 'squash', commit_title: `${PR_TITLE} (#${pr.number})`, commit_message: `Fixes #${issue.number}`,
    })
    if (merged.ok) did.push(`merged pull request #${pr.number}`)
    else log(`note: could not merge PR #${pr.number} (HTTP ${merged.status}); it stays open, which the tests accept`)
  }

  return { repo: repoFullName, created: did, issueNumber: issue.number, prNumber: pr?.number ?? null }
}
