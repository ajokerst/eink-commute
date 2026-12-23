// UI smoke test: the server serves the page, its key elements exist, and the vendored QR library is available.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const quiet = { log() {}, info() {}, warn() {}, error() {} };

async function start() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ui-smoke-'));
  const app = createServer({ dataDir, fetch: async () => { throw new Error('no network in the UI smoke test'); }, log: quiet, env: { DRY_RUN: '1' } });
  const port = await app.listen(0, '127.0.0.1');
  return { app, base: `http://127.0.0.1:${port}` };
}

const IDS = [
  'setup', 'setup-list', 'setup-count', 'allset-note',
  'preview', 'paper', 'best-min', 'best-via', 'alts', 'btn-refresh', 'btn-push', 'msg-preview',
  'prefs', 'stage', 'view-menu', 'panel-commute', 'panel-switchbot', 'panel-ohgo', 'panel-schedule', 'panel-device',
  'dot-osrm', 'dot-sb', 'dot-ohgo',
  'q-home', 'q-work', 'lbl-home', 'lbl-work', 'map', 'save-places',
  'sb-connect', 'qr-box', 'qr-state', 'qr-time', 'sb-retry', 'sb-disconnect', 'sb-adv', 'sb-user', 'sb-token', 'save-sb',
  'ohgo-key', 'save-ohgo', 'sch-enabled', 'days', 'sch-start', 'sch-end', 'sch-switch', 'sch-every', 'save-schedule',
  'sel-device', 'page-list', 'save-device', 'st-last', 'st-result', 'st-next',
];

test('index.html has the key elements, CSP-safe script tags and the QR library', async () => {
  const { app, base } = await start();
  try {
    const r = await fetch(base + '/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self' https:\/\/unpkg\.com/);
    const html = await r.text();

    for (const id of IDS) assert.ok(html.includes(`id="${id}"`), `missing element #${id}`);
    for (const key of ['commute', 'switchbot', 'ohgo', 'schedule', 'device']) assert.ok(html.includes(`data-open="${key}"`), `missing settings row ${key}`);

    // no inline scripts (CSP), the QR library loads before app.js
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map(m => m[1]);
    assert.ok(scripts.length >= 3);
    for (const s of scripts) assert.match(s, /\bsrc=/, 'inline <script> is blocked by the CSP');
    assert.ok(html.indexOf('vendor/qrcode.js') > 0 && html.indexOf('vendor/qrcode.js') < html.indexOf('src="app.js"'));
    assert.match(html, /<details[^>]*id="sb-adv"/);
    assert.ok(!/google(apis|fonts)/i.test(html), 'only unpkg is allowed as an external host');

    const qr = await fetch(base + '/vendor/qrcode.js');
    assert.equal(qr.status, 200);
    assert.match(qr.headers.get('content-type'), /javascript/);
    const qrText = await qr.text();
    assert.match(qrText, /var qrcode\s*=/);
    assert.match(qrText, /createSvgTag/);

    for (const f of ['/app.js', '/style.css']) assert.equal((await fetch(base + f)).status, 200, f);
  } finally { await app.close(); }
});

test('app.js only references element ids that exist in index.html', async () => {
  const html = await fs.readFile(path.join(PUBLIC, 'index.html'), 'utf8');
  const js = await fs.readFile(path.join(PUBLIC, 'app.js'), 'utf8');
  const used = new Set([...js.matchAll(/\$\('([\w-]+)'\)/g)].map(m => m[1]));
  assert.ok(used.size > 40);
  for (const id of used) assert.ok(html.includes(`id="${id}"`), `app.js uses #${id} but index.html has no such id`);
  // dynamic ids: lbl-/q-/res-/chosen-/pk-<kind>, dot-<name>(-s), panel-<key>, sb-<view>
  for (const kind of ['home', 'work']) for (const pre of ['lbl', 'q', 'res', 'chosen', 'pk']) assert.ok(html.includes(`id="${pre}-${kind}"`), `${pre}-${kind}`);
  for (const v of ['idle', 'qr', 'fail', 'done']) assert.ok(html.includes(`id="sb-${v}"`), `sb-${v}`);
  for (const d of ['osrm', 'sb', 'ohgo']) assert.ok(html.includes(`id="dot-${d}-s"`), `dot-${d}-s`);
});

test('the settings API the UI relies on answers', async () => {
  const { app, base } = await start();
  try {
    const cfg = await (await fetch(base + '/api/config')).json();
    assert.equal(cfg.secrets.switchbot, false);
    assert.equal(cfg.secrets.switchbotAccount, null);
    const st = await (await fetch(base + '/api/status')).json();
    assert.ok('nextRun' in st && 'lastRun' in st);
  } finally { await app.close(); }
});
