// A photo on a private journal entry must not be public, on the share page or by direct URL, even though attachments
// default to public on upload. Real SQLite (node:sqlite) with the columns these two handlers read; invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ShareHandler } from '../api/share.js';
import { AttachmentsHandler } from '../api/attachments.js';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE trips (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, short_code TEXT, is_public INTEGER DEFAULT 0, settings TEXT, version INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT);
    CREATE TABLE waypoints (id TEXT PRIMARY KEY, trip_id TEXT, name TEXT, lat REAL, lng REAL, type TEXT, sort_order INTEGER);
    CREATE TABLE journal_entries (id TEXT PRIMARY KEY, trip_id TEXT, title TEXT, content TEXT, tags TEXT, is_private INTEGER DEFAULT 1, created_at TEXT);
    CREATE TABLE attachments (id TEXT PRIMARY KEY, trip_id TEXT, journal_entry_id TEXT, waypoint_id TEXT, filename TEXT, original_name TEXT, mime_type TEXT, size_bytes INTEGER, storage_key TEXT, is_private INTEGER DEFAULT 0, is_cover INTEGER DEFAULT 0, caption TEXT, created_at TEXT DEFAULT '2026-01-01');
    CREATE TABLE route_data (trip_id TEXT PRIMARY KEY);
    CREATE TABLE alternative_routes (id TEXT PRIMARY KEY, trip_id TEXT, route_index INTEGER, name TEXT, summary TEXT, color TEXT, distance_meters REAL, duration_seconds REAL, is_selected INTEGER, is_visible INTEGER, coordinates TEXT);
    INSERT INTO trips (id, user_id, name, short_code, is_public, settings) VALUES ('t1', 'owner', 'Invented loop', 'abc123', 1, '{}');
    INSERT INTO journal_entries (id, trip_id, title, content, is_private) VALUES ('j-priv', 't1', 'Private note', 'secret words', 1), ('j-pub', 't1', 'Public note', 'hello', 0);
    INSERT INTO attachments (id, trip_id, journal_entry_id, filename, original_name, mime_type, size_bytes, storage_key, is_private) VALUES
      ('a-priv-entry', 't1', 'j-priv', 'p1.jpg', 'private-entry-photo.jpg', 'image/jpeg', 10, 'k1', 0),
      ('a-pub-entry', 't1', 'j-pub', 'p2.jpg', 'public-entry-photo.jpg', 'image/jpeg', 10, 'k2', 0),
      ('a-no-entry', 't1', NULL, 'p3.jpg', 'plain-photo.jpg', 'image/jpeg', 10, 'k3', 0),
      ('a-own-private', 't1', NULL, 'p4.jpg', 'own-private.jpg', 'image/jpeg', 10, 'k4', 1),
      ('a-orphan', 't1', 'j-gone', 'p5.jpg', 'orphan.jpg', 'image/jpeg', 10, 'k5', 0);
  `);
  const wrap = (sql) => {
    const stmt = db.prepare(sql);
    return { bind: (...v) => ({ first: async () => stmt.get(...v) ?? null, all: async () => ({ results: stmt.all(...v) }), run: async () => { stmt.run(...v); return {}; } }) };
  };
  return { prepare: wrap };
}
const r2 = { get: async () => ({ body: 'bytes' }) };
const env = () => ({ RIDE_TRIP_PLANNER_DB: makeDb(), RIDE_TRIP_PLANNER_ATTACHMENTS: r2 });

async function sharedIds() {
  const res = await ShareHandler.getSharedTrip({ env: env(), params: { shortCode: 'abc123' }, request: new Request('https://ride.incitat.io/api/shared/abc123'), waitUntil() {} });
  assert.equal(res.status, 200);
  const body = JSON.stringify(await res.json());
  return body;
}

test('share page: a photo on a private journal entry is not listed, or named', async () => {
  const body = await sharedIds();
  assert.doesNotMatch(body, /private-entry-photo/);
  assert.doesNotMatch(body, /orphan/); // entry missing: fail closed
  assert.doesNotMatch(body, /own-private/);
});

test('share page: photos on a public entry and photos with no entry are listed', async () => {
  const body = await sharedIds();
  assert.match(body, /public-entry-photo/);
  assert.match(body, /plain-photo/);
});

async function fetchAs(id, user) {
  return AttachmentsHandler.getAttachment({ env: env(), params: { id }, user });
}

test('direct URL: anonymous gets 404 for a photo on a private entry, a missing entry and a private photo', async () => {
  for (const id of ['a-priv-entry', 'a-orphan', 'a-own-private']) assert.equal((await fetchAs(id, null)).status, 404, id);
});

test('direct URL: anonymous still gets public photos, with a short cache', async () => {
  for (const id of ['a-pub-entry', 'a-no-entry']) {
    const res = await fetchAs(id, null);
    assert.equal(res.status, 200, id);
    assert.equal(res.headers.get('Cache-Control'), 'public, max-age=300');
  }
});

test('direct URL: the owner always gets their own files', async () => {
  for (const id of ['a-priv-entry', 'a-orphan', 'a-own-private', 'a-pub-entry']) assert.equal((await fetchAs(id, { id: 'owner' })).status, 200, id);
  assert.equal((await fetchAs('a-priv-entry', { id: 'someone-else' })).status, 404);
});
