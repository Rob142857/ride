/**
 * Google Places proxy for waypoint search
 */
import { jsonResponse, errorResponse } from './utils.js';

/** Max place searches per user per weekly window */
const WEEKLY_LIMIT = 50;
/** Free-tier monthly budget ($200 credit / $32 per 1k = ~6250) */
const MONTHLY_FREE_QUOTA = 6250;

/**
 * Returns the KV key and TTL for the current weekly window.
 * Window resets every Monday 00:00 UTC.
 */
function rateLimitKey(userId) {
  const now = new Date();
  // ISO week: find Monday of this week
  const day = now.getUTCDay();
  const diff = (day === 0 ? -6 : 1) - day; // days until Monday
  const monday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + diff));
  const weekId = monday.toISOString().slice(0, 10); // e.g. "2026-03-30"
  // TTL: seconds until next Monday
  const nextMonday = new Date(monday.getTime() + 7 * 86400_000);
  const ttl = Math.max(60, Math.ceil((nextMonday - now) / 1000));
  return { key: `places_rl:${userId}:${weekId}`, ttl };
}

/** Returns KV key and TTL for the global monthly counter. */
function monthlyCounterKey() {
  const now = new Date();
  const monthId = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  // TTL: seconds until end of next month (generous to avoid premature expiry)
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1));
  const ttl = Math.max(60, Math.ceil((nextMonth - now) / 1000));
  return { key: `places_monthly:${monthId}`, ttl };
}

export const PlacesHandler = {
  async search(context) {
    const { request, env } = context;
    const apiKey = env.GOOGLE_PLACES_API_KEY;

    if (!apiKey) {
      return errorResponse('Places search not configured', 503);
    }

    // Validate first: a bad or empty request must cost nothing (it used to burn quota before the check).
    const url = new URL(request.url);
    const query = (url.searchParams.get('q') || '').trim();
    const lat = url.searchParams.get('lat');
    let lng = url.searchParams.get('lng');
    const radius = url.searchParams.get('radius') || '50000';
    const region = url.searchParams.get('region') || '';

    if (!query) {
      return errorResponse('Missing query', 400);
    }
    if (query.length > 200) return errorResponse('Query too long', 400);
    if ((lat === null) !== (lng === null)) return errorResponse('lat and lng go together', 400);
    // A map that was panned around the world reports a longitude outside -180..180: wrap it, never refuse it.
    if (lat !== null && !(lat.trim() !== '' && lng.trim() !== '' && Number.isFinite(Number(lat)) && Math.abs(Number(lat)) <= 90 && Number.isFinite(Number(lng)))) {
      return errorResponse('Invalid location', 400);
    }
    if (lng !== null) lng = String(((Number(lng) + 180) % 360 + 360) % 360 - 180);
    if (!/^\d{1,5}$/.test(radius) || Number(radius) < 1 || Number(radius) > 50000) return errorResponse('Invalid radius', 400);
    if (region && !/^[a-zA-Z]{2}$/.test(region)) return errorResponse('Invalid region', 400);

    // --- Per-user weekly rate limit ---
    const userId = context.user?.id;
    if (userId) {
      const { key, ttl } = rateLimitKey(userId);
      const count = parseInt(await env.RIDE_TRIP_PLANNER_SESSIONS.get(key) || '0', 10);
      if (count >= WEEKLY_LIMIT) {
        return errorResponse(`Weekly place search limit reached (${WEEKLY_LIMIT}). Resets Monday.`, 429);
      }
      // Increment (fire-and-forget is fine; expirationTtl ensures cleanup)
      await env.RIDE_TRIP_PLANNER_SESSIONS.put(key, String(count + 1), { expirationTtl: ttl });
    }

    // Increment global monthly counter
    const mc = monthlyCounterKey();
    const monthCount = parseInt(await env.RIDE_TRIP_PLANNER_SESSIONS.get(mc.key) || '0', 10);
    await env.RIDE_TRIP_PLANNER_SESSIONS.put(mc.key, String(monthCount + 1), { expirationTtl: mc.ttl });

    const apiUrl = new URL('https://maps.googleapis.com/maps/api/place/textsearch/json');
    apiUrl.searchParams.set('query', query);
    apiUrl.searchParams.set('key', apiKey);
    apiUrl.searchParams.set('language', 'en');
    if (lat && lng) {
      apiUrl.searchParams.set('location', `${lat},${lng}`);
      apiUrl.searchParams.set('radius', radius);
    }
    if (region) {
      apiUrl.searchParams.set('region', region);
    }

    let data;
    try {
      const resp = await fetch(apiUrl.toString());
      data = await resp.json();
    } catch (error) {
      console.error('Places API network error:', error);
      return errorResponse('Places search failed', 502);
    }

    if (data?.status && !['OK', 'ZERO_RESULTS'].includes(data.status)) {
      console.error('Places API error:', data.status, data?.error_message);
      // Google's own wording stays in our log, not in the reply
      return errorResponse('Place search is unavailable right now', 502);
    }

    const results = (data?.results || []).slice(0, 12).map((place) => ({
      id: place.place_id,
      name: place.name,
      address: place.formatted_address || place.vicinity || '',
      location: place.geometry?.location
        ? { lat: place.geometry.location.lat, lng: place.geometry.location.lng }
        : null,
      rating: place.rating,
      types: place.types || []
    })).filter((p) => p.location);

    return jsonResponse({ results });
  },

  /** Admin: return monthly Places API usage vs free-tier quota. */
  async usageStats(context) {
    const { env } = context;
    const mc = monthlyCounterKey();
    const used = parseInt(await env.RIDE_TRIP_PLANNER_SESSIONS.get(mc.key) || '0', 10);
    const now = new Date();
    const monthLabel = now.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return jsonResponse({
      month: monthLabel,
      used,
      quota: MONTHLY_FREE_QUOTA,
      pct: Math.min(100, Math.round((used / MONTHLY_FREE_QUOTA) * 100)),
      costPerK: 32,
      estimatedCost: Math.max(0, ((used - MONTHLY_FREE_QUOTA) * 32 / 1000)).toFixed(2),
    });
  }
};
