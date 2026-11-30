// Read-side queries of the meeting module: search, dashboard numbers and cross-meeting intelligence.
// Every query carries companyId (from the JWT, passed in by the route). Nothing here writes.
//
// Scale note: meeting metadata (title, date, attendees) lives in Document.sourceMetadata (JSON), so filters on it run in
// Node over the company's meetings (at most MAX_MEETINGS rows). That is fine for thousands of meetings per company; a
// company with far more should move these fields into columns.
import { searchChunks } from './vectorStore.js'
import { publicMeeting, publicActionItem } from './meetingPublic.js'
import { formatTimestamp } from './transcriptBuilder.js'

const MAX_MEETINGS = 1000
export const SEARCH_SCOPES = Object.freeze(['all', 'decisions', 'actions', 'transcript'])

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const tokens = (s) => norm(s).match(/[\p{L}\p{M}\p{N}]+/gu) || []
const day = (iso) => String(iso ?? '').slice(0, 10)
const arr = (v) => (Array.isArray(v) ? v : [])
const snippet = (text, at, len = 220) => {
  const start = Math.max(0, at - Math.floor(len / 3))
  const s = text.slice(start, start + len).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${s}${start + len < text.length ? '…' : ''}`
}

export const meetingSelect = {
  id: true, originalName: true, sourceType: true, sourceUrl: true, sourceMetadata: true, createdAt: true, source: true,
  uploader: { select: { id: true, name: true } },
}

async function loadCompanyMeetings(prisma, companyId) {
  const [docs, summaries, actions] = await Promise.all([
    prisma.document.findMany({ where: { companyId, source: 'MEETING' }, select: meetingSelect, take: MAX_MEETINGS }),
    prisma.meetingSummary.findMany({ where: { companyId }, take: MAX_MEETINGS }),
    prisma.actionItem.findMany({ where: { companyId }, take: 5000 }),
  ])
  const sumBy = new Map(summaries.map((s) => [s.documentId, s]))
  const actBy = new Map()
  for (const a of actions) {
    if (!actBy.has(a.documentId)) actBy.set(a.documentId, [])
    actBy.get(a.documentId).push(a)
  }
  return { docs, sumBy, actBy }
}

// ---------------------------------------------------------------- search

// { q, attendee, project, technology, from, to, scope, limit } -> { results, total, semantic }
// Structured filters (attendee, project, technology, dates) narrow the meetings; q is then matched against titles, attendees,
// decisions, action items, summaries, topics, the transcript text (keyword) and the vector index (semantic, ChromaDB).
export async function searchMeetings(prisma, companyId, { q = '', attendee = '', project = '', technology = '', from = '', to = '', scope = 'all', limit = 20 }) {
  const { docs, sumBy, actBy } = await loadCompanyMeetings(prisma, companyId)
  const byId = new Map(docs.map((d) => [d.id, d]))
  const query = String(q).trim()
  const qTokens = tokens(query)

  // 1. structured filters
  let candidates = docs.filter((d) => {
    const meta = d.sourceMetadata || {}
    const s = sumBy.get(d.id)
    const acts = actBy.get(d.id) || []
    const date = day(meta.meetingDate)
    if (from && (!date || date < from)) return false
    if (to && (!date || date > to)) return false
    if (attendee) {
      const people = [...arr(meta.attendees), meta.organizer, ...arr(s?.insights?.people).map((p) => p?.name), ...acts.map((a) => a.assignee)]
      if (!people.some((p) => p && norm(p).includes(norm(attendee)))) return false
    }
    if (project) {
      const names = [meta.meetingTitle, ...arr(s?.insights?.projects).map((p) => p?.name), ...acts.map((a) => a.project)]
      if (!names.some((n) => n && norm(n).includes(norm(project)))) return false
    }
    if (technology) {
      const names = arr(s?.insights?.technologies).map((p) => p?.name)
      if (!names.some((n) => n && norm(n).includes(norm(technology))) && !norm(s?.overview).includes(norm(technology))) return false
    }
    return true
  })
  const allowed = new Set(candidates.map((d) => d.id))
  const hits = new Map() // meetingId -> { score, matches[] }
  const add = (id, kind, text, weight, extra = {}) => {
    if (!allowed.has(id)) return
    const h = hits.get(id) || { score: 0, matches: [] }
    h.score += weight
    if (h.matches.length < 6 && !h.matches.some((m) => m.kind === kind && m.text === text)) h.matches.push({ kind, text, ...extra })
    hits.set(id, h)
  }

  let semantic = { status: 'skipped' }
  if (query) {
    const wantsDecisions = scope === 'all' || scope === 'decisions'
    const wantsActions = scope === 'all' || scope === 'actions'
    const wantsText = scope === 'all' || scope === 'transcript'
    const hasAll = (hay) => qTokens.every((t) => tokens(hay).includes(t) || norm(hay).includes(t))

    for (const d of candidates) {
      const meta = d.sourceMetadata || {}
      const s = sumBy.get(d.id)
      if (scope === 'all') {
        if (hasAll(meta.meetingTitle)) add(d.id, 'title', meta.meetingTitle, 5)
        const who = arr(meta.attendees).find((a) => hasAll(a))
        if (who) add(d.id, 'attendee', who, 3)
        if (s) {
          const prose = [s.overview, ...arr(s.discussionPoints), ...arr(s.problems), ...arr(s.solutions), ...arr(s.announcements), ...arr(s.nextSteps)].find((t) => hasAll(t))
          if (prose) add(d.id, 'summary', prose, 2)
          const topic = arr(s.insights?.topics).find((t) => hasAll(t))
          if (topic) add(d.id, 'topic', topic, 2)
          for (const k of ['projects', 'technologies']) {
            const e = arr(s.insights?.[k]).find((x) => hasAll(x?.name))
            if (e) add(d.id, k === 'projects' ? 'project' : 'technology', e.name, 3)
          }
        }
      }
      if (wantsDecisions && s) {
        const dec = arr(s.decisions).find((x) => hasAll(x?.text))
        if (dec) add(d.id, 'decision', dec.text, 3, dec.startSec != null ? { timestamp: formatTimestamp(dec.startSec), startSec: dec.startSec } : {})
      }
      if (wantsActions) {
        const act = (actBy.get(d.id) || []).find((a) => hasAll([a.description, a.assignee, a.project].join(' ')))
        if (act) add(d.id, 'action', `${act.assignee ? `${act.assignee}: ` : ''}${act.description}`, 3, act.startSec != null ? { timestamp: formatTimestamp(act.startSec), startSec: act.startSec } : {})
      }
    }

    // keyword in the transcript text itself (the whole phrase, case-insensitive; done by the database)
    if (wantsText) {
      const found = await prisma.document.findMany({
        where: { companyId, source: 'MEETING', extractedText: { contains: query, mode: 'insensitive' } },
        select: { id: true, extractedText: true },
        take: 30,
      })
      for (const f of found) {
        if (!allowed.has(f.id)) continue
        const at = norm(f.extractedText).indexOf(norm(query))
        const rawAt = f.extractedText.toLowerCase().indexOf(query.toLowerCase())
        const seg = rawAt >= 0 ? await prisma.transcriptSegment.findMany({ where: { documentId: f.id, companyId, startChar: { lte: rawAt }, endChar: { gt: rawAt } }, take: 1 }) : []
        add(f.id, 'transcript', snippet(f.extractedText, rawAt >= 0 ? rawAt : Math.max(0, at)), 1, seg[0] ? { timestamp: formatTimestamp(seg[0].startSec), startSec: seg[0].startSec } : {})
      }
      // semantic: the existing ChromaDB index, filtered to this company's meetings
      try {
        const chunks = await searchChunks(companyId, query, 20)
        semantic = { status: 'ok' }
        for (const c of chunks) {
          if (c.score < 0.3 || !byId.has(c.documentId)) continue
          const seg = Number.isInteger(c.startChar) && Number.isInteger(c.endChar)
            ? await prisma.transcriptSegment.findMany({ where: { documentId: c.documentId, companyId, endChar: { gt: c.startChar }, startChar: { lt: c.endChar } }, orderBy: { startChar: 'asc' }, take: 1 })
            : []
          add(c.documentId, 'semantic', snippet(c.text, 0, 260), 4 * c.score, { score: Number(c.score.toFixed(3)), ...(seg[0] ? { timestamp: formatTimestamp(seg[0].startSec), startSec: seg[0].startSec } : {}) })
        }
      } catch (err) {
        console.warn('[meeting-search] semantic search unavailable:', err?.code || err?.message)
        semantic = { status: 'unavailable' }
      }
    }
    candidates = candidates.filter((d) => hits.has(d.id))
  }

  const ranked = candidates
    .map((d) => ({ d, score: hits.get(d.id)?.score ?? 0 }))
    .sort((a, b) => b.score - a.score || day(b.d.sourceMetadata?.meetingDate).localeCompare(day(a.d.sourceMetadata?.meetingDate)))
  const results = ranked.slice(0, Math.min(Math.max(limit, 1), 50)).map(({ d, score }) => ({
    meeting: publicMeeting(d),
    score: Number(score.toFixed(3)),
    matches: hits.get(d.id)?.matches ?? [],
  }))
  return { results, total: ranked.length, semantic }
}

// ---------------------------------------------------------------- dashboard

export async function dashboardStats(prisma, companyId, now = new Date()) {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const weekAgo = new Date(today.getTime() - 6 * 86_400_000)
  const open = { in: ['OPEN', 'IN_PROGRESS'] }
  const [docs, summaries, transcripts, total, pending, completed, upcoming, overdue, jobsActive, jobsFailed] = await Promise.all([
    prisma.document.findMany({ where: { companyId, source: 'MEETING' }, select: meetingSelect, take: MAX_MEETINGS }),
    prisma.meetingSummary.findMany({ where: { companyId }, orderBy: { generatedAt: 'desc' }, take: 10 }),
    prisma.transcript.aggregate({ where: { companyId }, _sum: { durationSec: true } }),
    prisma.actionItem.count({ where: { companyId } }),
    prisma.actionItem.count({ where: { companyId, status: open } }),
    prisma.actionItem.count({ where: { companyId, status: 'COMPLETED' } }),
    prisma.actionItem.findMany({ where: { companyId, status: open, dueDate: { gte: today } }, orderBy: { dueDate: 'asc' }, take: 8 }),
    prisma.actionItem.count({ where: { companyId, status: open, dueDate: { lt: today } } }),
    prisma.transcriptionJob.count({ where: { companyId, status: { in: ['PENDING', 'PROCESSING'] } } }),
    prisma.transcriptionJob.count({ where: { companyId, status: 'FAILED' } }),
  ])
  const byId = new Map(docs.map((d) => [d.id, d]))
  const dateOf = (d) => day(d.sourceMetadata?.meetingDate)
  const sorted = [...docs].sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || String(b.createdAt).localeCompare(String(a.createdAt)))
  const thisWeek = docs.filter((d) => { const t = Date.parse(d.sourceMetadata?.meetingDate); return Number.isFinite(t) && t >= weekAgo.getTime() && t < today.getTime() + 86_400_000 }).length
  const decisions = []
  for (const s of summaries) {
    const d = byId.get(s.documentId)
    if (!d) continue
    for (const x of arr(s.decisions)) if (decisions.length < 8) decisions.push({ text: x.text, meeting: { id: d.id, title: d.sourceMetadata?.meetingTitle ?? d.originalName, date: d.sourceMetadata?.meetingDate ?? null } })
  }
  return {
    totalMeetings: docs.length,
    meetingsThisWeek: thisWeek,
    transcriptionHours: Number((((transcripts?._sum?.durationSec) || 0) / 3600).toFixed(2)),
    totalActionItems: total,
    pendingActionItems: pending,
    completedActionItems: completed,
    overdueActionItems: overdue,
    processing: { active: jobsActive, failed: jobsFailed },
    recentMeetings: sorted.slice(0, 5).map(publicMeeting),
    recentDecisions: decisions,
    upcomingDeadlines: upcoming.map((a) => publicActionItem(a, byId.get(a.documentId))),
  }
}

// ---------------------------------------------------------------- cross-meeting intelligence

const topicKey = (s) => tokens(s).join(' ')

// Recurring topics, open questions, most-mentioned people / projects / technologies and dependencies across ALL meetings
// of the company, from the evidence-checked insights stored with each summary.
export async function intelligenceOverview(prisma, companyId) {
  const { docs, sumBy } = await loadCompanyMeetings(prisma, companyId)
  const dateOf = (d) => day(d.sourceMetadata?.meetingDate)
  const ordered = [...docs].sort((a, b) => dateOf(b).localeCompare(dateOf(a))).filter((d) => sumBy.has(d.id))
  const ref = (d) => ({ id: d.id, title: d.sourceMetadata?.meetingTitle ?? d.originalName, date: d.sourceMetadata?.meetingDate ?? null })

  const topics = new Map()
  const ents = { people: new Map(), projects: new Map(), technologies: new Map() }
  const questions = []
  const dependencies = new Map()
  for (const d of ordered) {
    const ins = sumBy.get(d.id).insights || {}
    for (const t of arr(ins.topics)) {
      const k = topicKey(t)
      if (!k) continue
      const e = topics.get(k) || { topic: t, meetings: new Map() }
      e.meetings.set(d.id, ref(d))
      topics.set(k, e)
    }
    for (const kind of Object.keys(ents)) {
      for (const x of arr(ins[kind])) {
        const k = topicKey(x?.name)
        if (!k) continue
        const e = ents[kind].get(k) || { name: x.name, meetings: new Map() }
        e.meetings.set(d.id, ref(d))
        ents[kind].set(k, e)
      }
    }
    for (const q of arr(ins.unresolvedQuestions)) questions.push({ question: q.question, evidence: q.evidence ?? null, timestamp: q.startSec != null ? formatTimestamp(q.startSec) : null, meeting: ref(d) })
    for (const dep of arr(ins.dependencies)) {
      const k = `${topicKey(dep.from?.name)}>${topicKey(dep.to?.name)}`
      const e = dependencies.get(k) || { from: dep.from, to: dep.to, description: dep.description, meetings: new Map() }
      e.meetings.set(d.id, ref(d))
      dependencies.set(k, e)
    }
  }
  const top = (map, min = 1, n = 10) => [...map.values()]
    .map((e) => ({ ...e, meetings: [...e.meetings.values()], count: e.meetings.size }))
    .filter((e) => e.count >= min).sort((a, b) => b.count - a.count).slice(0, n)
  return {
    meetingsAnalysed: ordered.length,
    recurringTopics: top(topics, 2, 15).map(({ topic, count, meetings }) => ({ topic, count, meetings })),
    people: top(ents.people).map(({ name, count, meetings }) => ({ name, count, meetings })),
    projects: top(ents.projects).map(({ name, count, meetings }) => ({ name, count, meetings })),
    technologies: top(ents.technologies).map(({ name, count, meetings }) => ({ name, count, meetings })),
    unresolvedQuestions: questions.slice(0, 20),
    dependencies: top(dependencies, 1, 20).map(({ from, to, description, count, meetings }) => ({ from, to, description, count, meetings })),
  }
}
