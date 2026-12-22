/**
 * Track day view: a private track trip (GPS points, no waypoints) drawn by speed,
 * with a day summary, stops, and tap a point for its time, speed and a note there.
 * The maths has no DOM or Leaflet in it, so tests/track-day.test.mjs runs it in Node.
 */
const RideTrackDay = {
  BREAK_MS: 15 * 60000,   // pushed points are about a minute apart; a longer moving gap is missing data
  PARKED_METRES: 200, // drift this close to where the day began or ended is still parked
  BREAK_METRES: 500, // after a long gap, further apart than this means the drive between is missing
  STILL_KMH: 5,
  STOP_MS: 8 * 60000,
  MAX_KMH: 250,
  BANDS: [
    { under: 5, color: '#64748b', label: 'Stopped' },
    { under: 50, color: '#2563eb', label: 'Under 50' },
    { under: 80, color: '#10b981', label: '50-79' },
    { under: 100, color: '#f59e0b', label: '80-99' },
    { under: Infinity, color: '#dc2626', label: '100+' }
  ],
  _layers: [],
  _notes: [],
  _card: null,
  _cardOpen: true,
  _fitted: null,

  metres(a, b) {
    const rad = d => d * Math.PI / 180;
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
      Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  },

  /** One time-ordered list from every segment. Speed is the recorded kmh, else worked out from the point before. */
  points(logs) {
    const raw = [];
    (Array.isArray(logs) ? logs : []).forEach(log => (Array.isArray(log?.track) ? log.track : []).forEach(p => {
      const ms = typeof p?.t === 'number' ? p.t : Date.parse(p?.t);
      if (Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && Number.isFinite(ms)) raw.push({ lat: p.lat, lng: p.lng, ms, given: p.kmh });
    }));
    raw.sort((a, b) => a.ms - b.ms);
    const out = [];
    let rejected = 0;
    raw.forEach(p => {
      const prev = out[out.length - 1];
      const point = { lat: p.lat, lng: p.lng, ms: p.ms, step: 0, legKmh: 0, gapMs: 0 };
      if (prev) {
        point.gapMs = p.ms - prev.ms;
        if (!point.gapMs) return;
        point.step = this.metres(prev, p);
        point.legKmh = point.step / point.gapMs * 3600;
        // An impossible jump is a bad fix. After three in a row, believe the new place.
        if (point.legKmh > this.MAX_KMH && rejected < 3) { rejected++; return; }
        if (point.legKmh > this.MAX_KMH) { point.step = 0; point.legKmh = 0; point.gapMs = this.BREAK_MS + 1; point.jump = true; }
      }
      rejected = 0;
      const hasSpeed = Number.isFinite(p.given) && p.given >= 0 && p.given <= this.MAX_KMH;
      point.kmh = hasSpeed ? p.given : point.legKmh;
      point.measured = hasSpeed;
      out.push(point);
    });
    return out;
  },

  /** True when the line must not join this point to the one before it. */
  isBreak(point) {
    return !!point.jump || (point.gapMs > this.BREAK_MS && (point.legKmh >= this.STILL_KMH || point.step > this.BREAK_METRES));
  },

  /**
   * The day from the first move to the last. Being parked before or after it (overnight) is not a stop, and
   * GPS drift while parked is not a move. A day that never leaves its first place comes back whole.
   */
  moved(points) {
    const last = points.length - 1;
    const moving = p => !this.isBreak(p) && p.legKmh >= this.STILL_KMH;
    let from = points.findIndex(p => this.metres(points[0], p) > this.PARKED_METRES) - 1;
    if (from < 0) return points;
    while (from > 0 && moving(points[from])) from--;
    let to = last;
    while (to > from && this.metres(points[last], points[to]) <= this.PARKED_METRES) to--;
    to = Math.min(to + 1, last);
    while (to < last && moving(points[to + 1])) to++;
    return points.slice(from, to + 1);
  },

  summary(all) {
    if (!all.length) return null;
    const points = this.moved(all);
    let metres = 0;
    let movingMs = 0;
    let top = 0;
    let missing = 0;
    const stops = [];
    let still = null;
    const endStop = last => {
      if (still && last.ms - still.ms >= this.STOP_MS) stops.push({ lat: still.lat, lng: still.lng, start: still.ms, end: last.ms });
      still = null;
    };
    points.forEach((p, i) => {
      top = Math.max(top, p.kmh);
      if (!i) return;
      const prev = points[i - 1];
      if (this.isBreak(p)) { missing++; endStop(prev); return; }
      if (p.legKmh < this.STILL_KMH) { still = still || prev; return; }
      endStop(prev);
      metres += p.step;
      movingMs += p.gapMs;
    });
    endStop(points[points.length - 1]);
    return {
      start: points[0].ms, end: points[points.length - 1].ms, metres, movingMs, missing, stops,
      average: movingMs ? metres / movingMs * 3600 : 0, top, measured: points.some(p => p.measured)
    };
  },

  band(kmh) { return this.BANDS.findIndex(b => kmh < b.under); },

  /** Unbroken runs of one colour. The colour uses the same speed the popup shows. */
  runs(points) {
    const runs = [];
    let run = null;
    points.forEach((p, i) => {
      if (!i) return;
      if (this.isBreak(p)) { run = null; return; }
      const band = this.band(p.kmh);
      if (!run || run.band !== band) runs.push(run = { band, line: [[points[i - 1].lat, points[i - 1].lng]] });
      run.line.push([p.lat, p.lng]);
    });
    return runs;
  },

  nearest(points, at) {
    let best = null;
    let bestMetres = Infinity;
    points.forEach(p => {
      const m = this.metres(p, at);
      if (m < bestMetres) { best = p; bestMetres = m; }
    });
    return best;
  },

  time(ms) { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); },
  day(ms) { return new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }); },

  // ----- drawing

  el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  },

  popup(map, at, title, lines, action) {
    const box = this.el('div', 'track-popup');
    box.append(this.el('strong', '', title), ...lines.map(line => this.el('div', '', line)));
    if (action) {
      const button = this.el('button', 'primary-btn', action.label);
      button.type = 'button';
      button.addEventListener('click', () => { map.closePopup(); action.run(); });
      box.append(button);
    }
    L.popup({ className: 'track-popup-shell', maxHeight: 260, autoPanPaddingTopLeft: [20, 90], autoPanPaddingBottomRight: [20, 110] }).setLatLng(at).setContent(box).openOn(map);
  },

  /** The next tap chooses a place (new waypoint or saved place), so it must reach the map. */
  mapIsPicking() { return MapManager.isAddingWaypoint || document.body.classList.contains('places-pick-mode'); },

  noteAction(at) {
    return { label: 'Add note here', run: () => App.startNoteAt({ lat: at.lat, lng: at.lng }, `${this.day(at.ms)}, ${this.time(at.ms)}`) };
  },

  /** Returns false when there is nothing to draw, so the caller can fall back to the plain line. */
  draw(map, logs, { journal, tripId } = {}) {
    this.clear(map);
    const points = this.points(logs);
    if (points.length < 2) return false;
    const runs = this.runs(points);
    if (!runs.length) return false;
    const add = layer => { layer.addTo(map); this._layers.push(layer); return layer; };
    // One layer per colour, however often the speed crosses a band.
    this.BANDS.forEach((band, i) => {
      const lines = runs.filter(run => run.band === i).map(run => run.line);
      if (lines.length) add(L.polyline(lines, { color: band.color, weight: 5, opacity: 0.95, interactive: false }));
    });
    // A wide clear line on top gives a finger something to hit.
    const hit = add(L.polyline(runs.map(run => run.line), { color: '#000', weight: 28, opacity: 0, className: 'ride-log-track' }));
    hit.on('click', event => {
      if (this.mapIsPicking()) return;
      L.DomEvent.stopPropagation(event);
      const p = this.nearest(points, event.latlng);
      this.popup(map, p, `${this.day(p.ms)}, ${this.time(p.ms)}`, [`${p.measured ? '' : 'About '}${Math.round(p.kmh)} km/h`], this.noteAction(p));
    });
    const summary = this.summary(points);
    summary.stops.forEach(stop => {
      const marker = add(L.circleMarker([stop.lat, stop.lng], { radius: 9, color: '#fff', weight: 2, fillColor: '#0f172a', fillOpacity: 1 }));
      marker.on('click', event => {
        if (this.mapIsPicking()) return;
        L.DomEvent.stopPropagation(event);
        this.popup(map, stop, `Stopped ${RideUtils.formatDuration((stop.end - stop.start) / 1000)}`,
          [`${this.time(stop.start)} to ${this.time(stop.end)}`], this.noteAction({ ...stop, ms: stop.start }));
      });
    });
    this.drawNotes(map, journal);
    this.showCard(summary);
    // Zoom to the day once. A background refresh must not undo the rider's own pan and zoom.
    if (tripId === undefined || this._fitted !== tripId) {
      map.fitBounds(hit.getBounds(), { paddingTopLeft: [30, 40], paddingBottomRight: [30, this._card.offsetHeight + 50] });
      this._fitted = tripId;
    }
    return true;
  },

  /** Notes with a place show as pins. Only while a track day is on the map. */
  drawNotes(map, journal) {
    this._notes.forEach(layer => map.removeLayer(layer));
    this._notes = [];
    if (!this._layers.length) return;
    (journal || []).forEach(entry => {
      const at = entry.location;
      if (!Number.isFinite(at?.lat) || !Number.isFinite(at?.lng)) return;
      const icon = L.divIcon({ className: 'track-note-pin', html: '📝', iconSize: [44, 44], iconAnchor: [22, 22] });
      const marker = L.marker([at.lat, at.lng], { icon, title: entry.title, bubblingMouseEvents: true }).addTo(map);
      marker.on('click', event => {
        if (this.mapIsPicking()) return;
        L.DomEvent.stopPropagation(event);
        this.popup(map, at, entry.title, entry.content ? [entry.content] : [],
          { label: 'Open note', run: () => App.startEditJournalEntry(entry.id) });
      });
      this._notes.push(marker);
    });
  },

  showCard(s) {
    const card = this.el('details', 'track-card');
    card.open = this._cardOpen;
    card.addEventListener('toggle', () => { this._cardOpen = card.open; });
    const km = `${(s.metres / 1000).toFixed(0)} km`;
    card.append(this.el('summary', '', `${km} · ${RideUtils.formatDuration(s.movingMs / 1000)} moving`));
    const facts = this.el('div', 'track-card-facts');
    [`${this.day(s.start)}, ${this.time(s.start)} to ${this.day(s.end) === this.day(s.start) ? '' : `${this.day(s.end)}, `}${this.time(s.end)}`, `Average ${Math.round(s.average)} km/h`,
      `Top ${s.measured ? '' : 'about '}${Math.round(s.top)} km/h`, `${s.stops.length} ${s.stops.length === 1 ? 'stop' : 'stops'}`]
      .forEach(text => facts.append(this.el('span', '', text)));
    const legend = this.el('div', 'track-card-legend');
    this.BANDS.slice(1).forEach(band => {
      const item = this.el('span', '', band.label);
      const swatch = this.el('i');
      swatch.style.background = band.color;
      item.prepend(swatch);
      legend.append(item);
    });
    card.append(facts, legend);
    if (s.missing) card.append(this.el('div', 'track-card-hint', `${s.missing} ${s.missing === 1 ? 'gap' : 'gaps'} with no GPS: not counted in the km.`));
    card.append(this.el('div', 'track-card-hint', 'Tap the line for time and speed, or to add a note.'));
    document.getElementById('app').append(card);
    this._card = card;
  },

  clear(map) {
    [...this._layers, ...this._notes].forEach(layer => { try { map.removeLayer(layer); } catch (_) { /* already gone */ } });
    this._layers = [];
    this._notes = [];
    this._card?.remove();
    this._card = null;
  }
};

globalThis.RideTrackDay = RideTrackDay;
