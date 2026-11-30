#!/usr/bin/env node
// Schema drift check: compares prisma/schema.prisma with a live PostgreSQL database that was built by applying the
// migration history. It is a stand-in for `prisma migrate diff` where the Prisma schema engine cannot be
// downloaded (air-gapped CI, restricted sandboxes). Where the engine is available, prefer:
//   npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --exit-code
//
// Usage:  DATABASE_URL=postgresql://... node scripts/check-schema-drift.js
// Needs:  the `psql` client on PATH. Exit code 0 = no drift, 1 = drift, 2 = could not run.
//
// Compared: tables, columns, nullability, base types, enum types, defaults (present / absent), primary keys,
// unique + plain indexes (columns AND Prisma-convention names), foreign keys (columns, target, ON DELETE/UPDATE).
// Not compared: exact default values, enum value lists, column order, collation.

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const schemaPath = process.argv[2] || path.join(here, '..', 'prisma', 'schema.prisma')
const url = process.env.DATABASE_URL
if (!url) { console.error('DATABASE_URL is required'); process.exit(2) }

function sql(query) {
  const out = execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-X', '-q', '-t', '-A', '-F', '\t', '-c', query], { encoding: 'utf8' })
  return out.split('\n').filter(Boolean).map((l) => l.split('\t'))
}

// ---------- parse schema.prisma ----------
const src = fs.readFileSync(schemaPath, 'utf8').replace(/\/\/.*$/gm, '')
const enums = new Set([...src.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1]))
const modelNames = new Set([...src.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]))
const BASE = { String: 'text', Int: 'integer', Boolean: 'boolean', DateTime: 'timestamp without time zone', Json: 'jsonb', Float: 'double precision', BigInt: 'bigint', Decimal: 'numeric', Bytes: 'bytea' }

const models = {}
for (const m of src.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
  const [, name, body] = m
  const model = { name, cols: {}, pk: [], uniques: [], indexes: [], fks: [] }
  for (const raw of body.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const blockAttr = line.match(/^@@(index|unique)\(\[([^\]]+)\]/)
    if (blockAttr) {
      const cols = blockAttr[2].split(',').map((s) => s.trim())
      ;(blockAttr[1] === 'unique' ? model.uniques : model.indexes).push(cols)
      continue
    }
    if (line.startsWith('@@')) { console.error(`UNHANDLED block attribute in ${name}: ${line}`); process.exit(2) }
    const f = line.match(/^(\w+)\s+(Unsupported\("[^"]+"\)|\w+)(\[\])?(\?)?\s*(.*)$/)
    if (!f) continue
    const [, fname, ftype, isList, isOpt, rest] = f
    if (modelNames.has(ftype)) {
      const rel = rest.match(/@relation\(([^)]*)\)/)
      const fields = rel && rel[1].match(/fields:\s*\[([^\]]+)\]/)
      const refs = rel && rel[1].match(/references:\s*\[([^\]]+)\]/)
      if (fields && refs) {
        const del = rel[1].match(/onDelete:\s*(\w+)/)
        const upd = rel[1].match(/onUpdate:\s*(\w+)/)
        model.fks.push({ cols: fields[1].split(',').map((s) => s.trim()), refTable: ftype, refCols: refs[1].split(',').map((s) => s.trim()), optional: !!isOpt, onDelete: del && del[1], onUpdate: upd && upd[1] })
      }
      continue
    }
    if (isList) { console.error(`UNHANDLED scalar list ${name}.${fname}`); process.exit(2) }
    const unsup = ftype.match(/^Unsupported\("([^"]+)"\)$/)
    const isEnum = enums.has(ftype)
    if (!unsup && !isEnum && !BASE[ftype]) { console.error(`UNHANDLED type ${ftype} on ${name}.${fname}`); process.exit(2) }
    const def = rest.match(/@default\((.*?)\)(?=\s|$)/)
    const dbDefault = !!def && !/^(uuid|cuid|autoincrement)\(/.test(def[1]) // uuid()/cuid() are generated client-side
    model.cols[fname] = { type: unsup ? unsup[1] : isEnum ? `enum:${ftype}` : BASE[ftype], nullable: !!isOpt, hasDefault: dbDefault }
    if (/@id\b/.test(rest)) model.pk.push(fname)
    if (/@unique\b/.test(rest)) model.uniques.push([fname])
  }
  models[name] = model
}

// ---------- read the live database ----------
const problems = []
const bad = (m) => problems.push(m)
const dbCols = sql(`SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default IS NOT NULL
                    FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY 1, ordinal_position`)
const dbTables = new Set(dbCols.map((r) => r[0]))
const byTable = {}
for (const [t, c, dt, udt, nul, hasDef] of dbCols) (byTable[t] ||= {})[c] = { type: dt === 'USER-DEFINED' ? `enum:${udt}` : dt, nullable: nul === 'YES', hasDefault: hasDef === 't' }

const dbIdx = sql(`SELECT c.relname, i.relname, ix.indisunique, ix.indisprimary,
                          (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(ix.indkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum)
                   FROM pg_index ix JOIN pg_class c ON c.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema()`)
const idxByTable = {}
for (const [t, name, uniq, prim, cols] of dbIdx) (idxByTable[t] ||= []).push({ name, unique: uniq === 't', primary: prim === 't', cols })

const ACT = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }
const dbFks = sql(`SELECT c.relname, con.conname, ref.relname, con.confdeltype, con.confupdtype,
                          (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum),
                          (SELECT string_agg(a.attname, ',' ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum)
                   FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_class ref ON ref.oid = con.confrelid
                   JOIN pg_namespace n ON n.oid = c.relnamespace WHERE con.contype = 'f' AND n.nspname = current_schema()`)
const fkByTable = {}
for (const [t, name, ref, del, upd, cols, refCols] of dbFks) (fkByTable[t] ||= []).push({ name, ref, del: ACT[del], upd: ACT[upd], cols, refCols })

// ---------- compare ----------
for (const t of dbTables) if (t !== '_prisma_migrations' && !models[t]) bad(`table "${t}" exists in the database but not in schema.prisma`)
for (const model of Object.values(models)) {
  const t = model.name
  if (!dbTables.has(t)) { bad(`table "${t}" is in schema.prisma but missing from the database`); continue }
  const have = byTable[t]
  for (const [c, want] of Object.entries(model.cols)) {
    const got = have[c]
    if (!got) { bad(`${t}.${c}: missing column`); continue }
    if (got.type !== want.type) bad(`${t}.${c}: type ${got.type} in DB, ${want.type} in schema`)
    if (got.nullable !== want.nullable) bad(`${t}.${c}: ${got.nullable ? 'NULL' : 'NOT NULL'} in DB, ${want.nullable ? 'optional' : 'required'} in schema`)
    if (got.hasDefault !== want.hasDefault) bad(`${t}.${c}: DB default ${got.hasDefault ? 'present' : 'absent'}, schema expects ${want.hasDefault ? 'present' : 'absent'}`)
  }
  for (const c of Object.keys(have)) if (!model.cols[c]) bad(`${t}.${c}: column exists in the database but not in schema.prisma`)

  const idx = idxByTable[t] || []
  const expectIdx = [
    { name: `${t}_pkey`, cols: model.pk.join(','), unique: true, primary: true },
    ...model.uniques.map((cols) => ({ name: `${t}_${cols.join('_')}_key`, cols: cols.join(','), unique: true, primary: false })),
    ...model.indexes.map((cols) => ({ name: `${t}_${cols.join('_')}_idx`, cols: cols.join(','), unique: false, primary: false })),
  ]
  for (const e of expectIdx) {
    const g = idx.find((i) => i.name === e.name)
    if (!g) { const alt = idx.find((i) => i.cols === e.cols && i.unique === e.unique); bad(`${t}: index/constraint "${e.name}" (${e.cols}) missing${alt ? ` (a same-column one exists under the name "${alt.name}")` : ''}`); continue }
    if (g.cols !== e.cols || g.unique !== e.unique) bad(`${t}: "${e.name}" is ${g.unique ? 'UNIQUE ' : ''}(${g.cols}) in DB, expected ${e.unique ? 'UNIQUE ' : ''}(${e.cols})`)
  }
  for (const i of idx) if (!expectIdx.some((e) => e.name === i.name)) bad(`${t}: index "${i.name}" (${i.cols}) exists in the database but not in schema.prisma`)

  const fks = fkByTable[t] || []
  const expectFk = model.fks.map((f) => ({
    name: `${t}_${f.cols.join('_')}_fkey`, cols: f.cols.join(','), ref: f.refTable, refCols: f.refCols.join(','),
    del: (f.onDelete ? { Cascade: 'CASCADE', SetNull: 'SET NULL', Restrict: 'RESTRICT', NoAction: 'NO ACTION' }[f.onDelete] : f.optional ? 'SET NULL' : 'RESTRICT'),
    upd: (f.onUpdate ? { Cascade: 'CASCADE', SetNull: 'SET NULL', Restrict: 'RESTRICT', NoAction: 'NO ACTION' }[f.onUpdate] : 'CASCADE'),
  }))
  for (const e of expectFk) {
    const g = fks.find((x) => x.name === e.name)
    if (!g) { bad(`${t}: foreign key "${e.name}" missing`); continue }
    if (g.cols !== e.cols || g.ref !== e.ref || g.refCols !== e.refCols) bad(`${t}: FK "${e.name}" points (${g.cols}) -> ${g.ref}(${g.refCols}), expected (${e.cols}) -> ${e.ref}(${e.refCols})`)
    if (g.del !== e.del) bad(`${t}: FK "${e.name}" ON DELETE ${g.del} in DB, ${e.del} in schema`)
    if (g.upd !== e.upd) bad(`${t}: FK "${e.name}" ON UPDATE ${g.upd} in DB, ${e.upd} in schema`)
  }
  for (const g of fks) if (!expectFk.some((e) => e.name === g.name)) bad(`${t}: foreign key "${g.name}" exists in the database but not in schema.prisma`)
}

const n = Object.keys(models).length
if (problems.length) {
  console.error(`SCHEMA DRIFT: ${problems.length} difference(s) across ${n} models`)
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log(`OK: database matches schema.prisma (${n} models; columns, types, nullability, defaults, indexes, unique constraints, foreign keys)`)
