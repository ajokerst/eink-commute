import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fetchTraffic, applyTraffic, field, directionBearing } from '../src/traffic.js';
import { routesFromOsrm } from '../src/routing.js';

const load = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const osrm = load('osrm-cincinnati-mason.json');
const delaysJson = load('ohgo-sample.json');
const incidentsJson = load('ohgo-incidents-sample.json');
const feed = { delays: delaysJson.results, incidents: incidentsJson.results, fetchedAt: 0 };
const [r0, r1] = routesFromOsrm(osrm);

const ids = (t) => t.matched.map((m) => m.id).sort();
const has = (level, v) => level.includes(v);

test('route 0 picks up td-1 (jam) and td-2 (slow), not td-3 (eastbound) or td-5 (far)', () => {
  const t = applyTraffic(r0, feed);
  assert.deepEqual(ids(t), ['td-1', 'td-2']);
  const byId = Object.fromEntries(t.matched.map((m) => [m.id, m]));
  assert.equal(byId['td-1'].level, 'jam');
  assert.equal(byId['td-2'].level, 'slow');
  assert.equal(byId['td-1'].delayMin, 4);
  assert.equal(byId['td-1'].road, 'I-71');
  assert.equal(byId['td-1'].dir, 'Northbound');
  assert.equal(t.level.length, r0.coords.length - 1);
  assert.ok(has(t.level, 'jam') && has(t.level, 'slow'));
});

test('delaySec sums matched delays (minutes*60) plus 3 min per incident', () => {
  const t0 = applyTraffic(r0, feed);
  assert.equal(t0.delaySec, (4 + 2) * 60 + 180);
  const t1 = applyTraffic(r1, feed);
  assert.equal(t1.delaySec, (4 + 2 + 0) * 60);
});

test('incident inc-1 applies to route 0 only', () => {
  const t0 = applyTraffic(r0, feed);
  assert.equal(t0.incidents.length, 1);
  assert.equal(t0.incidents[0].text, 'Crash: Reading Rd at Taft Rd');
  assert.deepEqual(t0.incidents[0].at, [-84.523, 39.1315]);
  assert.equal(applyTraffic(r1, feed).incidents.length, 0);
});

test('route 1 picks up td-4 (free), td-1, td-2', () => {
  const t = applyTraffic(r1, feed);
  assert.deepEqual(ids(t), ['td-1', 'td-2', 'td-4']);
  assert.equal(t.matched.find((m) => m.id === 'td-4').level, 'free');
});

test('the jam level is spread over neighbouring segments but not the whole route', () => {
  const t = applyTraffic(r1, feed);
  const jam = t.level.filter((l) => l === 'jam').length;
  assert.ok(jam >= 1 && jam < t.level.length / 2);
});

test('incident makes nearby segments at least slow', () => {
  const only = applyTraffic(r0, { delays: [], incidents: feed.incidents });
  assert.ok(has(only.level, 'slow'));
  assert.ok(!has(only.level, 'jam'));
  assert.equal(only.delaySec, 180);
});

test('PascalCase fields and Results key are accepted', () => {
  const pascal = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k[0].toUpperCase() + k.slice(1), v]));
  const t = applyTraffic(r0, { delays: feed.delays.map(pascal), incidents: feed.incidents.map(pascal) });
  assert.deepEqual(ids(t), ['td-1', 'td-2']);
  assert.equal(t.incidents.length, 1);
  assert.equal(field({ DelayTime: 3 }, 'delayTime'), 3);
});

test('direction handling: Both always agrees, opposite direction is ignored', () => {
  const td1 = feed.delays.find((d) => d.id === 'td-1');
  const both = applyTraffic(r0, { delays: [{ ...td1, direction: 'Both' }], incidents: [] });
  assert.deepEqual(ids(both), ['td-1']);
  const east = applyTraffic(r0, { delays: [{ ...td1, direction: 'Southbound' }], incidents: [] });
  assert.deepEqual(ids(east), []);
  assert.equal(directionBearing('Westbound'), 270);
  assert.equal(directionBearing('Northbound'), 0);
  assert.equal(directionBearing('Both'), null);
});

test('items are counted once even if duplicated in the feed', () => {
  const t = applyTraffic(r0, { delays: [...feed.delays, ...feed.delays], incidents: [] });
  assert.equal(t.delaySec, 6 * 60);
  assert.equal(t.matched.length, 2);
});

test('empty feed leaves everything free', () => {
  const t = applyTraffic(r0, { delays: [], incidents: [] });
  assert.equal(t.delaySec, 0);
  assert.ok(t.level.every((l) => l === 'free'));
});

// ---- fetchTraffic ----

const resp = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('fetchTraffic calls both endpoints with the APIKEY header and returns results', async () => {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    return resp(200, url.includes('/incidents') ? incidentsJson : delaysJson);
  };
  const out = await fetchTraffic({ apiKey: 'abc', fetch });
  const urls = calls.map((c) => c.url).sort();
  assert.deepEqual(urls, [
    'https://publicapi.ohgo.com/api/v1/incidents?region=columbus',
    'https://publicapi.ohgo.com/api/v1/travel-delays?region=columbus',
  ]);
  for (const c of calls) assert.equal(c.headers.Authorization, 'APIKEY abc');
  assert.equal(out.delays.length, 5);
  assert.equal(out.incidents.length, 2);
  assert.equal(typeof out.fetchedAt, 'number');
});

test('fetchTraffic accepts a PascalCase Results array', async () => {
  const fetch = async () => resp(200, { Results: [{ Id: 'x', Latitude: 1, Longitude: 2 }] });
  const out = await fetchTraffic({ apiKey: 'k', fetch });
  assert.equal(out.delays.length, 1);
  assert.equal(out.incidents.length, 1);
});

test('fetchTraffic: 401 -> "OHGO API key rejected"', async () => {
  await assert.rejects(fetchTraffic({ apiKey: 'bad', fetch: async () => resp(401, {}) }), /OHGO API key rejected/);
});

test('fetchTraffic: other HTTP errors, network errors and missing key are clear', async () => {
  await assert.rejects(fetchTraffic({ apiKey: 'k', fetch: async () => resp(503, {}) }), /OHGO.*HTTP 503/);
  await assert.rejects(fetchTraffic({ apiKey: 'k', fetch: async () => { throw new Error('boom'); } }), /OHGO.*boom/);
  await assert.rejects(fetchTraffic({ fetch: async () => resp(200, {}) }), /OHGO API key is not set/);
});

test('fetchTraffic follows next-page links', async () => {
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    if (url.includes('page2')) return resp(200, { results: [{ id: 'b' }], links: [] });
    return resp(200, { results: [{ id: 'a' }], links: [{ rel: 'next-page', href: 'https://publicapi.ohgo.com/api/v1/x?page2' }] });
  };
  const out = await fetchTraffic({ apiKey: 'k', fetch });
  assert.ok(out.delays.length >= 2);
  assert.ok(seen.some((u) => u.includes('page2')));
});

test('fetchTraffic bbox filters client-side', async () => {
  const fetch = async (url) => resp(200, url.includes('/incidents') ? incidentsJson : delaysJson);
  const out = await fetchTraffic({ apiKey: 'k', fetch, bbox: [-84.6, 39.1, -84.2, 39.4] });
  assert.deepEqual(out.delays.map((d) => d.id).sort(), ['td-1', 'td-2', 'td-3', 'td-4']);
  assert.deepEqual(out.incidents.map((d) => d.id), ['inc-1']);
});
