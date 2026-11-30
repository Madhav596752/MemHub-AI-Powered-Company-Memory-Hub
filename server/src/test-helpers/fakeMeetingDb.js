// In-memory PostgreSQL stand-in for the meeting-intelligence tests: Document (MEETING rows), Transcript, TranscriptSegment,
// MeetingSummary, ActionItem, TranscriptionJob, plus users and the knowledge-version tables from fakeKnowledgeState.
//
// It implements exactly the Prisma query features the application code uses (equality, { in }, { gt gte lt lte }, { contains, mode },
// OR, { increment }, orderBy, take, count, aggregate _sum, relations attached to Document rows, ON DELETE CASCADE) so the REAL
// routes, pipeline and worker run unchanged against it. `select` / `include` are ignored: rows are returned whole, which only
// makes the leak checks in the tests stricter (the public shaping in meetingPublic.js must remove internals itself).
import { fakeKnowledgeState } from './fakeKnowledgeState.js'

let counter = 7000
export const newId = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, '0')}`

const isOp = (v) => v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)
const cmp = (a, b) => (a instanceof Date || b instanceof Date ? new Date(a).getTime() - new Date(b).getTime() : a < b ? -1 : a > b ? 1 : 0)

export function matches(row, where = {}) {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return cond.some((w) => matches(row, w))
    if (key === 'AND') return cond.every((w) => matches(row, w))
    const v = row[key]
    if (!isOp(cond)) return cond === null ? v == null : v === cond
    return Object.entries(cond).every(([op, arg]) => {
      switch (op) {
        case 'in': return arg.includes(v)
        case 'not': return v !== arg
        case 'gt': return v != null && cmp(v, arg) > 0
        case 'gte': return v != null && cmp(v, arg) >= 0
        case 'lt': return v != null && cmp(v, arg) < 0
        case 'lte': return v != null && cmp(v, arg) <= 0
        case 'contains': return typeof v === 'string' && (cond.mode === 'insensitive' ? v.toLowerCase().includes(String(arg).toLowerCase()) : v.includes(arg))
        case 'mode': return true
        default: throw new Error(`fake db: unsupported filter ${op}`)
      }
    })
  })
}

function applyData(row, data) {
  for (const [k, v] of Object.entries(data)) {
    if (isOp(v) && 'increment' in v) row[k] = (row[k] ?? 0) + v.increment
    else row[k] = v
  }
  row.updatedAt = new Date()
}

function sorted(rows, orderBy) {
  const list = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []
  if (!list.length) return rows
  return [...rows].sort((a, b) => {
    for (const o of list) {
      const [[field, dir]] = Object.entries(o)
      const c = cmp(a[field] ?? null, b[field] ?? null)
      if (c) return dir === 'desc' ? -c : c
    }
    return 0
  })
}

function table(defaults = () => ({}), hooks = {}) {
  const rows = []
  const t = {
    rows,
    findMany: async ({ where, orderBy, take } = {}) => sorted(rows.filter((r) => matches(r, where)), orderBy).slice(0, take ?? Infinity).map((r) => hooks.read?.(r) ?? { ...r }),
    findFirst: async ({ where, orderBy } = {}) => { const r = sorted(rows.filter((x) => matches(x, where)), orderBy)[0]; return r ? hooks.read?.(r) ?? { ...r } : null },
    count: async ({ where } = {}) => rows.filter((r) => matches(r, where)).length,
    create: async ({ data }) => {
      hooks.beforeCreate?.(data, rows)
      const row = { id: newId(), createdAt: new Date(), updatedAt: new Date(), ...defaults(), ...data }
      rows.push(row)
      return hooks.read?.(row) ?? { ...row }
    },
    createMany: async ({ data }) => { for (const d of data) await t.create({ data: d }); return { count: data.length } },
    updateMany: async ({ where, data }) => { const hit = rows.filter((r) => matches(r, where)); hit.forEach((r) => applyData(r, data)); return { count: hit.length } },
    update: async ({ where, data }) => { const r = rows.find((x) => matches(x, where)); if (!r) throw Object.assign(new Error('not found'), { code: 'P2025' }); applyData(r, data); return { ...r } },
    upsert: async ({ where, create, update }) => {
      const existing = rows.find((x) => matches(x, where) || (where.transcriptId_speakerKey && x.transcriptId === where.transcriptId_speakerKey.transcriptId && x.speakerKey === where.transcriptId_speakerKey.speakerKey))
      if (existing) { applyData(existing, update); return hooks.read?.(existing) ?? { ...existing } }
      return t.create({ data: create })
    },
    deleteMany: async ({ where } = {}) => {
      const gone = rows.filter((r) => matches(r, where))
      for (const r of gone) rows.splice(rows.indexOf(r), 1)
      gone.forEach((r) => hooks.afterDelete?.(r))
      return { count: gone.length }
    },
  }
  return t
}

export function makeMeetingDb() {
  const kb = fakeKnowledgeState()
  const users = []
  const failures = { documentUpdate: false }
  let transcriptTable, segmentTable, speakerTable, summaryTable, actionTable, jobTable
  const documents = table(() => ({ graphIngestion: null, uploadedBy: null, sourceUrl: null, sourceMetadata: null, contentHash: null, version: 1, previousVersionId: null }), {
    read: (r) => ({
      ...r,
      uploader: r.uploadedBy ? { id: r.uploadedBy, name: users.find((u) => u.id === r.uploadedBy)?.name ?? 'Member' } : null,
      transcriptionJob: jobTable.rows.find((j) => j.documentId === r.id) ?? null,
      transcript: transcriptTable.rows.find((x) => x.documentId === r.id) ?? null,
      summary: summaryTable.rows.find((x) => x.documentId === r.id) ?? null,
    }),
    beforeCreate: (data, rows) => {
      if (rows.some((r) => r.companyId === data.companyId && r.source === data.source && r.externalId && r.externalId === data.externalId)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
    },
    afterDelete: (r) => { // ON DELETE CASCADE
      for (const t of [transcriptTable, segmentTable, speakerTable, summaryTable, actionTable, jobTable]) t.rows.splice(0, t.rows.length, ...t.rows.filter((x) => x.documentId !== r.id))
    },
  })
  transcriptTable = table(() => ({ segmentCount: 0, wordCount: 0, diarizationProvider: null, speakerCount: 0 }))
  segmentTable = table(() => ({ speakerKey: null, speaker: null, language: null }))
  speakerTable = table(() => ({ segmentCount: 0, speakingSec: 0 }))
  summaryTable = table(() => ({ generatedAt: new Date(), insights: null, executiveSummary: null, version: 1, regeneratedBy: null, regeneratedAt: null }))
  actionTable = table(() => ({ assignee: null, deadlineText: null, dueDate: null, project: null, priority: null, status: 'OPEN', evidence: null, startSec: null, completedAt: null }))
  jobTable = table(() => ({ status: 'PENDING', stage: 'queued', progress: 0, attempts: 0, language: null, remoteJobId: null, reanalyzeMode: null, requestedBy: null, errorCode: null, errorMessage: null, stageStatus: null, lockedAt: null, heartbeatAt: null, startedAt: null, finishedAt: null }), {
    beforeCreate: (data, rows) => { if (rows.some((r) => r.documentId === data.documentId)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }) },
  })

  const origUpdateMany = documents.updateMany
  documents.updateMany = async (args) => { if (failures.documentUpdate) throw new Error('db down'); return origUpdateMany(args) }
  const origDeleteTranscript = transcriptTable.deleteMany
  transcriptTable.deleteMany = async (args) => { // segments + speakers cascade from their transcript
    const ids = transcriptTable.rows.filter((r) => matches(r, args?.where)).map((r) => r.id)
    segmentTable.rows.splice(0, segmentTable.rows.length, ...segmentTable.rows.filter((s) => !ids.includes(s.transcriptId)))
    speakerTable.rows.splice(0, speakerTable.rows.length, ...speakerTable.rows.filter((s) => !ids.includes(s.transcriptId)))
    return origDeleteTranscript(args)
  }
  transcriptTable.aggregate = async ({ where }) => ({ _sum: { durationSec: transcriptTable.rows.filter((r) => matches(r, where)).reduce((n, r) => n + (r.durationSec || 0), 0) } })

  const prisma = {
    ...kb.models,
    user: { findUnique: async ({ where }) => { const u = users.find((x) => x.id === where.id); return u ? { id: u.id, companyId: u.companyId, role: u.role, name: u.name } : null } },
    document: documents,
    transcript: transcriptTable,
    transcriptSegment: segmentTable,
    meetingSpeaker: speakerTable,
    meetingSummary: summaryTable,
    actionItem: actionTable,
    transcriptionJob: jobTable,
  }
  return { prisma, kb, users, failures, tables: { documents, transcripts: transcriptTable, segments: segmentTable, speakers: speakerTable, summaries: summaryTable, actions: actionTable, jobs: jobTable } }
}
