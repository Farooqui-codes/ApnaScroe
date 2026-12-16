/**
 * ApnaScore API Client – Centralized Fetch Wrapper with JWT + Guest Token & Offline Handling
 */
(function (root) {
  'use strict';

  const TOKEN_KEY = 'apnascore_token';
  const USER_KEY = 'apnascore_user';
  const GUEST_KEY = 'apnascore_guest_session';

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  function setSession(token, user) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  function getStoredUser() {
    try {
      const raw = localStorage.getItem(USER_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function getGuestSession() {
    try {
      const raw = localStorage.getItem(GUEST_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function setGuestSession(session) {
    if (session) localStorage.setItem(GUEST_KEY, JSON.stringify(session));
  }

  function clearGuestSession() {
    localStorage.removeItem(GUEST_KEY);
  }

  async function request(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    const token = getToken();
    const guest = getGuestSession();

    if (token && !headers.Authorization) {
      headers.Authorization = `Bearer ${token}`;
    } else if (guest && guest.guestId && guest.guestToken) {
      headers['X-Guest-Id'] = guest.guestId;
      headers['X-Guest-Token'] = guest.guestToken;
      if (!headers.Authorization) {
        headers.Authorization = `Guest ${guest.guestToken}`;
      }
    }

    const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
    if (!isFormData && options.body && typeof options.body === 'object' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }

    const isSilentPath =
      Boolean(options.silent) ||
      /\/api\/(scoring|sync|health|public\/live-matches|stats)\b/.test(path) ||
      (typeof document !== 'undefined' && document.body && document.body.classList.contains('scoring-active'));

    let wakeTimer = null;
    const showWakeNotice = () => {
      if (isSilentPath || typeof document === 'undefined') return;
      if (sessionStorage.getItem('apna_wake_banner_shown') === '1') return;
      if (document.getElementById('apnaColdStartBanner')) return;
      sessionStorage.setItem('apna_wake_banner_shown', '1');
      const el = document.createElement('div');
      el.id = 'apnaColdStartBanner';
      el.className = 'cold-start-banner';
      el.setAttribute('role', 'status');
      el.textContent = 'Server is waking up, please wait a moment...';
      document.body.appendChild(el);
      window.dispatchEvent(new CustomEvent('apna:server-waking'));
    };
    const hideWakeNotice = () => {
      if (wakeTimer) clearTimeout(wakeTimer);
      const el = typeof document !== 'undefined' ? document.getElementById('apnaColdStartBanner') : null;
      if (el) el.remove();
    };

    let response;
    try {
      if (!isSilentPath) {
        wakeTimer = setTimeout(showWakeNotice, 4500);
      }
      response = await fetch(path, Object.assign({}, options, { headers }));
    } catch (networkErr) {
      hideWakeNotice();
      const err = new Error('Network unavailable. Working in offline mode.');
      err.isOffline = true;
      throw err;
    }
    hideWakeNotice();

    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      if (!response.ok) throw new Error('Failed to generate PDF');
      return await response.blob();
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const msg = data.message || `Request failed (${response.status})`;
      const err = new Error(msg);
      err.status = response.status;
      err.data = data;
      err.requiresAccount = Boolean(data.requiresAccount);
      if (response.status === 401 && !path.includes('/auth/login') && !path.includes('/auth/register') && !path.includes('/guest/')) {
        if (token) clearSession();
      }
      throw err;
    }

    return data;
  }

  root.ApnaAPI = {
    getToken,
    setSession,
    clearSession,
    getStoredUser,
    getGuestSession,
    setGuestSession,
    clearGuestSession,
    get: (p, opts) => request(p, Object.assign({ method: 'GET' }, opts || {})),
    post: (p, body, opts) => request(p, Object.assign({ method: 'POST', body }, opts || {})),
    put: (p, body, opts) => request(p, Object.assign({ method: 'PUT', body }, opts || {})),
    del: (p, body, opts) => request(p, Object.assign(body !== undefined ? { method: 'DELETE', body } : { method: 'DELETE' }, opts || {})),
    upload: (p, formData, opts) => request(p, Object.assign({ method: 'POST', body: formData }, opts || {}))
  };
}(window));
