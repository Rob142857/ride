import process from 'node:process';
import { test, expect, openTrip, showView, TRIP } from './fixtures.mjs';

// No signal: the open trip stays on screen, and a restart shows the last opened trip read-only.
// The long route is as big as a real 4,700 km trip, held three times by the page. Invented data only.

const shot = (page, name) => process.env.RIDE_SHOTS ? page.screenshot({ path: `${process.env.RIDE_SHOTS}/${name}.png` }) : null;
const dropConnection = page => page.route('**/api/**', route => route.abort('internetdisconnected'));

function longRoute(points = 63_000, zigzag = 0) {
  const [a, b] = [TRIP.waypoints[0], TRIP.waypoints.at(-1)];
  const coordinates = Array.from({ length: points }, (_, i) => {
    const f = i / (points - 1), bend = Math.sin(f * Math.PI * 9) * 0.05 + (i % 2) * zigzag;
    return { lng: +(a.lng + (b.lng - a.lng) * f + bend).toFixed(5), lat: +(a.lat + (b.lat - a.lat) * f + bend).toFixed(5) };
  });
  return { coordinates, distance: 4_741_000, duration: 223_200, steps: [{ index: 0, text: 'Go' }] };
}

// Too big even when packed. The wobble stays under a screen pixel: a big one at every point overflows Leaflet's
// line simplifier, and then the trip does not open at all.
const TOO_BIG = [220_000, 0.0004];

test.beforeEach(({ apiState }) => {
  const route = longRoute();
  Object.assign(apiState.trip, { route, alternative_routes: [route], active_route_index: 0 });
});

test('a dropped connection keeps the open trip on screen', async ({ page }) => {
  await openTrip(page);
  await dropConnection(page);
  await page.evaluate(() => window.App.checkAuth());
  await expect(page.locator('#offlineBar')).toContainText('No connection');
  await expect(page.locator('#tripTitle')).toHaveText(TRIP.name);
  await expect(page.locator('#authGate')).toBeHidden();
  await shot(page, `${test.info().project.name}-connection-dropped`);
});

test('a trip too big for the phone says so and still opens normally', async ({ page, apiState }) => {
  const route = longRoute(...TOO_BIG);
  Object.assign(apiState.trip, { route, alternative_routes: [] });
  await openTrip(page);
  await expect(page.getByText("This trip isn't saved for offline")).toBeVisible();
  await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
  await expect(page.locator('#tripTitle')).toHaveText(TRIP.name);
  expect(await page.evaluate(() => window.localStorage.getItem('ride_offline_copy_v1'))).toBeNull();
});

test('a phone with nearly full storage says so, and keeps no half copy', async ({ page }) => {
  await page.addInitScript(() => { for (let i = 0, size = 1_000_000; size > 1000; i++) { try { localStorage.setItem(`filler${i}`, 'x'.repeat(size)); } catch { size = Math.floor(size / 2); } } });
  await openTrip(page);
  await expect(page.getByText("This trip isn't saved for offline")).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem('ride_offline_copy_v1'))).toBeNull();
});

test('a very long trip opens read-only after a restart with no signal, then fully when it is back, and is never sent to the server', async ({ page, apiCalls }) => {
  await openTrip(page);
  const online = await page.evaluate(() => window.App.currentTrip.route.coordinates.length);
  await dropConnection(page);
  await page.goto('/');
  await expect(page.locator('#offlineBar')).toContainText('read-only');
  await expect(page.locator('#tripTitle')).toHaveText(TRIP.name);
  await expect(page.locator('#authGate')).toBeHidden();
  expect(await page.evaluate(() => [window.App.currentTrip.route.coordinates.length, window.App.currentTrip.waypoints.length, window.App.ensureEditable()])).toEqual([online, TRIP.waypoints.length, false]);
  await expect(page.locator('#map path.leaflet-interactive').first()).toBeAttached();
  await shot(page, `${test.info().project.name}-restart-no-signal`);

  await page.unroute('**/api/**');
  await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
  await expect(page.locator('#offlineBar.show')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.App._offlineReadOnly)).toBeFalsy();
  expect(apiCalls.filter(call => call.method !== 'GET')).toEqual([]);
});

// --- UI batch 4: one message, never two; both notices readable together; nothing covered. ---

const goOffline = page => page.evaluate(() => {
  Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
  window.dispatchEvent(new window.Event('offline'));
});
const settled = page => page.waitForTimeout(700); // longer than the bottom message's fade-in
const box = (page, selector) => page.locator(selector).boundingBox();

test('losing signal says so once, at the top, and warns about the map picture', async ({ page }) => {
  await openTrip(page);
  await dropConnection(page);
  await goOffline(page);
  await settled(page);
  await shot(page, `${test.info().project.name}-signal-lost`);
  await expect(page.locator('#offlineBar')).toContainText('No connection');
  await expect(page.locator('#offlineBar')).toContainText('Map pictures may be missing');
  await expect(page.locator('#toast')).toHaveCSS('opacity', '0');
});

test('a restart with no signal says so once, at the top, and warns about the map picture', async ({ page }) => {
  await openTrip(page);
  await dropConnection(page);
  await page.goto('/');
  await expect(page.locator('#offlineBar')).toContainText('read-only');
  await settled(page);
  await shot(page, `${test.info().project.name}-restart-one-message`);
  await expect(page.locator('#offlineBar')).toContainText('Map pictures may be missing');
  await expect(page.locator('#toast')).toHaveCSS('opacity', '0');
});

test('the not-saved warning is readable while the connection bar shows, then goes away', async ({ page, apiState }) => {
  Object.assign(apiState.trip, { route: longRoute(...TOO_BIG), alternative_routes: [] });
  await openTrip(page);
  await dropConnection(page);
  await goOffline(page);
  await expect(page.locator('#offlineNote')).toBeVisible();
  const [bar, note] = [await box(page, '#offlineBar'), await box(page, '#offlineNote')];
  expect(note.y).toBeGreaterThanOrEqual(bar.y + bar.height);
  await shot(page, `${test.info().project.name}-both-notices`); // last: a picture can take longer than the note stays
  await expect(page.locator('#offlineNote')).toBeHidden({ timeout: 25_000 });
  await expect(page.locator('#offlineBar')).toBeVisible();
});

test('the offline bar never covers the side menu', async ({ page }) => {
  test.skip(page.viewportSize().width < 768, 'The menu is a drawer over everything on phones.');
  await openTrip(page);
  await dropConnection(page);
  await goOffline(page);
  await settled(page);
  await shot(page, `${test.info().project.name}-side-menu`);
  const [bar, menu] = [await box(page, '#offlineBar'), await box(page, '#sideMenu')];
  expect(bar.x).toBeGreaterThanOrEqual(menu.x + menu.width);
  await page.evaluate(() => document.body.classList.add('sidebar-collapsed'));
  await expect.poll(async () => (await box(page, '#offlineBar')).x).toBeLessThan(20);
});

for (const colorScheme of ['light', 'dark']) {
  test(`the map buttons look like the zoom buttons (${colorScheme} phone theme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openTrip(page);
    await showView(page, 'map');
    await settled(page);
    await shot(page, `${test.info().project.name}-map-buttons-${colorScheme}`);
    const look = selector => page.locator(selector).evaluate(el => { const s = window.getComputedStyle(el); return s.backgroundColor; });
    const zoom = await look('.leaflet-control-zoom-in');
    expect(await look('#locateBtn')).toBe(zoom);
    if (await page.locator('#fullscreenBtn').isVisible()) expect(await look('#fullscreenBtn')).toBe(zoom);
  });
}

test('the not-saved warning waits while a dialog covers it', async ({ page, apiState }) => {
  Object.assign(apiState.trip, { route: longRoute(...TOO_BIG), alternative_routes: [] });
  await openTrip(page);
  await expect(page.locator('#offlineNote')).toBeVisible();
  await page.evaluate(() => window.UI.openModal('settingsModal'));
  await page.waitForTimeout(13_000); // longer than the note's ten seconds
  await expect(page.locator('#offlineNote')).toBeVisible();
  await page.evaluate(() => window.UI.closeModal('settingsModal'));
  await expect(page.locator('#offlineNote')).toBeHidden({ timeout: 25_000 });
});

for (const [width, height] of [[320, 568], [360, 640], [390, 844], [667, 375], [844, 390], [1280, 720]]) {
  test(`the notices cover no heading or button at ${width}x${height}`, async ({ page, apiState }) => {
    Object.assign(apiState.trip, { route: longRoute(...TOO_BIG), alternative_routes: [] });
    await page.setViewportSize({ width, height });
    await openTrip(page);
    await dropConnection(page);
    await goOffline(page);
    await page.evaluate(() => { window.clearInterval(window.App._offlineNoteTimer); }); // keep both notices up
    await expect(page.locator('#offlineNote')).toBeVisible();
    expect((await box(page, '#offlineBar')).height).toBeLessThanOrEqual(56); // two lines at most
    for (const view of ['map', 'waypoints', 'journal', 'itinerary', 'trips']) {
      await showView(page, view);
      await settled(page);
      await shot(page, `${test.info().project.name}-notices-${width}x${height}-${view}`);
      const covered = await page.evaluate(() => {
        const notices = ['offlineBar', 'offlineNote'].map(id => document.getElementById(id).getBoundingClientRect());
        return [...document.querySelectorAll('h1, h2, h3, button, a, input, select, textarea')].filter(el => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height || !el.checkVisibility({ visibilityProperty: true })) return false;
          const seen = document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2)[0];
          return seen && (el === seen || el.contains(seen)) && notices.some(n => r.x < n.right && r.right > n.x && r.y < n.bottom - 1 && r.bottom > n.y + 1);
        }).map(el => el.id || el.textContent.trim().slice(0, 30));
      });
      expect(covered, view).toEqual([]);
    }
  });
}
