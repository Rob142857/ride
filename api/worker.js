/**
 * Ride Trip Planner - Cloudflare Worker API
 * Handles authentication, trip data CRUD, and file attachments
 * Domain: ride.incitat.io
 */

import { Router } from './router.js';
import { AuthHandler } from './auth.js';
import { TripsHandler } from './trips.js';
import { WaypointsHandler } from './waypoints.js';
import { JournalHandler } from './journal.js';
import { AttachmentsHandler } from './attachments.js';
import { ShareHandler } from './share.js';
import { AccountHandler } from './account.js';
import { PlacesHandler } from './places.js';
import { RideLogsHandler } from './ride-logs.js';
import { CompanionItineraryHandler } from './companion-itinerary.js';
import { SavedPlacesHandler } from './saved-places.js';
import { ApiTokensHandler, scoped } from './api-tokens.js';
import { FuelFillsHandler } from './fuel-fills.js';
import { CheckinsHandler } from './checkins.js';
import { ItineraryWriteHandler } from './itinerary-write.js';
import { CompanionLiveHandler } from './companion-live.js';
import { DevicesHandler, DeviceIngestHandler, deviceServerError } from './devices.js';
import { cors, jsonResponse, errorResponse, requireAuth, requireAdminUser, optionalAuth, BASE_URL } from './utils.js';
import { handleMcpRequest, mcpEnabled } from './mcp.js';
import { importEnabled } from './import-flag.js';
import { handleHealth } from './health.js';
import { buildCsp, makeNonce } from './csp.js';

// Build fingerprint — changes on every deploy. Used by service worker and client
// to detect code updates and trigger cache invalidation + seamless reload.
// Updated automatically by deploy script, or manually before shipping.
const BUILD_ID = '2026-12-22T02';

const router = new Router();

// Companion is the only cross-origin consumer allowed to read private itinerary snapshots.
router.options('/api/trips/:id/companion-itinerary', CompanionItineraryHandler.preflight);
// Companion live API (fuel status, last location, saved places, quick writes): trip.incitat.io only.
router.options('/api/companion/*', CompanionLiveHandler.preflight);

// Tracker ingest is for devices, never browsers: no CORS on its preflight.
router.options('/api/device/*', DeviceIngestHandler.preflight);

// CORS preflight for existing Ride API routes
router.options('*', () => cors());

// Auth routes
router.get('/api/auth/login/:provider', AuthHandler.initiateLogin);
router.get('/api/auth/callback/:provider', AuthHandler.handleCallback);
router.get('/api/auth/me', requireAuth, AuthHandler.getCurrentUser);
router.post('/api/auth/logout', AuthHandler.logout);
router.get('/api/admin/stats', requireAdminUser, AuthHandler.adminStats);
router.get('/api/admin/users', requireAdminUser, AuthHandler.listUsersAdmin);
router.get('/api/admin/logins', requireAdminUser, AuthHandler.listLoginsAdmin);
router.get('/api/admin/share-views', requireAdminUser, AuthHandler.listShareViewsAdmin);
router.get('/api/admin/users/:id/audit', requireAdminUser, AuthHandler.auditUser);
router.post('/api/admin/users/:id/status', requireAdminUser, AuthHandler.setUserStatus);
router.post('/api/admin/users/:id/notes', requireAdminUser, AuthHandler.addAdminNote);
router.put('/api/admin/users/:id/notes/:noteId', requireAdminUser, AuthHandler.updateAdminNote);
router.get('/api/admin/places-usage', requireAdminUser, PlacesHandler.usageStats);

// Personal access tokens: managed only from a signed-in Ride session (never with a token).
router.get('/api/tokens', ApiTokensHandler.list);
router.post('/api/tokens', ApiTokensHandler.create);
router.delete('/api/tokens/:id', ApiTokensHandler.revoke);

// Bike trackers: managed only from a signed-in Ride session (no Authorization
// header at all). Ingest takes the device's own secret and nothing else.
router.get('/api/devices', DevicesHandler.list);
router.post('/api/devices', DevicesHandler.create);
router.put('/api/devices/:id', DevicesHandler.update);
router.post('/api/devices/:id/arm', DevicesHandler.arm);
router.post('/api/devices/:id/disarm', DevicesHandler.disarm);
router.get('/api/devices/:id/fixes', DevicesHandler.history);
router.delete('/api/devices/:id', DevicesHandler.revoke);
router.post('/api/device/fixes', DeviceIngestHandler.fixes);
router.get('/api/device/osmand', DeviceIngestHandler.osmand);
router.post('/api/device/osmand', DeviceIngestHandler.osmand);

// Trip version check: id, version, updated_at and track_version (MAX of pushed
// track segment end times) for the current user's trips. Used by the client to
// poll for stale data without fetching full trip payloads. Registered before
// /api/trips/:id so "versions" is not read as a trip id.
router.get('/api/trips/versions', requireAuth, async (context) => {
  const { env, user } = context;
  const rows = await env.RIDE_TRIP_PLANNER_DB.prepare(
    `SELECT t.id, t.version, t.updated_at,
            (SELECT MAX(r.track_end_ms) FROM ride_logs r WHERE r.trip_id = t.id) AS track_version
     FROM trips t WHERE t.user_id = ?`
  ).bind(user.id).all();
  return jsonResponse({ trips: rows.results });
});

// Track import (design-v4 1.2, 1.3): token routes off unless API_IMPORT_ENABLED
// is "true" (then a plain 404, as if absent). Every token request is audited.
const importGate = (context) => (importEnabled(context.env) ? undefined : errorResponse('Not found', 404));
router.post('/api/track-trips', importGate, scoped('trips:write', TripsHandler.createTrackTrip, { auditAll: true }));
router.post('/api/trips/:tripId/track', importGate, scoped('track:write', RideLogsHandler.appendTrack, { auditAll: true }));
// Session only (never a token): unlock a track trip, and delete one ride log or segment.
router.post('/api/trips/:id/unlock', requireAuth, TripsHandler.unlockTrip);
router.delete('/api/trips/:tripId/ride-logs/:logId', requireAuth, RideLogsHandler.deleteRideLog);

// Trip routes (protected). scoped(scope, handler) accepts the owner's session or
// a personal access token with that scope; plain requireAuth refuses tokens.
router.get('/api/trips', scoped('trips:read', TripsHandler.listTrips));
// itinerary:write tokens may also create a new trip (planning only: no edit,
// delete or sharing of existing trips). Rob's yes, 8 Nov.
router.post('/api/trips', scoped('itinerary:write', TripsHandler.createTrip));
router.get('/api/trips/:id', scoped('trips:read', TripsHandler.getTrip));
router.put('/api/trips/:id/itinerary', scoped('itinerary:write', ItineraryWriteHandler.put));
router.post('/api/trips/:id/itinerary/preview', scoped('itinerary:write', ItineraryWriteHandler.preview));
router.post('/api/trips/:id/itinerary/apply', scoped('itinerary:write', ItineraryWriteHandler.apply));
router.get('/api/trips/:id/companion-itinerary', CompanionItineraryHandler.get);
router.put('/api/trips/:id', requireAuth, TripsHandler.updateTrip);
router.delete('/api/trips/:id', requireAuth, TripsHandler.deleteTrip);

// Alternative routes for a trip (protected)
router.get('/api/trips/:id/alternatives', requireAuth, TripsHandler.listAlternativeRoutes);
router.put('/api/trips/:id/alternatives', requireAuth, TripsHandler.saveAlternativeRoutes);

// Ride logs (actual GPS tracks) for a trip (protected)
router.post('/api/trips/:tripId/ride-logs', requireAuth, RideLogsHandler.saveRideLog);
router.get('/api/trips/:tripId/ride-logs', scoped('ridelogs:read', RideLogsHandler.listRideLogs));

// Fuel fill-ups (live source of truth for fuel) and fuel status / estimated range
router.get('/api/trips/:tripId/fuel-status', scoped('fuel:rw', FuelFillsHandler.status));
router.get('/api/trips/:tripId/fuel-fills', scoped('fuel:rw', FuelFillsHandler.list));
router.post('/api/trips/:tripId/fuel-fills', scoped('fuel:rw', FuelFillsHandler.create));
router.get('/api/trips/:tripId/fuel-fills/:id', scoped('fuel:rw', FuelFillsHandler.get));
router.put('/api/trips/:tripId/fuel-fills/:id', scoped('fuel:rw', FuelFillsHandler.update));
router.delete('/api/trips/:tripId/fuel-fills/:id', scoped('fuel:rw', FuelFillsHandler.remove));

// Location check-ins ("I'm here") and last known location
router.get('/api/trips/:tripId/last-location', scoped('checkins:rw', CheckinsHandler.lastLocation));
router.get('/api/trips/:tripId/checkins', scoped('checkins:rw', CheckinsHandler.list));
router.post('/api/trips/:tripId/checkins', scoped('checkins:rw', CheckinsHandler.create));
router.delete('/api/trips/:tripId/checkins/:id', scoped('checkins:rw', CheckinsHandler.remove));

// Companion live API (session cookie only, CORS for https://trip.incitat.io only)
router.get('/api/companion/trips/:tripId/live', CompanionLiveHandler.live);
router.post('/api/companion/trips/:tripId/fuel-fills', CompanionLiveHandler.addFill);
router.post('/api/companion/trips/:tripId/checkins', CompanionLiveHandler.addCheckin);
router.get('/api/companion/saved-places', CompanionLiveHandler.savedPlaces);

// Waypoint routes (owner session, or a token with waypoints:rw). The fixed
// /reorder path is registered before /:id so "reorder" is not read as an id.
router.post('/api/trips/:tripId/waypoints', scoped('waypoints:rw', WaypointsHandler.addWaypoint));
router.put('/api/trips/:tripId/waypoints/reorder', scoped('waypoints:rw', WaypointsHandler.reorderWaypoints));
router.put('/api/trips/:tripId/waypoints/:id', scoped('waypoints:rw', WaypointsHandler.updateWaypoint));
router.delete('/api/trips/:tripId/waypoints/:id', scoped('waypoints:rw', WaypointsHandler.deleteWaypoint));

// Places search (protected to limit API key exposure)
router.get('/api/places/search', requireAuth, PlacesHandler.search);

// Saved places: private, per-user places worth revisiting (protected, owner-only).
// Fixed paths are registered before /:id so they are not read as an id.
router.get('/api/saved-places', scoped('places:rw', SavedPlacesHandler.list));
router.post('/api/saved-places', scoped('places:rw', SavedPlacesHandler.create));
router.get('/api/saved-places/export', scoped('places:rw', SavedPlacesHandler.exportAll));
router.post('/api/saved-places/import', scoped('places:rw', SavedPlacesHandler.importAll));
router.get('/api/saved-places/:id', scoped('places:rw', SavedPlacesHandler.get));
router.put('/api/saved-places/:id', scoped('places:rw', SavedPlacesHandler.update));
router.delete('/api/saved-places/:id', scoped('places:rw', SavedPlacesHandler.remove));

// Journal routes (protected)
router.post('/api/trips/:tripId/journal', scoped('journal:write', JournalHandler.addJournalEntry));
router.put('/api/trips/:tripId/journal/:id', scoped('journal:write', JournalHandler.updateJournalEntry));
router.delete('/api/trips/:tripId/journal/:id', requireAuth, JournalHandler.deleteJournalEntry);

// Attachment routes (protected for upload/modify, public for viewing public attachments)
router.post('/api/trips/:tripId/attachments', requireAuth, AttachmentsHandler.uploadAttachment);
router.get('/api/attachments/:id', optionalAuth, AttachmentsHandler.getAttachment);
router.put('/api/attachments/:id', requireAuth, AttachmentsHandler.updateAttachment);
router.delete('/api/attachments/:id', requireAuth, AttachmentsHandler.deleteAttachment);

// Account/data routes
router.post('/api/user/purge', requireAuth, AccountHandler.deleteAllUserData);

// Share routes 
router.post('/api/trips/:id/share', requireAuth, ShareHandler.generateShareLink);

// Short URL public trip API: /api/s/abc123 -> trip JSON data
router.get('/api/s/:shortCode', ShareHandler.getSharedTrip);

// Deploy sanity-check endpoint (no auth)
// Bump DEPLOY_MARKER when you want to verify a new deploy via curl.
router.get('/api/_deploy', () => {
  // The marker is the deploy stamp (BUILD_ID), so it can never go stale by hand.
  return jsonResponse({ ok: true, marker: `deploy-marker:${BUILD_ID}`, now: new Date().toISOString() });
});

// Build version endpoint — lightweight, no auth
// Clients and service workers poll this to detect code updates.
router.get('/api/_build', () => {
  return new Response(JSON.stringify({ build: BUILD_ID }), {
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    },
  });
});

// 404 for unmatched API routes
router.all('/api/*', () => errorResponse('Not found', 404));

// Regex for valid 6-char short codes (alphanumeric only)
const SHORT_CODE_REGEX = /^\/([a-zA-Z0-9]{6})$/;

/**
 * Escape a string for safe inclusion in HTML attribute values
 */
function escapeAttr(str) {
  if (!str) return '';
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Fetch lightweight trip metadata for OG tag injection (title, description, cover image).
 * Runs a single cheap query — no waypoints/journal/route.
 */
async function getTripMeta(env, shortCode) {
  try {
    const trip = await env.RIDE_TRIP_PLANNER_DB.prepare(
      `SELECT t.id, t.name, t.description, t.public_title, t.public_description,
              t.cover_image_url, t.cover_focus_x, t.cover_focus_y,
              (SELECT COUNT(*) FROM waypoints WHERE trip_id = t.id) AS waypoint_count,
              (SELECT a.id FROM attachments a WHERE a.trip_id = t.id AND a.is_private = 0
                AND (a.journal_entry_id IS NULL OR a.journal_entry_id IN (SELECT j.id FROM journal_entries j WHERE j.trip_id = t.id AND j.is_private = 0))
                ORDER BY a.is_cover DESC, a.created_at DESC LIMIT 1) AS cover_attachment_id,
              rd.distance
       FROM trips t
       LEFT JOIN route_data rd ON rd.trip_id = t.id
       WHERE t.short_code = ? AND t.is_public = 1 AND t.private_locked = 0`
    ).bind(shortCode).first();
    if (!trip) return null;

    const title = trip.public_title || trip.name || 'Trip';
    const description = trip.public_description || trip.description || '';
    const coverUrl = trip.cover_image_url
      || (trip.cover_attachment_id ? `${BASE_URL}/api/attachments/${trip.cover_attachment_id}` : null);

    // Build a short summary line for OG description
    const parts = [];
    if (trip.waypoint_count > 0) parts.push(`${trip.waypoint_count} stops`);
    if (trip.distance > 0) {
      const km = (trip.distance / 1000).toFixed(0);
      parts.push(`${km} km`);
    }
    const summary = parts.length ? parts.join(' · ') : '';
    const ogDescription = description
      ? (summary ? `${description.slice(0, 200)} — ${summary}` : description.slice(0, 300))
      : (summary || 'Explore this trip on Ride');

    return { tripId: trip.id, title, ogDescription, coverUrl };
  } catch (err) {
    console.error('getTripMeta error:', err);
    return null;
  }
}

/**
 * Log a share link view to the share_views audit table.
 * Fire-and-forget — errors are swallowed so they never block the page render.
 */
function logShareView(env, ctx, request, shortCode, tripId) {
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
  const userAgent = request.headers.get('user-agent') || '';
  const referrer = request.headers.get('referer') || request.headers.get('referrer') || '';
  const clientHints = JSON.stringify({
    cfCountry: request.headers.get('cf-ipcountry') || undefined,
    uaPlatform: request.headers.get('sec-ch-ua-platform') || undefined,
    uaMobile: request.headers.get('sec-ch-ua-mobile') || undefined,
    acceptLanguage: request.headers.get('accept-language') || undefined,
    cfRay: request.headers.get('cf-ray') || undefined,
  });

  ctx.waitUntil(
    env.RIDE_TRIP_PLANNER_DB.prepare(
      'INSERT INTO share_views (id, trip_id, short_code, viewer_user_id, viewer_label, ip, user_agent, client_hints, referrer) VALUES (?, ?, ?, NULL, \'external\', ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), tripId, shortCode, ip, userAgent, clientHints, referrer)
      .run()
      .catch(err => console.error('share_views insert error:', err))
  );
}

/**
 * Inject trip-specific OG/Twitter meta tags into the static trip.html so social
 * crawlers (which don't execute JS) see the real title, description, and cover image.
 */
function injectMetaTags(html, meta, shortCode) {
  const title = escapeAttr(meta.title);
  const desc = escapeAttr(meta.ogDescription);
  const image = escapeAttr(meta.coverUrl || `${BASE_URL}/icons/og-ride.png`);
  const pageUrl = escapeAttr(`${BASE_URL}/${shortCode}`);

  html = html.replace(/<title>[^<]*<\/title>/, () => `<title>${title} | Ride</title>`);
  html = html.replace(/(<meta\s+name="description"\s+content=")[^"]*(")/,  (m, a, b) => a + desc + b);
  html = html.replace(/(<meta\s+property="og:title"\s+content=")[^"]*(")/,  (m, a, b) => a + title + b);
  html = html.replace(/(<meta\s+property="og:description"\s+content=")[^"]*(")/,  (m, a, b) => a + desc + b);
  html = html.replace(/(<meta\s+property="og:image"\s+content=")[^"]*(")/,  (m, a, b) => a + image + b);
  html = html.replace(/(<meta\s+property="og:url"\s+content=")[^"]*(")/,  (m, a, b) => a + pageUrl + b);
  html = html.replace(/(<meta\s+name="twitter:title"\s+content=")[^"]*(")/,  (m, a, b) => a + title + b);
  html = html.replace(/(<meta\s+name="twitter:description"\s+content=")[^"]*(")/,  (m, a, b) => a + desc + b);
  html = html.replace(/(<meta\s+name="twitter:image"\s+content=")[^"]*(")/,  (m, a, b) => a + image + b);

  return html;
}

function isAdminPage(pathname) {
  return /^\/admin(\.html)?\/?$/.test(pathname || '');
}

/**
 * Add security headers to HTML responses
 */
function addSecurityHeaders(response, pathname = '') {
  const headers = new Headers(response.headers);
  const admin = isAdminPage(pathname);
  headers.set('Content-Security-Policy', buildCsp({ admin, nonce: admin ? '' : makeNonce() }));
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(self), geolocation=(self), microphone=()');
  headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  // Build fingerprint lets clients detect code updates
  headers.set('X-Build-ID', BUILD_ID);
  // NOTE: the CSP nonce above changes on every response, so this ETag does not describe the whole response. Do NOT add
  // 304 / If-None-Match handling for HTML against it: a cached page (old nonce on Cloudflare's snippet) would be paired
  // with a new header nonce and the snippet would be blocked (a harmless console error, but still wrong).
  headers.set('ETag', `"${BUILD_ID}"`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Public health route for the uptime watch: app, ok, version, db only.
    if (url.pathname === '/health') {
      return handleHealth(request, env, { version: BUILD_ID });
    }

    // MCP endpoint (personal access tokens with mcp.connect only). While
    // MCP_ENABLED is not "true" it is not routed at all, so /mcp stays the
    // same plain 404 it has always been.
    if (url.pathname === '/mcp' && mcpEnabled(env)) {
      try {
        return await handleMcpRequest(request, env, ctx);
      } catch (error) {
        console.error('MCP error:', error?.message || error);
        return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' } }), {
          status: 500, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
        });
      }
    }

    // Tracker ingest: its own catch, so a 500 carries no CORS and the log never
    // holds the device secret (it can be in the OsmAnd query string).
    if (url.pathname.startsWith('/api/device/')) {
      try {
        return await router.handle(request, env, ctx);
      } catch (error) {
        return deviceServerError(url.pathname, error);
      }
    }

    // Handle API routes first
    if (url.pathname.startsWith('/api/')) {
      try {
        return await router.handle(request, env, ctx);
      } catch (error) {
        console.error('Worker error:', error);
        return errorResponse('Internal server error', 500);
      }
    }
    
    // Check for root-level short code: ride.incitat.io/abc123
    // Must be exactly 6 alphanumeric characters, no extension
    const shortCodeMatch = url.pathname.match(SHORT_CODE_REGEX);
    if (shortCodeMatch) {
      const shortCode = shortCodeMatch[1];
      
      // Fetch trip metadata for OG tags + existence check in one query
      try {
        const meta = await getTripMeta(env, shortCode);
        
        if (meta) {
          // Log the share link view (fire-and-forget)
          logShareView(env, ctx, request, shortCode, meta.tripId);

          // Valid short code - serve the trip page with injected OG meta tags
          // Use /trip not /trip.html — Cloudflare assets redirects .html to pretty URLs
          const newUrl = new URL('/trip', url.origin);
          newUrl.searchParams.set('trip', shortCode);
          const resp = await env.ASSETS.fetch(new Request(newUrl, request));
          let html = await resp.text();
          html = injectMetaTags(html, meta, shortCode);
          return addSecurityHeaders(new Response(html, {
            status: resp.status,
            headers: { 'Content-Type': 'text/html; charset=utf-8' }
          }));
        }
      } catch (error) {
        console.error('Short code lookup error:', error);
      }
      
      // Invalid short code: if no static file has this name either, show the friendly Trip Not Found page (HTTP 404).
      if (request.method === 'GET') {
        try {
          const probe = await env.ASSETS.fetch(request.clone());
          if (probe.status === 404) {
            const page = await env.ASSETS.fetch(new Request(new URL('/trip', url.origin), { method: 'GET' }));
            if (page.ok) return addSecurityHeaders(new Response(await page.text(), { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }));
          }
        } catch (error) {
          console.error('Not-found page error:', error);
        }
      }
    }
    
    // Legacy support: /t/abc123 redirects to /abc123
    if (url.pathname.match(/^\/t\/[a-zA-Z0-9]{6}$/)) {
      const shortCode = url.pathname.split('/')[2];
      return Response.redirect(`${BASE_URL}/${shortCode}`, 301);
    }
    
    // Legacy support: /trip/abc123 redirects to /abc123
    if (url.pathname.match(/^\/trip\/[a-zA-Z0-9]{6}$/)) {
      const shortCode = url.pathname.split('/')[2];
      return Response.redirect(`${BASE_URL}/${shortCode}`, 301);
    }
    
    // For all other routes, let Pages handle static files (add security headers to HTML)
    const response = await env.ASSETS.fetch(request);
    const ct = response.headers.get('content-type') || '';
    if (ct.includes('text/html')) {
      return addSecurityHeaders(response, url.pathname);
    }
    return response;
  }
};
