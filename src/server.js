// eink-commute: HTTP server (node:http only), JSON API, scheduler.
import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStores, mergeConfig, validPlace } from './config.js';
import { createGeocoder } from './geocode.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
const DEP_MODULES = {
  getRoutes: './routing.js', fetchTraffic: './traffic.js', applyTraffic: './traffic.js',
  plan: './plan.js', build: './board.js', toSvg: './preview.js', SwitchBot: './switchbot.js',
  liveDelays: './livetraffic.js', passwordLogin: './switchbot.js',
};
const PUSH_KEEPALIVE_MS = 30 * 60_000;
const DIRECTIONS = ['auto', 'toWork', 'toHome'];

// The page and API have no password, so only answer to names that cannot be pointed at this server by
// someone else's DNS (DNS rebinding): localhost, a literal IP address, or a name listed in ALLOWED_HOSTS.
export function hostAllowed(hostHeader, extra = '') {
  let name;
  try { name = new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { return false; }
  if (name === 'localhost' || name.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true;
  return String(extra).toLowerCase().split(',').map(s => s.trim()).filter(Boolean).includes(name);
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---- time helpers -----------------------------------------------------------

export function localParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { day: p.weekday, minutes: +p.hour * 60 + +p.minute };
}
const toMin = (hhmm) => +hhmm.slice(0, 2) * 60 + +hhmm.slice(3);

export function inWindow(cfg, ms) {
  const { day, minutes } = localParts(ms, cfg.tz);
  const s = cfg.schedule;
  return s.days.includes(day) && minutes >= toMin(s.start) && minutes < toMin(s.end);
}

export function autoDirection(cfg, ms) {
  return localParts(ms, cfg.tz).minutes < toMin(cfg.schedule.switchToHome) ? 'toWork' : 'toHome';
}

// First minute boundary at/after the earliest allowed time that is inside the schedule window.
export function nextRunAt(cfg, lastTs, nowMs) {
  if (!cfg.enabled || !cfg.home || !cfg.work) return null;
  let t = Math.max(nowMs, (lastTs || 0) + cfg.schedule.everyMin * 60_000 - 10_000);
  t = Math.ceil(t / 60_000) * 60_000;
  for (let i = 0; i < 8 * 24 * 60; i++, t += 60_000) if (inWindow(cfg, t)) return t;
  return null;
}

// ---- geometry helpers (preview payload) -------------------------------------

// Drop points closer than minMeters to the previous kept one. Returns the kept coords and, when a
// per-segment `level` array is given, a matching array (worst level of the segments each kept span covers).
const LEVEL_RANK = { free: 0, slow: 1, jam: 2 };
function thin(coords, level = null, minMeters = 25) {
  if (!Array.isArray(coords) || coords.length < 3) return { coords: coords ?? [], level };
  const kx = 111320 * Math.cos(coords[0][1] * Math.PI / 180), ky = 110540;
  const keep = [0];
  let [px, py] = coords[0];
  for (let i = 1; i < coords.length - 1; i++) {
    const [x, y] = coords[i];
    if (Math.hypot((x - px) * kx, (y - py) * ky) >= minMeters) { keep.push(i); px = x; py = y; }
  }
  keep.push(coords.length - 1);
  const out = keep.map(i => [+coords[i][0].toFixed(5), +coords[i][1].toFixed(5)]);
  let lv = null;
  if (Array.isArray(level) && level.length === coords.length - 1) {
    lv = [];
    for (let k = 0; k < keep.length - 1; k++) {
      let worst = 'free';
      for (let i = keep[k]; i < keep[k + 1]; i++) if ((LEVEL_RANK[level[i]] ?? 0) > LEVEL_RANK[worst]) worst = level[i];
      lv.push(worst);
    }
  }
  return { coords: out, level: lv };
}

function bboxOf(routes, pad = 0.03) {
  let minLon = 180, minLat = 90, maxLon = -180, maxLat = -90;
  for (const r of routes) for (const [lon, lat] of r.coords) {
    if (lon < minLon) minLon = lon; if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
  }
  return { minLon: minLon - pad, minLat: minLat - pad, maxLon: maxLon + pad, maxLat: maxLat + pad };
}

export function hashComponents(components, templateId) {
  const kept = components.filter(c => {
    if (c?.type !== 'text') return true;
    try { return !/^Updated\b/.test(JSON.parse(c.extra)?.content?.text ?? ''); } catch { return true; }
  });
  return crypto.createHash('sha256').update(JSON.stringify({ templateId, c: kept })).digest('hex');
}

// ---- server -----------------------------------------------------------------

export function createServer({
  dataDir, fetch = globalThis.fetch, deps = {}, env = process.env, log = console,
  publicDir = path.join(HERE, '..', 'public'), now = Date.now,
} = {}) {
  if (!dataDir) dataDir = env.DATA_DIR || '/data';
  const stores = createStores(dataDir, env);
  const osrmUrl = String(env.OSRM_URL || 'http://host.docker.internal:5002').replace(/\/+$/, '');
  const dryRun = () => env.DRY_RUN === '1' || env.DRY_RUN === 'true';
  const geocoder = deps.geocoder ?? createGeocoder({ fetch });

  // lazy dependency loading: injected stubs win, defaults come from the sibling modules
  const depCache = {};
  async function dep(name) {
    if (deps[name]) return deps[name];
    if (!depCache[name]) {
      try { depCache[name] = (await import(DEP_MODULES[name]))[name]; }
      catch (e) { throw new Error(`Module for ${name} is unavailable: ${e.message}`); }
      if (!depCache[name]) throw new Error(`${name} is not exported by ${DEP_MODULES[name]}`);
    }
    return depCache[name];
  }

  let cfgCache = null, stateCache = null, running = false, runningPromise = null;
  let schedTimer = null, schedFirst = null;
  let osrmCheck = { at: 0, ok: false };
  const liveCache = new Map();          // TomTom answers, reused for a few minutes (preview + cycle)
  const issuedQrTokens = new Set();     // QR sign-ins started here; no other token may be polled
  const getConfig = async () => (cfgCache ??= await stores.loadConfig());
  const getState = async () => (stateCache ??= await stores.loadState());

  async function ohgoKey() {
    const s = await stores.secrets.get();
    return (s.ohgoApiKey || env.OHGO_API_KEY || '').trim();
  }
  async function tomtomKey() {
    const s = await stores.secrets.get();
    return (s.tomtomApiKey || env.TOMTOM_API_KEY || '').trim();
  }

  async function scrub(msg) {
    let out = String(msg ?? '');
    try {
      const s = await stores.secrets.get();
      for (const v of [s.sbUserId, s.sbRefreshToken, s.sbAccessToken, s.sbPassword, s.ohgoApiKey, env.OHGO_API_KEY,
        s.tomtomApiKey, env.TOMTOM_API_KEY]) {
        if (typeof v === 'string' && v.length >= 6) out = out.split(v).join('***');
      }
    } catch { /* ignore */ }
    return out;
  }

  async function secretStatus() {
    const s = await stores.secrets.get();
    const password = !!(s.sbEmail && s.sbPassword);
    const renewable = password || !!(s.sbUserId && s.sbRefreshToken);
    const exp = s.sbAccessExpiresAt ?? 0;
    const live = renewable || (!!s.sbAccessToken && exp > now());
    return { switchbot: live, switchbotAccount: live ? (s.sbAccount ?? null) : null,
      // null when the login renews itself; otherwise when it ends (ms). switchbotExpired: a QR login that ran out.
      switchbotExpiresAt: !renewable && s.sbAccessToken ? exp : null,
      switchbotExpired: !renewable && !!s.sbAccessToken && exp <= now(),
      // how the login was made: 'password' (signs in again by itself), 'token' (refresh token), 'qr' (7 days), or null
      switchbotMethod: !live && !s.sbAccessToken ? null : password ? 'password' : s.sbRefreshToken ? 'token' : 'qr',
      ohgo: !!(s.ohgoApiKey || env.OHGO_API_KEY),
      tomtom: !!(s.tomtomApiKey || env.TOMTOM_API_KEY) };
  }

  // After sign-in: pick the Weather Station (keep the saved one if it exists) and the page to draw on.
  // The page is only chosen automatically when the saved one exists or a page is clearly ours
  // ("Traffic"/"Commute"); otherwise the user is asked, so we never overwrite a page by guessing.
  async function autoSetup() {
    try {
      const SwitchBot = await dep('SwitchBot');
      const sb = new SwitchBot({ secrets: stores.secrets, fetch, log });
      const devices = await sb.devices();
      if (!devices.length) return { devices, pages: [], needsPage: true, note: 'No Weather Station on this account' };
      const cfg = await getConfig();
      const dev = devices.find(d => d.name === cfg.deviceName) ?? devices[0];
      const pages = await sb.pages(dev.id);
      let page = pages.find(p => p.id === cfg.templateId) ?? pages.find(p => /traffic|commute/i.test(p.name));
      const next = mergeConfig(cfg, { deviceName: dev.name, ...(page ? { templateId: page.id } : {}) }, env);
      await stores.saveConfig(next); cfgCache = next;
      return { device: dev.name, devices, pages, templateId: page?.id ?? null, needsPage: !page };
    } catch (e) {
      return { error: await scrub(e.message), needsPage: true };
    }
  }

  // A QR login lasts 7 days and cannot renew itself: from 24 h before it ends, say so on the board.
  async function loginNotice(tz) {
    const st = await secretStatus();
    const exp = st.switchbotExpiresAt;
    if (!exp || exp - now() > 24 * 3600_000) return null;
    const when = new Intl.DateTimeFormat('en-US', { timeZone: tz || 'America/New_York', weekday: 'short', hour: 'numeric', minute: '2-digit' })
      .format(new Date(exp)).replace(/[\u202f\u00a0]/g, ' ');
    return `Rescan SwitchBot by ${when}`;
  }

  async function osrmReachable() {
    if (now() - osrmCheck.at < 10_000) return osrmCheck.ok;
    let ok = false;
    try {
      const r = await fetch(`${osrmUrl}/nearest/v1/driving/-82.99,39.96`, { signal: AbortSignal.timeout(2500) });
      ok = r.ok;
      try { await r.body?.cancel(); } catch { /* ignore */ }
    } catch { ok = false; }
    osrmCheck = { at: now(), ok };
    return ok;
  }

  // ---- core: routes + traffic -> board -> components --------------------------

  async function computeBoard(direction, cfg, state) {
    if (!cfg.home || !cfg.work) throw new HttpError(400, 'Set Home and Work first.');
    const dir = direction === 'auto' ? autoDirection(cfg, now()) : direction;
    const [from, to] = dir === 'toWork' ? [cfg.home, cfg.work] : [cfg.work, cfg.home];
    const [getRoutes, applyTraffic, plan, build] = await Promise.all([dep('getRoutes'), dep('applyTraffic'), dep('plan'), dep('build')]);
    const warnings = [];

    const routes = await getRoutes(from, to, { osrmUrl, fetch });
    if (!routes?.length) throw new Error('OSRM returned no route between these places.');

    let feed = { delays: [], incidents: [], fetchedAt: now() };
    const key = await ohgoKey();
    if (!key) {
      warnings.push('No OHGO API key: drawing free-flow times only.');
    } else {
      try {
        const fetchTraffic = await dep('fetchTraffic');
        feed = await fetchTraffic({ apiKey: key, fetch, bbox: bboxOf(routes), region: (env.OHGO_REGION || '').trim() || undefined });
      } catch (e) {
        warnings.push(`OHGO traffic unavailable (${await scrub(e.message)}): drawing free-flow times only.`);
      }
    }

    // Optional: TomTom live travel times along each OSRM route. The bigger of OHGO's and TomTom's
    // delay wins in plan(), so congestion away from ODOT sensors still counts.
    const ttKey = await tomtomKey();
    let live = 0;
    if (ttKey) {
      try {
        const liveDelays = await dep('liveDelays');
        const res = await liveDelays(routes, { apiKey: ttKey, fetch, cache: liveCache, now });
        for (const r of routes) {
          const l = res.byId.get(r.id);
          if (l) { r.liveDelaySec = l.delaySec; r.live = l; live++; }
        }
        for (const w of res.warnings) warnings.push(`TomTom: ${await scrub(w)}`);
      } catch (e) {
        warnings.push(`TomTom live traffic unavailable (${await scrub(e.message)}): using OHGO only.`);
      }
    }
    for (const w of warnings) log.warn?.(`[traffic] ${w}`);

    const withTraffic = routes.map(r => ({ ...r, traffic: applyTraffic(r, feed) }));
    const prevBestId = state.lastDirection === dir ? state.lastBestId : null;
    const board = plan({ routes: withTraffic, feed, direction: dir, now: new Date(now()), tz: cfg.tz, prevBestId, from, to });
    board.notice = await loginNotice(cfg.tz);
    const components = build(board, { idBase: 770000 });
    if (!Array.isArray(components) || !components.length) throw new Error('Board builder returned no components.');
    const bestRoute = withTraffic.find(r => r.id === board.best?.id) ?? withTraffic[0];
    const matched = bestRoute.traffic?.matched ?? [];
    return { dir, from, to, routes: withTraffic, board, components, matched, warnings, feed, live };
  }

  const summarize = (board) => ({ title: board.title, best: board.best, alts: board.alts, alert: board.alert ?? null, updated: board.updated, from: board.from, to: board.to });

  // ---- one full cycle: compute, maybe push, persist ---------------------------

  async function runCycle({ direction = 'auto', force = false, source = 'manual' } = {}) {
    if (running) throw new HttpError(409, 'A cycle is already running.');
    running = true;
    const started = now();
    runningPromise = (async () => {
      const cfg = await getConfig();
      const state = await getState();
      const run = { at: new Date(started).toISOString(), ts: started, source, direction, best: null, alts: [], alert: null,
        matched: 0, matchedItems: [], live: 0, components: 0, bytes: 0, pushed: false, skipped: null, dryRun: dryRun(), warnings: [], error: null, ms: 0 };
      try {
        const r = await computeBoard(direction, cfg, state);
        run.direction = r.dir; run.best = r.board.best; run.alts = r.board.alts; run.alert = r.board.alert ?? null;
        run.matched = r.matched.length; run.matchedItems = r.matched.slice(0, 20); run.warnings = r.warnings;
        run.live = r.live;
        run.components = r.components.length; run.bytes = Buffer.byteLength(JSON.stringify(r.components));
        const hash = hashComponents(r.components, cfg.templateId);
        const unchanged = hash === state.lastHash && started - (state.lastPushAt || 0) < PUSH_KEEPALIVE_MS;
        if (dryRun()) run.skipped = 'dry-run';
        else if (!force && unchanged) run.skipped = 'unchanged';
        else if (!cfg.templateId) throw new Error('No page chosen. Open Settings > Device & page and pick a spare page.');
        else {
          const SwitchBot = await dep('SwitchBot');
          const sb = new SwitchBot({ secrets: stores.secrets, fetch, log });
          const dev = await sb.deviceId(cfg.deviceName);
          await sb.pushPage(dev, cfg.templateId, r.components);
          run.pushed = true;
          state.lastPushAt = now();
        }
        if (run.pushed) state.lastHash = hash;
        state.lastBestId = r.board.best?.id ?? null;
        state.lastDirection = r.dir;
      } catch (e) {
        run.error = await scrub(e.message || String(e));
      }
      run.ms = now() - started;
      state.lastRun = run;
      try { await stores.saveState(state); } catch (e) { log.error?.(`[state] save failed: ${e.message}`); }
      const b = run.best;
      log.log?.(`[cycle] ${source} ${run.direction}`
        + (b ? ` best=${b.id} "${b.via}" ${b.min}min (+${b.delayMin ?? 0}) alts=${run.alts.length} matched=${run.matched}${run.live ? ` live=${run.live}` : ''} comps=${run.components} bytes=${run.bytes}` : '')
        + (run.error ? ` ERROR: ${run.error}` : run.pushed ? ' pushed' : ` skipped:${run.skipped}`)
        + (run.warnings.length ? ` warnings=${run.warnings.length}` : '') + ` ${run.ms}ms`);
      return run;
    })();
    try { return await runningPromise; } finally { running = false; runningPromise = null; }
  }

  // ---- scheduler ---------------------------------------------------------------

  async function tick(at = now()) {
    try {
      if (running) return null;
      const cfg = await getConfig();
      if (!cfg.enabled || !cfg.home || !cfg.work || !inWindow(cfg, at)) return null;
      const state = await getState();
      const since = at - (state.lastRun?.ts ?? 0);
      if (since < cfg.schedule.everyMin * 60_000 - 10_000) return null;
      return await runCycle({ direction: 'auto', force: false, source: 'schedule' });
    } catch (e) {
      log.error?.(`[scheduler] ${e.message}`);
      return null;
    }
  }
  function startScheduler({ firstDelayMs = 5000 } = {}) {
    stopScheduler();
    schedTimer = setInterval(() => { tick(); }, 60_000);
    schedFirst = setTimeout(() => { tick(); }, firstDelayMs);
    schedTimer.unref?.(); schedFirst.unref?.();
  }
  function stopScheduler() { clearInterval(schedTimer); clearTimeout(schedFirst); schedTimer = schedFirst = null; }

  // ---- HTTP ---------------------------------------------------------------------

  async function readBody(req) {
    const ctype = String(req.headers['content-type'] ?? '');
    if (!ctype.includes('application/json')) throw new HttpError(415, 'Content-Type must be application/json');
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, 'Body too large'); chunks.push(c); }
    if (!size) return {};
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
    return body;
  }

  function send(res, status, body, headers = {}) {
    const isStr = typeof body === 'string' || Buffer.isBuffer(body);
    const payload = isStr ? body : JSON.stringify(body);
    res.writeHead(status, {
      'content-type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers,
    });
    res.end(payload);
  }

  async function serveStatic(pathname, res) {
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { throw new HttpError(400, 'Bad request path'); }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(publicDir, '.' + path.sep + rel.replace(/^\/+/, ''));
    if (file !== path.resolve(publicDir) && !file.startsWith(path.resolve(publicDir) + path.sep)) return send(res, 403, 'Forbidden');
    try {
      const data = await fs.readFile(file);
      const ext = path.extname(file).toLowerCase();
      send(res, 200, data, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
        ...(ext === '.html' ? { 'content-security-policy':
          "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' https://unpkg.com 'unsafe-inline'; "
          + "img-src 'self' data: https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://unpkg.com; connect-src 'self'; frame-ancestors 'none'" } : {}),
      });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EISDIR') return send(res, 404, 'Not found');
      throw e;
    }
  }

  const upstream = (e) => (e?.status ? e : new HttpError(502, e?.message || String(e)));

  async function api(req, res, url) {
    const { pathname, searchParams: q } = url;
    const m = req.method;
    const route = `${m} ${pathname}`;

    if (m !== 'GET' && m !== 'HEAD') {                       // CSRF guard: browsers send Origin on cross-site writes
      const origin = req.headers.origin;
      if (origin) {
        let ok = false;
        try { ok = new URL(origin).host === req.headers.host; } catch { /* bad origin */ }
        if (!ok) throw new HttpError(403, 'Cross-origin request refused');
      }
    }

    switch (route) {
      case 'GET /api/health':
        return send(res, 200, { ok: true, osrm: await osrmReachable(), osrmUrl, dryRun: dryRun() });

      case 'GET /api/config': {
        const cfg = await getConfig();
        return send(res, 200, { ...cfg, dryRun: dryRun(), secrets: await secretStatus() });
      }
      case 'PUT /api/config': {
        const body = await readBody(req);
        const next = mergeConfig(await getConfig(), body, env);
        await stores.saveConfig(next);
        cfgCache = next;
        return send(res, 200, { ...next, dryRun: dryRun(), secrets: await secretStatus() });
      }
      case 'PUT /api/secrets': {
        const body = await readBody(req);
        const patch = {};
        for (const k of ['sbUserId', 'sbRefreshToken', 'ohgoApiKey', 'tomtomApiKey']) {
          if (!(k in body)) continue;
          if (body[k] === null) { patch[k] = null; continue; }
          if (typeof body[k] !== 'string') throw new HttpError(400, `${k} must be a string`);
          const v = body[k].trim().replace(/^["']|["']$/g, '');
          if (!v) continue;                                   // empty field = leave as is
          if (v.length > 4096) throw new HttpError(400, `${k} is too long`);
          patch[k] = v;
        }
        // a pasted editor token is refreshed with the editor's own client id
        if ('sbUserId' in patch || 'sbRefreshToken' in patch) { patch.sbAccessToken = null; patch.sbAccessExpiresAt = null; patch.sbClientId = null; }
        if (Object.keys(patch).length) await stores.secrets.set(patch);
        return send(res, 200, { secrets: await secretStatus() });
      }

      case 'GET /api/geocode': {
        const term = (q.get('q') ?? '').trim();
        if (term.length < 3) return send(res, 200, { results: [] });
        try { return send(res, 200, { results: await geocoder.search(term) }); } catch (e) { throw upstream(e); }
      }
      case 'GET /api/reverse': {
        const lat = Number(q.get('lat')), lon = Number(q.get('lon'));
        if (!q.get('lat')?.trim() || !q.get('lon')?.trim() || !validPlace({ lat, lon })) throw new HttpError(400, 'lat and lon are required');
        try { return send(res, 200, await geocoder.reverse(lat, lon)); } catch (e) { throw upstream(e); }
      }

      // --- QR sign-in: start -> poll until connected -> auto-pick device and page
      case 'POST /api/switchbot/login': {
        try {
          const { startScanLogin } = await import('./switchbot.js');
          const s = await (deps.startScanLogin ?? startScanLogin)({ fetch });
          issuedQrTokens.add(s.qrToken);
          if (issuedQrTokens.size > 20) issuedQrTokens.delete(issuedQrTokens.values().next().value);
          return send(res, 200, s);
        } catch (e) { throw upstream(new Error(await scrub(e.message))); }
      }
      case 'GET /api/switchbot/login': {
        const token = q.get('qrToken');
        if (!token) throw new HttpError(400, 'qrToken is required');
        // otherwise another website could make this server sign in to an account of its choosing
        if (!issuedQrTokens.has(token)) throw new HttpError(403, 'Unknown sign-in code. Show a new code.');
        try {
          const { pollScanLogin } = await import('./switchbot.js');
          const r = await (deps.pollScanLogin ?? pollScanLogin)(token, { secrets: stores.secrets, fetch });
          if (r.status === 'connected') r.setup = await autoSetup();
          return send(res, 200, r);
        } catch (e) { throw upstream(new Error(await scrub(e.message))); }
      }
      // --- email + password sign-in: renews itself, so the board never needs a rescan
      case 'POST /api/switchbot/password': {
        const body = await readBody(req);
        const email = typeof body.email === 'string' ? body.email.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!email || !password) throw new HttpError(400, 'Enter your SwitchBot email and password.');
        if (email.length > 256 || password.length > 256) throw new HttpError(400, 'Email or password is too long.');
        const remember = body.remember !== false;
        try {
          const passwordLogin = await dep('passwordLogin');
          const r = await passwordLogin({ email, password, remember, secrets: stores.secrets, fetch,
            clientId: (env.SWITCHBOT_CLIENT_ID || '').trim() || undefined });
          r.setup = await autoSetup();
          return send(res, 200, r);
        } catch (e) {
          throw upstream(new Error((await scrub(e.message)).split(password).join('***')));
        }
      }
      case 'POST /api/switchbot/logout': {
        await stores.secrets.set({ sbUserId: null, sbRefreshToken: null, sbAccessToken: null, sbAccessExpiresAt: null, sbAccount: null,
          sbEmail: null, sbPassword: null, sbClientId: null });
        return send(res, 200, { secrets: await secretStatus() });
      }

      case 'GET /api/switchbot/devices': {
        try {
          const SwitchBot = await dep('SwitchBot');
          const devices = await new SwitchBot({ secrets: stores.secrets, fetch, log }).devices();
          return send(res, 200, { devices, selected: (await getConfig()).deviceName });
        } catch (e) { throw upstream(new Error(await scrub(e.message))); }
      }
      case 'GET /api/switchbot/pages': {
        try {
          const cfg = await getConfig();
          const SwitchBot = await dep('SwitchBot');
          const sb = new SwitchBot({ secrets: stores.secrets, fetch, log });
          let device = q.get('device');
          if (!device) device = await sb.deviceId(cfg.deviceName);
          return send(res, 200, { device, pages: await sb.pages(device), templateId: cfg.templateId });
        } catch (e) { throw upstream(new Error(await scrub(e.message))); }
      }

      case 'GET /api/preview': {
        const direction = q.get('direction') ?? 'auto';
        if (!DIRECTIONS.includes(direction)) throw new HttpError(400, 'direction must be toWork, toHome or auto');
        const cfg = await getConfig();
        let r;
        try { r = await computeBoard(direction, cfg, await getState()); }
        catch (e) { throw e.status ? e : new HttpError(502, await scrub(e.message)); }
        const toSvg = await dep('toSvg');
        const svg = toSvg(r.components);
        const best = r.routes.find(x => x.id === r.board.best?.id) ?? r.routes[0];
        const bestThin = thin(best.coords, best.traffic?.level);
        return send(res, 200, {
          direction: r.dir, svg, board: summarize(r.board),
          components: r.components.length, bytes: Buffer.byteLength(JSON.stringify(r.components)),
          matched: r.matched.length, warnings: r.warnings,
          geometry: {
            best: bestThin.coords, level: bestThin.level,
            alts: r.routes.filter(x => x !== best).map(x => ({ id: x.id, coords: thin(x.coords).coords })),
          },
        });
      }

      case 'POST /api/run': {
        const direction = q.get('direction') ?? 'auto';
        if (!DIRECTIONS.includes(direction)) throw new HttpError(400, 'direction must be auto, toWork or toHome');
        const run = await runCycle({ direction, force: true, source: 'manual' });
        return send(res, 200, { ok: !run.error, lastRun: run });
      }

      case 'GET /api/status': {
        const cfg = await getConfig();
        const state = await getState();
        const next = nextRunAt(cfg, state.lastRun?.ts ?? 0, now());
        return send(res, 200, {
          lastRun: state.lastRun, lastPushAt: state.lastPushAt || null, running,
          enabled: cfg.enabled, dryRun: dryRun(), schedulerActive: !!schedTimer,
          nextRun: next ? new Date(next).toISOString() : null,
          nextRunNote: next ? null : !cfg.enabled ? 'Schedule is off' : (!cfg.home || !cfg.work) ? 'Set Home and Work first' : 'Nothing scheduled',
          now: new Date(now()).toISOString(), tz: cfg.tz,
        });
      }
      default:
        throw new HttpError(404, 'Unknown API endpoint');
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!hostAllowed(req.headers.host, env.ALLOWED_HOSTS)) {
        throw new HttpError(403, 'Host name not allowed. Add it to ALLOWED_HOSTS to use it.');
      }
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return await serveStatic(url.pathname, res);
    } catch (e) {
      const status = e.status ?? 500;
      // path only: query strings carry sign-in tokens and searched addresses
      if (status >= 500) log.error?.(`[http] ${req.method} ${String(req.url).split('?')[0]} -> ${status}: ${await scrub(e.message)}`);
      if (!res.headersSent) send(res, status, { error: await scrub(e.message || 'Server error') });
      else res.end();
    }
  });
  server.requestTimeout = 120_000;

  return {
    server, runCycle, tick, startScheduler, stopScheduler, stores,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
      });
    },
    async close() {
      stopScheduler();
      await new Promise(r => { server.close(() => r()); server.closeAllConnections?.(); });
      if (runningPromise) await runningPromise.catch(() => {});
    },
  };
}

// ---- entry point ------------------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  const app = createServer({ dataDir: process.env.DATA_DIR || '/data' });
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e?.message ?? e));
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.message ?? e));
  // This computer only by default; the Docker image sets HOST=0.0.0.0 and compose limits the published port.
  const actual = await app.listen(port, process.env.HOST || '127.0.0.1');
  console.log(`[eink-commute] listening on :${actual}  data=${process.env.DATA_DIR || '/data'}  osrm=${process.env.OSRM_URL || 'http://host.docker.internal:5002'}  dryRun=${process.env.DRY_RUN === '1'}`);
  app.startScheduler();
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return; stopping = true;
    console.log(`[eink-commute] ${sig} received, shutting down`);
    const t = setTimeout(() => process.exit(0), 10_000); t.unref();
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
