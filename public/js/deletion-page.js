// Moved out of deletion.html (27 Nov 2026) so the page CSP needs no inline script.
(function() {
  const btn = document.getElementById('deleteDataBtn');
  const status = document.getElementById('deleteStatus');
  const confirmInput = document.getElementById('deleteConfirm');
  let authedUser = null;
  let freshLogin = false; // true only when the visitor has just come back from a fresh sign-in on this page
  const pendingReauthKey = 'ride_pending_purge_reauth';

  function setStatus(message, tone) {
    status.textContent = message;
    status.className = `status ${tone || ''}`.trim();
  }

  function typedDeleteOk() {
    return confirmInput && confirmInput.value.trim().toUpperCase() === 'DELETE';
  }

  function syncButtonState() {
    const ready = !!authedUser && typedDeleteOk();
    btn.disabled = !ready;
  }

  function setLoginLinks() {
    const returnTo = window.location.href;
    const providers = ['google', 'microsoft'];
    providers.forEach((p) => {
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

  async function deleteEverything() {
    btn.disabled = true;
    btn.textContent = 'Deleting...';
    setStatus('Deleting your data. Please keep this page open.', '');
    try {
      const result = await API.request('/user/purge', { method: 'POST', body: { delete_account: true } });
      if (!result || result.success !== true || result.account_deleted !== true) throw new Error('not deleted');
      freshLogin = false;
      authedUser = null;
      try { localStorage.removeItem('ride_offline_copy_v1'); localStorage.removeItem('ride_last_user_id'); } catch (_) {}
      btn.textContent = 'Deleted';
      setStatus('Done. Your trips, notes, attachments, saved places, fuel and check-in records, trackers, access tokens, sign-in records and your Ride account have been deleted, and you are signed out. This cannot be undone.', 'success');
    } catch (err) {
      btn.textContent = 'Delete my Ride data';
      btn.disabled = !typedDeleteOk();
      setStatus('Deletion did not finish. Nothing more was changed on this page. Please try again, or email support@incitat.io.', 'error');
    }
  }

  if (btn) {
    btn.addEventListener('click', async () => {
      if (!typedDeleteOk()) {
        setStatus('Type DELETE to confirm.', 'error');
        return;
      }

      if (freshLogin && authedUser) {
        await deleteEverything();
        return;
      }

      // Always require a fresh login before deletion
      setStatus('Please re-authenticate to continue.', 'error');
      btn.textContent = 'Awaiting login...';
      btn.disabled = true;

      try {
        await API.auth.logout();
      } catch (_) {
        // best-effort logout; continue to require re-login
      }

      try { localStorage.setItem(pendingReauthKey, '1'); } catch (_) {}
      openLoginModal();
    });
  }

  if (confirmInput) {
    confirmInput.addEventListener('input', () => {
      syncButtonState();
    });
  }

  document.querySelectorAll('[data-close-login]').forEach((btnEl) => {
    btnEl.addEventListener('click', closeLoginModal);
  });
  const loginModalEl = document.getElementById('loginModal');
  if (loginModalEl) {
    loginModalEl.addEventListener('click', (e) => {
      if (e.target.id === 'loginModal') {
        closeLoginModal();
      }
    });
  }

  // Initial auth check; if returning from reauth, prompt to click again
  (async () => {
    await refreshAuthState();
    let pending = false;
    try { pending = localStorage.getItem(pendingReauthKey) === '1'; } catch (_) {}
    if (pending) {
      clearPendingReauth();
      if (authedUser) {
        freshLogin = true;
        setStatus('Signed in again. Type DELETE and click the button once more to delete everything. This cannot be undone.', 'success');
        btn.textContent = 'Delete my Ride data';
        btn.disabled = !typedDeleteOk();
      } else {
        setStatus('Please sign in to continue deletion.', 'error');
      }
    }
  })();
})();
