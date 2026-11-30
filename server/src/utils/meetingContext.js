// Extra Ask AI context for questions ABOUT MEETINGS that vector similarity alone answers badly:
//
//   "What happened in the last project meeting?"        recency, not similarity
//   "What tasks were assigned to Priya?" / "deadlines"  exact, structured, and the status changes over time
//   "Summarize all meetings related to Project Apollo"  every meeting that mentions Apollo, not just the top-k chunks
//
// It reads the meeting summaries and action items from PostgreSQL (always with companyId = the caller's company) and returns
// items in the same shape as retrieved chunks (kind 'meeting'), so they are numbered, cited and verified by the existing
// code. Each item belongs to a real meeting document, and its text is built only from stored (already evidence-checked) data.
// It is ADDITIVE: the normal vector + graph retrieval always runs; this only adds items, and any failure here is ignored.
import { meetingCitationBase, segmentCitation } from './meetingCitations.js'

const RECENT_RE = /\b(last|latest|previous|most recent|recent|yesterday|today)\b/i
const MEETING_RE = /\b(meeting|meetings|stand-?up|sync|call|sprint|retro|retrospective|kick-?off)\b/i
const ACTION_RE = /\b(tasks?|action items?|assigned?|assignments?|deadlines?|due|to-?dos?|responsible|owner|owns|pending|overdue|follow-?ups?)\b/i
const PLURAL_RE = /\b(meetings|all meetings|recent meetings|every meeting|calls)\b/i

export const maxContextChars = () => {
  const v = Number.parseInt(process.env.MEETING_CONTEXT_MAX_CHARS ?? '', 10)
  return Number.isInteger(v) && v >= 500 && v <= 20000 ? v : 4000
}

export function detectMeetingIntent(question) {
  const q = String(question ?? '')
  const meeting = MEETING_RE.test(q)
  const actions = ACTION_RE.test(q)
  return { meeting, actions, recent: RECENT_RE.test(q) && meeting, plural: PLURAL_RE.test(q), any: meeting || actions }
}

const words = (s) => (String(s ?? '').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [])
const containsPhrase = (haystackWords, phrase) => {
  const p = words(phrase)
  if (!p.length) return false
  outer: for (let i = 0; i + p.length <= haystackWords.length; i += 1) {
    for (let j = 0; j < p.length; j += 1) if (haystackWords[i + j] !== p[j]) continue outer
    return true
  }
  return false
}
// "Priya" matches "Priya Rao"; a one-word question name must be 3+ letters.
const nameMatches = (qWords, name) => containsPhrase(qWords, name) || (words(name)[0]?.length >= 3 && words(name).length > 1 && qWords.includes(words(name)[0]))

const fmtDate = (iso) => (iso ? String(iso).slice(0, 10) : 'unknown date')
const list = (title, arr) => (Array.isArray(arr) && arr.length ? `${title}: ${arr.slice(0, 8).join('; ')}` : null)

function summaryText(doc, s) {
  const meta = doc.sourceMetadata || {}
  const decisions = Array.isArray(s.decisions) ? s.decisions.map((d) => d?.text).filter(Boolean) : []
  return [
    `Meeting "${meta.meetingTitle || doc.originalName}" held on ${fmtDate(meta.meetingDate)}${meta.attendees?.length ? `; attendees: ${meta.attendees.join(', ')}` : ''}.`,
    s.overview ? `AI summary: ${s.overview}` : null,
    list('Decisions', decisions), list('Problems', s.problems), list('Solutions', s.solutions), list('Announcements', s.announcements),
    list('Pending tasks', s.pendingTasks), list('Next steps', s.nextSteps),
  ].filter(Boolean).join('\n').slice(0, 1800)
}

const taskLine = (a) =>
  `- ${a.assignee ?? 'Unassigned'}: ${a.description} — status ${a.status}${a.deadlineText ? `; deadline as stated: ${a.deadlineText}` : ''}${a.dueDate ? ` (${String(a.dueDate.toISOString?.() ?? a.dueDate).slice(0, 10)})` : ''}${a.project ? `; project ${a.project}` : ''}${a.priority ? `; priority ${a.priority}` : ''}`

// -> [{ kind: 'meeting', documentId, documentName, chunkIndex: null, text, startChar: null, endChar: null, score: null, meeting }]
export async function retrieveMeetingContext({ prisma, companyId, question, budget = maxContextChars() }) {
  const intent = detectMeetingIntent(question)
  if (!intent.any) return []
  const qWords = words(question)

  const docs = await prisma.document.findMany({
    where: { companyId, source: 'MEETING' },
    select: { id: true, originalName: true, source: true, sourceMetadata: true },
    take: 500,
  })
  if (docs.length === 0) return []
  const byId = new Map(docs.map((d) => [d.id, d]))
  const summaries = await prisma.meetingSummary.findMany({ where: { companyId }, take: 500 })
  const sumById = new Map(summaries.map((s) => [s.documentId, s]))
  const actions = await prisma.actionItem.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 300 })

  // Names the question mentions, taken from the company's own meeting data (attendees, summaries' insights, action items).
  const known = new Set()
  for (const d of docs) for (const a of d.sourceMetadata?.attendees ?? []) known.add(a)
  for (const s of summaries) for (const k of ['people', 'projects', 'technologies']) for (const e of s.insights?.[k] ?? []) if (e?.name) known.add(e.name)
  for (const a of actions) { if (a.assignee) known.add(a.assignee); if (a.project) known.add(a.project) }
  const mentioned = [...known].filter((n) => nameMatches(qWords, n))

  const items = []
  let used = 0
  const push = (item) => {
    if (used + item.text.length > budget && items.length > 0) return false
    used += item.text.length
    items.push(item)
    return true
  }
  const dateOf = (id) => String(byId.get(id)?.sourceMetadata?.meetingDate ?? '')
  const matchesEntity = (id) => {
    const d = byId.get(id)
    const s = sumById.get(id)
    const hay = words([d?.sourceMetadata?.meetingTitle, ...(d?.sourceMetadata?.attendees ?? []), s?.overview, ...['people', 'projects', 'technologies', 'topics'].flatMap((k) => (s?.insights?.[k] ?? []).map((e) => e?.name ?? e))].join(' '))
    return mentioned.some((n) => containsPhrase(hay, n))
  }

  // 1. meeting summaries: the latest meeting(s), and/or every meeting that mentions a name from the question.
  let ids = []
  if (intent.meeting && mentioned.length) ids = summaries.map((s) => s.documentId).filter(matchesEntity)
  if (intent.recent) {
    const pool = mentioned.length ? ids : summaries.map((s) => s.documentId)
    const sorted = [...pool].sort((a, b) => dateOf(b).localeCompare(dateOf(a)))
    ids = sorted.slice(0, intent.plural ? 3 : 1)
  }
  ids = [...new Set(ids)].filter((id) => byId.has(id)).sort((a, b) => dateOf(b).localeCompare(dateOf(a))).slice(0, 6)
  for (const id of ids) {
    const doc = byId.get(id)
    if (!push({ kind: 'meeting', documentId: id, documentName: doc.originalName, chunkIndex: null, text: summaryText(doc, sumById.get(id)), startChar: null, endChar: null, score: null, meeting: { ...meetingCitationBase(doc, 'ai_summary') } })) break
  }

  // 2. action items with their CURRENT status (the indexed text deliberately has no status: it would go stale).
  if (intent.actions) {
    const samePerson = (x, y) => {
      const wx = words(x)
      const wy = words(y)
      return containsPhrase(wx, y) || containsPhrase(wy, x) || (wx[0] === wy[0] && wx[0]?.length >= 3)
    }
    const sameName = (x, y) => words(x).join(' ') === words(y).join(' ')
    const people = mentioned.filter((n) => actions.some((a) => a.assignee && samePerson(a.assignee, n)))
    const projects = mentioned.filter((n) => actions.some((a) => a.project && sameName(a.project, n)))
    let rows = actions
    if (people.length || projects.length) {
      rows = actions.filter((a) => people.some((n) => a.assignee && samePerson(a.assignee, n)) || projects.some((n) => a.project && sameName(a.project, n)))
    } else if (ids.length) {
      rows = actions.filter((a) => ids.includes(a.documentId))
    }
    const byMeeting = new Map()
    for (const a of rows.slice(0, 40)) {
      if (!byId.has(a.documentId)) continue
      if (!byMeeting.has(a.documentId)) byMeeting.set(a.documentId, [])
      byMeeting.get(a.documentId).push(a)
    }
    for (const [id, tasks] of byMeeting) {
      const doc = byId.get(id)
      const meta = doc.sourceMetadata || {}
      const first = tasks.find((t) => Number.isFinite(t.startSec) && t.evidence)
      const cite = meetingCitationBase(doc, 'action_items')
      if (first) cite.segment = segmentCitation(first.evidence, first.startSec, first.startSec)
      const text = `Action items from meeting "${meta.meetingTitle || doc.originalName}" on ${fmtDate(meta.meetingDate)} (current status from the task list):\n${tasks.map(taskLine).join('\n')}`
      if (!push({ kind: 'meeting', documentId: id, documentName: doc.originalName, chunkIndex: null, text: text.slice(0, 1800), startChar: null, endChar: null, score: null, meeting: cite })) break
    }
  }
  return items
}
