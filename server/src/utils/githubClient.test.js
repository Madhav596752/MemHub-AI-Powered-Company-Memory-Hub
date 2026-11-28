// githubClient.js against a MOCKED GitHub API (globalThis.fetch is replaced). No credentials needed.
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { FakeGitHub, OTHER_PAT, VALID_PAT } from '../test-helpers/githubWorld.js'
import { GitHubApiError, getRepository, listAccessibleRepositories, parseRepositoryInput, validateToken } from './githubClient.js'

const gh = new FakeGitHub()
gh.install()
after(() => gh.uninstall())
beforeEach(() => { gh.rateLimited = false; gh.calls.length = 0 })

test('parseRepositoryInput accepts owner/name, URLs, .git suffix and objects', () => {
  assert.deepEqual(parseRepositoryInput('acme/widgets'), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
  assert.deepEqual(parseRepositoryInput(' https://github.com/acme/widgets '), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
  assert.deepEqual(parseRepositoryInput('https://github.com/acme/widgets.git'), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
  assert.deepEqual(parseRepositoryInput('https://www.github.com/acme/widgets/issues/3'), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
  assert.deepEqual(parseRepositoryInput({ owner: 'acme', name: 'widgets' }), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
  assert.deepEqual(parseRepositoryInput({ repository: 'acme/widgets' }), { owner: 'acme', name: 'widgets', fullName: 'acme/widgets' })
})

test('parseRepositoryInput rejects malformed input, other hosts and path traversal', () => {
  for (const bad of ['', '   ', 'acme', 'a/b/c', '../etc', 'acme/..', './x', 'acme/wid gets', 'acme/wid;gets', 'https://evil.com/acme/widgets', 'https://github.com/acme', 'ftp://github.com/a/b', null, undefined, 42, {}, { owner: 'a' }]) {
    assert.equal(parseRepositoryInput(bad), null, `should reject ${JSON.stringify(bad)}`)
  }
})

test('validateToken: a valid PAT returns the account and its scopes', async () => {
  const user = await validateToken(VALID_PAT)
  assert.equal(user.login, 'octo')
  assert.equal(user.id, 1)
  assert.deepEqual(user.scopes, ['repo', 'read:org'])
})

test('validateToken: an invalid PAT -> GITHUB_AUTH_FAILED and the token is not in the error', async () => {
  await assert.rejects(validateToken('ghp_invalid'), (e) => e instanceof GitHubApiError && e.code === 'GITHUB_AUTH_FAILED' && e.status === 401 && !e.message.includes('ghp_invalid'))
})

test('validateToken: a missing token fails locally without calling GitHub', async () => {
  await assert.rejects(validateToken(''), (e) => e.code === 'GITHUB_AUTH_FAILED')
  assert.equal(gh.calls.length, 0)
})

test('rate limiting is reported as GITHUB_RATE_LIMITED (429), not as an auth failure', async () => {
  gh.rateLimited = true
  await assert.rejects(validateToken(VALID_PAT), (e) => e.code === 'GITHUB_RATE_LIMITED' && e.status === 429)
})

test('getRepository maps the GitHub payload; unknown repo -> GITHUB_NOT_FOUND', async () => {
  const repo = await getRepository(VALID_PAT, 'acme', 'widgets')
  assert.equal(repo.githubRepoId, '4242')
  assert.equal(repo.fullName, 'acme/widgets')
  assert.equal(repo.defaultBranch, 'main')
  assert.equal(repo.isPrivate, false)
  await assert.rejects(getRepository(VALID_PAT, 'acme', 'missing'), (e) => e.code === 'GITHUB_NOT_FOUND')
})

test('listAccessibleRepositories returns the picker data', async () => {
  const repos = await listAccessibleRepositories(OTHER_PAT)
  assert.equal(repos[0].fullName, 'acme/widgets')
  assert.equal(typeof repos[0].githubRepoId, 'string')
})

test('requests send the token only in the Authorization header, never in the URL', async () => {
  await validateToken(VALID_PAT)
  assert.ok(gh.calls.every((c) => !c.search.includes('ghp_') && !c.path.includes('ghp_')))
  assert.equal(gh.calls[0].token, VALID_PAT)
})
