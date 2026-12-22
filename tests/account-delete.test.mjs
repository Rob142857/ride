// Deleting an account and deleting a trip, through the real router, with a session made by createSession.
// The database is built from the real schema files, and two people have rows in every table. All data is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { URL } from 'node:url';
import console from 'node:console';
import worker from '../api/worker.js';
import { createSession } from '../api/utils.js';

const API = new URL('../api/', import.meta.url);
const MINUTE = 60 * 1000;
const read = (name) => readFileSync(new URL(name, API), 'utf8');

function d1(db) {
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    sync: () => db.prepare(sql).run(...args),
    async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; }
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try { for (const s of statements) s.sync(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
      return [];
    }
  };
}

function realDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(read('schema_v2.sql'));
  // One statement at a time, so a harmless "duplicate column" in a migration does not skip the rest of its file.
  const runFile = (sql) => {
    let current = '';
    const run = () => {
      try { db.exec(current); } catch (error) { if (!/duplicate column|already exists/i.test(error.message)) throw error; }
      current = '';
    };
    for (const line of sql.split('\n')) {
      current += `${line}\n`;
      const insideTrigger = (current.match(/\bBEGIN\b/gi) || []).length > (current.match(/\bEND\b\s*;/gi) || []).length;
      if (!insideTrigger && /;\s*$/.test(line.replace(/--.*$/, ''))) run();
    }
    run();
  };
  for (const folder of ['migrations/', 'migrations/2026-12-12_ride_import/']) {
    for (const file of readdirSync(new URL(folder, API)).filter(f => f.endsWith('.sql')).sort()) runFile(read(folder + file));
  }
  // The live database still has short_urls, which the newer schema files drop.
  db.exec(read('schema.sql').match(/CREATE TABLE IF NOT EXISTS short_urls[\s\S]*?\n\);/)[0]);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

// How to find one person's rows in each table (? is the user id).
const TRIPS_OF = '(SELECT id FROM trips WHERE user_id = ?)';
const DEVICES_OF = '(SELECT id FROM devices WHERE user_id = ?)';
const OWNED_BY = {
  users: 'id = ?',
  auth_identities: 'user_id = ?',
  login_events: 'user_id = ?',
  admin_notes: 'user_id = ?',
  saved_places: 'user_id = ?',
  api_tokens: 'user_id = ?',
  api_token_audit: 'user_id = ?',
  api_token_rate: "replace(replace(token_id, 'dev:', ''), ':write', '') IN (? || '-token', ? || '-device')",
  fuel_fills: 'user_id = ?',
  checkins: 'user_id = ?',
  devices: 'user_id = ?',
  speedo_calibrations: 'user_id = ?',
  device_fixes: `device_id IN ${DEVICES_OF}`,
  device_alerts: `device_id IN ${DEVICES_OF}`,
  trips: 'user_id = ?',
  share_views: 'viewer_user_id = ?',
  short_urls: `trip_id IN ${TRIPS_OF}`,
  waypoints: `trip_id IN ${TRIPS_OF}`,
  journal_entries: `trip_id IN ${TRIPS_OF}`,
  attachments: `trip_id IN ${TRIPS_OF}`,
  route_data: `trip_id IN ${TRIPS_OF}`,
  alternative_routes: `trip_id IN ${TRIPS_OF}`,
  ride_logs: `trip_id IN ${TRIPS_OF}`
};

function rowsOf(db, user) {
  const out = {};
  for (const [table, where] of Object.entries(OWNED_BY)) {
    const values = Array(where.split('?').length - 1).fill(user);
    out[table] = db.prepare(`SELECT * FROM ${table} WHERE ${where}`).all(...values).map(row => ({ ...row }));
  }
  return out;
}
const countsOf = (db, user) => Object.fromEntries(Object.entries(rowsOf(db, user)).map(([table, rows]) => [table, rows.length]));

function seed(db, u, tripId, otherTripId, code) {
  db.exec(`
    INSERT INTO users (id, email, provider, provider_id) VALUES ('${u}', '${u}@example.test', 'google', 'g-${u}');
    INSERT INTO auth_identities (id, user_id, provider, provider_id) VALUES ('${u}-identity', '${u}', 'google', 'g-${u}');
    INSERT INTO login_events (id, user_id, email, provider) VALUES ('${u}-login', '${u}', '${u}@example.test', 'google');
    INSERT INTO admin_notes (id, user_id, admin_email, action, content) VALUES ('${u}-note', '${u}', 'admin@example.test', 'note', 'x');
    INSERT INTO trips (id, user_id, name) VALUES ('${tripId}', '${u}', 'Sample loop'), ('${otherTripId}', '${u}', 'Second loop');
    INSERT INTO short_urls (code, trip_id) VALUES ('${code}', '${tripId}');
    INSERT INTO waypoints (id, trip_id, name, lat, lng) VALUES ('${u}-wp', '${tripId}', 'Testville', -30.1, 150.2);
    INSERT INTO journal_entries (id, trip_id, waypoint_id, title) VALUES ('${u}-journal', '${tripId}', '${u}-wp', 'Day one');
    INSERT INTO attachments (id, trip_id, journal_entry_id, filename, original_name, mime_type, size_bytes, storage_key) VALUES
      ('${u}-photo', '${tripId}', '${u}-journal', 'f.jpg', 'f.jpg', 'image/jpeg', 10, 'trips/${tripId}/1.jpg'),
      ('${u}-photo2', '${otherTripId}', NULL, 'g.jpg', 'g.jpg', 'image/jpeg', 10, 'trips/${otherTripId}/2.jpg');
    INSERT INTO route_data (id, trip_id) VALUES ('${u}-route', '${tripId}');
    INSERT INTO alternative_routes (id, trip_id) VALUES ('${u}-alt', '${tripId}');
    INSERT INTO ride_logs (id, trip_id) VALUES ('${u}-log', '${tripId}');
    INSERT INTO share_views (id, trip_id, short_code, viewer_user_id, viewer_label) VALUES ('${u}-view', '${tripId}', '${code}', '${u}', '${u}@example.test');
    INSERT INTO saved_places (id, user_id, name, lat, lng, type) VALUES ('${u}-place', '${u}', 'Camp', -30.1, 150.2, 'campsite');
    INSERT INTO fuel_fills (id, user_id, trip_id, filled_at) VALUES ('${u}-fill', '${u}', '${tripId}', '2026-01-01T00:00:00Z');
    INSERT INTO checkins (id, user_id, trip_id, lat, lng, recorded_at) VALUES ('${u}-checkin', '${u}', '${tripId}', -30.1, 150.2, '2026-01-01T00:00:00Z');
    INSERT INTO api_tokens (id, user_id, name, token_hash, token_hint, expires_at) VALUES ('${u}-token', '${u}', 'Agent', '${code.repeat(11).slice(0, 64)}', 'x', '2030-01-01T00:00:00Z');
    INSERT INTO api_token_audit (id, token_id, user_id, method, route) VALUES ('${u}-audit', '${u}-token', '${u}', 'GET', '/api/trips');
    INSERT INTO devices (id, user_id, name, secret_hash, secret_prefix, trip_id) VALUES ('${u}-device', '${u}', 'Tracker', '${code.repeat(11).slice(0, 64)}', 'x', '${tripId}');
    INSERT INTO device_fixes (device_id, t, lat, lng) VALUES ('${u}-device', 1, -30.1, 150.2);
    INSERT INTO device_alerts (id, device_id, kind, at) VALUES ('${u}-alert', '${u}-device', 'moved', '2026-01-01T00:00:00Z');
    INSERT INTO speedo_calibrations (id, user_id, device_id, speedo_kmh, gps_kmh) VALUES ('${u}-cal', '${u}', '${u}-device', 100, 94);
    INSERT INTO api_token_rate (token_id, window_start, count) VALUES ('${u}-token', 60, 1), ('${u}-token:write', 60, 1), ('dev:${u}-device', 60, 1);
  `);
}

const planFiles = (tripId) => [`private-itineraries/${tripId}/trip-companion-itinerary.json`, `private-itineraries/${tripId}/revisions/1.json`];
const photosOf = { alice: ['trips/trip-1/1.jpg', 'trips/trip-2/2.jpg'], bob: ['trips/trip-10/1.jpg', 'trips/trip/2.jpg'] };
const filesOf = {
  alice: [...photosOf.alice, ...planFiles('trip-1'), ...planFiles('trip-2')],
  bob: [...photosOf.bob, ...planFiles('trip-10'), ...planFiles('trip')]
};

/** Alice's trip id "trip-1" is the start of Bob's "trip-10", and Bob's "trip" is the start of both of hers. */
function world() {
  const db = realDatabase();
  seed(db, 'alice', 'trip-1', 'trip-2', 'aaaaaa');
  seed(db, 'bob', 'trip-10', 'trip', 'bbbbbb');
  db.exec(`INSERT INTO share_views (id, trip_id, short_code, viewer_user_id, viewer_label) VALUES
    ('anonymous-view', 'trip-10', 'bbbbbb', NULL, 'external'), ('alice-saw-bobs-trip', 'trip-10', 'bbbbbb', 'alice', 'alice@example.test')`);

  const kv = new Map();
  const r2 = { files: new Set([...filesOf.alice, ...filesOf.bob]), pageSize: 3, lists: 0, deleteCalls: [], failDelete: false, failListAt: 0 };
  const env = {
    RIDE_TRIP_PLANNER_DB: d1(db),
    RIDE_TRIP_PLANNER_ATTACHMENTS: {
      async list({ prefix, cursor }) {
        r2.lists += 1;
        if (r2.lists === r2.failListAt) throw new Error('r2 list down');
        const all = [...r2.files].filter(key => key.startsWith(prefix)).sort();
        const start = Number(cursor || 0);
        const end = start + r2.pageSize;
        const truncated = end < all.length;
        return { objects: all.slice(start, end).map(key => ({ key })), truncated, ...(truncated ? { cursor: String(end) } : {}) };
      },
      async delete(keys) {
        const list = [keys].flat();
        assert.ok(list.length <= 1000, 'R2 takes at most 1000 keys in one call');
        r2.deleteCalls.push(list.length);
        if (r2.failDelete) throw new Error(`r2 down for ${list[0]}`);
        list.forEach(key => r2.files.delete(key));
      }
    },
    RIDE_TRIP_PLANNER_SESSIONS: {
      async get(key, type) { const v = kv.get(key); return v === undefined ? null : (type === 'json' ? JSON.parse(v) : v); },
      async put(key, value) { kv.set(key, String(value)); },
      async delete(key) { kv.delete(key); }
    }
  };
  return { db, env, kv, r2, files: () => [...r2.files].sort() };
}

const signIn = async (w, user) => (await createSession(w.env, { id: user })).token;
function changeSession(w, token, change) {
  const session = JSON.parse(w.kv.get(token));
  change(session);
  w.kv.set(token, JSON.stringify(session));
}
async function call(w, method, path, token, rawBody) {
  const res = await worker.fetch(new Request(`https://ride.incitat.io${path}`, {
    method, headers: { ...(token ? { Cookie: `ride_session=${token}` } : {}), 'Content-Type': 'application/json' }, body: rawBody
  }), w.env, { waitUntil() {} });
  return { status: res.status, headers: res.headers, json: JSON.parse(await res.text()) };
}
const purge = (w, token, rawBody = '{"delete_account":true}') => call(w, 'POST', '/api/user/purge', token, rawBody);

/** Run with console.error captured; returns the logged text. */
async function captureLog(run) {
  const real = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.map(String).join(' '));
  try { await run(); } finally { console.error = real; }
  return lines.join('\n');
}
const everything = (w) => ({ alice: rowsOf(w.db, 'alice'), bob: rowsOf(w.db, 'bob'), files: w.files(), sessions: [...w.kv] });

test('the test itself covers every table, and both people have rows in each', () => {
  const w = world();
  const tables = w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
  assert.deepEqual(tables.sort(), Object.keys(OWNED_BY).sort());
  for (const user of ['alice', 'bob']) for (const [table, n] of Object.entries(countsOf(w.db, user))) assert.ok(n > 0, `${user} has rows in ${table}`);
});

test('deleting the account removes all rows, files and sessions of that person and nothing of anyone else', async () => {
  const w = world();
  const phone = await signIn(w, 'alice');
  const token = await signIn(w, 'alice');
  const bobToken = await signIn(w, 'bob');
  const bobRows = rowsOf(w.db, 'bob');
  const bobCounts = countsOf(w.db, 'bob');

  const res = await purge(w, token);
  assert.equal(res.status, 200);
  assert.equal(res.json.account_deleted, true);
  assert.match(res.headers.get('Set-Cookie'), /ride_session=;.*Max-Age=0/);

  for (const [table, n] of Object.entries(countsOf(w.db, 'alice'))) assert.equal(n, 0, `alice still has rows in ${table}`);
  assert.deepEqual(countsOf(w.db, 'bob'), bobCounts);
  assert.deepEqual(rowsOf(w.db, 'bob'), bobRows);
  assert.equal(w.db.prepare("SELECT COUNT(*) AS n FROM share_views WHERE id = 'anonymous-view'").get().n, 1);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM api_token_rate').get().n, 3, 'only the counters of bob are left');
  assert.deepEqual(w.files(), [...filesOf.bob].sort());

  assert.deepEqual([...w.kv.keys()].sort(), [bobToken, 'sessions:bob'].sort());
  assert.equal((await call(w, 'GET', '/api/trips', phone)).status, 401);
  assert.equal((await call(w, 'GET', '/api/trips', bobToken)).status, 200);
});

test('only a JSON body with delete_account exactly true is accepted; anything else is 400 and changes nothing', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const before = everything(w);
  for (const body of [null, '', 'not json', 'delete_account=true', '{}', '[]', 'null', 'true', '{"delete_account":"true"}', '{"delete_account":1}',
    '{"delete_account":false}', '{"delete_account":null}', '{"delete_account":[true]}', '{"delete":true}']) {
    const res = await purge(w, token, body);
    assert.equal(res.status, 400, `body: ${body}`);
    assert.equal(res.json.success, false);
    assert.deepEqual(everything(w), before);
  }
});

test('nobody signed out can delete anything', async () => {
  const w = world();
  const before = everything(w);
  assert.equal((await purge(w, null)).status, 401);
  assert.deepEqual(everything(w), before);
});

test('createSession stores when the sign-in happened', async () => {
  const w = world();
  const start = Date.now();
  const session = JSON.parse(w.kv.get(await signIn(w, 'alice')));
  assert.ok(session.createdAt >= start && session.createdAt <= Date.now());
});

test('a sign-in that is old, has no time, or has a false time cannot delete the account but still works elsewhere', async () => {
  const cases = {
    'just over 10 minutes': s => { s.createdAt = Date.now() - 10 * MINUTE - 1000; },
    '29 days': s => { s.createdAt = Date.now() - 29 * 24 * 60 * MINUTE; },
    'made before createdAt existed': s => { delete s.createdAt; },
    'null': s => { s.createdAt = null; },
    'text': s => { s.createdAt = String(Date.now()); },
    'two minutes in the future': s => { s.createdAt = Date.now() + 2 * MINUTE; }
  };
  for (const [name, change] of Object.entries(cases)) {
    const w = world();
    const token = await signIn(w, 'alice');
    changeSession(w, token, change);
    const before = everything(w);
    const res = await purge(w, token);
    assert.equal(res.status, 403, name);
    assert.equal(res.json.error, 'reauth_required', name);
    assert.deepEqual(everything(w), before, name);
    assert.equal((await call(w, 'GET', '/api/trips', token)).status, 200, `${name}: the session still works`);
  }
});

test('a sign-in 9 minutes old, or up to a minute ahead of this clock, is fresh', async () => {
  for (const offset of [-9 * MINUTE, 30 * 1000]) {
    const w = world();
    const token = await signIn(w, 'alice');
    changeSession(w, token, s => { s.createdAt = Date.now() + offset; });
    assert.equal((await purge(w, token)).status, 200, String(offset));
  }
});

test('if the files cannot be deleted the account is untouched, the log has no file names, and a retry works', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const before = everything(w);
  w.r2.failDelete = true;
  const log = await captureLog(async () => {
    const res = await purge(w, token);
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'files_not_deleted');
  });
  assert.match(log, /6 of 6 files/);
  assert.doesNotMatch(log, /trip-\d|\.jpg/);
  assert.deepEqual(everything(w), before);
  w.r2.failDelete = false;
  assert.equal((await purge(w, token)).status, 200);
  assert.deepEqual(w.files(), [...filesOf.bob].sort());
});

test('if the database batch fails, the reply and the log say the files are gone and the account is not; a retry works', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const before = everything(w);
  // A real failure on the very last statement, so everything before it has to be rolled back.
  w.db.exec("CREATE TRIGGER test_block BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'blocked by test'); END;");
  const log = await captureLog(async () => {
    const res = await purge(w, token);
    assert.equal(res.status, 500);
    assert.equal(res.json.success, false);
    assert.match(res.json.message, /files were deleted, but your account was not.*try again/i);
  });
  assert.match(log, /files were deleted but the account was not/);
  assert.deepEqual(rowsOf(w.db, 'alice'), before.alice);
  assert.deepEqual([...w.kv], before.sessions);
  assert.deepEqual(w.files(), [...filesOf.bob].sort());
  w.db.exec('DROP TRIGGER test_block');
  assert.equal((await purge(w, token)).status, 200);
  assert.equal(countsOf(w.db, 'alice').users, 0);
});

test('if the database did the work but its answer got lost, that is a success and the sessions are cleaned up', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const db = w.env.RIDE_TRIP_PLANNER_DB;
  const realBatch = db.batch;
  db.batch = async (statements) => { await realBatch(statements); throw new Error('Network connection lost'); };
  const res = await purge(w, token);
  assert.equal(res.status, 200);
  assert.equal(res.json.account_deleted, true);
  assert.equal(countsOf(w.db, 'alice').users, 0);
  assert.equal(w.kv.has(token), false);
});

test('if even the check after a failed batch cannot be read, the reply says it is not known', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const db = w.env.RIDE_TRIP_PLANNER_DB;
  const realPrepare = db.prepare;
  db.batch = async () => {
    db.prepare = () => { throw new Error('database unreachable'); };
    throw new Error('Network connection lost');
  };
  await captureLog(async () => {
    const res = await purge(w, token);
    assert.equal(res.status, 500);
    assert.equal(res.json.error, 'account_state_unknown');
    assert.match(res.json.message, /may or may not be deleted/);
  });
  db.prepare = realPrepare;
  assert.equal(w.kv.has(token), true, 'the sign-in is kept so the person can try again');
});

test('if any lookup fails, on the first or a later page, nothing is deleted', async () => {
  const breaks = {
    'plan list, page 1': w => { w.r2.failListAt = 1; },
    'plan list, page 2': w => { w.r2.failListAt = 2; },
    ...Object.fromEntries(['storage_key', 'SELECT id FROM trips', 'sqlite_master'].map(part => [part, w => {
      const { prepare } = w.env.RIDE_TRIP_PLANNER_DB;
      w.env.RIDE_TRIP_PLANNER_DB.prepare = (sql) => { if (sql.includes(part)) throw new Error('d1 down'); return prepare(sql); };
    }]))
  };
  for (const [name, breakIt] of Object.entries(breaks)) {
    const w = world();
    const token = await signIn(w, 'alice');
    const before = everything(w);
    breakIt(w);
    await captureLog(async () => {
      const res = await purge(w, token);
      assert.equal(res.status, 503, name);
      assert.match(res.json.message, /Nothing was changed/);
    });
    assert.deepEqual(w.r2.deleteCalls, [], name);
    assert.deepEqual(everything(w), before, name);
  }
});

test('more than 1000 files over many list pages all go, in chunks of 1000', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  for (let i = 0; i < 2100; i++) w.r2.files.add(`private-itineraries/trip-1/revisions/extra-${i}.json`);
  w.r2.pageSize = 1000;
  assert.equal((await purge(w, token)).status, 200);
  assert.equal(w.r2.lists, 3);
  assert.deepEqual(w.r2.deleteCalls, [1000, 1000, 106]);
  assert.deepEqual(w.files(), [...filesOf.bob].sort());
});

test('a database without the later tables can still delete an account', async () => {
  const w = world();
  for (const table of ['device_alerts', 'device_fixes', 'speedo_calibrations', 'devices', 'api_token_rate']) w.db.exec(`DROP TABLE ${table}`);
  assert.equal((await purge(w, await signIn(w, 'alice'))).status, 200);
  assert.deepEqual(w.db.prepare('SELECT id FROM users').all().map(r => r.id), ['bob']);
});

test('deleteTrip: own trip goes with its photos; its plan files, other trips and other people stay', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const bobRows = rowsOf(w.db, 'bob');
  assert.equal((await call(w, 'DELETE', '/api/trips/trip-1', token)).status, 200);
  assert.deepEqual(rowsOf(w.db, 'alice').trips.map(t => t.id), ['trip-2']);
  assert.deepEqual(rowsOf(w.db, 'bob'), bobRows);
  assert.deepEqual(w.files(), [...filesOf.alice, ...filesOf.bob].filter(key => key !== 'trips/trip-1/1.jpg').sort());
});

test('deleteTrip: someone else\'s trip is 404 and neither its rows nor its files are touched', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const before = everything(w);
  const { prepare } = w.env.RIDE_TRIP_PLANNER_DB;
  const listed = [];
  w.env.RIDE_TRIP_PLANNER_DB.prepare = (sql) => {
    if (!sql.includes('storage_key')) return prepare(sql);
    return { bind: (...args) => ({ async all() { const out = await prepare(sql).bind(...args).all(); listed.push(out.results.length); return out; } }) };
  };
  assert.equal((await call(w, 'DELETE', '/api/trips/trip-10', token)).status, 404);
  assert.deepEqual(listed, [0], 'the names of those files are not even read');
  assert.deepEqual(everything(w), before);
  assert.deepEqual(w.r2.deleteCalls, []);
});

test('deleteTrip: if the files cannot be listed the trip is not deleted', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const before = everything(w);
  const { prepare } = w.env.RIDE_TRIP_PLANNER_DB;
  w.env.RIDE_TRIP_PLANNER_DB.prepare = (sql) => { if (sql.includes('storage_key')) throw new Error('d1 down'); return prepare(sql); };
  await captureLog(async () => assert.equal((await call(w, 'DELETE', '/api/trips/trip-1', token)).status, 503));
  assert.deepEqual(everything(w), before);
});

test('deleteTrip: files go in chunks of 1000, and a failed file delete is logged by count only', async () => {
  const w = world();
  const token = await signIn(w, 'alice');
  const add = w.db.prepare("INSERT INTO attachments (id, trip_id, filename, original_name, mime_type, size_bytes, storage_key) VALUES (?, 'trip-1', 'x', 'x', 'image/jpeg', 1, ?)");
  for (let i = 0; i < 1500; i++) add.run(`bulk-${i}`, `trips/trip-1/bulk-${i}.jpg`);
  w.r2.failDelete = true;
  const log = await captureLog(async () => assert.equal((await call(w, 'DELETE', '/api/trips/trip-1', token)).status, 200));
  assert.deepEqual(w.r2.deleteCalls, [1000, 501]);
  assert.equal(log, 'Trip deleted, but 1501 of its files could not be deleted');
});
