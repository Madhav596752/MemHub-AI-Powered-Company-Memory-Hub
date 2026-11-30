// Background worker for meeting jobs. The queue IS the TranscriptionJob table in PostgreSQL: nothing is lost on a restart
// and no extra infrastructure (Redis, RabbitMQ) is needed.
//
//   claim      PENDING -> PROCESSING with one UPDATE ... WHERE status = 'PENDING' (count 1 = this worker won). Two workers,
//              or two server instances, can never run the same job.
//   heartbeat  the running job refreshes heartbeatAt (see meetingPipeline.js).
//   recovery   a PROCESSING row whose heartbeat is older than MEETING_JOB_STALE_SECONDS (default 120) belongs to a crashed /
//              restarted process: it goes back to PENDING and is run again (the pipeline resumes at its first unfinished stage).
//   API calls  never wait for a job: routes only insert a PENDING row and call kick().
import prisma from '../prisma.js'
import { runMeetingJob } from './meetingPipeline.js'

const readInt = (name, fallback, min, max) => {
  const v = Number.parseInt(process.env[name] ?? '', 10)
  return Number.isInteger(v) && v >= min && v <= max ? v : fallback
}

export function createMeetingWorker({ db = prisma, run = runMeetingJob, concurrency, pollMs, staleMs } = {}) {
  const limit = concurrency ?? readInt('MEETING_WORKER_CONCURRENCY', 1, 1, 8)
  const every = pollMs ?? readInt('MEETING_WORKER_POLL_MS', 3000, 100, 60_000)
  const stale = staleMs ?? readInt('MEETING_JOB_STALE_SECONDS', 120, 10, 86_400) * 1000
  const running = new Set()
  let timer = null
  let stopped = true
  let ticking = false

  async function recoverStale() {
    const cutoff = new Date(Date.now() - stale)
    const res = await db.transcriptionJob.updateMany({
      where: { status: 'PROCESSING', OR: [{ heartbeatAt: { lt: cutoff } }, { heartbeatAt: null }] },
      data: { status: 'PENDING', stage: 'queued', lockedAt: null },
    })
    if (res.count) console.warn(`[meeting-worker] re-queued ${res.count} interrupted job(s)`)
    return res.count
  }

  async function claim() {
    const next = await db.transcriptionJob.findFirst({ where: { status: 'PENDING' }, orderBy: { createdAt: 'asc' } })
    if (!next) return null
    const now = new Date()
    const won = await db.transcriptionJob.updateMany({
      where: { id: next.id, status: 'PENDING' },
      data: { status: 'PROCESSING', lockedAt: now, heartbeatAt: now, startedAt: next.startedAt ?? now, attempts: { increment: 1 }, finishedAt: null },
    })
    if (won.count !== 1) return null // another worker claimed it first
    return db.transcriptionJob.findFirst({ where: { id: next.id } })
  }

  async function tick() {
    if (stopped || ticking) return
    ticking = true
    try {
      await recoverStale().catch((err) => console.error('[meeting-worker] recovery failed:', err?.code || err?.message))
      while (!stopped && running.size < limit) {
        const job = await claim()
        if (!job) break
        const p = Promise.resolve()
          .then(() => run(job))
          .catch(async (err) => {
            console.error('[meeting-worker] job crashed:', err?.message)
            await db.transcriptionJob.updateMany({ where: { id: job.id, status: 'PROCESSING' }, data: { status: 'FAILED', errorCode: 'PROCESSING_FAILED', errorMessage: 'Processing failed unexpectedly. Please retry.', finishedAt: new Date() } }).catch(() => {})
          })
          .finally(() => { running.delete(p); if (!stopped) setImmediate(() => tick()) })
        running.add(p)
      }
    } catch (err) {
      console.error('[meeting-worker] poll failed:', err?.code || err?.message)
    } finally {
      ticking = false
    }
  }

  return {
    start() {
      if (!stopped) return
      stopped = false
      timer = setInterval(tick, every)
      timer.unref?.()
      tick()
    },
    kick() { if (!stopped) setImmediate(tick) },
    async stop() {
      stopped = true
      clearInterval(timer)
      await Promise.allSettled([...running])
    },
    tick, claim, recoverStale,
    get activeJobs() { return running.size },
  }
}

// The process-wide worker (started from index.js). Routes call kickMeetingWorker() after queueing a job; it does nothing
// when the worker is not running (for example in tests).
let shared = null
export function startMeetingWorker() {
  shared ??= createMeetingWorker()
  shared.start()
  return shared
}
export const kickMeetingWorker = () => shared?.kick()
export const stopMeetingWorker = async () => { await shared?.stop(); shared = null }
