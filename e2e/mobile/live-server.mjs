import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { basename, extname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

// A small stand-in for the live site, for tests that need a real service worker or a real session: the page
// stubs in fixtures.mjs cannot answer a worker. Every file says which build it is from. Invented data only.
// RIDE_PUBLIC points it at another copy of public/, to show that a test fails on older code.

const require = createRequire(import.meta.url);
const PUBLIC = process.env.RIDE_PUBLIC || fileURLToPath(new URL('../../public/', import.meta.url));
const OLD_WORKER = fileURLToPath(new URL('./old/sw-v19.js.txt', import.meta.url));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const TRIP = {
  id: 't1', name: 'Invented Loop', created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', is_public: 0, settings: '{}', version: 1, journal: [], attachments: [],
  waypoints: [0, 1, 2].map(i => ({ id: `wp-${i}`, name: `Invented ${i}`, lat: -33.4 + i / 2, lng: 149.5 + i / 2, type: 'stop', sort_order: i, notes: '' })),
  route: { coordinates: Array.from({ length: 400 }, (_, i) => ({ lat: +(-33.4 + i / 400).toFixed(5), lng: +(149.5 + i / 400).toFixed(5) })), distance: 100_000, duration: 5000, steps: [] },
};

export async function startLiveServer() {
  const site = {
    build: 'b1', worker: 'new', poll: 120_000,
    files: null,          // the build of the files, when a deploy has not changed them together with the number
    session: 's1', since: Date.now() - 60_000, logouts: 0,
    oldApi: false,        // /api/auth/me does not name the session
    down: false,          // no signal at all
    libraryDown: false,   // only the map library's host
    cutAfter: Infinity,   // the signal goes after this many files downloaded by the worker
    cutPageAfter: Infinity, // the signal goes after this many files of a page's own (css, js)
    flapping: false,      // the signal is back for each new page, then goes again
    pages: 0, workerFiles: 0, // how many pages and worker downloads were asked for
    workerDelay: 0,       // ms for each file the worker downloads
    buildAnswers: Infinity, // how many more times /api/_build answers
  };
  const servers = [];
  let pageFiles = 0;
  const listen = async handler => {
    const server = http.createServer((req, res) => handler(req, res).catch(() => res.destroy()));
    servers.push(server);
    await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
    return `http://127.0.0.1:${server.address().port}`;
  };
  const library = await listen(async (req, res) => {
    if (site.down || site.libraryDown) return req.socket.destroy();
    const name = basename(req.url);
    const body = await readFile(require.resolve(`${req.url.includes('machine') ? 'leaflet-routing-machine' : 'leaflet'}/dist/${name}`));
    res.writeHead(200, { 'Content-Type': TYPES[extname(name)], 'Access-Control-Allow-Origin': '*' }).end(body);
  });
  site.url = await listen(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');
    const api = pathname.startsWith('/api/');
    // A page's own requests pass through the worker, so its headers do not tell them apart: its files have ?v=.
    const isPage = !api && /text\/html/.test(req.headers.accept || '');
    const pageFile = !api && req.url.includes('?v=');
    const byWorker = !api && !isPage && !pageFile && req.headers['sec-fetch-dest'] === 'empty';
    if (byWorker) site.workerFiles++;
    if (byWorker && --site.cutAfter < 0) site.down = true;
    if (isPage) {
      site.pages++;
      if (site.flapping) { site.down = false; pageFiles = 0; }
    }
    if (pageFile && pageFiles++ >= site.cutPageAfter) site.down = true;
    if (site.down) return req.socket.destroy();
    const json = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (pathname === '/api/_build') return --site.buildAnswers < 0 ? json(503, {}) : json(200, { build: site.build });
    if (pathname === '/api/auth/logout') { site.session = null; site.logouts++; return json(200, { success: true }); }
    if (pathname === '/api/s/abc123') return json(200, { trip: { ...TRIP, short_code: 'abc123', share: {} } });
    if (api && !site.session) return json(401, { error: 'Not signed in' });
    if (pathname === '/api/auth/me') return json(200, { user: { id: 'u1', name: 'Test Rider', email: 'rider@example.invalid' }, ...(site.oldApi ? {} : { session: site.session, since: site.since }) });
    if (pathname === '/api/trips') return json(200, { trips: [{ ...TRIP, route: undefined, waypoints: undefined, waypoint_count: 3 }] });
    if (pathname === '/api/trips/t1') return json(200, { trip: TRIP });
    if (api) return json(200, { ok: true, logs: [], places: [], devices: [] });
    if (pathname === '/index.html') return res.writeHead(307, { Location: '/' }).end(); // as on the live site
    const file = { '/': '/index.html', '/abc123': '/trip.html' }[pathname] || pathname;
    const build = site.files || site.build;
    if (byWorker && site.workerDelay) await wait(site.workerDelay);
    let body = await readFile(file === '/sw.js' && site.worker === 'v19' ? OLD_WORKER : join(PUBLIC, file)).catch(() => null);
    if (!body) return res.writeHead(404).end();
    if (['.js', '.css', '.html'].includes(extname(file))) {
      body = body.toString().replaceAll('https://unpkg.com', library).replace(/\?v=[\dT-]+/g, `?v=${build}`)
        .replace(/https:\/\/fonts\.g[^"]*/g, '').replaceAll('2 * 60 * 1000', String(site.poll));
      if (extname(file) === '.html') body = body.replace('</body>', `<!-- file of ${build} --></body>`);
      else if (file !== '/sw.js') body += `\n/* file of ${build} */`;
    }
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' }).end(body);
  });
  site.stop = () => Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); })));
  return site;
}
