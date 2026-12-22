/**
 * Account API Handler
 * User data management (purge all data)
 */

import { jsonResponse, parseBody, clearSessionCookie } from './utils.js';

// Rows that name the user, removed when the whole account is deleted. Order matters only for readability: none refers to another.
const ACCOUNT_ROW_DELETES = [
  'DELETE FROM api_token_audit WHERE user_id = ?',
  'DELETE FROM api_tokens WHERE user_id = ?',
  'DELETE FROM login_events WHERE user_id = ?',
  'DELETE FROM share_views WHERE user_id = ?',
  'DELETE FROM admin_notes WHERE user_id = ?',
  'DELETE FROM auth_identities WHERE user_id = ?'
];

export const AccountHandler = {
  /**
   * Delete all user-owned trips and related data.
   * Cleans up R2 attachment binaries before wiping DB rows.
   */
  async deleteAllUserData(context) {
    const { env, user } = context;
    // Only a body of exactly {"delete_account": true} also removes the account itself; anything else keeps the old behaviour (data only).
    let deleteAccount = false;
    try {
      const body = await parseBody(context.request);
      deleteAccount = body?.delete_account === true;
    } catch (_) { deleteAccount = false; }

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

    const deletedObjects = attachments.results?.length || 0;
    if (!deleteAccount) return jsonResponse({ success: true, deleted_objects: deletedObjects, account_deleted: false });

    // Account deletion: sign-in sessions first (so nothing can act as this user any more), then every row that names the user.
    try {
      const registryKey = `sessions:${user.id}`;
      const raw = await env.RIDE_TRIP_PLANNER_SESSIONS.get(registryKey, 'json');
      if (Array.isArray(raw)) await Promise.all(raw.map(s => env.RIDE_TRIP_PLANNER_SESSIONS.delete(s.token)));
      await env.RIDE_TRIP_PLANNER_SESSIONS.delete(registryKey);
    } catch (error) {
      console.error('Session cleanup failed during account deletion:', error?.name || typeof error);
    }
    for (const sql of ACCOUNT_ROW_DELETES) {
      try {
        await env.RIDE_TRIP_PLANNER_DB.prepare(sql).bind(user.id).run();
      } catch (error) {
        // A table that does not exist on this database must not stop the rest; the users row below is checked.
        console.error('Account row delete skipped:', error?.message || error);
      }
    }
    await env.RIDE_TRIP_PLANNER_DB.prepare('DELETE FROM users WHERE id = ?').bind(user.id).run();
    const gone = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT id FROM users WHERE id = ?').bind(user.id).first();
    if (gone) return jsonResponse({ success: false, error: 'Your data was removed but the account record could not be. Please email support.' }, 500);
    return clearSessionCookie(jsonResponse({ success: true, deleted_objects: deletedObjects, account_deleted: true }));
  }
};
