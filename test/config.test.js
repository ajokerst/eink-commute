import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultConfig, loadConfig, saveConfig, loadState, saveState, createSecretsStore, mergeConfig, atomicWrite,
} from '../src/config.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'eink-cfg-'));

test('defaults match the contract when nothing is saved', async () => {
  const dir = path.join(await tmp(), 'does', 'not', 'exist');
  const cfg = await loadConfig(dir, {});
  assert.deepEqual(cfg, {
    home: null, work: null,
    schedule: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '05:30', end: '21:00', switchToHome: '12:00', everyMin: 5 },
    templateId: null, deviceName: '', tz: 'America/New_York', enabled: true,
  });
  const st = await loadState(dir);
  assert.equal(st.lastHash, null);
  assert.equal(st.lastRun, null);
  assert.deepEqual(await createSecretsStore(dir).get(), {});
});

test('TZ_NAME env sets the default time zone', () => {
  assert.equal(defaultConfig({ TZ_NAME: 'America/Chicago' }).tz, 'America/Chicago');
});

test('config round-trips, creating the directory and leaving no tmp files', async () => {
  const dir = path.join(await tmp(), 'nested', 'data');
  const cfg = mergeConfig(await loadConfig(dir, {}), { home: { label: 'Home', lat: 39.11, lon: -84.5378 }, enabled: false }, {});
  await saveConfig(dir, cfg);
  const back = await loadConfig(dir, {});
  assert.deepEqual(back, cfg);
  assert.equal(back.home.lat, 39.11);
  assert.equal(back.enabled, false);
  const files = await fs.readdir(dir);
  assert.deepEqual(files, ['config.json']);
});

test('atomic write: concurrent writes never leave a corrupt file or tmp leftovers', async () => {
  const dir = await tmp();
  const file = path.join(dir, 'x.json');
  await Promise.all(Array.from({ length: 25 }, (_, i) => atomicWrite(file, { i, pad: 'y'.repeat(5000) })));
  const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(typeof parsed.i, 'number');
  assert.deepEqual(await fs.readdir(dir), ['x.json']);
});

test('atomic write cleans its tmp file when the rename fails', async () => {
  const dir = await tmp();
  const target = path.join(dir, 'isdir');
  await fs.mkdir(target);                       // rename(file -> existing directory) fails
  await assert.rejects(atomicWrite(target, { a: 1 }));
  assert.deepEqual(await fs.readdir(dir), ['isdir']);
});

test('a corrupt config file falls back to defaults instead of crashing', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'config.json'), '{ nope');
  const cfg = await loadConfig(dir, {});
  assert.equal(cfg.templateId, null);
});

test('state round-trips', async () => {
  const dir = await tmp();
  await saveState(dir, { lastHash: 'abc', lastPushAt: 5, lastBestId: 'r1', lastRun: { ok: true } });
  const st = await loadState(dir);
  assert.equal(st.lastHash, 'abc');
  assert.equal(st.lastRun.ok, true);
});

test('secrets store: get/set merge, null deletes, file is private, concurrent sets are safe', async () => {
  const dir = await tmp();
  const s = createSecretsStore(dir);
  await s.set({ sbUserId: 'u1', sbRefreshToken: 'r1' });
  await Promise.all([s.set({ sbAccessToken: 'tok' }), s.set({ ohgoApiKey: 'key' })]);
  assert.deepEqual(await s.get(), { sbUserId: 'u1', sbRefreshToken: 'r1', sbAccessToken: 'tok', ohgoApiKey: 'key' });
  await s.set({ sbAccessToken: null, sbAccessExpiresAt: 0 });
  const got = await s.get();
  assert.equal('sbAccessToken' in got, false);
  assert.equal(got.sbAccessExpiresAt, 0);
  if (process.platform !== 'win32') {
    const mode = (await fs.stat(path.join(dir, 'secrets.json'))).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test('mergeConfig validates input', () => {
  const base = defaultConfig({});
  const bad = (patch) => assert.throws(() => mergeConfig(base, patch, {}), (e) => e.status === 400);
  bad(null);
  bad({ home: { lat: 'x', lon: 1 } });
  bad({ home: { lat: 95, lon: 0 } });
  bad({ schedule: { days: ['Funday'] } });
  bad({ schedule: { start: '25:00' } });
  bad({ schedule: { start: '22:00', end: '21:00' } });
  bad({ schedule: { everyMin: 0 } });
  bad({ schedule: { everyMin: 1.5 } });
  bad({ templateId: -4 });
  bad({ enabled: 'yes' });
  bad({ tz: 'Mars/Olympus' });
  const ok = mergeConfig(base, {
    home: { label: 'Home', lat: '40.1', lon: '-83.0' }, work: null,
    schedule: { days: ['Fri', 'Mon'], everyMin: 10 }, templateId: '1004', deviceName: ' Kitchen ', enabled: false,
  }, {});
  assert.deepEqual(ok.schedule.days, ['Mon', 'Fri']);
  assert.equal(ok.schedule.everyMin, 10);
  assert.equal(ok.schedule.start, '05:30');          // untouched fields survive a partial update
  assert.equal(ok.home.lat, 40.1);
  assert.equal(ok.templateId, 1004);
  assert.equal(ok.deviceName, 'Kitchen');
  assert.equal(base.schedule.everyMin, 5);           // input not mutated
});
