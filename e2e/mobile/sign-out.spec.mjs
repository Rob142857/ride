import { test as base, expect } from '@playwright/test';
import { startLiveServer } from './live-server.mjs';

// Signing out with no signal: the session cookie cannot be ended then, so the sign-out must be finished later.

const test = base.extend({
  site: async ({}, use) => { const site = await startLiveServer(); await use(site); await site.stop(); },
});

const pending = page => page.evaluate(() => localStorage.getItem('ride_sign_out_pending'));

async function signOutWithNoSignal(page, site) {
  await page.addInitScript(() => { localStorage.setItem('ride_landing_seen', '1'); localStorage.setItem('ride_waypoints_help_seen', '1'); });
  await page.goto(`${site.url}/?openTrip=t1`);
  await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
  site.down = true;
  await page.locator('#userBtn').click();
  await page.locator('#logoutBtn').click();
  await expect(page.locator('#authGate')).toBeVisible();
  expect(site.session).toBe('s1'); // the server has not heard of it
}

test('it stays signed out when the signal returns, and the server session is ended', async ({ page, site }) => {
  await signOutWithNoSignal(page, site);
  await expect.soft(page.locator('#toast')).toContainText('finishes when you are back online');
  site.down = false;
  await page.evaluate(() => window.dispatchEvent(new window.Event('online')));
  await page.waitForTimeout(1500); // time enough to be signed in again, which is what used to happen
  expect(await page.evaluate(() => window.App.currentUser)).toBeNull();
  await expect(page.locator('#authGate')).toBeVisible();
  await expect.poll(() => site.session).toBeNull();
  await expect.poll(() => pending(page)).toBeNull();
});

test('it stays signed out when the app is opened again with signal, and keeps nothing private', async ({ page, site }) => {
  await signOutWithNoSignal(page, site);
  expect.soft(JSON.parse(await pending(page))).toEqual({ session: 's1' });
  site.down = false;
  await page.goto(`${site.url}/?openTrip=t1`);
  await expect(page.locator('#authGate')).toBeVisible();
  await expect.poll(() => site.session).toBeNull();
  await expect(page.locator('#tripTitle')).not.toHaveText('Invented Loop');
});

test('it never ends a later sign-in', async ({ page, site }) => {
  await signOutWithNoSignal(page, site);
  Object.assign(site, { down: false, session: 's2' }); // signed in again: a new session
  await page.goto(`${site.url}/?openTrip=t1`);
  await expect(page.locator('#tripTitle')).toHaveText('Invented Loop');
  await expect(page.locator('#authGate')).toBeHidden();
  expect([site.session, site.logouts, await pending(page)]).toEqual(['s2', 0, null]);
});
