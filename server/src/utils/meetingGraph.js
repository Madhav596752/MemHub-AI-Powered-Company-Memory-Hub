// Structured meeting facts for the EXISTING knowledge graph (same idea as githubGraph.js: no second graph, no second pipeline).
//
// The NLP service reads prose. A meeting document also states who was there as a header line ("- Attendees: Priya Rao, Sam Lee")
// that prose extraction does not turn into facts. This module turns exactly those header lines into the same
// {entities, relationships} shape the NLP service returns, so they go through the SAME buildIngestPayload() ->
// replaceDocumentGraph() path, with the same company scoping and per-document replacement (re-index / delete leave nothing stale).
//
// Facts written (confidence 0.6, below typical NLP confidence, so they never crowd out prose facts):
//   attendee  -MENTIONED_IN-> Meeting   evidence: the real "Attendees:" line (or the part of it around the name)
//   organizer -CREATED->      Meeting   evidence: the real "Organizer:" line
// Names come from the PostgreSQL Document row (sourceMetadata written by meetings.js), and a person is only added when
// the name really occurs on that line of the chunk being indexed, so every fact can be checked against the original text.
//
// Meeting intelligence (recordings with an AI summary): the indexed document also contains lines written by
// meetingAnalysis.js in a fixed format. Three of them are turned into facts, again only when the exact line is in the chunk:
//   "- [Priya Rao] Update the runbook (project: Apollo; ...)"   Priya Rao -ASSIGNED_TO-> Apollo      (needs an assignee AND a project)
//   "- Decision: Adopt Redis for caching"                        Decision   -MENTIONED_IN-> Meeting
//   "- Apollo [PROJECT] depends on Redis [TECHNOLOGY] — ..."     Apollo     -DEPENDS_ON->   Redis
// Those lines were verified against the transcript before they were written (meetingAnalysis.js), so a fact here is as
// trustworthy as the transcript quote behind it. The same person / project / technology in several meetings becomes ONE
// graph entity (identity = company + type + normalized name, see graphIdentity.js): no duplicates.
//
// Pure functions, no I/O.

const LINE_MAX = 300
const HEADER_CONFIDENCE = 0.6

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// Title of the meeting a MEETING document describes, from the verified row; null for every other document.
export function meetingTitleOf(doc) {
  if (!doc || doc.source !== 'MEETING' || !isObj(doc.sourceMetadata) || doc.sourceMetadata.resourceType !== 'meeting') return null
  const title = doc.sourceMetadata.meetingTitle
  return typeof title === 'string' && title.trim() ? title.trim() : null
}

// At most LINE_MAX characters of `line`, centred on [from, to) when the line is longer.
function windowAround(line, from, to) {
  if (line.length <= LINE_MAX) return line
  const start = Math.max(0, Math.min(from - 40, line.length - LINE_MAX))
  return line.slice(start, start + LINE_MAX)
}

const ent = (id, text, type) => ({ id, text, type, normalized: text, confidence: 1, startChar: null, endChar: null })
const person = (id, text) => ent(id, text, 'PERSON')

const ENTITY_TYPES = 'PROJECT|TECHNOLOGY|PERSON|TEAM|SERVICE|PRODUCT'
const ACTION_WITH_PROJECT = /^- \[([^\]]{1,100})\] .*\(([^)]*\bproject: ([^;)]{1,100})[^)]*)\)$/gm
const DECISION_LINE = /^- Decision: (.{3,300})$/gm
const DEPENDENCY_LINE = new RegExp(`^- (.{1,100}?) \\[(${ENTITY_TYPES})\\] depends on (.{1,100}?) \\[(${ENTITY_TYPES})\\](?: — .*)?$`, 'gm')

// doc:    Document row ({ source, sourceMetadata, ... })
// chunks: the chunks that are being sent to NLP and written to the graph ([{ chunkIndex, text }])
// -> [{ chunkIndex, entities, relationships }]  (same shape as nlpClient's validated extractions; ids start with "mt_")
export function meetingStructuredExtractions(doc, chunks) {
  const title = meetingTitleOf(doc)
  if (!title) return []
  const meta = doc.sourceMetadata
  const attendees = Array.isArray(meta.attendees) ? meta.attendees.filter((a) => typeof a === 'string' && a.trim()) : []
  const organizer = typeof meta.organizer === 'string' && meta.organizer.trim() ? meta.organizer.trim() : null

  const meeting = { id: 'mt_meeting', text: title, type: 'MEETING', normalized: title, confidence: 1, startChar: null, endChar: null }
  const byChunk = new Map()
  const slot = (chunk) => {
    let ex = byChunk.get(chunk.chunkIndex)
    if (!ex) {
      ex = { chunkIndex: chunk.chunkIndex, entities: [{ ...meeting }], relationships: [] }
      byChunk.set(chunk.chunkIndex, ex)
    }
    return ex
  }

  // 1. attendees: only from the header line, which exists once (in the first chunk that contains it).
  if (attendees.length) {
    for (const chunk of chunks) {
      const m = /^- Attendees: .*$/m.exec(chunk.text)
      if (!m) continue
      const line = m[0]
      const ex = slot(chunk)
      attendees.forEach((name, i) => {
        const at = line.indexOf(name)
        if (at === -1) return // not on this (possibly cut) line: no evidence here, no fact
        const id = `mt_attendee_${i}`
        ex.entities.push(person(id, name))
        ex.relationships.push({ source: id, target: 'mt_meeting', type: 'MENTIONED_IN', confidence: HEADER_CONFIDENCE, evidence: windowAround(line, at, at + name.length), trigger: 'meeting_attendees' })
      })
      break
    }
  }

  // 2. organizer.
  if (organizer) {
    for (const chunk of chunks) {
      const m = /^- Organizer: .*$/m.exec(chunk.text)
      if (!m || !m[0].includes(organizer)) continue
      const ex = slot(chunk)
      ex.entities.push(person('mt_organizer', organizer))
      ex.relationships.push({ source: 'mt_organizer', target: 'mt_meeting', type: 'CREATED', confidence: HEADER_CONFIDENCE, evidence: m[0].trim().slice(0, LINE_MAX), trigger: 'meeting_organizer' })
      break
    }
  }

  // 3. lines of the AI summary sections (recordings only; a meeting without them simply adds nothing).
  for (const chunk of chunks) {
    let n = 0
    for (const m of chunk.text.matchAll(ACTION_WITH_PROJECT)) {
      const [line, assignee, , project] = m
      const ex = slot(chunk)
      const a = `mt_act_${n}_a`
      const p = `mt_act_${n}_p`
      n += 1
      ex.entities.push(person(a, assignee.trim()), ent(p, project.trim(), 'PROJECT'))
      ex.relationships.push({ source: a, target: p, type: 'ASSIGNED_TO', confidence: HEADER_CONFIDENCE, evidence: line.slice(0, LINE_MAX), trigger: 'meeting_action_item' })
    }
    for (const m of chunk.text.matchAll(DECISION_LINE)) {
      const ex = slot(chunk)
      const id = `mt_dec_${n}`
      n += 1
      ex.entities.push(ent(id, m[1].trim().slice(0, 200), 'DECISION'))
      ex.relationships.push({ source: id, target: 'mt_meeting', type: 'MENTIONED_IN', confidence: HEADER_CONFIDENCE, evidence: m[0].slice(0, LINE_MAX), trigger: 'meeting_decision' })
    }
    for (const m of chunk.text.matchAll(DEPENDENCY_LINE)) {
      const ex = slot(chunk)
      const f = `mt_dep_${n}_f`
      const t = `mt_dep_${n}_t`
      n += 1
      ex.entities.push(ent(f, m[1].trim(), m[2]), ent(t, m[3].trim(), m[4]))
      ex.relationships.push({ source: f, target: t, type: 'DEPENDS_ON', confidence: HEADER_CONFIDENCE, evidence: m[0].slice(0, LINE_MAX), trigger: 'meeting_dependency' })
    }
  }

  // A chunk only gets an extraction if it has a relationship: the meeting entity alone would add nothing but noise.
  return [...byChunk.values()].filter((ex) => ex.relationships.length > 0)
}
