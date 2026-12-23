// The sessions KV namespace also holds rate-limit counters, OAuth state and registries. A session lookup or delete must only
// ever use a well-formed session token (64 lower-case hex), never text taken from a cookie or Authorization header.
import test from 'node:test';
import assert from 'node:assert/strict';
import { requireAuth, optionalAuth, readSessionCookie, SESSION_TOKEN_PATTERN } from '../api/utils.js';
import { AuthHandler } from '../api/auth.js';

const GOOD = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function fakeKv(seed = {}, { getThrows = false } = {}) {
  const store = new Map(Object.entries(seed));
  const log = { gets: [], deletes: [] };
  return {
    store, log,
    async get(key, type) { log.gets.push(key); if (getThrows) throw new Error('kv down'); const v = store.get(key); return v === undefined ? null : (type === 'json' ? JSON.parse(v) : v); },
    async put(key, value) { store.set(key, String(value)); },
    async delete(key) { log.deletes.push(key); store.delete(key); },
  };
}
const session = (id = 'u1') => JSON.stringify({ user: { id }, expiresAt: Date.now() + 60000 });
function env(kv) {
  return { RIDE_TRIP_PLANNER_SESSIONS: kv, RIDE_TRIP_PLANNER_DB: { prepare: () => ({ bind: () => ({ first: async () => ({ status: 'active' }) }) }) } };
}
const req = (headers = {}, method = 'GET') => new Request('https://ride.incitat.io/api/trips', { method, headers });

test('token pattern: exactly 64 lower-case hex', () => {
  assert.ok(SESSION_TOKEN_PATTERN.test(GOOD));
  for (const bad of ['', 'places_rl:u1:2026-01-05', 'sessions:u1', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), GOOD + '\n']) assert.equal(SESSION_TOKEN_PATTERN.test(bad), false, bad);
});

test('readSessionCookie: exact cookie name only', () => {
  assert.equal(readSessionCookie(`ride_session=${GOOD}`), GOOD);
  assert.equal(readSessionCookie(`theme=dark; ride_session=${GOOD}; x=1`), GOOD);
  assert.equal(readSessionCookie(`x_ride_session=${GOOD}`), null);
  assert.equal(readSessionCookie(`ride_session_old=${GOOD}`), null);
  assert.equal(readSessionCookie(''), null);
  assert.equal(readSessionCookie(null), null);
});

test('logout cannot delete a key that is not a session (signed out, no auth needed)', async () => {
  const kv = fakeKv({ 'places_rl:u1:2026-01-05': '3', 'places_monthly:2026-12': '40', 'sessions:u1': '[]' });
  for (const key of ['places_rl:u1:2026-01-05', 'places_monthly:2026-12', 'sessions:u1']) {
    const res = await AuthHandler.logout({ request: req({ Cookie: `ride_session=${key}` }, 'POST'), env: env(kv) });
    assert.equal(res.status, 200);
  }
  assert.deepEqual(kv.log.deletes, []);
  assert.deepEqual(kv.log.gets, []);
  assert.equal(kv.store.size, 3);
});

test('logout of a real session removes only that session and its registry entry', async () => {
  const kv = fakeKv({ [GOOD]: session(), [OTHER]: session(), 'sessions:u1': JSON.stringify([{ token: GOOD }, { token: OTHER }]) });
  const res = await AuthHandler.logout({ request: req({ Cookie: `ride_session=${GOOD}` }, 'POST'), env: env(kv) });
  assert.equal(res.status, 200);
  assert.equal(kv.store.has(GOOD), false);
  assert.equal(kv.store.has(OTHER), true);
  assert.deepEqual(JSON.parse(kv.store.get('sessions:u1')), [{ token: OTHER }]);
});

test('requireAuth: a Bearer value that is not a session token never reaches KV', async () => {
  const kv = fakeKv({ 'sessions:u1': '[]' });
  const res = await requireAuth({ request: req({ Authorization: 'Bearer sessions:u1' }), env: env(kv) });
  assert.equal(res.status, 401);
  assert.deepEqual(kv.log.gets, []);
});

test('requireAuth: x_ride_session is not accepted as the session cookie', async () => {
  const kv = fakeKv({ [GOOD]: session() });
  const res = await requireAuth({ request: req({ Cookie: `x_ride_session=${GOOD}` }), env: env(kv) });
  assert.equal(res.status, 401);
  assert.deepEqual(kv.log.gets, []);
});

test('requireAuth: a real session still works (cookie and Bearer)', async () => {
  const kv = fakeKv({ [GOOD]: session() });
  const c = { request: req({ Cookie: `ride_session=${GOOD}` }), env: env(kv) };
  assert.equal(await requireAuth(c), undefined);
  assert.equal(c.user.id, 'u1');
  const b = { request: req({ Authorization: `Bearer ${GOOD}` }), env: env(kv) };
  assert.equal(await requireAuth(b), undefined);
});

test('requireAuth: a KV fault is 503 (our fault), not a 401 that signs people out', async () => {
  const kv = fakeKv({ [GOOD]: session() }, { getThrows: true });
  const res = await requireAuth({ request: req({ Cookie: `ride_session=${GOOD}` }), env: env(kv) });
  assert.equal(res.status, 503);
});

test('optionalAuth: non-token values are anonymous and never reach KV', async () => {
  const kv = fakeKv({ 'places_monthly:2026-12': '1' });
  const c = { request: req({ Cookie: 'ride_session=places_monthly:2026-12' }), env: env(kv) };
  await optionalAuth(c);
  assert.equal(c.user, null);
  assert.deepEqual(kv.log.gets, []);
  const ok = { request: req({ Cookie: `ride_session=${GOOD}` }), env: env(fakeKv({ [GOOD]: session() })) };
  await optionalAuth(ok);
  assert.equal(ok.user.id, 'u1');
});

test('/auth/me names the sign-in, so a late sign-out cannot end a newer one; the name is not the token', async () => {
  const kv = fakeKv({ [GOOD]: JSON.stringify({ user: { id: 'u1' }, expiresAt: Date.now() + 60000 }), [OTHER]: JSON.stringify({ user: { id: 'u1' }, expiresAt: Date.now() + 61000 }) });
  const names = [];
  const month = 30 * 24 * 60 * 60 * 1000;
  for (const token of [GOOD, OTHER]) {
    const context = { request: req({ Cookie: `ride_session=${token}` }), env: env(kv) };
    assert.equal(await requireAuth(context), undefined);
    const body = await (await AuthHandler.getCurrentUser(context)).json();
    assert.equal(body.user.id, 'u1');
    assert.equal(JSON.stringify(body).includes(token), false);
    names.push(body.session);
    assert.equal(body.since, Number(body.session) - month, 'when the sign-in was made');
  }
  assert.ok(names[0] && names[1] && names[0] !== names[1]);
});
