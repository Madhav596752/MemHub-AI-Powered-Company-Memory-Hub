// Meeting citations for Ask AI: for a source that comes from a meeting, add { meeting: { meetingId, title, date, section,
// segment: { text, startSec, endSec, timestamp } } } so the answer can say WHICH meeting, WHEN, and WHERE in the recording.
//
// Everything is read from PostgreSQL with companyId = the caller's company (never from vector / graph metadata):
//   title / date   the meeting's Document row (sourceMetadata, written by meetings.js)
//   segment        the TranscriptSegment rows that overlap the cited chunk's character range (offsets into the same text)
//   section        'transcript' | 'ai_summary' (the AI summary / action items / decisions part) | 'details' (header) | 'notes' (no recording)
// A source that has no overlapping segment (typed notes, or an AI-summary chunk) simply has segment = null: nothing is invented.
import { formatTimestamp } from './transcriptBuilder.js'

const SEGMENT_TEXT_MAX = 400

export function meetingCitationBase(doc, section = 'notes') {
  const meta = doc?.sourceMetadata && typeof doc.sourceMetadata === 'object' ? doc.sourceMetadata : {}
  return {
    meetingId: doc.id,
    title: typeof meta.meetingTitle === 'string' ? meta.meetingTitle : doc.originalName,
    date: typeof meta.meetingDate === 'string' ? meta.meetingDate : null,
    section,
    segment: null,
  }
}

export const segmentCitation = (text, startSec, endSec) => ({
  text: String(text ?? '').slice(0, SEGMENT_TEXT_MAX),
  startSec,
  endSec,
  timestamp: formatTimestamp(startSec),
})

// sources: the `sources` array built by routes/ask.js. docsById: Map(documentId -> { id, originalName, source, sourceMetadata }) already
// fetched for THIS company. -> the same sources, meeting ones with a `meeting` field. Never throws (a citation without a
// timestamp is better than no answer).
export async function attachMeetingCitations(prisma, companyId, sources, docsById) {
  const out = []
  for (const src of sources) {
    if (src.source !== 'MEETING' || src.meeting) { out.push(src); continue }
    try {
      const doc = docsById.get(src.documentId) ?? { id: src.documentId, originalName: src.documentName, sourceMetadata: src.sourceMetadata }
      const base = meetingCitationBase(doc)
      const transcript = await prisma.transcript.findFirst({ where: { documentId: src.documentId, companyId } })
      if (!transcript) { out.push({ ...src, meeting: base }); continue }

      const hasRange = Number.isInteger(src.startChar) && Number.isInteger(src.endChar)
      let section = 'transcript'
      let segment = null
      if (hasRange) {
        if (src.endChar <= transcript.bodyStartChar) section = 'details'
        else if (src.startChar >= transcript.bodyEndChar) section = 'ai_summary'
        if (section === 'transcript') {
          const segs = await prisma.transcriptSegment.findMany({
            where: { documentId: src.documentId, companyId, endChar: { gt: src.startChar }, startChar: { lt: src.endChar } },
            orderBy: { startChar: 'asc' },
            take: 20,
          })
          if (segs.length) {
            const first = segs[0]
            const from = Math.max(first.startChar, src.startChar) - src.startChar
            const to = Math.min(first.endChar, src.endChar) - src.startChar
            segment = segmentCitation(String(src.text).slice(from, to), first.startSec, segs[segs.length - 1].endSec)
            segment.timestamp = formatTimestamp(first.startSec)
          }
        }
      } else {
        section = 'ai_summary' // graph evidence has no offsets; it is a fact from the indexed text, not a quotable segment
      }
      out.push({ ...src, meeting: { ...base, section, segment } })
    } catch (err) {
      console.warn('[ask] meeting citation could not be completed:', err?.code || err?.message)
      out.push(src)
    }
  }
  return out
}
