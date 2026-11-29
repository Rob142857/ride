#!/usr/bin/env node
/* eslint-env node */
/* global process, console, fetch */
// One-command restore of a `wrangler d1 export` file into a NEW, EMPTY D1 database (Ride, 30 Nov 2026).
//
//   node scripts/restore-d1.mjs <export.sql> <target-db-name>
//
// Why this exists: Ride rows reach 1.7 MB (route geometry), so `wrangler d1 execute --file` fails with
// SQLITE_TOOBIG and the export's one-line INSERTs are too long for D1. This script loads the export into
// a local SQLite file, then writes it to the target through the D1 REST API one row at a time with BOUND
// parameters, cutting any long text value into chunks (INSERT first piece, then append the rest).
// Order: tables, data, indexes, triggers LAST (a trigger written earlier would fire on the inserts).
// Then it proves the copy: per table row count + SHA-256 over every row, local file vs target.
//
// Safety: refuses a target called ride-db (production), refuses a target that already has tables.
// Putting a restored database into service is a separate step (new binding in wrangler.toml, a deploy,
// Rob's yes). Needs CLOUDFLARE_API_TOKEN (D1 edit) and CLOUDFLARE_ACCOUNT_ID in the environment.
// Prints counts and PASS/FAIL only, never row content.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [exportFile, target] = process.argv.slice(2);
if (!exportFile || !target) { console.error('usage: node scripts/restore-d1.mjs <export.sql> <target-db-name>'); process.exit(2); }
if (target === 'ride-db') { console.error('REFUSED: ride-db is production. Restore into a NEW database.'); process.exit(2); }
const T = process.env.CLOUDFLARE_API_TOKEN, A = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!T || !A) { console.error('need CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID'); process.exit(2); }

const CHUNK = 30000; // characters per bound value: well under D1 limits even at 3 bytes a character
const api = async (path, body) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${A}${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${T}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const j = await r.json();
  if (!j.success) throw new Error(`api ${path.slice(0, 40)}: ${JSON.stringify(j.errors).slice(0, 160)}`);
  return j.result;
};
const dbs = await api('/d1/database?per_page=100');
const db = dbs.find((d) => d.name === target);
if (!db) throw new Error(`no database named ${target}: create it first (npx wrangler d1 create ${target})`);
const run = async (sql, params = []) => (await api(`/d1/database/${db.uuid}/query`, { sql, params }))[0];
const existing = (await run("SELECT count(*) c FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).results[0].c;
if (existing) throw new Error(`REFUSED: ${target} already has ${existing} objects; restore only into an empty database`);

// 1 load the export into a local SQLite file, in dependency order (tables, indexes, data, triggers)
const tmp = mkdtempSync(join(tmpdir(), 'ride-restore-'));
const START = /^(PRAGMA|CREATE TABLE|CREATE INDEX|CREATE UNIQUE INDEX|CREATE TRIGGER|CREATE VIEW|INSERT INTO)\b/;
const blocks = [];
for (const line of readFileSync(exportFile, 'utf8').split(/\r?\n/)) {
  if (START.test(line) || !blocks.length) blocks.push([line]); else blocks[blocks.length - 1].push(line);
}
const kind = (b) => { const m = b[0].match(START); const k = m ? m[1] : 'OTHER'; return k.startsWith('CREATE TABLE') ? 1 : k.includes('INDEX') ? 2 : k === 'INSERT INTO' ? 3 : k === 'CREATE TRIGGER' ? 4 : k === 'PRAGMA' ? 0 : 5; };
const ordered = blocks.map((b, i) => ({ b, i, k: kind(b) })).sort((x, y) => x.k - y.k || x.i - y.i);
const local = new DatabaseSync(join(tmp, 'local.sqlite'));
local.exec(ordered.map((o) => o.b.join('\n')).join('\n'));

// 2 write to the target
const master = local.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all();
const byName = new Map(master.filter((m) => m.type === 'table').map((m) => [m.name, m]));
// parents before children: D1 checks foreign keys on every statement, so a child row cannot go in first
const tables = [], seen = new Set();
const visit = (name, trail = []) => {
  if (seen.has(name)) return;
  if (trail.includes(name)) throw new Error(`foreign-key cycle through ${trail.concat(name).join(' > ')}: needs a manual order`);
  for (const f of local.prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list('${name}')`).all()) if (f.parent !== name && byName.has(f.parent)) visit(f.parent, trail.concat(name));
  seen.add(name); tables.push(byName.get(name));
};
for (const n of [...byName.keys()].sort()) visit(n);
for (const t of tables) await run(t.sql);
let rows = 0, chunked = 0;
for (const t of tables) {
  const cols = local.prepare(`SELECT name FROM pragma_table_info('${t.name}')`).all().map((c) => c.name);
  if (cols.length > 99) throw new Error(`${t.name} has too many columns for one bound insert`);
  const q = (c) => `"${c}"`;
  const ins = `INSERT INTO "${t.name}" (rowid, ${cols.map(q).join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})`;
  for (const row of local.prepare(`SELECT rowid AS _rid, * FROM "${t.name}" ORDER BY rowid`).iterate()) {
    const params = [row._rid], rest = [];
    for (const c of cols) {
      const v = row[c];
      if (v instanceof Uint8Array) throw new Error(`${t.name}.${c} holds a BLOB: this script handles text and numbers only`);
      if (typeof v === 'string' && v.length > CHUNK) { params.push(v.slice(0, CHUNK)); rest.push([c, v.slice(CHUNK)]); } else params.push(v);
    }
    await run(ins, params);
    for (const [c, tail] of rest) {
      chunked++;
      for (let i = 0; i < tail.length; i += CHUNK) await run(`UPDATE "${t.name}" SET ${q(c)} = ${q(c)} || ? WHERE rowid = ?`, [tail.slice(i, i + CHUNK), row._rid]);
    }
    rows++;
  }
}
for (const m of master.filter((x) => x.type === 'index')) await run(m.sql);
for (const m of master.filter((x) => x.type === 'trigger' || x.type === 'view')) await run(m.sql);

// 3 prove it: count + SHA-256 over every row, local vs target; index and trigger counts
let ok = true; const report = [];
for (const t of tables) {
  const cols = local.prepare(`SELECT name FROM pragma_table_info('${t.name}')`).all().map((c) => c.name);
  const lc = local.prepare(`SELECT count(*) c FROM "${t.name}"`).get().c;
  const rc = (await run(`SELECT count(*) c FROM "${t.name}"`)).results[0].c;
  // hash each row on the server side too (sha of length + a few probes would not be proof): compare per-row hex in pages
  const h1 = createHash('sha256'), h2 = createHash('sha256');
  const sel = cols.map((c) => `coalesce(hex("${c}"),'~')`).join(", ");
  const sql = (off) => `SELECT ${sel} FROM "${t.name}" ORDER BY rowid LIMIT 20 OFFSET ${off}`;
  for (let off = 0; off < Math.max(lc, rc); off += 20) {
    for (const r of (await run(sql(off))).results) h1.update(Object.values(r).join('|') + '\n');
    for (const r of local.prepare(sql(off)).all()) h2.update(Object.values(r).join('|') + '\n');
  }
  const same = lc === rc && h1.digest('hex') === h2.digest('hex');
  if (!same) ok = false;
  report.push(`${t.name}:${rc}${same ? '' : ' MISMATCH(source ' + lc + ')'}`);
}
const cnt = async (type) => (await run("SELECT count(*) c FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%'", [type])).results[0].c;
const lcnt = (type) => local.prepare('SELECT count(*) c FROM sqlite_master WHERE type=? AND name NOT LIKE \'sqlite_%\'').get(type).c;
for (const type of ['index', 'trigger']) { const a = lcnt(type), b = await cnt(type); report.push(`${type === 'index' ? 'indexes' : 'triggers'}:${b}${a === b ? '' : ' MISMATCH(source ' + a + ')'}`); if (a !== b) ok = false; }
console.log(JSON.stringify({ target, rows, chunkedValues: chunked, result: ok ? 'PASS' : 'FAIL', report }));
local.close();
rmSync(tmp, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
