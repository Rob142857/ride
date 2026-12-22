/**
 * Account API Handler
 * Deletes a whole Ride account. There is no "data only" mode.
 */

import { jsonResponse, parseBody, clearSessionCookie, readSessionCookie, deleteStoredFiles, SESSION_TOKEN_PATTERN } from './utils.js';

// Deleting an account needs a sign-in no older than this. The page makes the visitor sign in again first; the server
// checks it too, because a stolen or forgotten 30-day session must not be able to erase an account.
const REAUTH_MAX_MS = 10 * 60 * 1000;
const CLOCK_SKEW_MS = 60 * 1000;
const PLAN_FILES_PREFIX = 'private-itineraries/';

// Every table with rows of its own for a user, in the order they are deleted. ?1 is the user id. A table this database
// does not have is skipped. Everything else (waypoints, journal, photos, routes...) goes with its trip or its tracker.
const USER_ROWS = [
  // Request counters are named after a token or tracker, so they must go before the rows that list those ids.
  ['api_token_rate', `DELETE FROM api_token_rate WHERE token_id IN (
    SELECT id FROM api_tokens WHERE user_id = ?1 UNION ALL SELECT id || ':write' FROM api_tokens WHERE user_id = ?1)`, 'api_tokens'],
  ['api_token_rate', "DELETE FROM api_token_rate WHERE token_id IN (SELECT 'dev:' || id FROM devices WHERE user_id = ?1)", 'devices'],
  ['device_fixes', 'DELETE FROM device_fixes WHERE device_id IN (SELECT id FROM devices WHERE user_id = ?1)', 'devices'],
  ['speedo_calibrations', 'DELETE FROM speedo_calibrations WHERE user_id = ?1'],
  ['devices', 'DELETE FROM devices WHERE user_id = ?1'],
  ['saved_places', 'DELETE FROM saved_places WHERE user_id = ?1'],
  ['fuel_fills', 'DELETE FROM fuel_fills WHERE user_id = ?1'],
  ['checkins', 'DELETE FROM checkins WHERE user_id = ?1'],
  ['api_token_audit', 'DELETE FROM api_token_audit WHERE user_id = ?1'],
  ['api_tokens', 'DELETE FROM api_tokens WHERE user_id = ?1'],
  ['login_events', 'DELETE FROM login_events WHERE user_id = ?1'],
  ['share_views', 'DELETE FROM share_views WHERE viewer_user_id = ?1'],
  ['admin_notes', 'DELETE FROM admin_notes WHERE user_id = ?1'],
  ['auth_identities', 'DELETE FROM auth_identities WHERE user_id = ?1'],
  ['trips', 'DELETE FROM trips WHERE user_id = ?1'],
  ['users', 'DELETE FROM users WHERE id = ?1']
];

const failed = (status, error, message) => jsonResponse({ success: false, error, message }, status);

/** True only for a real sign-in time in the last 10 minutes. Sessions made before createdAt was stored have none. */
function isFreshSignIn(createdAt) {
  if (!Number.isFinite(createdAt)) return false;
  const age = Date.now() - createdAt;
  return age <= REAUTH_MAX_MS && age >= -CLOCK_SKEW_MS;
}

/**
 * Trip plan files (published plan and its revisions) have no database row, so they are found by name:
 * private-itineraries/<trip id>/... The whole folder is read once and matched on the exact trip id. One listing per
 * trip would use up the Worker's request limit on an account with many trips; plan files are few.
 */
async function listPlanFiles(bucket, tripIds) {
  const keys = [];
  if (!tripIds.size) return keys;
  let cursor;
  do {
    const page = await bucket.list({ prefix: PLAN_FILES_PREFIX, cursor });
    for (const { key } of page.objects) if (tripIds.has(key.split('/')[1])) keys.push(key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

/** Everything that must be known before anything is deleted: the file names and the delete statements. */
async function prepareDeletion(env, userId) {
  const db = env.RIDE_TRIP_PLANNER_DB;
  const photos = await db.prepare(
    'SELECT a.storage_key FROM attachments a JOIN trips t ON a.trip_id = t.id WHERE t.user_id = ?'
  ).bind(userId).all();
  const trips = await db.prepare('SELECT id FROM trips WHERE user_id = ?').bind(userId).all();
  const planFiles = await listPlanFiles(env.RIDE_TRIP_PLANNER_ATTACHMENTS, new Set(trips.results.map(row => row.id)));

  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const present = new Set(tables.results.map(row => row.name));
  return {
    fileKeys: [...photos.results.map(row => row.storage_key), ...planFiles],
    statements: USER_ROWS
      .filter(([table, , alsoNeeds = table]) => present.has(table) && present.has(alsoNeeds))
      .map(([, sql]) => db.prepare(sql).bind(userId))
  };
}

/** After a failed batch: true if the account row is gone, false if it is still there, null if even that cannot be read. */
async function accountIsGone(env, userId) {
  try {
    return !(await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first());
  } catch (_) {
    return null;
  }
}

export const AccountHandler = {
  /**
   * POST /api/user/purge with the JSON body { "delete_account": true }. Anything else is refused and changes nothing.
   * Order: look everything up, delete the files, delete all rows in one batch (all or none), then the sessions.
   * If the files or the rows fail, the account still exists and the same request can be sent again.
   */
  async deleteAccount(context) {
    const { env, user, request } = context;

    const body = await parseBody(request);
    if (body?.delete_account !== true) {
      return failed(400, 'confirmation_required', 'Nothing was deleted. The request must say "delete_account": true.');
    }
    if (!isFreshSignIn(context.sessionCreatedAt)) {
      return failed(403, 'reauth_required', 'Please sign in again, then delete your account.');
    }

    let plan;
    try {
      plan = await prepareDeletion(env, user.id);
    } catch (error) {
      console.error('Account deletion stopped before anything was deleted: lookup failed', error?.name || typeof error);
      return failed(503, 'not_deleted', 'Your account could not be deleted. Nothing was changed. Please try again.');
    }

    const filesLeft = await deleteStoredFiles(env, plan.fileKeys);
    if (filesLeft) {
      console.error(`Account deletion stopped: ${filesLeft} of ${plan.fileKeys.length} files could not be deleted, the account was not deleted`);
      return failed(503, 'files_not_deleted', 'Some of your files could not be deleted, so your account was not deleted. Please try again.');
    }

    try {
      await env.RIDE_TRIP_PLANNER_DB.batch(plan.statements);
    } catch (error) {
      // The database may have done the work and only its answer got lost, so look before saying it failed.
      const deleted = await accountIsGone(env, user.id);
      if (deleted === null) {
        console.error('Account deletion: no clear answer from the database, the account may or may not be deleted:', error?.message || error);
        return failed(500, 'account_state_unknown', 'Your photos and files were deleted. Your account may or may not be deleted. Please reload this page and try again, or email support@incitat.io.');
      }
      if (!deleted) {
        console.error('Account deletion failed: the files were deleted but the account was not:', error?.message || error);
        return failed(500, 'account_not_deleted', 'Your photos and files were deleted, but your account was not. Please try again.');
      }
    }

    // The sessions go last. If this fails, a leftover session is useless: requireAuth refuses one whose user is gone.
    try {
      const sessions = env.RIDE_TRIP_PLANNER_SESSIONS;
      const registryKey = `sessions:${user.id}`;
      const registered = await sessions.get(registryKey, 'json');
      const tokens = new Set(Array.isArray(registered) ? registered.map(s => s.token) : []);
      const current = readSessionCookie(request.headers.get('Cookie'));
      if (SESSION_TOKEN_PATTERN.test(current)) tokens.add(current);
      await Promise.all([...tokens, registryKey].map(key => sessions.delete(key)));
    } catch (error) {
      console.error('Session cleanup after account deletion failed:', error?.name || typeof error);
    }
    return clearSessionCookie(jsonResponse({ success: true, account_deleted: true }));
  }
};
