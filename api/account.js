/**
 * Account API Handler
 * User data management (purge all data, or delete the whole account)
 */

import { jsonResponse, parseBody, clearSessionCookie, readSessionCookie } from './utils.js';

// A whole-account deletion needs a sign-in no older than this. The page makes the visitor sign in again first;
// the server checks it too, because a stolen or forgotten 30-day session must not be able to erase an account.
const REAUTH_MAX_MS = 10 * 60 * 1000;
const R2_DELETE_CHUNK = 1000;

export const AccountHandler = {
  /**
   * POST /api/user/purge
   * Default (no body): delete all user-owned trips and related data, revoke tokens, keep the account (old behaviour).
   * Body exactly containing "delete_account": true: also delete the account, its identities, logs and sessions.
   */
  async deleteAllUserData(context) {
    const { env, user } = context;
    let deleteAccount;
    try {
      const body = await parseBody(context.request);
      deleteAccount = body?.delete_account === true;
    } catch (_) { deleteAccount = false; }
    if (deleteAccount) return deleteWholeAccount(context);

    // Collect attachment storage keys
    const attachments = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT a.storage_key FROM attachments a JOIN trips t ON a.trip_id = t.id WHERE t.user_id = ?'
    ).bind(user.id).all();

    // Best-effort R2 cleanup
    for (const row of attachments.results || []) {
      try {
        await env.RIDE_TRIP_PLANNER_ATTACHMENTS.delete(row.storage_key);
      } catch (err) {
        console.error('R2 delete failed', row.storage_key, err);
      }
    }

    // Remove the user's private saved places (not tied to any trip)
    await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM saved_places WHERE user_id = ?').bind(user.id).run();

    // Remove fuel fill-ups and check-ins (they also cascade with trips) and
    // revoke every personal access token, so no script keeps access.
    await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM fuel_fills WHERE user_id = ?').bind(user.id).run();
    await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM checkins WHERE user_id = ?').bind(user.id).run();
    await env.RIDE_TRIP_PLANNER_DB.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').bind(new Date().toISOString(), user.id).run();
    // Remove trackers, their fixes and speedo calibrations, so no device keeps
    // posting for this account. A database without the devices tables
    // (migration 2026-11-08 not applied yet) must not stop the rest of the purge.
    try {
      await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM device_fixes WHERE device_id IN (SELECT id FROM devices WHERE user_id = ?)').bind(user.id).run();
      await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM speedo_calibrations WHERE user_id = ?').bind(user.id).run();
      await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(user.id).run();
    } catch (error) {
      console.error('Device purge failed (purge continues without the devices tables):', error?.message || error);
    }

    // Remove all trips (cascades to child tables via FK)
    await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM trips WHERE user_id = ?').bind(user.id).run();

    return jsonResponse({ success: true, deleted_objects: attachments.results?.length || 0, account_deleted: false });
  }
};

/**
 * Whole-account deletion. Order: fresh sign-in check, then the files in R2 (any failure stops here, nothing else
 * touched, safe to retry), then ONE D1 batch (a transaction: all rows or none, the users row last), then sessions.
 * A session whose user row is gone is refused by requireAuth, so sessions can safely go last.
 */
async function deleteWholeAccount(context) {
  const { env, user, request } = context;
  const db = env.RIDE_TRIP_PLANNER_DB;

  const signedInAt = context.sessionCreatedAt;
  if (!Number.isFinite(signedInAt) || Date.now() - signedInAt > REAUTH_MAX_MS) {
    return jsonResponse({ success: false, error: 'reauth_required', message: 'Please sign in again, then delete your account.' }, 403);
  }

  // 1. Files. Collect every key first; delete in chunks; stop before touching the database if any chunk fails.
  const found = await db.prepare(
    'SELECT a.storage_key FROM attachments a JOIN trips t ON a.trip_id = t.id WHERE t.user_id = ?'
  ).bind(user.id).all();
  const keys = (found.results || []).map(row => row.storage_key).filter(Boolean);
  try {
    for (let i = 0; i < keys.length; i += R2_DELETE_CHUNK) {
      await env.RIDE_TRIP_PLANNER_ATTACHMENTS.delete(keys.slice(i, i + R2_DELETE_CHUNK));
    }
  } catch (error) {
    console.error('Account deletion stopped: file delete failed', error?.name || typeof error);
    return jsonResponse({ success: false, error: 'files_not_deleted', message: 'Your files could not be deleted. Nothing else was changed. Please try again.' }, 503);
  }

  // 2. Rows. Only tables that exist on this database (the devices tables came with a later migration).
  const wanted = ['devices', 'device_fixes', 'speedo_calibrations', 'login_events', 'share_views', 'admin_notes', 'auth_identities', 'api_token_audit'];
  const present = new Set((await db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${wanted.map(() => '?').join(',')})`
  ).bind(...wanted).all()).results?.map(row => row.name));
  const statements = [];
  const del = (sql) => statements.push(db.prepare(sql).bind(user.id));
  if (present.has('device_fixes') && present.has('devices')) del('DELETE FROM device_fixes WHERE device_id IN (SELECT id FROM devices WHERE user_id = ?)');
  if (present.has('speedo_calibrations')) del('DELETE FROM speedo_calibrations WHERE user_id = ?');
  if (present.has('devices')) del('DELETE FROM devices WHERE user_id = ?');
  del('DELETE FROM saved_places WHERE user_id = ?');
  del('DELETE FROM fuel_fills WHERE user_id = ?');
  del('DELETE FROM checkins WHERE user_id = ?');
  if (present.has('api_token_audit')) del('DELETE FROM api_token_audit WHERE user_id = ?');
  del('DELETE FROM api_tokens WHERE user_id = ?');
  if (present.has('login_events')) del('DELETE FROM login_events WHERE user_id = ?');
  if (present.has('share_views')) del('DELETE FROM share_views WHERE viewer_user_id = ?');
  if (present.has('admin_notes')) del('DELETE FROM admin_notes WHERE user_id = ?');
  if (present.has('auth_identities')) del('DELETE FROM auth_identities WHERE user_id = ?');
  del('DELETE FROM trips WHERE user_id = ?');
  del('DELETE FROM users WHERE id = ?');
  try {
    await db.batch(statements);
  } catch (error) {
    console.error('Account deletion failed in the database batch (nothing was changed):', error?.message || error);
    return jsonResponse({ success: false, error: 'not_deleted', message: 'Your account could not be deleted. Nothing was changed. Please try again, or email support.' }, 500);
  }
  const gone = await db.prepare('SELECT id FROM users WHERE id = ?').bind(user.id).first();
  if (gone) return jsonResponse({ success: false, error: 'not_deleted', message: 'Your account could not be deleted. Please email support.' }, 500);

  // 3. Sessions: the registered ones, and the one making this request.
  try {
    const registryKey = `sessions:${user.id}`;
    const raw = await env.RIDE_TRIP_PLANNER_SESSIONS.get(registryKey, 'json');
    if (Array.isArray(raw)) await Promise.all(raw.map(s => env.RIDE_TRIP_PLANNER_SESSIONS.delete(s.token)));
    await env.RIDE_TRIP_PLANNER_SESSIONS.delete(registryKey);
    const current = readSessionCookie(request.headers.get('Cookie'));
    if (current && /^[0-9a-f]{64}$/.test(current)) await env.RIDE_TRIP_PLANNER_SESSIONS.delete(current);
  } catch (error) {
    // The account is gone, so any leftover session is refused anyway.
    console.error('Session cleanup after account deletion failed:', error?.name || typeof error);
  }
  return clearSessionCookie(jsonResponse({ success: true, deleted_objects: keys.length, account_deleted: true }));
}
