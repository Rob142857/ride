/**
 * Share API Handler
 * Generate share links and serve public trip views
 */

import { jsonResponse, errorResponse, generateShortCodeForId, BASE_URL } from './utils.js';
import { verifyTripOwnership, orderWaypointsWithTripSettings } from './handler-utils.js';
import { serializePublicJourney } from './journey.js';

/** Give the trip a short code if it has none, and make it public. */
async function shareTrip(env, trip, params) {
  let shortCode = trip.short_code || generateShortCodeForId(trip.id);
  if (!trip.short_code) {
    let attempts = 0;
    while (attempts < 3) {
      try {
        await env.RIDE_TRIP_PLANNER_DB.prepare(
          'UPDATE trips SET short_code = ?, is_public = 1 WHERE id = ?'
        ).bind(shortCode, params.id).run();
        break;
      } catch (error) {
        if (error.message?.includes('UNIQUE constraint') && attempts < 2) {
          attempts++;
          shortCode = generateShortCodeForId(`${trip.id}:${attempts}`);
          continue;
        }
        throw error;
      }
    }
  } else {
    await env.RIDE_TRIP_PLANNER_DB.prepare(
      'UPDATE trips SET is_public = 1 WHERE id = ?'
    ).bind(params.id).run();
  }

  return jsonResponse({ shareUrl: `${BASE_URL}/${shortCode}`, shortCode });
}

export const ShareHandler = {
  /**
   * Generate share link for trip (uses short code)
   */
  async generateShareLink(context) {
    const { env, user, params } = context;

    const trip = await verifyTripOwnership(env, params.id, user.id, true);
    if (!trip) return errorResponse('Trip not found', 404);
    // A locked track trip is never shared (design-v4 1.1); the trigger in
    // migration 09 refuses the same UPDATE if this check is ever bypassed.
    const lockedResponse = () => jsonResponse({ error: 'trip_private_locked', message: 'This trip is locked private. Unlock it in Ride before sharing it.' }, 409);
    if (Number(trip.private_locked ?? 0) === 1) return lockedResponse();
    try {
      return await shareTrip(env, trip, params);
    } catch (error) {
      if (/trip_private_locked/.test(String(error?.message || ''))) return lockedResponse();
      throw error;
    }
  },

  /**
   * Get shared trip by short code (public access - no auth required).
   * Only a public, unlocked trip is served; a private or locked code gets the
   * same 404 as an unknown one. Ride logs are never part of this payload, so a
   * GPS track pushed by a token never shows here.
   */
  async getSharedTrip(context) {
    const { env, params } = context;

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM trips WHERE short_code = ? AND is_public = 1 AND private_locked = 0'
    ).bind(params.shortCode).first();

    if (!trip) return errorResponse('Trip not found or not shared', 404);



    // Get waypoints
    const waypoints = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, name, lat, lng, type, sort_order FROM waypoints WHERE trip_id = ? ORDER BY sort_order'
    ).bind(trip.id).all();

    const orderedWaypoints = orderWaypointsWithTripSettings(waypoints.results, trip.settings);

    // Public journal entries only
    const journal = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, title, content, tags, created_at FROM journal_entries WHERE trip_id = ? AND is_private = 0 ORDER BY created_at DESC'
    ).bind(trip.id).all();

    // Public attachments only. A photo that belongs to a journal entry is only as public as that entry: a photo on a private
    // entry stays private even when the photo's own flag is 0 (attachments default to public on upload).
    const attachments = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, filename, original_name, mime_type, caption, is_cover, journal_entry_id, waypoint_id FROM attachments WHERE trip_id = ? AND is_private = 0 AND (journal_entry_id IS NULL OR journal_entry_id IN (SELECT id FROM journal_entries WHERE trip_id = ? AND is_private = 0)) ORDER BY is_cover DESC, created_at DESC'
    ).bind(trip.id, trip.id).all();

    // Route data
    const routeData = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM route_data WHERE trip_id = ?'
    ).bind(trip.id).first();

    // Alternative routes (publicly visible)
    const altRoutes = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, route_index, name, summary, color, distance_meters, duration_seconds, is_selected, is_visible, coordinates ' +
      'FROM alternative_routes WHERE trip_id = ? AND is_visible = 1 ORDER BY route_index'
    ).bind(trip.id).all();

    return jsonResponse({
      trip: serializePublicJourney({
        trip,
        waypoints: orderedWaypoints,
        journal: journal.results,
        attachments: attachments.results,
        routeData,
        alternativeRoutes: altRoutes.results || [],
      })
    });
  }
};
