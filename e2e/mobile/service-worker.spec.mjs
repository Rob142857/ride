import { test as base, expect } from '@playwright/test';
import { startLiveServer } from './live-server.mjs';

// The real service worker, in a real browser: whatever goes wrong during an update, the app opens with no signal,
// with its map and trip, and from the files of one build.

const test = base.extend({
  site: async ({}, use) => { const site = await startLiveServer(); await use(site); await site.stop(); },
});
test.use({ serviceWorkers: 'allow' });
test.describe.configure({ timeout: 90_000 });

// An update may reload the page at any moment; the next look answers then.
const look = (page, fn) => page.evaluate(fn).catch(() => null);
const cacheNames = async page => await look(page, () => window.caches.keys()) || ['(page reloading)'];
/** The builds of every saved app. */
const savedBuilds = page => look(page, async () => {
  const found = [];
  for (const cacheName of await window.caches.keys()) {
    const file = await window.caches.match('/js/app-core.js', { cacheName });
    if (file) found.push(/file of (\w+)/.exec(await file.text())[1]);
  }
  return found;
});
const libraryCopies = page => page.evaluate(async () => {
  let count = 0;
  for (const name of await window.caches.keys()) count += (await (await window.caches.open(name)).keys()).filter(r => /\/dist\/leaflet/.test(r.url)).length;
  return count;
});
/** Is a complete v19 app saved? */
const v19Saved = page => page.evaluate(async () => (await window.caches.has('ride-v19')) && (await (await window.caches.open('ride-v19')).keys()).length > 50);

async function openOnline(page, site) {
  await page.addInitScript(() => { localStorage.setItem('ride_landing_seen', '1'); localStorage.setItem('ride_waypoints_help_seen', '1'); });
  await page.goto(`${site.url}/?openTrip=t1`);
  await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
  await page.evaluate(() => window.navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!window.navigator.serviceWorker.controller)).toBe(true);
  await expect.poll(() => libraryCopies(page)).toBeGreaterThanOrEqual(4);
  await expect.poll(() => page.evaluate(() => !!localStorage.getItem('ride_offline_copy_v1'))).toBe(true);
}

/** The builds the open page's files are from. */
const pageBuilds = page => page.evaluate(async () => {
  const files = [...document.querySelectorAll('script[src*="?v="], link[href*="?v="]')].map(el => el.src || el.href);
  const texts = await Promise.all(files.map(url => window.fetch(url).then(r => r.text())));
  return [...new Set([document.documentElement.outerHTML, ...texts].map(text => /file of (\w+)/.exec(text)?.[1]))];
});

/** Restart with no signal, by each address a rider may use, and return the builds the page's files are from. */
async function openOffline(page, site) {
  Object.assign(site, { down: true, cutAfter: Infinity, cutPageAfter: Infinity });
  let builds;
  for (const path of ['/', '/?openTrip=t1']) {
    await page.goto(site.url + path);
    await expect(page.locator('#offlineBar')).toContainText('read-only');
    await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
    await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
    builds = await pageBuilds(page);
  }
  return builds;
}

async function signalBack(page, site) {
  Object.assign(site, { down: false, libraryDown: false, cutPageAfter: Infinity });
  await page.goto(`${site.url}/?openTrip=t1`);
}

/** The new worker takes over from version 19. */
async function newWorker(page, site, change = {}) {
  Object.assign(site, { worker: 'new', build: 'b2' }, change);
  await page.evaluate(() => {
    window.tookOver = new Promise(resolve => { window.navigator.serviceWorker.addEventListener('controllerchange', () => resolve(true), { once: true }); });
    window.navigator.serviceWorker.getRegistration().then(reg => reg.update()).catch(() => undefined);
  });
}

test('version 19 to this version: the new app is complete before the old one goes', async ({ page, site }) => {
  site.worker = 'v19';
  await openOnline(page, site);
  await newWorker(page, site);
  await page.evaluate(() => window.tookOver);
  await expect.poll(() => savedBuilds(page)).toEqual(['b2']);
  expect(await openOffline(page, site)).toEqual(['b2']);
});

test('signal lost while version 19 is being replaced: version 19 still opens', async ({ page, site }) => {
  site.worker = 'v19';
  await openOnline(page, site);
  await newWorker(page, site, { cutAfter: 10 });
  await expect.poll(() => site.down).toBe(true);
  await page.goto(site.url); // version 19 cannot open /?openTrip= with no signal, so only the plain address here
  await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
  await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
});

test('signal lost in the middle of an update: the old build opens whole, and the update finishes later', async ({ page, site }) => {
  site.poll = 1000;
  await openOnline(page, site);
  Object.assign(site, { build: 'b2', cutAfter: 10 });
  await expect.poll(() => site.down, { timeout: 15_000 }).toBe(true);
  expect(await openOffline(page, site)).toEqual(['b1']);
  await signalBack(page, site);
  await expect.poll(() => savedBuilds(page), { timeout: 30_000 }).toEqual(['b2']);
  expect(await openOffline(page, site)).toEqual(['b2']);
});

test('the map library host is down during an update: the library already saved is kept', async ({ page, site }) => {
  site.poll = 1000;
  await openOnline(page, site);
  const updated = page.waitForEvent('load', { timeout: 20_000 }); // open pages of the old build reload when the new one is saved
  Object.assign(site, { build: 'b2', libraryDown: true });
  await updated;
  expect(await openOffline(page, site)).toEqual(['b2']);
});

test('a library that went missing is stored again with the next signal', async ({ page, site }) => {
  await openOnline(page, site);
  await page.evaluate(async () => {
    for (const name of await window.caches.keys()) {
      const cache = await window.caches.open(name);
      for (const request of await cache.keys()) if (/\/dist\/leaflet/.test(request.url)) await cache.delete(request);
    }
  });
  await signalBack(page, site);
  await expect.poll(() => libraryCopies(page)).toBeGreaterThanOrEqual(4);
  expect(await openOffline(page, site)).toEqual(['b1']);
});

test('version 19 deletes the new app while it is being installed: it is downloaded again', async ({ page, site }) => {
  Object.assign(site, { worker: 'v19', poll: 1000 });
  await openOnline(page, site);
  await page.waitForTimeout(1500); // version 19 must know build b1 before it can see a change
  await newWorker(page, site, { workerDelay: 3000 }); // its next check comes in the middle of the download
  await page.waitForEvent('load', { timeout: 30_000 }).catch(() => undefined); // version 19 reloads the page
  site.workerDelay = 0;
  await page.waitForTimeout(6000); // both workers are done
  await expect.poll(() => savedBuilds(page), { timeout: 30_000 }).toEqual(['b2']);
  expect(await openOffline(page, site)).toEqual(['b2']);
});

test('the new app is deleted during install and cannot be downloaded again: version 19 stays and is served', async ({ page, site }) => {
  site.worker = 'v19';
  await openOnline(page, site);
  await newWorker(page, site, { workerDelay: 1500, buildAnswers: 2 }); // enough for the install, not for a second download
  await expect.poll(async () => (await cacheNames(page)).some(name => name.startsWith('ride-v2'))).toBe(true);
  await page.evaluate(async () => { for (const name of await window.caches.keys()) if (name.startsWith('ride-v2')) await window.caches.delete(name); });
  await page.evaluate(() => window.tookOver);
  site.buildAnswers = 0;
  expect(await v19Saved(page)).toBe(true);
  expect(await openOffline(page, site)).toEqual(['b1']);
});

test('a newer version’s app is never deleted', async ({ page, site }) => {
  site.worker = 'v19';
  await openOnline(page, site);
  await page.evaluate(async () => { await (await window.caches.open('ride-v99-set-1')).put('/x', new window.Response('newer')); });
  await newWorker(page, site);
  await page.evaluate(() => window.tookOver);
  await expect.poll(async () => (await cacheNames(page)).includes('ride-v19')).toBe(false);
  expect(await cacheNames(page)).toContain('ride-v99-set-1');
});

// The page of a newer build arrives, then the signal goes before all its files do.
for (const files of [0, 3, 8, 20, 40]) {
  test(`signal lost after ${files} files of a newer build’s page: the saved app opens by itself, once`, async ({ page, site }) => {
    await openOnline(page, site);
    Object.assign(site, { build: 'b2', cutPageAfter: files, pages: 0 });
    await page.goto(`${site.url}/?openTrip=t1`).catch(() => undefined); // the page may be replaced while it loads
    await expect(page.locator('#offlineBar')).toContainText('read-only');
    await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
    await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
    expect(await pageBuilds(page)).toEqual(['b1']);
    await page.waitForTimeout(1500);
    expect(site.pages).toBe(2);
    expect(new URL(page.url()).search).toBe('?openTrip=t1');
    await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem('ride_reloaded'))).toBeNull();
    await signalBack(page, site);
    await expect.poll(() => savedBuilds(page), { timeout: 30_000 }).toEqual(['b2']);
  });
}

test('the signal keeps going in and out while a newer build’s page loads: one automatic reload, no loop', async ({ page, site }) => {
  await openOnline(page, site);
  Object.assign(site, { build: 'b2', cutPageAfter: 3, flapping: true, pages: 0 });
  await page.goto(site.url).catch(() => undefined);
  await expect.poll(() => site.pages).toBe(2);
  await page.waitForTimeout(3000);
  expect(site.pages).toBe(2);
  site.flapping = false;
  expect(await openOffline(page, site)).toEqual(['b1']);
});

test('no automatic reload when there is no whole saved app to open', async ({ page, site }) => {
  await openOnline(page, site);
  await page.evaluate(async () => { for (const name of await window.caches.keys()) if (name.includes('-set-')) await (await window.caches.open(name)).delete('/js/map.js'); });
  Object.assign(site, { build: 'b2', cutPageAfter: 3, pages: 0 });
  await page.goto(site.url).catch(() => undefined);
  await page.waitForTimeout(2000);
  expect(site.pages).toBe(1);
});

for (const files of [0, 3]) {
  test(`signal lost after ${files} files of a newer build’s shared trip page: it starts, says so and never reloads`, async ({ page, site }) => {
    await openOnline(page, site);
    await page.goto(`${site.url}/abc123`);
    await expect(page.locator('#loading')).toBeHidden();
    await page.waitForTimeout(500); // its files are being kept
    Object.assign(site, { build: 'b2', cutPageAfter: files, pages: 0 });
    await page.goto(`${site.url}/abc123`);
    await expect(page.locator('#error')).toBeVisible();
    await page.waitForTimeout(1500);
    expect(site.pages).toBe(1);
  });
}

test('the build number changes before the files do: nothing is saved until they agree, then the new build is', async ({ page, site }) => {
  site.poll = 1000;
  await openOnline(page, site);
  await page.waitForTimeout(1500); // nothing of the first start is still being downloaded
  Object.assign(site, { build: 'b2', files: 'b1', workerFiles: 0 });
  await page.waitForTimeout(6000);
  expect.soft(await savedBuilds(page)).toEqual(['b1']);
  expect.soft(site.workerFiles).toBeGreaterThan(1); // it does look again
  expect.soft(site.workerFiles).toBeLessThan(20); // two requests a look (/index.html leads to /), never the whole app
  site.files = null;
  await expect.poll(() => savedBuilds(page), { timeout: 20_000 }).toEqual(['b2']);
  expect(await openOffline(page, site)).toEqual(['b2']);
});
