'use strict';
// Vanilla JS UI for eink-commute. No build step, no framework.
(() => {
  const $ = (id) => document.getElementById(id);
  const qsa = (sel, root = document) => [...root.querySelectorAll(sel)];
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const LEVEL_COLOR = { slow: '#e0a100', jam: '#d33a2c' };
  const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const motionOff = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let cfg = null;                                   // last config from the server
  const draft = { home: null, work: null };         // places being edited (not yet saved)
  let dirtyPlaces = false;
  let direction = 'toWork';
  let pickMode = null;                              // 'home' | 'work' | null
  let map = null, mapFailed = false, routeLayer = null;
  const markers = {};
  let lastGeo = null;                               // geometry of the last preview
  let tz;
  let current = null;                               // open settings panel key, or null for the menu
  let health = { osrm: null, url: '' };
  let status = null;
  let setupOpen = false;
  // SwitchBot data (devices and pages) as last loaded
  const sb = { devices: [], deviceId: null, pages: [], loading: false, loaded: false, error: null, pick: null, note: null };
  const login = { active: false, gen: 0, token: null, stage: 'idle', expiresAt: 0, confirmDeadline: 0, pollMs: 2000, fails: 0, timer: null, tick: null, hiddenSince: 0 };

  // ---------- helpers ----------
  async function api(path, { method = 'GET', body } = {}) {
    const init = { method };
    if (method !== 'GET') { init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(body ?? {}); }
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }
  const store = {
    get(k) { try { return window.localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { window.localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
  };
  function say(id, text, kind = '') {
    const n = $(id);
    if (!n) return;
    n.textContent = text || '';
    n.className = 'msg' + (kind ? ' ' + kind : '');
  }
  async function busy(btn, fn) {
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n.setAttribute(k, v);
    }
    for (const k of kids) n.append(k);
    return n;
  }
  // Static markup only (our own constants), never server text.
  function fromHtml(markup) {
    const t = document.createElement('template');
    t.innerHTML = markup.trim();
    return t.content.firstElementChild;
  }
  // Parse an SVG string produced by our own server or the vendored QR library, strip anything active.
  function svgNode(svgText, label) {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svg = doc.documentElement;
    if (svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) throw new Error('bad svg');
    svg.querySelectorAll('script, foreignObject, iframe, object, embed').forEach((n) => n.remove());
    for (const n of [svg, ...svg.querySelectorAll('*')]) {
      for (const a of [...n.attributes]) {
        if (/^on/i.test(a.name) || (/href$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) n.removeAttribute(a.name);
      }
    }
    if (!svg.getAttribute('viewBox')) {
      svg.setAttribute('viewBox', `0 0 ${parseFloat(svg.getAttribute('width')) || 800} ${parseFloat(svg.getAttribute('height')) || 372}`);
    }
    svg.removeAttribute('width'); svg.removeAttribute('height');
    if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', label); } else svg.setAttribute('aria-hidden', 'true');
    return document.importNode(svg, true);
  }
  const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: tz }) : '-';
  function fmtWhen(iso) {
    if (!iso) return '-';
    const d = new Date(iso), now = new Date();
    const sameDay = d.toLocaleDateString([], { timeZone: tz }) === now.toLocaleDateString([], { timeZone: tz });
    return sameDay ? fmtTime(iso) : d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZone: tz });
  }
  function t12(hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
  }
  function daysText(days) {
    const s = days.join(',');
    if (days.length === 7) return 'Every day';
    if (s === 'Mon,Tue,Wed,Thu,Fri') return 'Weekdays';
    if (s === 'Sat,Sun') return 'Weekends';
    return days.length ? days.join(', ') : 'No days';
  }
  const mmss = (ms) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
  const compCount = (c) => (Array.isArray(c) ? c.length : Number(c) || 0);

  // ---------- icons and the 8-dash spinner ----------
  const ICON_DONE = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="8" fill="#22c55e"/><path d="M5 8l2.5 2.5 3.5-4" stroke="#fff" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_WARN = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5L14.5 13H1.5L8 1.5Z" fill="#eab308" stroke="#eab308" stroke-width="1" stroke-linejoin="round"/><path d="M8 6v3M8 11h0" stroke="#3b2a00" stroke-width="1.5" stroke-linecap="round"/></svg>';
  const ICON_OPTIONAL = '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2.2 2.6" opacity=".55"/></svg>';
  function spinnerSvg() {
    let lines = '';
    for (let i = 0; i < 8; i++) {
      const a = ((i * 45) - 90) * Math.PI / 180, r = 6, d = 1.8;
      const f = (v) => v.toFixed(2);
      lines += `<line x1="${f(8 + (r - d / 2) * Math.cos(a))}" y1="${f(8 + (r - d / 2) * Math.sin(a))}" x2="${f(8 + (r + d / 2) * Math.cos(a))}" y2="${f(8 + (r + d / 2) * Math.sin(a))}"/>`;
    }
    return fromHtml(`<svg class="spin" data-a="0" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">${lines}</svg>`);
  }
  let spinIdx = 0;
  setInterval(() => {
    if (motionOff() || document.hidden) return;
    spinIdx = (spinIdx + 1) % 8;
    qsa('.spin').forEach((s) => { s.dataset.a = String(spinIdx); });
  }, 100);

  // ---------- settings card: panels that slide in from the right ----------
  const PANELS = ['commute', 'switchbot', 'ohgo', 'schedule', 'device'];
  const viewOf = (key) => (key ? $('panel-' + key) : $('view-menu'));
  let lastOpener = null;

  function swapViews(outEl, inEl, dir) {
    for (const e of [outEl, inEl]) { e.getAnimations?.().forEach((a) => a.cancel()); e.classList.remove('is-leaving'); }
    inEl.hidden = false;
    if (motionOff() || !inEl.animate) { outEl.hidden = true; return; }
    const dx = 28 * dir;
    outEl.classList.add('is-leaving');
    const a = outEl.animate([{ transform: 'translateX(0)', opacity: 1 }, { transform: `translateX(${-dx}px)`, opacity: 0 }], { duration: 400, easing: EASE, fill: 'forwards' });
    inEl.animate([{ transform: `translateX(${dx}px)`, opacity: 0 }, { transform: 'translateX(0)', opacity: 1 }], { duration: 400, easing: EASE });
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      if (outEl !== viewOf(current)) outEl.hidden = true;   // not re-opened meanwhile
      outEl.classList.remove('is-leaving');
      a.cancel();
    };
    a.onfinish = finish; a.oncancel = finish;
  }
  function pinStageHeight() {
    const m = $('view-menu');
    const h = m.offsetHeight;
    if (h > 0 && !m.classList.contains('is-leaving')) $('stage').style.minHeight = h + 'px';
  }
  function openPanel(key, { fromUser = true } = {}) {
    if (!PANELS.includes(key) || current === key) return;
    const prev = current;
    const from = viewOf(prev);
    current = key;
    if (!prev && fromUser) lastOpener = document.activeElement?.closest?.('[data-open]') || null;
    swapViews(from, viewOf(key), +1);
    if (prev) onPanelHidden(prev);
    onPanelShown(key);
    if (fromUser) setTimeout(() => viewOf(key).querySelector('[data-back]')?.focus({ preventScroll: true }), motionOff() ? 0 : 60);
  }
  function closePanel() {
    if (!current) return;
    const key = current;
    current = null;
    swapViews(viewOf(key), $('view-menu'), -1);
    onPanelHidden(key);
    const opener = lastOpener && lastOpener.isConnected ? lastOpener : $('view-menu').querySelector(`[data-open="${key}"]`);
    setTimeout(() => opener?.focus({ preventScroll: true }), motionOff() ? 0 : 60);
  }
  function revealPrefs() {
    const r = $('prefs').getBoundingClientRect();
    if (r.top < 0 || r.top > window.innerHeight - 220) $('prefs').scrollIntoView({ block: 'start', behavior: motionOff() ? 'auto' : 'smooth' });
  }
  function onPanelShown(key) {
    if (key === 'commute') {
      ensureMap();
      setTimeout(() => { if (map) { map.invalidateSize(); fitMap(); } }, motionOff() ? 0 : 420);
    }
    if (key === 'switchbot') renderSbPanel();
    if (key === 'device') {
      renderDevicePanel();
      if (cfg.secrets.switchbot && (!sb.loaded || sb.error)) loadSwitchbotInfo();
    }
    if (key === 'schedule') renderSchedule();
    if (key === 'ohgo') renderOhgoPanel();
  }
  function onPanelHidden(key) {
    if (key === 'commute') { if (pickMode) setPickMode(null); }
    if (key === 'switchbot') {
      if (login.active) cancelLogin();
      else if (!$('sb-fail').hidden) { showSbView(cfg.secrets.switchbot ? 'done' : 'idle'); renderSbPanel(); }
    }
    if (key === 'device') $('dev-welcome').hidden = true;
  }

  // ---------- status dots, menu hints, labels ----------
  function setDot(id, state, text) {
    const d = $('dot-' + id);
    d.dataset.state = state;
    d.title = text;
    $('dot-' + id + '-s').textContent = text.replace(/^[^:]*:\s*/, '');
  }
  // A QR login lasts 7 days and cannot renew itself (SwitchBot returns no refresh token).
  const sbExp = () => cfg?.secrets?.switchbotExpiresAt || null;
  const sbSoon = () => { const e = sbExp(); return !!e && e - Date.now() < 24 * 3600_000; };
  const fmtExp = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  function renderDots() {
    const h = health.osrm;
    setDot('osrm', h === null ? 'unknown' : h ? 'ok' : 'bad', h === null ? 'Local OSRM routing server: checking' : h ? 'Local OSRM routing server: reachable' : 'Local OSRM routing server: unreachable');
    if (!cfg) return;
    setDot('sb', !cfg.secrets.switchbot ? 'bad' : sbSoon() ? 'warn' : 'ok',
      !cfg.secrets.switchbot ? (cfg.secrets.switchbotExpired ? 'SwitchBot login expired: scan a new code' : 'SwitchBot account: not connected')
        : sbSoon() ? `SwitchBot login ends ${fmtExp(sbExp())}: scan a new code` : 'SwitchBot account: connected');
    setDot('ohgo', cfg.secrets.ohgo ? 'ok' : 'warn', cfg.secrets.ohgo ? 'OHGO traffic key: saved' : 'OHGO traffic key: not set (optional)');
    $('dot-dry').hidden = !cfg.dryRun;
  }
  const currentPage = () => sb.pages.find((p) => p.id === cfg.templateId) || null;
  const pageKey = () => `${cfg.deviceName}|${cfg.templateId}`;
  function pageConfirmed() {
    const p = currentPage();
    if (!p) return false;
    if (/traffic|commute/i.test(p.name || '')) return true;
    if (!compCount(p.components)) return true;
    return store.get('eink.pageOk') === pageKey();
  }
  const pageName = (p) => (p && p.name ? p.name : p ? `Page ${p.id}` : '');
  function renderHints() {
    if (!cfg) return;
    const s = cfg.schedule;
    $('hint-commute').textContent = cfg.home && cfg.work ? `${cfg.home.label} to ${cfg.work.label}` : 'Choose Home and Work';
    $('hint-switchbot').textContent = cfg.secrets.switchbot
      ? (sbSoon() ? `Login ends ${fmtExp(sbExp())}, scan a new code`
        : cfg.secrets.switchbotAccount ? `Connected as ${cfg.secrets.switchbotAccount}` : 'Connected')
      : cfg.secrets.switchbotExpired ? 'Login expired, scan a new code' : 'Not connected yet';
    $('hint-ohgo').textContent = cfg.secrets.ohgo ? (cfg.secrets.tomtom ? 'OHGO and TomTom keys saved' : 'Key saved')
      : cfg.secrets.tomtom ? 'TomTom key saved' : 'No key yet (optional)';
    $('hint-schedule').textContent = cfg.enabled
      ? `${daysText(s.days)} ${t12(s.start)} to ${t12(s.end)}, every ${s.everyMin} min`
      : `Off (${daysText(s.days)} ${t12(s.start)} to ${t12(s.end)})`;
    const p = currentPage();
    $('hint-device').textContent = !cfg.secrets.switchbot ? 'Connect SwitchBot first'
      : `${cfg.deviceName || 'Weather Station'} · ${p ? pageName(p) : cfg.templateId ? 'page ' + cfg.templateId : 'no page chosen'}`;
  }

  // ---------- setup checklist ----------
  const SETUP_DEFS = [
    { id: 'sb', title: 'Connect SwitchBot', panel: 'switchbot' },
    { id: 'places', title: 'Choose Home and Work', panel: 'commute' },
    { id: 'page', title: 'Pick the page to draw on', panel: 'device' },
    { id: 'ohgo', title: 'Add traffic key (optional)', panel: 'ohgo' },
    { id: 'auto', title: 'Turn on automatic updates', panel: 'schedule' },
  ];
  const setupEls = {};
  function buildSetup() {
    const list = $('setup-list');
    SETUP_DEFS.forEach((d, i) => {
      const b = el('button', { type: 'button', class: 'si' });
      b.style.setProperty('--i', String(i));
      b.append(el('span', { class: 'ic' }), el('span', { class: 'st', text: d.title }), el('span', { class: 'lb' }));
      b.addEventListener('click', () => { openPanel(d.panel); revealPrefs(); });
      list.append(el('li', {}, b));
      setupEls[d.id] = b;
    });
  }
  function setupState() {
    const sbOk = !!cfg.secrets.switchbot;
    const out = {};
    out.sb = login.active ? { s: 'progress', label: 'Connecting' }
      : sbOk ? (sbSoon() ? { s: 'attention', label: 'Rescan' } : { s: 'done' })
      : { s: 'attention', label: cfg.secrets.switchbotExpired ? 'Expired' : 'Needed' };
    out.places = cfg.home && cfg.work ? { s: 'done' } : { s: 'attention', label: 'Needed' };
    if (!sbOk) out.page = { s: 'attention', label: 'Needed' };
    else if (!sb.loaded || sb.loading) out.page = { s: 'progress', label: 'Checking' };
    else if (sb.error || !currentPage()) out.page = { s: 'attention', label: 'Needed' };
    else out.page = pageConfirmed() ? { s: 'done' } : { s: 'attention', label: 'Confirm' };
    out.ohgo = cfg.secrets.ohgo ? { s: 'done' } : { s: 'optional', label: 'Optional' };
    out.auto = !cfg.enabled ? { s: 'attention', label: 'Needed' }
      : (sbOk && cfg.home && cfg.work) ? { s: 'done' } : { s: 'optional', label: 'Waiting' };
    return out;
  }
  function renderSetup() {
    if (!cfg) return;
    const st = setupState();
    for (const d of SETUP_DEFS) {
      const b = setupEls[d.id], v = st[d.id];
      const prev = b.dataset.s;
      if (prev !== v.s) {
        b.dataset.s = v.s;
        const ic = b.querySelector('.ic');
        ic.replaceChildren(v.s === 'done' ? fromHtml(ICON_DONE) : v.s === 'attention' ? fromHtml(ICON_WARN) : v.s === 'progress' ? spinnerSvg() : fromHtml(ICON_OPTIONAL));
        if (v.s === 'done' && prev) { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
      }
      b.querySelector('.lb').textContent = v.label || '';
      b.setAttribute('aria-label', `${d.title}: ${v.s === 'done' ? 'done' : (v.label || '').toLowerCase()}`);
    }
    const required = ['sb', 'places', 'page', 'auto'];
    const complete = required.every((id) => st[id].s === 'done');
    const doneN = SETUP_DEFS.filter((d) => st[d.id].s === 'done').length;
    const box = $('setup');
    const collapsed = complete && !setupOpen;
    box.dataset.collapsed = String(collapsed);
    box.dataset.complete = String(complete);
    $('setup-list').hidden = collapsed;
    $('setup-count').textContent = complete ? '' : `${doneN} of ${SETUP_DEFS.length} done`;
    const tg = $('setup-toggle');
    tg.hidden = !complete;
    tg.textContent = setupOpen ? 'Hide' : 'Review';
    tg.setAttribute('aria-expanded', String(setupOpen));
    renderAllSetNote();
  }
  function renderAllSetNote() {
    const n = $('allset-note');
    if (!n) return;
    n.textContent = status && status.nextRun ? `Next update ${fmtWhen(status.nextRun)}` : (cfg && cfg.enabled ? 'Automatic updates are on' : '');
  }

  // ---------- map ----------
  function pinIcon(kind) {
    return L.divIcon({ className: '', html: `<div class="pin ${kind}">${kind === 'home' ? 'H' : 'W'}</div>`, iconSize: [26, 26], iconAnchor: [13, 13] });
  }
  function ensureMap() {
    if (map || mapFailed) return;
    const box = $('map');
    if (typeof L === 'undefined') {
      mapFailed = true;
      box.querySelector('.map-ph span').textContent = 'The map could not load (offline?). Search still works.';
      qsa('[data-pick]').forEach((b) => { b.disabled = true; b.title = 'The map is unavailable'; });
      return;
    }
    box.replaceChildren();
    map = L.map(box, { zoomControl: true }).setView([39.99, -83.0], 10);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    map.on('click', onMapClick);
    updateMarkers(false);
    drawRoutes(lastGeo, false);
  }
  function updateMarkers(fit = true) {
    if (!map) return;
    for (const kind of ['home', 'work']) {
      const p = draft[kind];
      if (markers[kind]) { markers[kind].remove(); markers[kind] = null; }
      if (p) markers[kind] = L.marker([p.lat, p.lon], { icon: pinIcon(kind), title: p.label, keyboard: false }).addTo(map);
    }
    if (fit) fitMap(true);
  }
  function fitMap(placesOnly = false) {
    if (!map || current !== 'commute') return;
    const pts = ['home', 'work'].map((k) => draft[k]).filter(Boolean).map((p) => [p.lat, p.lon]);
    const route = !placesOnly && lastGeo ? [...(lastGeo.best || []), ...(lastGeo.alts || []).flatMap((a) => a.coords)].map(([x, y]) => [y, x]) : [];
    const all = route.length ? route : pts;
    if (all.length > 1) map.fitBounds(all, { padding: [30, 30], maxZoom: 14 });
    else if (all.length === 1) map.setView(all[0], 13);
  }
  function setPickMode(kind) {
    if (kind && !map) { ensureMap(); if (!map) return; }
    pickMode = pickMode === kind ? null : kind;
    qsa('[data-pick]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.pick === pickMode)));
    $('map').classList.toggle('picking', !!pickMode);
    if (pickMode) $('map').scrollIntoView({ block: 'nearest', behavior: motionOff() ? 'auto' : 'smooth' });
    $('map-hint').textContent = pickMode ? `Click the map to place ${pickMode === 'home' ? 'Home' : 'Work'}.` : 'Search above, or press “Pick on map” and click the map. Routes from the last preview are drawn here. Address search by OpenStreetMap Nominatim.';
  }
  async function onMapClick(e) {
    if (!pickMode) return;
    const kind = pickMode;
    setPickMode(kind);                                           // leave pick mode
    const lat = +e.latlng.lat.toFixed(6), lon = +e.latlng.lng.toFixed(6);
    setPlace(kind, { label: `${lat.toFixed(4)}, ${lon.toFixed(4)}`, lat, lon }, false);
    say('msg-places', 'Looking up the address…');
    try {
      const r = await api(`/api/reverse?lat=${lat}&lon=${lon}`);
      setPlace(kind, { label: r.label, lat, lon }, false);
    } catch {
      say('msg-places', 'No address found, using coordinates. You can edit the label.', 'bad');
    }
  }
  function drawRoutes(geo, fit = true) {
    lastGeo = geo || null;
    if (!map || !geo) return;
    routeLayer.clearLayers();
    const ll = (c) => c.map(([x, y]) => [y, x]);
    for (const a of geo.alts || []) {
      L.polyline(ll(a.coords), { color: '#909090', weight: 2.5, opacity: .9, dashArray: '5 7' }).addTo(routeLayer);
    }
    const c = geo.best || [];
    if (c.length) {
      L.polyline(ll(c), { color: '#ffffff', weight: 10, opacity: .85, lineCap: 'round', lineJoin: 'round' }).addTo(routeLayer);
      L.polyline(ll(c), { color: '#4b4b4b', weight: 6, opacity: 1, lineCap: 'round', lineJoin: 'round' }).addTo(routeLayer);
      const lv = geo.level;
      if (lv && lv.length === c.length - 1) {
        let start = 0;
        for (let i = 1; i <= lv.length; i++) {
          if (i === lv.length || lv[i] !== lv[start]) {
            if (LEVEL_COLOR[lv[start]]) L.polyline(ll(c.slice(start, i + 1)), { color: LEVEL_COLOR[lv[start]], weight: 6, opacity: 1, lineCap: 'round' }).addTo(routeLayer);
            start = i;
          }
        }
      }
    }
    if (fit) fitMap();
  }

  // ---------- place pickers ----------
  function setPlace(kind, place, fit = true) {
    draft[kind] = place;
    dirtyPlaces = true;
    $('lbl-' + kind).value = place ? place.label : '';
    renderChosen(kind);
    updateMarkers(fit);
    say('msg-places', 'Unsaved changes');
  }
  function renderChosen(kind) {
    const box = $('chosen-' + kind), p = draft[kind];
    box.replaceChildren();
    if (!p) { box.append(el('span', { class: 'muted', text: 'Not set' })); return; }
    box.append(el('b', { text: p.label }), el('small', { text: `${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}` }));
  }
  function wirePicker(kind) {
    const input = $('q-' + kind), list = $('res-' + kind);
    let seq = 0;
    const hide = () => { list.hidden = true; list.replaceChildren(); };
    // one search per Enter or button press: Nominatim's usage policy does not allow search-as-you-type
    const search = async () => {
      const q = input.value.trim();
      if (q.length < 3) { seq++; hide(); return; }
      const mine = ++seq;
      list.hidden = false;
      list.replaceChildren(el('li', { class: 'none', text: 'Searching…' }));
      try {
          const { results } = await api('/api/geocode?q=' + encodeURIComponent(q));
          if (mine !== seq) return;
          list.replaceChildren();
          if (!results.length) list.append(el('li', { class: 'none', text: 'No matches. Try a fuller address, or pick on the map.' }));
          for (const r of results) {
            const b = el('button', { type: 'button', text: r.label });
            b.addEventListener('click', () => { setPlace(kind, r); input.value = ''; hide(); input.focus(); });
            list.append(el('li', {}, b));
          }
        } catch (err) {
          if (mine !== seq) return;
          list.replaceChildren(el('li', { class: 'none', text: 'Search failed: ' + err.message }));
        }
    };
    input.addEventListener('input', () => { seq++; hide(); });
    $('go-' + kind).addEventListener('click', (e) => { e.stopPropagation(); search(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); search(); }
      if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); hide(); }
      if (e.key === 'ArrowDown') { const b = list.querySelector('button'); if (b) { e.preventDefault(); b.focus(); } }
    });
    list.addEventListener('keydown', (e) => {
      const bs = qsa('button', list), i = bs.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' && i < bs.length - 1) { e.preventDefault(); bs[i + 1].focus(); }
      if (e.key === 'ArrowUp') { e.preventDefault(); (i > 0 ? bs[i - 1] : input).focus(); }
      if (e.key === 'Escape') { e.preventDefault(); hide(); input.focus(); }
    });
    document.addEventListener('click', (e) => { if (!$('pk-' + kind).contains(e.target)) hide(); });
    $('lbl-' + kind).addEventListener('input', (e) => {
      if (!draft[kind]) return;
      draft[kind] = { ...draft[kind], label: e.target.value.slice(0, 24) };
      dirtyPlaces = true;
      renderChosen(kind);
      say('msg-places', 'Unsaved changes');
    });
  }
  async function savePlaces() {
    const body = {};
    for (const k of ['home', 'work']) if (draft[k]) body[k] = { ...draft[k], label: draft[k].label.trim() || (k === 'home' ? 'Home' : 'Work') };
    if (!Object.keys(body).length) throw new Error('Choose at least one place first.');
    cfg = await api('/api/config', { method: 'PUT', body });
    dirtyPlaces = false;
    syncFromConfig(false);
  }

  // ---------- board preview ----------
  function setPaperEmpty(text, showBtn) {
    $('paper-empty-text').textContent = text;
    $('paper-empty-btn').hidden = !showBtn;
  }
  function showSvg(svgText) {
    const paper = $('paper');
    paper.querySelector('svg')?.remove();
    try {
      paper.prepend(svgNode(svgText, 'Preview of the e-ink board'));
    } catch {
      setPaperEmpty('The preview image could not be displayed.', false);
    }
  }
  function renderSummary(p) {
    const b = p.board.best;
    $('summary').hidden = false;
    $('best-min').textContent = b.min;
    $('best-via').textContent = 'via ' + b.via;
    const d = $('best-delay');
    d.textContent = b.delayMin > 0 ? `+${b.delayMin} min traffic delay` : 'No traffic delay';
    d.className = 'delay' + (b.delayMin > 0 ? ' late' : '');
    const alts = $('alts'); alts.replaceChildren();
    for (const a of p.board.alts || []) {
      alts.append(el('li', {}, el('span', { text: 'via ' + a.via }),
        el('span', { class: 't', text: `${a.min} min` + (a.delayMin > 0 ? ` (+${a.delayMin})` : '') })));
    }
    if (!(p.board.alts || []).length) alts.append(el('li', { class: 'none' }, el('span', { text: 'No other routes found' })));
    const al = $('alert');
    al.hidden = !p.board.alert;
    al.textContent = p.board.alert ? 'Alert: ' + p.board.alert : '';
    $('meta').textContent = `${p.board.title} · ${p.components} components · ${(p.bytes / 1024).toFixed(1)} KB · ${p.matched} traffic item${p.matched === 1 ? '' : 's'} matched${p.board.updated ? ' · ' + p.board.updated : ''}`;
    const w = $('warnings'); w.replaceChildren();
    for (const t of p.warnings || []) w.append(el('li', { text: t }));
    w.hidden = !(p.warnings || []).length;
  }
  function renderBoardState() {
    const ready = !!(cfg && cfg.home && cfg.work);
    $('btn-refresh').disabled = !ready;
    $('btn-push').disabled = !ready;
    if (!ready && !$('paper').querySelector('svg')) setPaperEmpty('Choose Home and Work to see your board.', true);
  }
  async function refreshPreview() {
    if (dirtyPlaces) await savePlaces();
    if (!(cfg.home && cfg.work)) { renderBoardState(); return; }
    const paper = $('paper');
    say('msg-preview', 'Computing routes and traffic…');
    paper.classList.add('loading'); paper.setAttribute('aria-busy', 'true');
    if (!paper.querySelector('svg')) setPaperEmpty('Computing routes and traffic…', false);
    try {
      const p = await api('/api/preview?direction=' + direction);
      showSvg(p.svg);
      renderSummary(p);
      drawRoutes(p.geometry);
      say('msg-preview', 'Preview updated', 'ok');
    } catch (e) {
      say('msg-preview', e.message, 'bad');
      if (!paper.querySelector('svg')) setPaperEmpty('The board could not be drawn: ' + e.message, false);
    } finally {
      paper.classList.remove('loading'); paper.setAttribute('aria-busy', 'false');
    }
  }
  async function pushNow() {
    if (dirtyPlaces) await savePlaces();
    say('msg-preview', 'Running a cycle…');
    try {
      const r = await api('/api/run?direction=' + direction, { method: 'POST' });
      const run = r.lastRun;
      if (run.error) say('msg-preview', 'Failed: ' + run.error, 'bad');
      else if (run.pushed) say('msg-preview', 'Pushed to the display.', 'ok');
      else say('msg-preview', `Computed but not sent (${run.skipped}).`, run.skipped === 'dry-run' ? 'ok' : '');
    } catch (e) {
      say('msg-preview', e.message, 'bad');
    }
    loadStatus();
  }

  // ---------- schedule ----------
  function buildDays() {
    const box = $('days');
    for (const d of DAYS) {
      const input = el('input', { type: 'checkbox', value: d });
      box.append(el('label', {}, input, el('span', { text: d })));
    }
  }
  function renderSchedule() {
    if (!cfg) return;
    const s = cfg.schedule;
    $('sch-enabled').setAttribute('aria-checked', String(!!cfg.enabled));
    qsa('input', $('days')).forEach((i) => { i.checked = s.days.includes(i.value); });
    $('sch-start').value = s.start; $('sch-end').value = s.end; $('sch-switch').value = s.switchToHome; $('sch-every').value = s.everyMin;
  }
  async function saveSchedule() {
    const days = qsa('input:checked', $('days')).map((i) => i.value);
    cfg = await api('/api/config', {
      method: 'PUT',
      body: { schedule: { days, start: $('sch-start').value, end: $('sch-end').value, switchToHome: $('sch-switch').value, everyMin: Number($('sch-every').value) } },
    });
    renderSchedule(); renderAll(); loadStatus();
  }
  async function toggleEnabled() {
    const btn = $('sch-enabled');
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', String(next));
    try {
      cfg = await api('/api/config', { method: 'PUT', body: { enabled: next } });
      say('msg-schedule', next ? 'Automatic updates are on.' : 'Automatic updates are off.', 'ok');
      loadStatus();
    } catch (e) {
      btn.setAttribute('aria-checked', String(!next));
      say('msg-schedule', e.message, 'bad');
    }
    renderAll();
  }

  // ---------- traffic key ----------
  function renderOhgoPanel() {
    $('ohgo-state').textContent = cfg.secrets.ohgo ? 'Saved' : 'Not set';
    $('tomtom-state').textContent = cfg.secrets.tomtom ? 'Saved' : 'Not set';
    $('clear-tomtom').hidden = !cfg.secrets.tomtom;
    $('osrm-state').textContent = health.osrm === null ? 'Checking…' : health.osrm ? 'Reachable' : 'Unreachable';
    $('osrm-url').textContent = health.osrm === false && health.url ? `Cannot reach ${health.url}. Is your OSRM server running?` : health.url ? `Using ${health.url}` : '';
  }
  async function saveOhgo() {
    const v = $('ohgo-key').value.trim();
    if (!v) throw new Error('Paste a key first.');
    const r = await api('/api/secrets', { method: 'PUT', body: { ohgoApiKey: v } });
    cfg.secrets = r.secrets;
    $('ohgo-key').value = '';
    renderAll(); renderOhgoPanel();
  }

  async function saveTomtom() {
    const v = $('tomtom-key').value.trim();
    if (!v) throw new Error('Paste a key first.');
    const r = await api('/api/secrets', { method: 'PUT', body: { tomtomApiKey: v } });
    cfg.secrets = r.secrets;
    $('tomtom-key').value = '';
    renderAll(); renderOhgoPanel();
  }
  async function clearTomtom() {
    const r = await api('/api/secrets', { method: 'PUT', body: { tomtomApiKey: null } });
    cfg.secrets = r.secrets;
    renderAll(); renderOhgoPanel();
  }

  // ---------- SwitchBot: QR sign-in ----------
  function showSbView(name) {
    for (const v of ['idle', 'qr', 'fail', 'done']) $('sb-' + v).hidden = v !== name;
  }
  function renderSbPanel() {
    if (!cfg) return;
    if (login.active) return;
    if ($('sb-fail').hidden === false && !cfg.secrets.switchbot) return;     // keep the failure message visible
    const ok = !!cfg.secrets.switchbot;
    showSbView(ok ? 'done' : 'idle');
    if (!ok) return;
    const acct = cfg.secrets.switchbotAccount;
    $('sb-account').textContent = acct ? `Connected as ${acct}` : 'Connected';
    const exp = sbExp();
    const viaPassword = cfg.secrets.switchbotMethod === 'password';
    $('sb-expiry').hidden = !exp && !viaPassword;
    $('sb-expiry').textContent = exp ? `Login valid until ${fmtExp(exp)}. SwitchBot QR logins last 7 days; scan a new code before then, or sign in with email and password below so it never runs out. The board shows a reminder the day before.`
      : viaPassword ? 'Signed in with email and password. The app signs in again by itself when the login runs out.' : '';
    $('sb-rescan').hidden = !exp;
    $('sb-rescan').classList.toggle('primary', sbSoon());
    const p = currentPage();
    let line = '';
    if (sb.loading || (!sb.loaded && !sb.error)) line = 'Checking your display…';
    else if (p && pageConfirmed()) line = `Drawing on page “${pageName(p)}”`;
    else if (p) line = `Page “${pageName(p)}” is selected. Please confirm it is a spare page.`;
    else line = 'Choose a page to draw on.';
    $('sb-page-line').textContent = line;
    const note = $('sb-setup-note');
    const msg = sb.error || sb.note;
    note.hidden = !msg; note.textContent = msg || '';
    $('sb-open-device').textContent = p && pageConfirmed() ? 'Change page' : 'Choose page';
  }
  function setQrState(text, spinning = true) {
    $('qr-state').textContent = text;
    const sp = $('qr-spin');
    if (spinning && !sp.firstChild) sp.append(spinnerSvg());
    if (!spinning) sp.replaceChildren();
  }
  function renderQr(text) {
    const box = $('qr-box');
    box.replaceChildren();
    try {
      const q = window.qrcode(0, 'M');
      q.addData(text); q.make();
      box.append(svgNode(q.createSvgTag({ cellSize: 5, margin: 2, scalable: true }), null));
    } catch {
      box.append(el('p', { class: 'muted', text: 'The code could not be drawn.' }));
    }
  }
  function stopLoginTimers() {
    clearTimeout(login.timer); clearInterval(login.tick);
    login.timer = login.tick = null;
  }
  function cancelLogin() {
    login.gen++; login.active = false; login.stage = 'idle';
    stopLoginTimers();
    showSbView(cfg.secrets.switchbot ? 'done' : 'idle');
    renderSbPanel(); renderSetup();
  }
  function endLogin(message) {
    login.gen++; login.active = false; login.stage = 'idle';
    stopLoginTimers();
    showSbView('fail');
    $('sb-fail-text').textContent = message;
    renderSetup();
    if ($('panel-switchbot').contains(document.activeElement)) $('sb-retry').focus();
  }
  function tickLogin() {
    if (!login.active) return;
    const now = Date.now();
    const left = login.stage === 'scanned' ? Math.min(login.confirmDeadline, login.expiresAt) - now : login.expiresAt - now;
    $('qr-time').textContent = mmss(left);
    if (left <= 0) endLogin(login.stage === 'scanned' ? 'The confirmation timed out. Show a new code to try again.' : 'This code expired. Show a new code to try again.');
  }
  function schedulePoll(ms) {
    clearTimeout(login.timer);
    login.timer = setTimeout(pollLogin, ms);
  }
  async function startLogin() {
    stopLoginTimers();
    const gen = ++login.gen;
    login.active = true; login.stage = 'preparing'; login.fails = 0; login.hiddenSince = 0;
    showSbView('qr');
    $('qr-box').replaceChildren(el('span', { class: 'qr-wait' }, spinnerSvg()));
    $('qr-time').textContent = '';
    setQrState('Preparing code…');
    renderSetup();
    try {
      const r = await api('/api/switchbot/login', { method: 'POST' });
      if (gen !== login.gen) return;
      login.token = r.qrToken; login.stage = 'waiting';
      login.expiresAt = Date.now() + (Number(r.expiresIn) || 120) * 1000;
      login.pollMs = (Number(r.pollInterval) || 2) * 1000;
      renderQr(r.qrContent);
      setQrState('Waiting for scan…');
      tickLogin();
      login.tick = setInterval(tickLogin, 1000);
      schedulePoll(login.pollMs);
    } catch (e) {
      if (gen !== login.gen) return;
      endLogin('Could not start sign-in: ' + e.message);
    }
  }
  async function pollLogin() {
    if (!login.active || login.stage === 'preparing') return;
    const gen = login.gen;
    if (document.hidden) {                                           // do not hammer SwitchBot from a background tab
      if (!login.hiddenSince) login.hiddenSince = Date.now();
      if (Date.now() - login.hiddenSince > 60_000) { endLogin('Sign-in paused while this tab was in the background. Show a new code to continue.'); return; }
      schedulePoll(login.pollMs);
      return;
    }
    login.hiddenSince = 0;
    try {
      const r = await api('/api/switchbot/login?qrToken=' + encodeURIComponent(login.token));
      if (gen !== login.gen) return;
      login.fails = 0;
      if (r.pollInterval) login.pollMs = Number(r.pollInterval) * 1000 || login.pollMs;
      if (r.status === 'waiting') {
        schedulePoll(login.pollMs);
      } else if (r.status === 'scanned') {
        if (login.stage !== 'scanned') { login.stage = 'scanned'; login.confirmDeadline = Date.now() + 30_000; setQrState('Scanned, confirm on your phone…'); tickLogin(); }
        schedulePoll(login.pollMs);
      } else if (r.status === 'connected') {
        await finishLogin(r);
      } else if (r.status === 'canceled') {
        endLogin('Sign-in was canceled on the phone. Show a new code to try again.');
      } else if (r.status === 'failed') {
        endLogin('SwitchBot could not finish the sign-in. Show a new code to try again.');
      } else {
        endLogin('This code expired. Show a new code to try again.');
      }
    } catch (e) {
      if (gen !== login.gen) return;
      if (++login.fails >= 4) endLogin('Lost contact with the server: ' + e.message);
      else schedulePoll(login.pollMs);
    }
  }
  async function finishLogin(r) {
    stopLoginTimers();
    login.gen++; login.active = false; login.stage = 'idle';
    const setup = r.setup || {};
    try { cfg = await api('/api/config'); } catch { cfg.secrets = { ...cfg.secrets, switchbot: true, switchbotAccount: r.account || null }; }
    if (setup.devices) {
      sb.devices = setup.devices; sb.pages = setup.pages || []; sb.loaded = true; sb.loading = false;
      const dev = sb.devices.find((d) => d.name === cfg.deviceName) || sb.devices[0];
      sb.deviceId = dev ? dev.id : null;
      sb.pick = sb.pages.some((p) => p.id === cfg.templateId) && !setup.needsPage ? cfg.templateId : null;
    } else { sb.loaded = false; }
    sb.error = setup.error || null;
    sb.note = setup.note || null;
    if (!setup.needsPage && setup.templateId != null) store.set('eink.pageOk', pageKey());   // the server picked an obvious page
    renderAll();
    showSbView('done');
    renderSbPanel();
    if (!setup.devices) loadSwitchbotInfo();
    if (setup.needsPage && !setup.error) {
      setTimeout(() => {
        if (current !== 'switchbot') return;
        const w = $('dev-welcome');
        w.textContent = `Connected${r.account ? ' as ' + r.account : ''}. Now pick a page to draw on.`;
        w.hidden = false;
        openPanel('device', { fromUser: false });
        setTimeout(() => $('panel-device').querySelector('[data-back]')?.focus({ preventScroll: true }), 80);
      }, motionOff() ? 0 : 1100);
    }
  }
  async function disconnect() {
    const r = await api('/api/switchbot/logout', { method: 'POST' });
    cfg.secrets = r.secrets;
    Object.assign(sb, { devices: [], deviceId: null, pages: [], loading: false, loaded: false, error: null, pick: null, note: null });
    showSbView('idle');
    renderAll();
    say('msg-sb', 'Disconnected from SwitchBot.', 'ok');
  }
  async function passwordSignIn() {
    const email = $('sb-email').value.trim(), password = $('sb-password').value;
    if (!email || !password) throw new Error('Enter your SwitchBot email and password.');
    let r;
    try {
      r = await api('/api/switchbot/password', { method: 'POST', body: { email, password, remember: $('sb-remember').checked } });
    } finally { $('sb-password').value = ''; }
    $('sb-pw').open = false;
    await finishLogin(r);
  }
  async function savePastedToken() {
    const u = $('sb-user').value.trim(), t = $('sb-token').value.trim();
    if (!u || !t) throw new Error('Paste both the user id and the refresh token.');
    const r = await api('/api/secrets', { method: 'PUT', body: { sbUserId: u, sbRefreshToken: t } });
    cfg.secrets = r.secrets;
    $('sb-user').value = ''; $('sb-token').value = '';
    sb.loaded = false; sb.error = null;
    renderAll();
    loadSwitchbotInfo();
  }

  // ---------- SwitchBot: device and page ----------
  async function loadSwitchbotInfo() {
    if (!cfg.secrets.switchbot || sb.loading) return;
    sb.loading = true; sb.error = null;
    renderSetup(); renderDevicePanel();
    try {
      const d = await api('/api/switchbot/devices');
      sb.devices = d.devices || [];
      const dev = sb.devices.find((x) => x.name === cfg.deviceName) || sb.devices[0];
      sb.deviceId = dev ? dev.id : null;
      if (dev) await loadPagesFor(dev.id);
      else { sb.pages = []; sb.error = 'No Weather Station found on this account.'; }
    } catch (e) {
      sb.error = e.message;
    }
    sb.loading = false; sb.loaded = true;
    renderAll();
  }
  async function loadPagesFor(deviceId) {
    const p = await api('/api/switchbot/pages?device=' + encodeURIComponent(deviceId));
    sb.pages = p.pages || [];
    sb.pick = sb.pages.some((x) => x.id === cfg.templateId) ? cfg.templateId : null;
  }
  function renderDevicePanel() {
    if (!cfg) return;
    const ok = !!cfg.secrets.switchbot;
    $('dev-locked').hidden = ok; $('dev-main').hidden = !ok;
    if (!ok) return;
    const sel = $('sel-device');
    sel.replaceChildren();
    if (sb.devices.length) for (const d of sb.devices) sel.append(el('option', { value: d.id, text: d.name }));
    else sel.append(el('option', { value: '', text: sb.loading ? 'Loading…' : (cfg.deviceName || 'No Weather Station found') }));
    if (sb.deviceId) sel.value = sb.deviceId;
    sel.disabled = sb.devices.length < 2;
    const list = $('page-list');
    list.replaceChildren();
    for (const p of sb.pages) {
      const n = compCount(p.components);
      const isCur = p.id === cfg.templateId;
      const flag = isCur ? ['Current', 'good'] : n === 0 ? ['Empty', 'good'] : ['Has content', 'warn'];
      const input = el('input', { type: 'radio', name: 'page', value: String(p.id) });
      input.checked = sb.pick === p.id;
      const row = el('label', { class: 'page-opt' + (input.checked ? ' sel' : '') }, input,
        el('span', { class: 'po-main' }, el('b', { text: pageName(p) }), el('small', { text: `Page ${p.id} · ${n} component${n === 1 ? '' : 's'}` })),
        el('span', { class: 'po-flag ' + flag[1], text: flag[0] }));
      input.addEventListener('change', () => {
        sb.pick = p.id;
        qsa('.page-opt', list).forEach((r) => r.classList.toggle('sel', r === row));
        $('save-device').disabled = false;
      });
      list.append(row);
    }
    if (sb.loading) say('msg-pages', 'Loading pages…');
    else if (sb.error) say('msg-pages', sb.error, 'bad');
    else if (sb.loaded && !sb.pages.length) say('msg-pages', 'No pages found on this device.');
    else say('msg-pages', '');
    $('save-device').disabled = sb.pick == null || sb.loading;
  }
  async function saveDevice() {
    if (sb.pick == null) throw new Error('Choose a page first.');
    const dev = sb.devices.find((d) => d.id === sb.deviceId);
    const body = { templateId: Number(sb.pick) };
    if (dev) body.deviceName = dev.name;
    cfg = await api('/api/config', { method: 'PUT', body });
    store.set('eink.pageOk', pageKey());
    $('dev-welcome').hidden = true;
    renderAll();
  }

  // ---------- health + status ----------
  async function loadHealth() {
    try {
      const h = await api('/api/health');
      health = { osrm: !!h.osrm, url: h.osrmUrl || '' };
    } catch {
      health = { osrm: false, url: '' };
    }
    renderDots();
    if (current === 'ohgo') renderOhgoPanel();
  }
  async function loadStatus() {
    try {
      const s = await api('/api/status');
      status = s; tz = s.tz;
      const r = s.lastRun, res = $('st-result');
      $('st-last').textContent = r ? `${fmtWhen(r.at)} · ${r.direction === 'toWork' ? 'To work' : 'To home'}` : 'never';
      if (!r) { res.textContent = '-'; res.className = 'v'; }
      else if (r.error) { res.textContent = 'Error: ' + r.error; res.className = 'v bad'; }
      else if (r.pushed) { res.textContent = `Pushed${r.best ? ' · ' + r.best.min + ' min' : ''}`; res.className = 'v ok'; }
      else { res.textContent = `Skipped (${r.skipped})` + (r.best ? ` · ${r.best.min} min` : ''); res.className = 'v warn'; }
      if (s.running) { res.textContent = 'Running…'; res.className = 'v'; }
      $('st-next').textContent = s.nextRun ? fmtWhen(s.nextRun) : (s.nextRunNote || '-');
      renderAllSetNote();
    } catch { /* keep the previous status */ }
  }

  // ---------- init ----------
  function renderAll() {
    renderDots(); renderHints(); renderSetup(); renderBoardState();
    if (current === 'switchbot') renderSbPanel();
    if (current === 'device') renderDevicePanel();
    if (current === 'ohgo') renderOhgoPanel();
  }
  function syncFromConfig(fit = true) {
    tz = cfg.tz;
    draft.home = cfg.home; draft.work = cfg.work;
    for (const k of ['home', 'work']) { $('lbl-' + k).value = draft[k]?.label ?? ''; renderChosen(k); }
    updateMarkers(fit);
    renderSchedule();
    renderAll();
    say('msg-places', dirtyPlaces ? 'Unsaved changes' : (cfg.home && cfg.work ? 'Saved' : ''), dirtyPlaces ? '' : 'ok');
  }
  function wire() {
    buildDays(); buildSetup();
    wirePicker('home'); wirePicker('work');
    qsa('[data-pick]').forEach((b) => b.addEventListener('click', () => setPickMode(b.dataset.pick)));
    qsa('[data-open]').forEach((b) => b.addEventListener('click', () => openPanel(b.dataset.open)));
    qsa('[data-back]').forEach((b) => b.addEventListener('click', closePanel));
    qsa('[data-dir]').forEach((b) => b.addEventListener('click', () => {
      direction = b.dataset.dir;
      qsa('[data-dir]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      refreshPreview();
    }));
    const act = (id, msgId, fn, okText, after) => $(id).addEventListener('click', () => busy($(id), async () => {
      say(msgId, '');
      try { await fn(); say(msgId, okText, 'ok'); if (after) after(); } catch (e) { say(msgId, e.message, 'bad'); }
    }));
    act('save-places', 'msg-places', savePlaces, 'Saved', () => { if (cfg.home && cfg.work) refreshPreview(); });
    act('save-schedule', 'msg-schedule', saveSchedule, 'Saved');
    act('save-ohgo', 'msg-ohgo', saveOhgo, 'Key saved');
    act('save-sb', 'msg-sb-adv', savePastedToken, 'Token saved');
    act('sb-pw-save', 'msg-sb-pw', passwordSignIn, 'Signed in');
    act('save-tomtom', 'msg-tomtom', saveTomtom, 'Key saved');
    act('clear-tomtom', 'msg-tomtom', clearTomtom, 'Key removed');
    act('save-device', 'msg-device', saveDevice, 'Saved');
    act('sb-disconnect', 'msg-sb', disconnect, 'Disconnected from SwitchBot.');
    qsa('form.plain').forEach((f) => f.addEventListener('submit', (e) => e.preventDefault()));
    $('sch-enabled').addEventListener('click', toggleEnabled);
    $('sb-connect').addEventListener('click', startLogin);
    $('sb-retry').addEventListener('click', startLogin);
    $('sb-rescan').addEventListener('click', startLogin);
    $('qr-cancel').addEventListener('click', () => { cancelLogin(); $('sb-connect').focus(); });
    $('sb-open-device').addEventListener('click', () => openPanel('device'));
    $('dev-go-sb').addEventListener('click', () => openPanel('switchbot'));
    $('reload-device').addEventListener('click', () => { sb.loaded = false; loadSwitchbotInfo(); });
    $('sel-device').addEventListener('change', async () => {
      sb.deviceId = $('sel-device').value;
      sb.loading = true; renderDevicePanel();
      try { await loadPagesFor(sb.deviceId); sb.error = null; } catch (e) { sb.error = e.message; }
      sb.loading = false; renderAll();
    });
    $('btn-refresh').addEventListener('click', () => busy($('btn-refresh'), refreshPreview));
    $('btn-push').addEventListener('click', () => busy($('btn-push'), pushNow));
    $('paper-empty-btn').addEventListener('click', () => { openPanel('commute'); revealPrefs(); });
    $('setup-toggle').addEventListener('click', () => { setupOpen = !setupOpen; renderSetup(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && current && $('prefs').contains(document.activeElement)) closePanel();
    });
    document.addEventListener('visibilitychange', () => {
      if (!login.active) return;
      if (document.hidden) login.hiddenSince = Date.now();
      else { login.hiddenSince = 0; if (login.stage !== 'preparing') schedulePoll(0); }
    });
    if ('ResizeObserver' in window) new ResizeObserver(pinStageHeight).observe($('view-menu'));
    window.addEventListener('resize', () => { if (!current) pinStageHeight(); if (map) map.invalidateSize(); });
  }

  async function init() {
    wire();
    pinStageHeight();
    try {
      cfg = await api('/api/config');
    } catch (e) {
      say('msg-preview', 'Could not load settings: ' + e.message, 'bad');
      return;
    }
    $('setup').hidden = false;
    syncFromConfig(false);
    pinStageHeight();
    loadHealth(); loadStatus();
    setInterval(() => { if (!document.hidden) { loadStatus(); loadHealth(); } }, 15000);
    if (cfg.secrets.switchbot) loadSwitchbotInfo();
    if (cfg.home && cfg.work) refreshPreview();
  }
  init();
})();
