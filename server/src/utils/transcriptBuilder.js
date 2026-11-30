// Speech segments -> the transcript text that is stored in Document.extractedText, plus the character offsets that tie
// every segment back to that text. Pure functions, no I/O.
//
// Why offsets instead of storing each segment's text again: the transcript text exists ONCE (Document.extractedText, the
// text that is chunked and indexed). A TranscriptSegment row only keeps { startSec, endSec, startChar, endChar }, so
// extractedText.slice(startChar, endChar) is the segment's text. A RAG chunk has the same kind of offsets, so the
// timestamp of any chunk (= any citation) is found by looking at which segments overlap it.
//
// Paragraphs: segments are joined with a space; a blank line starts a new paragraph after a pause (default 2 s), at the
// end of a long paragraph (default 700 characters) that ends a sentence, or when the speaker changes.

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g
const SENTENCE_END = /[.!?।॥…]["')\]]?$/

const sanitize = (t) => String(t ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim()

export function formatTimestamp(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`
}

export const countWords = (text) => (String(text).match(/[\p{L}\p{M}\p{N}]+/gu) || []).length // \p{M}: Hindi vowel signs are combining marks, not word breaks

// segments: [{ start, end, text, speaker?, language? }] in seconds, in order.
// -> { text, segments: [{ idx, startSec, endSec, startChar, endChar, speaker, language }], paragraphs, wordCount }
// startChar / endChar are offsets INTO `text` (add the body's start offset when the text is placed inside a larger document).
export function buildTranscriptBody(segments, { pauseSec = 2, maxParagraphChars = 700 } = {}) {
  let text = ''
  let paraChars = 0
  let paragraphs = 0
  let prev = null
  const rows = []
  for (const seg of segments) {
    const t = sanitize(seg.text)
    if (!t) continue
    const speaker = seg.speaker ? sanitize(seg.speaker).slice(0, 100) : null
    if (prev) {
      const pause = Number(seg.start) - Number(prev.end)
      const speakerChanged = (speaker || null) !== (prev.speaker || null)
      const longEnough = paraChars >= maxParagraphChars && SENTENCE_END.test(prev.text)
      if (pause >= pauseSec || speakerChanged || longEnough) {
        text += '\n\n'
        paraChars = 0
        paragraphs += 1
      } else {
        text += ' '
      }
    } else {
      paragraphs = 1
    }
    const startChar = text.length
    text += t
    paraChars += t.length
    rows.push({ idx: rows.length, startSec: Number(seg.start), endSec: Number(seg.end), startChar, endChar: text.length, speaker, language: seg.language ?? null })
    prev = { end: seg.end, text: t, speaker }
  }
  return { text, segments: rows, paragraphs, wordCount: countWords(text) }
}

// Segments (with ABSOLUTE offsets) that overlap [startChar, endChar). rows must be sorted by startChar.
export function segmentsInRange(rows, startChar, endChar) {
  if (!Array.isArray(rows) || !Number.isFinite(startChar) || !Number.isFinite(endChar)) return []
  return rows.filter((r) => r.endChar > startChar && r.startChar < endChar)
}

// The segment that contains a character offset (or the next one after it, when the offset falls on a paragraph break).
export function segmentAtChar(rows, offset) {
  if (!Array.isArray(rows) || rows.length === 0 || !Number.isFinite(offset)) return null
  return rows.find((r) => offset < r.endChar) ?? null
}
