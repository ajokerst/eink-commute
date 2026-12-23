import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createGeocoder, shortLabel, USER_AGENT } from '../src/geocode.js';

const terminal = JSON.parse(readFileSync(new URL('./fixtures/nominatim-union-terminal.json', import.meta.url), 'utf8'));

function mockFetch(payloadFor = () => terminal) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), at: Date.now(), headers: init?.headers });
    return { ok: true, status: 200, json: async () => payloadFor(String(url)) };
  };
  f.calls = calls;
  return f;
}

test('label shortening: house number + road + city', () => {
  assert.equal(shortLabel(terminal[0]), '1301 Western Ave, Cincinnati');
  assert.equal(shortLabel({ display_name: 'Starbucks, 123, North Main Street, Oberlin, Lorain County, Ohio, 44074, United States' }),
    'Starbucks (123 N Main St), Oberlin');
  assert.equal(shortLabel({ display_name: 'Oberlin, Lorain County, Ohio, United States' }), 'Oberlin');
  assert.equal(shortLabel({ display_name: '10, Main Street, Yellow Springs, Greene County, Ohio, 45387, United States' }), '10 Main St, Yellow Springs');
});

test('label shortening prefers structured address when present', () => {
  assert.equal(shortLabel({ display_name: 'whatever', address: { house_number: '1301', road: 'Western Avenue', city: 'Cincinnati' } }), '1301 Western Ave, Cincinnati');
  assert.equal(shortLabel({ display_name: 'x', address: { road: 'Xenia Avenue', village: 'Yellow Springs' } }), 'Xenia Ave, Yellow Springs');
});

test('search builds the Nominatim URL, sends the User-Agent and maps results', async () => {
  const f = mockFetch();
  const g = createGeocoder({ fetch: f, minGapMs: 0 });
  const res = await g.search('1301 Western Ave Cincinnati');
  assert.deepEqual(res, [{ label: '1301 Western Ave, Cincinnati', lat: 39.11, lon: -84.5378 }]);
  const u = new URL(f.calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://nominatim.openstreetmap.org/search');
  assert.equal(u.searchParams.get('format'), 'jsonv2');
  assert.equal(u.searchParams.get('limit'), '5');
  assert.equal(u.searchParams.get('countrycodes'), 'us');
  assert.equal(u.searchParams.get('q'), '1301 Western Ave Cincinnati');
  assert.equal(f.calls[0].headers['user-agent'], USER_AGENT);
  assert.match(USER_AGENT, /^eink-commute\/1\.0/);
});

test('short queries do not hit the network', async () => {
  const f = mockFetch();
  const g = createGeocoder({ fetch: f, minGapMs: 0 });
  assert.deepEqual(await g.search('ab'), []);
  assert.deepEqual(await g.search('   '), []);
  assert.equal(f.calls.length, 0);
});

test('cache: identical (case/space-insensitive) queries hit the network once; expires after the ttl', async () => {
  const f = mockFetch();
  let clock = 1_000_000;
  const g = createGeocoder({ fetch: f, minGapMs: 0, now: () => clock });
  await g.search('Western Avenue');
  await g.search('  western   avenue ');
  assert.equal(f.calls.length, 1);
  clock += 23 * 3600_000;
  await g.search('western avenue');
  assert.equal(f.calls.length, 1);
  clock += 2 * 3600_000;                       // 25 h after the first fetch
  await g.search('western avenue');
  assert.equal(f.calls.length, 2);
});

test('rate limit: requests are queued in order and spaced', async () => {
  const f = mockFetch();
  const gap = 120;
  const g = createGeocoder({ fetch: f, minGapMs: gap });
  await Promise.all(['alpha street', 'bravo street', 'charlie street'].map(q => g.search(q)));
  assert.equal(f.calls.length, 3);
  assert.deepEqual(f.calls.map(c => new URL(c.url).searchParams.get('q')), ['alpha street', 'bravo street', 'charlie street']);
  for (let i = 1; i < 3; i++) assert.ok(f.calls[i].at - f.calls[i - 1].at >= gap - 15, `gap ${i} was ${f.calls[i].at - f.calls[i - 1].at}ms`);
});

test('the default gap is one second', async () => {
  const f = mockFetch();
  const g = createGeocoder({ fetch: f });
  await Promise.all([g.search('one street'), g.search('two street')]);
  assert.ok(f.calls[1].at - f.calls[0].at >= 950);
});

test('a failed request does not poison the queue or the cache', async () => {
  let n = 0;
  const f = async () => { n++; if (n === 1) return { ok: false, status: 503, json: async () => ({}) }; return { ok: true, status: 200, json: async () => terminal }; };
  const g = createGeocoder({ fetch: f, minGapMs: 0 });
  await assert.rejects(g.search('first try'), /503/);
  const res = await g.search('first try');
  assert.equal(res.length, 1);
});

test('reverse geocoding keeps the clicked point and shortens the label', async () => {
  const f = mockFetch(() => ({ lat: '39.1100', lon: '-84.5378', display_name: terminal[0].display_name }));
  const g = createGeocoder({ fetch: f, minGapMs: 0 });
  const r = await g.reverse(39.11001, -84.53781);
  assert.deepEqual(r, { label: '1301 Western Ave, Cincinnati', lat: 39.11001, lon: -84.53781 });
  assert.match(f.calls[0].url, /\/reverse\?/);
  assert.match(f.calls[0].url, /lat=39\.11001/);
  const none = await createGeocoder({ fetch: mockFetch(() => ({ error: 'Unable to geocode' })), minGapMs: 0 }).reverse(1, 2);
  assert.equal(none.label, '1.0000, 2.0000');
  await assert.rejects(g.reverse('x', 2), /lat\/lon/);
});
