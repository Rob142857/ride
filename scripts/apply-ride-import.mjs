#!/usr/bin/env node
/* global process, console, fetch */
// Applies api/migrations/2026-12-12_ride_import/ (track trips, Phase 1) to a D1 database. Safe to re-run.
//
//   node scripts/apply-ride-import.mjs <db-name> --yes
//
// For each ALTER file (01 to 08, one ALTER each, in name order):
//   1. read PRAGMA table_info(<table>);
//   2. run the file only if the column is missing, otherwise print "skip";
//   3. read table_info again and STOP on any mismatch (column missing, or a different type, NOT NULL or default).
// Then it runs 09_indexes_triggers.sql (every statement IF NOT EXISTS), checks the two indexes and two triggers
// exist, and prints the final table_info of each table. A second run prints "skip" for every ALTER and changes nothing.
//
// Procedure (design-v4 section 3): export first with `npx wrangler d1 export` (docs/restore.md), then run this,
// then deploy code only after it ends with PASS. Rob's yes is needed before it touches ride-db.
// Needs CLOUDFLARE_API_TOKEN (D1 edit) and CLOUDFLARE_ACCOUNT_ID in the environment. Prints schema only, never rows.
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIGRATION_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'api', 'migrations', '2026-12-12_ride_import');
const ALTER = /^\s*ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)\s+([^;]+);\s*$/i;
export const EXPECTED_INDEXES = ['idx_trips_user_external', 'idx_ride_logs_trip_end'];
export const EXPECTED_TRIGGERS = ['trips_locked_never_public', 'trips_lock_bool'];

/** SQL with "--" comment lines removed. */
const stripComments = sql => sql.split(/\r?\n/).filter(line => !/^\s*--/.test(line)).join('\n').trim();

/** One ALTER file: { table, column, type, notNull, dflt, sql }. Throws unless the file is exactly one ADD COLUMN. */
export function parseAlterFile(text) {
  const sql = stripComments(text);
  const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
  const match = ALTER.exec(sql);
  if (statements.length !== 1 || !match) throw new Error('an ALTER file must hold exactly one ALTER TABLE ... ADD COLUMN statement');
  const decl = match[3].trim();
  const type = decl.split(/\s+/)[0].toUpperCase();
  const notNull = /\bNOT\s+NULL\b/i.test(decl);
  const dflt = /\bDEFAULT\s+('(?:[^']|'')*'|-?\d+(?:\.\d+)?|NULL)/i.exec(decl)?.[1] ?? null;
  return { table: match[1], column: match[2], type, notNull, dflt, sql };
}

/** Split a file of statements; a CREATE TRIGGER runs to its END;. */
export function splitStatements(text) {
  const out = [];
  let current = [];
  let inTrigger = false;
  for (const line of stripComments(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!current.length && /^\s*CREATE\s+TRIGGER\b/i.test(line)) inTrigger = true;
    current.push(line);
    const done = inTrigger ? /\bEND\s*;\s*$/i.test(line) : /;\s*$/.test(line);
    if (done) { out.push(current.join('\n')); current = []; inTrigger = false; }
  }
  if (current.length) throw new Error('unterminated statement at the end of the file');
  return out;
}

function columnMismatch(info, want) {
  const col = info.find(c => c.name === want.column);
  if (!col) return `${want.table}.${want.column} is missing`;
  if (String(col.type).toUpperCase() !== want.type) return `${want.table}.${want.column} type is ${col.type}, expected ${want.type}`;
  if (!!Number(col.notnull) !== want.notNull) return `${want.table}.${want.column} NOT NULL is ${!!Number(col.notnull)}, expected ${want.notNull}`;
  const have = col.dflt_value === undefined || col.dflt_value === null ? null : String(col.dflt_value);
  const expected = want.dflt === null || /^NULL$/i.test(want.dflt) ? null : want.dflt;
  if (have !== expected) return `${want.table}.${want.column} default is ${have}, expected ${expected}`;
  return null;
}

/**
 * Apply the migration set through `run(sql)`, which returns the result rows (or [] for DDL).
 * Returns { applied, skipped, tables } or throws on any mismatch. `log` gets one line per step.
 */
export async function applyRideImport(run, { dir = MIGRATION_DIR, log = () => {} } = {}) {
  const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const alters = files.filter(f => /^0[1-8]_/.test(f));
  const finalFile = files.find(f => /^09_/.test(f));
  if (alters.length !== 8 || !finalFile) throw new Error(`expected files 01 to 08 and 09 in ${dir}`);
  const tableInfo = async table => run(`PRAGMA table_info(${table})`);
  const applied = [];
  const skipped = [];
  for (const file of alters) {
    const want = parseAlterFile(readFileSync(join(dir, file), 'utf8'));
    const before = await tableInfo(want.table);
    if (!before.length) throw new Error(`STOP ${file}: table ${want.table} not found`);
    if (before.some(c => c.name === want.column)) {
      const problem = columnMismatch(before, want);
      if (problem) throw new Error(`STOP ${file}: ${problem}`);
      skipped.push(file);
      log(`skip  ${file} (${want.table}.${want.column} exists)`);
      continue;
    }
    await run(want.sql);
    const problem = columnMismatch(await tableInfo(want.table), want);
    if (problem) throw new Error(`STOP ${file}: ${problem}`);
    applied.push(file);
    log(`done  ${file} (${want.table}.${want.column} added)`);
  }
  for (const statement of splitStatements(readFileSync(join(dir, finalFile), 'utf8'))) {
    if (!/\bIF\s+NOT\s+EXISTS\b/i.test(statement)) throw new Error(`STOP ${finalFile}: every statement must be IF NOT EXISTS`);
    await run(statement);
  }
  const master = await run("SELECT type, name FROM sqlite_master WHERE type IN ('index', 'trigger')");
  const names = new Set(master.map(row => `${row.type}:${row.name}`));
  for (const name of EXPECTED_INDEXES) if (!names.has(`index:${name}`)) throw new Error(`STOP ${finalFile}: index ${name} missing`);
  for (const name of EXPECTED_TRIGGERS) if (!names.has(`trigger:${name}`)) throw new Error(`STOP ${finalFile}: trigger ${name} missing`);
  log(`done  ${finalFile} (indexes and triggers present)`);
  const tables = {};
  for (const table of ['trips', 'ride_logs', 'api_token_audit']) {
    tables[table] = (await tableInfo(table)).map(c => `${c.name} ${c.type}${Number(c.notnull) ? ' NOT NULL' : ''}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''}`);
  }
  return { applied, skipped, tables };
}

async function main() {
  const args = process.argv.slice(2);
  const target = args.find(a => !a.startsWith('--'));
  if (!target || !args.includes('--yes')) {
    console.error('usage: node scripts/apply-ride-import.mjs <db-name> --yes   (export first: docs/restore.md)');
    process.exit(2);
  }
  const T = process.env.CLOUDFLARE_API_TOKEN, A = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!T || !A) { console.error('need CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID'); process.exit(2); }
  const api = async (path, body) => {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${T}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const j = await r.json();
    if (!j.success) throw new Error(`api ${path.slice(0, 40)}: ${JSON.stringify(j.errors).slice(0, 200)}`);
    return j.result;
  };
  const db = (await api('/d1/database?per_page=100')).find(d => d.name === target);
  if (!db) throw new Error(`no database named ${target}`);
  const run = async sql => (await api(`/d1/database/${db.uuid}/query`, { sql }))[0]?.results || [];
  const result = await applyRideImport(run, { log: line => console.log(line) });
  for (const [table, cols] of Object.entries(result.tables)) console.log(`${table}: ${cols.join(', ')}`);
  console.log(`PASS: ${result.applied.length} applied, ${result.skipped.length} skipped`);
}

// Run when started as a script. Matched by file name, not full path: on Windows a drive-letter case or
// short-path difference made the full-path test fail silently (exit 0, no PASS line). Always ends with PASS or FAIL.
if (process.argv[1] && basename(process.argv[1]).toLowerCase() === basename(fileURLToPath(import.meta.url)).toLowerCase()) {
  main().catch(error => { console.error(`FAIL: ${error.message}`); process.exit(1); });
}
