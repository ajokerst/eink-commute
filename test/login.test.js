// QR sign-in: start -> waiting -> scanned -> confirmed -> tokens saved + device/page auto-picked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/server.js';

const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const acct = (body) => json({ statusCode: 100, message: 'success', body });

function fakeSwitchBot(pages, refreshToken = '') {
  let polls = 0;
  const seen = [];
  const fetch = async (url, opts = {}) => {
    url = String(url); seen.push({ url, opts });
    if (url.endsWith('/scanlogin/qrcode')) {
      assert.deepEqual(JSON.parse(opts.body), { serviceID: 'weather_station' });
      return acct({ qrToken: 'QT', qrContent: 'https://www.switch-bot.com?v=1&qr=QT', expiresIn: 120, pollInterval: 2 });
    }
    if (url.includes('/scanlogin/status?qrToken=QT')) {
      polls += 1;
      return acct(polls === 1 ? { status: 1, pollInterval: 2 } : polls === 2 ? { status: 2 } : { status: 3, authCode: 'AC' });
    }
    if (url.endsWith('/scanlogin/token')) {
      assert.deepEqual(JSON.parse(opts.body), { authCode: 'AC', serviceID: 'weather_station' });
      return acct({ accessToken: 'AT', refreshToken, refreshExpiresIn: 0, tokenType: 'Bearer', expiresIn: 604800 });
    }
    if (url.endsWith('/user/userinfo')) {
      assert.equal(opts.headers.authorization, 'Bearer AT');
      return acct({ userID: 'U1', email: 'me@example.com', botRegion: 'us' });
    }
    if (url.endsWith('getDeviceList')) return json({ resultCode: 100, data: [
      { deviceID: 'DEV', deviceName: 'Hall Weather Station', deviceType: 'W1070000', isShare: false }] });
    if (url.endsWith('/templates/list')) return json({ resultCode: 100, data: { items: pages } });
    if (url.includes('/nearest/')) return json({ code: 'Ok' });
    throw new Error('unmocked ' + url);
  };
  return { fetch, seen };
}

async function start(pages, cfg, refreshToken = '') {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'login-'));
  if (cfg) await fs.writeFile(path.join(dataDir, 'config.json'), JSON.stringify(cfg));
  const sb = fakeSwitchBot(pages, refreshToken);
  const app = createServer({ dataDir, fetch: sb.fetch, log: { info() {}, warn() {}, error() {}, log() {} }, env: { DRY_RUN: '1' } });
  const srv = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${(srv?.address?.() ?? app.server.address()).port}`;
  const call = async (method, p) => {
    const r = await globalThis.fetch(base + p, { method, headers: { 'content-type': 'application/json', origin: base } });
    return [r.status, await r.json()];
  };
  return { app, call, dataDir, sb };
}

test('QR sign-in saves tokens, never exposes them, and auto-picks device + Traffic page', async () => {
  const { app, call, dataDir } = await start([
    { templateId: 1002, name: 'Weather', components: [1] },
    { templateId: 1001, name: 'Traffic', components: [] },
  ], { templateId: 9999 });
  try {
    const [s0, qr] = await call('POST', '/api/switchbot/login');
    assert.equal(s0, 200);
    assert.equal(qr.qrToken, 'QT');
    assert.match(qr.qrContent, /^https:\/\/www\.switch-bot\.com/);

    assert.equal((await call('GET', '/api/switchbot/login?qrToken=QT'))[1].status, 'waiting');
    assert.equal((await call('GET', '/api/switchbot/login?qrToken=QT'))[1].status, 'scanned');
    const [, done] = await call('GET', '/api/switchbot/login?qrToken=QT');
    assert.equal(done.status, 'connected');
    assert.equal(done.account, 'me@example.com');
    assert.equal(done.setup.device, 'Hall Weather Station');
    assert.equal(done.setup.templateId, 1001);          // saved 9999 doesn't exist -> picks "Traffic"
    assert.equal(done.setup.needsPage, false);

    const secrets = JSON.parse(await fs.readFile(path.join(dataDir, 'secrets.json'), 'utf8'));
    assert.equal(secrets.sbUserId, 'U1');
    assert.equal(secrets.sbAccessToken, 'AT');
    assert.ok(!secrets.sbRefreshToken);                      // real QR replies carry an empty refresh token
    assert.ok(done.expiresAt > Date.now() + 6.9 * 864e5);

    const [, cfg] = await call('GET', '/api/config');
    assert.equal(cfg.templateId, 1001);
    assert.equal(cfg.secrets.switchbot, true);
    assert.equal(cfg.secrets.switchbotAccount, 'me@example.com');
    assert.ok(cfg.secrets.switchbotExpiresAt > Date.now() + 6.9 * 864e5);
    assert.equal(cfg.secrets.switchbotExpired, false);
    assert.ok(!JSON.stringify(cfg).includes('RT') && !JSON.stringify(cfg).includes('"AT"'));

    const [, out] = await call('POST', '/api/switchbot/logout');
    assert.equal(out.secrets.switchbot, false);
  } finally { await app.close(); }
});

test('QR sign-in does not guess a page when none is clearly ours', async () => {
  const { app, call } = await start([
    { templateId: 1002, name: 'Weather', components: [1] },
    { templateId: 1005, name: 'Schedule', components: [1] },
  ]);
  try {
    await call('POST', '/api/switchbot/login');
    await call('GET', '/api/switchbot/login?qrToken=QT');
    await call('GET', '/api/switchbot/login?qrToken=QT');
    const [, done] = await call('GET', '/api/switchbot/login?qrToken=QT');
    assert.equal(done.status, 'connected');
    assert.equal(done.setup.needsPage, true);
    assert.equal(done.setup.templateId, null);
    assert.equal(done.setup.pages.length, 2);
  } finally { await app.close(); }
});

import { SwitchBot } from '../src/switchbot.js';
test('a QR login without refresh token is used until it ends, then fails with a rescan message', async () => {
  let store = { sbUserId: 'U1', sbRefreshToken: null, sbAccessToken: 'AT', sbAccessExpiresAt: Date.now() + 3600_000 };
  const secrets = { get: async () => store, set: async (p) => { store = { ...store, ...p }; } };
  const sb = new SwitchBot({ secrets, fetch: async () => { throw new Error('must not call the network'); } });
  assert.equal(await sb.token(), 'AT');
  store.sbAccessExpiresAt = Date.now() - 1000;
  await assert.rejects(sb.token(), /expired .*Scan a new code/);
});

test('a login with a refresh token still renews itself', async () => {
  const { app, call, dataDir } = await start([{ templateId: 1001, name: 'Traffic', components: [] }], null, 'RT');
  try {
    await call('POST', '/api/switchbot/login');
    for (let i = 0; i < 3; i++) await call('GET', '/api/switchbot/login?qrToken=QT');
    const secrets = JSON.parse(await fs.readFile(path.join(dataDir, 'secrets.json'), 'utf8'));
    assert.equal(secrets.sbRefreshToken, 'RT');
    const [, cfg] = await call('GET', '/api/config');
    assert.equal(cfg.secrets.switchbotExpiresAt, null);
  } finally { await app.close(); }
});
