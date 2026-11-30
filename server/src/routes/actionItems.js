// Action items extracted from meetings, mounted at /api/action-items.
//
//   GET   /api/action-items        ?status= &q= &assignee= &project= &meetingId= &due=overdue|upcoming|none &limit= &offset=
//   PATCH /api/action-items/:id    { status: OPEN | IN_PROGRESS | COMPLETED | CANCELLED }
//
// Every query carries req.user.companyId; another company's task is "not found". Any company member may read and update
// tasks (like any teammate working a shared task list); the extracted text of a task cannot be edited, only its status.
// A status change also advances the company's knowledge version, so Ask AI never serves a cached answer that still says
// "pending" for a task that was just completed.
import { Router } from 'express'
import prisma from '../prisma.js'
import { requireAuth } from '../middleware/auth.js'
import { publicActionItem } from '../utils/meetingPublic.js'
import { advanceKnowledgeVersion, invalidateCompanyKnowledge } from '../utils/knowledgeVersion.js'

const router = Router()
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const STATUSES = ['OPEN', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED']
const one = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined)
const bad = (res, message) => res.status(400).json({ success: false, message })
const norm = (s) => String(s ?? '').toLowerCase()

router.get('/', requireAuth, async (req, res) => {
  try {
    const companyId = req.user.companyId
    const status = one(req.query.status)
    if (status && !STATUSES.includes(status)) return bad(res, `status must be one of ${STATUSES.join(', ')}`)
    const meetingId = one(req.query.meetingId)
    if (meetingId && !UUID_REGEX.test(meetingId)) return bad(res, 'Invalid meeting ID')
    const q = one(req.query.q)?.trim() ?? ''
    const assignee = one(req.query.assignee)?.trim() ?? ''
    const project = one(req.query.project)?.trim() ?? ''
    if (q.length > 200 || assignee.length > 100 || project.length > 100) return bad(res, 'Search text is too long')
    const due = one(req.query.due)
    if (due && !['overdue', 'upcoming', 'none'].includes(due)) return bad(res, 'due must be overdue, upcoming or none')
    const limit = req.query.limit === undefined ? 100 : Number.parseInt(String(one(req.query.limit)), 10)
    const offset = req.query.offset === undefined ? 0 : Number.parseInt(String(one(req.query.offset)), 10)
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0) return bad(res, 'Invalid limit or offset')

    const where = { companyId, ...(status ? { status } : {}), ...(meetingId ? { documentId: meetingId } : {}) }
    const rows = await prisma.actionItem.findMany({ where, orderBy: [{ createdAt: 'desc' }], take: 5000 })
    const docs = await prisma.document.findMany({ where: { companyId, source: 'MEETING', id: { in: [...new Set(rows.map((r) => r.documentId))] } }, select: { id: true, originalName: true, sourceMetadata: true } })
    const byId = new Map(docs.map((d) => [d.id, d]))
    const today = new Date(); today.setUTCHours(0, 0, 0, 0)
    const open = (r) => r.status === 'OPEN' || r.status === 'IN_PROGRESS'
    const filtered = rows.filter((r) => byId.has(r.documentId)
      && (!assignee || norm(r.assignee).includes(norm(assignee)))
      && (!project || norm(r.project).includes(norm(project)))
      && (!q || [r.description, r.assignee, r.project, byId.get(r.documentId).sourceMetadata?.meetingTitle].some((f) => norm(f).includes(norm(q))))
      && (!due || (due === 'overdue' ? open(r) && r.dueDate && new Date(r.dueDate) < today : due === 'upcoming' ? open(r) && r.dueDate && new Date(r.dueDate) >= today : !r.dueDate)))
    // open tasks with the nearest deadline first, then newest
    filtered.sort((a, b) => (a.dueDate ? new Date(a.dueDate).getTime() : Infinity) - (b.dueDate ? new Date(b.dueDate).getTime() : Infinity) || new Date(b.createdAt) - new Date(a.createdAt))
    res.json({ success: true, total: filtered.length, actionItems: filtered.slice(offset, offset + limit).map((r) => publicActionItem(r, byId.get(r.documentId))) })
  } catch (err) {
    console.error('List action items error:', err?.code || err?.message)
    res.status(500).json({ success: false, message: 'Something went wrong' })
  }
})

router.patch('/:id', requireAuth, async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) return bad(res, 'Invalid action item ID')
    const status = req.body?.status
    if (typeof status !== 'string' || !STATUSES.includes(status)) return bad(res, `status must be one of ${STATUSES.join(', ')}`)
    const companyId = req.user.companyId
    const res1 = await prisma.actionItem.updateMany({
      where: { id: req.params.id, companyId },
      data: { status, completedAt: status === 'COMPLETED' ? new Date() : null },
    })
    if (res1.count !== 1) return res.status(404).json({ success: false, message: 'Action item not found' })
    // Ask AI answers about task status are cached per knowledge version: advance it (and the Redis epoch) so they refresh.
    if ((await advanceKnowledgeVersion(prisma, companyId)) === null) await invalidateCompanyKnowledge(companyId)
    const row = await prisma.actionItem.findFirst({ where: { id: req.params.id, companyId } })
    const doc = await prisma.document.findFirst({ where: { id: row.documentId, companyId, source: 'MEETING' }, select: { id: true, originalName: true, sourceMetadata: true } })
    res.json({ success: true, actionItem: publicActionItem(row, doc) })
  } catch (err) {
    console.error('Update action item error:', err?.code || err?.message)
    res.status(500).json({ success: false, message: 'Something went wrong' })
  }
})

export default router
