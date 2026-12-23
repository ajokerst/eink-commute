// email+password sign-in that renews itself,
// resultCode-401 retry, and optional TomTom live delays along each OSRM route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SwitchBot, passwordLogin, PASSWORD_CLIENT_ID } from '../src/switchbot.js';
import { liveDelays, supportingPoints, readSummary } from '../src/livetraffic.js';
import { plan } from '../src/plan.js';
import { createServer } from '../src/server.js';

const PW = 'hunter2-SECRET-pw';
const TT = 'tomtom-key-SECRET-42';
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const acct = (body) => json({ statusCode: 100, message: 'success', body });
const memSecrets = (init = {}) => {
  let store = { ...init };
  return { get: async () => store, set: async (p) => { store = { ...store, ...p }; for (const k of Object.keys(store)) if (store[k] == null) delete store[k]; return store; }, peek: () => store };
};

function accountFetch({ loginOk = true, refreshOk = false, seen = [] } = {}) {
  return async (url, opts = {}) => {
    url = String(url); seen.push({ url, body: opts.body ? JSON.parse(opts.body) : undefined, headers: opts.headers });
    if (url.endsWith('/user/login')) {
      if (!loginOk) return json({ statusCode: 190, message: 'wrong password' });
      return acct({ access_token: 'AT-pw', refresh_token: 'RT-pw', token_type: 'Bearer', expires_in: 7200, refresh_expires_in: 86400 });
    }
    if (url.endsWith('/user/token/refresh')) return refreshOk ? acct({ access_token: 'AT-ref', expires_in: 7200 }) : json({ statusCode: 401, message: 'refresh expired' });
    if (url.endsWith('/user/userinfo')) return acct({ userID: 'U1', email: 'me@example.com' });
    throw new Error('unmocked ' + url);
  };
}

test('passwordLogin sends the web client login body and saves tokens + credentials', async () => {
  const seen = []; const secrets = memSecrets();
  const r = await passwordLogin({ email: 'me@example.com', password: PW, secrets, fetch: accountFetch({ seen }) });
  assert.equal(r.status, 'connected'); assert.equal(r.account, 'me@example.com'); assert.equal(r.remembered, true);
  const login = seen.find((x) => x.url.endsWith('/user/login'));
  assert.equal(login.url, 'https://account.api.switchbot.net/account/api/v1/user/login');
  assert.deepEqual(login.body, { username: 'me@example.com', password: PW, grantType: 'password', clientId: PASSWORD_CLIENT_ID,
    deviceInfo: { deviceName: 'Web', deviceId: 'hub-web', appVersion: '0.0.0', model: 'Web' } });
  assert.equal(seen.find((x) => x.url.endsWith('/user/userinfo')).headers.authorization, 'Bearer AT-pw');
  const s = secrets.peek();
  assert.equal(s.sbAccessToken, 'AT-pw'); assert.equal(s.sbRefreshToken, 'RT-pw'); assert.equal(s.sbUserId, 'U1');
  assert.equal(s.sbEmail, 'me@example.com'); assert.equal(s.sbPassword, PW); assert.equal(s.sbClientId, PASSWORD_CLIENT_ID);
  assert.ok(s.sbAccessExpiresAt > Date.now() + 7100_000);
});

test('passwordLogin without remember keeps no password; a custom client id is used and stored', async () => {
  const seen = []; const secrets = memSecrets();
  await passwordLogin({ email: 'me@example.com', password: PW, remember: false, secrets, fetch: accountFetch({ seen }), clientId: 'OTHER' });
  assert.equal(seen[0].body.clientId, 'OTHER');
  assert.equal(secrets.peek().sbPassword, undefined); assert.equal(secrets.peek().sbEmail, undefined);
  assert.equal(secrets.peek().sbClientId, 'OTHER');
});

test('an expired login with a saved password signs in again by itself', async () => {
  const seen = [];
  const secrets = memSecrets({ sbUserId: 'U1', sbAccessToken: 'OLD', sbAccessExpiresAt: Date.now() - 1000, sbEmail: 'me@example.com', sbPassword: PW });
  const sb = new SwitchBot({ secrets, fetch: accountFetch({ seen }), log: {} });
  assert.equal(await sb.token(), 'AT-pw');
  assert.ok(seen.some((x) => x.url.endsWith('/user/login')));
});

test('a failed refresh falls back to the saved password; refresh uses the issuing client id', async () => {
  const seen = [];
  const secrets = memSecrets({ sbUserId: 'U1', sbRefreshToken: 'RT', sbClientId: 'CID-X', sbAccessExpiresAt: 0, sbEmail: 'me@example.com', sbPassword: PW });
  const sb = new SwitchBot({ secrets, fetch: accountFetch({ seen, refreshOk: false }), log: {} });
  assert.equal(await sb.token(), 'AT-pw');
  assert.equal(seen.find((x) => x.url.endsWith('/token/refresh')).body.clientId, 'CID-X');
  assert.equal(seen.find((x) => x.url.endsWith('/user/login')).body.clientId, 'CID-X');
});

test('a working refresh is used without signing in again; a pasted token still uses the editor client id', async () => {
  const seen = [];
  const secrets = memSecrets({ sbUserId: 'U1', sbRefreshToken: 'RT', sbAccessExpiresAt: 0 });
  const sb = new SwitchBot({ secrets, fetch: accountFetch({ seen, refreshOk: true }), log: {} });
  assert.equal(await sb.token(), 'AT-ref');
  assert.equal(seen.find((x) => x.url.endsWith('/token/refresh')).body.clientId, 'AZPryXnjuGspbdpxcFZXKQDBhu');
  assert.ok(!seen.some((x) => x.url.endsWith('/user/login')));
});

test('without a password, a failed refresh still reports the original error', async () => {
  const secrets = memSecrets({ sbUserId: 'U1', sbRefreshToken: 'RT', sbAccessExpiresAt: 0 });
  const sb = new SwitchBot({ secrets, fetch: accountFetch({ refreshOk: false }), log: {} });
  await assert.rejects(sb.token(), /token refresh failed/);
});

test('a resultCode 401 inside HTTP 200 triggers one fresh sign-in and a retry', async () => {
  let calls = 0;
  const base = accountFetch();
  const fetch = async (url, opts) => {
    if (String(url).includes('getDeviceList')) {
      calls++;
      return calls === 1 ? json({ resultCode: 401, message: 'token expired' })
        : json({ resultCode: 100, data: [{ deviceID: 'DEV', deviceName: 'WS', deviceType: 'W1070000', isShare: false }] });
    }
    return base(url, opts);
  };
  const secrets = memSecrets({ sbAccessToken: 'STALE', sbAccessExpiresAt: Date.now() + 3600_000, sbEmail: 'me@example.com', sbPassword: PW });
  const sb = new SwitchBot({ secrets, fetch, log: {} });
  assert.deepEqual(await sb.devices(), [{ id: 'DEV', name: 'WS' }]);
  assert.equal(calls, 2);
  assert.equal(secrets.peek().sbAccessToken, 'AT-pw');
});

// ---- server: password endpoint ---------------------------------------------------------------

async function startServer({ fetch, env = {}, deps = {} }) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'merge-'));
  const app = createServer({ dataDir, fetch, deps, log: { info() {}, warn() {}, error() {}, log() {} }, env: { DRY_RUN: '1', ...env } });
  const port = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const r = await globalThis.fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, json: JSON.parse(text) };
  };
  return { app, call, dataDir };
}

function sbBackend(loginOk = true) {
  const acctF = accountFetch({ loginOk });
  return async (url, opts) => {
    url = String(url);
    if (url.includes('account.api.switchbot.net')) return acctF(url, opts);
    if (url.endsWith('getDeviceList')) return json({ resultCode: 100, data: [{ deviceID: 'DEV', deviceName: 'Hall Weather Station', deviceType: 'W1070000', isShare: false }] });
    if (url.endsWith('/templates/list')) return json({ resultCode: 100, data: { items: [{ templateId: 1002, name: 'Weather' }, { templateId: 1001, name: 'Traffic' }] } });
    if (url.includes('/nearest/')) return json({ code: 'Ok' });
    throw new Error('unmocked ' + url);
  };
}

test('POST /api/switchbot/password connects, picks the Traffic page and never exposes the password', async () => {
  const { app, call, dataDir } = await startServer({ fetch: sbBackend() });
  try {
    assert.equal((await call('POST', '/api/switchbot/password', { email: 'me@example.com' })).status, 400);
    const r = await call('POST', '/api/switchbot/password', { email: 'me@example.com', password: PW });
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'connected');
    assert.equal(r.json.setup.templateId, 1001);
    assert.ok(!r.text.includes(PW));
    const c = await call('GET', '/api/config');
    assert.equal(c.json.secrets.switchbot, true);
    assert.equal(c.json.secrets.switchbotMethod, 'password');
    assert.equal(c.json.secrets.switchbotExpiresAt, null);           // renews itself: no rescan reminder
    assert.ok(!c.text.includes(PW) && !c.text.includes('AT-pw'));
    const file = JSON.parse(await fs.readFile(path.join(dataDir, 'secrets.json'), 'utf8'));
    assert.equal(file.sbPassword, PW);
    await call('POST', '/api/switchbot/logout');
    const after = JSON.parse(await fs.readFile(path.join(dataDir, 'secrets.json'), 'utf8'));
    assert.equal(after.sbPassword, undefined); assert.equal(after.sbEmail, undefined); assert.equal(after.sbClientId, undefined);
  } finally { await app.close(); }
});

test('a rejected password gives an error without echoing the password, and stores nothing', async () => {
  const { app, call, dataDir } = await startServer({ fetch: sbBackend(false) });
  try {
    const r = await call('POST', '/api/switchbot/password', { email: 'me@example.com', password: PW });
    assert.equal(r.status, 502);
    assert.match(r.json.error, /wrong password/);
    assert.ok(!r.text.includes(PW));
    await assert.rejects(fs.readFile(path.join(dataDir, 'secrets.json'), 'utf8'));
  } finally { await app.close(); }
});

test('SWITCHBOT_CLIENT_ID in the environment overrides the password client id', async () => {
  const seen = [];
  const base = sbBackend();
  const fetch = async (url, opts) => { if (String(url).endsWith('/user/login')) seen.push(JSON.parse(opts.body)); return base(url, opts); };
  const { app, call } = await startServer({ fetch, env: { SWITCHBOT_CLIENT_ID: 'ENV-CID' } });
  try {
    await call('POST', '/api/switchbot/password', { email: 'me@example.com', password: PW });
    assert.equal(seen[0].clientId, 'ENV-CID');
  } finally { await app.close(); }
});

// ---- TomTom live delays ---------------------------------------------------------------------------

const ROUTE = { id: 'r0', meters: 20000, coords: Array.from({ length: 401 }, (_, i) => [-84.5378 + i * 0.00067, 39.11 + i * 0.000587]) };

test('supportingPoints thins the route, keeps both ends and caps the count', () => {
  const pts = supportingPoints(ROUTE.coords);
  assert.ok(pts.length >= 2 && pts.length <= 150);
  assert.deepEqual(pts[0], { latitude: 39.11, longitude: -84.5378 });
  const last = ROUTE.coords.at(-1);
  assert.deepEqual(pts.at(-1), { latitude: +last[1].toFixed(6), longitude: +last[0].toFixed(6) });
  assert.equal(supportingPoints(ROUTE.coords, 10).length, 10);
});

test('readSummary prefers trafficDelayInSeconds, falls back to live minus no-traffic, never negative', () => {
  assert.equal(readSummary({ travelTimeInSeconds: 1500, trafficDelayInSeconds: 240 }).delaySec, 240);
  assert.equal(readSummary({ travelTimeInSeconds: 1500, noTrafficTravelTimeInSeconds: 1200 }).delaySec, 300);
  assert.equal(readSummary({ travelTimeInSeconds: 1100, noTrafficTravelTimeInSeconds: 1200 }).delaySec, 0);
  assert.throws(() => readSummary({}), /no travel time/);
});

function tomtomFetch({ meters = 20100, status = 200, seen = [] } = {}) {
  return async (url, opts) => {
    seen.push({ url: String(url), opts });
    if (status !== 200) return json({ detailedError: { message: 'Invalid key' } }, status);
    return json({ routes: [{ summary: { lengthInMeters: meters, travelTimeInSeconds: 1560, noTrafficTravelTimeInSeconds: 1200,
      historicTrafficTravelTimeInSeconds: 1300, trafficDelayInSeconds: 360 } }] });
  };
}

test('liveDelays asks TomTom along the route (lat,lon order, POST supporting points) and caches the answer', async () => {
  const seen = []; const cache = new Map(); let t = 1_000_000;
  const res = await liveDelays([ROUTE], { apiKey: TT, fetch: tomtomFetch({ seen }), cache, now: () => t });
  assert.deepEqual(res.warnings, []);
  assert.deepEqual(res.byId.get('r0'), { liveSec: 1560, noTrafficSec: 1200, historicSec: 1300, delaySec: 360, meters: 20100 });
  const u = new URL(seen[0].url);
  assert.equal(u.origin + u.pathname.split('/').slice(0, 4).join('/'), 'https://api.tomtom.com/routing/1/calculateRoute');
  assert.match(decodeURIComponent(u.pathname), /calculateRoute\/39\.11,-84\.5378:39\.344\d*,-84\.269\d*\/json$/);
  assert.equal(u.searchParams.get('key'), TT);
  assert.equal(u.searchParams.get('traffic'), 'true');
  assert.equal(u.searchParams.get('computeTravelTimeFor'), 'all');
  assert.equal(seen[0].opts.method, 'POST');
  assert.ok(JSON.parse(seen[0].opts.body).supportingPoints.length > 2);
  await liveDelays([ROUTE], { apiKey: TT, fetch: tomtomFetch({ seen }), cache, now: () => t + 60_000 });
  assert.equal(seen.length, 1, 'answer within 4 minutes comes from the cache');
  await liveDelays([ROUTE], { apiKey: TT, fetch: tomtomFetch({ seen }), cache, now: () => t + 5 * 60_000 });
  assert.equal(seen.length, 2, 'stale cache entries are refetched');
});

test('liveDelays ignores a route TomTom did not follow, and turns HTTP errors into warnings', async () => {
  const off = await liveDelays([ROUTE], { apiKey: TT, fetch: tomtomFetch({ meters: 30000 }) });
  assert.equal(off.byId.size, 0);
  assert.match(off.warnings[0], /different road/);
  const bad = await liveDelays([ROUTE], { apiKey: TT, fetch: tomtomFetch({ status: 403 }) });
  assert.equal(bad.byId.size, 0);
  assert.match(bad.warnings[0], /HTTP 403: Invalid key/);
  assert.ok(!bad.warnings[0].includes(TT));
  await assert.rejects(liveDelays([ROUTE], { apiKey: '' }), /no TomTom API key/);
});

test('plan uses the larger of the OHGO and live delays, and can switch the best route because of it', () => {
  const mk = (id, baseSec, liveDelaySec) => ({ id, baseSec, meters: 20000, via: id, roads: [{ name: id, from: 0, to: 2, meters: 20000 }],
    coords: [[-84.5378, 39.11], [-84.42, 39.21], [-84.269, 39.3447]], ...(liveDelaySec != null ? { liveDelaySec } : {}) });
  const args = { feed: { delays: [], incidents: [] }, direction: 'toWork', now: new Date('2026-11-06T13:00:00Z'), tz: 'America/New_York' };
  const p1 = plan({ ...args, routes: [mk('A', 1200, 600), mk('B', 1400)] });
  assert.equal(p1.best.id, 'B');                         // A is 1800 s with live delay, B is 1400 s
  assert.equal(p1.alts[0].delayMin, 10);
  const p2 = plan({ ...args, routes: [mk('A', 1200, 0), mk('B', 1400)] });
  assert.equal(p2.best.id, 'A');
  assert.equal(p2.best.delayMin, 0);
});

test('the server feeds TomTom delays into plan and scrubs the key from warnings', async () => {
  const planArgs = [];
  const deps = {
    getRoutes: async () => [{ id: 'r0', coords: ROUTE.coords, baseSec: 1200, meters: 20000, roads: [], via: 'I-71' }],
    applyTraffic: (r) => ({ level: Array(r.coords.length - 1).fill('free'), delaySec: 0, incidents: [], matched: [] }),
    plan: (a) => { planArgs.push(a); return { title: 'To work', best: { id: 'r0', via: 'I-71', min: 26, delayMin: 6 }, alts: [], route: { coords: ROUTE.coords, level: [], roads: [] }, altCoords: [], updated: 'Updated 8:00 AM' }; },
    build: () => [{ id: '770001', type: 'text', name: '', css: '{}', extra: '{"content":{"text":"x"}}' }],
    toSvg: () => '<svg/>',
  };
  const cfg = { home: { label: 'Home', lat: 39.11, lon: -84.5378 }, work: { label: 'Work', lat: 39.3447, lon: -84.269 } };
  {
    const { app, call } = await startServer({ fetch: sbBackend(), env: { TOMTOM_API_KEY: TT }, deps: { ...deps, liveDelays: async () => ({ byId: new Map([['r0', { delaySec: 360 }]]), warnings: [] }) } });
    try {
      await app.stores.saveConfig({ ...(await app.stores.loadConfig()), ...cfg });
      const p = await call('GET', '/api/preview?direction=toWork');
      assert.equal(p.status, 200);
      assert.equal(planArgs.at(-1).routes[0].liveDelaySec, 360);
      assert.equal((await call('GET', '/api/config')).json.secrets.tomtom, true);
    } finally { await app.close(); }
  }
  {
    const { app, call } = await startServer({ fetch: sbBackend(), env: { TOMTOM_API_KEY: TT }, deps: { ...deps, liveDelays: async () => { throw new Error(`bad key ${TT}`); } } });
    try {
      await app.stores.saveConfig({ ...(await app.stores.loadConfig()), ...cfg });
      const p = await call('GET', '/api/preview?direction=toWork');
      assert.equal(p.status, 200);                          // TomTom trouble never breaks the board
      assert.ok(p.json.warnings.some((w) => /TomTom live traffic unavailable/.test(w)));
      assert.ok(!p.text.includes(TT));
    } finally { await app.close(); }
  }
});
