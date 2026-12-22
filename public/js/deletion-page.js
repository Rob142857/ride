// Moved out of deletion.html (27 Nov 2026) so the page CSP needs no inline script.
// 22 Dec 2026: the button really deletes the account (server: POST /api/user/purge with delete_account).
// Flow: type DELETE, click -> sign out and sign in again -> come back here -> type DELETE, click -> deleted.
// The server also refuses unless the sign-in is under 10 minutes old, so this page cannot be bypassed.
(function() {
  const btn = document.getElementById('deleteDataBtn');
  const status = document.getElementById('deleteStatus');
  const confirmInput = document.getElementById('deleteConfirm');
  let authedUser = null;
  let freshLogin = false; // true only right after a fresh sign-in on this page
  let inFlight = false;
  let finished = false; // the account is gone: the button and the text box stay off for good
  const pendingReauthKey = 'ride_pending_purge_reauth';
  const FRESH_MS = 10 * 60 * 1000;

  function setStatus(message, tone) {
    status.textContent = message;
    status.className = `status ${tone || ''}`.trim();
  }

  function typedDeleteOk() {
    return confirmInput && confirmInput.value.trim().toUpperCase() === 'DELETE';
  }

  function syncButtonState() {
    btn.disabled = finished || inFlight || !typedDeleteOk();
  }

  function setLoginLinks() {
    const returnTo = window.location.href;
    ['google', 'microsoft'].forEach((p) => {
      const el = document.getElementById(`loginBtn${p.charAt(0).toUpperCase() + p.slice(1)}`);
      if (el) el.href = API.auth.loginUrl(p, returnTo);
    });
  }

  function openLoginModal() {
    setLoginLinks();
    const modal = document.getElementById('loginModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    document.body.style.overflow = 'hidden';
  }

  function closeLoginModal() {
    const modal = document.getElementById('loginModal');
    if (!modal) return;
    modal.classList.add('hidden');
    document.body.style.overflow = '';
  }

  async function refreshAuthState() {
    try {
      authedUser = await API.auth.getUser();
    } catch (err) {
      authedUser = null;
    }
    syncButtonState();
  }

  // The browser may block either store, and then even naming it throws. So each one is tried on its own.
  const stores = ['localStorage', 'sessionStorage'];

  /** Remember across the sign-in that it was started here. False if this browser keeps nothing. */
  function savePendingReauth() {
    const now = String(Date.now());
    return stores.some((name) => {
      try {
        window[name].setItem(pendingReauthKey, now);
        return window[name].getItem(pendingReauthKey) === now;
      } catch (_) { return false; }
    });
  }

  /** Read and forget the note left by savePendingReauth. 0 if there is none. */
  function takePendingReauth() {
    let startedAt = 0;
    stores.forEach((name) => {
      try {
        startedAt = Math.max(startedAt, Number(window[name].getItem(pendingReauthKey)) || 0);
        window[name].removeItem(pendingReauthKey);
      } catch (_) {}
    });
    return startedAt;
  }

  /** Remove everything Ride keeps in this browser (private places, trips, offline copy, unsent recordings, map tiles). */
  async function clearBrowserData() {
    stores.forEach((name) => {
      try {
        const store = window[name];
        Object.keys(store).filter(k => /^(ride[:_-]|rme-insights-v1:ride:)/i.test(k)).forEach(k => store.removeItem(k));
      } catch (_) {}
    });
    try {
      const names = await caches.keys();
      await Promise.all(names.filter(n => n.startsWith('ride-')).map(n => caches.delete(n)));
    } catch (_) {}
  }

  function resetButton() {
    if (inFlight || finished) return;
    btn.textContent = 'Delete my Ride account';
    syncButtonState();
  }

  async function startFreshLogin() {
    // Without this note the page could not tell a fresh sign-in from an old one, and would ask again and again.
    if (!savePendingReauth()) {
      setStatus('This browser does not let Ride store anything, so the account cannot be deleted from here. Please email support@incitat.io from the address you use for Ride.', 'error');
      return;
    }
    // Sign out first so the next sign-in is really new. If that fails, stop: never treat an old session as fresh.
    setStatus('Signing you out so you can sign in again...', '');
    try {
      await API.auth.logout();
    } catch (_) {
      takePendingReauth();
      setStatus('Could not sign you out. Please try again.', 'error');
      return;
    }
    setStatus('Please sign in again to continue.', 'error');
    btn.textContent = 'Awaiting sign-in...';
    btn.disabled = true;
    openLoginModal();
  }

  /** Ride's own short messages only. A crashed server can answer with a whole web page, which must not be shown. */
  function plainWords(text) {
    return typeof text === 'string' && text.length <= 300 && !text.includes('<') ? text : '';
  }

  async function deleteEverything() {
    inFlight = true;
    syncButtonState();
    btn.textContent = 'Deleting...';
    setStatus('Deleting your account and data. Please keep this page open.', '');
    try {
      const result = await API.request('/user/purge', { method: 'POST', body: { delete_account: true } });
      if (!result || result.success !== true || result.account_deleted !== true) throw new Error('not deleted');
    } catch (err) {
      inFlight = false;
      const reply = err.body || {};
      if (reply.error === 'reauth_required') {
        freshLogin = false;
        setStatus('Your sign-in is too old. Please press the button again and sign in once more.', 'error');
      } else {
        if (err.status === 401) freshLogin = false; // signed out: the next press starts a new sign-in
        setStatus(plainWords(reply.message) || plainWords(reply.error) || 'There was no clear answer from Ride, so your account may or may not be deleted. Please reload this page and try again, or email support@incitat.io.', 'error');
      }
      resetButton();
      return;
    }
    finished = true;
    inFlight = false;
    btn.textContent = 'Deleted';
    syncButtonState();
    confirmInput.disabled = true;
    await clearBrowserData();
    setStatus('Done. Your Ride account and everything listed under "What Gets Deleted" are gone, and you are signed out. This cannot be undone.', 'success');
  }

  if (btn) {
    btn.addEventListener('click', async () => {
      if (inFlight || finished) return;
      if (!typedDeleteOk()) {
        setStatus('Type DELETE to confirm.', 'error');
        return;
      }
      if (freshLogin && authedUser) {
        await deleteEverything();
        return;
      }
      await startFreshLogin();
    });
  }

  if (confirmInput) {
    confirmInput.addEventListener('input', syncButtonState);
  }

  document.querySelectorAll('[data-close-login]').forEach((btnEl) => {
    btnEl.addEventListener('click', () => {
      closeLoginModal();
      resetButton();
    });
  });
  const loginModalEl = document.getElementById('loginModal');
  if (loginModalEl) {
    loginModalEl.addEventListener('click', (e) => {
      if (e.target.id === 'loginModal') {
        closeLoginModal();
        resetButton();
      }
    });
  }

  // Initial check; if returning from a fresh sign-in (within 10 minutes), say who is signed in and ask for one more click.
  (async () => {
    await refreshAuthState();
    const pendingAt = takePendingReauth();
    if (pendingAt) {
      if (authedUser && Date.now() - pendingAt < FRESH_MS) {
        freshLogin = true;
        const who = authedUser.email ? ` as ${authedUser.email}` : '';
        setStatus(`Signed in${who}. Type DELETE and press the button once more to delete this account and all its data. This cannot be undone.`, 'success');
      } else {
        setStatus('Please sign in to continue.', 'error');
      }
    }
    resetButton();
  })();
})();
