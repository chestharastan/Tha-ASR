/* Khmer Speech — shared helpers and the app shell (window.App). Loaded first, as a plain deferred script.
   Panels: live / file / activity / history / assistant / clips (sections .panel[data-panel]); the active one has
   class `on`. Every API call needs a signed-in account: a 401 sends the page to /login.
   Events on window: `app:panel` {panel}, `app:info` (detail = /api/info), `app:cfg` (detail = App.cfg()).
   App.cfg() -> {model: <primary key>, models: [1..4 keys, primary first], language: 'auto'|'km'|'en'}.
   Models: local fine-tunes, OpenAI Whisper sizes (downloaded on first use) and Google Gemini (user's own API key; the
   Gemini dialog is App.openGemini()). */
(() => {
  'use strict';

  // ───────────────────────────── signed out (session expired, or signed out in another tab): back to the sign-in page
  const nativeFetch = window.fetch.bind(window);
  let leaving = false;
  window.fetch = async (...args) => {
    const r = await nativeFetch(...args);
    if (r.status === 401 && !leaving) { leaving = true; location.replace('/login' + location.hash); }
    return r;
  };
  async function signOut() {
    leaving = true;
    try { await nativeFetch('/api/auth/logout', { method: 'POST' }); } catch { /* signed out either way below */ }
    location.replace('/login');
  }

  // ───────────────────────────── small helpers
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  const fmt = (t) => {
    t = Math.max(0, Math.floor(Number(t) || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
  };
  const fmtBytes = (n) => {
    n = Number(n);
    if (!isFinite(n) || n < 0) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i++; }
    return (i === 0 ? String(Math.round(n)) : n < 100 ? n.toFixed(1) : String(Math.round(n))) + ' ' + units[i];
  };
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { if (v === null || v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, String(v)); } catch { /* private mode */ } },
  };
  function download(name, text, mime = 'text/plain;charset=utf-8') {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(text instanceof Blob ? text : new Blob([text], { type: mime }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  // Clipboard: the async API needs a secure context (https or localhost); fall back to a hidden textarea elsewhere
  async function copy(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
    } catch { /* fall through */ }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
  function micError(e) {  // the browser hides the microphone entirely on plain http (other than localhost), so say what to open
    if (!navigator.mediaDevices?.getUserMedia)
      return 'The browser does not allow the microphone on this address (plain http). ' + (location.protocol === 'http:'
        ? `Open https://${location.hostname}:8443 instead (the browser warns about the certificate once: Advanced -> Proceed).`
        : 'Open this page as https://… or http://localhost:8000.');
    if (e?.name === 'NotAllowedError') return 'Microphone permission was denied. Click the lock/tune icon next to the address bar, allow the microphone, and press the button again.';
    if (e?.name === 'NotFoundError') return 'No microphone was found on this computer.';
    if (e?.name === 'NotReadableError') return 'The microphone is in use by another program or tab. Close it and try again.';
    return 'Microphone blocked: ' + (e?.message || e);
  }

  // ───────────────────────────── icons (inline SVG strings, 24px grid, stroke = currentColor)
  const P = {
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
    video: '<polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/>',
    audio: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    wave: '<path d="M2 10v4M6 6v12M10 3v18M14 8v8M18 5v14M22 10v4"/>',
    mic: '<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="8" y1="22" x2="16" y2="22"/>',
    check: '<polyline points="20 6 9 17 4 12"/>',
    'check-circle': '<circle cx="12" cy="12" r="10"/><path d="M7.5 12.5l3 3 6-6.5"/>',
    x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
    'x-circle': '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
    alert: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
    'alert-triangle': '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
    info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    play: '<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
    refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    sparkles: '<path d="M12 3l1.8 4.9L18.7 9.7l-4.9 1.8L12 16.4l-1.8-4.9L5.3 9.7l4.9-1.8z"/><path d="M19 15l.7 1.8 1.8.7-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7z"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
    sun: '<circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/>',
    moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
    monitor: '<rect x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/>',
    menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
    sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
    chevron: '<polyline points="6 9 12 15 18 9"/>',
    flask: '<path d="M9 3h6"/><path d="M10 3v6.5L4.6 18.6A1.6 1.6 0 0 0 6 21h12a1.6 1.6 0 0 0 1.4-2.4L14 9.5V3"/><path d="M7.5 15h9"/>',
    shuffle: '<polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3"/>',
    folder: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>',
    columns: '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/>',
    film: '<rect x="2" y="2" width="20" height="20" rx="2.18" ry="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="17" x2="22" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/>',
    cloud: '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
    key: '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"/>',
    eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
    'eye-off': '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>',
    external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>',
    activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
    'arrow-up-right': '<line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/>',
    archive: '<polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5" rx="1"/><line x1="10" y1="12" x2="14" y2="12"/>',
    message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    send: '<line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>',
    user: '<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    'log-out': '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
    back: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    'arrow-up': '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
    'arrow-down': '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
    brain: '<path d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.04Z"/><path d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.04Z"/>',
    more: '<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
    'new-chat': '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4Z"/>',
    sidebar: '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/>',
  };
  function icon(name, size = 18) {
    const body = P[name] || P.info;
    return `<svg class="ui-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
  }
  function successCheck(size = 18) {
    return `<svg class="success-check" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle pathLength="1" cx="12" cy="12" r="10"/><path pathLength="1" d="M7.5 12.5l3 3 6-6.5"/></svg>`;
  }
  // <span data-icon="mic" data-size="16"></span> placeholders in the HTML become their SVG (the span stays as a flex box)
  function hydrateIcons(root = document) {
    $$('[data-icon]', root).forEach((el) => {
      const svg = icon(el.dataset.icon, +el.dataset.size || 18);
      if (el.tagName === 'SPAN' && !el.classList.length) el.outerHTML = svg;
      else el.insertAdjacentHTML('afterbegin', svg);
      el.removeAttribute?.('data-icon');
    });
  }

  // ───────────────────────────── toasts (errors persist, warnings 7 s, info/success 4 s, max 3 visible)
  const T_DUR = { success: 4000, info: 4000, warning: 7000, error: null };
  const T_LABEL = { success: 'Success', info: 'Info', warning: 'Warning', error: 'Error' };
  const T_ICON = { success: 'check-circle', info: 'info', warning: 'alert-triangle', error: 'x-circle' };
  let toastSeq = 0;
  const toasts = [];
  function toastWrap() {
    let w = $('#toasts');
    if (!w) { w = document.createElement('div'); w.id = 'toasts'; w.className = 'toast-wrap'; w.setAttribute('aria-live', 'polite'); document.body.appendChild(w); }
    return w;
  }
  function toastStart(t) {
    if (t.duration == null || t.leaving) return;
    clearTimeout(t.handle);
    t.started = Date.now();
    t.handle = setTimeout(() => dismissToast(t.id), t.remaining);
  }
  function toastPause(t) {
    if (t.duration == null || !t.handle) return;
    clearTimeout(t.handle); t.handle = null;
    t.remaining = Math.max(800, t.remaining - (Date.now() - t.started));
  }
  function dismissToast(id) {
    const t = toasts.find((x) => x.id === id);
    if (!t || t.leaving) return;
    t.leaving = true;
    clearTimeout(t.handle);
    t.el.classList.add('leaving');
    setTimeout(() => { t.el.remove(); toasts.splice(toasts.indexOf(t), 1); }, 200);
  }
  function toast(message, type = 'info') {
    if (!(type in T_DUR)) type = 'info';
    message = String(message ?? '');
    const twin = toasts.find((t) => !t.leaving && t.type === type && t.message === message);
    if (twin) { twin.remaining = twin.duration; toastStart(twin); return twin.id; }  // same message: restart, don't stack
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.setAttribute('role', type === 'error' || type === 'warning' ? 'alert' : 'status');
    el.setAttribute('aria-atomic', 'true');
    el.innerHTML = `<span class="toast-icon">${icon(T_ICON[type], 18)}</span>
      <div class="toast-body"><span class="toast-label">${T_LABEL[type]}</span><span class="toast-msg"></span></div>
      <button type="button" class="toast-close" aria-label="Dismiss notification">&times;</button>`;
    el.querySelector('.toast-msg').textContent = message;
    const t = { id: ++toastSeq, el, type, message, duration: T_DUR[type], remaining: T_DUR[type], handle: null };
    el.querySelector('.toast-close').onclick = () => dismissToast(t.id);
    el.addEventListener('pointerenter', () => toastPause(t));
    el.addEventListener('pointerleave', () => toastStart(t));
    el.addEventListener('focusin', () => toastPause(t));
    el.addEventListener('focusout', () => toastStart(t));
    toastWrap().appendChild(el);
    toasts.push(t);
    toastStart(t);
    const visible = toasts.filter((x) => !x.leaving);
    if (visible.length > 3) dismissToast(visible[0].id);
    return t.id;
  }

  // ───────────────────────────── dropdowns: a trigger + a floating .menu-panel (moved to <body>, so no glass nesting)
  const openMenus = new Set();
  // keepOpen: items that do not close the menu when clicked (the model menu's checkboxes)
  function dropdown(trigger, panel, { align = 'start', matchWidth = false, itemSel = '[role=option],[role=menuitemradio],[role=menuitem]', onOpen, maxHeight, keepOpen } = {}) {
    document.body.appendChild(panel);
    panel.hidden = true;
    const items = () => $$(itemSel, panel).filter((x) => !x.disabled && x.offsetParent !== null);
    const api = { open, close, get isOpen() { return !panel.hidden; } };
    function place() {
      const r = trigger.getBoundingClientRect(), vw = innerWidth, vh = innerHeight;
      if (matchWidth) panel.style.minWidth = r.width + 'px';
      const cap = maxHeight ? maxHeight() : Infinity;  // e.g. the model menu stops at ~70% of the window and scrolls
      const st = panel.scrollTop;
      panel.style.maxHeight = '';
      const pw = panel.offsetWidth, ph = Math.min(panel.offsetHeight, cap);
      let left = align === 'end' ? r.right - pw : r.left;
      left = Math.max(8, Math.min(left, vw - pw - 8));
      const below = vh - r.bottom - 8, top = r.bottom + 6;
      const flip = ph > below && r.top > below;
      panel.dataset.placement = flip ? 'top' : 'bottom';
      panel.style.left = left + 'px';
      panel.style.maxHeight = Math.min(cap, flip ? r.top - 14 : below - 6) + 'px';
      panel.style.top = (flip ? Math.max(8, r.top - 6 - Math.min(ph, r.top - 14)) : top) + 'px';
      panel.style.overflowY = 'auto';
      panel.scrollTop = st;
    }
    function open() {
      if (!panel.hidden) return;
      openMenus.forEach((m) => { if (!m.panel.contains(trigger)) m.api.close(false); });
      panel.classList.remove('closing');
      if (panel !== document.body.lastElementChild) document.body.appendChild(panel);  // the newest menu paints on top (a menu opened from the settings popover)
      panel.hidden = false;
      onOpen?.();
      place();
      trigger.setAttribute('aria-expanded', 'true');
      openMenus.add(entry);
      const list = items();
      const sel = list.find((x) => x.getAttribute('aria-checked') === 'true' || x.getAttribute('aria-selected') === 'true') || list[0]
        || panel.querySelector('button, [tabindex]');
      requestAnimationFrame(() => { sel?.focus({ preventScroll: true }); sel?.scrollIntoView?.({ block: 'nearest' }); });
    }
    function close(refocus = false) {
      if (panel.hidden || panel.classList.contains('closing')) return;
      trigger.setAttribute('aria-expanded', 'false');
      openMenus.delete(entry);
      // close menus that were opened from inside this one
      openMenus.forEach((m) => { if (panel.contains(m.trigger)) m.api.close(false); });
      panel.classList.add('closing');
      setTimeout(() => { panel.hidden = true; panel.classList.remove('closing'); }, 150);
      if (refocus) trigger.focus({ preventScroll: true });
    }
    const entry = { trigger, panel, api, place };
    trigger.addEventListener('click', () => (panel.hidden ? open() : close(true)));
    trigger.addEventListener('keydown', (e) => {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && panel.hidden) { e.preventDefault(); open(); }
    });
    panel.addEventListener('keydown', (e) => {
      const list = items(), i = list.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); return; }
      if (!list.length || i < 0 && !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length].focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
      else if (e.key === 'Home') { e.preventDefault(); list[0].focus(); }
      else if (e.key === 'End') { e.preventDefault(); list[list.length - 1].focus(); }
      else if (e.key === 'Tab' && i >= 0) close(false);
    });
    panel.addEventListener('click', (e) => { if (e.target.closest(itemSel) && !(keepOpen && e.target.closest(keepOpen))) close(true); });
    return api;
  }
  document.addEventListener('pointerdown', (e) => {
    openMenus.forEach((m) => {
      if (m.panel.contains(e.target) || m.trigger.contains(e.target)) return;
      // a click inside a menu opened from this one counts as inside
      for (const o of openMenus) if (o !== m && m.panel.contains(o.trigger) && o.panel.contains(e.target)) return;
      m.api.close(false);
    });
  }, true);
  addEventListener('resize', () => openMenus.forEach((m) => m.place()));
  addEventListener('scroll', (e) => {
    openMenus.forEach((m) => { if (!m.panel.contains(e.target)) m.place(); });
  }, true);

  // ───────────────────────────── segmented control: role=radiogroup of role=radio buttons, roving tabindex
  function segmented(el, { value, onChange } = {}) {
    const btns = () => $$('[role=radio]', el);
    let current = null;
    function set(v, fire) {
      v = String(v);
      if (!btns().some((b) => b.dataset.value === v)) return;
      const changed = v !== current;
      current = v;
      btns().forEach((b) => { const on = b.dataset.value === v; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
      if (fire && changed) onChange?.(v);
    }
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[role=radio]');
      if (b && !b.disabled && el.contains(b)) set(b.dataset.value, true);
    });
    el.addEventListener('keydown', (e) => {
      const list = btns().filter((b) => !b.disabled), i = list.indexOf(document.activeElement);
      if (i < 0) return;
      let n = null;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (i + 1) % list.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (i - 1 + list.length) % list.length;
      else if (e.key === 'Home') n = 0;
      else if (e.key === 'End') n = list.length - 1;
      if (n === null) return;
      e.preventDefault();
      list[n].focus();
      set(list[n].dataset.value, true);
    });
    const initial = value ?? btns().find((b) => b.getAttribute('aria-checked') === 'true')?.dataset.value ?? btns()[0]?.dataset.value;
    if (initial !== undefined) set(initial, false);
    return {
      get value() { return current; },
      set: (v) => set(v, false),
      disable(d = true) { el.setAttribute('aria-disabled', String(!!d)); btns().forEach((b) => { b.disabled = !!d; }); },
    };
  }

  // ───────────────────────────── theme: light | dark | system, with the telecloud cross-fade
  const root = document.documentElement;
  const darkMQ = matchMedia('(prefers-color-scheme: dark)');
  const THEMES = [['light', 'Light', 'sun'], ['dark', 'Dark', 'moon'], ['system', 'System', 'monitor']];
  const themePref = () => { const t = store.get('asr-theme'); return t === 'light' || t === 'dark' ? t : 'system'; };
  function applyTheme(fade) {
    const pref = themePref();
    const t = pref === 'system' ? (darkMQ.matches ? 'dark' : 'light') : pref;
    if (fade && root.getAttribute('data-theme') !== t) {
      root.classList.add('theme-fade');
      setTimeout(() => root.classList.remove('theme-fade'), 300);
    }
    root.setAttribute('data-theme', t);
    const btn = $('#themeBtn');
    if (btn) {
      const [, label, ic] = THEMES.find((x) => x[0] === pref);
      btn.innerHTML = icon(ic, 17);
      btn.setAttribute('aria-label', `Theme: ${label}`);
    }
    $$('#themeMenu [role=menuitemradio]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.value === pref)));
  }
  function setTheme(pref) { store.set('asr-theme', pref === 'system' ? null : pref); applyTheme(true); }
  darkMQ.addEventListener?.('change', () => { if (themePref() === 'system') applyTheme(true); });

  // ───────────────────────────── global settings: models + language (top bar)
  // Models come from /api/info. Newer servers add short / sub / group ("local" | "whisper" | "gemini") / cloud /
  // downloaded / size per model and a `gemini` object; older ones send only key + label, so everything falls back to
  // the label (and a missing group counts as "local").
  // Several models can be selected (1..4, in the order they were ticked); the first is the primary one: live mode and
  // single-model places use it, files and clips run all of them. Stored as `asr-models` (comma-separated keys).
  const DEFAULT_MODEL = 'finetuned-v2';
  const MAX_MODELS = 4;
  const uniq = (a) => [...new Set(a)];
  function loadModels() {
    let keys = uniq(String(store.get('asr-models') || '').split(',').map((k) => k.trim()).filter(Boolean)).slice(0, MAX_MODELS);
    if (!store.get('asr-v2-moved')) {  // once: a selection saved before v2 existed gets v2 in place of v1
      store.set('asr-v2-moved', '1');
      if (keys.includes('finetuned') && !keys.includes('finetuned-v2')) {
        keys = keys.map((k) => (k === 'finetuned' ? 'finetuned-v2' : k));
        store.set('asr-models', keys.join(','));
      }
    }
    if (keys.length) return keys;
    const old = store.get('asr-model');  // the single choice of earlier versions
    if (old) { store.set('asr-models', old); store.set('asr-model', null); }
    return [old || DEFAULT_MODEL];
  }
  const settings = {
    models: loadModels(),
    get model() { return this.models[0]; },
    language: ['auto', 'km', 'en'].includes(store.get('asr-lang')) ? store.get('asr-lang') : 'auto',
  };
  const cfg = () => ({ model: settings.models[0], models: settings.models.slice(), language: settings.language });
  const shortLabel = (label) => String(label || '').replace(/\s*\(.*\)\s*$/, '');
  const subLabel = (label) => (String(label || '').match(/\((.*)\)\s*$/) || [])[1] || '';
  const NAMES = { 'finetuned-v2': 'Fine-tuned v2', finetuned: 'Fine-tuned v1', original: 'Original' };
  const GROUPS = [['local', 'Your models'], ['khmer', 'Khmer · community'], ['whisper', 'Whisper · OpenAI'], ['gemini', 'Gemini · Google cloud']];
  const groupOf = (m) => (GROUPS.some(([g]) => g === m?.group) ? m.group : 'local');
  const findModel = (key) => (info?.models || []).find((m) => m.key === key) || null;
  const asModel = (m) => (typeof m === 'string' ? findModel(m) || { key: m, group: m.startsWith('gemini/') ? 'gemini' : m.startsWith('whisper-') ? 'whisper' : m.startsWith('qwen3-') ? 'khmer' : 'local' } : m);
  const isCloud = (m) => {
    m = asModel(m);
    return !!m && (m.cloud === true || m.group === 'gemini');
  };
  const modelShort = (m) => {
    if (typeof m === 'string') m = findModel(m) || { key: m };
    if (!m) return '';
    return m.short || (m.label ? shortLabel(m.label) : NAMES[m.key] || String(m.key || '').replace(/^gemini\//, ''));
  };
  // The icon of a model everywhere (menu, trigger stack, run rows): cloud / two columns / waveform / sparkles
  const modelIcon = (m) => { m = asModel(m); return isCloud(m) ? 'cloud' : m?.key === 'original' ? 'columns' : groupOf(m) === 'whisper' ? 'wave' : 'sparkles'; };
  const needsDownload = (m) => !!m && m.downloaded === false && !isCloud(m);
  const modelSub = (m) => {
    let sub = m.sub ?? subLabel(m.label);
    if (needsDownload(m) && m.size && !String(sub).includes(m.size)) sub = (sub ? sub + ' · ' : '') + m.size + ' download';
    return sub;
  };
  const readyModels = () => (info?.models || []).filter((m) => m.ready);
  const gemini = () => info?.gemini;  // undefined: this server has no Gemini support (older server.py)
  const listNames = (keys) => {
    const n = keys.map(modelShort);
    return n.length < 2 ? n.join('') : n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1];
  };
  let modelMenu = null, langSeg = null, menuHtml = '';
  function emitCfg() { window.dispatchEvent(new CustomEvent('app:cfg', { detail: cfg() })); }
  function sayInMenu(text) {  // screen readers: what a click in the model menu did (the menu stays open)
    const live = $('#modelMenu .mm-live');
    if (!live) return;
    // the same sentence twice in a row must still be read: alternate a trailing no-break space
    live.textContent = live.textContent === text ? text + '\u00a0' : text;
  }
  // Replace the whole selection (keys in order; the first becomes primary). Returns false when nothing changed.
  function setModels(keys, { quiet = false } = {}) {
    keys = uniq((keys || []).filter(Boolean)).slice(0, MAX_MODELS);
    if (!keys.length || keys.join(',') === settings.models.join(',')) return false;
    const added = keys.filter((k) => !settings.models.includes(k));
    settings.models = keys;
    store.set('asr-models', keys.join(','));
    if (!quiet) for (const k of added) {
      const m = findModel(k);
      if (!m) continue;
      if (needsDownload(m)) toast(`${modelShort(m)} downloads ${m.size || 'its model files'} the first time it is used.`, 'info');
      else if (isCloud(m) && !store.get('asr-cloud-told')) {
        store.set('asr-cloud-told', '1');
        toast('Audio will be sent to Google while a Gemini model is selected.', 'warning');
      }
    }
    renderModels();
    renderStatus();
    emitCfg();
    refreshInfo();
    return true;
  }
  const setModel = (key, opts) => setModels([key], opts);
  function nudgeItem(key) {  // a refused click: the row shakes a little (not with reduced motion)
    const b = $(`#modelMenu [data-value="${CSS.escape(key)}"]`);
    if (!b) return;
    b.classList.remove('is-shaking'); void b.offsetWidth; b.classList.add('is-shaking');
    b.addEventListener('animationend', () => b.classList.remove('is-shaking'), { once: true });
  }
  function toggleModel(key) {
    const cur = settings.models;
    if (cur.includes(key)) {
      if (cur.length === 1) { nudgeItem(key); sayInMenu('At least one model stays selected.'); return; }
      setModels(cur.filter((k) => k !== key));
      sayInMenu(`${modelShort(key)} removed. ${settings.models.length} selected, ${modelShort(settings.models[0])} first.`);
    } else {
      if (cur.length >= MAX_MODELS) { nudgeItem(key); toast(`Up to ${MAX_MODELS} models at once.`, 'info'); return; }
      setModels([...cur, key]);
      sayInMenu(`${modelShort(key)} added. ${settings.models.length} selected.`);
    }
  }
  function modelItem(m) {
    const pos = settings.models.indexOf(m.key), on = pos >= 0, multi = settings.models.length > 1;
    const name = modelShort(m), sub = modelSub(m);
    const order = on && multi
      ? `<span class="menu-order${pos === 0 ? ' is-primary' : ''}" title="${pos === 0 ? 'First: live mode uses this one' : `Runs as number ${pos + 1}`}">${pos + 1}</span>` : '';
    return `<div class="menu-row" role="none">
      <button type="button" class="menu-item" role="menuitemcheckbox" data-value="${esc(m.key)}" aria-checked="${on}" aria-keyshortcuts="Alt+Enter">
        <span class="menu-box" aria-hidden="true"></span>
        ${icon(modelIcon(m), 16)}
        <span class="menu-item-text"><span>${esc(name)}${on && multi && pos === 0 ? '<span class="sr-only">, first (live mode uses it)</span>' : ''}</span>${sub ? `<span class="menu-item-sub">${esc(sub)}</span>` : ''}</span>
        ${needsDownload(m) ? `<span class="menu-item-flag">${icon('download', 14)}</span>` : ''}
        ${order}
      </button>
      <button type="button" class="menu-only" role="menuitem" data-only="${esc(m.key)}" tabindex="-1" title="Select only ${esc(name)} (Alt-click)">Only<span class="sr-only"> ${esc(name)}</span></button>
    </div>`;
  }
  const actionItem = (action, ic, text, sub = '', tone = '') => `
      <button type="button" class="menu-item is-action" role="menuitem" data-action="${action}" aria-haspopup="dialog">
        ${icon(ic, 16)}
        <span class="menu-item-text"><span>${esc(text)}</span>${sub ? `<span class="menu-item-sub${tone ? ' is-' + tone : ''}">${esc(sub)}</span>` : ''}</span>
      </button>`;
  function renderTrigger() {
    const keys = settings.models, more = keys.length - 1, trigger = $('#modelTrigger');
    const val = $('#modelValue');
    if (val) {
      val.innerHTML = `<span class="select-name">${esc(modelShort(keys[0]))}</span>` + (more
        ? `<span class="select-more" aria-hidden="true">+${more}</span><span class="sr-only">, plus ${esc(listNames(keys.slice(1)))}</span>` : '');
    }
    if (!trigger) return;
    trigger.classList.toggle('is-cloud', keys.some(isCloud));
    trigger.classList.toggle('is-multi', more > 0);
    if (more) trigger.title = `${keys.length} models run on files and test clips: ${listNames(keys)}. Live mode uses ${modelShort(keys[0])}.`;
    else trigger.removeAttribute('title');
    const stack = $('#modelStack');
    if (stack) {
      const html = more ? keys.map((k, i) => `<span class="stack-dot${isCloud(k) ? ' is-cloud' : ''}" style="z-index:${keys.length - i}">${icon(modelIcon(k), 10)}</span>`).join('') : '';
      if (stack.innerHTML !== html) stack.innerHTML = html;
    }
  }
  function renderModels() {
    const panel = $('#modelMenu'), body = panel && $('.mm-body', panel), models = readyModels();
    if (models.length) {
      const keep = settings.models.filter((k) => models.some((m) => m.key === k));
      if (keep.length < settings.models.length) {
        // A selected model is gone (Gemini key removed, model list changed…): drop it; none left -> the fine-tuned one
        const gone = settings.models.filter((k) => !keep.includes(k));
        settings.models = keep.length ? keep : [models.some((m) => m.key === DEFAULT_MODEL) ? DEFAULT_MODEL : models[0].key];
        store.set('asr-models', settings.models.join(','));
        toast(keep.length
          ? `${listNames(gone)} ${gone.length === 1 ? 'is' : 'are'} no longer available and ${gone.length === 1 ? 'was' : 'were'} taken off the selection.`
          : `The model picked before is no longer available. Using ${modelShort(settings.models[0])}.`, 'info');
        setTimeout(() => { renderStatus(); emitCfg(); }, 0);
      }
    }
    renderTrigger();
    if (!body) return;
    let html = '';
    if (!models.length) html = '<div class="menu-head">Waiting for the server…</div>';
    const g = gemini();
    if (models.length) for (const [key, title] of GROUPS) {
      const list = models.filter((m) => groupOf(m) === key);
      let items = list.map(modelItem).join('');
      if (key === 'gemini' && g !== undefined) {
        if (!g?.configured) items += actionItem('gemini', 'key', 'Connect Gemini…', 'Use your own Google API key');
        else items += actionItem('gemini', 'key', 'Gemini settings…', g.error || (g.key_hint ? `Key ${g.key_hint}` : ''), g.error ? 'warning' : '');
      }
      if (!items) continue;
      html += `<div class="menu-group" role="group" aria-labelledby="mg-${key}">
        <div class="menu-head" id="mg-${key}">${esc(title)}${key === 'gemini' ? icon('cloud', 13) : ''}</div>${items}</div>`;
    }
    if (models.length) {
      const n = settings.models.length;
      html += `<div class="menu-foot" role="none">
        <span class="menu-foot-count"><b>${n}</b> selected${n < MAX_MODELS ? '' : ' (most)'}</span>
        ${n > 1 ? `<span class="menu-foot-sep" aria-hidden="true">·</span><button type="button" class="menu-foot-btn" role="menuitem" data-action="clear">Clear to ${esc(modelShort(settings.models[0]))}</button>`
          : `<span class="menu-foot-hint">Tick more to compare</span>`}
      </div>`;
    }
    if (html === menuHtml) return;  // unchanged: keep focus and scroll position
    const act = panel.contains(document.activeElement) ? document.activeElement : null;
    const again = act?.dataset.value !== undefined ? `[data-value="${CSS.escape(act.dataset.value)}"]`
      : act?.dataset.only !== undefined ? `[data-only="${CSS.escape(act.dataset.only)}"]`
      : act?.dataset.action ? `[data-action="${act.dataset.action}"]` : null;
    body.innerHTML = html;
    menuHtml = html;
    if (again) (panel.querySelector(again) || (act?.dataset.action === 'clear' && panel.querySelector('[aria-checked=true]')))?.focus({ preventScroll: true });
  }

  // ───────────────────────────── /api/info polling, status pill, privacy note
  let info = null, offline = false, infoTimer = null, infoBusy = false, firstInfo = false, offlineToast = null;
  function renderPrivacy() {
    const note = $('#privacyNote');
    if (note) {
      // Any selected Gemini model sends the audio to Google, even when it is not the first one
      const clouds = settings.models.filter(isCloud), mixed = clouds.length && clouds.length < settings.models.length;
      const summaries = !!info?.gemini?.configured;  // History summaries and Ask AI send transcript text to Gemini
      const state = clouds.length ? (mixed ? 'mixed:' + clouds.join(',') : 'cloud') : summaries ? 'local+text' : 'local';
      if (note.dataset.cloud !== state) {
        note.dataset.cloud = state;
        note.classList.toggle('is-cloud', !!clouds.length);
        note.innerHTML = clouds.length
          ? `<span class="row">${icon('cloud', 14)}<b>Using Google Gemini</b></span><span></span>`
          : `<span class="row">${icon('lock', 14)}Runs on this computer</span><span>${summaries ? 'Audio never leaves it. Transcripts go to Gemini for summaries and Ask AI.' : 'Audio and text never leave it.'}</span>`;
        if (clouds.length) note.lastElementChild.textContent = mixed ? `Audio is sent to Google for ${listNames(clouds)}.` : 'Audio is sent to Google.';
      }
    }
    const btn = $('#geminiBtn'), g = gemini();
    if (btn) {
      btn.hidden = g === undefined;
      const st = $('.footer-btn-state', btn);
      if (st && g !== undefined) {
        st.textContent = g?.configured ? 'Connected' : 'Not connected';
        st.className = 'footer-btn-state badge ' + (g?.configured ? (g.error ? 'is-warning' : 'is-success') : 'is-neutral');
      }
    }
  }
  function renderStatus() {
    renderPrivacy();
    const pill = $('#statusPill');
    if (!pill) return;
    const dev = $('.status-device', pill), state = $('.status-state', pill);
    pill.classList.remove('is-ready', 'is-loading', 'is-offline', 'is-cloud');
    if (offline) {
      pill.classList.add('is-offline');
      dev.textContent = '';
      state.textContent = 'Offline';
      pill.title = 'Cannot reach the server. Is `bash web/run.sh` running?';
      return;
    }
    if (!info) { dev.textContent = ''; state.textContent = 'Connecting…'; pill.classList.add('is-loading'); return; }
    const sel = settings.models.map(asModel), n = sel.length;
    const clouds = sel.filter(isCloud), locals = sel.filter((m) => !isCloud(m));
    if (clouds.length) {
      pill.classList.add('is-cloud');
      dev.textContent = '';
      state.textContent = locals.length ? `${n} models · Gemini cloud` : n > 1 ? `${n} models · cloud` : 'Gemini · cloud';
      pill.title = `${listNames(clouds.map((m) => m.key))} ${clouds.length === 1 ? 'runs' : 'run'} in Google's cloud: audio is sent to Google for transcription.`
        + (locals.length ? ` ${listNames(locals.map((m) => m.key))} ${locals.length === 1 ? 'runs' : 'run'} on this computer.` : '');
      return;
    }
    const device = info.device === 'cpu' ? 'CPU' : String(info.device || '').replace(/^NVIDIA\s+(GeForce\s+)?/i, '');
    const anyLoaded = info.models.some((x) => x.loaded && !isCloud(x));
    const toFetch = locals.filter(needsDownload);
    dev.textContent = device + ' · ';
    if (locals.every((m) => m.loaded)) { pill.classList.add('is-ready'); state.textContent = n > 1 ? `${n} models ready` : 'Model ready'; }
    else if (toFetch.length === 1) { state.textContent = `Downloads ${toFetch[0].size || 'the model'} on first use`; }
    else if (toFetch.length) { state.textContent = `${toFetch.length} models download on first use`; }
    else if (!anyLoaded) { state.textContent = 'Sleeping · wakes on use'; }  // the server loads a model only when asked
    else if (n > 1 && sel[0].loaded) { pill.classList.add('is-ready'); state.textContent = `${locals.filter((m) => m.loaded).length} of ${n} loaded`; }
    else { state.textContent = 'Loads on first use'; }
    pill.title = `Running on ${info.device}. ` + sel.map((m) => `${modelShort(m)}: ${m.loaded ? 'loaded' : needsDownload(m) ? 'not downloaded yet' : 'not loaded yet'}`).join('. ')
      + '. Everything stays on this computer.';
  }

  // ───────────────────────────── Gemini key dialog (telecloud Modal: Escape closes, focus inside, Tab trapped,
  // focus returns to the opener). The key goes to the server once; only its last 4 characters ever come back.
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const KEY_PAGE = 'https://aistudio.google.com/apikey';
  let gm = null;  // the open dialog: {el, opener, mode: form | saved | done, busy, removeArmed}
  const detailOf = (j, r) => (typeof j?.detail === 'string' && j.detail) || `The server answered ${r.status} ${r.statusText}`.trim();
  function applyGemini(g, models) {  // put a fresh Gemini state + model list into App.info right away (the poll confirms it)
    if (!info) return;
    info = { ...info, gemini: { ...(info.gemini || {}), ...g }, models: info.models.filter((m) => groupOf(m) !== 'gemini').concat(models || []) };
    renderModels();
    renderStatus();
    window.dispatchEvent(new CustomEvent('app:info', { detail: info }));
  }
  function openGemini(opener = document.activeElement) {
    if (gm) return;
    gm = { opener, mode: gemini()?.configured ? 'saved' : 'form', busy: false };
    // Built on the next tick: a click in the model menu first closes the menu (which refocuses its trigger)
    setTimeout(() => {
      openMenus.forEach((m) => m.api.close(false));
      const el = document.createElement('div');
      el.className = 'modal-backdrop open';
      el.innerHTML = `
        <div class="modal-dialog gm-dialog" role="dialog" aria-modal="true" aria-labelledby="gmTitle" aria-describedby="gmLead" tabindex="-1">
          <div class="modal-header">
            <h2 class="modal-title" id="gmTitle">Connect Google Gemini</h2>
            <button type="button" class="modal-close" aria-label="Close dialog">&times;</button>
          </div>
          <div class="modal-body"></div>
          <div class="modal-footer"></div>
        </div>`;
      gm.el = el;
      document.body.appendChild(el);
      const dialog = $('.modal-dialog', el);
      $('.modal-close', el).onclick = () => !gm?.busy && closeGemini();
      let downOnBackdrop = false;
      el.addEventListener('pointerdown', (e) => { downOnBackdrop = e.target === el; });
      el.addEventListener('click', (e) => { if (e.target === el && downOnBackdrop && !gm?.busy) closeGemini(); });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!gm?.busy) closeGemini(); return; }
        if (e.key !== 'Tab') return;
        const items = $$(FOCUSABLE, dialog).filter((x) => x.offsetParent !== null);
        if (!items.length) { e.preventDefault(); return; }
        const first = items[0], last = items[items.length - 1], a = document.activeElement;
        if (e.shiftKey && (a === first || a === dialog)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && a === last) { e.preventDefault(); first.focus(); }
      });
      renderGemini();
      ($('#gmKey', el) || dialog).focus({ preventScroll: true });
    }, 0);
  }
  function closeGemini() {
    if (!gm?.el) return;
    const { el, opener } = gm;
    clearTimeout(gm.removeTimer);
    gm = null;
    el.classList.add('closing');
    setTimeout(() => el.remove(), 160);
    // The opener may sit in a popover that has closed meanwhile (narrow screens): fall back to a visible control
    const back = [opener, $('#modelTrigger'), $('#settingsBtn')].find((x) => x?.isConnected && x.offsetParent !== null && !$('.modal-backdrop')?.contains(x));
    back?.focus({ preventScroll: true });
  }
  function renderGemini(focus) {
    if (!gm?.el) return;
    const g = gemini() || {}, el = gm.el, body = $('.modal-body', el), foot = $('.modal-footer', el);
    const env = g.source === 'env', def = g.default_model && findModel(g.default_model);
    const useDef = def && !settings.models.includes(def.key) && !settings.models.some(isCloud);
    const status = g.configured ? `
      <div class="gm-status">
        <span class="badge ${env ? 'is-info' : 'is-success'}">${env ? 'From the environment' : 'Connected'}</span>
        <span class="gm-status-text">Key <b>${esc(g.key_hint || '')}</b> ${env ? 'in use' : 'saved'}</span>
      </div>
      ${env ? '<p class="gm-note">This key comes from the <code>GEMINI_API_KEY</code> environment variable, so it can’t be removed here. Unset it and restart the server to stop using it.</p>' : ''}
      ${g.error ? `<div class="alert-box warning">${icon('alert-triangle', 16)}<span>${esc(g.error)}</span></div>` : ''}` : '';
    let html = `<p class="gm-lead" id="gmLead">Gemini models transcribe in Google’s cloud: while one is selected, <strong>your audio is sent to Google</strong>.
      Your key is stored only on this computer, in <code>web/secrets/</code>, and is never shown again.</p>`;
    if (gm.mode === 'done') {
      const n = (info?.models || []).filter((m) => groupOf(m) === 'gemini').length;
      html = `<div class="gm-done" role="status">
          <span class="gm-done-icon">${successCheck(44)}</span>
          <strong>Gemini is connected</strong>
          <span>Key <b>${esc(g.key_hint || '')}</b> works and is saved. ${n ? `${n} Gemini model${n === 1 ? ' is' : 's are'} now in the Model menu.` : 'Google did not list any models for this key yet.'}</span>
        </div>`;
    } else if (gm.mode === 'saved') {
      html += status;
    } else {
      html += status + `
        <form class="gm-form" id="gmForm" novalidate autocomplete="off">
          <div class="form-group">
            <div class="gm-field-row">
              <label for="gmKey">${g.configured ? 'New API key' : 'API key'}</label>
              <a class="gm-link" href="${KEY_PAGE}" target="_blank" rel="noopener">Get a key${icon('external', 13)}<span class="sr-only"> (opens in a new tab)</span></a>
            </div>
            <div class="input-wrap">
              <input id="gmKey" name="gemini-api-key" class="input-field has-action" type="password" placeholder="AIza…" autocomplete="off" spellcheck="false" autocapitalize="off" aria-describedby="gmErr gmHint">
              <button type="button" class="input-action" aria-label="Show key" aria-pressed="false">${icon('eye', 16)}</button>
            </div>
            <div class="gm-caps" aria-live="polite"></div>
            <p class="input-hint is-error" id="gmErr" aria-live="assertive"></p>
            <span class="input-hint muted" id="gmHint">Create one in Google AI Studio (aistudio.google.com/apikey), copy it and paste it here. It is checked with Google before it is saved.</span>
          </div>
        </form>`;
    }
    body.innerHTML = html;
    const canRemove = g.configured && !env && gm.mode !== 'done';
    const btn = (cls, act, label, extra = '') => `<button type="${act === 'save' ? 'submit' : 'button'}" class="btn ${cls}" data-act="${act}"${act === 'save' ? ' form="gmForm"' : ''}${extra}>${label}</button>`;
    let right = '';
    if (gm.mode === 'form') right = btn('btn-secondary', g.configured ? 'back' : 'close', 'Cancel') + btn('btn-primary', 'save', `${icon('check', 15)}Save and check key`);
    else if (gm.mode === 'saved') right = btn('btn-secondary', 'replace', 'Replace key') + (useDef ? btn('btn-primary', 'use', `Use ${esc(modelShort(def))}`) : btn('btn-primary', 'close', 'Done'));
    else right = useDef ? btn('btn-secondary', 'close', 'Close') + btn('btn-primary', 'use', `Use ${esc(modelShort(def))}`) : btn('btn-primary', 'close', 'Done');
    foot.innerHTML = `${canRemove ? `<div class="gm-foot-start">${btn('btn-quiet gm-remove', 'remove', `${icon('trash', 15)}<span>Remove key</span>`)}</div>` : ''}${right}`;
    foot.onclick = (e) => {
      const b = e.target.closest('[data-act]');
      if (!b || b.disabled || gm?.busy) return;
      const act = b.dataset.act;
      if (act === 'close') closeGemini();
      else if (act === 'back') { gm.mode = 'saved'; renderGemini('[data-act=replace]'); }
      else if (act === 'replace') { gm.mode = 'form'; renderGemini('#gmKey'); }
      else if (act === 'use') { const key = gemini()?.default_model; closeGemini(); if (key) setModel(key); }
      else if (act === 'remove') removeGeminiKey(b);
    };
    const remove = $('[data-act=remove]', foot);
    remove?.addEventListener('blur', () => disarmRemove(remove));
    const form = $('#gmForm', el);
    if (form) wireKeyField(form);
    const target = focus && $(focus, el);
    if (target) target.focus({ preventScroll: true });
    else if (focus) $('.modal-dialog', el).focus({ preventScroll: true });
  }
  function wireKeyField(form) {
    const input = $('#gmKey', form), eye = $('.input-action', form), caps = $('.gm-caps', form), err = $('#gmErr', form);
    const capsLock = (e) => {
      const on = !!e.getModifierState?.('CapsLock');
      if (on !== !!caps.firstChild) caps.innerHTML = on ? `<p class="input-hint is-warning">${icon('alert', 13)}Caps Lock is on</p>` : '';
    };
    input.addEventListener('keydown', capsLock);
    input.addEventListener('keyup', capsLock);
    input.addEventListener('blur', () => { caps.innerHTML = ''; });
    input.addEventListener('input', () => { if (input.getAttribute('aria-invalid')) { input.removeAttribute('aria-invalid'); err.textContent = ''; } });
    eye.addEventListener('mousedown', (e) => e.preventDefault());  // keep the caret in the field
    eye.addEventListener('click', () => {
      const sel = [input.selectionStart, input.selectionEnd], show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      eye.innerHTML = icon(show ? 'eye-off' : 'eye', 16);
      eye.setAttribute('aria-label', show ? 'Hide key' : 'Show key');
      eye.setAttribute('aria-pressed', String(show));
      if (document.activeElement === input && sel[0] !== null) input.setSelectionRange(...sel);
    });
    form.addEventListener('submit', (e) => { e.preventDefault(); saveGeminiKey(form); });
  }
  function gmBusy(on, label) {
    if (!gm?.el) return;
    gm.busy = on;
    const el = gm.el, save = $('[data-act=save]', el), input = $('#gmKey', el);
    $$('.modal-footer button, .modal-close', el).forEach((b) => { if (b !== save) b.disabled = on; });
    if (input) { input.readOnly = on; input.closest('.form-group').setAttribute('aria-busy', String(on)); }
    if (save) {
      save.classList.toggle('is-busy', on);
      save.innerHTML = on ? `<span class="spinner-sm" aria-hidden="true"></span>${label}` : `${icon('check', 15)}Save and check key`;
    }
  }
  async function saveGeminiKey(form) {
    if (gm?.busy) return;
    const input = $('#gmKey', form), err = $('#gmErr', form);
    const fail = (msg) => {
      if (!gm?.el) return;
      input.setAttribute('aria-invalid', 'true');
      err.innerHTML = `${icon('alert', 13)}<span></span>`;
      err.querySelector('span').textContent = msg;
      const wrap = input.closest('.input-wrap');
      wrap.classList.remove('is-shaking'); void wrap.offsetWidth; wrap.classList.add('is-shaking');
      input.focus({ preventScroll: true });
    };
    const key = input.value.trim();
    if (!key) { fail('Paste your Gemini API key first.'); return; }
    gmBusy(true, 'Checking with Google…');
    try {
      const r = await fetch('/api/gemini/key', { method: 'POST', body: new URLSearchParams({ key }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(r.status === 404 || r.status === 405
          ? 'This server does not support Gemini yet. Update web/server.py, restart it and try again.' : detailOf(j, r));
      }
      if (!gm?.el) return;
      applyGemini({ configured: true, key_hint: j.key_hint, source: 'saved', default_model: j.default_model || null, error: null }, j.models);
      const n = (j.models || []).length;
      toast(`Gemini connected · ${n} model${n === 1 ? '' : 's'} available.`, 'success');
      gmBusy(false);
      gm.mode = 'done';
      renderGemini('.modal-footer .btn-primary');
      refreshInfo();
    } catch (e) {
      gmBusy(false);
      fail(e instanceof TypeError ? 'Cannot reach the server. Is it still running?' : e.message);
    }
  }
  function disarmRemove(b) {
    if (!gm || !b?.isConnected || !b.classList.contains('is-armed')) return;
    clearTimeout(gm.removeTimer);
    b.classList.remove('is-armed', 'btn-danger');
    b.classList.add('btn-quiet');
    b.innerHTML = `${icon('trash', 15)}<span>Remove key</span>`;
  }
  async function removeGeminiKey(b) {
    if (!b.classList.contains('is-armed')) {  // two steps: there is no undo, the key is not kept anywhere else
      b.classList.add('is-armed', 'btn-danger');
      b.classList.remove('btn-quiet');
      b.innerHTML = `${icon('trash', 15)}<span>Click again to remove</span>`;
      clearTimeout(gm.removeTimer);
      gm.removeTimer = setTimeout(() => disarmRemove(b), 4000);
      return;
    }
    clearTimeout(gm.removeTimer);
    gmBusy(true);
    b.innerHTML = '<span class="spinner-sm" aria-hidden="true"></span><span>Removing…</span>';
    try {
      const r = await fetch('/api/gemini/key', { method: 'DELETE' });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(detailOf(j, r));
      if (j.source === 'env') {
        toast('The saved key was removed. Gemini still uses the key from GEMINI_API_KEY.', 'info');
      } else {
        toast('Gemini key removed. Gemini models are no longer available.', 'success');
        applyGemini({ configured: false, key_hint: null, source: null, default_model: null, error: null }, []);
      }
      if (gm?.el) { gmBusy(false); gm.mode = gemini()?.configured ? 'saved' : 'form'; renderGemini(gm.mode === 'form' ? '#gmKey' : true); }
      refreshInfo();
    } catch (e) {
      gmBusy(false);
      disarmRemove(b);
      toast('Could not remove the key: ' + (e instanceof TypeError ? 'cannot reach the server.' : e.message), 'error');
    }
  }
  async function pollInfo() {
    if (infoBusy) return;
    infoBusy = true;
    clearTimeout(infoTimer);
    let next = 2000;
    try {
      const r = await fetch('/api/info', { cache: 'no-store' });
      if (!r.ok) throw new Error(r.statusText);
      const j = await r.json();
      const changed = JSON.stringify(j) !== JSON.stringify(info);
      const wasOffline = offline;
      info = j; offline = false;
      if (wasOffline && offlineToast) { dismissToast(offlineToast); offlineToast = null; toast('Connected to the server again.', 'success'); }
      if (changed || wasOffline) {
        renderModels();
        renderStatus();
        renderUser();
        window.dispatchEvent(new CustomEvent('app:info', { detail: j }));
      }
      const selLoaded = j.models.some((m) => m.key === settings.model && m.loaded);
      next = selLoaded ? 20000 : 6000;  // nothing loaded = the server is asleep, not loading: no need to poll fast
    } catch {
      if (!offline) { offline = true; renderStatus(); offlineToast = toast('Cannot reach the server. Is `bash web/run.sh` running?', 'error'); }
      next = 3000;
    } finally {
      infoBusy = false;
      if (!firstInfo) { firstInfo = true; hideSplash(); }
      infoTimer = setTimeout(pollInfo, document.hidden ? Math.max(next, 15000) : next);
    }
  }
  function refreshInfo() { setTimeout(pollInfo, 0); }
  function renderUser() {
    const el = $('#userEmail');
    if (el && info?.user?.email && el.textContent !== info.user.email) { el.textContent = info.user.email; el.title = info.user.email; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshInfo(); });

  // ───────────────────────────── boot splash (min ~400 ms, max 4 s, then fades)
  let splashGone = false;
  function hideSplash() {
    if (splashGone) return;
    splashGone = true;
    const el = $('#splash');
    if (!el) return;
    setTimeout(() => {
      el.classList.add('leaving');
      const done = () => el.remove();
      el.addEventListener('animationend', done, { once: true });
      setTimeout(done, 700);
    }, Math.max(0, 420 - performance.now()));
  }
  setTimeout(hideSplash, 4000);

  // ───────────────────────────── panels, sidebar, drawer
  const PANELS = ['live', 'file', 'activity', 'history', 'assistant', 'clips'];
  const TITLES = { live: 'Live microphone', file: 'Transcribe a file', activity: 'Activity', history: 'History', assistant: 'Ask AI', clips: 'Test clips' };
  let panel = null;
  const rectOf = (el) => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });
  function placePill(pill, el, instant) {
    if (!pill) return;
    if (!el) { pill.dataset.on = '0'; return; }
    const r = rectOf(el);
    const apply = () => { pill.style.transform = `translate(${r.x}px, ${r.y}px)`; pill.style.width = r.w + 'px'; pill.style.height = r.h + 'px'; };
    if (instant || pill.dataset.on !== '1') { pill.style.transition = 'none'; apply(); pill.getBoundingClientRect(); pill.style.transition = ''; }
    else apply();
    pill.dataset.on = '1';
  }
  const activePill = () => $('.nav-pill--active');
  function setPanel(name, { instant = false } = {}) {
    if (!PANELS.includes(name)) name = 'live';
    if (name === panel) return;
    panel = name;
    store.set('asr-panel', name);
    $$('.panel').forEach((p) => p.classList.toggle('on', p.dataset.panel === name));
    $$('.nav-link').forEach((a) => {
      const on = a.dataset.panel === name;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    placePill(activePill(), $('.nav-link.active'), instant);
    const crumb = $('#crumbTitle');
    if (crumb) crumb.textContent = TITLES[name];
    document.title = `${TITLES[name]} · Khmer Speech`;
    if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
    closeDrawer(false);
    window.scrollTo({ top: 0 });
    window.dispatchEvent(new CustomEvent('app:panel', { detail: { panel: name } }));
  }
  const panelFromHash = () => { const h = location.hash.replace('#', ''); return PANELS.includes(h) ? h : null; };

  function openDrawer() {
    const sb = $('#app-sidebar');
    sb.classList.add('open');
    $('#sidebarBackdrop').hidden = false;
    $('#menuBtn').setAttribute('aria-expanded', 'true');
    setTimeout(() => ($('.nav-link.active') || $('.nav-link'))?.focus(), 60);
  }
  function closeDrawer(refocus = true) {
    const sb = $('#app-sidebar');
    if (!sb?.classList.contains('open')) return;
    sb.classList.remove('open');
    $('#sidebarBackdrop').hidden = true;
    $('#menuBtn').setAttribute('aria-expanded', 'false');
    if (refocus) $('#menuBtn').focus();
  }

  function initShell() {
    hydrateIcons();

    // Theme menu
    const themeMenu = document.createElement('div');
    themeMenu.id = 'themeMenu';
    themeMenu.className = 'menu-panel';
    themeMenu.setAttribute('role', 'menu');
    themeMenu.setAttribute('aria-label', 'Theme');
    themeMenu.innerHTML = '<div class="menu-head">Appearance</div>' + THEMES.map(([v, label, ic]) =>
      `<button type="button" class="menu-item" role="menuitemradio" data-value="${v}" aria-checked="false">${icon(ic, 16)}<span class="menu-item-text">${label}</span><span class="menu-check">${icon('check', 15)}</span></button>`).join('');
    themeMenu.addEventListener('click', (e) => { const b = e.target.closest('[data-value]'); if (b) setTheme(b.dataset.value); });
    dropdown($('#themeBtn'), themeMenu, { align: 'end', itemSel: '[role=menuitemradio]' });
    applyTheme(false);

    // Model select: several at once (checkboxes; the menu stays open). Alt/Option-click or "Only" selects just one.
    const mm = document.createElement('div');
    mm.id = 'modelMenu';
    mm.className = 'menu-panel model-menu';
    mm.setAttribute('role', 'menu');
    mm.setAttribute('aria-label', 'Models');
    mm.innerHTML = '<div class="mm-body"></div><div class="sr-only mm-live" aria-live="polite"></div>';
    const onlyThis = (key) => { setModels([key]); modelMenu.close(true); };
    mm.addEventListener('click', (e) => {
      if (mm.hidden || mm.classList.contains('closing')) return;  // e.g. the click that follows an Alt+Space
      const only = e.target.closest('[data-only]');
      if (only) { onlyThis(only.dataset.only); return; }
      const b = e.target.closest('[data-value],[data-action]');
      if (!b) return;
      if (b.dataset.action === 'gemini') openGemini($('#modelTrigger'));
      else if (b.dataset.action === 'clear') { setModels([settings.models[0]]); sayInMenu(`Only ${modelShort(settings.models[0])} is selected.`); }
      else if (e.altKey) onlyThis(b.dataset.value);
      else toggleModel(b.dataset.value);
    });
    // Registered before dropdown()'s own handler: Alt+Enter / Alt+Space = only this; ArrowRight reaches a row's "Only"
    mm.addEventListener('keydown', (e) => {
      const a = document.activeElement;
      if (!a || !mm.contains(a)) return;
      if (a.matches('[role=menuitemcheckbox]')) {
        if ((e.key === 'Enter' || e.key === ' ') && e.altKey) { e.preventDefault(); onlyThis(a.dataset.value); }
        else if (e.key === 'ArrowRight') { const o = $('[data-only]', a.parentElement); if (o) { e.preventDefault(); o.focus(); } }
      } else if (a.dataset.only !== undefined) {
        const item = $('[role=menuitemcheckbox]', a.parentElement);
        if (e.key === 'ArrowLeft') { e.preventDefault(); item.focus(); }
        else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) item.focus();  // then the menu moves on from the row
      }
    });
    modelMenu = dropdown($('#modelTrigger'), mm, {
      align: 'start', itemSel: '[role=menuitemcheckbox],[role=menuitem]:not([data-only])', keepOpen: '[role=menuitemcheckbox],[data-action=clear]',
      onOpen: renderModels, maxHeight: () => Math.round(innerHeight * 0.7),
    });
    renderModels();
    $('#geminiBtn')?.addEventListener('click', (e) => openGemini(e.currentTarget));
    $('#signOutBtn')?.addEventListener('click', signOut);

    // Language
    langSeg = segmented($('#langSeg'), {
      value: settings.language,
      onChange: (v) => { settings.language = v; store.set('asr-lang', v); emitCfg(); },
    });

    // Settings popover on narrow screens: the same controls move into it
    const pop = document.createElement('div');
    pop.id = 'settingsPop';
    pop.className = 'menu-panel settings-pop';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', 'Model and language');
    const popMenu = dropdown($('#settingsBtn'), pop, { align: 'end', itemSel: '[role=option]' });
    const narrow = matchMedia('(max-width: 1120px)');
    const placeSettings = () => {
      const s = $('#topbarSettings');
      if (narrow.matches) { if (s.parentElement !== pop) pop.appendChild(s); }
      else if (s.parentElement === pop) { popMenu.close(false); modelMenu.close(false); $('#settingsBtn').before(s); }
    };
    narrow.addEventListener?.('change', placeSettings);
    placeSettings();

    // Navigation
    const nav = $('#sidebarNav');
    const hover = $('.nav-pill--hover');
    nav.addEventListener('pointerover', (e) => {
      const link = e.target.closest('.nav-link');
      if (!link || link.classList.contains('active') || e.pointerType === 'touch') { hover.dataset.on = '0'; return; }
      placePill(hover, link, hover.dataset.on !== '1');
    });
    nav.addEventListener('pointerleave', () => { hover.dataset.on = '0'; });
    $$('.nav-link').forEach((a) => a.addEventListener('click', (e) => {
      e.preventDefault();
      if (a.dataset.panel === panel) { closeDrawer(false); return; }
      history.pushState(null, '', '#' + a.dataset.panel);
      setPanel(a.dataset.panel);
    }));
    $('.sidebar-logo')?.addEventListener('click', (e) => { e.preventDefault(); history.pushState(null, '', '#live'); setPanel('live'); });
    $('.crumb-item[href]')?.addEventListener('click', (e) => { e.preventDefault(); history.pushState(null, '', '#live'); setPanel('live'); });
    addEventListener('hashchange', () => { const p = panelFromHash(); if (p) setPanel(p); });
    addEventListener('popstate', () => { const p = panelFromHash(); if (p) setPanel(p); });
    let rz;
    addEventListener('resize', () => { cancelAnimationFrame(rz); rz = requestAnimationFrame(() => placePill(activePill(), $('.nav-link.active'), true)); });

    $('#menuBtn').addEventListener('click', openDrawer);
    $('#sidebarClose').addEventListener('click', () => closeDrawer(true));
    $('#sidebarBackdrop').addEventListener('click', () => closeDrawer(true));
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if ($('#app-sidebar').classList.contains('open')) { closeDrawer(true); return; }
      openMenus.forEach((m) => m.api.close(true));
    });
    // Keep Tab inside the open drawer
    $('#app-sidebar').addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || !$('#app-sidebar').classList.contains('open')) return;
      const f = $$('a[href], button:not([disabled])', $('#app-sidebar')).filter((x) => x.offsetParent !== null);
      if (!f.length) return;
      if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); }
      else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
    });

    renderStatus();
    pollInfo();
  }

  // ───────────────────────────── public API
  window.App = {
    $, $$, esc, fmt, fmtBytes, cfg, download, copy, toast, dismissToast, store, micError, successCheck, icon, hydrateIcons,
    segmented, dropdown, setPanel, setTheme, refreshInfo, shortLabel, openGemini, signOut,
    setModels,                   // (keys[]) -> replace the selected models (first = primary); fires `app:cfg`
    modelIcon,                   // (key | model) -> icon name for App.icon(): cloud | columns | wave | sparkles
    MAX_MODELS,
    model: findModel,            // (key) -> the /api/info model object, or null
    modelShort,                  // (key | model) -> short display name ("Fine-tuned", "Gemini 3.8 Flash")
    isCloud,                     // (key | model) -> true when audio leaves this computer (Gemini)
    get info() { return info; },
    get panel() { return panel; },
    get models() { return readyModels(); },
  };

  // The DOM is parsed when a deferred script runs: build the shell now; choose the first panel on DOMContentLoaded,
  // after live.js / clips.js / upload.js have registered their `app:panel` listeners.
  initShell();
  const boot = () => setPanel(panelFromHash() || store.get('asr-panel') || 'live', { instant: true });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else setTimeout(boot, 0);
})();
