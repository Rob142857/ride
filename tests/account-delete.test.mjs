// Account purge: data-only by default, and the whole account only for {"delete_account": true}. Invented ids. Run: npm run test:api
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { AccountHandler } from '../api/account.js';

function d1(db) {
  return { prepare(sql) {
    return { bind(...args) {
      return {
        async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
        async first() { return db.prepare(sql).get(...args) ?? null; },
        async all() { return { results: db.prepare(sql).all(...args) }; }
      };
    } };
  } };
}

function world() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE trips (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, trip_id TEXT, storage_key TEXT);
    CREATE TABLE saved_places (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE fuel_fills (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE checkins (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE api_tokens (id TEXT PRIMARY KEY, user_id TEXT, revoked_at TEXT);
    CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE device_fixes (id INTEGER PRIMARY KEY, device_id TEXT);
    CREATE TABLE speedo_calibrations (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE api_token_audit (id INTEGER PRIMARY KEY, user_id TEXT);
    CREATE TABLE login_events (id INTEGER PRIMARY KEY, user_id TEXT);
    CREATE TABLE share_views (id INTEGER PRIMARY KEY, user_id TEXT);
    CREATE TABLE admin_notes (id TEXT PRIMARY KEY, user_id TEXT);
    CREATE TABLE auth_identities (id TEXT PRIMARY KEY, user_id TEXT);
  `);
  for (const u of ['alice', 'bob']) {
    db.exec(`
      INSERT INTO users VALUES ('${u}', '${u}@example.test');
      INSERT INTO trips VALUES ('${u}-trip', '${u}');
      INSERT INTO attachments VALUES ('${u}-att', '${u}-trip', 'key-${u}');
      INSERT INTO saved_places VALUES ('${u}-place', '${u}');
      INSERT INTO fuel_fills VALUES ('${u}-fill', '${u}');
      INSERT INTO checkins VALUES ('${u}-chk', '${u}');
      INSERT INTO api_tokens VALUES ('${u}-tok', '${u}', NULL);
      INSERT INTO devices VALUES ('${u}-dev', '${u}');
      INSERT INTO device_fixes (device_id) VALUES ('${u}-dev');
      INSERT INTO speedo_calibrations VALUES ('${u}-cal', '${u}');
      INSERT INTO api_token_audit (user_id) VALUES ('${u}');
      INSERT INTO login_events (user_id) VALUES ('${u}');
      INSERT INTO share_views (user_id) VALUES ('${u}');
      INSERT INTO admin_notes VALUES ('${u}-note', '${u}');
      INSERT INTO auth_identities VALUES ('${u}-id', '${u}');
    `);
  }
  const kv = new Map([['sessions:alice', JSON.stringify([{ token: 'tok-a1' }, { token: 'tok-a2' }])], ['tok-a1', '{}'], ['tok-a2', '{}'], ['sessions:bob', JSON.stringify([{ token: 'tok-b1' }])], ['tok-b1', '{}']]);
  const r2 = [];
  const env = {
    RIDE_TRIP_PLANNER_DB: d1(db),
    RIDE_TRIP_PLANNER_ATTACHMENTS: { async delete(key) { r2.push(key); } },
    RIDE_TRIP_PLANNER_SESSIONS: { async get(key) { return kv.has(key) ? JSON.parse(kv.get(key)) : null; }, async delete(key) { kv.delete(key); } }
  };
  const count = (table, col, id) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${col} = ?`).get(id).n;
  return { db, env, kv, r2, count };
}

const call = (w, user, body) => AccountHandler.deleteAllUserData({ env: w.env, user: { id: user }, request: new Request('https://ride.test/api/user/purge', { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) }) });

test('default purge removes data but keeps the account, and revokes tokens', async () => {
  const w = world();
  const res = await call(w, 'alice');
  const out = await res.json();
  assert.equal(out.success, true);
  assert.equal(out.account_deleted, false);
  for (const [t, c] of [['trips', 'user_id'], ['saved_places', 'user_id'], ['fuel_fills', 'user_id'], ['checkins', 'user_id'], ['devices', 'user_id']]) assert.equal(w.count(t, c, 'alice'), 0, t);
  assert.equal(w.count('users', 'id', 'alice'), 1);
  assert.equal(w.count('api_tokens', 'user_id', 'alice'), 1);
  assert.notEqual(w.db.prepare("SELECT revoked_at FROM api_tokens WHERE id = 'alice-tok'").get().revoked_at, null);
  assert.equal(w.kv.has('tok-a1'), true, 'sessions stay for a data-only purge');
  assert.deepEqual(w.r2, ['key-alice']);
});

test('delete_account removes the account, identities, logs, notes and sessions, and nothing of another user', async () => {
  const w = world();
  const res = await call(w, 'alice', { delete_account: true });
  const out = await res.json();
  assert.equal(out.account_deleted, true);
  assert.match(res.headers.get('Set-Cookie') || '', /Max-Age=0|expires=/i);
  for (const t of ['users']) assert.equal(w.count(t, 'id', 'alice'), 0);
  for (const t of ['trips', 'saved_places', 'fuel_fills', 'checkins', 'api_tokens', 'devices', 'speedo_calibrations', 'api_token_audit', 'login_events', 'share_views', 'admin_notes', 'auth_identities']) assert.equal(w.count(t, 'user_id', 'alice'), 0, t);
  assert.equal(w.count('device_fixes', 'device_id', 'alice-dev'), 0);
  assert.equal(w.kv.has('tok-a1') || w.kv.has('tok-a2') || w.kv.has('sessions:alice'), false);
  // Bob is untouched.
  assert.equal(w.count('users', 'id', 'bob'), 1);
  for (const t of ['trips', 'saved_places', 'fuel_fills', 'checkins', 'api_tokens', 'devices', 'api_token_audit', 'login_events', 'share_views', 'admin_notes', 'auth_identities']) assert.equal(w.count(t, 'user_id', 'bob'), 1, t);
  assert.equal(w.kv.has('tok-b1'), true);
});

test('anything but exactly delete_account:true keeps the account', async () => {
  for (const body of [{ delete_account: 'true' }, { delete_account: 1 }, {}, undefined]) {
    const w = world();
    const out = await (await call(w, 'alice', body)).json();
    assert.equal(out.account_deleted, false);
    assert.equal(w.count('users', 'id', 'alice'), 1);
  }
});
