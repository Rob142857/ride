/**
 * App Core — state, init, shared utilities
 * Controllers (auth, trip, waypoint, journal, ride) extend this object via Object.assign.
 */
const App = {
  currentTrip: null,
  currentUser: null,
  isOnline: true,
  useCloud: false,
  isSharedView: false,
  isRiding: false,
  isRefreshing: false,
  _activeUploads: 0,
  rideVisitedWaypoints: null,
  rideRerouting: false,
  offRouteCounter: 0,
  lastRerouteAt: 0,
  loginPromptShown: false,
  tripDetailId: null,
  tripListCache: [],
  tripDataCache: {},
  waypointSaveToastAt: 0,
  isReorderingWaypoints: false,
  tripWriteClock: {},
  _waypointHistory: [],
  _waypointHistoryIndex: -1,

  /* --- Waypoint history (undo / redo) --- */

  /** Return a deep clone of the given waypoints array */
  _cloneWaypoints(waypoints) {
    return (waypoints || []).map(wp => ({ ...wp }));
  },

   /** Reset the waypoints history stack. Call whenever a trip is loaded. */
   _resetWaypointHistory() {
     this._waypointHistory = [];
     this._waypointHistoryIndex = -1;
     if (this.currentTrip?.waypoints) {
       this._waypointHistory.push(this._cloneWaypoints(this.currentTrip.waypoints));
       this._waypointHistoryIndex = 0;
     }
     this._updateUndoRedoButtons();
   },

   /** Test whether two waypoint arrays represent the same edits (for refresh preservation). */
   _waypointsEqual(a, b) {
     const left = (a || []).slice().sort((x, y) => x.id.localeCompare(y.id));
     const right = (b || []).slice().sort((x, y) => x.id.localeCompare(y.id));
     if (left.length !== right.length) return false;
     return left.every((wp, i) => {
       const other = right[i];
       if (!wp || !other) return false;
       return wp.id === other.id &&
         wp.order === other.order &&
         Math.abs((wp.lat ?? 0) - (other.lat ?? 0)) < 1e-8 &&
         Math.abs((wp.lng ?? 0) - (other.lng ?? 0)) < 1e-8;
     });
   },

   /**
    * If a new/refresh response has the same waypoints as the currently edited trip,
    * preserve the user's undo/redo stack so refreshes don't silently wipe history.
    * Returns a clone of the stack/index, or null if nothing to preserve.
    */
   _preserveWaypointHistoryIfUnchanged(newTrip) {
     if (!newTrip?.id || newTrip.id !== this.currentTrip?.id) return null;
     if (!this._waypointsEqual(this.currentTrip.waypoints, newTrip.waypoints)) return null;
     return {
       stack: this._waypointHistory.map(s => this._cloneWaypoints(s)),
       index: this._waypointHistoryIndex
     };
   },

   /** Restore a preserved history stack (used after loadTripData resets history). */
   _restoreWaypointHistory(saved) {
     if (!saved || !Array.isArray(saved.stack)) return;
     this._waypointHistory = saved.stack;
     this._waypointHistoryIndex = Math.max(0, Math.min(saved.index, saved.stack.length - 1));
     this._updateUndoRedoButtons();
   },

  /** Push current waypoints state onto the history stack, truncating any redo branch */
  _pushWaypointHistory() {
    if (!this.currentTrip) return;
    const snapshot = this._cloneWaypoints(this.currentTrip.waypoints);
    // Truncate any redo entries ahead of the current position
    if (this._waypointHistoryIndex < this._waypointHistory.length - 1) {
      this._waypointHistory = this._waypointHistory.slice(0, this._waypointHistoryIndex + 1);
    }
    this._waypointHistory.push(snapshot);
    this._waypointHistoryIndex++;
    // Limit history depth to 30 to avoid memory bloat
    if (this._waypointHistory.length > 30) {
      this._waypointHistory.shift();
      this._waypointHistoryIndex--;
    }
    this._updateUndoRedoButtons();
  },

  /** Restore waypoints from a history snapshot and refresh UI */
  _restoreWaypointsFromHistory(waypoints) {
    if (!this.currentTrip) return;
    this.currentTrip.waypoints = this._cloneWaypoints(waypoints);
    if (!this.currentTrip.settings || typeof this.currentTrip.settings !== 'object') {
      this.currentTrip.settings = {};
    }
    this.currentTrip.settings.waypoint_order = this.currentTrip.waypoints.map(w => w.id);
    UI.renderWaypoints(this.currentTrip.waypoints);
    MapManager.updateWaypoints(this.currentTrip.waypoints);
    if (this.currentTrip.waypoints.length >= 2) {
      MapManager.updateRoute(this.currentTrip.waypoints);
    } else {
      MapManager.clearRoute();
    }
  },

  undoWaypointChange() {
    if (this._waypointHistoryIndex <= 0) return;
    this._waypointHistoryIndex--;
    this._restoreWaypointsFromHistory(this._waypointHistory[this._waypointHistoryIndex]);
    this._updateUndoRedoButtons();
  },

  redoWaypointChange() {
    if (this._waypointHistoryIndex >= this._waypointHistory.length - 1) return;
    this._waypointHistoryIndex++;
    this._restoreWaypointsFromHistory(this._waypointHistory[this._waypointHistoryIndex]);
    this._updateUndoRedoButtons();
  },

  _updateUndoRedoButtons() {
     const undoBtn = document.getElementById('undoWaypointBtn');
     const redoBtn = document.getElementById('redoWaypointBtn');
     const hasUndo = this._waypointHistoryIndex > 0;
     const hasRedo = this._waypointHistoryIndex < this._waypointHistory.length - 1;
     if (undoBtn) {
       undoBtn.disabled = !hasUndo;
       undoBtn.setAttribute('aria-disabled', hasUndo ? 'false' : 'true');
       undoBtn.title = hasUndo ? 'Undo last waypoint change' : 'Nothing to undo';
       undoBtn.classList.toggle('has-history', hasUndo);
     }
     if (redoBtn) {
       redoBtn.disabled = !hasRedo;
       redoBtn.setAttribute('aria-disabled', hasRedo ? 'false' : 'true');
       redoBtn.title = hasRedo ? 'Redo waypoint change' : 'Nothing to redo';
       redoBtn.classList.toggle('has-history', hasRedo);
     }
   },

  /* --- /Waypoint history --- */

  async init() {
    this.isOnline = navigator.onLine;
    window.addEventListener('online', () => this.handleOnlineChange(true));
    window.addEventListener('offline', () => this.handleOnlineChange(false));

    UI.init();
    MapManager.init();

    const urlParams = new URLSearchParams(window.location.search);
    const sharedTripId = urlParams.get('trip');
    const ownerTripId = urlParams.get('openTrip');
    const selectedStopId = urlParams.get('stop');
    const isEmbed = urlParams.get('embed') === 'true';
    const authError = urlParams.get('error');
    const authErrorDesc = urlParams.get('error_description');
    this.isSharedView = !!sharedTripId;
    window.RideInsights?.track(sharedTripId ? 'share_page_view' : 'view_change');

    const landingSeen = (() => {
      try { return localStorage.getItem('ride_landing_seen') === '1'; } catch (_) { return true; }
    })();
    if (!landingSeen && !this.isSharedView && !isEmbed) {
      UI.showLandingGate();
    }

    await this.checkAuth();
    Storage.clearTrips();

    window.addEventListener('ride:auth-expired', () => this.handleAuthExpired());
    window.addEventListener('ride:connection-lost', (e) => this.handleConnectionLost(e?.detail));
    window.addEventListener('beforeunload', (e) => {
      if (this._activeUploads > 0) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    this.configureLoginLinks();
    if (!this.isSharedView) this.showLoginPromptIfNeeded();

    this.bindUserButton();
    this.bindTripDetails();
    this.bindEvents();
    this.bindSessionRefresh();

    if (authError) this.handleAuthErrorFromUrl(authError, authErrorDesc);

    if (sharedTripId) {
      await this.loadSharedTrip(sharedTripId, isEmbed);
    } else if (ownerTripId && this.useCloud && this.currentUser) {
      try {
        const trip = await API.trips.get(ownerTripId);
        this.loadTripData(trip);
        UI.switchView('map');
        const selected = trip.waypoints?.find(waypoint => waypoint.id === selectedStopId);
        if (selected) MapManager.map?.setView([selected.lat, selected.lng], 12);
      } catch (error) {
        UI.showToast(error.status === 403 || error.status === 404 ? 'This trip is not available in your account.' : 'Could not open this trip. Try again online.', 'error');
        await this.loadInitialTrip();
        UI.switchView('trips');
      }
    } else if (await this._openOfflineCopy()) {
      // No connection at start-up: the last opened trip is showing, read-only.
    } else {
      await this.loadInitialTrip();
      // First visit: keep the map (with the sample ride) showing behind the welcome card; Begin returns to Trips.
      UI.switchView(UI.isLandingGateVisible() ? 'map' : 'trips');
    }

    this.refreshTripsList();
  },

  /* --- Shared utilities --- */

  handleOnlineChange(online) {
    this.isOnline = online;
    if (online) {
      UI.showToast('Back online', 'success');
      this.flushPendingRides?.();
    } else if (!this.isRiding && (this.currentUser || this._offlineReadOnly)) {
      this._showOfflineNotice(this._offlineReadOnly ? 'copy' : 'network'); // the top bar says it; no second message below
    } else {
      UI.showToast('You are offline', 'info'); // signed out, or riding (the bar is hidden then)
    }
  },

  /* --- Offline copy of the last opened trip (Rob 22 Dec: "Yes, keep last trip") ---
     One trip, on this phone only, for the signed-in user only, read-only when used.
     Removed on sign-out, session expiry and account switch. */
  _offlineKey: 'ride_offline_copy_v1',

  /** The trip with its chosen route kept once and its line packed as small steps. Every point stays, to 6 decimals (about 10 cm). */
  _packOfflineTrip(trip) {
    const others = trip.alternativeRoutes || trip.alternative_routes || [];
    const chosen = trip.route?.coordinates?.length ? trip.route : others[trip.activeRouteIndex ?? trip.active_route_index ?? 0];
    // Working fields (all start with _) hold the routes again and are rebuilt when needed.
    const plain = object => Object.fromEntries(Object.entries(object).filter(([key]) => !key.startsWith('_')));
    const route = chosen ? plain(chosen) : trip.route;
    const line = route?.coordinates;
    if (Array.isArray(line) && line.every(p => p && Object.keys(p).length === 2 && Number.isFinite(p.lat) && Number.isFinite(p.lng))) {
      let lat = 0, lng = 0;
      route.packed = line.map(p => {
        const y = Math.round(p.lat * 1e6), x = Math.round(p.lng * 1e6);
        const step = `${y - lat},${x - lng}`;
        lat = y; lng = x;
        return step;
      }).join(' ');
      delete route.coordinates;
    }
    return { ...plain(trip), route, alternatives: undefined, alternativeRoutes: [], alternative_routes: [], activeRouteIndex: 0, active_route_index: 0 };
  },

  _unpackOfflineTrip(trip) {
    if (typeof trip?.route?.packed !== 'string') return trip;
    const { packed, ...route } = trip.route;
    let lat = 0, lng = 0;
    route.coordinates = packed ? packed.split(' ').map(step => {
      const [y, x] = step.split(',').map(Number);
      lat += y; lng += x;
      return { lat: lat / 1e6, lng: lng / 1e6 };
    }) : [];
    return { ...trip, route };
  },

  _saveOfflineCopy(trip) {
    try {
      if (this.isSharedView || !trip?.id || !this.currentUser?.id || this._offlineReadOnly) return;
      this._clearOfflineCopy(); // never keep an older trip as the "last opened" if this one cannot be saved
      const text = JSON.stringify({ userId: this.currentUser.id, savedAt: new Date().toISOString(), trip: this._packOfflineTrip(trip) });
      if (text.length > 1500000) return this._tellNoOfflineCopy(trip.id); // too big for phone storage: keep nothing rather than half
      localStorage.setItem(this._offlineKey, text);
      this._noOfflineCopyTold = null;
      this._hideOfflineNote();
    } catch (_) { this._tellNoOfflineCopy(trip?.id); } // storage full or blocked: no offline copy, nothing else changes
  },

  /** Said once for each trip, not after every edit. Its own bar, because the next toast would wipe it. */
  _tellNoOfflineCopy(tripId) {
    if (this._noOfflineCopyTold === tripId) return;
    this._noOfflineCopyTold = tripId;
    const note = this._offlineBox('offlineNote');
    note.textContent = "This trip isn't saved for offline. You will need a connection to open it.";
    note.classList.add('show');
    clearInterval(this._offlineNoteTimer);
    // Ten seconds that can be seen: a page busy drawing a huge trip gives one tick for the whole stall,
    // and a phone in a pocket, the ride screen (which hides the note) or a dialog over it gives none.
    let seen = 0;
    this._offlineNoteTimer = setInterval(() => {
      if (document.visibilityState === 'hidden' || this.isRiding || this._dialogOpen()) return;
      if (++seen > 10) this._hideOfflineNote();
    }, 1000);
  },

  /** A dialog, the sign-in or welcome screen, or the phone menu lies over the page. */
  _dialogOpen() {
    return [...document.querySelectorAll('.modal:not(.hidden), [aria-modal="true"]:not(.hidden), #menuOverlay:not(.hidden)')]
      .some(cover => cover.getClientRects().length > 0);
  },

  _hideOfflineNote() {
    clearInterval(this._offlineNoteTimer);
    this._offlineNoteTimer = null;
    document.getElementById('offlineNote')?.classList.remove('show');
  },

  _clearOfflineCopy() {
    try { localStorage.removeItem(this._offlineKey); } catch (_) { /* ignore */ }
  },

  /** Open the saved copy read-only when the sign-in check failed for a connection reason. */
  /** A copy that belongs to someone else is removed the moment a different user is signed in. */
  _dropOfflineCopyOfOtherUser(userId) {
    try {
      const saved = JSON.parse(localStorage.getItem(this._offlineKey) || 'null');
      if (saved && saved.userId !== userId) this._clearOfflineCopy();
    } catch (_) { this._clearOfflineCopy(); }
  },

  async _openOfflineCopy() {
    try {
      if (this.currentUser || this._authState !== 'ERROR') return false;
      const saved = JSON.parse(localStorage.getItem(this._offlineKey) || 'null');
      if (!saved?.trip?.id || !saved.userId) return false;
      this._offlineReadOnly = true;
      this.loadTripData(this._unpackOfflineTrip(saved.trip));
      UI.hideAuthGate();
      UI.clearToast(); // the failed sign-in check spoke at the bottom; the top bar replaces it
      UI.switchView('map');
      this._showOfflineNotice('copy');
      return true;
    } catch (_) {
      this._offlineReadOnly = false;
      return false;
    }
  },

  ensureEditable(action = 'make changes') {
    if (this._offlineReadOnly) {
      UI.showToast('Offline copy: read-only until you are back online.', 'info');
      return false;
    }
    if (!this.currentUser || !this.useCloud) {
      UI.showToast(`Sign in to ${action}.`, 'error');
      this._showGate('Signed out');
      return false;
    }
    if (!this.isOnline) {
      UI.showToast('Offline. Editing is disabled until you reconnect.', 'error');
      return false;
    }
    return true;
  },

  normalizeTrip(trip) {
    if (!trip) return trip;
    const normalized = { ...trip };
    // Ensure camelCase aliases exist (API normalizer handles most, but locally-created trips may not have them)
    if (!normalized.createdAt && normalized.created_at) normalized.createdAt = normalized.created_at;
    if (!normalized.updatedAt && normalized.updated_at) normalized.updatedAt = normalized.updated_at;
    if (normalized.waypoints) normalized.waypoints = Trip.normalizeWaypointOrder(normalized.waypoints);
    if (normalized.route) {
      const duration = normalized.route.duration ?? normalized.route.time ?? null;
      normalized.route = {
        ...normalized.route, duration, time: duration,
        coordinates: normalized.route.coordinates || []
      };
    }
    // Ensure cover focus defaults
    if (!Number.isFinite(normalized.coverFocusX)) normalized.coverFocusX = normalized.cover_focus_x ?? 50;
    if (!Number.isFinite(normalized.coverFocusY)) normalized.coverFocusY = normalized.cover_focus_y ?? 50;
    normalized.cover_focus_x = normalized.coverFocusX;
    normalized.cover_focus_y = normalized.coverFocusY;
    // Ensure coverImageUrl alias
    if (!normalized.coverImageUrl) normalized.coverImageUrl = normalized.cover_image_url || '';
    normalized.cover_image_url = normalized.coverImageUrl;
    // Normalize alternative routes
    if (!Array.isArray(normalized.alternativeRoutes)) {
      normalized.alternativeRoutes = Array.isArray(normalized.alternative_routes) ? normalized.alternative_routes : [];
    }
    normalized.activeRouteIndex = normalized.active_route_index ?? normalized.activeRouteIndex ?? 0;
    normalized.alternative_routes = normalized.alternativeRoutes;
    normalized.active_route_index = normalized.activeRouteIndex;
    return normalized;
  },

  getTripSortTimestamp(trip) {
    const ts = trip?.updatedAt || trip?.createdAt;
    return ts ? new Date(ts).getTime() : 0;
  },

  formatDistance(m) { return RideUtils.formatDistance(m); },
  formatDuration(s) { return RideUtils.formatDuration(s); },

  /** Clear all trip-related UI (used on logout / auth fail) */
  _clearTripUI() {
    this.endRideForTripSwitch?.();
    this.currentTrip = null;
    this._hideOfflineNote(); // no trip open, so nothing to warn about; the next open may warn again
    this._noOfflineCopyTold = null;
    this.tripListCache = [];
    MapManager.clear();
    UI.renderTrips([], null);
    UI.renderWaypoints([]);
    UI.renderJournal([]);
    UI.updateTripTitle('');
    UI.updateTripStats(null);
  },

  /* --- Event binding --- */

  bindEvents() {
    this.bindJournalAttachmentPicker();
    this.bindWaypointDetails();
    this.bindRideControls();
  },

  bindTripDetails() {
    const form = document.getElementById('tripDetailsForm');
    const copyBtn = document.getElementById('tripDetailCopy');
    const coverFileInput = document.getElementById('tripDetailCoverFile');
    const coverFileBtn = document.getElementById('tripDetailCoverFileBtn');
    const coverFileName = document.getElementById('tripDetailCoverFileName');
    const coverInput = document.getElementById('tripDetailCover');

    if (form) form.addEventListener('submit', e => { e.preventDefault(); this.saveTripDetails(); });
    if (coverFileBtn && coverFileInput) {
      coverFileBtn.addEventListener('click', () => coverFileInput.click());
      coverFileInput.addEventListener('change', () => {
        const file = coverFileInput.files?.[0];
        if (coverFileName) coverFileName.textContent = file?.name || '';
        // Show local preview immediately via blob URL
        if (file && file.type.startsWith('image/')) {
          if (this._coverBlobUrl) URL.revokeObjectURL(this._coverBlobUrl);
          this._coverBlobUrl = URL.createObjectURL(file);
          this.updateCoverFocusUI();
        }
      });
    }
    if (coverInput) coverInput.addEventListener('input', () => {
      // Clear blob preview when user types a URL manually
      if (this._coverBlobUrl) { URL.revokeObjectURL(this._coverBlobUrl); this._coverBlobUrl = null; }
      this.updateCoverFocusUI();
    });

    // Wire 2-D focal-point picker (click/drag to set focus)
    const picker = document.getElementById('tripDetailCoverFocusPicker');
    if (picker) {
      const applyPointer = (clientX, clientY) => {
        const rect = picker.getBoundingClientRect();
        const x = Math.round(Math.max(0, Math.min(100, (clientX - rect.left) / rect.width * 100)));
        const y = Math.round(Math.max(0, Math.min(100, (clientY - rect.top) / rect.height * 100)));
        const fx = document.getElementById('tripDetailCoverFocusX');
        const fy = document.getElementById('tripDetailCoverFocusY');
        if (fx) fx.value = x;
        if (fy) fy.value = y;
        this.updateCoverFocusUI();
      };
      let _pickerDragging = false;
      picker.addEventListener('mousedown', (e) => {
        _pickerDragging = true;
        picker.classList.add('is-dragging');
        applyPointer(e.clientX, e.clientY);
        e.preventDefault();
      });
      picker.addEventListener('touchstart', (e) => {
        _pickerDragging = true;
        picker.classList.add('is-dragging');
        applyPointer(e.touches[0].clientX, e.touches[0].clientY);
      }, { passive: true });
      document.addEventListener('mousemove', (e) => { if (_pickerDragging) applyPointer(e.clientX, e.clientY); });
      document.addEventListener('touchmove', (e) => { if (_pickerDragging) applyPointer(e.touches[0].clientX, e.touches[0].clientY); }, { passive: true });
      const stopPick = () => { _pickerDragging = false; picker.classList.remove('is-dragging'); };
      document.addEventListener('mouseup', stopPick);
      document.addEventListener('touchend', stopPick);
    }

    if (copyBtn) {
      copyBtn.addEventListener('click', async () => {
        const input = document.getElementById('tripDetailLink');
        if (!input?.value) { UI.showToast('No link to copy yet', 'info'); return; }
        try {
          await navigator.clipboard.writeText(input.value);
          UI.showToast('Link copied', 'success');
        } catch (err) { console.error(err); UI.showToast('Copy failed', 'error'); }
      });
    }
    this.updateCoverFocusUI();
  },

  updateCoverFocusUI() {
    const coverInput = document.getElementById('tripDetailCover');
    const img = document.getElementById('tripDetailCoverFocusImg');
    const dot = document.getElementById('tripDetailCoverFocusDot');
    const emptyState = document.getElementById('tripDetailCoverFocusEmpty');
    const focusXInput = document.getElementById('tripDetailCoverFocusX');
    const focusYInput = document.getElementById('tripDetailCoverFocusY');
    const xRaw = Number(focusXInput?.value);
    const yRaw = Number(focusYInput?.value);
    const x = Number.isFinite(xRaw) ? xRaw : 50;
    const y = Number.isFinite(yRaw) ? yRaw : 50;
    // Prefer local blob preview (file just picked), then fall back to URL input
    const imageUrl = this._coverBlobUrl || coverInput?.value?.trim() || '';
    const hasImage = !!imageUrl;
    if (img) {
      img.src = imageUrl || '';
      img.style.objectPosition = `${x}% ${y}%`;
    }
    if (dot) {
      dot.style.display = hasImage ? 'block' : 'none';
      dot.style.left = `${x}%`;
      dot.style.top = `${y}%`;
    }
    if (emptyState) emptyState.style.display = hasImage ? 'none' : 'flex';
  },

  /* --- Import & share --- */

  async importTrip() {
    if (this._importInProgress) return;
    if (!this.useCloud || !this.currentUser) {
      UI.showToast('Login to import trips to your account.', 'error');
      return;
    }
    this._importInProgress = true;
    try {
      const trip = await Share.importFromFile();
      const fullTrip = await Share.importToCloud(trip);
      this.loadTripData(fullTrip);
      this.bumpTripToTop(fullTrip.id);
      await this.refreshTripsList();
      UI.showToast(`Imported: ${trip.name}`, 'success');
    } catch (err) {
      if (err.partialTripId) {
        try { this.loadTripData(await API.trips.get(err.partialTripId)); await this.refreshTripsList(); } catch {}
      }
      UI.showToast(err.message || 'Failed to import trip', 'error');
    } finally {
      this._importInProgress = false;
    }
  },

  async loadSharedTrip(shareId, isEmbed) {
    try {
      let sharedData;
      if (this.useCloud) {
        const res = await API.request(`/s/${shareId}`);
        sharedData = res.trip || res;
      } else {
        sharedData = Share.loadSharedTrip(shareId);
      }
      if (sharedData) {
        const trip = Trip.create(sharedData.name);
        trip.waypoints = Trip.normalizeWaypointOrder(sharedData.waypoints || []);
        trip.journal = (sharedData.journal || []).map(e => ({
          ...e,
          isPrivate: !!(e.is_private ?? e.isPrivate),
          createdAt: e.created_at ?? e.createdAt,
          updatedAt: e.updated_at ?? e.updatedAt,
          tags: Array.isArray(e.tags) ? e.tags : [],
          attachments: e.attachments || [],
        }));
        trip.shareId = sharedData.share_id ?? sharedData.shareId;
        trip.share_id = trip.shareId;
        trip.shortCode = sharedData.short_code ?? sharedData.shortCode;
        trip.short_code = trip.shortCode;
        trip.isPublic = !!(sharedData.is_public ?? sharedData.isPublic);
        trip.is_public = trip.isPublic ? 1 : 0;
        trip.coverImageUrl = sharedData.cover_image_url || sharedData.coverImageUrl || sharedData.cover_image || '';
        trip.cover_image_url = trip.coverImageUrl;
        trip.coverFocusX = Number.isFinite(sharedData.cover_focus_x) ? sharedData.cover_focus_x : (sharedData.coverFocusX ?? 50);
        trip.cover_focus_x = trip.coverFocusX;
        trip.coverFocusY = Number.isFinite(sharedData.cover_focus_y) ? sharedData.cover_focus_y : (sharedData.coverFocusY ?? 50);
        trip.cover_focus_y = trip.coverFocusY;
        this.loadTripData(trip);
        if (isEmbed) {
          document.getElementById('bottomNav').classList.add('hidden');
          document.getElementById('topBar').style.display = 'none';
        }
        UI.showToast(`Viewing: ${trip.name}`, 'info');
      } else {
        UI.showToast('Shared trip not found', 'error');
        this.loadInitialTrip();
      }
    } catch (error) {
      console.error('Failed to load shared trip:', error);
      UI.showToast('Failed to load shared trip', 'error');
      this.loadInitialTrip();
    }
  }
};

// Initialize app when DOM is ready (all controller scripts loaded by then)
document.addEventListener('DOMContentLoaded', () => App.init());
window.App = App;
