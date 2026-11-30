// Runs fn inside a database transaction when the client supports it (real Prisma), otherwise directly (test doubles).
// Used where several rows must change together (a transcript + its segments + the document text).
export function runInTransaction(prisma, fn, options = { timeout: 60_000, maxWait: 10_000 }) {
  return typeof prisma.$transaction === 'function' ? prisma.$transaction((tx) => fn(tx), options) : fn(prisma)
}
