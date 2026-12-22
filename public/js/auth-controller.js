/**
 * Auth Controller — login/logout, session management, auth UI
 * Uses a state machine: UNKNOWN → CHECKING → AUTHENTICATED | UNAUTHENTICATED | ERROR
 * All UI side effects are driven by _setAuthState transitions.
 * Extends App object (loaded after app-core.js)
 */
Object.assign(App, {
  /** @type {'UNKNOWN'|'CHECKING'|'AUTHENTICATED'|'UNAUTHENTICATED'|'ERROR'} */
  _authState: 'UNKNOWN',

  /**
   * Central state transition — drives all auth-related UI.
   * @param {'CHECKING'|'AUTHENTICATED'|'UNAUTHENTICATED'|'ERROR'} state
   * @param {string} [reason] Human-readable reason for the transition
   */
  _setAuthState(state, reason = '') {
    const prev = this._authState;
    const hadUser = !!this.currentUser;
    if (prev === state && state !== 'CHECKING') return; // no-op for same state (allow re-CHECKING)
    this._authState = state;

    switch (state) {
      case 'CHECKING':
        // No UI change while checking
        break;

      case 'AUTHENTICATED':
        window.RideInsights?.track('oauth_result');
        this.updateUserUI();
        UI.hideAuthGate();
        UI.closeModal('loginModal');
        break;

      case 'UNAUTHENTICATED':
        this._clearOfflineCopy?.();
        this._hideOfflineNotice?.();
        if (this._offlineReadOnly) { this._offlineReadOnly = false; this._clearTripUI(); }
        this.endRideForTripSwitch?.();
        this.currentUser = null;
        this.useCloud = false;
        localStorage.removeItem('ride_last_user_id');
        this.updateUserUI();
        if (hadUser || prev === 'AUTHENTICATED') {
          // Was logged in, now logged out — clear trip state
          this._clearTripUI();
        }
        if (reason && prev !== 'CHECKING') UI.showToast(reason, prev === 'AUTHENTICATED' ? 'error' : 'info');
        if (!this.isSharedView && !UI.isLandingGateVisible()) {
          UI.closeModal('loginModal');
          this._showGate(reason || 'Sign in to save & share');
          window.RideInsights?.track('auth_gate_shown');
        }
        break;

      case 'ERROR':
        this.endRideForTripSwitch?.();
        this.currentUser = null;
        this.useCloud = false;
        localStorage.removeItem('ride_last_user_id');
        this.updateUserUI();
        if (hadUser || prev === 'AUTHENTICATED') this._clearTripUI();
        if (reason && !this._offlineReadOnly) UI.showToast(reason, 'error');
        if (!this.isSharedView && !UI.isLandingGateVisible()) {
          this._showGate(reason || 'Auth error');
        }
        break;
    }
  },

  /** The sign-in gate never covers the read-only offline copy. */
  _showGate(text) {
    if (this._offlineReadOnly) return;
    UI.showAuthGate(text);
  },

  async checkAuth() {
    this._setAuthState('CHECKING');
    try {
      const user = await API.auth.getUser();
      if (user && this._offlineReadOnly) {
        // The connection is back while the read-only copy was showing: open everything properly.
        window.location.reload();
        return false;
      }
      if (user) {
        this._hideOfflineNotice?.();
        this._dropOfflineCopyOfOtherUser?.(user.id);
        const lastUserId = localStorage.getItem('ride_last_user_id');
        if ((this.currentUser?.id && this.currentUser.id !== user.id) || (lastUserId && lastUserId !== user.id)) {
          this.endRideForTripSwitch?.();
          this._clearOfflineCopy?.();
          this._clearTripUI();
          Storage.clearTrips();
          Storage.setTripOrder([]);
        }
        localStorage.setItem('ride_last_user_id', user.id);
        this.currentUser = user;
        this.useCloud = true;
        this._setAuthState('AUTHENTICATED');
        return true;
      }
      this._setAuthState('UNAUTHENTICATED', 'Signed out');
      return false;
    } catch (error) {
      // Connectivity cannot revoke an existing login or discard an offline
      // ride. The server still enforces ownership when queued logs are sent.
      if (error.status !== 401 && this.currentUser) {
        this._authState = 'AUTHENTICATED';
        return false;
      }
      const reason = error.status === 401
        ? 'Session expired. Please sign in again.'
        : 'Auth check failed. Working offline until re-auth.';
      this._setAuthState(error.status === 401 ? 'UNAUTHENTICATED' : 'ERROR', reason);
      return false;
    }
  },

  handleAuthExpired() {
    if (this._authState !== 'AUTHENTICATED' && !this._offlineReadOnly) return;
    this._setAuthState('UNAUTHENTICATED', 'Session expired. Please sign in again.');
  },

  handleConnectionLost(detail) {
    if (this.isRiding && this.currentUser && (detail?.kind === 'network' || detail?.kind === 'server')) {
      this._onRideRecorderStatus?.({ state: 'sync-pending' });
      return;
    }
    const kind = detail?.kind;
    if ((this.currentUser || this._offlineReadOnly) && (kind === 'network' || kind === 'server')) {
      // A dropped connection is not a sign-out: keep the rider, the trip and the screen.
      this._showOfflineNotice(this._offlineReadOnly ? 'copy' : kind);
      return;
    }
    if (this._authState !== 'AUTHENTICATED') {
      if (!this.isSharedView) this._showGate('Sign in to save & share');
      return;
    }
    const reason = kind === 'network'
      ? 'Signed out — connection lost.'
      : 'Signed out — server unavailable.';
    this._setAuthState('ERROR', reason);
  },

  /** The connection bar and the not-saved note share one stack, so neither covers the other. */
  _offlineBox(id) {
    let box = document.getElementById(id);
    if (box) return box;
    let stack = document.getElementById('offlineStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'offlineStack';
      document.body.appendChild(stack);
      // Panels and top map controls start below the notices (--offline-space in app.css).
      if (window.ResizeObserver) {
        new window.ResizeObserver(() => {
          const height = stack.offsetHeight;
          document.body.style.setProperty('--offline-space', height ? `${height + 6}px` : '0px');
        }).observe(stack);
      }
    }
    box = document.createElement('div');
    box.id = id;
    box.setAttribute('role', 'status');
    box.setAttribute('aria-live', 'polite');
    stack.appendChild(box);
    return box;
  },

  /** Small bar while the connection is down; checks again when the phone says it is online and every 20 s. */
  _showOfflineNotice(kind) {
    const bar = this._offlineBox('offlineBar');
    bar.textContent = kind === 'copy'
      ? 'Offline: last opened trip, read-only. Map pictures may be missing.'
      : kind === 'network'
        ? 'No connection. Changes may not save. Map pictures may be missing.'
        : 'Ride is not answering right now. Your trip stays open; trying again soon.';
    bar.classList.add('show');
    if (this._offlineTimer) return;
    const recheck = async () => {
      try {
        const user = await API.auth.getUser();
        if (user && this._offlineReadOnly) window.location.reload();
        else if (user) this._hideOfflineNotice();
        else this.handleAuthExpired();
      } catch (error) {
        if (error?.status === 401) { this._hideOfflineNotice(); this.handleAuthExpired(); }
      }
    };
    this._offlineOnline = () => recheck();
    window.addEventListener('online', this._offlineOnline);
    this._offlineTimer = setInterval(recheck, 20000);
  },

  _hideOfflineNotice() {
    document.getElementById('offlineBar')?.classList.remove('show');
    if (this._offlineTimer) { clearInterval(this._offlineTimer); this._offlineTimer = null; }
    if (this._offlineOnline) { window.removeEventListener('online', this._offlineOnline); this._offlineOnline = null; }
  },

  handleAuthErrorFromUrl(code, description) {
    window.RideInsights?.track('oauth_result');
    let message = 'Login failed. Please try again.';
    if (code === 'invalid_state') {
      message = 'Login expired. Please try again.';
    } else if (code === 'request_malformed' || code === 'invalid_request') {
      message = 'Login request was invalid. Please retry.';
    }
    if (description) message = `${message} (${description})`;
    UI.showToast(message, 'error');
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('error');
    cleanUrl.searchParams.delete('error_description');
    window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  },

  configureLoginLinks() {
    const returnTo = window.location.href;
    document.querySelectorAll('[data-login-provider]').forEach((el) => {
      const provider = el.dataset.loginProvider;
      el.addEventListener('click', () => window.RideInsights?.track('oauth_start'), { once: true });
      el.href = API.auth.loginUrl(provider, returnTo);
    });
  },

  showLoginPromptIfNeeded() {
    if (!this.currentUser && !this.loginPromptShown) {
      const landingSeen = (() => {
        try { return localStorage.getItem('ride_landing_seen') === '1'; } catch (_) { return true; }
      })();
      if (!landingSeen) {
        UI.showLandingGate();
      } else {
        this._showGate('Sign in to save & share');
      }
      this.loginPromptShown = true;
    }
  },

  bindUserButton() {
    const userBtn = document.getElementById('userBtn');
    userBtn.addEventListener('click', () => {
      if (this.currentUser) {
        this.showUserDropdown();
      } else {
        this._showGate('Sign in to save & share');
      }
    });
  },

  updateUserUI() {
    const userBtn = document.getElementById('userBtn');
    const userAvatar = document.getElementById('userAvatar');
    const userInitial = document.getElementById('userInitial');
    if (this.currentUser) {
      userBtn.classList.add('logged-in');
      if (this.currentUser.avatar_url) {
        userAvatar.src = this.currentUser.avatar_url;
        userAvatar.classList.remove('hidden');
        if (userInitial) userInitial.classList.add('hidden');
      } else if (userInitial) {
        // No photo — show coloured initial
        userAvatar.classList.add('hidden');
        userAvatar.removeAttribute('src');
        const name = this.currentUser.name || this.currentUser.email || '?';
        userInitial.textContent = name.charAt(0).toUpperCase();
        userInitial.style.backgroundColor = this._initialColor(name);
        userInitial.classList.remove('hidden');
      }
    } else {
      userBtn.classList.remove('logged-in');
      userAvatar.classList.add('hidden');
      if (userInitial) userInitial.classList.add('hidden');
    }
  },

  /** Deterministic colour from a string */
  _initialColor(str) {
    const palette = [
      '#6366f1','#8b5cf6','#a855f7','#ec4899','#ef4444','#f97316',
      '#eab308','#22c55e','#14b8a6','#06b6d4','#3b82f6','#0ea5e9'
    ];
    let hash = 0;
    for (let i = 0; i < str.length; i++) hash = str.charCodeAt(i) + ((hash << 5) - hash);
    return palette[Math.abs(hash) % palette.length];
  },

  showUserDropdown() {
    const existing = document.querySelector('.user-dropdown');
    if (existing) { existing.remove(); return; }
    const dropdown = document.createElement('div');
    dropdown.className = 'user-dropdown';
    dropdown.innerHTML = `
      <div class="user-dropdown-header">
        <div class="user-dropdown-name">${UI.escapeHtml(this.currentUser.name)}</div>
        <div class="user-dropdown-email">${UI.escapeHtml(this.currentUser.email)}</div>
      </div>
      <div class="user-dropdown-actions">
        <button id="logoutBtn" class="danger">Sign Out</button>
      </div>
    `;
    document.getElementById('userBtn').parentElement.appendChild(dropdown);
    dropdown.querySelector('#logoutBtn').addEventListener('click', () => this.logout());
    setTimeout(() => {
      document.addEventListener('click', function closeDropdown(e) {
        if (!dropdown.contains(e.target) && e.target.id !== 'userBtn') {
          dropdown.remove();
          document.removeEventListener('click', closeDropdown);
        }
      });
    }, 10);
  },

  async logout() {
    this.endRideForTripSwitch?.();
    // Signed out here at once; with no signal the server part is remembered and finished at the next check.
    const finished = API.auth.logout().then(() => true, () => false);
    Storage.clearTrips();
    const dropdown = document.querySelector('.user-dropdown');
    if (dropdown) dropdown.remove();
    this._setAuthState('UNAUTHENTICATED', 'Signed out');
    UI.showToast('Signed out', 'success');
    if (!await finished && !this.currentUser) UI.showToast('Signed out on this device. It finishes when you are back online.', 'success');
  },

  bindSessionRefresh() {
    document.addEventListener('visibilitychange', async () => {
      if (document.hidden) return;
      const hadUser = !!this.currentUser;
      const authed = await this.checkAuth();
      if (authed || hadUser) {
        if (this.isRiding) this.flushPendingRides?.();
        else if (authed) await this.refreshData('visibility');
      }
    });
    window.addEventListener('online', async () => {
      const authed = await this.checkAuth();
      if (authed) {
        this.flushPendingRides?.();
        if (!this.isRiding) await this.refreshData('online');
      }
    });
  }
});
