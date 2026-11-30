// The shapes the API sends to the browser for meetings, jobs, summaries and action items. One place, so that no companyId,
// storage key, remote job id or other internal field can leak from one route while another stays careful.
import { publicMetadata, safeHttpUrl } from './citations.js'

export const publicIngestion = (g) => (g ? { status: g.status, entityCount: g.entityCount, relationshipCount: g.relationshipCount, errorCode: g.errorCode, processedAt: g.processedAt, updatedAt: g.updatedAt } : null)

export function publicJob(j) {
  if (!j) return null
  const s = j.stageStatus && typeof j.stageStatus === 'object' ? j.stageStatus : {}
  return {
    status: j.status, stage: j.stage, progress: j.progress, attempts: j.attempts,
    errorCode: j.errorCode ?? null, errorMessage: j.errorMessage ?? null,
    stages: { transcription: s.transcription ?? null, analysis: s.analysis ?? null, indexing: s.indexing ?? null, graph: s.graph ?? null },
    startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null, updatedAt: j.updatedAt ?? null,
  }
}

// doc: a Document row (+ optional uploader, graphIngestion, transcriptionJob, transcript, summary).
export function publicMeeting(doc) {
  const meta = publicMetadata(doc.sourceMetadata) || {}
  const media = doc.sourceMetadata && typeof doc.sourceMetadata === 'object' ? doc.sourceMetadata.media : null
  return {
    id: doc.id,
    title: meta.meetingTitle ?? doc.originalName,
    date: meta.meetingDate ?? null,
    kind: meta.contentKind ?? (doc.sourceType === 'meeting_notes' ? 'notes' : 'transcript'),
    attendees: meta.attendees ?? [],
    organizer: meta.organizer ?? null,
    platform: meta.platform ?? null,
    link: safeHttpUrl(doc.sourceUrl),
    textLength: typeof doc.extractedText === 'string' ? doc.extractedText.length : null,
    uploader: doc.uploader ? { id: doc.uploader.id, name: doc.uploader.name } : null,
    createdAt: doc.createdAt,
    hasRecording: Boolean(media?.key),
    mediaKind: media?.kind ?? null,
    ...(doc.graphIngestion !== undefined ? { graphIngestion: publicIngestion(doc.graphIngestion) } : {}),
    ...(doc.transcriptionJob !== undefined ? { processing: publicJob(doc.transcriptionJob) } : {}),
    ...(doc.transcript !== undefined ? { transcript: doc.transcript ? { language: doc.transcript.language, durationSec: doc.transcript.durationSec, segmentCount: doc.transcript.segmentCount, wordCount: doc.transcript.wordCount } : null } : {}),
    ...(doc.summary !== undefined ? { hasSummary: Boolean(doc.summary) } : {}),
  }
}

const arr = (v) => (Array.isArray(v) ? v : [])

export function publicSummary(s) {
  if (!s) return null
  return {
    overview: s.overview, discussionPoints: arr(s.discussionPoints), decisions: arr(s.decisions), problems: arr(s.problems), solutions: arr(s.solutions),
    announcements: arr(s.announcements), pendingTasks: arr(s.pendingTasks), nextSteps: arr(s.nextSteps),
    insights: s.insights && typeof s.insights === 'object' ? s.insights : null,
    model: s.model ?? null, generatedAt: s.generatedAt,
  }
}

export function publicActionItem(a, doc = null) {
  const meta = doc?.sourceMetadata && typeof doc.sourceMetadata === 'object' ? doc.sourceMetadata : {}
  return {
    id: a.id, description: a.description, assignee: a.assignee ?? null, deadlineText: a.deadlineText ?? null, dueDate: a.dueDate ?? null,
    project: a.project ?? null, priority: a.priority ?? null, status: a.status, evidence: a.evidence ?? null, startSec: a.startSec ?? null,
    completedAt: a.completedAt ?? null, createdAt: a.createdAt, updatedAt: a.updatedAt,
    meeting: { id: a.documentId, title: meta.meetingTitle ?? doc?.originalName ?? null, date: meta.meetingDate ?? null },
  }
}
