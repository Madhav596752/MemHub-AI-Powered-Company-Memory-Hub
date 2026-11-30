// Structured GitHub facts for the knowledge graph (pure functions).
import test from 'node:test'
import assert from 'node:assert/strict'
import { githubStructuredExtractions, mergeStructuredExtractions, repoScopeOf } from './githubGraph.js'

const row = (sourceMetadata, over = {}) => ({ source: 'GITHUB', sourceMetadata, ...over })
const issueText = '# Issue #7: Login fails\n\n- Repository: acme/widgets\n- State: open\n- Author: @priya\n- Labels: bug\n\n## Description\nUsers cannot log in.'
const prText = '# Pull Request #12: Fix login\n\n- Repository: acme/widgets\n- Author: @omar\n\n## Description\nThis change is large.\nFixes #7 and closes #8.\nSee also fixed #7 again.'
const chunksOf = (text) => [{ chunkIndex: 0, text }]

test('repoScopeOf: only a GitHub row with a well-formed owner/name is a repository scope', () => {
  assert.equal(repoScopeOf(row({ repoName: 'acme/widgets' })), 'acme/widgets')
  assert.equal(repoScopeOf({ source: 'UPLOAD', sourceMetadata: { repoName: 'acme/widgets' } }), null)
  assert.equal(repoScopeOf(row({ repoName: 'not a repo' })), null)
  assert.equal(repoScopeOf(row({ repoName: 'a/b/c' })), null)
  assert.equal(repoScopeOf(row(null)), null)
  assert.equal(repoScopeOf(null), null)
  assert.equal(repoScopeOf({ id: 'x', companyId: 'c', originalName: 'n', extractedText: 't' }), null, 'a row loaded without provenance columns')
})

test('issue: author -CREATED-> issue, evidence is the real Author line', () => {
  const [ex] = githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'issue', issueNumber: 7, author: 'priya' }), chunksOf(issueText))
  assert.equal(ex.chunkIndex, 0)
  assert.deepEqual(ex.entities.map((e) => [e.id, e.type, e.text]), [['gh_item', 'ISSUE', 'Issue #7'], ['gh_author', 'PERSON', '@priya']])
  assert.equal(ex.relationships.length, 1)
  const [r] = ex.relationships
  assert.deepEqual([r.source, r.type, r.target, r.evidence, r.trigger], ['gh_author', 'CREATED', 'gh_item', '- Author: @priya', 'github_metadata'])
  assert.ok(issueText.includes(r.evidence))
  assert.ok(r.confidence < 0.9, 'structured hub facts rank below typical NLP facts')
})

test('pull request: author edge and closing keywords (fixes / closes / fixed), each with its own source line', () => {
  const [ex] = githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'pull_request', prNumber: 12, author: 'omar' }), chunksOf(prText))
  assert.equal(ex.entities.find((e) => e.id === 'gh_item').text, 'PR #12')
  const resolved = ex.relationships.filter((r) => r.type === 'RESOLVED')
  assert.deepEqual(resolved.map((r) => r.target).sort(), ['gh_ref_7', 'gh_ref_8'], '"#7" is mentioned twice but linked once')
  assert.ok(resolved.every((r) => r.source === 'gh_item' && prText.includes(r.evidence)))
  assert.equal(resolved.find((r) => r.target === 'gh_ref_7').evidence, 'Fixes #7 and closes #8.')
  assert.ok(ex.relationships.some((r) => r.type === 'CREATED' && r.source === 'gh_author'))
})

test('commit: "Closes #N" and the commit entity name', () => {
  const text = '# Commit c0ffee1: Fix\n\n- Author: Omar (@omar)\n\n## Message\nFix redirect\n\nCloses #7'
  const [ex] = githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'commit', commitSha: 'C0FFEE1234567890', author: '@omar' }), chunksOf(text))
  assert.equal(ex.entities.find((e) => e.id === 'gh_item').text, 'Commit c0ffee1')
  assert.ok(ex.relationships.some((r) => r.type === 'RESOLVED' && r.evidence === 'Closes #7'))
  assert.ok(ex.relationships.some((r) => r.type === 'CREATED' && r.evidence === '- Author: Omar (@omar)'))
})

test('an issue never "fixes" other issues; a plain author name or "unknown" is not turned into a person', () => {
  const text = '# Issue #7: x\n\n- Author: @unknown\n\nThis fixes #3 somehow.'
  assert.deepEqual(githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'issue', issueNumber: 7, author: 'unknown' }), chunksOf(text)), [])
  const commitText = '# Commit abc1234: x\n\n- Author: Priya Sharma\n\n## Message\nplain'
  assert.deepEqual(githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'commit', commitSha: 'abc1234def', author: 'Priya Sharma' }), chunksOf(commitText)), [])
})

test('nothing is produced for uploads, README/doc/repo documents, bad ids or without a repo', () => {
  const meta = { repoName: 'acme/widgets', resourceType: 'issue', issueNumber: 7, author: 'priya' }
  assert.deepEqual(githubStructuredExtractions({ source: 'UPLOAD', sourceMetadata: meta }, chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, resourceType: 'readme' }), chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, issueNumber: '7' }), chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, issueNumber: -1 }), chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, repoName: undefined }), chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, resourceType: 'commit', commitSha: 'zzzzzzz' }), chunksOf(issueText)), [])
  assert.deepEqual(githubStructuredExtractions(row({ ...meta, author: '@a b; DROP' }), chunksOf('# Issue #7\n- Author: @a b; DROP')), [])
})

test('a relationship found in a later chunk is attached to THAT chunk (its evidence lives there)', () => {
  const chunks = [{ chunkIndex: 0, text: prText.split('Fixes')[0] }, { chunkIndex: 1, text: 'more text. Resolves #9 here.\nOther.' }]
  const out = githubStructuredExtractions(row({ repoName: 'acme/widgets', resourceType: 'pull_request', prNumber: 12, author: 'omar' }), chunks)
  assert.deepEqual(out.map((e) => e.chunkIndex), [0, 1])
  assert.equal(out[1].relationships[0].evidence, 'more text. Resolves #9 here.')
})

test('mergeStructuredExtractions: structured entities first, NLP data kept, unknown chunks never invented, input not mutated', () => {
  const nlp = [{ chunkId: 'd:0', chunkIndex: 0, entities: [{ id: 'entity_1', text: 'Pull Request #12', type: 'ISSUE' }], relationships: [] }]
  const structured = [{ chunkIndex: 0, entities: [{ id: 'gh_item', text: 'PR #12', type: 'ISSUE' }], relationships: [{ source: 'gh_item', target: 'gh_item', type: 'CREATED', evidence: 'x', confidence: 0.6 }] }, { chunkIndex: 5, entities: [], relationships: [] }]
  const merged = mergeStructuredExtractions(nlp, structured)
  assert.deepEqual(merged[0].entities.map((e) => e.id), ['gh_item', 'entity_1'])
  assert.equal(merged[0].chunkId, 'd:0')
  assert.equal(merged.length, 1)
  assert.equal(nlp[0].entities.length, 1, 'input untouched')
  assert.equal(mergeStructuredExtractions(nlp, []), nlp)
})
