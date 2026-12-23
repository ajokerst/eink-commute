// Dev script: builds BoardData by hand from the OSRM fixture, runs build() + toSvg(),
// writes out/sample*.svg and out/sample*-components.json and prints component count / bytes.
// Usage: node scripts/render-sample.js
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build, byteSize } from '../src/board.js';
import { toSvg } from '../src/preview.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(await readFile(path.join(root, 'test/fixtures/osrm-cincinnati-mason.json'), 'utf8'));

const R = 6371000;
const hav = (a, b) => {
  const r = Math.PI / 180, dLat = (b[1] - a[1]) * r, dLon = (b[0] - a[0]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

const abbr = (name, ref) => {
  if (ref) {
    const first = ref.split(';')[0].trim().replace(/^(I|US|SR|OH)\s+(\d+)/, '$1-$2');
    if (/^(I|US|SR|OH)-\d+/.test(first)) return first;
  }
  return name
    .replace(/^(North|South|East|West)\s+/, '')
    .replace(/\bAvenue\b/, 'Ave').replace(/\bRoad\b/, 'Rd').replace(/\bDrive\b/, 'Dr')
    .replace(/\bParkway\b/, 'Pkwy').replace(/\bLane\b/, 'Ln').replace(/\bBoulevard\b/, 'Blvd');
};

/** roads[] from OSRM steps: map cumulative step distance onto the cumulative coord distance. */
function roadsFrom(route) {
  const coords = route.geometry.coordinates;
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + hav(coords[i - 1], coords[i]));
  const scale = cum[cum.length - 1] / route.distance;
  const idxAt = (d) => {
    const t = d * scale;
    let best = 0;
    for (let i = 0; i < cum.length; i++) if (Math.abs(cum[i] - t) < Math.abs(cum[best] - t)) best = i;
    return best;
  };
  const pieces = [];
  let d = 0;
  for (const s of route.legs[0].steps) {
    const name = s.name || s.ref ? abbr(s.name || '', s.ref) : '';
    pieces.push({ name, from: idxAt(d), to: idxAt(d + s.distance), meters: s.distance });
    d += s.distance;
  }
  // merge consecutive same name; unnamed pieces (ramps) extend the previous road
  const merged = [];
  for (const p of pieces) {
    const last = merged[merged.length - 1];
    if (last && (!p.name || p.name === last.name)) { last.to = p.to; last.meters += p.meters; }
    else merged.push({ ...p });
  }
  return merged.filter((r) => r.name && r.meters >= 800);
}

const via = (roads) => [...roads].sort((a, b) => b.meters - a.meters).slice(0, 2).map((r) => r.name).join(' & ');

const r0 = fixture.routes[0], r1 = fixture.routes[1];
const roads0 = roadsFrom(r0), roads1 = roadsFrom(r1);
const coords0 = r0.geometry.coordinates;

// levels: a slow stretch and a jam stretch on the I-71 part
const level = new Array(coords0.length - 1).fill('free');
const i71 = roads0.find((r) => r.name === 'I-71');
const a = i71.from, b = i71.to;
for (let i = a + 1; i < Math.min(b, a + 6); i++) level[i] = 'slow';
for (let i = Math.max(a, b - 7); i < b - 1; i++) level[i] = 'jam';

const board = {
  title: 'To work',
  best: { id: 'r0', via: via(roads0), min: Math.round((r0.duration + 8 * 60) / 60), delayMin: 8 },
  alts: [{ id: 'r1', via: via(roads1), min: Math.round((r1.duration + 5 * 60) / 60), delayMin: 5 }],
  route: { coords: coords0, level, roads: roads0 },
  altCoords: [r1.geometry.coordinates],
  from: { label: 'Home', lat: coords0[0][1], lon: coords0[0][0] },
  to: { label: 'Work', lat: coords0.at(-1)[1], lon: coords0.at(-1)[0] },
  alert: 'Crash: Reading Rd at Taft Rd',
  updated: 'Updated 7:42 AM',
};

async function emit(name, data) {
  const comps = build(data);
  await writeFile(path.join(root, 'out', `${name}-components.json`), JSON.stringify(comps));
  await writeFile(path.join(root, 'out', `${name}.svg`), toSvg(comps));
  console.log(`${name}: ${comps.length} components, ${byteSize(comps)} bytes`);
  return comps;
}

await mkdir(path.join(root, 'out'), { recursive: true });
await emit('sample', board);

// variant: three route rows, long alert wrapping
const third = { ...board.alts[0], id: 'r2', via: 'Montgomery Rd & I-71', min: board.alts[0].min + 3, delayMin: 0 };
await emit('sample3', { ...board, alts: [board.alts[0], third], alert: 'Crash: I-71 NB at Pfeiffer Rd, right lane blocked' });

// short route: two nearby points, no alternates
const home = coords0[0];
const near = [home[0] + 0.004, home[1] + 0.002];
await emit('sample-short', {
  ...board,
  route: { coords: [home, near], level: ['free'], roads: [{ name: 'Dalton Ave', from: 0, to: 1, meters: 450 }] },
  altCoords: [],
  best: { id: 'r0', via: 'Dalton Ave', min: 2, delayMin: 0 },
  alts: [],
  alert: null,
});

// long route: geometry scaled out ~5x around the start
const scaled = (cs) => cs.map(([lo, la]) => [home[0] + (lo - home[0]) * 5, home[1] + (la - home[1]) * 5]);
await emit('sample-long', { ...board, route: { ...board.route, coords: scaled(coords0) }, altCoords: [scaled(r1.geometry.coordinates)] });
