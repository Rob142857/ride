/**
 * Trips API Handler
 * Core CRUD operations for trips (trip-level only)
 */

import { jsonResponse, errorResponse, generateId, generateShortCodeForId, parseBody, deleteStoredFiles } from './utils.js';
import { safeJsonParse, orderWaypointsWithTripSettings, parseIfMatchVersion, conflictResponse, preconditionRequiredResponse } from './handler-utils.js';
import { serializeOwnedJourney, serializeTrip } from './journey.js';
import { expandCoordinates, encodeRoute, assertRowSize } from './route-codec.js';
import { validateTripSettings, checkSettingsKeys } from './itinerary-validation.js';
import { sameOriginWrite, tokenHasScope } from './api-tokens.js';
import { TRACK_TRIPS_PER_TOKEN_DAY, ADOPTIONS_PER_TOKEN_DAY, tokenTripsToday, tokenAdoptionsToday, retryAfterSeconds } from './limits.js';

// Cover images: https URL or Ride's own /api/attachments/ path, max 500 chars. The page
// escapes it when written into meta tags; this keeps markup and other schemes out.
function isOwnImageUrl(value) {
  if (typeof value !== 'string' || value.length > 500) return false;
  if (/^\/api\/attachments\/[A-Za-z0-9_-]+$/.test(value)) return true;
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}


/**
 * A token (an agent) may create this many trips per rolling 24 hours. A soft
 * guard against a looping agent: counted from the audit rows scoped() writes
 * after each create, so parallel requests can overshoot a little (the
 * per-minute token rate limit bounds that).
 */
const TOKEN_TRIPS_PER_DAY = 20;

/** external_id for track trips: letters, digits and . _ : - (1 to 128). */
export const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const TRACK_TRIP_FIELDS = ['name', 'external_id', 'adopt_id'];
const TRACK_ONLY_FIELDS = ['kind', 'external_id', 'adopt_id'];
const nowIso = () => new Date().toISOString();

/** A refusal with a short machine code in `error` (also the audit reason) and words in `message`. */
export function codedError(code, status, message, extra = {}) {
  return jsonResponse({ error: code, message, ...extra }, status);
}

function lockedTripError(error) {
  return /trip_private_locked/.test(String(error?.message || ''));
}

function tooMany(message, oldest) {
  const response = codedError('rate_limited', 429, message);
  response.headers.set('Retry-After', String(retryAfterSeconds(oldest)));
  return response;
}

/**
 * A track trip as POST /api/track-trips returns it. A token without trips:read
 * (a trips:write-only token) gets only the id and state, never settings,
 * descriptions or public fields of a trip it may not have made.
 */
function trackTripOut(trip, context) {
  if (!context.apiToken || tokenHasScope(context, 'trips:read')) return serializeTrip(trip, context);
  return {
    id: trip.id, name: trip.name, external_id: trip.external_id ?? null,
    is_public: Number(trip.is_public ?? 0) ? 1 : 0, private_locked: Number(trip.private_locked ?? 0) ? 1 : 0,
    created_by_this_token: (trip.created_by_token_id ?? null) === context.apiToken.id,
    short_code: null, short_url: null
  };
}

export const UNLOCK_NOTICE = 'Unlocked. The trip stays private with no share link until you share it. A shared trip shows its name, route and public notes, but never a GPS track pushed by an access token.';

/** Adopt an empty private trip as a track trip (design-v4 1.2 Adopt). */
async function adoptTrackTrip(context, body, tokenId) {
  const { env, user } = context;
  const db = env.RIDE_TRIP_PLANNER_DB;
  const trip = await db.prepare(
    `SELECT t.*, (SELECT COUNT(*) FROM waypoints WHERE trip_id = t.id) AS waypoint_rows,
            (SELECT COUNT(*) FROM journal_entries WHERE trip_id = t.id) AS journal_rows
     FROM trips t WHERE t.id = ? AND t.user_id = ?`
  ).bind(body.adopt_id, user.id).first();
  if (!trip) return errorResponse('Trip not found', 404);
  const strip = row => { const { waypoint_rows: _w, journal_rows: _j, ...rest } = row; return rest; };
  // A retry of an adoption that already happened returns the trip unchanged.
  if (trip.external_id === body.external_id && (trip.created_by_token_id ?? null) === tokenId && trip.adopted_at) {
    return jsonResponse({ trip: trackTripOut(strip(trip), context), created: false, adopted: true }, 200);
  }
  const refuse = reason => codedError('cannot_adopt', 409, `This trip cannot be adopted (${reason})`, { reason });
  if (Number(trip.is_public ?? 0) !== 0) return refuse('public');
  if (trip.external_id !== null && trip.external_id !== undefined) return refuse('has_external_id');
  if (Number(trip.waypoint_rows) > 0) return refuse('has_waypoints');
  if (Number(trip.journal_rows) > 0) return refuse('has_journal');
  if (safeJsonParse(trip.settings || '{}', {})?.track_feeds_live === true) return refuse('track_feeds_live');
  if (tokenId) {
    const adopted = await tokenAdoptionsToday(env, tokenId);
    if (adopted.n >= ADOPTIONS_PER_TOKEN_DAY) return refuse('adoption_limit');
  }
  const taken = await db.prepare('SELECT id FROM trips WHERE user_id = ? AND external_id = ?').bind(user.id, body.external_id).first();
  if (taken) return refuse('external_id_in_use');
  let result;
  try {
    // The conditions are repeated in the write, so a waypoint or share that lands in between still blocks it.
    result = await db.prepare(
      `UPDATE trips SET external_id = ?, private_locked = 1, short_code = NULL, created_by_token_id = ?, adopted_at = ?,
              version = version + 1, updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND is_public = 0 AND external_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM waypoints WHERE trip_id = ?) AND NOT EXISTS (SELECT 1 FROM journal_entries WHERE trip_id = ?)
         AND COALESCE(json_extract(CASE WHEN json_valid(settings) THEN settings ELSE '{}' END, '$.track_feeds_live'), 0) != 1`
    ).bind(body.external_id, tokenId, nowIso(), trip.id, user.id, trip.id, trip.id).run();
  } catch (error) {
    if (/UNIQUE/i.test(String(error?.message || ''))) return refuse('external_id_in_use');
    throw error;
  }
  if (!Number(result?.meta?.changes || 0)) return refuse('changed');
  const saved = await db.prepare('SELECT * FROM trips WHERE id = ? AND user_id = ?').bind(trip.id, user.id).first();
  return jsonResponse({ trip: trackTripOut(saved, context), created: false, adopted: true }, 200);
}

export const TripsHandler = {
  /**
   * List all trips for current user
   */
  async listTrips(context) {
    const { env, user } = context;
    const url = context.url || (context.request ? new URL(context.request.url) : null);
    const externalId = url?.searchParams.get('external_id');
    if (externalId !== null && externalId !== undefined && !EXTERNAL_ID_PATTERN.test(externalId)) {
      return codedError('invalid_external_id', 400, 'external_id must be 1 to 128 letters, digits, . _ : or -');
    }
    // The external_id filter sits inside WHERE user_id = ?, so it can only find the caller's own trips.
    const filter = externalId ? ' AND t.external_id = ?' : '';
    const binds = externalId ? [user.id, externalId] : [user.id];

    const trips = await env.RIDE_TRIP_PLANNER_DB.prepare(
      `SELECT t.*, 
        (SELECT COUNT(*) FROM waypoints WHERE trip_id = t.id) as waypoint_count,
        (SELECT COUNT(*) FROM journal_entries WHERE trip_id = t.id) as journal_count,
        (SELECT COUNT(*) FROM attachments WHERE trip_id = t.id) as attachment_count
       FROM trips t 
       WHERE t.user_id = ?${filter}
       ORDER BY t.updated_at DESC`
    ).bind(...binds).all();

    const results = (trips.results || []).map(t => serializeTrip(t, context));

    return jsonResponse({ trips: results });
  },

  /**
   * Create a new trip with collision-proof short code
   */
  async createTrip(context) {
    const { env, user, request } = context;
    const body = await parseBody(request);

    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const trackField = TRACK_ONLY_FIELDS.find(key => Object.prototype.hasOwnProperty.call(body, key));
      if (trackField) return codedError('unknown_field', 400, `${trackField} is not accepted here; track trips use POST /api/track-trips`, { field: trackField });
    }
    if (!body?.name) {
      return errorResponse('Trip name is required');
    }
    const keysError = checkSettingsKeys(body.settings, { apiToken: context.apiToken });
    if (keysError) return codedError(keysError.error, 400, keysError.message, { key: keysError.key });
    if (context.apiToken) {
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const made = await env.RIDE_TRIP_PLANNER_DB.prepare(
        "SELECT COUNT(*) AS n FROM api_token_audit WHERE token_id = ? AND method = 'POST' AND route = '/api/trips' AND status = 201 AND created_at > ?"
      ).bind(context.apiToken.id, since).first();
      if ((made?.n || 0) >= TOKEN_TRIPS_PER_DAY) return errorResponse(`A token can create at most ${TOKEN_TRIPS_PER_DAY} trips a day`, 429);
    }

    if (typeof body.name !== 'string' || (body.description !== undefined && typeof body.description !== 'string')) return errorResponse('Trip name and description must be text');
    const settingsError = validateTripSettings(body.settings || {});
    if (settingsError) return errorResponse(settingsError);

    const id = generateId();
    const settings = JSON.stringify(body.settings || {});
    try { assertRowSize([settings, body.name, body.description], 'Trip settings and description'); } catch (error) { return errorResponse(error.message, 413); }

    let shortCode = generateShortCodeForId(id);
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts) {
      try {
        await env.RIDE_TRIP_PLANNER_DB.prepare(
          `INSERT INTO trips (id, user_id, name, description, settings, short_code) 
           VALUES (?, ?, ?, ?, ?, ?)`
        ).bind(id, user.id, body.name, body.description || '', settings, shortCode).run();
        break;
      } catch (error) {
        if (error.message?.includes('UNIQUE constraint') && attempts < maxAttempts - 1) {
          attempts++;
          shortCode = generateShortCodeForId(`${id}:${attempts}`);
          continue;
        }
        throw error;
      }
    }

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT * FROM trips WHERE id = ?').bind(id).first();

    return jsonResponse({ trip: serializeTrip(trip, context) }, 201);
  },

  /**
   * POST /api/track-trips (design-v4 1.2): find or create a private, locked
   * track trip by external_id, or adopt an empty private trip. Body is exactly
   * { name, external_id, adopt_id? }; no settings, no short code, ever.
   */
  async createTrackTrip(context) {
    const { env, user, request } = context;
    const body = await parseBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return codedError('invalid_body', 400, 'A JSON object is required');
    const unknown = Object.keys(body).find(key => !TRACK_TRIP_FIELDS.includes(key));
    if (unknown) return codedError('unknown_field', 400, `Unknown field: ${unknown.slice(0, 64)}`, { field: unknown.slice(0, 64) });
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.length > 200) return codedError('invalid_name', 400, 'name must be 1 to 200 characters of text');
    if (typeof body.external_id !== 'string' || !EXTERNAL_ID_PATTERN.test(body.external_id)) {
      return codedError('invalid_external_id', 400, 'external_id must be 1 to 128 letters, digits, . _ : or -');
    }
    if (body.adopt_id !== undefined && (typeof body.adopt_id !== 'string' || !body.adopt_id || body.adopt_id.length > 100)) {
      return codedError('invalid_adopt_id', 400, 'adopt_id must be a trip id');
    }
    const db = env.RIDE_TRIP_PLANNER_DB;
    const tokenId = context.apiToken?.id ?? null;
    const byExternal = () => db.prepare('SELECT * FROM trips WHERE user_id = ? AND external_id = ?').bind(user.id, body.external_id).first();

    if (body.adopt_id !== undefined) return adoptTrackTrip(context, body, tokenId);

    const found = await byExternal();
    if (found) return jsonResponse({ trip: trackTripOut(found, context), created: false }, 200);

    if (tokenId) {
      const made = await tokenTripsToday(env, tokenId);
      if (made.n >= TRACK_TRIPS_PER_TOKEN_DAY) return tooMany(`A token can create at most ${TRACK_TRIPS_PER_TOKEN_DAY} track trips a day`, made.oldest);
    }

    const id = generateId();
    const now = nowIso();
    await db.prepare(
      `INSERT INTO trips (id, user_id, name, description, settings, short_code, is_public, private_locked, external_id, created_by_token_id, created_at, updated_at)
       VALUES (?, ?, ?, '', '{}', NULL, 0, 1, ?, ?, ?, ?)
       ON CONFLICT(user_id, external_id) WHERE external_id IS NOT NULL DO NOTHING`
    ).bind(id, user.id, body.name.trim(), body.external_id, tokenId, now, now).run();
    const trip = await byExternal();
    if (!trip) throw new Error('Track trip insert left no row');
    const created = trip.id === id;
    return jsonResponse({ trip: trackTripOut(trip, context), created }, created ? 201 : 200);
  },

  /**
   * POST /api/trips/:id/unlock: session only. Clears private_locked; the trip
   * stays private with no short code until the owner shares it.
   */
  async unlockTrip(context) {
    const csrf = sameOriginWrite(context);
    if (csrf) return csrf;
    const { env, user, params } = context;
    const result = await env.RIDE_TRIP_PLANNER_DB.prepare(
      // Bump version and updated_at here: production has no trips self-update trigger, and the open app must notice.
      "UPDATE trips SET private_locked = 0, version = version + 1, updated_at = datetime('now') WHERE id = ? AND user_id = ?"
    ).bind(params.id, user.id).run();
    if (!Number(result?.meta?.changes || 0)) return errorResponse('Trip not found', 404);
    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT * FROM trips WHERE id = ? AND user_id = ?').bind(params.id, user.id).first();
    return jsonResponse({ trip: serializeTrip(trip, context), notice: UNLOCK_NOTICE });
  },

  /**
   * Get a single trip with all data
   */
  async getTrip(context) {
    const { env, user, params } = context;

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.id, user.id).first();

    if (!trip) return errorResponse('Trip not found', 404);

    const waypoints = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM waypoints WHERE trip_id = ? ORDER BY sort_order'
    ).bind(params.id).all();

    const orderedWaypoints = orderWaypointsWithTripSettings(waypoints.results, trip.settings);

    const journal = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM journal_entries WHERE trip_id = ? ORDER BY created_at DESC'
    ).bind(params.id).all();

    const attachments = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM attachments WHERE trip_id = ? ORDER BY created_at DESC'
    ).bind(params.id).all();

    const routeData = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM route_data WHERE trip_id = ?'
    ).bind(params.id).first();

    const altRoutes = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, route_index, name, summary, color, distance_meters, duration_seconds, is_selected, is_visible, coordinates, steps, created_at FROM alternative_routes WHERE trip_id = ? ORDER BY route_index ASC'
    ).bind(params.id).all();

    return jsonResponse({
      trip: serializeTrip(serializeOwnedJourney({
        trip,
        waypoints: orderedWaypoints,
        journal: journal.results,
        attachments: attachments.results,
        routeData,
        alternativeRoutes: altRoutes.results || [],
      }), context)
    });
  },

  /**
   * Update a trip
   */
  async updateTrip(context) {
    const { env, user, params, request } = context;
    const body = await parseBody(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return errorResponse('A JSON object is required');
    if (body.settings !== undefined) {
      const settingsError = validateTripSettings(body.settings);
      if (settingsError) return errorResponse(settingsError);
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || !body.name)) return errorResponse('Trip name must be non-empty text');
    for (const key of ['description', 'public_title', 'public_description', 'public_contact', 'cover_image_url']) if (body[key] !== undefined && body[key] !== null && typeof body[key] !== 'string') return errorResponse(`${key} must be text`);
    if (body.cover_image_url && !isOwnImageUrl(body.cover_image_url)) return errorResponse('cover_image_url must be an https URL or a Ride attachment');
    let encodedRoute = null;
    if (body.route) {
      try { encodedRoute = encodeRoute(body.route); } catch (error) { return errorResponse(error.message, error.message.includes('row size') ? 413 : 400); }
    }

    const existing = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.id, user.id).first();

    if (!existing) return errorResponse('Trip not found', 404);
    if (body.settings !== undefined) {
      const keysError = checkSettingsKeys(body.settings, { apiToken: context.apiToken, stored: safeJsonParse(existing.settings || '{}', {}) });
      if (keysError) return codedError(keysError.error, 400, keysError.message, { key: keysError.key });
    }
    if (body.is_public !== undefined && body.is_public && Number(existing.private_locked ?? 0) === 1) {
      return codedError('trip_private_locked', 409, 'This trip is locked private. Unlock it in Ride before sharing it.');
    }

    const projected = { ...existing, ...body, settings: body.settings === undefined ? existing.settings : JSON.stringify({ ...safeJsonParse(existing.settings || '{}', {}), ...body.settings }) };
    try { assertRowSize(['settings', 'name', 'description', 'public_title', 'public_description', 'public_contact', 'cover_image_url'].map(key => projected[key]), 'Trip settings and description'); } catch (error) { return errorResponse(error.message, 413); }

    const ifMatch = parseIfMatchVersion(request);
    if (body.settings?.itinerary && ifMatch === null) return preconditionRequiredResponse();
    if (ifMatch !== null && Number(existing.version ?? 0) !== ifMatch) {
      return conflictResponse(existing);
    }

    const updates = [];
    const values = [];

    if (body.name !== undefined) { updates.push('name = ?'); values.push(body.name); }
    if (body.description !== undefined) { updates.push('description = ?'); values.push(body.description); }
    if (body.settings !== undefined) {
      const existingSettings = safeJsonParse(existing.settings || '{}', {});
      let mergedSettings = body.settings;
      if (body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings)) {
        mergedSettings = { ...existingSettings, ...body.settings };
        if (Object.prototype.hasOwnProperty.call(body.settings, 'waypoint_order') && body.settings.waypoint_order === null) {
          delete mergedSettings.waypoint_order;
        }
      }
      updates.push('settings = ?');
      values.push(JSON.stringify(mergedSettings));
    }
    if (body.is_public !== undefined) { updates.push('is_public = ?'); values.push(body.is_public ? 1 : 0); }
    if (body.public_title !== undefined) { updates.push('public_title = ?'); values.push(body.public_title); }
    if (body.public_description !== undefined) { updates.push('public_description = ?'); values.push(body.public_description); }
    if (body.public_contact !== undefined) { updates.push('public_contact = ?'); values.push(body.public_contact); }
    if (body.cover_image_url !== undefined) { updates.push('cover_image_url = ?'); values.push(body.cover_image_url); }
    if (body.cover_focus_x !== undefined) { updates.push('cover_focus_x = ?'); values.push(body.cover_focus_x); }
    if (body.cover_focus_y !== undefined) { updates.push('cover_focus_y = ?'); values.push(body.cover_focus_y); }
    if (body.active_route_index !== undefined) { updates.push('active_route_index = ?'); values.push(Math.floor(Number(body.active_route_index))); }

    if (updates.length > 0) {
      // The version predicate belongs in the write itself, so another tab cannot
      // change the itinerary between the preflight read and this UPDATE.
      values.push(params.id, user.id);
      if (ifMatch !== null) values.push(ifMatch);
      let result;
      try {
        result = await env.RIDE_TRIP_PLANNER_DB.prepare(
          `UPDATE trips SET ${updates.join(', ')} WHERE id = ? AND user_id = ?${ifMatch !== null ? ' AND version = ?' : ''}`
        ).bind(...values).run();
      } catch (error) {
        if (lockedTripError(error)) return codedError('trip_private_locked', 409, 'This trip is locked private. Unlock it in Ride before sharing it.');
        throw error;
      }
      if (ifMatch !== null && result.meta?.changes === 0) {
        const current = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT id, version, updated_at FROM trips WHERE id = ? AND user_id = ?').bind(params.id, user.id).first();
        return current ? conflictResponse(current) : errorResponse('Trip not found', 404);
      }
    }

    // Update route data if provided (triggers auto-bump trip version)
    if (body.route) {
      await env.RIDE_TRIP_PLANNER_DB.prepare(
        `INSERT OR REPLACE INTO route_data (id, trip_id, coordinates, steps, distance, duration)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).bind(
        generateId(), params.id,
        encodedRoute.coordinates,
        encodedRoute.steps,
        encodedRoute.distance,
        encodedRoute.duration
      ).run();
    }

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare('SELECT * FROM trips WHERE id = ? AND user_id = ?').bind(params.id, user.id).first();
    return jsonResponse({ trip: serializeTrip(trip, context) });
  },

  /**
   * Delete a trip
   */
  async deleteTrip(context) {
    const { env, user, params } = context;

    // List the trip's files first: the rows that name them go with the trip.
    let fileKeys;
    try {
      const files = await env.RIDE_TRIP_PLANNER_DB.prepare(
        'SELECT a.storage_key FROM attachments a JOIN trips t ON a.trip_id = t.id WHERE t.id = ? AND t.user_id = ?'
      ).bind(params.id, user.id).all();
      fileKeys = files.results.map(row => row.storage_key);
    } catch (error) {
      console.error('Trip not deleted: its files could not be listed', error?.name || typeof error);
      return errorResponse('The trip could not be deleted. Nothing was changed. Please try again.', 503);
    }

    const result = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'DELETE FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.id, user.id).run();

    if (result.meta.changes === 0) {
      return errorResponse('Trip not found', 404);
    }

    // The plan files under private-itineraries/<trip id>/ stay on purpose: they are the published plan and its history,
    // and removing them is a separate decision. Deleting the whole account does remove them.
    const filesLeft = await deleteStoredFiles(env, fileKeys);
    if (filesLeft) console.error(`Trip deleted, but ${filesLeft} of its files could not be deleted`);

    return jsonResponse({ success: true });
  },

  // ---------------------------------------------------------------------------
  // ALTERNATIVE ROUTES
  // ---------------------------------------------------------------------------

  /**
   * List alternative routes for a trip (owned).
   */
  async listAlternativeRoutes(context) {
    const { env, user, params } = context;

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.id, user.id).first();
    if (!trip) return errorResponse('Trip not found', 404);

    const rows = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, route_index, name, summary, color, distance_meters, duration_seconds, is_selected, is_visible, coordinates, steps, created_at FROM alternative_routes WHERE trip_id = ? ORDER BY route_index ASC'
    ).bind(params.id).all();

    return jsonResponse({
      routes: (rows.results || []).map(r => ({
        id: r.id,
        route_index: r.route_index,
        name: r.name,
        summary: r.summary,
        color: r.color,
        distance_meters: r.distance_meters,
        duration_seconds: r.duration_seconds,
        is_selected: !!r.is_selected,
        is_visible: !!r.is_visible,
        coordinates: expandCoordinates(safeJsonParse(r.coordinates, [])),
        steps: safeJsonParse(r.steps, []),
        created_at: r.created_at,
      })),
    });
  },

  /**
   * Save (replace) alternative routes for a trip.
   * Accepts body.routes = [{ name, summary, color, coordinates, distance_meters, duration_seconds, is_selected, is_visible }, ...]
   */
  async saveAlternativeRoutes(context) {
    const { env, user, params, request } = context;
    const body = await parseBody(request);
    if (!body || !Array.isArray(body.routes)) return errorResponse('Routes must be an array');
    let encodedRoutes;
    try { encodedRoutes = body.routes.map(encodeRoute); } catch (error) { return errorResponse(error.message, error.message.includes('row size') ? 413 : 400); }

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, version, updated_at FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.id, user.id).first();
    if (!trip) return errorResponse('Trip not found', 404);

    const ifMatch = parseIfMatchVersion(request);
    if (ifMatch !== null && Number(trip.version ?? 0) !== ifMatch) return conflictResponse(trip);

    const routes = Array.isArray(body.routes) ? body.routes : [];

    const statements = [env.RIDE_TRIP_PLANNER_DB.prepare(
      'DELETE FROM alternative_routes WHERE trip_id = ?'
    ).bind(params.id)];

    for (let i = 0; i < routes.length; i++) {
      const r = routes[i];
      statements.push(env.RIDE_TRIP_PLANNER_DB.prepare(
        `INSERT INTO alternative_routes (id, trip_id, route_index, name, summary, color, distance_meters, duration_seconds, is_selected, is_visible, coordinates, steps)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        generateId(),
        params.id,
        i,
        r.name || r.label || `Route ${i + 1}`,
        r.summary || '',
        r.color || null,
        encodedRoutes[i].distance,
        encodedRoutes[i].duration,
        r.is_selected ? 1 : 0,
        r.is_visible !== false ? 1 : 0,
        encodedRoutes[i].coordinates,
        encodedRoutes[i].steps
      ));
    }

    // Replace alternatives together; a failed row must not erase the saved set.
    await env.RIDE_TRIP_PLANNER_DB.batch(statements);

    return jsonResponse({ success: true, count: routes.length });
  },
};
