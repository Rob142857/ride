/**
 * Journey aggregate helpers.
 *
 * The database still stores the core record in `trips`; these helpers compose
 * that trip with its route, waypoints, journal entries, and attachments into
 * the canonical journey payload used by the app and public share page.
 */

import { BASE_URL } from './utils.js';
import { safeJsonParse } from './handler-utils.js';
import { expandCoordinates, uniqueRouteChoices } from './route-codec.js';
import { tokenHasScope } from './api-tokens.js';

/**
 * The one place a trip row (or owned journey) is shaped for its owner's
 * callers (design-v4 1.1). short_code and short_url are removed when the trip
 * is private_locked (every caller) or the caller's token holds track:write.
 * An itinerary token still gets short_url on an unlocked trip. is_public and
 * private_locked are always present.
 */
export function serializeTrip(trip, context) {
  if (!trip || typeof trip !== 'object') return trip;
  const out = { ...trip, is_public: Number(trip.is_public ?? 0) ? 1 : 0, private_locked: Number(trip.private_locked ?? 0) ? 1 : 0 };
  if (out.private_locked || tokenHasScope(context, 'track:write')) {
    out.short_code = null;
    out.short_url = null;
  } else {
    out.short_url = out.short_code ? `${BASE_URL}/${out.short_code}` : null;
  }
  return out;
}

export function getJourneySettings(settings) {
  return safeJsonParse(settings || '{}', {});
}

export function getShareSettings(settings) {
  const parsed = getJourneySettings(settings);
  const share = parsed.share && typeof parsed.share === 'object' ? parsed.share : {};

  return {
    includeWaypoints: share.includeWaypoints !== false,
    includeRoute: share.includeRoute !== false,
    includePublicNotes: share.includePublicNotes !== false,
    includeGallery: share.includeGallery !== false,
  };
}

export function parseRouteData(routeData) {
  if (!routeData) return null;
  return {
    coordinates: expandCoordinates(safeJsonParse(routeData.coordinates || '[]', [])),
    steps: safeJsonParse(routeData.steps || '[]', []),
    distance: routeData.distance,
    duration: routeData.duration,
  };
}

/**
 * Normalize a stored alternative_routes row into the client route shape,
 * parsing JSON columns (coordinates, steps) into arrays.
 */
export function parseAlternativeRoute(ar) {
  return {
    id: ar.id,
    route_index: ar.route_index ?? ar.alt_idx ?? 0,
    name: ar.name || '',
    summary: ar.summary || '',
    color: ar.color || null,
    distance: ar.distance_meters ?? ar.distance ?? 0,
    distance_meters: ar.distance_meters ?? ar.distance ?? 0,
    duration: ar.duration_seconds ?? ar.duration ?? 0,
    duration_seconds: ar.duration_seconds ?? ar.duration ?? 0,
    is_selected: !!ar.is_selected,
    is_visible: ar.is_visible !== undefined ? !!ar.is_visible : true,
    coordinates: expandCoordinates(safeJsonParse(ar.coordinates || '[]', [])),
    steps: safeJsonParse(ar.steps || '[]', []),
  };
}

export function withAttachmentUrl(attachment) {
  return {
    ...attachment,
    url: `${BASE_URL}/api/attachments/${attachment.id}`,
  };
}

export function serializeOwnedJourney({ trip, waypoints, journal, attachments, routeData, alternativeRoutes }) {
  const parsedAlternatives = (alternativeRoutes || []).map(parseAlternativeRoute);
  const selected = parsedAlternatives.findIndex(route => route.is_selected);
  const choices = uniqueRouteChoices(parsedAlternatives, selected >= 0 ? selected : (trip.active_route_index ?? 0));
  return {
    ...trip,
    settings: getJourneySettings(trip.settings),
    share: getShareSettings(trip.settings),
    short_url: trip.short_code ? `${BASE_URL}/${trip.short_code}` : null,
    waypoints,
    journal: (journal || []).map(entry => ({
      ...entry,
      tags: safeJsonParse(entry.tags || '[]', []),
      location: safeJsonParse(entry.location || 'null', null),
    })),
    attachments: (attachments || []).map(withAttachmentUrl),
    route: parseRouteData(routeData),
    alternativeRoutes: choices.routes,
    active_route_index: choices.activeIndex,
    activeRouteIndex: choices.activeIndex,
  };
}

export function serializePublicJourney({ trip, waypoints, journal, attachments, routeData, alternativeRoutes }) {
  const share = getShareSettings(trip.settings);
  const publicAttachments = (attachments || []).map(withAttachmentUrl);
  const explicitCover = publicAttachments.find(attachment => attachment.is_cover);
  const fallbackCover = publicAttachments.find(attachment => attachment.mime_type?.startsWith('image/'));
  const coverUrl = trip.cover_image_url || explicitCover?.url || fallbackCover?.url || null;
  const excludeCoverId = explicitCover?.id || null;
  const visibleAttachments = share.includeGallery
    ? publicAttachments.filter(attachment => {
        if (excludeCoverId && attachment.id === excludeCoverId) return false;
        if (!share.includePublicNotes && attachment.journal_entry_id) return false;
        return true;
      })
    : [];

  return {
    short_code: trip.short_code,
    title: trip.public_title || trip.name,
    description: trip.public_description || trip.description || '',
    contact: trip.public_contact || null,
    cover_image: coverUrl,
    cover_focus_x: trip.cover_focus_x ?? 50,
    cover_focus_y: trip.cover_focus_y ?? 50,
    created_at: trip.created_at,
    share,
    waypoints: share.includeWaypoints ? (waypoints || []).map(w => ({
      id: w.id,
      name: w.name,
      lat: w.lat,
      lng: w.lng,
      type: w.type,
      sort_order: w.sort_order,
    })) : [],
    journal: share.includePublicNotes ? (journal || []).map(entry => ({
      id: entry.id,
      title: entry.title,
      content: entry.content,
      tags: safeJsonParse(entry.tags || '[]', []),
      created_at: entry.created_at,
    })) : [],
    attachments: visibleAttachments.map(attachment => ({
      id: attachment.id,
      name: attachment.original_name,
      type: attachment.mime_type,
      caption: attachment.caption,
      url: attachment.url,
      journal_entry_id: attachment.journal_entry_id || null,
      waypoint_id: attachment.waypoint_id || null,
    })),
    route: share.includeRoute ? parseRouteData(routeData) : null,
    alternativeRoutes: share.includeRoute ? (alternativeRoutes || []).map(ar => ({
      routeIndex: ar.route_index ?? ar.alt_idx ?? 0,
      alt_idx: ar.route_index ?? ar.alt_idx ?? 0,
      name: ar.name || '',
      summary: ar.summary || '',
      color: ar.color || null,
      distance: ar.distance_meters ?? ar.distance ?? 0,
      duration: ar.duration_seconds ?? ar.duration ?? 0,
      saved: ar.is_selected ? true : (ar.saved ?? false),
      visible: ar.is_visible !== undefined ? !!ar.is_visible : true,
      coordinates: expandCoordinates(safeJsonParse(ar.coordinates || '[]', [])),
    })) : [],
    activeRouteIndex: trip.active_route_index ?? 0,
  };
}
