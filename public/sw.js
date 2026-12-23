/**
 * Ride Service Worker — build-aware caching with seamless updates
 *
 *   App shell (HTML/CSS/JS/icons) → network first, saved copy when there is no signal
 *   Map library (pinned, unpkg)   → saved copy first
 *   API requests, routing         → network only (never cached)
 *   Owned Australia map tiles     → stale-while-revalidate (bounded cache)
 *   External map tiles            → browser HTTP cache (provider rules)
 *
 * The app for offline use is kept as one whole set of files from one build, in its own cache. A new
 * set is downloaded beside the old one and marked last. Only a marked, complete set is served, and only
 * then are older ones removed: a lost signal or a stopped worker leaves the old set in use, and files of
 * two builds never mix.
 *
 * At activation, on page loads and every 2 minutes the saved build is compared with /api/_build. A new
 * build is saved first; then a 'ride:update' message lets open pages of an older build reload.
 */

const VERSION = 20;
const SET_PREFIX = `ride-v${VERSION}-set-`; // one whole app, one build
const PAGES_CACHE = `ride-v${VERSION}-pages`; // shared trip pages and files of a build that is not saved yet
const SET_MARK = '/__ride-set'; // written last; says which build the set is
const TILES_CACHE = 'ride-owned-tiles-v1';
const MAX_CACHED_TILES = 800;
const CHECK_EVERY = 2 * 60 * 1000;

const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/css/app.css',
  '/css/route-components.css',
  '/css/global.css',
  '/css/ride-mode.css',
  '/css/itinerary.css',
  '/css/saved-places.css',
  '/css/live.css',
  '/js/api.js',
  '/js/save-guard.js',
  '/js/app-core.js',
  '/js/auth-controller.js',
  '/js/trip-controller.js',
  '/js/waypoint-controller.js',
  '/js/journal-controller.js',
  '/js/ride-controller.js',
  '/js/ride-recorder.js',
  '/js/ride-navigation.js',
  '/js/ride-ride-ui.js',
  '/js/ride-session.js',
  '/js/insights-hook.js',
  '/js/index-boot.js',
  '/insights.js',
  '/js/utils.js',
  '/js/storage.js',
  '/js/trip.js',
  '/js/itinerary.js',
  '/js/itinerary-ui.js',
  '/js/saved-places-ui.js',
  '/js/live-ui.js',
  '/js/devices-ui.js',
  '/js/basemaps.js',
  '/js/map.js',
  '/js/track-day.js',
  '/js/map-ride.js',
  '/js/ui.js',
  '/js/ui-renderers.js',
  '/js/trip-details.js',
  '/js/route-editor.js',
  '/js/route-selector.js',
  '/js/route-alternatives.js',
  '/js/ui-place-search.js',
  '/js/export-import.js',
  '/js/share-patch.js',
  '/js/share.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon.svg'
];

const EXTERNAL_ASSETS = [
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js',
  'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.css',
  'https://unpkg.com/leaflet-routing-machine@3.2.12/dist/leaflet-routing-machine.min.js'
];

/* ── The saved app ───────────────────────────────────────────────────── */
const versionOf = name => Number(/^ride-v(\d+)(?!\d)/.exec(name)?.[1] ?? NaN);
const isHome = pathname => pathname === '/' || pathname === '/index.html';
const isHtml = response => /^text\/html/i.test(response.headers.get('Content-Type') || '');
const from = (cacheName, request, options) => caches.match(request, { ...options, cacheName }); // never creates the cache

async function fetchBuildId() {
  try {
    const res = await fetch('/api/_build', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    return data.build || null;
  } catch {
    return null;
  }
}

/** A plain copy. A browser refuses a redirected response as a page, and /index.html redirects to / on the live site. */
async function plainCopy(response) {
  const headers = new Headers(response.headers);
  headers.delete('Content-Encoding');
  headers.delete('Content-Length');
  return new Response(await response.blob(), { status: 200, headers });
}

async function downloadAppFile(path) {
  const response = await fetch(new Request(path, { cache: 'reload' }));
  const page = isHome(path);
  if (response.status !== 200 || (response.redirected && !page) || isHtml(response) !== page) throw new Error(`Not saved: ${path}`);
  return response.redirected ? plainCopy(response) : response;
}

async function downloadLibrary(url) {
  // Asked with CORS, so the answer can be checked: an opaque one could be an error page.
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (response.status !== 200 || response.redirected || isHtml(response)) throw new Error(`Not saved: ${url}`);
  return response;
}

async function savedLibrary(url) {
  const held = await caches.match(url);
  return held?.status === 200 ? held : undefined;
}

/** Every complete set of this worker's version, or null. The newest wins. */
async function currentSet() {
  const names = (await caches.keys()).filter(name => name.startsWith(SET_PREFIX));
  const marks = await Promise.all(names.map(async name => {
    const mark = await from(name, SET_MARK);
    return mark ? { name, ...await mark.json() } : null;
  }));
  for (const set of marks.filter(Boolean).sort((a, b) => b.at - a.at)) {
    const saved = new Set((await (await caches.open(set.name)).keys()).map(request => request.url));
    if ([...STATIC_ASSETS, ...EXTERNAL_ASSETS].every(url => saved.has(new URL(url, self.location.origin).href))) return set;
  }
  return null;
}

/** What to serve with no signal: the current set, else the newest older version still here. Never a newer worker's. */
async function servedSet() {
  const current = await currentSet();
  if (current) return current;
  const older = (await caches.keys()).filter(name => versionOf(name) < VERSION && !name.endsWith('-pages'));
  const sets = await Promise.all(older.map(async name => {
    const mark = await from(name, SET_MARK);
    const usable = await from(name, '/index.html') || await from(name, '/');
    return usable ? { name, at: 0, ...(mark ? await mark.json() : {}) } : null;
  }));
  return sets.filter(Boolean).sort((a, b) => versionOf(b.name) - versionOf(a.name) || b.at - a.at)[0] || null;
}

const stampIn = async page => /\.js\?v=([^"'&]+)/.exec(await page.clone().text())?.[1] ?? null;

/** Download the whole app into a new cache. Nothing in use is touched; a failure removes the part copy. */
async function downloadSet() {
  // During a deploy the build number and the files can change at different moments. One page is enough to see
  // it, so nothing else is downloaded until they agree.
  const build = await fetchBuildId();
  const index = await downloadAppFile('/index.html');
  const stamp = await stampIn(index);
  if (!build || stamp !== build) throw Object.assign(new Error('The build and its files do not match yet'), { deploying: true });
  const at = Date.now();
  const name = `${SET_PREFIX}${at}`;
  const cache = await caches.open(name);
  try {
    // The libraries come first: they never change, so a held copy is as good as a new one.
    for (const url of EXTERNAL_ASSETS) await cache.put(url, await savedLibrary(url) || await downloadLibrary(url));
    await cache.put('/index.html', index);
    await Promise.all(STATIC_ASSETS.filter(path => !isHome(path)).map(async path => cache.put(path, await downloadAppFile(path))));
    // A deploy during the download could mix two builds, so the page and the number are asked again at the end.
    const home = await downloadAppFile('/');
    if (await stampIn(home) !== build || await fetchBuildId() !== build) throw new Error('The build changed during the download');
    await cache.put('/', home);
    await cache.put(SET_MARK, new Response(JSON.stringify({ build, stamp, at })));
    return name;
  } catch (error) {
    await caches.delete(name);
    throw error;
  }
}

/** Remove what the given complete set replaces. Never a newer version's cache, nor a download that may still be running. */
async function removeOlder(set) {
  await Promise.all((await caches.keys()).map(async name => {
    const version = versionOf(name);
    if (!(version <= VERSION) || name === set.name || name === PAGES_CACHE) return;
    if (version === VERSION && name.startsWith(SET_PREFIX) && !await from(name, SET_MARK) &&
        Date.now() - Number(name.slice(SET_PREFIX.length)) < 10 * 60 * 1000) return;
    await caches.delete(name);
  }));
}

let updating = null;
let failures = 0;
let retryAt = 0;
let known = null; // the current set, remembered so page loads need not look it up for each file

function checkForUpdate() {
  updating ??= update().catch(() => undefined).finally(() => { updating = null; });
  return updating;
}

async function update() {
  const remoteBuild = await fetchBuildId();
  if (!remoteBuild) return;
  const before = await currentSet();
  if (before?.build === remoteBuild) return removeOlder(before);
  if (Date.now() < retryAt) return;
  let name;
  try {
    name = await downloadSet();
    failures = 0;
  } catch (error) {
    // The saved app stays. A deploy settles soon and asking costs one page: look again at the next check.
    if (error.deploying) { retryAt = Date.now() + CHECK_EVERY / 2; return; }
    // After three failures wait, so a broken file does not eat mobile data.
    if (++failures >= 3) retryAt = Date.now() + 30 * 60 * 1000;
    return;
  }
  const after = await currentSet();
  known = null;
  if (after?.name !== name) return; // removed meanwhile (an older worker cleans up everything it does not know): try again later
  await removeOlder(after);
  if (!before) return;
  await caches.delete(PAGES_CACHE); // those pages leaned on the set just replaced
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach(c => c.postMessage({ type: 'ride:update', build: after.build }));
}

/* ── Install and activate ────────────────────────────────────────────── */
self.addEventListener('install', (event) => {
  event.waitUntil(downloadSet());
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await self.clients.claim();
    // The previous worker may have removed the new set while it was downloading. Without a whole set nothing
    // is deleted: the older app stays and is served, and every page load tries again.
    const set = await currentSet();
    if (set) await removeOlder(set);
    // Pages wait for activation, so a slow download is not waited for longer than this.
    else await Promise.race([checkForUpdate(), new Promise(resolve => { setTimeout(resolve, 10000); })]);
  })());
});

setInterval(() => checkForUpdate(), CHECK_EVERY);

/* ── Serving the app ─────────────────────────────────────────────────── */

/** Keep what the saved set does not have: shared trip pages, their own files, and files of another build under their exact address. */
async function keep(request, response) {
  const url = new URL(request.url);
  if (request.mode === 'navigate' && isHome(url.pathname)) return;
  known ??= currentSet();
  const set = await known;
  const stamp = url.searchParams.get('v');
  if (set && STATIC_ASSETS.includes(url.pathname) && (!stamp || stamp === set.stamp)) return;
  await (await caches.open(PAGES_CACHE)).put(request, response);
}

/**
 * Sent instead of a script when the signal goes while a newer build's home page is loading: that page cannot
 * start, and the saved app can. It runs only while the page is still being read, so nothing has been typed or
 * opened yet, and keeps the address. One reload only: the note is removed by the next page that loads whole
 * (index-boot.js). Without storage for the note there is no reload.
 */
const OPEN_SAVED_APP = `(function () {
  window.ridePageIncomplete = true;
  try {
    if (document.readyState !== 'loading' || sessionStorage.getItem('ride_reloaded')) return;
    sessionStorage.setItem('ride_reloaded', '1');
    if (!sessionStorage.getItem('ride_reloaded')) return;
  } catch (e) { return; }
  window.stop();
  location.reload();
})();`;

/** No signal, and the page is from another build than the saved app. */
async function otherBuildAnswer(request, set, clientId) {
  const client = clientId && await self.clients.get(clientId);
  if (!client) return undefined;
  const { pathname } = new URL(request.url);
  if (isHome(new URL(client.url).pathname)) {
    // Never the other build's script: the whole saved app instead, when there is one.
    if (request.destination === 'script') {
      return await currentSet() ? new Response(OPEN_SAVED_APP, { headers: { 'Content-Type': 'text/javascript' } }) : undefined;
    }
    if (request.destination !== 'style') return undefined;
  }
  // A shared trip page has no saved app to fall back to. Its earlier files let it start and say what is wrong.
  return await from(PAGES_CACHE, request, { ignoreSearch: true }) || from(set.name, pathname);
}

async function savedAnswer(request, clientId) {
  const url = new URL(request.url);
  const isPage = request.mode === 'navigate';
  if (!(isPage && isHome(url.pathname))) {
    const exact = await from(PAGES_CACHE, request);
    if (exact) return exact.redirected ? plainCopy(exact) : exact;
  }
  const set = await servedSet();
  if (!set) return undefined;
  if (isPage) {
    const page = (!set.build && await from(set.name, request)) || await from(set.name, '/index.html') || await from(set.name, '/');
    return page?.redirected ? plainCopy(page) : page;
  }
  // Caches made before version 20 have no mark. Their exact address comes first, then the unversioned file.
  if (!set.build) return await from(set.name, request) || from(set.name, request, { ignoreSearch: true });
  const stamp = url.searchParams.get('v');
  return !stamp || stamp === set.stamp ? from(set.name, url.pathname) : otherBuildAnswer(request, set, clientId);
}

async function libraryAnswer(request) {
  const held = await savedLibrary(request.url);
  if (held) return held;
  let response;
  try {
    response = await downloadLibrary(request.url);
  } catch {
    return fetch(request);
  }
  // Put back, so the next start with no signal has it.
  await caches.open(PAGES_CACHE).then(cache => cache.put(request.url, response.clone())).catch(() => undefined);
  return response;
}

/* ── Fetch ───────────────────────────────────────────────────────────── */
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Non-GET → pass through
  if (request.method !== 'GET') return;

  // ── API: network only ──
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(request));
    return;
  }

  // ── Map library: only the pinned addresses ──
  if (EXTERNAL_ASSETS.includes(url.href)) {
    event.respondWith(libraryAnswer(request));
    return;
  }

  // ── App shell: network first, saved copy when that fails ──
  const isAppShell = url.origin === self.location.origin && (
    isHome(url.pathname) ||
    url.pathname === '/manifest.json' ||
    url.pathname.startsWith('/css/') ||
    url.pathname.startsWith('/js/') ||
    url.pathname.startsWith('/icons/')
  );

  const isNavigation = url.origin === self.location.origin && request.mode === 'navigate';
  if (isAppShell || isNavigation) {
    event.respondWith(
      fetch(request).then((response) => {
        if (response && response.status === 200) event.waitUntil(keep(request, response.clone()).catch(() => undefined));
        if (isNavigation) event.waitUntil(checkForUpdate());
        return response;
      }).catch(async () => await savedAnswer(request, event.clientId) || Response.error())
    );
    return;
  }

  // ── Owned raster tiles: stale-while-revalidate, never cache error/login HTML ──
  if (url.origin === 'https://maps.incitat.io' &&
      /^\/styles\/ride-australia(?:-labels)?\/\d+\/\d+\/\d+\.png$/.test(url.pathname)) {
    const result = caches.open(TILES_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const network = fetch(request).then(async (res) => {
        if (res.ok && !res.redirected && /^image\/png(?:;|$)/i.test(res.headers.get('Content-Type') || '')) {
          try {
            await cache.put(request, res.clone());
            const keys = await cache.keys();
            await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_CACHED_TILES)).map(key => cache.delete(key)));
          } catch {
            // Quota or cache failures must not hide a successful live tile.
          }
        }
        return res;
      }).catch(() => cached || Response.error());
      return { cached, network };
    });
    event.waitUntil(result.then(({ network }) => network).then(() => undefined));
    event.respondWith(result.then(({ cached, network }) => cached || network));
    return;
  }

  // Public OSM allows normal interactive viewing and browser HTTP caching,
  // not application-managed offline downloads. Do not intercept these hosts.
  if (url.hostname === 'tile.openstreetmap.org' ||
      url.hostname.endsWith('.tile.openstreetmap.org') ||
      url.hostname === 'basemaps.cartocdn.com' ||
      url.hostname.endsWith('.basemaps.cartocdn.com') ||
      url.hostname.endsWith('.arcgisonline.com')) {
    return;
  }

  // ── OSRM routing: network only ──
  if (url.hostname.includes('router.project-osrm.org') ||
      url.hostname.includes('maps.incitat.io')) {
    event.respondWith(fetch(request));
    return;
  }

  // ── Everything else: cache first ──
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (!response || response.status !== 200 || response.type !== 'basic') {
          return response;
        }
        const copy = response.clone();
        event.waitUntil(caches.open(PAGES_CACHE).then(c => c.put(request, copy)).catch(() => undefined));
        return response;
      });
    })
  );
});
