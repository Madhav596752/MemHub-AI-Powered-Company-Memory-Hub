// Meeting intelligence in the knowledge graph: facts from the AI-summary lines of a meeting, evidence tied to the exact line, and the
// same person / project / technology across meetings (and spelling variants) becoming ONE graph entity - but never across companies.
import test from 'node:test'
import assert from 'node:assert/strict'
import { meetingStructuredExtractions } from './meetingGraph.js'
import { buildIngestPayload } from './graphStore.js'
import { renderAnalysisSections } from './meetingAnalysis.js'

const doc = (id, title, extra = {}) => ({ id, source: 'MEETING', sourceMetadata: { resourceType: 'meeting', meetingTitle: title, attendees: ['Priya Rao', 'Sam Lee'], organizer: 'Sam Lee' }, ...extra })
const chunk = (text, chunkIndex = 0) => ({ chunkIndex, text, startChar: 0, endChar: text.length })

// text exactly as the pipeline writes it
const sections = (over = {}) => renderAnalysisSections({
  summary: { overview: 'o', discussionPoints: [], decisions: [{ text: 'Adopt PostgreSQL for the audit store' }], problems: [], solutions: [], announcements: [], pendingTasks: [], nextSteps: [] },
  insights: { unresolvedQuestions: [], dependencies: [{ from: { name: 'Apollo', type: 'PROJECT' }, to: { name: 'Redis', type: 'TECHNOLOGY' }, description: 'needs the cluster' }] },
  actionItems: [{ description: 'Update the runbook', assignee: 'Priya Rao', deadlineText: 'by Friday', project: 'Apollo', priority: 'HIGH' }, { description: 'Book a room', assignee: 'Sam Lee' }, { description: 'No owner task', project: 'Apollo' }],
  ...over,
})
const ex = (d, text) => meetingStructuredExtractions(d, [chunk(text)])
const rels = (extractions) => extractions.flatMap((e) => e.relationships.map((r) => ({ ...r, from: e.entities.find((x) => x.id === r.source), to: e.entities.find((x) => x.id === r.target) })))

test('action items with an assignee AND a project become ASSIGNED_TO facts; the evidence is the exact line in the text', () => {
  const text = sections()
  const found = rels(ex(doc('d1', 'Apollo kickoff'), text)).filter((r) => r.type === 'ASSIGNED_TO')
  assert.equal(found.length, 1, 'the task without a project, the task without an assignee and the one with neither add nothing')
  const [f] = found
  assert.deepEqual([f.from.type, f.from.text, f.to.type, f.to.text], ['PERSON', 'Priya Rao', 'PROJECT', 'Apollo'])
  assert.ok(text.includes(f.evidence), 'evidence occurs verbatim in the indexed chunk')
  assert.equal(f.evidence, '- [Priya Rao] Update the runbook (deadline: by Friday; project: Apollo; priority: HIGH)')
})

test('decisions become DECISION -MENTIONED_IN-> meeting; dependencies become DEPENDS_ON between typed entities', () => {
  const text = sections()
  const all = rels(ex(doc('d1', 'Apollo kickoff'), text))
  const dec = all.find((r) => r.trigger === 'meeting_decision')
  assert.deepEqual([dec.type, dec.from.type, dec.from.text, dec.to.type, dec.to.text], ['MENTIONED_IN', 'DECISION', 'Adopt PostgreSQL for the audit store', 'MEETING', 'Apollo kickoff'])
  assert.ok(text.includes(dec.evidence))
  const dep = all.find((r) => r.type === 'DEPENDS_ON')
  assert.deepEqual([dep.from.type, dep.from.text, dep.to.type, dep.to.text], ['PROJECT', 'Apollo', 'TECHNOLOGY', 'Redis'])
  assert.ok(text.includes(dep.evidence))
})

test('every fact has evidence that is really inside its chunk, a valid relation type and a confidence', () => {
  const text = sections()
  for (const r of rels(ex(doc('d1', 'T'), text))) {
    assert.ok(text.includes(r.evidence)); assert.ok(r.evidence.length <= 300)
    assert.ok(['ASSIGNED_TO', 'MENTIONED_IN', 'DEPENDS_ON', 'ATTENDED', 'ORGANIZED'].includes(r.type) || r.trigger, r.type)
    assert.ok(r.confidence > 0 && r.confidence <= 1)
  }
})

test('plain meetings (typed notes, transcript only) produce exactly what they did before: no summary-line facts', () => {
  const out = ex(doc('d2', 'Notes'), 'Priya: We decided to adopt Redis.\nSam: I will update the runbook.')
  assert.equal(rels(out).filter((r) => ['ASSIGNED_TO', 'DEPENDS_ON'].includes(r.type) || r.trigger === 'meeting_decision').length, 0)
  const inline = ex(doc('d3', 'Notes'), 'Someone said: - Decision: ship it on Friday\n- not a dependency line [PROJECT] depends on')
  assert.equal(rels(inline).filter((r) => r.trigger === 'meeting_decision' || r.type === 'DEPENDS_ON').length, 0, 'only whole lines in the exact format count')
  const real = ex(doc('d4', 'Notes'), '- Decision: ship it on Friday')
  assert.equal(rels(real).filter((r) => r.trigger === 'meeting_decision').length, 1)
})

test('ONE entity for the same person / project / technology in several meetings (and for spelling variants) - no duplicates', () => {
  const build = (companyId, d, text) => buildIngestPayload(companyId, d, [chunk(text)], ex(d, text))
  const m1 = build('c1', doc('d1', 'Apollo kickoff'), sections())
  const m2 = build('c1', doc('d2', 'Sprint review'), sections({ actionItems: [{ description: 'Fix login', assignee: 'priya  RAO', deadlineText: null, project: 'APOLLO', priority: null }] }))
  const uid = (payload, type, name) => payload.entityRows.find((e) => e.type === type && e.name.toLowerCase().replace(/\s+/g, ' ') === name)?.uid
  for (const [type, name] of [['PERSON', 'priya rao'], ['PROJECT', 'apollo']]) {
    assert.ok(uid(m1, type, name), `${type} ${name} in meeting 1`)
    assert.equal(uid(m1, type, name), uid(m2, type, name), `${type} ${name} is the SAME node in both meetings`)
  }
  const allUids = new Set([...m1.entityRows, ...m2.entityRows].map((e) => e.uid))
  assert.equal(allUids.size, new Set([...m1.entityRows.map((e) => e.uid), ...m2.entityRows.map((e) => e.uid)]).size)
  // the two meetings themselves stay separate nodes
  assert.notEqual(m1.entityRows.find((e) => e.type === 'MEETING').uid, m2.entityRows.find((e) => e.type === 'MEETING').uid)
})

test('the same names in ANOTHER company are different graph entities (company isolation of the graph)', () => {
  const text = sections()
  const a = buildIngestPayload('company-A', doc('d1', 'Apollo kickoff'), [chunk(text)], ex(doc('d1', 'Apollo kickoff'), text))
  const b = buildIngestPayload('company-B', doc('d9', 'Apollo kickoff'), [chunk(text)], ex(doc('d9', 'Apollo kickoff'), text))
  const uidsA = new Set(a.entityRows.map((e) => e.uid))
  assert.ok(b.entityRows.length > 0 && b.entityRows.every((e) => !uidsA.has(e.uid)))
  assert.ok(a.entityRows.every((e) => e.uid.startsWith('company-A:')) && b.entityRows.every((e) => e.uid.startsWith('company-B:')))
})
