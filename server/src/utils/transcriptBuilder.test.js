import test from 'node:test'
import assert from 'node:assert/strict'
import { buildTranscriptBody, formatTimestamp, segmentAtChar, segmentsInRange, countWords } from './transcriptBuilder.js'

const seg = (start, end, text, extra = {}) => ({ start, end, text, ...extra })

test('timestamps: mm:ss under an hour, h:mm:ss above, never negative', () => {
  assert.equal(formatTimestamp(0), '00:00')
  assert.equal(formatTimestamp(65.9), '01:05')
  assert.equal(formatTimestamp(3725), '1:02:05')
  assert.equal(formatTimestamp(-5), '00:00')
  assert.equal(formatTimestamp(NaN), '00:00')
})

test('every segment can be cut back out of the text by its offsets, including Hindi and mixed text', () => {
  const input = [
    seg(0, 2, '  Good morning   everyone. '),
    seg(2.1, 5, 'आज हम database migration पर बात करेंगे।'),
    seg(5.2, 7, 'Priya, can you take the Redis task?'),
    seg(30, 33, 'Next topic: the release.'),
  ]
  const out = buildTranscriptBody(input)
  assert.equal(out.segments.length, 4)
  assert.deepEqual(out.segments.map((s) => out.text.slice(s.startChar, s.endChar)), [
    'Good morning everyone.', 'आज हम database migration पर बात करेंगे।', 'Priya, can you take the Redis task?', 'Next topic: the release.',
  ])
  assert.deepEqual(out.segments.map((s) => [s.startSec, s.endSec]), [[0, 2], [2.1, 5], [5.2, 7], [30, 33]])
  assert.ok(out.wordCount > 15)
})

test('paragraphs: a long pause starts a new paragraph, a short pause continues the sentence flow', () => {
  const out = buildTranscriptBody([seg(0, 2, 'One.'), seg(2.5, 4, 'Two.'), seg(10, 12, 'Three.')])
  assert.equal(out.text, 'One. Two.\n\nThree.')
  assert.equal(out.paragraphs, 2)
})

test('paragraphs: a speaker change starts a new paragraph; a very long paragraph breaks at a sentence end', () => {
  const sp = buildTranscriptBody([seg(0, 1, 'Hi.', { speaker: 'Priya' }), seg(1, 2, 'Hello.', { speaker: 'Sam' })])
  assert.equal(sp.text, 'Hi.\n\nHello.')
  const long = buildTranscriptBody(Array.from({ length: 40 }, (_, i) => seg(i, i + 0.9, `This is sentence number ${i} of a long monologue.`)), { maxParagraphChars: 300 })
  assert.ok(long.paragraphs > 3)
  for (const s of long.segments) assert.match(long.text.slice(s.startChar, s.endChar), /^This is sentence number \d+ of a long monologue\.$/)
})

test('empty / whitespace segments are skipped and indexes stay consecutive; control characters are removed', () => {
  const out = buildTranscriptBody([seg(0, 1, '   '), seg(1, 2, 'real\u0000 text\u0007'), seg(2, 3, ''), seg(3, 4, 'more')])
  assert.deepEqual(out.segments.map((s) => s.idx), [0, 1])
  assert.equal(out.text, 'real text more')
  assert.equal(buildTranscriptBody([]).text, '')
})

test('the text never contains three newlines in a row (so cleanText leaves offsets untouched)', () => {
  const out = buildTranscriptBody([seg(0, 1, 'a'), seg(50, 51, 'b'), seg(100, 101, 'c')])
  assert.ok(!/\n{3,}/.test(out.text))
})

test('segmentsInRange / segmentAtChar find the segments behind a chunk (used for citations)', () => {
  const rows = [{ startChar: 0, endChar: 10, startSec: 0 }, { startChar: 12, endChar: 30, startSec: 5 }, { startChar: 32, endChar: 50, startSec: 9 }]
  assert.deepEqual(segmentsInRange(rows, 8, 20).map((r) => r.startSec), [0, 5])
  assert.deepEqual(segmentsInRange(rows, 50, 60), [])
  assert.equal(segmentAtChar(rows, 15).startSec, 5)
  assert.equal(segmentAtChar(rows, 11).startSec, 5) // on the paragraph break: the next segment
  assert.equal(segmentAtChar(rows, 99), null)
  assert.deepEqual(segmentsInRange(null, 0, 1), [])
  assert.equal(countWords('हम आज बात करेंगे। OK'), 5)
})
