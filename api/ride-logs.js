/** Private, idempotent GPS track storage for ride mode, and the token track append (design-v4 1.3). */
import { jsonResponse, errorResponse, generateId, parseBody } from './utils.js';
import { safeJsonParse } from './handler-utils.js';
import { requireScope, sameOriginWrite } from './api-tokens.js';
import {
  TRACK_POINTS_PER_CALL, TRACK_BODY_BYTES, TRACK_POINTS_PER_TRIP, TRACK_SEGMENTS_PER_TRIP, TRACK_POINTS_PER_USER_DAY,
  TRACK_APPENDS_PER_TOKEN_DAY, DAY_MS, tripTrackTotals, userPointsToday, tokenAppendsToday, retryAfterSeconds, sinceIso
} from './limits.js';

// Track append: t is ISO 8601 with Z or an offset; at most 5 minutes ahead, at most 30 days old.
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_AHEAD_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 30 * DAY_MS;
const coded = (code, status, message, extra = {}) => jsonResponse({ error: code, message, ...extra }, status);

function haversineMetres(a, b) {
  const rad = deg => deg * Math.PI / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Validate one call's points. Returns { points: [{ lat, lng, ms, kmh? }] } or { error: Response }. */
function parseTrackPoints(raw, now) {
  if (!Array.isArray(raw) || !raw.length) return { error: coded('invalid_points', 400, 'points must be a non-empty array') };
  if (raw.length > TRACK_POINTS_PER_CALL) return { error: coded('too_many_points', 413, `At most ${TRACK_POINTS_PER_CALL} points per call`) };
  const points = [];
  let previous = -Infinity;
  for (let index = 0; index < raw.length; index++) {
    const point = raw[index];
    const bad = message => ({ error: coded('invalid_point', 400, message, { index }) });
    if (!point || typeof point !== 'object' || Array.isArray(point)) return bad('Each point must be an object { t, lat, lng, kmh? }');
    const { t, lat, lng, kmh } = point;
    if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90 ||
        typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) return bad('lat and lng must be valid numbers');
    if (typeof t !== 'string' || !ISO_WITH_ZONE.test(t)) return bad('t must be an ISO 8601 time with Z or an offset');
    if (kmh !== undefined && kmh !== null && (typeof kmh !== 'number' || !Number.isFinite(kmh) || kmh < 0 || kmh > 250)) return bad('kmh must be a number from 0 to 250');
    const ms = Date.parse(t);
    if (!Number.isFinite(ms)) return bad('t is not a valid time');
    if (ms > now + MAX_AHEAD_MS) return bad('t is more than 5 minutes in the future');
    if (ms < now - MAX_AGE_MS) return bad('t is more than 30 days old');
    if (ms < previous) return bad('points must be in time order');
    previous = ms;
    points.push(typeof kmh === 'number' ? { lat, lng, ms, kmh } : { lat, lng, ms });
  }
  return { points };
}

/** The trip gate (design-v4 1.3 table). Returns null when the caller may append, else a Response. */
async function trackGate(env, user, tripId, tokenId) {
  const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
    `SELECT t.id, t.is_public, t.created_by_token_id, (SELECT COUNT(*) FROM waypoints w WHERE w.trip_id = t.id) AS waypoint_rows
     FROM trips t WHERE t.id = ? AND t.user_id = ?`
  ).bind(tripId, user.id).first();
  if (!trip) return errorResponse('Trip not found', 404);
  const owner = trip.created_by_token_id ?? null;
  if (tokenId ? owner !== tokenId : owner === null) return coded('not_track_trip', 403, 'Only a track trip made by this token can take pushed points');
  if (Number(trip.waypoint_rows) > 0) return coded('not_track_trip', 403, 'A trip with waypoints cannot take pushed points');
  if (Number(trip.is_public ?? 0) === 1) return coded('trip_not_private', 409, 'This trip is shared; pushed points go only to private trips');
  return null;
}

/**
 * The current mark (MAX(track_end_ms)), the number of track segments, and the
 * positions stored at exactly the mark (from every segment that ends there).
 */
async function readMark(env, tripId) {
  const db = env.RIDE_TRIP_PLANNER_DB;
  const head = await db.prepare(
    'SELECT MAX(track_end_ms) AS mark, COUNT(*) AS segments FROM ride_logs WHERE trip_id = ? AND track_end_ms IS NOT NULL'
  ).bind(tripId).first();
  const segments = Number(head?.segments || 0);
  if (head?.mark === null || head?.mark === undefined) return { mark: null, segments, atMark: new Set() };
  const mark = Number(head.mark);
  const atMark = new Set();
  const ends = await db.prepare('SELECT track FROM ride_logs WHERE trip_id = ? AND track_end_ms = ?').bind(tripId, mark).all();
  for (const row of ends.results || []) {
    const track = safeJsonParse(row.track, []);
    for (let i = (Array.isArray(track) ? track.length : 0) - 1; i >= 0; i--) {
      const ms = typeof track[i]?.t === 'number' ? track[i].t : Date.parse(track[i]?.t);
      if (ms !== mark) break;
      atMark.add(`${track[i].lat},${track[i].lng}`);
    }
  }
  return { mark, segments, atMark };
}

/** Split the call's points against the mark: skipped (t < mark), duplicates (t == mark, same place), kept. */
function dedupe(points, mark, atMark) {
  const kept = [];
  let skipped = 0;
  let duplicates = 0;
  const seenAtMark = new Set(atMark);
  for (const point of points) {
    if (mark !== null && point.ms < mark) { skipped++; continue; }
    if (mark !== null && point.ms === mark) {
      const key = `${point.lat},${point.lng}`;
      if (seenAtMark.has(key)) { duplicates++; continue; }
      seenAtMark.add(key);
    }
    kept.push(point);
  }
  return { kept, skipped, duplicates };
}

async function checkTrackCaps(env, user, tripId, tokenId, adding) {
  const totals = await tripTrackTotals(env, tripId);
  if (totals.points + adding > TRACK_POINTS_PER_TRIP) return coded('track_limit', 409, `A trip holds at most ${TRACK_POINTS_PER_TRIP} pushed points`);
  if (totals.segments >= TRACK_SEGMENTS_PER_TRIP) return coded('track_limit', 409, `A trip holds at most ${TRACK_SEGMENTS_PER_TRIP} pushed segments`);
  const tooMany = (message, oldest) => {
    const response = coded('rate_limited', 429, message);
    response.headers.set('Retry-After', String(retryAfterSeconds(oldest)));
    return response;
  };
  const today = await userPointsToday(env, user.id);
  if (today.n + adding > TRACK_POINTS_PER_USER_DAY) return tooMany(`At most ${TRACK_POINTS_PER_USER_DAY} pushed points a day`, today.oldest);
  if (tokenId) {
    const appends = await tokenAppendsToday(env, tokenId);
    if (appends.n >= TRACK_APPENDS_PER_TOKEN_DAY) return tooMany(`At most ${TRACK_APPENDS_PER_TOKEN_DAY} appends a day per token`, appends.oldest);
  }
  return null;
}

/**
 * The one write: a segment row, inserted only while the trip still passes the
 * gate, the mark and segment count are still the ones this call read (so a
 * parallel push cannot slip in between), and every cap still holds.
 * Returns the number of rows written (0 or 1).
 */
async function insertSegment(env, user, tripId, tokenId, expectedMark, expectedSegments, kept) {
  const id = generateId();
  const track = kept.map(p => ({ lat: p.lat, lng: p.lng, t: new Date(p.ms).toISOString(), ...(p.kmh === undefined ? {} : { kmh: p.kmh }) }));
  let metres = 0;
  for (let i = 1; i < kept.length; i++) metres += haversineMetres(kept[i - 1], kept[i]);
  const first = kept[0].ms;
  const last = kept[kept.length - 1].ms;
  const now = new Date().toISOString();
  const ownerClause = tokenId ? 't.created_by_token_id = ?' : 't.created_by_token_id IS NOT NULL';
  const since = sinceIso();
  const binds = [
    id, tripId, new Date(first).toISOString(), new Date(last).toISOString(), Math.round(metres), Math.round((last - first) / 1000),
    JSON.stringify(track), last, kept.length, tokenId, now,
    tripId, user.id, ...(tokenId ? [tokenId] : []),
    tripId, expectedMark === null ? -1 : expectedMark,
    tripId, expectedSegments,
    tripId, kept.length, TRACK_POINTS_PER_TRIP,
    tripId, TRACK_SEGMENTS_PER_TRIP,
    user.id, since, kept.length, TRACK_POINTS_PER_USER_DAY,
    ...(tokenId ? [tokenId, since, TRACK_APPENDS_PER_TOKEN_DAY] : [])
  ];
  const result = await env.RIDE_TRIP_PLANNER_DB.prepare(
    `INSERT INTO ride_logs (id, trip_id, started_at, ended_at, distance_meters, duration_seconds, track, track_end_ms, point_count, created_by_token_id, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM trips t WHERE t.id = ? AND t.user_id = ? AND t.is_public = 0 AND ${ownerClause}
                     AND NOT EXISTS (SELECT 1 FROM waypoints w WHERE w.trip_id = t.id))
       AND COALESCE((SELECT MAX(track_end_ms) FROM ride_logs WHERE trip_id = ?), -1) = ?
       AND (SELECT COUNT(*) FROM ride_logs WHERE trip_id = ? AND track_end_ms IS NOT NULL) = ?
       AND (SELECT COALESCE(SUM(point_count), 0) FROM ride_logs WHERE trip_id = ? AND track_end_ms IS NOT NULL) + ? <= ?
       AND (SELECT COUNT(*) FROM ride_logs WHERE trip_id = ? AND track_end_ms IS NOT NULL) < ?
       AND (SELECT COALESCE(SUM(r.point_count), 0) FROM ride_logs r JOIN trips u ON u.id = r.trip_id
            WHERE u.user_id = ? AND r.track_end_ms IS NOT NULL AND julianday(r.created_at) > julianday(?)) + ? <= ?
       ${tokenId ? 'AND (SELECT COUNT(*) FROM ride_logs WHERE created_by_token_id = ? AND julianday(created_at) > julianday(?)) < ?' : ''}`
  ).bind(...binds).run();
  return { changes: Number(result?.meta?.changes || 0), id };
}

// Historical app versions submitted a whole ride in one request, up to 3000 fixes.
const MAX_POINTS = 3000;
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

function validPoint(point) {
  if (!point || typeof point !== 'object' || Array.isArray(point) ||
      typeof point.lat !== 'number' || typeof point.lng !== 'number') return false;
  const lat = point.lat;
  const lng = point.lng;
  const time = typeof point.t === 'number' ? point.t : (typeof point.t === 'string' ? Date.parse(point.t) : NaN);
  return Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    Number.isFinite(lng) && lng >= -180 && lng <= 180 && Number.isFinite(time) && Math.abs(time) <= 8.64e15;
}

function normalizeTrack(track) {
  const normalized = [];
  let previousTime = -Infinity;
  for (const point of track) {
    if (!validPoint(point)) return null;
    const time = typeof point.t === 'number' ? point.t : Date.parse(point.t);
    if (time < previousTime) return null;
    previousTime = time;
    normalized.push({ lat: point.lat, lng: point.lng, t: point.t });
  }
  return normalized;
}

export const RideLogsHandler = {
  /**
   * POST /api/trips/:tripId/track: append GPS points to a private track trip.
   * Route scope track:write; this handler also needs trips:write. Never
   * updates the trips row. Logs and audits counts only, never coordinates.
   */
  async appendTrack(context) {
    const { env, user, params, request } = context;
    const denied = requireScope(context, 'trips:write');
    if (denied) return denied;
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > TRACK_BODY_BYTES) return coded('body_too_large', 413, `The body is over ${TRACK_BODY_BYTES} bytes`);
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > TRACK_BODY_BYTES) return coded('body_too_large', 413, `The body is over ${TRACK_BODY_BYTES} bytes`);
    let body;
    try { body = JSON.parse(text); } catch { return coded('invalid_body', 400, 'A JSON object is required'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return coded('invalid_body', 400, 'A JSON object is required');
    const unknown = Object.keys(body).find(key => key !== 'points');
    if (unknown) return coded('unknown_field', 400, `Unknown field: ${unknown.slice(0, 64)}`, { field: unknown.slice(0, 64) });
    const parsed = parseTrackPoints(body.points, Date.now());
    if (parsed.error) return parsed.error;
    const points = parsed.points;
    const tokenId = context.apiToken?.id ?? null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const gate = await trackGate(env, user, params.tripId, tokenId);
      if (gate) return gate;
      const { mark, segments, atMark } = await readMark(env, params.tripId);
      const { kept, skipped, duplicates } = dedupe(points, mark, atMark);
      const summary = { received: points.length, duplicates, skipped_before_mark: skipped };
      if (!kept.length) {
        return jsonResponse({ ...summary, inserted: 0, last_t: mark === null ? null : new Date(mark).toISOString(), log_id: null }, 200);
      }
      const capped = await checkTrackCaps(env, user, params.tripId, tokenId, kept.length);
      if (capped) return capped;
      const written = await insertSegment(env, user, params.tripId, tokenId, mark, segments, kept);
      if (written.changes) {
        const lastMs = kept[kept.length - 1].ms;
        return jsonResponse({ ...summary, inserted: kept.length, last_t: new Date(lastMs).toISOString(), log_id: written.id }, 201);
      }
      // 0 rows: another push moved the mark, or the gate or a cap changed. Re-read once.
    }
    const busy = coded('track_conflict', 409, 'The track changed while this call was saving. Send the same body again.');
    busy.headers.set('Retry-After', '1');
    return busy;
  },

  /**
   * DELETE /api/trips/:tripId/ride-logs/:logId: session only (repair). Lowers
   * the track mark when it removes the newest segment, so a re-push is safe.
   */
  async deleteRideLog(context) {
    const csrf = sameOriginWrite(context);
    if (csrf) return csrf;
    const { env, user, params } = context;
    const result = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'DELETE FROM ride_logs WHERE id = ? AND trip_id = ? AND trip_id IN (SELECT id FROM trips WHERE id = ? AND user_id = ?)'
    ).bind(params.logId, params.tripId, params.tripId, user.id).run();
    if (!Number(result?.meta?.changes || 0)) return errorResponse('Ride log not found', 404);
    return jsonResponse({ success: true });
  },

  async saveRideLog(context) {
    const { env, user, params, request } = context;
    const body = await parseBody(request);
    if (!body || typeof body !== 'object') return errorResponse('Invalid ride log', 400);

    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.tripId, user.id).first();
    if (!trip) return errorResponse('Trip not found', 404);

    const rawTrack = body.track;
    if (!Array.isArray(rawTrack) || rawTrack.length < 1 || rawTrack.length > MAX_POINTS) {
      return errorResponse(`Track must contain 1 to ${MAX_POINTS} valid points`, 400);
    }
    const track = normalizeTrack(rawTrack);
    if (!track) return errorResponse('Track points must be valid and ordered by time', 400);
    if ((body.started_at != null && !validTime(body.started_at)) ||
        (body.ended_at != null && !validTime(body.ended_at))) {
      return errorResponse('Invalid ride log timestamp', 400);
    }
    if (body.started_at != null && body.ended_at != null && Date.parse(body.ended_at) < Date.parse(body.started_at)) {
      return errorResponse('Ride log end precedes its start', 400);
    }
    const nonNegative = value => value == null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
    if (!nonNegative(body.distance_meters) || !nonNegative(body.duration_seconds)) {
      return errorResponse('Invalid ride log metrics', 400);
    }
    if (body.journal_entry_id) {
      const entry = await env.RIDE_TRIP_PLANNER_DB.prepare(
        'SELECT id FROM journal_entries WHERE id = ? AND trip_id = ?'
      ).bind(body.journal_entry_id, params.tripId).first();
      if (!entry) return errorResponse('Journal entry not found', 404);
    }

    if (body.client_log_id != null && (typeof body.client_log_id !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(body.client_log_id))) return errorResponse('Invalid ride log id', 400);
    const id = body.client_log_id || generateId();

    // Stable client IDs make retries safe. A conflicting ID belonging to a different
    // trip is rejected and never overwritten.
    const existing = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, trip_id FROM ride_logs WHERE id = ?'
    ).bind(id).first();
    if (existing) {
      if (existing.trip_id !== params.tripId) return errorResponse('Ride log id conflict', 409);
      return jsonResponse({ id, success: true, duplicate: true });
    }

    await env.RIDE_TRIP_PLANNER_DB.prepare(
      `INSERT OR IGNORE INTO ride_logs
         (id, trip_id, journal_entry_id, started_at, ended_at, distance_meters, duration_seconds, track)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, params.tripId, body.journal_entry_id || null,
      body.started_at || null, body.ended_at || null,
      body.distance_meters ?? null, body.duration_seconds ?? null, JSON.stringify(track)
    ).run();

    const saved = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT id, trip_id FROM ride_logs WHERE id = ?'
    ).bind(id).first();
    if (!saved || saved.trip_id !== params.tripId) return errorResponse('Ride log id conflict', 409);

    return jsonResponse({ id, success: true });
  },

  async listRideLogs(context) {
    const { env, user, params } = context;
    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      'SELECT * FROM trips WHERE id = ? AND user_id = ?'
    ).bind(params.tripId, user.id).first();
    if (!trip) return errorResponse('Trip not found', 404);

    // Bound each response while allowing the client to retrieve the whole trip.
    const url = context.url || new URL(context.request?.url || 'https://ride.invalid/');
    const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
    if (url.searchParams.get('summary') === '1') {
      // Metadata only (MCP list_ride_logs): no GPS points. Track trips page at 10.
      const size = trip.created_by_token_id ? 10 : 100;
      const meta = await env.RIDE_TRIP_PLANNER_DB.prepare(
        `SELECT id, started_at, ended_at, distance_meters, duration_seconds, journal_entry_id,
                COALESCE(point_count, json_array_length(CASE WHEN json_valid(track) THEN track ELSE '[]' END)) AS point_count
         FROM ride_logs WHERE trip_id = ? ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`
      ).bind(params.tripId, size + 1, offset).all();
      const list = meta.results || [];
      return jsonResponse({ next_offset: list.length > size ? offset + size : null, logs: list.slice(0, size) });
    }
    const rows = await env.RIDE_TRIP_PLANNER_DB.prepare(
      `SELECT id, started_at, ended_at, distance_meters, duration_seconds,
              journal_entry_id, track
       FROM ride_logs WHERE trip_id = ? ORDER BY created_at ASC, id ASC LIMIT 101 OFFSET ?`
    ).bind(params.tripId, offset).all();

    const results = rows.results || [];
    return jsonResponse({ next_offset: results.length > 100 ? offset + 100 : null,
      logs: results.slice(0, 100).map(r => ({
      id: r.id,
      started_at: r.started_at,
      ended_at: r.ended_at,
      distance_meters: r.distance_meters,
      duration_seconds: r.duration_seconds,
      journal_entry_id: r.journal_entry_id,
      track: safeJsonParse(r.track, [])
    })) });
  }
};
