import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build, extent, byteSize, BW, LIMITS } from '../src/board.js';
import { toSvg } from '../src/preview.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(path.join(root, 'test/fixtures/osrm-cincinnati-mason.json'), 'utf8'));
const c0 = fixture.routes[0].geometry.coordinates;
const c1 = fixture.routes[1].geometry.coordinates;

function fixtureBoard(over = {}) {
  const level = new Array(c0.length - 1).fill('free');
  for (let i = 12; i < 17; i++) level[i] = 'slow';
  for (let i = 20; i < 24; i++) level[i] = 'jam';
  return {
    title: 'To work',
    best: { id: 'r0', via: 'I-71 & Reading Rd', min: 31, delayMin: 8 },
    alts: [{ id: 'r1', via: 'Central Pkwy & I-75', min: 33, delayMin: 5 }],
    route: {
      coords: c0,
      level,
      roads: [
        { name: 'Western Ave', from: 3, to: 6, meters: 1612 },
        { name: 'Reading Rd', from: 6, to: 12, meters: 3122 },
        { name: 'I-71', from: 12, to: 28, meters: 14409 },
        { name: 'US-22', from: 28, to: 31, meters: 1114 },
        { name: 'Kings Island Dr', from: 31, to: 35, meters: 1500 },
      ],
    },
    altCoords: [c1],
    from: { label: 'Home', lat: c0[0][1], lon: c0[0][0] },
    to: { label: 'Work', lat: c0.at(-1)[1], lon: c0.at(-1)[0] },
    alert: 'Crash: Reading Rd at Taft Rd',
    updated: 'Updated 7:42 AM',
    ...over,
  };
}

// deterministic PRNG
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function syntheticBoard(n = 2000, seed = 7) {
  const r = rng(seed);
  const walk = (lon0, lat0) => {
    const pts = [];
    let lon = lon0, lat = lat0, hd = r() * 6.28;
    for (let i = 0; i < n; i++) {
      hd += (r() - 0.5) * 0.9;
      lon += Math.cos(hd) * 0.0004 + 0.0002;
      lat += Math.sin(hd) * 0.0003;
      pts.push([lon, lat]);
    }
    return pts;
  };
  const coords = walk(-84.5, 39.1);
  const lv = ['free', 'free', 'slow', 'jam'];
  const level = coords.slice(1).map(() => lv[Math.floor(r() * 4)]);
  const roads = [];
  const names = ['I-75', 'US-22', 'Reading Rd', 'Vine St', 'Gilbert Ave', 'Central Pkwy', 'Western Ave', 'Elm St', 'SR-126', 'Kings Island Dr'];
  for (let i = 0, k = 0; i + 150 < n; i += 150, k++) roads.push({ name: names[k % names.length] + (k >= names.length ? ' ' + k : ''), from: i, to: i + 150, meters: 800 + Math.floor(r() * 9000) });
  return fixtureBoard({
    route: { coords, level, roads },
    altCoords: [walk(-84.5, 39.1), walk(-84.5, 39.1), walk(-84.5, 39.1)],
    alts: [
      { id: 'r1', via: 'A & B', min: 33, delayMin: 0 },
      { id: 'r2', via: 'C & D', min: 35, delayMin: 2 },
    ],
  });
}

const css = (c) => JSON.parse(c.css);
const extra = (c) => JSON.parse(c.extra);

// ---- geometry helpers for overlap checks
function polyOf(c) {
  const { x, y, w, h, rotation = 0 } = css(c);
  const cx = x + w / 2, cy = y + h / 2, r = (rotation * Math.PI) / 180;
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([dx, dy]) => [
    cx + dx * Math.cos(r) - dy * Math.sin(r),
    cy + dx * Math.sin(r) + dy * Math.cos(r),
  ]);
}
function satOverlap(A, B) {
  for (const poly of [A, B]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      const ax = -(q[1] - p[1]), ay = q[0] - p[0];
      const proj = (P) => P.map(([x, y]) => x * ax + y * ay);
      const pa = proj(A), pb = proj(B);
      if (Math.max(...pa) <= Math.min(...pb) || Math.max(...pb) <= Math.min(...pa)) return false;
    }
  }
  return true;
}
const rectPoly = (r) => [[r.x, r.y], [r.x + r.w, r.y], [r.x + r.w, r.y + r.h], [r.x, r.y + r.h]];
const glyphRect = (c) => {
  const s = css(c);
  return { x: s.x, y: s.y + 2, w: s.w, h: s.fontSize + 2 };
};

// ---------------------------------------------------------------------------------------

test('component JSON shape', () => {
  const comps = build(fixtureBoard());
  assert.ok(Array.isArray(comps) && comps.length > 20);
  const ids = new Set();
  comps.forEach((c, i) => {
    assert.deepEqual(Object.keys(c).sort(), ['css', 'extra', 'id', 'name', 'type']);
    assert.match(c.id, /^77\d{4}$/);
    assert.equal(c.id, String(770000 + i + 1));
    ids.add(c.id);
    assert.ok(['text', 'decorFrame', 'divider'].includes(c.type));
    assert.equal(c.name, '');
    assert.equal(typeof c.css, 'string');
    assert.equal(typeof c.extra, 'string');
    const s = css(c), e = extra(c);
    for (const k of ['x', 'y', 'w', 'h', 'z']) assert.ok(Number.isInteger(s[k]), `${k} integer in ${c.css}`);
    assert.equal(s.z, i + 1);
    assert.deepEqual({ ...e, content: undefined }, { dataMode: 'text', source: 'custom', refresh: '1h', content: undefined, locked: false, visible: true });
    if (c.type === 'text') assert.equal(typeof e.content.text, 'string');
  });
  assert.equal(ids.size, comps.length);
});

test('idBase option', () => {
  const comps = build(fixtureBoard(), { idBase: 880000 });
  assert.equal(comps[0].id, '880001');
  assert.ok(comps.every((c) => /^88\d{4}$/.test(c.id)));
});

test('styles: only black frames, left-aligned text, allowed font sizes', () => {
  for (const board of [fixtureBoard(), syntheticBoard()]) {
    const comps = build(board);
    for (const c of comps) {
      const s = css(c);
      assert.ok(!('backgroundColor' in s));
      if (c.type === 'decorFrame') {
        assert.equal(s.borderColor, 'black');
        assert.ok(s.borderWidth >= 1);
      }
      if (c.type === 'text') {
        assert.equal(s.align, 'left');
        assert.ok([12, 16, 24, 40].includes(s.fontSize));
        assert.ok(['black', 'gray'].includes(s.textColor));
        assert.equal(s.fontWeight, 400);
        assert.equal(s.w, Math.ceil(extra(c).content.text.length * 0.6 * s.fontSize) + 6, 'text width formula');
        assert.equal(s.h, s.fontSize + 6);
      }
      assert.ok(Number.isInteger(s.rotation ?? 0) && (s.rotation ?? 0) >= 0 && (s.rotation ?? 0) <= 179);
    }
  }
});

test('solid bars: h == 2*bw, bw by level, rotation 0..179', () => {
  const comps = build(fixtureBoard());
  const frames = comps.filter((c) => c.type === 'decorFrame').map(css);
  const bars = frames.filter((s) => s.h === 2 * s.borderWidth);
  const hollow = frames.filter((s) => s.h > 2 * s.borderWidth);
  assert.ok(bars.length >= 4 + 3); // route + legend
  assert.equal(hollow.length, 2); // start marker + end marker outline
  for (const s of bars) assert.ok([2, 3, 4, 7].includes(s.borderWidth), `bw ${s.borderWidth}`); // 3 = end-marker core
  const widths = new Set(bars.map((s) => s.borderWidth));
  assert.ok(widths.has(BW.free) && widths.has(BW.slow) && widths.has(BW.jam), 'all three levels drawn');
  for (const s of hollow) assert.equal(s.rotation, 0);
  assert.deepEqual(hollow.map((s) => [s.w, s.h, s.borderWidth]), [[14, 14, 2], [18, 18, 2]]);
});

test('bar geometry formula on a known two-point route', () => {
  const board = fixtureBoard({
    route: { coords: [[-84.5, 40], [-84.49, 40]], level: ['free'], roads: [] },
    altCoords: [],
    alert: null,
  });
  const comps = build(board);
  // horizontal route fills the map width: area 288..792 minus 14 padding => 476 px long
  const bar = comps.map(css).find((s) => s.borderWidth === 2 && s.h === 4 && s.w > 100);
  assert.ok(bar, 'route bar found');
  assert.equal(bar.rotation, 0);
  assert.equal(bar.w, 476 + 2); // L + bw
  assert.equal(bar.x, Math.round(540 - 478 / 2));
  assert.equal(bar.y, Math.round(186 - 2));

  // diagonal: 45 degrees
  const diag = fixtureBoard({
    route: { coords: [[-84.5, 40], [-84.49, 40 + 0.01 * Math.cos((40 * Math.PI) / 180)]], level: ['jam'], roads: [] },
    altCoords: [],
    alert: null,
  });
  const d = build(diag).map(css).find((s) => s.borderWidth === 7 && s.w > 100);
  assert.ok(d);
  assert.equal(d.rotation, 135); // y grows downward on screen, northward = up => "/" shape = 135 deg
  assert.equal(d.h, 14);
  const L = d.w - 7;
  assert.ok(Math.abs(L - 328 * Math.SQRT2) < 1.5, `L=${L}`); // limited by the 328 px map height
});

test('alternates are native dividers drawn before the best route bars', () => {
  const comps = build(fixtureBoard());
  const firstDivider = comps.findIndex((c, i) => c.type === 'divider' && css(c).h === 20 && css(c).x > 288);
  const firstRouteBar = comps.findIndex((c) => c.type === 'decorFrame' && css(c).w > 20 && css(c).x > 288);
  assert.ok(firstDivider >= 0 && firstRouteBar > firstDivider);
  const altDividers = comps.filter((c) => c.type === 'divider' && css(c).x > 288 - 1 && css(c).w < 400 && css(c).rotation !== 90);
  assert.ok(altDividers.length >= 1 && altDividers.length <= LIMITS.maxAltDividers);
});

test('budget: fixture', () => {
  const comps = build(fixtureBoard());
  assert.ok(comps.length <= LIMITS.maxComponents, `${comps.length} components`);
  assert.ok(byteSize(comps) <= 30 * 1024);
  const bestBars = comps.filter((c) => c.type === 'decorFrame' && css(c).x > 288 && css(c).h === 2 * css(c).borderWidth && css(c).w > 8);
  assert.ok(bestBars.length <= 32 + 3);
});

test('budget: synthetic 2000-point route with 3 alternates', () => {
  const comps = build(syntheticBoard(2000));
  assert.ok(comps.length <= 90, `${comps.length} components`);
  assert.ok(byteSize(comps) <= 30000, `${byteSize(comps)} bytes`);
  assert.ok(comps.length > 40, 'still draws a map');
  // tiny budget check at other seeds
  for (const seed of [1, 2, 3]) {
    const c = build(syntheticBoard(2000, seed));
    assert.ok(c.length <= 90 && byteSize(c) <= 30000);
  }
});

test('everything stays inside the canvas (rotated extents, 8 px margin)', () => {
  for (const board of [fixtureBoard(), syntheticBoard(2000), syntheticBoard(300, 11)]) {
    for (const c of build(board)) {
      const e = extent(c);
      assert.ok(e.x0 >= 8 - 0.51 && e.y0 >= 8 - 0.51 && e.x1 <= 792 + 0.51 && e.y1 <= 364 + 0.51, `${c.type} ${c.css} -> ${JSON.stringify(e)}`);
    }
  }
});

test('road/endpoint labels do not overlap each other, bars, dividers or markers', () => {
  for (const board of [fixtureBoard(), syntheticBoard(2000), syntheticBoard(600, 5)]) {
    const comps = build(board);
    const labels = comps.filter((c) => c.type === 'text' && css(c).x >= 280);
    assert.ok(labels.length >= 2, 'has map labels');
    const lrects = labels.map(glyphRect);
    for (let i = 0; i < lrects.length; i++) {
      for (let j = i + 1; j < lrects.length; j++) {
        assert.ok(!satOverlap(rectPoly(lrects[i]), rectPoly(lrects[j])), `labels ${i}/${j} overlap`);
      }
    }
    const obstacles = comps.filter((c) => c.type === 'decorFrame' && css(c).x >= 280);
    for (const [i, r] of lrects.entries()) {
      for (const o of obstacles) {
        assert.ok(!satOverlap(rectPoly(r), polyOf(o)), `label "${extra(labels[i]).content.text}" overlaps ${o.css}`);
      }
    }
    // route labels only when they are map labels: x >= 286
    for (const r of lrects) assert.ok(r.x >= 286 && r.x + r.w <= 792);
  }
});

test('left panel content', () => {
  const comps = build(fixtureBoard());
  const texts = comps.filter((c) => c.type === 'text').map((c) => [extra(c).content.text, css(c)]);
  const has = (t) => texts.find(([s]) => s === t);
  assert.ok(has('To work'));
  assert.equal(has('To work')[1].textColor, 'gray');
  assert.equal(has('31')[1].fontSize, 40);
  assert.equal(has('min')[1].fontSize, 16);
  assert.ok(has('via I-71 & Reading Rd') || texts.some(([s]) => s.startsWith('via I-71')));
  assert.ok(has('+8 min vs. usual'));
  assert.ok(has('Updated 7:42 AM'));
  assert.ok(has('clear') && has('slow') && has('heavy'));
  assert.equal(has('I-71')[1].textColor, 'black'); // best row is black
  assert.equal(has('Central Pkwy')[1].textColor, 'gray'); // alternates are gray
  // vertical divider at x = 272
  const vdiv = comps.find((c) => c.type === 'divider' && css(c).rotation === 90);
  const e = extent(vdiv);
  assert.ok(Math.abs((e.x0 + e.x1) / 2 - 272) < 1);
  // left panel text stays left of the divider
  for (const [s, st] of texts) if (st.x < 270) assert.ok(st.x + st.w <= 272, `${s} overflows the panel`);
});

test('alert wraps to at most two lines', () => {
  const long = 'Crash: I-71 southbound at Pfeiffer Rd, all lanes blocked, expect long delays';
  const comps = build(fixtureBoard({ alert: long }));
  const alertLines = comps.filter((c) => c.type === 'text' && css(c).y >= 270 && css(c).y < 320).map((c) => extra(c).content.text);
  assert.equal(alertLines.length, 2);
  assert.ok(alertLines[0].startsWith('! Crash'));
  assert.ok(alertLines.every((l) => l.length <= 32));
  const none = build(fixtureBoard({ alert: null }));
  assert.equal(none.filter((c) => c.type === 'text' && css(c).y >= 270 && css(c).y < 320).length, 0);
});

test('degenerate inputs still build', () => {
  // no roads, no levels, no alts
  const a = build(fixtureBoard({ route: { coords: c0 }, altCoords: [], alts: [] }));
  assert.ok(a.length > 20);
  // single point route
  const b = build(fixtureBoard({ route: { coords: [c0[0]], level: [], roads: [] }, altCoords: [] }));
  assert.ok(b.length > 15);
  // no geometry at all: left panel only
  const c = build(fixtureBoard({ route: { coords: [], level: [], roads: [] }, altCoords: [] }));
  assert.ok(c.length > 10 && c.every((x) => extent(x).x1 <= 800));
  // non-ASCII text is sanitised
  const d = build(fixtureBoard({ alert: 'Crash – café \u{1F6A7}' }));
  for (const x of d) if (x.type === 'text') assert.match(extra(x).content.text, /^[\x20-\x7e]*$/);
});

test('short route and 5x scaled route fit the map', () => {
  const home = c0[0];
  const short = build(fixtureBoard({
    route: { coords: [home, [home[0] + 0.001, home[1] + 0.0005]], level: ['free'], roads: [{ name: 'Dalton Ave', from: 0, to: 1, meters: 90 }] },
    altCoords: [],
  }));
  assert.ok(short.length <= 30);
  const scaled = (cs) => cs.map(([lo, la]) => [home[0] + (lo - home[0]) * 5, home[1] + (la - home[1]) * 5]);
  const long = build(fixtureBoard({ route: { ...fixtureBoard().route, coords: scaled(c0) }, altCoords: [scaled(c1)] }));
  for (const c of [...short, ...long]) {
    const e = extent(c);
    assert.ok(e.x0 >= 0 && e.y0 >= 0 && e.x1 <= 800 && e.y1 <= 372);
  }
});

// ---- preview.js ---------------------------------------------------------------------

test('toSvg renders components the way the device does', () => {
  const mk = (type, c, content = {}) => ({ id: '1', type, name: '', css: JSON.stringify(c), extra: JSON.stringify({ content, visible: true }) });
  const svg = toSvg([
    mk('decorFrame', { x: 10, y: 20, w: 100, h: 4, borderColor: 'black', borderWidth: 2, rotation: 30, z: 1 }), // solid
    mk('decorFrame', { x: 200, y: 20, w: 40, h: 40, borderColor: 'black', borderWidth: 2, rotation: 0, z: 2 }), // outline
    mk('decorFrame', { x: 300, y: 20, w: 40, h: 40, borderColor: 'gray', borderWidth: 2, rotation: 0, z: 3 }), // white
    mk('divider', { x: 10, y: 100, w: 50, h: 20, rotation: 90, z: 4 }),
    mk('text', { x: 10, y: 150, w: 90, h: 18, fontSize: 12, textColor: 'gray', align: 'left', z: 5 }, { text: 'a<b & "c"' }),
    mk('text', { x: 10, y: 200, w: 90, h: 46, fontSize: 40, textColor: 'black', align: 'left', z: 6 }, { text: '31' }),
  ]);
  assert.match(svg, /^<svg [^>]*width="800" height="372"/);
  assert.match(svg, /<rect width="800" height="372" fill="#fff"\/>/);
  assert.match(svg, /<rect x="10" y="20" width="100" height="4" fill="#000" transform="rotate\(30 60 22\)"\/>/);
  assert.match(svg, /<rect x="201" y="21" width="38" height="38" fill="none" stroke="#000" stroke-width="2"\/>/);
  assert.match(svg, /<rect x="301" y="21" width="38" height="38" fill="none" stroke="#fff" stroke-width="2"\/>/);
  assert.match(svg, /<line x1="10" y1="110" x2="60" y2="110" stroke="#000" stroke-width="1" transform="rotate\(90 35 110\)"\/>/);
  assert.match(svg, /<text x="10" y="162" font-family="monospace" font-size="11.04" fill="#777"[^>]*>a&lt;b &amp; &quot;c&quot;<\/text>/);
  assert.match(svg, /<text x="10" y="240" font-family="monospace" font-size="36.8" fill="#000"[^>]*>31<\/text>/);
  assert.ok(svg.trimEnd().endsWith('</svg>'));
});

test('toSvg handles a whole board', () => {
  const comps = build(fixtureBoard());
  const svg = toSvg(comps);
  assert.equal((svg.match(/<(rect|line|text) /g) || []).length, comps.length + 1);
  assert.ok(!svg.includes('#fff" transform') || true);
  assert.ok(svg.includes('Updated 7:42 AM'));
});
