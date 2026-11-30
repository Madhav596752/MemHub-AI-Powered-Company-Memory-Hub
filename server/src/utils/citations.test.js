// Verified citation provenance shared by /api/ask and /api/search (pure functions).
import test from 'node:test'
import assert from 'node:assert/strict'
import { CITATION_SELECT, provenance, publicMetadata, safeHttpUrl } from './citations.js'

test('CITATION_SELECT asks PostgreSQL for exactly the provenance columns', () => {
  assert.deepEqual(Object.keys(CITATION_SELECT).sort(), ['id', 'originalName', 'source', 'sourceMetadata', 'sourceType', 'sourceUrl'])
})

test('GitHub row -> source, type, URL and display-safe metadata (repo, identifier) only', () => {
  const p = provenance({ source: 'GITHUB', sourceType: 'pull_request', sourceUrl: 'https://github.com/acme/widgets/pull/12', sourceMetadata: { resourceType: 'pull_request', repoName: 'acme/widgets', prNumber: 12, labels: ['bug', 3], secretToken: 'x', nested: { a: 1 } } })
  assert.deepEqual(p, { source: 'GITHUB', sourceType: 'pull_request', sourceUrl: 'https://github.com/acme/widgets/pull/12', sourceMetadata: { resourceType: 'pull_request', repoName: 'acme/widgets', prNumber: 12, labels: ['bug'] } })
})

test('uploads and unknown documents keep the old shape', () => {
  assert.deepEqual(provenance(null), { source: 'UPLOAD', sourceType: null, sourceUrl: null, sourceMetadata: null })
  assert.deepEqual(provenance({ source: null, sourceType: null, sourceUrl: null, sourceMetadata: null }), { source: 'UPLOAD', sourceType: null, sourceUrl: null, sourceMetadata: null })
})

test('only http(s) URLs can become links', () => {
  assert.equal(safeHttpUrl('https://github.com/a/b/issues/1'), 'https://github.com/a/b/issues/1')
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://x', '', null, undefined, 42, 'https://x/' + 'a'.repeat(2100)]) assert.equal(safeHttpUrl(bad), null)
  assert.equal(provenance({ source: 'GITHUB', sourceUrl: 'javascript:alert(1)' }).sourceUrl, null)
})

test('publicMetadata rejects non-objects and empty results', () => {
  for (const bad of [null, [], 'x', 1, {}, { unknown: 1 }]) assert.equal(publicMetadata(bad), null)
})
