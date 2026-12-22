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

/** Restart with no signal, by each address a rider may use, and return the builds the page's files are from. */
async function openOffline(page, site) {
  Object.assign(site, { down: true, cutAfter: Infinity });
  let builds;
  for (const path of ['/', '/?openTrip=t1']) {
    await page.goto(site.url + path);
    await expect(page.locator('#offlineBar')).toContainText('read-only');
    await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
    await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
    builds = await page.evaluate(async () => {
      const files = [...document.querySelectorAll('script[src*="?v="], link[href*="?v="]')].map(el => el.src || el.href);
      const texts = await Promise.all(files.map(url => window.fetch(url).then(r => r.text())));
      return [...new Set([document.documentElement.outerHTML, ...texts].map(text => /file of (\w+)/.exec(text)?.[1]))];
    });
  }
  return builds;
}

async function signalBack(page, site) {
  Object.assign(site, { down: false, libraryDown: false });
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
