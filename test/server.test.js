import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, nextRunAt, inWindow, autoDirection, hashComponents, localParts } from '../src/server.js';

const HOME = { label: 'Home', lat: 39.11, lon: -84.5378 };
const WORK = { label: 'Work', lat: 39.3447, lon: -84.269 };
const MON_8AM = Date.parse('2026-10-12T12:00:00Z');   // Monday 08:00 in America/New_York (EDT)
const SECRET_USER = 'user-id-SECRET-1234';
const SECRET_TOKEN = 'refresh-token-SECRET-5678';
const SECRET_OHGO = 'ohgo-key-SECRET-9999';

function quietLog() {
  const lines = [];
  const rec = (lvl) => (...a) => lines.push(`${lvl} ${a.join(' ')}`);
  return { lines, log: rec('log'), info: rec('info'), warn: rec('warn'), error: rec('error') };
}

// Simple stubs that satisfy the contract signatures.
function makeDeps(over = {}) {
  const calls = { getRoutes: 0, fetchTraffic: 0, sb: [], planArgs: [] };
  let stamp = 0;
  const deps = {
    async getRoutes(from, to) {
      calls.getRoutes++;
      return [
        { id: 'r0', coords: [[from.lon, from.lat], [-84.45, 39.19], [to.lon, to.lat]], baseSec: 900, meters: 12000, roads: [], via: 'Reading Rd' },
        { id: 'r1', coords: [[from.lon, from.lat], [-84.55, 39.25], [to.lon, to.lat]], baseSec: 1000, meters: 13000, roads: [], via: 'I-75' },
      ];
    },
    async fetchTraffic({ apiKey }) { calls.fetchTraffic++; calls.apiKey = apiKey; return { delays: [], incidents: [], fetchedAt: Date.now() }; },
    applyTraffic(route) { return { level: Array(route.coords.length - 1).fill('free'), delaySec: route.id === 'r0' ? 120 : 0, incidents: [], matched: route.id === 'r0' ? [{ id: 'd1', road: 'I-71', dir: 'North', level: 'slow', delayMin: 2 }] : [] }; },
    plan(args) {
      calls.planArgs.push(args);
      const [a, b] = args.routes;
      return { title: args.direction === 'toWork' ? 'To work' : 'To home',
        best: { id: a.id, via: a.via, min: 17, delayMin: 2 }, alts: [{ id: b.id, via: b.via, min: 17, delayMin: 0 }],
        route: { coords: a.coords, level: a.traffic.level, roads: [] }, altCoords: [b.coords], from: args.from, to: args.to,
        alert: null, updated: `Updated ${++stamp}` };
    },
    build(board) {
      const text = (id, t) => ({ id, type: 'text', name: '', css: '{}', extra: JSON.stringify({ content: { text: t } }) });
      return [text('770001', board.title), text('770002', `${board.best.min} min`), text('770003', board.updated)];
    },
    toSvg(components) { return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 372"><text>${components.length}</text></svg>`; },
    SwitchBot: class {
      constructor(opts) { calls.sbOpts = opts; }
      async devices() { return [{ id: 'DEV1', name: 'Hall Weather Station' }, { id: 'DEV2', name: 'Kitchen' }]; }
      async deviceId(name) { calls.sb.push(['deviceId', name]); return 'DEV1'; }
      async pages(dev) { calls.sb.push(['pages', dev]); return [{ id: 1001, name: 'Commute', components: 3 }, { id: 1003, name: 'Weather', components: 40 }]; }
      async pushPage(dev, tpl, comps) { calls.sb.push(['push', dev, tpl, comps.length]); }
    },
    geocoder: {
      async search(q) { return [{ label: `${q} St, Cincinnati`, lat: 39.1, lon: -84.5 }]; },
      async reverse(lat, lon) { return { label: 'Reversed Rd, Cincinnati', lat, lon }; },
    },
    ...over,
  };
  return { deps, calls };
}

async function boot({ env = {}, deps: depOver = {}, fetch, clock = { t: MON_8AM }, preset } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eink-srv-'));
  const { deps, calls } = makeDeps(depOver);
  const q = quietLog();
  const osrmFetch = fetch ?? (async (url) => ({ ok: String(url).includes('/nearest/v1/driving/'), status: 200, json: async () => ({}) }));
  const app = createServer({
    dataDir, fetch: osrmFetch, deps, log: q, now: () => clock.t,
    env: { DRY_RUN: '1', OSRM_URL: 'http://osrm.test:5002/', TZ_NAME: 'America/New_York', ...env },
  });
  if (preset !== false) {
    await app.stores.saveConfig({ ...(await app.stores.loadConfig()), home: HOME, work: WORK, templateId: 1001, deviceName: 'Hall Weather Station' });
  }
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch_(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, json, text, headers: r.headers };
  };
  return { app, dataDir, base, calls, deps, q, clock, call, close: () => app.close() };
}
const fetch_ = globalThis.fetch;

// ---------------------------------------------------------------------------------------------

test('health reports ok and whether OSRM answers', async () => {
  const s = await boot();
  try {
    const h = await s.call('GET', '/api/health');
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.osrm, true);
    assert.equal(h.json.osrmUrl, 'http://osrm.test:5002');
  } finally { await s.close(); }
  const down = await boot({ fetch: async () => { throw new Error('ECONNREFUSED'); } });
  try {
    const h = await down.call('GET', '/api/health');
    assert.equal(h.json.ok, true);
    assert.equal(h.json.osrm, false);
  } finally { await down.close(); }
});

test('GET /api/config returns config + secret flags, never secret values', async () => {
  const s = await boot({ env: { OHGO_API_KEY: '' } });
  try {
    let c = await s.call('GET', '/api/config');
    assert.equal(c.status, 200);
    assert.equal(c.json.templateId, 1001);
    assert.deepEqual(c.json.secrets, { switchbot: false, switchbotAccount: null, switchbotExpiresAt: null, switchbotExpired: false, switchbotMethod: null, ohgo: false, tomtom: false });
    assert.equal(c.json.home.label, 'Home');

    const put = await s.call('PUT', '/api/secrets', { sbUserId: SECRET_USER, sbRefreshToken: `"${SECRET_TOKEN}"`, ohgoApiKey: SECRET_OHGO });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { secrets: { switchbot: true, switchbotAccount: null, switchbotExpiresAt: null, switchbotExpired: false, switchbotMethod: 'token', ohgo: true, tomtom: false } });

    c = await s.call('GET', '/api/config');
    assert.deepEqual(c.json.secrets, { switchbot: true, switchbotAccount: null, switchbotExpiresAt: null, switchbotExpired: false, switchbotMethod: 'token', ohgo: true, tomtom: false });
    for (const secret of [SECRET_USER, SECRET_TOKEN, SECRET_OHGO]) {
      assert.ok(!c.text.includes(secret), 'config response leaked a secret');
      assert.ok(!put.text.includes(secret), 'secrets response leaked a secret');
    }
    const file = JSON.parse(await fs.readFile(path.join(s.dataDir, 'secrets.json'), 'utf8'));
    assert.equal(file.sbUserId, SECRET_USER);
    assert.equal(file.sbRefreshToken, SECRET_TOKEN);        // surrounding quotes stripped
    assert.equal(file.ohgoApiKey, SECRET_OHGO);
    const cfgFile = await fs.readFile(path.join(s.dataDir, 'config.json'), 'utf8');
    assert.ok(!cfgFile.includes('SECRET'));

    // empty fields leave existing values alone; wrong types are rejected
    await s.call('PUT', '/api/secrets', { sbUserId: '   ' });
    assert.equal(JSON.parse(await fs.readFile(path.join(s.dataDir, 'secrets.json'), 'utf8')).sbUserId, SECRET_USER);
    assert.equal((await s.call('PUT', '/api/secrets', { sbUserId: 42 })).status, 400);
    // null clears
    const cleared = await s.call('PUT', '/api/secrets', { ohgoApiKey: null });
    assert.equal(cleared.json.secrets.ohgo, false);
  } finally { await s.close(); }
});

test('OHGO key may come from the environment', async () => {
  const s = await boot({ env: { OHGO_API_KEY: 'from-env-key' } });
  try {
    assert.equal((await s.call('GET', '/api/config')).json.secrets.ohgo, true);
    await s.call('POST', '/api/run?direction=toWork');
    assert.equal(s.calls.apiKey, 'from-env-key');
  } finally { await s.close(); }
});

test('PUT /api/config validates and persists', async () => {
  const s = await boot({ preset: false });
  try {
    assert.equal((await s.call('PUT', '/api/config', { home: { lat: 'x', lon: 1 } })).status, 400);
    assert.equal((await s.call('PUT', '/api/config', { schedule: { everyMin: 0 } })).status, 400);
    assert.equal((await s.call('PUT', '/api/config', { enabled: 'maybe' })).status, 400);
    const r = await s.call('PUT', '/api/config', {
      home: HOME, work: WORK, templateId: 1004, deviceName: 'Kitchen', enabled: false,
      schedule: { days: ['Mon', 'Tue'], start: '06:00', end: '20:00', switchToHome: '13:00', everyMin: 10 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.templateId, 1004);
    const saved = JSON.parse(await fs.readFile(path.join(s.dataDir, 'config.json'), 'utf8'));
    assert.equal(saved.deviceName, 'Kitchen');
    assert.deepEqual(saved.schedule, { days: ['Mon', 'Tue'], start: '06:00', end: '20:00', switchToHome: '13:00', everyMin: 10 });
    assert.equal(saved.home.lon, -84.5378);
    assert.equal((await s.call('GET', '/api/config')).json.enabled, false);
  } finally { await s.close(); }
});

test('writes must be JSON, same-origin, and reasonably small', async () => {
  const s = await boot();
  try {
    const r1 = await fetch_(s.base + '/api/config', { method: 'PUT', headers: { 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(r1.status, 415);
    const r2 = await s.call('PUT', '/api/config', { enabled: false }, { origin: 'https://evil.example' });
    assert.equal(r2.status, 403);
    const r3 = await s.call('POST', '/api/run?direction=toWork', undefined, { origin: 'https://evil.example' });
    assert.equal(r3.status, 403);
    const r4 = await s.call('PUT', '/api/config', { enabled: false }, { origin: s.base });
    assert.equal(r4.status, 200);
    const r5 = await fetch_(s.base + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{' });
    assert.equal(r5.status, 400);
    const r6 = await fetch_(s.base + '/api/config', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceName: 'x'.repeat(100_000) }) });
    assert.equal(r6.status, 413);
    assert.equal((await s.call('GET', '/api/nope')).status, 404);
  } finally { await s.close(); }
});

test('geocode and reverse go through the geocoder', async () => {
  const s = await boot();
  try {
    const g = await s.call('GET', '/api/geocode?q=' + encodeURIComponent('1301 Western'));
    assert.deepEqual(g.json.results, [{ label: '1301 Western St, Cincinnati', lat: 39.1, lon: -84.5 }]);
    assert.deepEqual((await s.call('GET', '/api/geocode?q=ab')).json.results, []);
    const r = await s.call('GET', '/api/reverse?lat=39.1&lon=-84.5');
    assert.deepEqual(r.json, { label: 'Reversed Rd, Cincinnati', lat: 39.1, lon: -84.5 });
    assert.equal((await s.call('GET', '/api/reverse?lat=abc&lon=1')).status, 400);
  } finally { await s.close(); }
  const failing = await boot({ deps: { geocoder: { search: async () => { throw new Error('Nominatim answered 503'); } } } });
  try {
    const g = await failing.call('GET', '/api/geocode?q=somewhere');
    assert.equal(g.status, 502);
    assert.match(g.json.error, /503/);
  } finally { await failing.close(); }
});

test('switchbot devices and pages', async () => {
  const s = await boot();
  try {
    const d = await s.call('GET', '/api/switchbot/devices');
    assert.deepEqual(d.json.devices.map(x => x.name), ['Hall Weather Station', 'Kitchen']);
    assert.equal(d.json.selected, 'Hall Weather Station');
    const p = await s.call('GET', '/api/switchbot/pages');
    assert.equal(p.json.device, 'DEV1');
    assert.equal(p.json.templateId, 1001);
    assert.deepEqual(p.json.pages.map(x => x.id), [1001, 1003]);
    const p2 = await s.call('GET', '/api/switchbot/pages?device=DEV2');
    assert.equal(p2.json.device, 'DEV2');
    assert.deepEqual(s.calls.sb.filter(x => x[0] === 'pages').map(x => x[1]), ['DEV1', 'DEV2']);
    assert.equal(typeof s.calls.sbOpts.secrets.get, 'function');   // SwitchBot gets the secrets store
    assert.equal(typeof s.calls.sbOpts.secrets.set, 'function');
  } finally { await s.close(); }
  const bad = await boot({ deps: { SwitchBot: class { async devices() { throw new Error(`boom ${SECRET_TOKEN}`); } } } });
  try {
    await bad.call('PUT', '/api/secrets', { sbRefreshToken: SECRET_TOKEN, sbUserId: SECRET_USER });
    const d = await bad.call('GET', '/api/switchbot/devices');
    assert.equal(d.status, 502);
    assert.ok(!d.text.includes(SECRET_TOKEN));
  } finally { await bad.close(); }
});

test('preview computes live without pushing or saving a run', async () => {
  const s = await boot({ env: { DRY_RUN: '0', OHGO_API_KEY: 'k' } });
  try {
    const p = await s.call('GET', '/api/preview?direction=toWork');
    assert.equal(p.status, 200);
    assert.match(p.json.svg, /^<svg/);
    assert.equal(p.json.board.title, 'To work');
    assert.equal(p.json.board.best.via, 'Reading Rd');
    assert.equal(p.json.board.alts.length, 1);
    assert.equal(p.json.board.alert, null);
    assert.equal(p.json.components, 3);
    assert.ok(p.json.bytes > 50);
    assert.equal(p.json.matched, 1);
    assert.equal(p.json.geometry.best.length, 3);
    assert.equal(p.json.geometry.level.length, 2);
    assert.equal(p.json.geometry.alts.length, 1);
    assert.equal(s.calls.sb.length, 0, 'preview must not touch SwitchBot');
    assert.equal((await s.call('GET', '/api/status')).json.lastRun, null);
    // direction decides the endpoints
    await s.call('GET', '/api/preview?direction=toHome');
    const [toWorkArgs, toHomeArgs] = s.calls.planArgs;
    assert.equal(toWorkArgs.from.label, 'Home');
    assert.equal(toHomeArgs.from.label, 'Work');
    assert.equal(toHomeArgs.direction, 'toHome');
    assert.equal((await s.call('GET', '/api/preview?direction=sideways')).status, 400);
  } finally { await s.close(); }
});

test('preview without Home/Work is a clear 400', async () => {
  const s = await boot({ preset: false });
  try {
    const p = await s.call('GET', '/api/preview?direction=toWork');
    assert.equal(p.status, 400);
    assert.match(p.json.error, /Home and Work/);
  } finally { await s.close(); }
});

test('a DRY_RUN cycle computes, records state, and never calls SwitchBot', async () => {
  const s = await boot({ env: { DRY_RUN: '1', OHGO_API_KEY: 'k' } });
  try {
    const r = await s.call('POST', '/api/run?direction=auto');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const run = r.json.lastRun;
    assert.equal(run.direction, 'toWork');                 // 08:00 is before 12:00
    assert.equal(run.best.id, 'r0');
    assert.equal(run.matched, 1);
    assert.equal(run.components, 3);
    assert.equal(run.pushed, false);
    assert.equal(run.skipped, 'dry-run');
    assert.equal(run.error, null);
    assert.equal(s.calls.sb.length, 0);

    const st = await s.call('GET', '/api/status');
    assert.equal(st.json.lastRun.skipped, 'dry-run');
    assert.equal(st.json.dryRun, true);
    assert.ok(st.json.nextRun);
    const saved = JSON.parse(await fs.readFile(path.join(s.dataDir, 'state.json'), 'utf8'));
    assert.equal(saved.lastBestId, 'r0');
    assert.equal(saved.lastRun.direction, 'toWork');
    assert.equal(saved.lastPushAt, 0);

    // the second cycle receives the previous best id
    await s.call('POST', '/api/run?direction=toWork');
    assert.equal(s.calls.planArgs[0].prevBestId, null);
    assert.equal(s.calls.planArgs[1].prevBestId, 'r0');
    // ...but not across directions
    await s.call('POST', '/api/run?direction=toHome');
    assert.equal(s.calls.planArgs[2].prevBestId, null);
    // one concise log line per cycle, no secrets
    const cycleLines = s.q.lines.filter(l => l.includes('[cycle]'));
    assert.equal(cycleLines.length, 3);
    assert.match(cycleLines[0], /best=r0 "Reading Rd" 17min/);
  } finally { await s.close(); }
});

test('auto direction switches at switchToHome', async () => {
  const clock = { t: Date.parse('2026-10-12T17:30:00Z') };   // 13:30 EDT
  const s = await boot({ clock });
  try {
    const r = await s.call('POST', '/api/run?direction=auto');
    assert.equal(r.json.lastRun.direction, 'toHome');
  } finally { await s.close(); }
});

test('live cycle pushes, then skips unchanged (ignoring the Updated stamp), forces on manual run, keeps alive after 30 min', async () => {
  const clock = { t: MON_8AM };
  const s = await boot({ env: { DRY_RUN: '0' }, clock });
  try {
    const first = await s.call('POST', '/api/run?direction=auto');
    assert.equal(first.json.lastRun.pushed, true);
    assert.deepEqual(s.calls.sb.filter(c => c[0] === 'push'), [['push', 'DEV1', 1001, 3]]);
    assert.deepEqual(s.calls.sb[0], ['deviceId', 'Hall Weather Station']);

    // scheduled tick 5 minutes later: the Updated text differs but nothing else does -> skipped
    clock.t += 5 * 60_000;
    const second = await s.app.tick();
    assert.equal(second.source, 'schedule');
    assert.equal(second.pushed, false);
    assert.equal(second.skipped, 'unchanged');
    assert.equal(s.calls.sb.filter(c => c[0] === 'push').length, 1);

    // a manual run always forces a push
    clock.t += 60_000;
    assert.equal((await s.call('POST', '/api/run')).json.lastRun.pushed, true);
    assert.equal(s.calls.sb.filter(c => c[0] === 'push').length, 2);

    // 31 minutes later the keep-alive push happens even though nothing changed
    clock.t += 31 * 60_000;
    const third = await s.app.tick();
    assert.equal(third.pushed, true);
    assert.equal(s.calls.sb.filter(c => c[0] === 'push').length, 3);
  } finally { await s.close(); }
});

test('changed content is pushed even within the keep-alive window', async () => {
  const clock = { t: MON_8AM };
  let minutes = 17;
  const s = await boot({
    env: { DRY_RUN: '0' }, clock,
    deps: {
      plan(args) { return { title: 'To work', best: { id: 'r0', via: 'X', min: minutes, delayMin: 0 }, alts: [], route: { coords: [], level: [], roads: [] }, altCoords: [], from: args.from, to: args.to, alert: null, updated: 'Updated ' + clock.t }; },
      build(board) { return [{ id: '770001', type: 'text', name: '', css: '{}', extra: JSON.stringify({ content: { text: `${board.best.min} min` } }) },
        { id: '770002', type: 'text', name: '', css: '{}', extra: JSON.stringify({ content: { text: board.updated } }) }]; },
    },
  });
  try {
    await s.call('POST', '/api/run');
    clock.t += 5 * 60_000;
    assert.equal((await s.app.tick()).skipped, 'unchanged');
    minutes = 22;
    clock.t += 5 * 60_000;
    const run = await s.app.tick();
    assert.equal(run.pushed, true);
    assert.equal(s.calls.sb.filter(c => c[0] === 'push').length, 2);
  } finally { await s.close(); }
});

test('hashComponents ignores only the Updated text', () => {
  const t = (id, text) => ({ id, type: 'text', extra: JSON.stringify({ content: { text } }) });
  const a = [t('1', '17 min'), t('2', 'Updated 7:42 AM')];
  const b = [t('1', '17 min'), t('2', 'Updated 7:47 AM')];
  const c = [t('1', '18 min'), t('2', 'Updated 7:42 AM')];
  assert.equal(hashComponents(a, 1001), hashComponents(b, 1001));
  assert.notEqual(hashComponents(a, 1001), hashComponents(c, 1001));
  assert.notEqual(hashComponents(a, 1001), hashComponents(a, 1004));
});

test('errors are recorded in lastRun and never crash the server', async () => {
  let fail = true;
  const s = await boot({
    env: { DRY_RUN: '0' },
    deps: { async getRoutes(from, to) { if (fail) throw new Error('OSRM exploded'); return makeDeps().deps.getRoutes(from, to); } },
  });
  try {
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.lastRun.error, 'OSRM exploded');
    assert.equal(r.json.lastRun.pushed, false);
    const st = await s.call('GET', '/api/status');
    assert.equal(st.json.lastRun.error, 'OSRM exploded');
    assert.equal(s.calls.sb.length, 0);
    assert.ok(s.q.lines.some(l => l.includes('ERROR: OSRM exploded')));
    // the process keeps serving and the next cycle recovers
    fail = false;
    const ok = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.lastRun.pushed, true);
  } finally { await s.close(); }
});

test('a SwitchBot failure is recorded, secrets are scrubbed, and the board is retried next time', async () => {
  let fail = true;
  const s = await boot({
    env: { DRY_RUN: '0' },
    deps: { SwitchBot: class { async deviceId() { return 'D'; } async pushPage() { if (fail) throw new Error(`token refresh failed for ${SECRET_TOKEN}`); } } },
  });
  try {
    await s.call('PUT', '/api/secrets', { sbRefreshToken: SECRET_TOKEN, sbUserId: SECRET_USER });
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.json.ok, false);
    assert.match(r.json.lastRun.error, /token refresh failed for \*\*\*/);
    assert.ok(!r.text.includes(SECRET_TOKEN));
    assert.ok(!s.q.lines.join('\n').includes(SECRET_TOKEN));
    fail = false;
    s.clock.t += 5 * 60_000;
    const retry = await s.app.tick();
    assert.equal(retry.pushed, true, 'failed push must not be recorded as the last hash');
  } finally { await s.close(); }
});

test('a throwing builder is an error in lastRun, not a crash', async () => {
  const s = await boot({ env: { DRY_RUN: '0' }, deps: { build: () => { throw new Error('build blew up'); } } });
  try {
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.status, 200);
    assert.match(r.json.lastRun.error, /build blew up/);
    assert.equal(s.calls.sb.length, 0);
  } finally { await s.close(); }
});

test('default SwitchBot (dynamic import) reports a clear error when not connected', async () => {
  const s = await boot({ env: { DRY_RUN: '0' }, deps: { SwitchBot: undefined } });
  try {
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.json.ok, false);
    assert.match(r.json.lastRun.error, /SwitchBot is not connected yet/);
    const d = await s.call('GET', '/api/switchbot/devices');
    assert.equal(d.status, 502);
  } finally { await s.close(); }
});

test('cycle without Home/Work records the error', async () => {
  const s = await boot({ preset: false });
  try {
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.json.ok, false);
    assert.match(r.json.lastRun.error, /Home and Work/);
  } finally { await s.close(); }
});

test('OHGO failure or missing key degrades to free-flow with warnings, and the board still draws', async () => {
  const s = await boot({ env: { OHGO_API_KEY: 'k' }, deps: { fetchTraffic: async () => { throw new Error('OHGO 401'); } } });
  try {
    const r = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(r.json.ok, true);
    assert.equal(r.json.lastRun.error, null);
    assert.match(r.json.lastRun.warnings[0], /OHGO traffic unavailable \(OHGO 401\)/);
    assert.equal(r.json.lastRun.components, 3);
  } finally { await s.close(); }
  const nokey = await boot({ env: { OHGO_API_KEY: '' } });
  try {
    const r = await nokey.call('POST', '/api/run?direction=toWork');
    assert.match(r.json.lastRun.warnings[0], /No OHGO API key/);
    assert.equal(nokey.calls.fetchTraffic, 0);
    const p = await nokey.call('GET', '/api/preview?direction=toWork');
    assert.equal(p.json.warnings.length, 1);
  } finally { await nokey.close(); }
});

test('concurrent manual runs: the second gets 409', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const s = await boot({ deps: { async getRoutes(from, to) { await gate; return makeDeps().deps.getRoutes(from, to); } } });
  try {
    const first = s.call('POST', '/api/run?direction=toWork');
    await new Promise(r => setTimeout(r, 50));
    const second = await s.call('POST', '/api/run?direction=toWork');
    assert.equal(second.status, 409);
    assert.equal((await s.call('GET', '/api/status')).json.running, true);
    release();
    assert.equal((await first).json.ok, true);
  } finally { release(); await s.close(); }
});

test('scheduler tick respects enabled, days, window and interval', async () => {
  const clock = { t: MON_8AM };
  const s = await boot({ clock });
  try {
    assert.ok(await s.app.tick(), 'Monday 08:00 inside 05:30-21:00 runs');
    assert.equal(await s.app.tick(), null, 'too soon after the last cycle');
    clock.t += 4 * 60_000;
    assert.equal(await s.app.tick(), null, '4 min < everyMin');
    clock.t += 60_000;
    assert.ok(await s.app.tick(), '5 min later runs again');

    clock.t = Date.parse('2026-10-12T22:00:00Z');                 // 18:00 Monday: inside window
    assert.ok(await s.app.tick());
    clock.t = Date.parse('2026-10-13T02:00:00Z');                 // 22:00 Monday: after end
    assert.equal(await s.app.tick(), null);
    clock.t = Date.parse('2026-10-11T14:00:00Z');                 // Sunday 10:00
    assert.equal(await s.app.tick(), null);
    clock.t = Date.parse('2026-10-12T08:00:00Z');                 // 04:00 Monday: before start
    assert.equal(await s.app.tick(), null);

    clock.t = MON_8AM + 86_400_000;
    await s.call('PUT', '/api/config', { enabled: false });
    assert.equal(await s.app.tick(), null, 'disabled');
    await s.call('PUT', '/api/config', { enabled: true });
    assert.ok(await s.app.tick());
  } finally { await s.close(); }
});

test('scheduler tick swallows unexpected failures', async () => {
  const s = await boot({ deps: { applyTraffic() { throw new Error('traffic matcher bug'); } } });
  try {
    const run = await s.app.tick();
    assert.match(run.error, /traffic matcher bug/);
    assert.equal(s.app.server.listening, true);
  } finally { await s.close(); }
});

test('time helpers: window, auto direction, next run', () => {
  const cfg = { enabled: true, tz: 'America/New_York', home: HOME, work: WORK,
    schedule: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '05:30', end: '21:00', switchToHome: '12:00', everyMin: 5 } };
  assert.deepEqual(localParts(MON_8AM, cfg.tz), { day: 'Mon', minutes: 480 });
  assert.equal(inWindow(cfg, MON_8AM), true);
  assert.equal(inWindow(cfg, Date.parse('2026-10-13T01:00:00Z')), false);   // Mon 21:00 EDT: end is exclusive
  assert.equal(autoDirection(cfg, MON_8AM), 'toWork');
  assert.equal(autoDirection(cfg, MON_8AM + 5 * 3600_000), 'toHome');
  // just ran at 08:00: next is the first whole minute at/after 08:00 + 5 min - 10 s tolerance
  assert.equal(nextRunAt(cfg, MON_8AM, MON_8AM), MON_8AM + 5 * 60_000);
  assert.equal(nextRunAt(cfg, 0, MON_8AM), MON_8AM);            // never ran: as soon as possible
  // Friday evening -> next Monday 05:30
  const fri = Date.parse('2026-10-17T01:30:00Z');                           // Fri 21:30 EDT (Oct 16)
  assert.equal(new Date(nextRunAt(cfg, 0, fri)).toISOString(), '2026-10-19T09:30:00.000Z');
  assert.equal(nextRunAt({ ...cfg, enabled: false }, 0, fri), null);
  assert.equal(nextRunAt({ ...cfg, home: null }, 0, fri), null);
});

test('static files and traversal protection', async () => {
  const s = await boot();
  try {
    const idx = await s.call('GET', '/');
    assert.equal(idx.status, 200);
    assert.match(idx.headers.get('content-type'), /text\/html/);
    assert.match(idx.text, /<title>/);
    assert.match(idx.headers.get('content-security-policy'), /default-src 'self'/);
    const js = await s.call('GET', '/app.js');
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
    const css = await s.call('GET', '/style.css');
    assert.match(css.headers.get('content-type'), /text\/css/);
    assert.equal((await s.call('GET', '/missing.txt')).status, 404);
    // raw request so the client does not normalise the path
    const raw = await new Promise((resolve) => {
      import('node:net').then(({ default: net }) => {
        const port = new URL(s.base).port;
        const sock = net.connect(port, '127.0.0.1', () => sock.write('GET /../package.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
        let buf = ''; sock.on('data', d => { buf += d; }); sock.on('close', () => resolve(buf));
      });
    });
    assert.match(raw, /^HTTP\/1\.1 (403|404)/);
    assert.ok(!raw.includes('"eink-commute"'));
    const enc = await s.call('GET', '/%2e%2e/package.json');
    assert.ok([403, 404].includes(enc.status));
    assert.ok(!enc.text.includes('"name"'));
  } finally { await s.close(); }
});

test('end to end with the real routing/traffic/plan/board/preview modules on the recorded fixtures', async () => {
  const fx = (n) => fs.readFile(new URL(`./fixtures/${n}`, import.meta.url), 'utf8').then(JSON.parse);
  const osrm = await fx('osrm-cincinnati-mason.json');
  const delays = await fx('ohgo-sample.json');
  const incidents = await fx('ohgo-incidents-sample.json');
  const seen = [];
  const fetch = async (url, init) => {
    url = String(url); seen.push(url);
    const json = url.includes('/route/v1/') ? osrm : url.includes('travel-delays') ? delays : url.includes('incidents') ? incidents : {};
    return { ok: true, status: 200, json: async () => json };
  };
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eink-e2e-'));
  const q = quietLog();
  const app = createServer({ dataDir, fetch, log: q, now: () => MON_8AM, env: { DRY_RUN: '1', OSRM_URL: 'http://osrm.test:5002', OHGO_API_KEY: 'k' } });
  await app.stores.saveConfig({ ...(await app.stores.loadConfig()), home: { label: 'Home', lat: 39.11, lon: -84.5378 }, work: WORK });
  const port = await app.listen(0);
  try {
    const p = await fetch_(`http://127.0.0.1:${port}/api/preview?direction=toWork`).then(r => r.json());
    assert.match(p.svg, /^<svg/);
    assert.ok(p.components > 10 && p.components <= 90, `components ${p.components}`);
    assert.ok(p.bytes < 30000);
    assert.ok(p.board.best.min > 5);
    assert.ok(p.geometry.best.length > 10);
    assert.equal(p.geometry.level.length, p.geometry.best.length - 1);
    assert.ok(seen.some(u => u.includes('osrm.test:5002/route/v1/driving/')));
    const run = await fetch_(`http://127.0.0.1:${port}/api/run?direction=toWork`, { method: 'POST' }).then(r => r.json());
    assert.equal(run.ok, true, run.lastRun.error);
    assert.equal(run.lastRun.skipped, 'dry-run');
  } finally { await app.close(); }
});
