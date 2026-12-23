// Request checks, first-run safety and file handling.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, hostAllowed } from '../src/server.js';
import { loadConfig, saveConfig, createSecretsStore } from '../src/config.js';
import { fetchTraffic } from '../src/traffic.js';

const quiet = { log() {}, info() {}, warn() {}, error() {} };
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'safety-'));

async function start({ env = {}, deps = {}, log = quiet, fetch = async () => { throw new Error('no network'); } } = {}) {
  const app = createServer({ dataDir: await tmp(), deps, log, fetch, env: { DRY_RUN: '1', ...env } });
  const port = await app.listen(0);
  // node:http, because fetch() does not let a test choose the Host header
  const call = (method, p, { host = `127.0.0.1:${port}`, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    r.on('error', reject); r.end(body);
  });
  return { app, call };
}

test('only local names, IP addresses and ALLOWED_HOSTS are answered', async () => {
  for (const h of ['localhost:8095', '127.0.0.1:8095', '[::1]:8095', '192.0.2.7']) assert.ok(hostAllowed(h), h);
  for (const h of ['attacker.example:8095', 'localhost.attacker.example', '', undefined]) assert.ok(!hostAllowed(h), String(h));
  assert.ok(hostAllowed('board.example:8095', 'other, Board.Example'));
  const s = await start();
  try {
    assert.equal((await s.call('GET', '/api/config', { host: 'attacker.example' })).status, 403);
    assert.equal((await s.call('GET', '/api/config')).status, 200);
  } finally { await s.app.close(); }
});

test('only a QR token issued by this server can be polled', async () => {
  let polled = 0;
  const s = await start({ deps: { startScanLogin: async () => ({ qrToken: 'MINE' }), pollScanLogin: async () => { polled++; return { status: 'waiting' }; } } });
  try {
    assert.equal((await s.call('GET', '/api/switchbot/login?qrToken=OTHER')).status, 403);
    assert.equal(polled, 0);
    await s.call('POST', '/api/switchbot/login');
    assert.equal((await s.call('GET', '/api/switchbot/login?qrToken=MINE')).status, 200);
    assert.equal(polled, 1);
  } finally { await s.app.close(); }
});

test('bad requests get 4xx and error logs carry no query string', async () => {
  const lines = [];
  const s = await start({ log: { ...quiet, error: (m) => lines.push(m) }, deps: { geocoder: { search: async () => { throw new Error('down'); } } } });
  try {
    assert.equal((await s.call('PUT', '/api/secrets', { body: 'null' })).status, 400);
    assert.equal((await s.call('GET', '/api/reverse')).status, 400);
    assert.equal((await s.call('GET', '/%zz')).status, 400);
    assert.equal((await s.call('GET', '/api/geocode?q=private-street')).status, 502);
    assert.ok(lines.length && !lines.join(' ').includes('private-street'));
  } finally { await s.app.close(); }
});

test('nothing is sent to the display until a page has been chosen', async () => {
  const sent = [];
  const s = await start({ env: { DRY_RUN: '0' }, deps: {
    getRoutes: async () => [{ id: 'r0', coords: [[-84.5, 39.1], [-84.4, 39.2]], baseSec: 600, meters: 14000, roads: [], via: 'X' }],
    SwitchBot: class { async deviceId() { sent.push('device'); } async pushPage() { sent.push('push'); } },
  } });
  try {
    await s.app.stores.saveConfig({ ...(await s.app.stores.loadConfig()), home: { label: 'Home', lat: 39.1, lon: -84.5 }, work: { label: 'Work', lat: 39.2, lon: -84.4 } });
    const run = await s.app.runCycle({ direction: 'toWork' });
    assert.match(run.error, /No page chosen/);
    assert.deepEqual(sent, []);
  } finally { await s.app.close(); }
});

test('TZ_NAME still applies once config.json exists; a byte order mark is accepted', async () => {
  const dir = await tmp();
  await saveConfig(dir, await loadConfig(dir, {}));
  assert.equal((await loadConfig(dir, { TZ_NAME: 'America/Chicago' })).tz, 'America/Chicago');
  assert.equal((await loadConfig(dir, { TZ_NAME: 'not/a-zone' })).tz, 'America/New_York');
  await fs.writeFile(path.join(dir, 'config.json'), '\uFEFF{"templateId":5}');
  assert.equal((await loadConfig(dir, {})).templateId, 5);
});

test('an unreadable secrets file is not overwritten', async () => {
  const dir = await tmp(), file = path.join(dir, 'secrets.json');
  await fs.writeFile(file, '{ typo');
  await assert.rejects(createSecretsStore(dir).set({ ohgoApiKey: 'k' }), /cannot be read/);
  assert.equal(await fs.readFile(file, 'utf8'), '{ typo');
});

test('the OHGO region can be chosen and the key never follows a link to another host', async () => {
  const seen = [];
  const fetch = async (url) => {
    seen.push(String(url));
    return { ok: true, status: 200, json: async () => ({ results: [], links: [{ rel: 'next-page', href: 'https://elsewhere.example/x' }] }) };
  };
  await fetchTraffic({ apiKey: 'k', fetch, region: 'cincinnati' });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((u) => u.startsWith('https://publicapi.ohgo.com/') && u.endsWith('region=cincinnati')));
});
