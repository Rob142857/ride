// The account deletion page script (public/js/deletion-page.js) in a small stand-in browser. No network, invented data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import vm from 'node:vm';
import console from 'node:console';
import { setTimeout as wait } from 'node:timers/promises';

const source = readFileSync(new URL('../public/js/deletion-page.js', import.meta.url), 'utf8');
const settle = () => wait(5);

/** Like a browser store: keys are its own properties, methods are not. */
function makeStore(seed = {}) {
  return Object.assign(Object.create({
    getItem(key) { return Object.hasOwn(this, key) ? this[key] : null; },
    setItem(key, value) { this[key] = String(value); },
    removeItem(key) { delete this[key]; }
  }), seed);
}

async function openPage({ local = makeStore(), session = makeStore(), user = { email: 'alice@example.test' }, request, cacheNames = [] } = {}) {
  const elements = {};
  const element = (id) => (elements[id] ??= {
    value: '', textContent: '', disabled: false, className: '', style: {}, listeners: {},
    classList: { add() {}, remove() {} },
    addEventListener(type, fn) { this.listeners[type] = fn; }
  });
  const calls = { logout: 0, purge: [] };
  const window = { location: { href: 'https://ride.test/deletion.html' } };
  // A store given as null is blocked: naming it throws, as in a browser with site data turned off.
  for (const [name, store] of [['localStorage', local], ['sessionStorage', session]]) {
    Object.defineProperty(window, name, { get() { if (!store) throw new Error('blocked'); return store; } });
  }
  const names = new Set(cacheNames);
  vm.runInNewContext(source, {
    window, console,
    document: { getElementById: element, querySelectorAll: () => [], body: { style: {} } },
    caches: { keys: async () => [...names], delete: async (name) => names.delete(name) },
    API: {
      auth: { getUser: async () => user, logout: async () => { calls.logout += 1; }, loginUrl: () => '#' },
      request: async (path, options) => { calls.purge.push([path, options.body]); return request(); }
    }
  });
  await settle();
  const button = elements.deleteDataBtn;
  const box = elements.deleteConfirm;
  return {
    calls, button, box, names,
    status: () => elements.deleteStatus.textContent,
    type(text) { box.value = text; box.listeners.input(); },
    async press() { await button.listeners.click(); await settle(); }
  };
}
const justSignedIn = () => ({ ride_pending_purge_reauth: String(Date.now()) });
const refuse = (status, body) => () => { throw Object.assign(new Error('refused'), { status, body }); };

test('success clears only what belongs to Ride and switches the page off for good', async () => {
  const local = makeStore({ ...justSignedIn(), ride_trips: '1', 'ride:pendingImportShortCode': '1', 'ride-recorder:v1:x': '1', other_app: 'keep', bride_x: 'keep' });
  const session = makeStore({ 'ride-progress:1': '1', 'rme-insights-v1:ride:planner': '1', 'rme-insights-v1:nwatch:portal': 'keep' });
  const page = await openPage({ local, session, cacheNames: ['ride-v18', 'ride-owned-tiles-v1', 'other'], request: () => ({ success: true, account_deleted: true }) });
  page.type('DELETE');
  await page.press();
  assert.equal(JSON.stringify(page.calls.purge), '[["/user/purge",{"delete_account":true}]]');
  assert.deepEqual(Object.keys(local), ['other_app', 'bride_x']);
  assert.deepEqual(Object.keys(session), ['rme-insights-v1:nwatch:portal']);
  assert.deepEqual([...page.names], ['other']);
  assert.match(page.status(), /^Done\./);
  page.type('DELETE');
  await page.press();
  assert.equal(page.button.disabled, true);
  assert.equal(page.box.disabled, true);
  assert.equal(page.calls.purge.length, 1);
  assert.equal(page.calls.logout, 0);
});

test('"too old" is shown only for reauth_required; every other refusal shows the server\'s own words', async () => {
  const cases = [
    [403, { error: 'reauth_required', message: 'x' }, /sign-in is too old/],
    [403, { error: 'Account has been blocked. Contact support.' }, /^Account has been blocked/],
    [500, { error: 'account_not_deleted', message: 'Your photos and files were deleted, but your account was not. Please try again.' }, /^Your photos and files were deleted, but/],
    [0, undefined, /may or may not be deleted/],
    [503, { error: '<!DOCTYPE html><html><body>Error 1102 Worker exceeded resource limits</body></html>' }, /^There was no clear answer from Ride/]
  ];
  for (const [status, body, expected] of cases) {
    const page = await openPage({ local: makeStore(justSignedIn()), request: refuse(status, body) });
    page.type('DELETE');
    await page.press();
    assert.match(page.status(), expected);
    assert.equal(page.button.disabled, false, 'can try again');
  }
});

test('the sign-in note falls back to sessionStorage and is read back after the sign-in', async () => {
  const session = makeStore();
  const first = await openPage({ local: null, session });
  first.type('DELETE');
  await first.press();
  assert.equal(first.calls.logout, 1);
  const second = await openPage({ local: null, session, request: () => ({ success: true, account_deleted: true }) });
  assert.match(second.status(), /Signed in as alice@example\.test/);
  second.type('DELETE');
  await second.press();
  assert.equal(second.calls.logout, 0, 'no second round of signing in');
  assert.match(second.status(), /^Done\./);
});

test('with no storage at all the person is sent to support and is not signed out', async () => {
  const page = await openPage({ local: null, session: null });
  page.type('DELETE');
  await page.press();
  assert.equal(page.calls.logout, 0);
  assert.match(page.status(), /email support@incitat\.io/);
});
