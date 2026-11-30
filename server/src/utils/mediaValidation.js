// What may be uploaded as a meeting file, and how it is checked. Used by routes/meetings.js and tested on its own.
//
// Two kinds of upload:
//   text   .txt .md .vtt .srt .docx .pdf   -> the text already exists (handled by the original meeting ingestion)
//   media  .mp3 .wav .m4a .mp4 .webm       -> speech that must be transcribed
//
// A file is accepted by EXTENSION (never by the type the client claims) and then its first bytes must match that
// format, so a renamed executable or text file does not pass as audio. The real decoding check happens again in the
// transcription service (ffprobe); this is the cheap first gate that keeps junk out of storage.
import fs from 'node:fs/promises'
import { MeetingInputError } from './meetings.js'

const hex = (buf, ...bytes) => bytes.every((b, i) => buf[i] === b)
const ascii = (buf, at, text) => buf.subarray(at, at + text.length).toString('latin1') === text

// -> true when the file head looks like the format. head = first bytes of the file.
const SNIFF = {
  mp3: (h) => ascii(h, 0, 'ID3') || (h.length > 1 && h[0] === 0xff && (h[1] & 0xe0) === 0xe0),
  wav: (h) => ascii(h, 0, 'RIFF') && ascii(h, 8, 'WAVE'),
  mp4: (h) => h.length >= 12 && ascii(h, 4, 'ftyp'), // .mp4 and .m4a are both ISO base media files
  webm: (h) => hex(h, 0x1a, 0x45, 0xdf, 0xa3), // EBML header (WebM / Matroska)
}

export const MEDIA_TYPES = Object.freeze({
  '.mp3': { label: 'MP3', kind: 'audio', sniff: 'mp3', mime: 'audio/mpeg' },
  '.wav': { label: 'WAV', kind: 'audio', sniff: 'wav', mime: 'audio/wav' },
  '.m4a': { label: 'M4A', kind: 'audio', sniff: 'mp4', mime: 'audio/mp4' },
  '.mp4': { label: 'MP4', kind: 'video', sniff: 'mp4', mime: 'video/mp4' },
  '.webm': { label: 'WEBM', kind: 'video', sniff: 'webm', mime: 'video/webm' }, // browser recordings are audio-only WebM
})

export const TEXT_EXTENSIONS = Object.freeze(['.txt', '.md', '.vtt', '.srt', '.docx', '.pdf'])
export const MEDIA_EXTENSIONS = Object.freeze(Object.keys(MEDIA_TYPES))
export const ALL_EXTENSIONS = Object.freeze([...MEDIA_EXTENSIONS, ...TEXT_EXTENSIONS])

function readMb(name, fallback, min, max) {
  const v = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback
}

// Limits are read per request, so a .env change only needs a restart.
export const maxMediaBytes = () => readMb('MEETING_MAX_MEDIA_MB', 500, 1, 5000) * 1024 * 1024
export const maxTextBytes = () => 5 * 1024 * 1024
export const maxMediaMinutes = () => readMb('MEETING_MAX_MEDIA_MINUTES', 240, 1, 1440)

export const extensionOf = (name) => {
  const m = /\.[A-Za-z0-9]{1,6}$/.exec(String(name ?? ''))
  return m ? m[0].toLowerCase() : ''
}

// 'media' | 'text' | null (not allowed)
export function classifyExtension(ext) {
  if (MEDIA_TYPES[ext]) return 'media'
  if (TEXT_EXTENSIONS.includes(ext)) return 'text'
  return null
}

export const ALLOWED_TYPES_MESSAGE = 'Only MP3, WAV, M4A, MP4, WEBM, TXT, MD, VTT, SRT, DOCX and PDF files are allowed'

// Throws MeetingInputError (status 400, safe message) unless the file is a plausible recording.
export async function validateMediaFile(filePath, ext, size) {
  const type = MEDIA_TYPES[ext]
  if (!type) throw new MeetingInputError(ALLOWED_TYPES_MESSAGE, 'UNSUPPORTED_TYPE')
  if (!size) throw new MeetingInputError('The file is empty', 'NO_TEXT')
  if (size > maxMediaBytes()) {
    throw new MeetingInputError(`The recording is too large (maximum ${Math.floor(maxMediaBytes() / 1024 / 1024)} MB)`, 'TOO_LARGE')
  }
  const handle = await fs.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(16)
    const { bytesRead } = await handle.read(buf, 0, 16, 0)
    if (!SNIFF[type.sniff](buf.subarray(0, bytesRead))) {
      throw new MeetingInputError(`This file is not a valid ${type.label} file`, 'INVALID_MEDIA')
    }
  } finally {
    await handle.close()
  }
  return type
}

// Languages the form may send. 'auto' lets Whisper detect it; 'hinglish' = mixed Hindi + English.
export const LANGUAGE_CHOICES = Object.freeze(['auto', 'en', 'hi', 'hinglish'])
export function parseLanguage(value) {
  if (value === undefined || value === null || value === '') return 'auto'
  const v = String(value).trim().toLowerCase()
  if (!LANGUAGE_CHOICES.includes(v)) throw new MeetingInputError('Language must be auto, en, hi or hinglish', 'INVALID_LANGUAGE')
  return v
}
