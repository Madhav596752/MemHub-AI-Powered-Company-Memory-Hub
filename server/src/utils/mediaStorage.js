// Where meeting recordings live. Raw audio/video is NEVER stored in PostgreSQL: the database only keeps the storage
// key (Document.sourceMetadata.media.key); the bytes are files on disk under MEDIA_STORAGE_DIR.
//
//   <root>/<companyId>/<documentId><ext>      mode 0600, directory 0700
//
// Why local disk (and not Cloudinary like documents): recordings are large (hundreds of MB), private, and the
// transcription service needs to read them again for a retry. Cloudinary's raw upload limit and public-URL model are a
// poor fit. This module is the single place that touches those files, so moving to S3 / Azure Blob later means
// replacing the functions below, nothing else.
//
// Keys are generated here from two UUIDs and an extension from a fixed allow-list, and every path is re-checked to be
// inside the root, so a key can never point outside it (no "..", no absolute paths, no other company's folder).
import fs from 'node:fs/promises'
import path from 'node:path'
import { MEDIA_TYPES } from './mediaValidation.js'

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const KEY_RE = new RegExp(`^(${UUID})/(${UUID})(\\.[a-z0-9]{2,5})$`, 'i')

export const storageRoot = () => path.resolve(process.env.MEDIA_STORAGE_DIR || path.join(process.cwd(), 'storage', 'meetings'))

export class MediaStorageError extends Error {
  constructor(message, code = 'MEDIA_STORAGE_FAILED') {
    super(message)
    this.name = 'MediaStorageError'
    this.code = code
    this.status = 500
  }
}

export function mediaKey(companyId, documentId, ext) {
  const key = `${companyId}/${documentId}${ext}`
  if (!KEY_RE.test(key) || !MEDIA_TYPES[ext]) throw new MediaStorageError('Invalid storage key', 'MEDIA_KEY_INVALID')
  return key
}

// key -> absolute path inside the storage root, or throws.
export function mediaPath(key) {
  const m = typeof key === 'string' ? KEY_RE.exec(key) : null
  if (!m || !MEDIA_TYPES[m[3].toLowerCase()]) throw new MediaStorageError('Invalid storage key', 'MEDIA_KEY_INVALID') // only known recording extensions
  const root = storageRoot()
  const full = path.resolve(root, key)
  if (!full.startsWith(root + path.sep)) throw new MediaStorageError('Invalid storage key', 'MEDIA_KEY_INVALID')
  return full
}

// Moves an upload from its temp file into storage. Returns the key.
export async function storeMedia({ companyId, documentId, tmpPath, ext }) {
  const key = mediaKey(companyId, documentId, ext)
  const dest = mediaPath(key)
  try {
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
    try {
      await fs.rename(tmpPath, dest)
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err // temp dir on another device: copy, then remove the temp file
      await fs.copyFile(tmpPath, dest)
      await fs.unlink(tmpPath).catch(() => {})
    }
    await fs.chmod(dest, 0o600)
  } catch (err) {
    console.error('[media] could not store recording:', err?.code || err?.message)
    throw new MediaStorageError('The recording could not be saved on the server.')
  }
  return key
}

export async function mediaExists(key) {
  try {
    return (await fs.stat(mediaPath(key))).isFile()
  } catch {
    return false
  }
}

// Deletion. The file is unlinked immediately and a missing file counts as deleted. This is NOT a forensic wipe: overwriting
// in place does not reliably destroy data on SSDs or copy-on-write / journaling filesystems, so for real "secure deletion"
// keep MEDIA_STORAGE_DIR on an encrypted volume (see README, Security). Throws if the file exists but cannot be removed,
// so a caller never reports a meeting as deleted while its recording is still on disk.
export async function removeMedia(key) {
  let full
  try {
    full = mediaPath(key)
  } catch {
    return false
  }
  try {
    await fs.unlink(full)
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return true
    console.error('[media] could not delete recording:', err?.code || err?.message)
    throw new MediaStorageError('The recording file could not be deleted.')
  }
}
