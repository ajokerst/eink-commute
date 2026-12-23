// Firmware V22+: the panel shows page-manager pages, so pushPage must update the matching one too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SwitchBot } from '../src/switchbot.js';

const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
const secrets = { get: async () => ({ sbAccessToken: 'AT', sbAccessExpiresAt: Date.now() + 864e5 }), set: async () => {} };
const COMPS = [{ id: '770001', type: 'text', name: '', css: '{}', extra: '{"content":{"text":"To work"}}' }];

function backend(pages) {
  const calls = [];
  const fetch = async (url, opts) => {
    const path = String(url).replace('https://wonderlabs.us.api.switchbot.net/productbiz/web/v1/user/', '');
    const body = JSON.parse(opts.body); calls.push([path, body]);
    if (path === 'templates/info') return json({ resultCode: 100, data: { name: 'Traffic', enabled: true, sortOrder: 1, templateType: 0 } });
    if (path === 'page-manager/list') return json({ resultCode: 100, data: { list: pages } });
    return json({ resultCode: 100, message: 'success' });
  };
  return { fetch, calls };
}
const page = (id, name, commonTemplateID = 8) => ({ id, pageSource: 1, appPageInfo: null, webPageInfo: { name, commonTemplateID, components: [] } });

test('pushPage updates the template, then the same-named page-manager page, then releases', async () => {
  const b = backend([page(569, 'Traffic'), page(570, 'Home template', 0), page(571, 'Weather', 3)]);
  const r = await new SwitchBot({ secrets, fetch: b.fetch, log: {} }).pushPage('DEV', 1001, COMPS);
  assert.deepEqual(r, { templateId: 1001, pageId: 569 });
  assert.deepEqual(b.calls.map(c => c[0]), ['templates/info', 'templates/update', 'page-manager/list', 'page-manager/update', 'templates/release']);
  const [, upd] = b.calls.find(c => c[0] === 'page-manager/update');
  assert.deepEqual(upd, { deviceID: 'DEV', id: 569, pageSource: 1, webPageInfo: { name: 'Traffic', components: COMPS, commonTemplateID: 8 } });
  assert.deepEqual(b.calls.at(-1)[1], { deviceID: 'DEV' });
});

test('without a same-named page-manager page only the template is updated (older firmware)', async () => {
  const b = backend([page(571, 'Weather', 3)]);
  const r = await new SwitchBot({ secrets, fetch: b.fetch, log: {} }).pushPage('DEV', 1001, COMPS);
  assert.equal(r.pageId, null);
  assert.ok(!b.calls.some(c => c[0] === 'page-manager/update'));
  assert.equal(b.calls.at(-1)[0], 'templates/release');
});

test('two page-manager pages with the same name are refused instead of guessed', async () => {
  const b = backend([page(569, 'Traffic'), page(580, 'Traffic')]);
  await assert.rejects(new SwitchBot({ secrets, fetch: b.fetch, log: {} }).pushPage('DEV', 1001, COMPS), /2 pages are named "Traffic"/);
  assert.ok(!b.calls.some(c => c[0] === 'page-manager/update' || c[0] === 'templates/release'));
});

import { toEditorShape } from '../src/switchbot.js';
test('components are reduced to the style keys the official editor sends', () => {
  const css = (o) => JSON.stringify(o);
  const out = toEditorShape([
    { id: '1', type: 'text', css: css({ x: 1, y: 2, w: 3, h: 4, z: 5, fontSize: 16, fontWeight: 400, align: 'left', textColor: 'gray' }) },
    { id: '2', type: 'decorFrame', css: css({ x: 1, y: 2, w: 30, h: 4, z: 6, borderColor: 'black', borderWidth: 2, rotation: 45 }) },
    { id: '3', type: 'divider', css: css({ x: 1, y: 2, w: 30, h: 20, z: 7, rotation: 90 }) },
    { id: '4', type: 'weather', css: css({ x: 0, y: 0, w: 9, h: 9, textColor: 'black' }) },
  ]);
  assert.deepEqual(JSON.parse(out[0].css), { x: 1, y: 2, w: 3, h: 4, z: 5, fontSize: 16, fontWeight: 400, align: 'left' });
  assert.deepEqual(JSON.parse(out[1].css), { x: 1, y: 2, w: 30, h: 4, z: 6, borderWidth: 2, rotation: 45 });
  assert.deepEqual(JSON.parse(out[2].css), { x: 1, y: 2, w: 30, h: 20, z: 7, rotation: 90 });
  assert.deepEqual(JSON.parse(out[3].css), { x: 0, y: 0, w: 9, h: 9, textColor: 'black' });   // other types untouched
});
