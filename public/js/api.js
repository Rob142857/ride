/**
 * API Client - handles all backend communication
 *
 * Normalization layer: all server responses go through normalize helpers
 * that map snake_case DB fields → consistent camelCase for the client.
 * The client always works with camelCase; snake_case only exists in API
 * request bodies sent TO the server (which expects them).
 */

function _safeJsonParse(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value);
  } catch (_) {
    return fallback;
  }
}

function _normalizeShareSettings(settings, explicitShare) {
  const share = explicitShare || settings?.share || {};
  return {
    includeWaypoints: share.includeWaypoints !== false,
    includeRoute: share.includeRoute !== false,
    includePublicNotes: share.includePublicNotes !== false,
    includeGallery: share.includeGallery !== false,
  };
}

/** Normalize a single journal entry from server snake_case → client camelCase */
function _normalizeEntry(e) {
  if (!e) return e;
  return {
    ...e,
    isPrivate: !!(e.is_private ?? e.isPrivate),
    waypointId: e.waypoint_id ?? e.waypointId ?? null,
    createdAt: e.created_at ?? e.createdAt,
    updatedAt: e.updated_at ?? e.updatedAt,
    tags: _safeJsonParse(e.tags, []),
    location: _safeJsonParse(e.location, null),
    attachments: e.attachments || [],
  };
}

/** Normalize a single attachment from server snake_case → client camelCase */
function _normalizeAttachment(a) {
  if (!a) return a;
  return {
    ...a,
    journalEntryId: a.journal_entry_id ?? a.journalEntryId ?? null,
    waypointId: a.waypoint_id ?? a.waypointId ?? null,
    originalName: a.original_name ?? a.originalName ?? a.filename,
    mimeType: a.mime_type ?? a.mimeType,
    sizeBytes: a.size_bytes ?? a.sizeBytes,
    isCover: !!(a.is_cover ?? a.isCover),
    isPrivate: !!(a.is_private ?? a.isPrivate),
    createdAt: a.created_at ?? a.createdAt,
  };
}

/** Normalize a single waypoint from server snake_case → client camelCase */
function _normalizeWaypoint(w) {
  if (!w) return w;
  return {
    ...w,
    order: w.sort_order ?? w.order ?? 0,
    createdAt: w.created_at ?? w.createdAt,
  };
}

/** Normalize a full trip (with embedded waypoints, journal, attachments, route) */
function _normalizeTrip(t) {
  if (!t) return t;
  const settings = _safeJsonParse(t.settings, {});
  const share = _normalizeShareSettings(settings, t.share);
  const trip = {
    ...t,
    createdAt: t.created_at ?? t.createdAt,
    updatedAt: t.updated_at ?? t.updatedAt,
    isPublic: !!(t.is_public ?? t.isPublic),
    coverImageUrl: t.cover_image_url ?? t.coverImageUrl ?? '',
    coverFocusX: Number.isFinite(t.cover_focus_x) ? t.cover_focus_x : (Number.isFinite(t.coverFocusX) ? t.coverFocusX : 50),
    coverFocusY: Number.isFinite(t.cover_focus_y) ? t.cover_focus_y : (Number.isFinite(t.coverFocusY) ? t.coverFocusY : 50),
    shortCode: t.short_code ?? t.shortCode ?? null,
    shortUrl: t.short_url ?? t.shortUrl ?? null,
    shareId: t.share_id ?? t.shareId ?? null,
    settings,
    share,
    version: Number(t.version ?? 0),
  };
  // Also keep snake_case aliases for server round-trips (update payloads)
  trip.is_public = trip.isPublic ? 1 : 0;
  trip.cover_image_url = trip.coverImageUrl;
  trip.cover_focus_x = trip.coverFocusX;
  trip.cover_focus_y = trip.coverFocusY;
  trip.short_code = trip.shortCode;
  trip.short_url = trip.shortUrl;
  trip.share_id = trip.shareId;

  if (Array.isArray(trip.waypoints)) trip.waypoints = trip.waypoints.map(_normalizeWaypoint);
  if (Array.isArray(trip.journal)) trip.journal = trip.journal.map(_normalizeEntry);
  if (Array.isArray(trip.attachments)) trip.attachments = trip.attachments.map(_normalizeAttachment);
  if (trip.route) {
    const duration = trip.route.duration ?? trip.route.time ?? null;
    trip.route = { ...trip.route, duration, time: duration, coordinates: trip.route.coordinates || [] };
  }
  // Normalize alternative routes
  trip.alternativeRoutes = Array.isArray(t.alternative_routes) ? t.alternative_routes : (Array.isArray(t.alternativeRoutes) ? t.alternativeRoutes : []);
  trip.activeRouteIndex = t.active_route_index ?? t.activeRouteIndex ?? 0;
  // Keep snake_case aliases for round-trips
  trip.alternative_routes = trip.alternativeRoutes;
  trip.active_route_index = trip.activeRouteIndex;
  return trip;
}

/** Normalize a trip-list item (no embedded children) */
function _normalizeTripSummary(t) {
  if (!t) return t;
  const settings = _safeJsonParse(t.settings, {});
  return {
    ...t,
    createdAt: t.created_at ?? t.createdAt,
    updatedAt: t.updated_at ?? t.updatedAt,
    isPublic: !!(t.is_public ?? t.isPublic),
    shortCode: t.short_code ?? t.shortCode ?? null,
    shortUrl: t.short_url ?? t.shortUrl ?? null,
    settings,
    share: _normalizeShareSettings(settings, t.share),
    // keep snake_case aliases for UI compat
    is_public: !!(t.is_public ?? t.isPublic),
    short_code: t.short_code ?? t.shortCode ?? null,
    short_url: t.short_url ?? t.shortUrl ?? null,
  };
}

const API = {
  baseUrl: '/api',

  /**
   * Make authenticated request
   */
  async request(endpoint, options = {}) {
    const url = `${this.baseUrl}${endpoint}`;

    const isForm = options.body instanceof FormData;
    const defaultHeaders = isForm
      ? {
          'Cache-Control': 'no-cache, no-store, max-age=0, must-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
        }
      : {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, max-age=0, must-revalidate',
          Pragma: 'no-cache',
          Expires: '0',
        };

    const config = {
      ...options,
      headers: {
        ...defaultHeaders,
        ...options.headers,
      },
      credentials: 'include', // Include cookies for session
      cache: 'no-store',
    };

    if (options.body && typeof options.body === 'object' && !isForm) {
      config.body = JSON.stringify(options.body);
    }

    try {
      const response = await fetch(url, config);
      options.onResponse?.(response);
      let data;
      const clonedResponse = response.clone();
      try {
        data = await response.json();
      } catch (_) {
        // Fallback for non-JSON responses (HTML error pages, empty bodies)
        const text = await clonedResponse.text();
        data = text ? { error: text } : {};
      }

      if (!response.ok) {
        // Centralize auth-expired handling so UI can fail-closed.
        if (response.status === 401 && typeof window !== 'undefined') {
          try {
            window.dispatchEvent(new CustomEvent('ride:auth-expired', {
              detail: { endpoint, status: response.status }
            }));
          } catch (_) {
            // ignore
          }
        }

        // Treat server-side failures as a lost connection (fail closed),
        // unless the caller marked the request as quiet (e.g. proxy endpoints
        // whose 5xx doesn't mean *our* server is down).
        if (response.status >= 500 && !options.quiet && typeof window !== 'undefined') {
          try {
            window.dispatchEvent(new CustomEvent('ride:connection-lost', {
              detail: { endpoint, status: response.status, kind: 'server' }
            }));
          } catch (_) {
            // ignore
          }
        }
        const err = new Error(data.error || data.message || `Request failed (${response.status})`);
        err.status = response.status;
        err.body = data;
        err.retryAfter = response.headers?.get?.('Retry-After') ?? null;
        throw err;
      }

      return data;
    } catch (error) {
      if (!options.silent) console.error('API Error:', error);
      // Normalize network failures
      if (!error.status) {
        error.status = 0;
        error.message = error.message || 'Network error';
      }

      if (error.status === 0 && typeof window !== 'undefined') {
        try {
          window.dispatchEvent(new CustomEvent('ride:connection-lost', {
            detail: { endpoint, status: 0, kind: 'network' }
          }));
        } catch (_) {
          // ignore
        }
      }
      throw error;
    }
  },

  // Auth methods
  auth: {
    _session: null,   // which sign-in this page uses (a time from the server, not a secret)
    _seen: null,      // the server's clock when it last confirmed that sign-in
    _signOuts: 0,
    _signOutKey: 'ride_sign_out_pending',

    /** A sign-out the server has not confirmed yet, or null. */
    _pendingSignOut() {
      try { return JSON.parse(localStorage.getItem(this._signOutKey) || 'null'); } catch (_) { return null; }
    },
    _clearPendingSignOut() {
      try { localStorage.removeItem(this._signOutKey); } catch (_) { /* ignore */ }
    },

    /**
     * Is the server's session the one that was signed out, and not a later sign-in? The name decides. A page
     * loaded from an older API never learned the name: then a session begun after the server last confirmed ours
     * is a later one. When neither is known the sign-out wins: signing in again is a small cost, staying signed in is not.
     */
    _isSignedOut(pending, { session, since }) {
      if (pending.session && session) return pending.session === session;
      return !(pending.seen && since > pending.seen);
    },

    /** The signed-in user, or null. A sign-out made with no signal is finished here, before any session is used again. */
    async getUser() {
      const signOuts = this._signOuts;
      let data, seen;
      try {
        // The header has whole seconds; two more keep our own sign-in from looking newer than it is.
        data = await API.request('/auth/me', { silent: true, onResponse: r => { seen = Date.parse(r.headers?.get?.('Date')) + 2000 || null; } });
      } catch (err) {
        if (err.status === 401) { this._clearPendingSignOut(); return null; }
        if (this._pendingSignOut()) return null;
        throw err;
      }
      const pending = this._pendingSignOut();
      if (pending && this._isSignedOut(pending, data)) {
        try {
          await API.request('/auth/logout', { method: 'POST', silent: true });
          this._clearPendingSignOut();
        } catch (_) { /* still pending: the next check tries again */ }
        return null;
      }
      if (pending) this._clearPendingSignOut(); // a newer sign-in: it stays
      else if (signOuts !== this._signOuts) return null; // signed out while this was being asked
      this._session = data.session ?? null;
      this._seen = seen;
      return data.user;
    },

    loginUrl(provider, returnTo) {
      const suffix = returnTo ? `?return=${encodeURIComponent(returnTo)}` : '';
      return `${API.baseUrl}/auth/login/${provider}${suffix}`;
    },

    async logout() {
      this._signOuts++;
      try { localStorage.removeItem('ride_offline_copy_v1'); } catch (_) { /* ignore */ }
      try { localStorage.setItem(this._signOutKey, JSON.stringify(this._session ? { session: this._session } : { session: null, seen: this._seen })); } catch (_) { /* ignore */ }
      await API.request('/auth/logout', { method: 'POST' });
      this._clearPendingSignOut();
    },
  },

  // Trip methods
  trips: {
    async list() {
      const data = await API.request('/trips');
      return (data.trips || []).map(_normalizeTripSummary);
    },

    async get(id) {
      const data = await API.request(`/trips/${id}`);
      return _normalizeTrip(data.trip);
    },

    async create(tripData) {
      const data = await API.request('/trips', {
        method: 'POST',
        body: tripData,
      });
      return _normalizeTrip(data.trip);
    },

    async update(id, tripData, options = {}) {
      const data = await API.request(`/trips/${id}`, {
        method: 'PUT',
        body: tripData,
        ...(options || {}),
      });
      return _normalizeTrip(data.trip);
    },

    async delete(id) {
      await API.request(`/trips/${id}`, { method: 'DELETE' });
    },

    async share(id) {
      const data = await API.request(`/trips/${id}/share`, { method: 'POST' });
      return data;
    },

    async saveAlternativeRoutes(id, routes, options = {}) {
      const data = await API.request(`/trips/${id}/alternatives`, {
        method: 'PUT',
        body: { routes },
        ...(options || {}),
      });
      return data;
    },
  },

  // Waypoint methods
  waypoints: {
    async add(tripId, waypointData, options = {}) {
      return await API.request(`/trips/${tripId}/waypoints`, {
        method: 'POST',
        body: waypointData,
        ...(options || {}),
      });
    },

    async update(tripId, waypointId, waypointData, options = {}) {
      return await API.request(`/trips/${tripId}/waypoints/${waypointId}`, {
        method: 'PUT',
        body: waypointData,
        ...(options || {}),
      });
    },

    async delete(tripId, waypointId, options = {}) {
      return await API.request(`/trips/${tripId}/waypoints/${waypointId}`, {
        method: 'DELETE',
        ...(options || {}),
      });
    },

    async reorder(tripId, orderArray, options = {}) {
      return await API.request(`/trips/${tripId}/waypoints/reorder`, {
        method: 'PUT',
        body: { order: orderArray },
        ...(options || {}),
      });
    },
  },

  // Journal methods
  journal: {
    async add(tripId, entryData) {
      const data = await API.request(`/trips/${tripId}/journal`, {
        method: 'POST',
        body: entryData,
      });
      return _normalizeEntry(data.entry);
    },

    async update(tripId, entryId, entryData) {
      const data = await API.request(`/trips/${tripId}/journal/${entryId}`, {
        method: 'PUT',
        body: entryData,
      });
      return _normalizeEntry(data.entry);
    },

    async delete(tripId, entryId) {
      await API.request(`/trips/${tripId}/journal/${entryId}`, {
        method: 'DELETE',
      });
    },
  },

  // Attachment methods
  attachments: {
    async upload(tripId, file, options = {}) {
      const formData = new FormData();
      formData.append('file', file);
      if (options.is_cover !== undefined) formData.append('is_cover', options.is_cover ? 'true' : 'false');
      if (options.is_private !== undefined) formData.append('is_private', options.is_private ? 'true' : 'false');
      if (options.caption !== undefined) formData.append('caption', String(options.caption || ''));
      if (options.journal_entry_id) formData.append('journal_entry_id', options.journal_entry_id);
      if (options.waypoint_id) formData.append('waypoint_id', options.waypoint_id);

      const data = await API.request(`/trips/${tripId}/attachments`, {
        method: 'POST',
        body: formData,
        headers: options.headers || {},
      });
      return _normalizeAttachment(data.attachment);
    },

    async delete(attachmentId, options = {}) {
      return API.request(`/attachments/${attachmentId}`, {
        method: 'DELETE',
        headers: options.headers || {},
      });
    },

    async update(attachmentId, data) {
      const result = await API.request(`/attachments/${attachmentId}`, {
        method: 'PUT',
        body: data,
      });
      return _normalizeAttachment(result.attachment);
    },
  },

  // Places search (Google Places via backend proxy)
  places: {
    async search(query, options = {}) {
      const params = new URLSearchParams({ q: query });
      if (options.lat != null && options.lng != null) {
        params.set('lat', options.lat);
        params.set('lng', options.lng);
      }
      if (options.radius) params.set('radius', options.radius);
      if (options.region) params.set('region', options.region);
      const data = await API.request(`/places/search?${params}`, { quiet: true });
      return data.results || [];
    },
  },

  // Ride logs — actual GPS tracks recorded during navigation
  rideLogs: {
    async save(tripId, logData) {
      const data = await API.request(`/trips/${tripId}/ride-logs`, {
        method: 'POST',
        body: logData,
      });
      return data;
    },

    async list(tripId) {
        const logs = [];
        let offset = 0;
        do {
          const data = await API.request(`/trips/${tripId}/ride-logs?offset=${offset}`);
          logs.push(...(data.logs || []));
          const next = data.next_offset;
          offset = Number.isInteger(next) && next > offset ? next : null;
        } while (offset !== null);
        return logs;
    },
  },

  // Saved places — private, per-user places worth revisiting (owner-only)
  savedPlaces: {
    async list() {
      const data = await API.request('/saved-places');
      return data.places || [];
    },

    async create(place) {
      const data = await API.request('/saved-places', { method: 'POST', body: place });
      return data.place;
    },

    async update(id, patch) {
      const data = await API.request(`/saved-places/${encodeURIComponent(id)}`, { method: 'PUT', body: patch });
      return data.place;
    },

    async remove(id) {
      return API.request(`/saved-places/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    async exportAll() {
      return API.request('/saved-places/export');
    },

    async importAll(file) {
      return API.request('/saved-places/import', { method: 'POST', body: file });
    },
  },

  // Personal access tokens (session only). The secret comes back once, on create.
  tokens: {
    async list() {
      return API.request('/tokens');
    },

    async create({ name, scopes, expiresInDays }) {
      return API.request('/tokens', { method: 'POST', body: { name, scopes, expires_in_days: expiresInDays } });
    },

    async revoke(id) {
      const data = await API.request(`/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return data.token;
    },
  },

  // Bike trackers (session only). The device secret comes back once, on create.
  devices: {
    async list() {
      return API.request('/devices');
    },

    async create({ name, bikeName, tripId }) {
      return API.request('/devices', { method: 'POST', body: { name, bike_name: bikeName || null, trip_id: tripId || null } });
    },

    async update(id, changes) {
      const data = await API.request(`/devices/${encodeURIComponent(id)}`, { method: 'PUT', body: changes });
      return data.device;
    },

    async setArmed(id, armed) {
      const data = await API.request(`/devices/${encodeURIComponent(id)}/${armed ? 'arm' : 'disarm'}`, { method: 'POST' });
      return data.device;
    },

    async revoke(id) {
      const data = await API.request(`/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
      return data.device;
    },
  },

  // Fuel fill-ups and estimated range for a trip
  fuel: {
    async add(tripId, fill) {
      return API.request(`/trips/${encodeURIComponent(tripId)}/fuel-fills`, { method: 'POST', body: fill });
    },

    async list(tripId) {
      const data = await API.request(`/trips/${encodeURIComponent(tripId)}/fuel-fills`);
      return data.fills || [];
    },

    async status(tripId) {
      return API.request(`/trips/${encodeURIComponent(tripId)}/fuel-status`, { silent: true });
    },
  },

  // "I'm here" check-ins and last known location for a trip
  checkins: {
    async add(tripId, checkin) {
      const data = await API.request(`/trips/${encodeURIComponent(tripId)}/checkins`, { method: 'POST', body: checkin });
      return data.checkin;
    },

    async lastLocation(tripId) {
      return API.request(`/trips/${encodeURIComponent(tripId)}/last-location`, { silent: true });
    },
  },
};
