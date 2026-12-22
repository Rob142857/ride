import { test, expect, openTrip, showView, horizontalOverflow } from './fixtures.mjs';

// An invented day: 40 minutes driving east, a 12 minute stop, 30 minutes more. No real place or trip.
const START = Date.parse('2026-10-16T22:00:00Z');
const at = (minute, step) => ({ t: new Date(START + minute * 60_000).toISOString(), lat: -33.42, lng: 149.58 + step * 0.015 });
const TRACK = [
  ...Array.from({ length: 41 }, (_, i) => at(i, i)),
  ...Array.from({ length: 31 }, (_, i) => ({ ...at(52 + i, 40 + i), kmh: 104 })),
];

test.beforeEach(({ apiState }) => {
  Object.assign(apiState.trip, { waypoints: [], journal: [] });
  apiState.rideLogs = [{ id: 'log-1', started_at: TRACK[0].t, ended_at: TRACK.at(-1).t, distance_meters: 97400, duration_seconds: 4920, track: TRACK }];
});

/** Taps the drawn line part way along the first drive. */
async function tapLine(page, index = 20) {
  const point = TRACK[index];
  const spot = await page.evaluate(({ lat, lng }) => {
    const p = window.MapManager.map.latLngToContainerPoint([lat, lng]);
    const box = document.getElementById('map').getBoundingClientRect();
    return { x: box.left + p.x, y: box.top + p.y };
  }, point);
  await page.mouse.click(spot.x, spot.y);
}

test('the day shows a summary, and a tap on the line shows time and speed', async ({ page, consoleErrors }, info) => {
  await openTrip(page);
  const card = page.locator('.track-card');
  await expect(card).toContainText('97 km');
  await expect(card).toContainText('1 stop');
  await expect(card).toContainText('Top 104 km/h');
  await tapLine(page);
  await expect(page.locator('.track-popup')).toContainText('9:20');
  await expect(page.locator('.track-popup')).toContainText('About 84 km/h');
  await page.screenshot({ path: info.outputPath('track-day.png') });
  expect(await horizontalOverflow(page)).toBe(0);
  expect(consoleErrors, consoleErrors.join('\n')).toEqual([]);
});

test('a note added at a point is private, keeps its place and shows as a pin', async ({ page, apiState }) => {
  await openTrip(page);
  await expect(page.locator('.track-card')).toBeVisible();
  await tapLine(page);
  await page.getByRole('button', { name: 'Add note here' }).click();
  await expect(page.locator('#notePrivate')).toBeChecked();
  await page.locator('#noteContent').fill('Invented roadside note');
  await page.locator('#noteForm button[type="submit"]').click();
  await expect(page.locator('.track-note-pin')).toHaveCount(1);
  const [post] = apiState.journalPosts;
  expect(post.is_private).toBe(true);
  expect(post.location.lat).toBeCloseTo(TRACK[20].lat, 4);
  expect(post.location.lng).toBeCloseTo(TRACK[20].lng, 4);
});

test('a new note after editing one is a new note, not an overwrite', async ({ page, apiState }) => {
  apiState.trip.journal = [{ id: 'j-1', title: 'First', content: 'Keep me', created_at: TRACK[0].t, is_private: 0, tags: '[]' }];
  await openTrip(page);
  await showView(page, 'journal');
  await page.locator('.journal-entry .journal-title').click();
  await expect(page.locator('#noteTitle')).toHaveValue('First');
  await page.locator('#noteForm button[type="submit"]').click();
  await expect(page.locator('#noteModal')).toBeHidden();
  await page.locator('#addNoteBtn').click();
  await page.locator('#noteTitle').fill('Second');
  await page.locator('#noteForm button[type="submit"]').click();
  await expect(page.locator('.journal-entry')).toHaveCount(2);
  expect(apiState.journalPosts).toHaveLength(1);
  expect(apiState.journalPosts[0].location).toBeUndefined();
});

test('leaving the map keeps the card out of the way of a trip with stops', async ({ page, apiState }) => {
  apiState.trip.waypoints = [{ id: 'wp-1', name: 'Invented stop', lat: -33.42, lng: 149.58, type: 'stop', sort_order: 0, notes: '' }];
  await openTrip(page);
  await expect(page.locator('.track-card')).toHaveCount(0);
});

test('the install banner waits while a day card is showing', async ({ page }) => {
  await openTrip(page);
  await expect(page.locator('.track-card')).toBeVisible();
  const banner = page.locator('#installBanner');
  await banner.evaluate(el => el.classList.remove('hidden'));
  await expect(banner).toBeHidden();
  await page.evaluate(() => window.RideTrackDay.clear(window.MapManager.map));
  await expect(banner).toBeVisible();
});
