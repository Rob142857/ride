/**
 * Track trip limits (design-v4 1.4). Every count is read from rows (trips and
 * ride_logs), never from audit entries, so REST and MCP share each count: both
 * write the same columns. Rolling windows compare with julianday() so the
 * older "YYYY-MM-DD HH:MM:SS" defaults and ISO strings compare correctly.
 */

export const TRACK_POINTS_PER_CALL = 500;
export const TRACK_BODY_BYTES = 64 * 1024;
export const TRACK_POINTS_PER_TRIP = 20000;
export const TRACK_SEGMENTS_PER_TRIP = 300;
export const TRACK_POINTS_PER_USER_DAY = 5000;
export const TRACK_APPENDS_PER_TOKEN_DAY = 200;
export const TRACK_TRIPS_PER_TOKEN_DAY = 20;
export const ADOPTIONS_PER_TOKEN_DAY = 20;
export const DAY_MS = 86_400_000;

export const sinceIso = (now = Date.now()) => new Date(now - DAY_MS).toISOString();

/** A stored timestamp (ISO, or SQLite "YYYY-MM-DD HH:MM:SS" in UTC) as epoch ms. */
export function storedTimeMs(value) {
  if (typeof value !== 'string' || !value) return NaN;
  const sqliteUtc = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value);
  return Date.parse(sqliteUtc ? `${value.replace(' ', 'T')}Z` : value);
}

/** Seconds until the oldest counted row leaves the 24-hour window (at least 1). */
export function retryAfterSeconds(oldest, now = Date.now()) {
  const ms = storedTimeMs(oldest);
  if (!Number.isFinite(ms)) return 3600;
  return Math.max(1, Math.ceil((ms + DAY_MS - now) / 1000));
}

const db = env => env.RIDE_TRIP_PLANNER_DB;

/** Points and segments already stored for a trip (track rows only). */
export async function tripTrackTotals(env, tripId) {
  const row = await db(env).prepare(
    'SELECT COALESCE(SUM(point_count), 0) AS points, COUNT(*) AS segments FROM ride_logs WHERE trip_id = ? AND track_end_ms IS NOT NULL'
  ).bind(tripId).first();
  return { points: Number(row?.points || 0), segments: Number(row?.segments || 0) };
}

/** Track points a user stored in the last 24 hours (all their trips, REST and MCP). */
export async function userPointsToday(env, userId, now = Date.now()) {
  const row = await db(env).prepare(
    `SELECT COALESCE(SUM(r.point_count), 0) AS n, MIN(r.created_at) AS oldest FROM ride_logs r JOIN trips t ON t.id = r.trip_id
     WHERE t.user_id = ? AND r.track_end_ms IS NOT NULL AND julianday(r.created_at) > julianday(?)`
  ).bind(userId, sinceIso(now)).first();
  return { n: Number(row?.n || 0), oldest: row?.oldest || null };
}

/** Track segments a token appended in the last 24 hours. */
export async function tokenAppendsToday(env, tokenId, now = Date.now()) {
  const row = await db(env).prepare(
    'SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM ride_logs WHERE created_by_token_id = ? AND julianday(created_at) > julianday(?)'
  ).bind(tokenId, sinceIso(now)).first();
  return { n: Number(row?.n || 0), oldest: row?.oldest || null };
}

/** Trips a token created in the last 24 hours. */
export async function tokenTripsToday(env, tokenId, now = Date.now()) {
  const row = await db(env).prepare(
    'SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM trips WHERE created_by_token_id = ? AND julianday(created_at) > julianday(?)'
  ).bind(tokenId, sinceIso(now)).first();
  return { n: Number(row?.n || 0), oldest: row?.oldest || null };
}

/** Trips a token adopted in the last 24 hours. */
export async function tokenAdoptionsToday(env, tokenId, now = Date.now()) {
  const row = await db(env).prepare(
    'SELECT COUNT(*) AS n, MIN(adopted_at) AS oldest FROM trips WHERE created_by_token_id = ? AND adopted_at IS NOT NULL AND julianday(adopted_at) > julianday(?)'
  ).bind(tokenId, sinceIso(now)).first();
  return { n: Number(row?.n || 0), oldest: row?.oldest || null };
}
