// Account purge: data-only by default; the whole account only for {"delete_account": true} after a recent sign-in.
// Database built from the real schema files. Invented ids. Run: npm run test:api
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { AccountHandler } from '../api/account.js';
import { URL } from 'node:url';

const API = new URL('../api/', import.meta.url);
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;

function d1(db) {
  const wrap = (sql, args) => ({
    sync: () => db.prepare(sql).run(...args),
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; }
  });
  return {
    prepare: (sql) => ({ bind: (...args) => wrap(sql, args) }),
    async batch(statements) {
      db.exec('BEGIN');
      try { for (const s of statements) s.sync(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
      return [];
    }
  };
}

function realDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(readFileSync(new URL('schema_v2.sql', API), 'utf8'));
  // One statement at a time, so a harmless "duplicate column" in a migration does not skip the rest of its file.
  const tolerate = (sql) => {
    let current = '';
    for (const line of sql.split('\n')) {
      current += `${line}\n`;
      const open = (current.match(/\bBEGIN\b/gi) || []).length > (current.match(/\bEND\b\s*;/gi) || []).length;
      if (!open && /;\s*$/.test(line.replace(/--.*$/, ''))) {
        try { db.exec(current); } catch (error) { if (!/duplicate column|already exists/i.test(String(error.message))) throw error; }
        current = '';
      }
    }
    if (current.trim() && !/^(\s*--[^\n]*\n?)*\s*$/.test(current)) {
      try { db.exec(current); } catch (error) { if (!/duplicate column|already exists/i.test(String(error.message))) throw error; }
    }
  };
  for (const file of readdirSync(new URL('migrations/', API)).filter(f => f.endsWith('.sql')).sort()) tolerate(readFileSync(new URL(`migrations/${file}`, API), 'utf8'));
  for (const file of readdirSync(new URL('migrations/2026-12-12_ride_import/', API)).sort()) tolerate(readFileSync(new URL(`migrations/2026-12-12_ride_import/${file}`, API), 'utf8'));
  return db;
}

function world() {
  const db = realDatabase();
  for (const u of ['alice', 'bob']) {
    db.exec(`
      INSERT INTO users (id, email, provider, provider_id) VALUES ('${u}', '${u}@example.test', 'google', 'g-${u}');
      INSERT INTO trips (id, user_id, name) VALUES ('${u}-trip', '${u}', 'Sample loop');
      INSERT INTO attachments (id, trip_id, filename, original_name, mime_type, size_bytes, storage_key) VALUES ('${u}-att', '${u}-trip', 'f.jpg', 'f.jpg', 'image/jpeg', 10, 'key-${u}');
      INSERT INTO saved_places (id, user_id, name, lat, lng, type) VALUES ('${u}-place', '${u}', 'Camp', -30.1, 150.2, 'campsite');
      INSERT INTO login_events (user_id, provider) VALUES ('${u}', 'google');
      INSERT INTO share_views (id, trip_id, short_code, viewer_user_id, viewer_label) VALUES ('${u}-view', '${u}-trip', 'abc123', '${u}', '${u}@example.test');
      INSERT INTO admin_notes (id, user_id, admin_email, action, content) VALUES ('${u}-note', '${u}', 'admin@example.test', 'note', 'x');
      INSERT INTO auth_identities (id, user_id, provider, provider_id) VALUES ('${u}-id', '${u}', 'google', 'g-${u}');
    `);
  }
  const kv = new Map([['sessions:alice', JSON.stringify([{ token: 'a'.repeat(64) }])], ['a'.repeat(64), '{}'], ['b'.repeat(64), '{}'], ['sessions:bob', JSON.stringify([{ token: 'c'.repeat(64) }])], ['c'.repeat(64), '{}']]);
  const r2 = { deleted: [], fail: false };
  const env = {
    RIDE_TRIP_PLANNER_DB: d1(db),
    RIDE_TRIP_PLANNER_ATTACHMENTS: { async delete(keys) { if (r2.fail) throw new Error('r2 down'); r2.deleted.push(...[].concat(keys)); } },
    RIDE_TRIP_PLANNER_SESSIONS: { async get(key) { return kv.has(key) ? JSON.parse(kv.get(key)) : null; }, async delete(key) { kv.delete(key); } }
  };
  const count = (table, col, id) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(id).n;
  return { db, env, kv, r2, count };
}

const call = (w, user, body, { age = 60 * 1000 } = {}) => AccountHandler.deleteAllUserData({
  env: w.env, user: { id: user }, sessionCreatedAt: Date.now() - age,
  request: new Request('https://ride.test/api/user/purge', { method: 'POST', headers: { Cookie: `ride_session=${'b'.repeat(64)}` }, body: body === undefined ? undefined : JSON.stringify(body) })
});

test('default purge removes data but keeps the account', async () => {
  const w = world();
  const out = await (await call(w, 'alice')).json();
  assert.equal(out.success, true);
  assert.equal(out.account_deleted, false);
  assert.equal(w.count('trips', 'user_id', 'alice'), 0);
  assert.equal(w.count('saved_places', 'user_id', 'alice'), 0);
  assert.equal(w.count('users', 'id', 'alice'), 1);
  assert.equal(w.count('auth_identities', 'user_id', 'alice'), 1);
  assert.equal(w.kv.has('a'.repeat(64)), true, 'sessions stay for a data-only purge');
  assert.deepEqual(w.r2.deleted, ['key-alice'], 'the data-only purge still removes the files');
  assert.equal(w.count('trips', 'user_id', 'bob'), 1);
});

test('delete_account removes the account and everything naming it, and nothing of another user', async () => {
  const w = world();
  const res = await call(w, 'alice', { delete_account: true });
  const out = await res.json();
  assert.equal(out.account_deleted, true);
  assert.match(res.headers.get('Set-Cookie') || '', /Max-Age=0|expires=/i);
  assert.equal(w.count('users', 'id', 'alice'), 0);
  for (const t of ['trips', 'saved_places', 'login_events', 'admin_notes', 'auth_identities']) assert.equal(w.count(t, 'user_id', 'alice'), 0, t);
  assert.equal(w.count('share_views', 'viewer_user_id', 'alice'), 0);
  assert.equal(w.count('attachments', 'trip_id', 'alice-trip'), 0);
  assert.deepEqual(w.r2.deleted, ['key-alice']);
  assert.equal(w.kv.has('a'.repeat(64)) || w.kv.has('sessions:alice') || w.kv.has('b'.repeat(64)), false, 'registered session and the current one are gone');
  assert.equal(w.count('users', 'id', 'bob'), 1);
  for (const t of ['trips', 'saved_places', 'login_events', 'admin_notes', 'auth_identities']) assert.equal(w.count(t, 'user_id', 'bob'), 1, t);
  assert.equal(w.count('share_views', 'viewer_user_id', 'bob'), 1);
  assert.equal(w.kv.has('c'.repeat(64)), true);
});

test('a session older than 10 minutes cannot delete the account, and nothing changes', async () => {
  const w = world();
  for (const age of [11 * 60 * 1000, SESSION_MS - 1000]) {
    const res = await call(w, 'alice', { delete_account: true }, { age });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'reauth_required');
  }
  const missing = await AccountHandler.deleteAllUserData({ env: w.env, user: { id: 'alice' }, request: new Request('https://ride.test/api/user/purge', { method: 'POST', body: JSON.stringify({ delete_account: true }) }) });
  assert.equal(missing.status, 403);
  assert.equal(w.count('users', 'id', 'alice'), 1);
  assert.equal(w.count('trips', 'user_id', 'alice'), 1);
  assert.deepEqual(w.r2.deleted, []);
});

test('if the files cannot be deleted nothing else is touched, and a retry works', async () => {
  const w = world();
  w.r2.fail = true;
  const res = await call(w, 'alice', { delete_account: true });
  assert.equal(res.status, 503);
  assert.equal(w.count('users', 'id', 'alice'), 1);
  assert.equal(w.count('attachments', 'trip_id', 'alice-trip'), 1, 'the only record of the file keys is kept');
  w.r2.fail = false;
  const retry = await call(w, 'alice', { delete_account: true });
  assert.equal((await retry.json()).account_deleted, true);
  assert.deepEqual(w.r2.deleted, ['key-alice']);
});

test('a database failure rolls everything back', async () => {
  const w = world();
  const real = w.env.RIDE_TRIP_PLANNER_DB;
  w.env.RIDE_TRIP_PLANNER_DB = { ...real, batch: async (statements) => { w.db.exec('BEGIN'); try { statements.slice(0, 3).forEach(s => s.sync()); throw new Error('boom'); } finally { w.db.exec('ROLLBACK'); } } };
  const res = await call(w, 'alice', { delete_account: true });
  assert.equal(res.status, 500);
  assert.equal(w.count('users', 'id', 'alice'), 1);
  assert.equal(w.count('trips', 'user_id', 'alice'), 1);
  assert.equal(w.kv.has('a'.repeat(64)), true, 'sessions are kept when the account is');
});

test('anything but exactly delete_account:true keeps the account', async () => {
  for (const body of [{ delete_account: 'true' }, { delete_account: 1 }, {}, undefined]) {
    const w = world();
    const out = await (await call(w, 'alice', body)).json();
    assert.equal(out.account_deleted, false);
    assert.equal(w.count('users', 'id', 'alice'), 1);
  }
});

test('a deleted person who signs in again gets a clean new account', async () => {
  const w = world();
  await call(w, 'alice', { delete_account: true });
  w.db.exec("INSERT INTO users (id, email, provider, provider_id) VALUES ('alice2', 'alice@example.test', 'google', 'g-alice')");
  assert.equal(w.count('users', 'email', 'alice@example.test'), 1);
});
