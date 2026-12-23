import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { plan, formatUpdated, shortenAlert } from '../src/plan.js';
import { routesFromOsrm } from '../src/routing.js';

const load = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const routes = routesFromOsrm(load('osrm-cincinnati-mason.json'));
const feed = {
  delays: load('ohgo-sample.json').results,
  incidents: load('ohgo-incidents-sample.json').results,
  fetchedAt: 0,
};
const HOME = { label: 'Home', lat: 39.11, lon: -84.5378 };
const WORK = { label: 'Work', lat: 39.3447, lon: -84.269 };
const NOW = Date.UTC(2026, 9, 12, 11, 42); // 7:42 AM EDT
const base = { routes, feed, direction: 'toWork', now: NOW, tz: 'America/New_York', from: HOME, to: WORK };

const synthetic = (id, baseSec) => ({ id, via: id, baseSec, meters: 1, roads: [], coords: [[-84.5, 39.1], [-84.51, 39.1]] });
const empty = { delays: [], incidents: [] };

test('plan produces BoardData per contract on the fixtures', () => {
  const b = plan(base);
  assert.equal(b.title, 'To work');
  // r0: 1819.4 + 540 = 2359.4 s -> 39 ; r1: 1875.6 + 360 = 2235.6 s -> 37 (the better route today)
  assert.deepEqual(b.best, { id: 'r1', via: 'I-75', short: 'I-75', min: 37, delayMin: 6 });
  assert.deepEqual(b.alts, [{ id: 'r0', via: 'Reading Rd & I-71', short: 'Reading Rd', min: 39, delayMin: 9 }]);
  assert.equal(b.route.coords, routes[1].coords);
  assert.equal(b.route.level.length, routes[1].coords.length - 1);
  assert.equal(b.route.roads, routes[1].roads);
  assert.deepEqual(b.altCoords, [routes[0].coords]);
  assert.equal(b.from, HOME);
  assert.equal(b.to, WORK);
  assert.equal(b.alert, null); // the crash is not on the best route
  assert.equal(b.updated, 'Updated 7:42 AM');
});

test('direction toHome sets the title', () => {
  assert.equal(plan({ ...base, direction: 'toHome' }).title, 'To home');
  assert.throws(() => plan({ ...base, direction: 'sideways' }), /direction/);
  assert.throws(() => plan({ ...base, routes: [] }), /no routes/);
});

test('alert is the first incident on the best route, shortened to <= 60 chars', () => {
  // the crash is on r0's path, but r1 wins, so no alert
  assert.equal(plan({ ...base, feed: { ...feed, delays: [] } }).alert, null);
  const forced = plan({ ...base, routes: [routes[0]] });
  assert.equal(forced.alert, 'Crash: Reading Rd at Taft Rd');
  const long = {
    delays: [],
    incidents: [{ ...feed.incidents[0], category: 'Crash', location: 'Reading Road at Some Extremely Long Intersection Name Boulevard Extension' }],
  };
  const l = plan({ ...base, routes: [routes[0]], feed: long });
  assert.ok(l.alert.length <= 60);
  assert.ok(l.alert.startsWith('Crash: Reading Road'));
  assert.ok(l.alert.endsWith('...'));
  assert.equal(shortenAlert('  a   b '), 'a b');
});

test('alts are sorted by minutes and altCoords follow the same order', () => {
  const rs = [synthetic('a', 1500), synthetic('b', 1000), synthetic('c', 1200)];
  const b = plan({ ...base, routes: rs, feed: empty });
  assert.equal(b.best.id, 'b');
  assert.deepEqual(b.alts.map((a) => a.id), ['c', 'a']);
  assert.deepEqual(b.alts.map((a) => a.min), [20, 25]);
  assert.equal(b.altCoords.length, 2);
  assert.equal(b.altCoords[0], rs[2].coords);
});

test('hysteresis: keep prevBestId unless another route is >= 120 s faster', () => {
  const rs = [synthetic('a', 1000), synthetic('b', 900)]; // b faster by 100 s
  assert.equal(plan({ ...base, routes: rs, feed: empty }).best.id, 'b');
  assert.equal(plan({ ...base, routes: rs, feed: empty, prevBestId: 'a' }).best.id, 'a');
  const rs2 = [synthetic('a', 1000), synthetic('b', 880)]; // exactly 120 s faster -> switch
  assert.equal(plan({ ...base, routes: rs2, feed: empty, prevBestId: 'a' }).best.id, 'b');
  const rs3 = [synthetic('a', 1000), synthetic('b', 881)]; // 119 s -> stay
  assert.equal(plan({ ...base, routes: rs3, feed: empty, prevBestId: 'a' }).best.id, 'a');
  // unknown prev id is ignored
  assert.equal(plan({ ...base, routes: rs, feed: empty, prevBestId: 'zzz' }).best.id, 'b');
});

test('hysteresis applies to live traffic too', () => {
  // fixtures: r1 is ~124 s faster than r0 -> past the margin, so switch away from r0
  assert.equal(plan({ ...base, prevBestId: 'r0' }).best.id, 'r1');
  // crash only: r0 = 1819.4 + 180, r1 = 1875.6 -> 124 s faster, still switches
  assert.equal(plan({ ...base, feed: { delays: [], incidents: feed.incidents }, prevBestId: 'r0' }).best.id, 'r1');
  // make r1 only ~100 s faster: stay on r0
  const rs = [{ ...routes[0], baseSec: routes[0].baseSec - 24 }, routes[1]];
  assert.equal(plan({ ...base, routes: rs, feed: { delays: [], incidents: feed.incidents }, prevBestId: 'r0' }).best.id, 'r0');
});

test('null feed is treated as no traffic', () => {
  const b = plan({ ...base, feed: null });
  assert.equal(b.best.id, 'r0');
  assert.equal(b.best.min, 30);
  assert.equal(b.best.delayMin, 0);
});

test('formatUpdated uses the given time zone and a plain space before AM/PM', () => {
  assert.equal(formatUpdated(Date.UTC(2026, 9, 12, 11, 42), 'America/New_York'), 'Updated 7:42 AM');
  assert.equal(formatUpdated(Date.UTC(2026, 9, 12, 21, 5), 'America/New_York'), 'Updated 5:05 PM');
  assert.equal(formatUpdated(new Date(Date.UTC(2026, 0, 12, 12, 0)), 'America/Los_Angeles'), 'Updated 4:00 AM');
  assert.ok(!/[  ]/.test(formatUpdated(NOW, 'America/New_York')));
});

import { distinctNames } from '../src/plan.js';
test('distinctNames: routes are named by the road that sets them apart', () => {
  const r = (roads, via) => ({ via, roads: roads.map(([name, meters]) => ({ name, meters })) });
  const names = distinctNames([
    r([['Western Ave', 1600], ['Reading Rd', 3100], ['I-71', 14000], ['US-22', 1100], ['Kings Island Dr', 1500]], 'Reading Rd & I-71'),
    r([['Western Ave', 3200], ['Central Pkwy', 500], ['I-75', 2100], ['I-71', 12000], ['US-22', 1100], ['Kings Island Dr', 1500]], 'Western Ave & I-71'),
  ]);
  assert.deepEqual(names, [
    { short: 'Reading Rd', via: 'Reading Rd & I-71' },
    { short: 'Central Pkwy', via: 'Central Pkwy & I-75' },
  ]);
});
