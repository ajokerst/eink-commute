import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  getRoutes, normalizeRef, shortenName, stepRoadName, buildVia, dedupeRoutes, routesFromOsrm,
} from '../src/routing.js';

const osrm = JSON.parse(readFileSync(new URL('./fixtures/osrm-cincinnati-mason.json', import.meta.url), 'utf8'));
const FROM = { label: 'Home', lat: 39.11, lon: -84.5378 };
const TO = { label: 'Work', lat: 39.3447, lon: -84.269 };

const okFetch = (body, calls = []) => async (url, opts) => {
  calls.push({ url, opts });
  return { ok: true, status: 200, json: async () => body };
};

test('normalizeRef handles interstates, US and state routes', () => {
  assert.equal(normalizeRef('I 71'), 'I-71');
  assert.equal(normalizeRef('US 22; SR 3'), 'US-22');
  assert.equal(normalizeRef('SR 126'), 'OH-126');
  assert.equal(normalizeRef('OH 562'), 'OH-562');
  assert.equal(normalizeRef(undefined), '');
  assert.equal(normalizeRef(''), '');
});

test('shortenName abbreviates and strips leading cardinal', () => {
  assert.equal(shortenName('North Central Avenue'), 'Central Ave');
  assert.equal(shortenName('Central Parkway'), 'Central Pkwy');
  assert.equal(shortenName('Kings Mills Road'), 'Kings Mills Rd');
  assert.equal(shortenName('Wooster-Montgomery Drive'), 'Wooster-Montgomery Dr');
  assert.equal(shortenName('West Liberty Street'), 'Liberty St');
  assert.equal(shortenName(''), '');
});

test('stepRoadName prefers ref over name', () => {
  assert.equal(stepRoadName({ name: 'Northeast Expressway', ref: 'I 71' }), 'I-71');
  assert.equal(stepRoadName({ name: 'North Central Avenue' }), 'Central Ave');
  assert.equal(stepRoadName({ name: '' }), '');
});

test('getRoutes builds the OSRM URL and returns the two fixture routes', async () => {
  const calls = [];
  const routes = await getRoutes(FROM, TO, { osrmUrl: 'http://osrm:5002/', fetch: okFetch(osrm, calls) });
  assert.equal(
    calls[0].url,
    'http://osrm:5002/route/v1/driving/-84.5378,39.11;-84.269,39.3447?alternatives=3&overview=full&geometries=geojson&steps=true',
  );
  assert.equal(routes.length, 2);
  assert.deepEqual(routes.map((r) => r.id), ['r0', 'r1']);
  const [r0, r1] = routes;
  assert.equal(r0.baseSec, osrm.routes[0].duration);
  assert.equal(r0.meters, osrm.routes[0].distance);
  assert.deepEqual(r0.coords, osrm.routes[0].geometry.coordinates);
  assert.equal(r0.via, 'Reading Rd & I-71');
  assert.equal(r1.via, 'Western Ave & I-71');
  assert.deepEqual(r0.roads.map((r) => r.name), ['Western Ave', 'Reading Rd', 'I-71', 'US-22', 'Kings Island Dr']);
  assert.deepEqual(r1.roads.map((r) => r.name), ['Western Ave', 'I-75', 'I-71', 'US-22', 'Kings Island Dr']);
});

test('roads are >= 800 m, merged, ordered, and index ranges are valid and monotonic', () => {
  const [r0, r1] = routesFromOsrm(osrm);
  for (const r of [r0, r1]) {
    let prevTo = 0;
    for (const road of r.roads) {
      assert.ok(road.meters >= 800, `${road.name} too short`);
      assert.ok(road.from >= 0 && road.to < r.coords.length && road.from < road.to);
      assert.ok(road.from >= prevTo, 'roads must not overlap');
      prevTo = road.to;
    }
    const names = r.roads.map((x) => x.name);
    names.forEach((n, i) => i && assert.notEqual(n, names[i - 1], 'consecutive names must be merged'));
  }
  // the four Kings Island Dr steps are merged; the short Kings Mills Rd step is dropped
  assert.equal(r0.roads.at(-1).name, 'Kings Island Dr');
  assert.equal(r0.roads.at(-1).meters, 1679);
  assert.equal(r0.roads.find((r) => r.name === 'I-71').meters, 22277);
  // I-71 starts where the Reading Rd on-ramp joins it (around lon -84.487)
  const i71 = r0.roads.find((r) => r.name === 'I-71');
  assert.ok(r0.coords[i71.from][0] < -84.47 && r0.coords[i71.from][0] > -84.50);
});

test('buildVia picks longest street + longest freeway', () => {
  assert.equal(buildVia([
    { name: 'Main St', meters: 900 }, { name: 'I-71', meters: 3000 },
    { name: 'Oak Rd', meters: 2000 }, { name: 'I-275', meters: 9000 },
  ]), 'Oak Rd & I-275');
  assert.equal(buildVia([{ name: 'I-70', meters: 5000 }]), 'I-70');
  assert.equal(buildVia([{ name: 'High St', meters: 5000 }]), 'High St');
});

test('dedupeRoutes drops near-identical alternatives (same via, <30 s apart) and renumbers', () => {
  const mk = (via, baseSec) => ({ id: 'x', via, baseSec, coords: [], roads: [], meters: 0 });
  const out = dedupeRoutes([mk('A & I-275', 1000), mk('A & I-275', 1020), mk('A & I-275', 1040), mk('B & I-275', 1010)]);
  assert.deepEqual(out.map((r) => [r.id, r.via, r.baseSec]), [
    ['r0', 'A & I-275', 1000], ['r1', 'A & I-275', 1040], ['r2', 'B & I-275', 1010],
  ]);
});

test('getRoutes dedupes duplicated alternatives from OSRM', async () => {
  const dup = { code: 'Ok', routes: [osrm.routes[0], { ...osrm.routes[0], duration: osrm.routes[0].duration + 10 }, osrm.routes[1]] };
  const routes = await getRoutes(FROM, TO, { osrmUrl: 'http://x', fetch: okFetch(dup) });
  assert.equal(routes.length, 2);
  assert.deepEqual(routes.map((r) => r.id), ['r0', 'r1']);
});

test('errors mention OSRM_URL', async () => {
  const opts = (fetch) => ({ osrmUrl: 'http://osrm:5002', fetch });
  await assert.rejects(
    getRoutes(FROM, TO, opts(async () => { throw new Error('ECONNREFUSED'); })),
    (e) => /OSRM_URL/.test(e.message) && /ECONNREFUSED/.test(e.message),
  );
  await assert.rejects(
    getRoutes(FROM, TO, opts(async () => ({ ok: false, status: 502, json: async () => ({}) }))),
    (e) => /OSRM_URL/.test(e.message) && /502/.test(e.message),
  );
  await assert.rejects(
    getRoutes(FROM, TO, opts(okFetch({ code: 'NoRoute', message: 'Impossible route' }))),
    (e) => /OSRM_URL/.test(e.message) && /NoRoute/.test(e.message),
  );
  await assert.rejects(getRoutes(FROM, TO, { fetch: okFetch(osrm) }), /OSRM_URL/);
});
