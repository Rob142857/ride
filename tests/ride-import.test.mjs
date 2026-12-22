/* global URL */
// Track trips and track append (design-v4 Phase 1): privacy fixes, POST /api/track-trips, POST /api/trips/:id/track,
// MCP create_track_trip / append_track, live location and the migration script. Runs the real Worker router against
// in-memory SQLite (node:sqlite) built with the real migration files. Invented users, tokens, trips and points only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../api/worker.js';
import { applyRideImport, parseAlterFile, splitStatements } from '../scripts/apply-ride-import.mjs';
import { TRACK_POINTS_PER_TRIP, TRACK_SEGMENTS_PER_TRIP, TRACK_POINTS_PER_USER_DAY, TRACK_APPENDS_PER_TOKEN_DAY, TRACK_TRIPS_PER_TOKEN_DAY, ADOPTIONS_PER_TOKEN_DAY } from '../api/limits.js';

const MIG = new URL('../api/migrations/', import.meta.url);
const OWNER = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const OTHER = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
const HOUR = 3600000;

function d1(db) {
  const statement = (sql) => {
    const stmt = {
      values: [],
      bind(...values) { stmt.values = values; return stmt; },
      async first() { return db.prepare(sql).get(...stmt.values) ?? null; },
      async all() { return { results: db.prepare(sql).all(...stmt.values) }; },
      async run() { const r = db.prepare(sql).run(...stmt.values); return { meta: { changes: Number(r.changes) } }; }
    };
    return stmt;
  };
  return {
    prepare: statement,
    async batch(statements) {
      db.exec('BEGIN');
      try { const out = []; for (const s of statements) out.push(await s.run()); db.exec('COMMIT'); return out; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  };
}

/**
 * The tables these handlers read, shaped like live ride-db before the 12 Dec migration. Like production (12 Dec
 * review, M3), there is NO trigger that bumps trips.version: the only trips trigger is the is_public check.
 */
function baseDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, name TEXT, status TEXT NOT NULL DEFAULT 'active');
    CREATE TABLE trips (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL,
      description TEXT, settings TEXT, share_id TEXT UNIQUE, short_code TEXT UNIQUE, is_public INTEGER DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 0, public_title TEXT, public_description TEXT, public_contact TEXT, cover_image_url TEXT,
      cover_focus_x INTEGER NOT NULL DEFAULT 50, cover_focus_y INTEGER NOT NULL DEFAULT 50, active_route_index INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE waypoints (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, name TEXT NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL, type TEXT DEFAULT 'stop', address TEXT, notes TEXT, sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE journal_entries (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE, waypoint_id TEXT,
      title TEXT, content TEXT, is_private INTEGER DEFAULT 1, tags TEXT, location TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
    CREATE TABLE attachments (id TEXT PRIMARY KEY, trip_id TEXT, journal_entry_id TEXT, waypoint_id TEXT, filename TEXT, original_name TEXT,
      mime_type TEXT, caption TEXT, is_private INTEGER DEFAULT 0, is_cover INTEGER DEFAULT 0, storage_key TEXT, created_at TEXT);
    CREATE TABLE route_data (id TEXT PRIMARY KEY, trip_id TEXT, coordinates TEXT, steps TEXT, distance REAL, duration REAL);
    CREATE TABLE alternative_routes (id TEXT PRIMARY KEY, trip_id TEXT, route_index INTEGER, name TEXT, summary TEXT, color TEXT,
      distance_meters REAL, duration_seconds REAL, is_selected INTEGER, is_visible INTEGER, coordinates TEXT, steps TEXT, created_at TEXT);
    CREATE TRIGGER trg_trips_is_public_update BEFORE UPDATE OF is_public ON trips WHEN NEW.is_public NOT IN (0, 1)
    BEGIN SELECT RAISE(ABORT, 'is_public must be 0 or 1'); END;
  `);
  for (const file of ['2026-06-18_ride_logs.sql', '2026-10-17_tokens_fuel_checkins.sql']) db.exec(readFileSync(new URL(file, MIG), 'utf8'));
  return db;
}

const sqliteRun = db => async sql => (/^\s*(PRAGMA|SELECT)/i.test(sql) ? db.prepare(sql).all() : (db.exec(sql), []));

async function setup({ importOn = true } = {}) {
  const db = baseDatabase();
  await applyRideImport(sqliteRun(db));
  db.exec(`INSERT INTO users (id, email) VALUES ('owner', 'owner@example.test'), ('other', 'other@example.test');
    INSERT INTO trips (id, user_id, name, settings, short_code, is_public) VALUES
      ('plan-trip', 'owner', 'Sample loop', '{"itinerary":null,"legacyKey":"kept"}', 'pub001', 1),
      ('private-trip', 'owner', 'Quiet loop', '{}', 'prv001', 0),
      ('empty-trip', 'owner', 'Empty loop', '{}', 'emp001', 0),
      ('other-trip', 'other', 'Other loop', '{}', NULL, 0);
    INSERT INTO waypoints (id, trip_id, name, lat, lng) VALUES ('wp1', 'plan-trip', 'Testville', -30.1, 150.1);`);
  db.exec(`UPDATE trips SET settings = '{"legacyKey":"kept"}' WHERE id = 'plan-trip'`);
  const sessions = { [OWNER]: { user: { id: 'owner' }, expiresAt: Date.now() + 600000 }, [OTHER]: { user: { id: 'other' }, expiresAt: Date.now() + 600000 } };
  const env = {
    API_IMPORT_ENABLED: importOn ? 'true' : 'false',
    MCP_ENABLED: 'true',
    RIDE_TRIP_PLANNER_DB: d1(db),
    RIDE_TRIP_PLANNER_SESSIONS: { async get(token) { return sessions[token] || null; }, async delete() {}, async put() {} },
    RIDE_TRIP_PLANNER_ATTACHMENTS: { async delete() {}, async get() { return null; } }
  };
  const ctx = { waitUntil() {} };
  async function call(method, path, { token, cookie, body, raw } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookie) headers.Cookie = `ride_session=${cookie}`;
    if (body !== undefined || raw !== undefined) headers['Content-Type'] = 'application/json';
    const response = await worker.fetch(new Request(`https://ride.incitat.io${path}`, {
      method, headers, body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body))
    }), env, ctx);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: response.status, json, headers: response.headers, text };
  }
  const session = (method, path, body) => call(method, path, { cookie: OWNER, body });
  async function makeToken(scopes, cookie = OWNER) {
    const res = await call('POST', '/api/tokens', { cookie, body: { name: 'Invented agent', scopes, expires_in_days: 30 } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return { secret: res.json.secret, id: res.json.token.id };
  }
  async function mcp(token, name, args) {
    const res = await call('POST', '/mcp', { token, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    return { status: res.status, result: res.json?.result, error: res.json?.error };
  }
  const row = (sql, ...v) => db.prepare(sql).get(...v);
  const rows = (sql, ...v) => db.prepare(sql).all(...v);
  return { db, env, call, session, makeToken, mcp, row, rows };
}

const TRACK = ['trips:write', 'track:write', 'trips:read'];
const t0 = Date.now() - 2 * 24 * HOUR;
/** n invented points, one a second from `start`, heading north-east from an invented origin. */
function points(n, { start = t0, from = 0 } = {}) {
  return Array.from({ length: n }, (_, k) => {
    const i = from + k;
    return { t: new Date(start + i * 1000).toISOString(), lat: -31 + i * 0.0001, lng: 151 + i * 0.0001 };
  });
}
async function trackTrip(s, token, externalId = 'day-1') {
  const res = await s.call('POST', '/api/track-trips', { token: token.secret, body: { name: 'Invented day', external_id: externalId } });
  assert.ok([200, 201].includes(res.status), JSON.stringify(res.json));
  return res.json.trip;
}
const push = (s, token, tripId, pts) => s.call('POST', `/api/trips/${tripId}/track`, { token: token.secret, body: { points: pts } });

// ------------------------------------------------------------------ privacy
test('privacy: a track:write token never sees short_code; an itinerary token still sees short_url on a public trip', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const created = await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'Invented day', external_id: 'day-1' } });
  assert.equal(created.status, 201);
  assert.equal(created.json.trip.short_code, null);
  assert.equal(created.json.trip.short_url, null);
  assert.equal(created.json.trip.private_locked, 1);
  assert.equal(created.json.trip.is_public, 0);
  const list = await s.call('GET', '/api/trips', { token: track.secret });
  assert.equal(list.status, 200);
  for (const trip of list.json.trips) { assert.equal(trip.short_code, null, trip.id); assert.equal(trip.short_url, null, trip.id); }
  const one = await s.call('GET', '/api/trips/plan-trip', { token: track.secret });
  assert.equal(one.json.trip.short_code, null);

  const planner = await s.makeToken(['trips:read', 'itinerary:write']);
  const seen = (await s.call('GET', '/api/trips', { token: planner.secret })).json.trips.find(t => t.id === 'plan-trip');
  assert.equal(seen.short_url, 'https://ride.incitat.io/pub001');
  const made = await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'Invented plan' } });
  assert.equal(made.status, 201);
  assert.match(made.json.trip.short_url, /^https:\/\/ride\.incitat\.io\/[A-Za-z0-9]{6}$/);
});

test('privacy: a locked trip has no code, share returns 409, and private or locked codes 404 with the flag off', async () => {
  const s = await setup({ importOn: false });
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings, short_code, is_public, private_locked) VALUES ('locked-trip', 'owner', 'Locked', '{}', 'lck001', 0, 1)`);
  const share = await s.session('POST', '/api/trips/locked-trip/share');
  assert.equal(share.status, 409);
  assert.equal(share.json.error, 'trip_private_locked');
  assert.equal(s.row("SELECT is_public FROM trips WHERE id = 'locked-trip'").is_public, 0);
  const put = await s.session('PUT', '/api/trips/locked-trip', { is_public: true });
  assert.equal(put.status, 409);
  assert.equal(put.json.error, 'trip_private_locked');
  for (const code of ['lck001', 'prv001', 'zzz999']) assert.equal((await s.call('GET', `/api/s/${code}`)).status, 404, code);
  assert.equal((await s.call('GET', '/api/s/pub001')).status, 200);
  const owner = await s.session('GET', '/api/trips/locked-trip');
  assert.equal(owner.json.trip.short_code, null);
  assert.equal(owner.json.trip.short_url, null);
  // The share page (OG tags) uses the same rule: a locked code falls through to a plain page, not the trip.
  assert.equal(s.row("SELECT COUNT(*) AS n FROM trips WHERE short_code = 'lck001' AND is_public = 1 AND private_locked = 0").n, 0);
});

test('privacy: the trigger aborts a direct publish of a locked trip, and private_locked stays 0 or 1', () => {
  return setup().then(s => {
    s.db.exec(`INSERT INTO trips (id, user_id, name, private_locked) VALUES ('locked-trip', 'owner', 'Locked', 1)`);
    assert.throws(() => s.db.exec("UPDATE trips SET is_public = 1 WHERE id = 'locked-trip'"), /trip_private_locked/);
    assert.throws(() => s.db.exec("UPDATE trips SET private_locked = 2 WHERE id = 'locked-trip'"), /bad_private_locked/);
    assert.equal(s.row("SELECT is_public FROM trips WHERE id = 'locked-trip'").is_public, 0);
  });
});

test('privacy: a token cannot reach update, unlock, delete or ride-log delete', async () => {
  const s = await setup();
  const all = await s.makeToken(['trips:read', 'trips:write', 'track:write', 'itinerary:write', 'waypoints:rw', 'ridelogs:read']);
  const trip = await trackTrip(s, all);
  await push(s, all, trip.id, points(3));
  const logId = s.row('SELECT id FROM ride_logs WHERE trip_id = ?', trip.id).id;
  const before = JSON.stringify(s.row('SELECT * FROM trips WHERE id = ?', trip.id));
  for (const [method, path, body] of [
    ['PUT', `/api/trips/${trip.id}`, { is_public: true }], ['POST', `/api/trips/${trip.id}/unlock`], ['DELETE', `/api/trips/${trip.id}`],
    ['DELETE', `/api/trips/${trip.id}/ride-logs/${logId}`], ['POST', `/api/trips/${trip.id}/share`]
  ]) {
    const res = await s.call(method, path, { token: all.secret, body });
    assert.ok([401, 403].includes(res.status), `${method} ${path} gave ${res.status}`);
  }
  assert.equal(JSON.stringify(s.row('SELECT * FROM trips WHERE id = ?', trip.id)), before);
  assert.equal(s.row('SELECT COUNT(*) AS n FROM ride_logs WHERE id = ?', logId).n, 1);
});

test('privacy: every path that returns a trip hides the code of a locked trip (list, get, update, unlock, MCP)', async () => {
  const s = await setup();
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings, short_code, is_public, private_locked) VALUES ('locked-trip', 'owner', 'Locked', '{}', 'lck001', 0, 1)`);
  const listed = (await s.session('GET', '/api/trips')).json.trips.find(t => t.id === 'locked-trip');
  assert.equal(listed.short_code, null);
  assert.equal(listed.short_url, null);
  assert.equal(listed.private_locked, 1);
  assert.equal(listed.is_public, 0);
  assert.equal((await s.session('GET', '/api/trips/locked-trip')).json.trip.short_code, null);
  const updated = await s.session('PUT', '/api/trips/locked-trip', { name: 'Renamed' });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.trip.short_code, null);
  const reader = await s.makeToken(['trips:read', 'mcp.connect']);
  const got = await s.mcp(reader.secret, 'get_trip', { trip_id: 'locked-trip' });
  assert.equal(got.result.isError, false);
  assert.equal(got.result.structuredContent.trip.short_url, null);
  const listedMcp = await s.mcp(reader.secret, 'list_trips', {});
  assert.equal(listedMcp.result.structuredContent.trips.find(t => t.id === 'locked-trip').short_url, null);
  const unlocked = await s.session('POST', '/api/trips/locked-trip/unlock');
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.json.trip.private_locked, 0);
  assert.match(unlocked.json.notice, /never a GPS track/);
  // Unlocked but not public: an unlocked trip shows its own code to its owner again; it is still private.
  assert.equal(unlocked.json.trip.is_public, 0);
});

test('track: optional kmh is stored and returned; a point without it stays without it; bad values are refused', async () => {
  const s = await setup();
  const token = await s.makeToken([...TRACK, 'ridelogs:read']);
  const trip = await trackTrip(s, token);
  const pts = points(3).map((p, i) => (i === 1 ? p : { ...p, kmh: 80.5 + i }));
  assert.equal((await push(s, token, trip.id, pts)).json.inserted, 3);
  const logs = (await s.call('GET', `/api/trips/${trip.id}/ride-logs`, { token: token.secret })).json.logs;
  assert.deepEqual(logs[0].track.map(p => p.kmh), [80.5, undefined, 82.5]);
  const again = await push(s, token, trip.id, pts);
  assert.equal(again.json.inserted, 0);
  assert.equal((await s.call('GET', `/api/trips/${trip.id}/ride-logs`, { token: token.secret })).json.logs.flatMap(l => l.track).length, 3);
  for (const kmh of [-1, 251, '80', true, null]) {
    const res = await push(s, token, trip.id, [{ ...points(1)[0], kmh }]);
    assert.equal(res.status, 400);
    assert.equal(res.json.error, 'invalid_point');
  }
});

test('privacy: the shared payload of an unlocked, shared former track trip has no track points', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const pts = points(20);
  assert.equal((await push(s, track, trip.id, pts)).json.inserted, 20);
  assert.equal((await s.session('POST', `/api/trips/${trip.id}/unlock`)).status, 200);
  const shared = await s.session('POST', `/api/trips/${trip.id}/share`);
  assert.equal(shared.status, 200);
  const page = await s.call('GET', `/api/s/${shared.json.shortCode}`);
  assert.equal(page.status, 200);
  assert.equal(page.json.trip.title, 'Invented day');
  assert.doesNotMatch(page.text, /"track"|ride_log/);
  for (const p of pts) assert.ok(!page.text.includes(String(p.lat)), 'no pushed latitude in the shared payload');
});

// ------------------------------------------------------------------ settings
test('settings: the track route refuses settings and any unknown field', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  for (const extra of [{ settings: {} }, { settings: { track_feeds_live: true } }, { kind: 'track' }, { is_public: 1 }]) {
    const res = await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'X', external_id: 'x-1', ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
    assert.equal(res.json.error, 'unknown_field');
  }
  assert.equal(s.row("SELECT COUNT(*) AS n FROM trips WHERE external_id = 'x-1'").n, 0);
});

test('settings: POST /api/trips by token refuses track_feeds_live, unknown keys and the track fields', async () => {
  const s = await setup();
  const planner = await s.makeToken(['itinerary:write']);
  const live = await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'X', settings: { track_feeds_live: true } } });
  assert.equal(live.status, 400);
  assert.equal(live.json.error, 'invalid_settings');
  assert.equal(live.json.key, 'track_feeds_live');
  const unknown = await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'X', settings: { surprise: 1 } } });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.key, 'surprise');
  for (const field of ['kind', 'external_id', 'adopt_id']) {
    const res = await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'X', [field]: 'a' } });
    assert.equal(res.status, 400, field);
    assert.equal(res.json.error, 'unknown_field');
  }
  assert.equal((await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'X', settings: { routingProfile: 'driving' } } })).status, 201);
});

test('settings: the owner session may set track_feeds_live; an unchanged stored key is accepted, a new or changed one is not', async () => {
  const s = await setup();
  assert.equal((await s.session('PUT', '/api/trips/private-trip', { settings: { track_feeds_live: true } })).status, 200);
  assert.equal((await s.session('PUT', '/api/trips/private-trip', { settings: { track_feeds_live: 'yes' } })).status, 400);
  assert.equal((await s.session('PUT', '/api/trips/plan-trip', { settings: { legacyKey: 'kept', waypoint_order: ['wp1'] } })).status, 200);
  const changed = await s.session('PUT', '/api/trips/plan-trip', { settings: { legacyKey: 'changed' } });
  assert.equal(changed.status, 400);
  assert.equal(changed.json.key, 'legacyKey');
  assert.equal((await s.session('PUT', '/api/trips/plan-trip', { settings: { brandNew: 1 } })).status, 400);
});

test('settings: MCP create_track_trip takes no settings', async () => {
  const s = await setup();
  const token = await s.makeToken([...TRACK, 'mcp.connect']);
  const res = await s.mcp(token.secret, 'create_track_trip', { name: 'X', external_id: 'x-1', settings: { track_feeds_live: true } });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /Invalid arguments/);
  assert.equal(s.row("SELECT COUNT(*) AS n FROM trips WHERE external_id = 'x-1'").n, 0);
});

// ------------------------------------------------------------------ create, find, adopt
test('create: 201 then 200 with the same trip; parallel creates make one trip; the name never changes', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const first = await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'Invented day', external_id: 'day-1' } });
  assert.equal(first.status, 201);
  assert.equal(first.json.created, true);
  const again = await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'Another name', external_id: 'day-1' } });
  assert.equal(again.status, 200);
  assert.equal(again.json.created, false);
  assert.equal(again.json.trip.id, first.json.trip.id);
  assert.equal(again.json.trip.name, 'Invented day');
  const row = s.row('SELECT * FROM trips WHERE id = ?', first.json.trip.id);
  assert.equal(row.private_locked, 1);
  assert.equal(row.short_code, null);
  assert.equal(row.settings, '{}');
  assert.equal(row.created_by_token_id, track.id);
  const many = await Promise.all(Array.from({ length: 5 }, () => s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'Par', external_id: 'day-2' } })));
  assert.equal(s.row("SELECT COUNT(*) AS n FROM trips WHERE external_id = 'day-2'").n, 1);
  assert.equal(new Set(many.map(r => r.json.trip.id)).size, 1);
  assert.equal(many.filter(r => r.status === 201).length, 1);
  assert.equal((await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'X', external_id: 'bad id!' } })).status, 400);
});

test('create: itinerary:write alone gets 403 on the track route; the routes are 404 with the flag off', async () => {
  const s = await setup();
  const planner = await s.makeToken(['itinerary:write', 'trips:read']);
  const res = await s.call('POST', '/api/track-trips', { token: planner.secret, body: { name: 'X', external_id: 'x-1' } });
  assert.equal(res.status, 403);
  const off = await setup({ importOn: false });
  const track = await off.makeToken([...TRACK, 'mcp.connect']);
  assert.equal((await off.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'X', external_id: 'x-1' } })).status, 404);
  assert.equal((await off.call('POST', '/api/trips/empty-trip/track', { token: track.secret, body: { points: points(1) } })).status, 404);
  const listed = await off.call('POST', '/mcp', { token: track.secret, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.ok(!listed.json.result.tools.some(t => ['create_track_trip', 'append_track'].includes(t.name)));
  assert.equal((await off.mcp(track.secret, 'create_track_trip', { name: 'X', external_id: 'x-1' })).error.code, -32602);
});

test('create: adopt is refused with waypoints, a journal entry, when public or with the live flag; not yours is 404', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings) VALUES ('with-note', 'owner', 'Noted', '{}'), ('live-trip', 'owner', 'Live', '{"track_feeds_live":true}');
    INSERT INTO journal_entries (id, trip_id, title) VALUES ('n1', 'with-note', 'Note');`);
  const adopt = (id, ext) => s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'X', external_id: ext, adopt_id: id } });
  for (const [id, reason] of [['plan-trip', 'public'], ['with-note', 'has_journal'], ['live-trip', 'track_feeds_live']]) {
    const res = await adopt(id, `a-${id}`);
    assert.equal(res.status, 409, id);
    assert.equal(res.json.error, 'cannot_adopt');
    assert.equal(res.json.reason, reason);
  }
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings) VALUES ('wp-trip', 'owner', 'Waypointed', '{}'); INSERT INTO waypoints (id, trip_id, name, lat, lng) VALUES ('wp9', 'wp-trip', 'Stop', -30, 150);`);
  assert.equal((await adopt('wp-trip', 'a-wp')).json.reason, 'has_waypoints');
  assert.equal((await adopt('other-trip', 'a-other')).status, 404);
  assert.equal((await adopt('missing-trip', 'a-missing')).status, 404);
  const ok = await adopt('empty-trip', 'adopted-1');
  assert.equal(ok.status, 200);
  assert.equal(ok.json.adopted, true);
  assert.equal(ok.json.trip.short_code, null);
  const row = s.row("SELECT * FROM trips WHERE id = 'empty-trip'");
  assert.equal(row.private_locked, 1);
  assert.equal(row.short_code, null);
  assert.equal(row.external_id, 'adopted-1');
  assert.equal(row.created_by_token_id, track.id);
  assert.ok(row.adopted_at);
  assert.equal((await adopt('empty-trip', 'adopted-1')).status, 200, 'a retried adoption is idempotent');
});

test('create: the day caps count MCP creates and MCP adoptions, and the 429 carries Retry-After', async () => {
  const s = await setup();
  const token = await s.makeToken([...TRACK, 'mcp.connect']);
  const now = new Date().toISOString();
  const seed = s.db.prepare("INSERT INTO trips (id, user_id, name, settings, private_locked, external_id, created_by_token_id, created_at) VALUES (?, 'owner', 'Seed', '{}', 1, ?, ?, ?)");
  for (let i = 0; i < TRACK_TRIPS_PER_TOKEN_DAY - 1; i++) seed.run(`seed-${i}`, `seed-${i}`, token.id, now);
  const viaMcp = await s.mcp(token.secret, 'create_track_trip', { name: 'Via MCP', external_id: 'mcp-1' });
  assert.equal(viaMcp.result.isError, false, JSON.stringify(viaMcp.result));
  assert.equal(viaMcp.result.structuredContent.created, true);
  assert.equal(viaMcp.result.structuredContent.trip.short_url, null);
  const rest = await s.call('POST', '/api/track-trips', { token: token.secret, body: { name: 'Over', external_id: 'over-1' } });
  assert.equal(rest.status, 429);
  assert.ok(Number(rest.headers.get('Retry-After')) >= 1);
  const mcpOver = await s.mcp(token.secret, 'create_track_trip', { name: 'Over', external_id: 'over-2' });
  assert.equal(mcpOver.result.isError, true);
  assert.match(mcpOver.result.content[0].text, /rate_limited/);
  // A find of an existing trip is never capped.
  assert.equal((await s.call('POST', '/api/track-trips', { token: token.secret, body: { name: 'X', external_id: 'seed-0' } })).status, 200);

  const adopter = await s.makeToken([...TRACK, 'mcp.connect']);
  const seedAdopted = s.db.prepare("INSERT INTO trips (id, user_id, name, settings, private_locked, external_id, created_by_token_id, created_at, adopted_at) VALUES (?, 'owner', 'Old', '{}', 1, ?, ?, '2026-01-01 00:00:00', ?)");
  for (let i = 0; i < ADOPTIONS_PER_TOKEN_DAY - 1; i++) seedAdopted.run(`adopted-${i}`, `adopted-${i}`, adopter.id, now);
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings) VALUES ('empty-2', 'owner', 'Empty 2', '{}')`);
  const mcpAdopt = await s.mcp(adopter.secret, 'create_track_trip', { name: 'X', external_id: 'take-1', adopt_id: 'empty-trip' });
  assert.equal(mcpAdopt.result.isError, false, JSON.stringify(mcpAdopt.result));
  assert.equal(mcpAdopt.result.structuredContent.adopted, true);
  const restAdopt = await s.call('POST', '/api/track-trips', { token: adopter.secret, body: { name: 'X', external_id: 'take-2', adopt_id: 'empty-2' } });
  assert.equal(restAdopt.status, 409);
  assert.equal(restAdopt.json.reason, 'adoption_limit');
});

test('create: ?external_id= finds only the caller\'s own trip (IDOR)', async () => {
  const s = await setup();
  s.db.exec(`UPDATE trips SET external_id = 'shared-ext' WHERE id = 'other-trip'`);
  const reader = await s.makeToken(['trips:read']);
  const none = await s.call('GET', '/api/trips?external_id=shared-ext', { token: reader.secret });
  assert.equal(none.status, 200);
  assert.deepEqual(none.json.trips, []);
  s.db.exec(`UPDATE trips SET external_id = 'shared-ext' WHERE id = 'private-trip'`);
  const mine = await s.call('GET', '/api/trips?external_id=shared-ext', { token: reader.secret });
  assert.deepEqual(mine.json.trips.map(t => t.id), ['private-trip']);
  assert.equal((await s.call('GET', '/api/trips?external_id=%27%20OR%201%3D1', { token: reader.secret })).status, 400);
});

// ------------------------------------------------------------------ append gate
test('append gate: track:write without trips:write gets 403', async () => {
  const s = await setup();
  const half = await s.makeToken(['track:write']);
  s.db.exec(`INSERT INTO trips (id, user_id, name, settings, private_locked, external_id, created_by_token_id) VALUES ('half-trip', 'owner', 'Half', '{}', 1, 'half', '${half.id}')`);
  const res = await push(s, half, 'half-trip', points(2));
  assert.equal(res.status, 403);
  assert.equal(res.json.error, 'insufficient_scope');
  assert.equal(s.row("SELECT COUNT(*) AS n FROM ride_logs WHERE trip_id = 'half-trip'").n, 0);
});

test('append gate: Rob\'s itinerary trip, another token\'s trip and a trip given a waypoint are all refused; rows unchanged', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const before = JSON.stringify(s.row("SELECT * FROM trips WHERE id = 'plan-trip'"));
  const own = await push(s, track, 'plan-trip', points(2));
  assert.equal(own.status, 403);
  assert.equal(own.json.error, 'not_track_trip');
  assert.equal(JSON.stringify(s.row("SELECT * FROM trips WHERE id = 'plan-trip'")), before);
  assert.equal((await push(s, track, 'private-trip', points(2))).status, 403);
  assert.equal((await push(s, track, 'other-trip', points(2))).status, 404);

  const second = await s.makeToken(TRACK);
  const theirs = await trackTrip(s, second, 'theirs');
  assert.equal((await push(s, track, theirs.id, points(2))).json.error, 'not_track_trip');

  const mine = await trackTrip(s, track, 'mine');
  assert.equal((await push(s, track, mine.id, points(2))).status, 201);
  s.db.prepare("INSERT INTO waypoints (id, trip_id, name, lat, lng) VALUES ('late-wp', ?, 'Later', -30, 150)").run(mine.id);
  const late = await push(s, track, mine.id, points(2, { from: 10 }));
  assert.equal(late.status, 403);
  assert.equal(late.json.error, 'not_track_trip');
  assert.equal(s.row('SELECT COUNT(*) AS n FROM ride_logs WHERE trip_id = ?', mine.id).n, 1);
});

test('append gate: a shared (unlocked) track trip gets 409 trip_not_private', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  await s.session('POST', `/api/trips/${trip.id}/unlock`);
  assert.equal((await s.session('POST', `/api/trips/${trip.id}/share`)).status, 200);
  const res = await push(s, track, trip.id, points(2));
  assert.equal(res.status, 409);
  assert.equal(res.json.error, 'trip_not_private');
});

// ------------------------------------------------------------------ track
test('track: 390 points, a re-run inserts 0, an overlapping tail adds only the new points, parallel pushes write once', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const all = points(450);
  const first = await push(s, track, trip.id, all.slice(0, 390));
  assert.equal(first.status, 201);
  assert.deepEqual({ ...first.json, log_id: !!first.json.log_id }, { received: 390, inserted: 390, duplicates: 0, skipped_before_mark: 0, last_t: all[389].t, log_id: true });
  const again = await push(s, track, trip.id, all.slice(0, 390));
  assert.equal(again.status, 200);
  assert.equal(again.json.inserted, 0);
  assert.equal(again.json.skipped_before_mark, 389);
  assert.equal(again.json.duplicates, 1);
  const tail = await push(s, track, trip.id, all.slice(300, 420));
  assert.equal(tail.json.inserted, 30);
  assert.equal(tail.json.skipped_before_mark, 89);
  const racers = await Promise.all([1, 2, 3].map(() => push(s, track, trip.id, all.slice(420, 450))));
  assert.equal(racers.reduce((sum, r) => sum + r.json.inserted, 0), 30);
  assert.equal(s.row('SELECT SUM(point_count) AS n FROM ride_logs WHERE trip_id = ?', trip.id).n, 450);
  const stored = s.rows('SELECT track FROM ride_logs WHERE trip_id = ? ORDER BY track_end_ms', trip.id).flatMap(r => JSON.parse(r.track));
  assert.deepEqual(stored.map(p => p.t), all.map(p => p.t));
});

test('track: an equal t with a different position is kept; the same position is a duplicate', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const [p] = points(1);
  await push(s, track, trip.id, [p]);
  const moved = await push(s, track, trip.id, [{ ...p, lat: p.lat + 0.01 }]);
  assert.equal(moved.json.inserted, 1);
  const same = await push(s, track, trip.id, [p, { ...p, lat: p.lat + 0.01 }]);
  assert.equal(same.json.inserted, 0);
  assert.equal(same.json.duplicates, 2);
});

test('track: a 2099 point fails the whole call with its index; a later valid call inserts', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const bad = [...points(3), { t: '2099-01-01T00:00:00Z', lat: -31, lng: 151 }];
  const res = await push(s, track, trip.id, bad);
  assert.equal(res.status, 400);
  assert.equal(res.json.error, 'invalid_point');
  assert.equal(res.json.index, 3);
  assert.equal(s.row('SELECT COUNT(*) AS n FROM ride_logs WHERE trip_id = ?', trip.id).n, 0);
  for (const wrong of [{ t: new Date(Date.now() - 31 * 24 * HOUR).toISOString(), lat: 1, lng: 1 }, { t: '2026-12-01T10:00:00', lat: 1, lng: 1 }, { t: points(1)[0].t, lat: 91, lng: 1 }]) {
    assert.equal((await push(s, track, trip.id, [wrong])).status, 400, JSON.stringify(wrong));
  }
  assert.equal((await push(s, track, trip.id, points(3))).json.inserted, 3);
});

test('track: a segment delete lowers the mark and a re-push is safe; trips.version is unchanged and track_version moves', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const all = points(40);
  await push(s, track, trip.id, all.slice(0, 20));
  const version = s.row('SELECT version, updated_at FROM trips WHERE id = ?', trip.id);
  const second = await push(s, track, trip.id, all.slice(20));
  assert.equal(second.json.inserted, 20);
  assert.deepEqual(s.row('SELECT version, updated_at FROM trips WHERE id = ?', trip.id), version);
  const polled = (await s.session('GET', '/api/trips/versions')).json.trips.find(t => t.id === trip.id);
  assert.equal(polled.track_version, Date.parse(all[39].t));
  assert.equal(polled.version, version.version);

  assert.equal((await s.session('DELETE', `/api/trips/${trip.id}/ride-logs/${second.json.log_id}`)).status, 200);
  const lowered = (await s.session('GET', '/api/trips/versions')).json.trips.find(t => t.id === trip.id);
  assert.equal(lowered.track_version, Date.parse(all[19].t));
  const repush = await push(s, track, trip.id, all);
  assert.equal(repush.json.inserted, 20);
  assert.equal(repush.json.skipped_before_mark, 19);
  assert.equal((await s.call('DELETE', `/api/trips/${trip.id}/ride-logs/${repush.json.log_id}`, { cookie: OTHER })).status, 404);
});

test('track: every cap holds (per call, body, per trip points and segments, per user a day, per token a day)', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  assert.equal((await push(s, track, trip.id, points(501))).status, 413);
  const big = await s.call('POST', `/api/trips/${trip.id}/track`, { token: track.secret, raw: JSON.stringify({ points: points(10), pad: 'x'.repeat(70000) }) });
  assert.equal(big.status, 413);

  const now = new Date().toISOString();
  const old = '2026-01-01T00:00:00.000Z';
  const seg = s.db.prepare("INSERT INTO ride_logs (id, trip_id, track, track_end_ms, point_count, created_by_token_id, created_at) VALUES (?, ?, '[]', ?, ?, ?, ?)");
  // Per trip points: 19,990 stored (old, so no day cap), 20 more is over.
  seg.run('big-seg', trip.id, t0 - 1000, TRACK_POINTS_PER_TRIP - 10, null, old);
  const overTrip = await push(s, track, trip.id, points(20));
  assert.equal(overTrip.status, 409);
  assert.equal(overTrip.json.error, 'track_limit');
  assert.equal((await push(s, track, trip.id, points(10))).status, 201);

  // Per trip segments.
  const trip2 = await trackTrip(s, track, 'day-2');
  for (let i = 0; i < TRACK_SEGMENTS_PER_TRIP; i++) seg.run(`s-${i}`, trip2.id, t0 - 100000 + i, 1, null, old);
  assert.equal((await push(s, track, trip2.id, points(1))).json.error, 'track_limit');

  // Per user a day: points pushed today on any trip of this user (any token or none).
  const trip3 = await trackTrip(s, track, 'day-3');
  seg.run('today-1', trip3.id, t0 - 1000, TRACK_POINTS_PER_USER_DAY - 20, null, now);
  const overUser = await push(s, track, trip3.id, points(30));
  assert.equal(overUser.status, 429);
  assert.ok(Number(overUser.headers.get('Retry-After')) > 3600);

  // Per token a day: appends counted from rows with this token.
  const busy = await s.makeToken(TRACK);
  const trip4 = await trackTrip(s, busy, 'day-4');
  for (let i = 0; i < TRACK_APPENDS_PER_TOKEN_DAY; i++) seg.run(`tok-${i}`, 'other-trip', null, 0, busy.id, now);
  const overToken = await push(s, busy, trip4.id, points(1));
  assert.equal(overToken.status, 429);
  assert.ok(Number(overToken.headers.get('Retry-After')) >= 1);
});

test('track: MCP append_track needs track.write and trips.write and shares the same rows', async () => {
  const s = await setup();
  const token = await s.makeToken([...TRACK, 'mcp.connect', 'ridelogs:read']);
  const made = await s.mcp(token.secret, 'create_track_trip', { name: 'Via MCP', external_id: 'mcp-day' });
  const tripId = made.result.structuredContent.trip.id;
  const pts = points(50);
  pts[1].kmh = 64;
  const appended = await s.mcp(token.secret, 'append_track', { trip_id: tripId, points: pts });
  assert.equal(appended.result.isError, false, JSON.stringify(appended.result));
  assert.equal(appended.result.structuredContent.inserted, 50);
  assert.equal((await push(s, token, tripId, pts)).json.inserted, 0);
  const logs = await s.mcp(token.secret, 'list_ride_logs', { trip_id: tripId });
  assert.equal(logs.result.structuredContent.logs[0].point_count, 50);
  const stored = JSON.parse(s.row('SELECT track FROM ride_logs WHERE trip_id = ?', tripId).track);
  assert.deepEqual([stored[0].kmh, stored[1].kmh], [undefined, 64]);
  assert.doesNotMatch(JSON.stringify(logs.result), new RegExp(String(pts[0].lat)));
  const noTrips = await s.makeToken(['track:write', 'mcp.connect']);
  assert.equal((await s.mcp(noTrips.secret, 'append_track', { trip_id: tripId, points: pts })).status, 403);
});

test('track: list_ride_logs on a track trip pages at 10, metadata only', async () => {
  const s = await setup();
  const token = await s.makeToken([...TRACK, 'mcp.connect', 'ridelogs:read']);
  const trip = await trackTrip(s, token);
  for (let i = 0; i < 12; i++) await push(s, token, trip.id, points(2, { from: i * 2 }));
  const page = await s.mcp(token.secret, 'list_ride_logs', { trip_id: trip.id });
  assert.equal(page.result.structuredContent.logs.length, 10);
  assert.ok(page.result.structuredContent.next_cursor);
});

// ------------------------------------------------------------------ live location and fuel
test('live location: six newer pushed segments do not move it; the session flag does; fuel distance is unchanged', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const trip = await trackTrip(s, track);
  const realAt = new Date(t0 - 3 * HOUR).toISOString();
  s.db.prepare("INSERT INTO ride_logs (id, trip_id, started_at, ended_at, distance_meters, track) VALUES ('real-log', ?, ?, ?, 12000, ?)")
    .run(trip.id, realAt, realAt, JSON.stringify([{ lat: -33.5, lng: 150.5, t: realAt }]));
  s.db.prepare("INSERT INTO fuel_fills (id, user_id, trip_id, filled_at, litres, full_tank) VALUES ('fill-1', 'owner', ?, ?, 20, 1)").run(trip.id, new Date(t0 - 4 * HOUR).toISOString());
  const fuelBefore = (await s.session('GET', `/api/trips/${trip.id}/fuel-status`)).json;
  for (let i = 0; i < 6; i++) assert.equal((await push(s, track, trip.id, points(2, { from: i * 2 }))).status, 201);
  const hidden = (await s.session('GET', `/api/trips/${trip.id}/last-location`)).json.last_location;
  assert.equal(hidden.source, 'ride-log');
  assert.equal(hidden.ride_log_id, 'real-log');
  assert.deepEqual((await s.session('GET', `/api/trips/${trip.id}/fuel-status`)).json, fuelBefore);
  assert.equal((await s.session('PUT', `/api/trips/${trip.id}`, { settings: { track_feeds_live: true } })).status, 200);
  const shown = (await s.session('GET', `/api/trips/${trip.id}/last-location`)).json.last_location;
  assert.notEqual(shown.ride_log_id, 'real-log');
  assert.equal(shown.at, points(12)[11].t);
});

// ------------------------------------------------------------------ audit
test('audit: each token request to the new routes writes one row, with the code on a refusal and no coordinates', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const planner = await s.makeToken(['itinerary:write']);
  const trip = await trackTrip(s, track);
  await push(s, track, trip.id, points(5));
  await push(s, track, 'plan-trip', points(5));
  await s.call('POST', '/api/track-trips', { token: planner.secret, body: { name: 'X', external_id: 'x' } });
  const audit = s.rows("SELECT token_id, route, status, reason FROM api_token_audit WHERE method = 'POST' ORDER BY rowid");
  assert.deepEqual(audit.map(a => [a.route, a.status, a.reason]), [
    ['/api/track-trips', 201, null],
    [`/api/trips/${trip.id}/track`, 201, null],
    ['/api/trips/plan-trip/track', 403, 'not_track_trip'],
    ['/api/track-trips', 403, 'insufficient_scope']
  ]);
  assert.equal(audit[3].token_id, planner.id);
  assert.doesNotMatch(JSON.stringify(s.rows('SELECT * FROM api_token_audit')), /-31\.|151\.|ride_pat_/);
});

// ------------------------------------------------------------------ migrations
test('migrations: one ALTER per file; the script applies once and a second run changes nothing', async () => {
  const dir = new URL('2026-12-12_ride_import/', MIG);
  for (let i = 1; i <= 8; i++) {
    const file = readFileSync(new URL(`${dir.href}${String(i).padStart(2, '0')}_${['trips_external_id', 'trips_private_locked', 'trips_created_by_token_id', 'trips_adopted_at', 'ride_logs_track_end_ms', 'ride_logs_point_count', 'ride_logs_created_by_token_id', 'api_token_audit_reason'][i - 1]}.sql`), 'utf8');
    assert.ok(parseAlterFile(file).column);
  }
  assert.equal(splitStatements(readFileSync(new URL('09_indexes_triggers.sql', dir), 'utf8')).length, 4);
  const db = baseDatabase();
  const run = sqliteRun(db);
  const first = await applyRideImport(run);
  assert.equal(first.applied.length, 8);
  const schema = () => JSON.stringify(db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all());
  const after = schema();
  const second = await applyRideImport(run);
  assert.equal(second.applied.length, 0);
  assert.equal(second.skipped.length, 8);
  assert.equal(schema(), after);
  assert.throws(() => db.exec(readFileSync(new URL('01_trips_external_id.sql', dir), 'utf8')), /duplicate column/);
  // A column that exists with another shape stops the script.
  const odd = baseDatabase();
  odd.exec('ALTER TABLE trips ADD COLUMN private_locked TEXT');
  await assert.rejects(applyRideImport(sqliteRun(odd)), /STOP 02_trips_private_locked\.sql/);
});

// ------------------------------------------------------------------ review fixes (12 Dec)
test('settings: the live key routing is accepted, so an exported trip carrying it imports (B1)', async () => {
  const s = await setup();
  const routing = { profile: 'driving', avoidTolls: false };
  const viaSession = await s.session('POST', '/api/trips', { name: 'Imported', settings: { routing, routingProfile: 'driving', waypoint_order: [] } });
  assert.equal(viaSession.status, 201, JSON.stringify(viaSession.json));
  const planner = await s.makeToken(['itinerary:write']);
  assert.equal((await s.call('POST', '/api/trips', { token: planner.secret, body: { name: 'Imported', settings: { routing } } })).status, 201);
});

test('version: adopt and unlock bump trips.version by one in their own UPDATE (no trigger); append does not', async () => {
  const s = await setup();
  const track = await s.makeToken(TRACK);
  const v = id => s.row('SELECT version FROM trips WHERE id = ?', id).version;
  const before = v('empty-trip');
  assert.equal((await s.call('POST', '/api/track-trips', { token: track.secret, body: { name: 'X', external_id: 'adopt-v', adopt_id: 'empty-trip' } })).status, 200);
  assert.equal(v('empty-trip'), before + 1);
  assert.equal((await push(s, track, 'empty-trip', points(5))).status, 201);
  assert.equal(v('empty-trip'), before + 1);
  assert.equal((await s.session('POST', '/api/trips/empty-trip/unlock')).status, 200);
  assert.equal(v('empty-trip'), before + 2);
  assert.equal(s.row("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND sql LIKE '%version = version + 1%'").n, 0);
});

test('find: a trips:write token without trips:read gets only the id and state of a found trip', async () => {
  const s = await setup();
  const writer = await s.makeToken(['trips:write', 'track:write']);
  s.db.exec(`UPDATE trips SET external_id = 'ext-plan', description = 'Private words' WHERE id = 'private-trip'`);
  const found = await s.call('POST', '/api/track-trips', { token: writer.secret, body: { name: 'X', external_id: 'ext-plan' } });
  assert.equal(found.status, 200);
  assert.deepEqual(Object.keys(found.json.trip).sort(), ['created_by_this_token', 'external_id', 'id', 'is_public', 'name', 'private_locked', 'short_code', 'short_url']);
  assert.equal(found.json.trip.created_by_this_token, false);
  assert.doesNotMatch(found.text, /Private words|settings/);
  const made = await s.call('POST', '/api/track-trips', { token: writer.secret, body: { name: 'Mine', external_id: 'ext-new' } });
  assert.equal(made.status, 201);
  assert.equal(made.json.trip.created_by_this_token, true);
  const reader = await s.makeToken(TRACK);
  assert.equal((await s.call('POST', '/api/track-trips', { token: reader.secret, body: { name: 'X', external_id: 'ext-plan' } })).json.trip.description, 'Private words');
});
