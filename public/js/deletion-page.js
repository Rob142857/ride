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
    btn.disabled = inFlight || !typedDeleteOk();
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

  function clearPendingReauth() {
    try { localStorage.removeItem(pendingReauthKey); } catch (_) {}
  }

  /** Remove everything Ride keeps in this browser (private places, trips, offline copy, unsent recordings). */
  function clearBrowserData() {
    try {
      Object.keys(localStorage).filter(k => /^ride[_-]/i.test(k)).forEach(k => localStorage.removeItem(k));
      Object.keys(sessionStorage).filter(k => /^ride[_-]/i.test(k)).forEach(k => sessionStorage.removeItem(k));
    } catch (_) {}
  }

  async function startFreshLogin() {
    // Sign out first so the next sign-in is really new. If that fails, stop: never treat an old session as fresh.
    setStatus('Signing you out so you can sign in again...', '');
    try {
      await API.auth.logout();
    } catch (_) {
      setStatus('Could not sign you out. Please try again.', 'error');
      return;
    }
    try { localStorage.setItem(pendingReauthKey, String(Date.now())); } catch (_) {}
    setStatus('Please sign in again to continue.', 'error');
    btn.textContent = 'Awaiting sign-in...';
    btn.disabled = true;
    openLoginModal();
  }

  async function deleteEverything() {
    inFlight = true;
    syncButtonState();
    btn.textContent = 'Deleting...';
    setStatus('Deleting your account and data. Please keep this page open.', '');
    try {
      const result = await API.request('/user/purge', { method: 'POST', body: { delete_account: true } });
      if (!result || result.success !== true || result.account_deleted !== true) throw new Error('not deleted');
      freshLogin = false;
      authedUser = null;
      clearBrowserData();
      btn.textContent = 'Deleted';
      setStatus('Done. Your Ride account, trips, notes, photos, saved places, fuel and check-in records, trackers, access tokens and sign-in records have been deleted, and you are signed out. This cannot be undone.', 'success');
    } catch (err) {
      inFlight = false;
      btn.textContent = 'Delete my Ride account';
      if (err && err.status === 403) {
        freshLogin = false;
        setStatus('Your sign-in is too old. Please press the button again and sign in once more.', 'error');
      } else if (err && err.status === 401) {
        freshLogin = false;
        setStatus('You are not signed in. Please press the button and sign in.', 'error');
      } else {
        setStatus('Deletion may not have finished. Some data may already be deleted. Please sign in again and press the button once more, or email support@incitat.io.', 'error');
      }
      syncButtonState();
      return;
    }
    inFlight = false;
    btn.disabled = true;
  }

  if (btn) {
    btn.addEventListener('click', async () => {
      if (inFlight) return;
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
      if (!inFlight) { btn.textContent = 'Delete my Ride account'; syncButtonState(); }
    });
  });
  const loginModalEl = document.getElementById('loginModal');
  if (loginModalEl) {
    loginModalEl.addEventListener('click', (e) => {
      if (e.target.id === 'loginModal') {
        closeLoginModal();
        if (!inFlight) { btn.textContent = 'Delete my Ride account'; syncButtonState(); }
      }
    });
  }

  // Initial check; if returning from a fresh sign-in (within 10 minutes), say who is signed in and ask for one more click.
  (async () => {
    await refreshAuthState();
    let pendingAt = 0;
    try { pendingAt = Number(localStorage.getItem(pendingReauthKey)) || 0; } catch (_) {}
    if (pendingAt) {
      clearPendingReauth();
      if (authedUser && Date.now() - pendingAt < FRESH_MS) {
        freshLogin = true;
        const who = authedUser.email ? ` as ${authedUser.email}` : '';
        setStatus(`Signed in${who}. Type DELETE and press the button once more to delete this account and all its data. This cannot be undone.`, 'success');
      } else {
        setStatus('Please sign in to continue.', 'error');
      }
    }
    btn.textContent = 'Delete my Ride account';
    syncButtonState();
  })();
})();
