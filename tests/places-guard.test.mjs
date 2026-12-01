// Places search: bad input costs nothing (no quota burnt, no Google call), Google's error text is not passed to the client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlacesHandler } from '../api/places.js';

function setup(googleReply) {
  const kv = new Map();
  const calls = { google: 0 };
  const env = {
    GOOGLE_PLACES_API_KEY: 'k',
    RIDE_TRIP_PLANNER_SESSIONS: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, String(v)); } },
  };
  globalThis.fetch = async () => { calls.google++; return { json: async () => googleReply ?? { status: 'OK', results: [] } }; };
  return { env, kv, calls };
}
const ask = (env, qs) => PlacesHandler.search({ request: new Request('https://ride.incitat.io/api/places/search?' + qs), env, user: { id: 'u1' } });

test('an empty query costs nothing: no counters, no Google call', async () => {
  const { env, kv, calls } = setup();
  assert.equal((await ask(env, 'q=')).status, 400);
  assert.equal(kv.size, 0);
  assert.equal(calls.google, 0);
});

test('bad lat, lng, radius, region and over-long query are 400 and cost nothing', async () => {
  const { env, kv, calls } = setup();
  for (const qs of ['q=a&lat=&lng=', 'q=a&lat=1&lng=', 'q=a&lat=1', 'q=a&lat=999&lng=1', 'q=a&lat=x&lng=1', 'q=a&radius=0', 'q=a&radius=99999999', 'q=a&radius=-5', 'q=a&region=Australia', 'q=' + 'x'.repeat(201)]) {
    assert.equal((await ask(env, qs)).status, 400, qs);
  }
  assert.equal(kv.size, 0);
  assert.equal(calls.google, 0);
});

test('a good query still searches and counts once', async () => {
  const { env, kv, calls } = setup({ status: 'OK', results: [{ place_id: 'p1', name: 'Invented Cafe', geometry: { location: { lat: -33.1, lng: 151.1 } } }] });
  const res = await ask(env, 'q=cafe&lat=-33.1&lng=151.1&radius=5000&region=au');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).results[0].name, 'Invented Cafe');
  assert.equal(calls.google, 1);
  assert.equal([...kv.keys()].filter((k) => k.startsWith('places_rl:')).length, 1);
});

test("Google's error text is not passed to the client", async () => {
  const { env } = setup({ status: 'REQUEST_DENIED', error_message: 'The provided API key is invalid: AIza-secret-ish' });
  const res = await ask(env, 'q=cafe');
  assert.equal(res.status, 502);
  const body = JSON.stringify(await res.json());
  assert.doesNotMatch(body, /AIza|invalid|REQUEST_DENIED/);
});

test('a longitude from a map panned past the date line is wrapped, not refused', async () => {
  const { env, calls } = setup({ status: 'OK', results: [] });
  const res = await ask(env, 'q=cafe&lat=-33&lng=190');
  assert.equal(res.status, 200);
  assert.equal(calls.google, 1);
});
