// BoardData -> SwitchBot e-ink components (800 x 372 custom page).
//
// Device rules (see CONTRACT.md): only black decorFrame borders render; a solid bar is a
// decorFrame with h = 2 * borderWidth; rotation is about the box centre; text is left
// aligned only; budget <= 90 components and <= 30 KB of JSON.
//
// The map is generic: real lon/lat geometry is projected into the map area (fit to the
// bounding box of the best route + alternates), simplified with Douglas-Peucker in pixels,
// and drawn as rotated solid bars (best route) and native dividers (alternates).

export const WIDTH = 800;
export const HEIGHT = 372;
export const BW = { free: 2, slow: 4, jam: 7 };
export const LIMITS = { maxComponents: 90, maxBytes: 30000, maxBestBars: 32, maxAltDividers: 10, maxRoadLabels: 4 };

const MAP = { x0: 288, y0: 8, x1: 792, y1: 364, pad: 14 };
const LEVEL_NUM = { free: 0, slow: 1, jam: 2 };
const LEVEL_BW = [BW.free, BW.slow, BW.jam];
const BEST_TOL = 3; // px, Douglas-Peucker for the best route
const ALT_TOL = 5; // px, Douglas-Peucker for alternates

// ---------------------------------------------------------------------------------------
// small helpers

const clean = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const cut = (s, max) => (s.length <= max ? s : max > 3 ? s.slice(0, max - 2).trimEnd() + '..' : s.slice(0, max));

const textWidth = (len, size) => Math.ceil(len * 0.6 * size) + 6;

const normAngle = (dx, dy) => ((Math.round((Math.atan2(dy, dx) * 180) / Math.PI) % 180) + 180) % 180;

/** Rotated extent {x0,y0,x1,y1} of a component's box (rotation about the box centre). */
export function extent(comp) {
  const css = typeof comp.css === 'string' ? JSON.parse(comp.css) : comp.css;
  const { x, y, w, h } = css;
  const rot = ((css.rotation || 0) * Math.PI) / 180;
  const cx = x + w / 2, cy = y + h / 2;
  const ex = (Math.abs(Math.cos(rot)) * w + Math.abs(Math.sin(rot)) * h) / 2;
  const ey = (Math.abs(Math.sin(rot)) * w + Math.abs(Math.cos(rot)) * h) / 2;
  return { x0: cx - ex, y0: cy - ey, x1: cx + ex, y1: cy + ey };
}

// ---------------------------------------------------------------------------------------
// component builder

function makeBuilder(idBase) {
  const comps = [];
  const add = (type, css, content = {}) => {
    const n = comps.length + 1;
    comps.push({
      id: String(idBase + n),
      type,
      name: '',
      css: JSON.stringify({ ...css, z: n }),
      extra: JSON.stringify({ dataMode: 'text', source: 'custom', refresh: '1h', content, locked: false, visible: true }),
    });
  };

  const text = (x, y, str, size = 12, gray = false, maxChars = Infinity) => {
    let s = cut(clean(str), maxChars);
    while (s.length > 1 && x + textWidth(s.length, size) > WIDTH) s = cut(s, s.length - 1);
    if (!s) return null;
    const w = textWidth(s.length, size);
    add('text', { x, y, w, h: size + 6, fontSize: size, fontWeight: 400, align: 'left', textColor: gray ? 'gray' : 'black' }, { text: s });
    return { x, y, w, h: size + 6 };
  };

  // box for a bar / divider from p to q. `thick` = half height (bw) for bars, null for dividers.
  const lineBox = (p, q, half, extra) => {
    const dx = q[0] - p[0], dy = q[1] - p[1];
    const L = Math.hypot(dx, dy);
    const len = Math.max(1, Math.round(L + extra));
    const cx = (p[0] + q[0]) / 2, cy = (p[1] + q[1]) / 2;
    return { x: Math.round(cx - len / 2), y: Math.round(cy - half), w: len, h: Math.round(half * 2), rotation: normAngle(dx, dy), L };
  };

  const emitLine = (p, q, half, extra, fn) => fn(lineBox(p, q, half, extra));

  const bar = (p, q, bw, ext = true) =>
    emitLine(p, q, bw, ext ? bw : 0, (b) =>
      add('decorFrame', { x: b.x, y: b.y, w: b.w, h: b.h, borderColor: 'black', borderWidth: bw, rotation: b.rotation }),
    );
  const hair = (p, q) =>
    emitLine(p, q, 10, 1, (b) => add('divider', { x: b.x, y: b.y, w: b.w, h: 20, rotation: b.rotation }));
  const box = (x, y, w, h, bw) => add('decorFrame', { x, y, w, h, borderColor: 'black', borderWidth: bw, rotation: 0 });

  return { comps, add, text, bar, hair, box };
}

// ---------------------------------------------------------------------------------------
// geometry: projection + simplification

function makeProjector(allPts) {
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lon, lat] of allPts) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  const k = Math.cos((((minLat + maxLat) / 2) * Math.PI) / 180);
  const dx = (maxLon - minLon) * k, dy = maxLat - minLat;
  const aw = MAP.x1 - MAP.x0 - 2 * MAP.pad, ah = MAP.y1 - MAP.y0 - 2 * MAP.pad;
  const sx = dx > 1e-12 ? aw / dx : Infinity, sy = dy > 1e-12 ? ah / dy : Infinity;
  let scale = Math.min(sx, sy);
  if (!Number.isFinite(scale)) scale = 1;
  const offX = MAP.x0 + MAP.pad + (aw - dx * scale) / 2;
  const offY = MAP.y0 + MAP.pad + (ah - dy * scale) / 2;
  return ([lon, lat]) => [offX + (lon - minLon) * k * scale, offY + (maxLat - lat) * scale];
}

function distToSeg(p, a, b) {
  const vx = b[0] - a[0], vy = b[1] - a[1];
  const l2 = vx * vx + vy * vy;
  let t = l2 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * vx), p[1] - (a[1] + t * vy));
}

/** Douglas-Peucker on pts[], keeping every index in `forced` (sorted, includes first & last). */
function simplify(pts, forced, tol) {
  const keep = new Set(forced);
  for (let f = 0; f + 1 < forced.length; f++) {
    const stack = [[forced[f], forced[f + 1]]];
    while (stack.length) {
      const [a, b] = stack.pop();
      if (b - a < 2) continue;
      let best = -1, bd = tol;
      for (let i = a + 1; i < b; i++) {
        const d = distToSeg(pts[i], pts[a], pts[b]);
        if (d > bd) { bd = d; best = i; }
      }
      if (best >= 0) {
        keep.add(best);
        stack.push([a, best], [best, b]);
      }
    }
  }
  return [...keep].sort((a, b) => a - b);
}

/** Drops consecutive (near-)duplicate points. Returns { pts, orig } (orig = original index of each kept point). */
function dedupe(pts) {
  const out = [], orig = [];
  for (let i = 0; i < pts.length; i++) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(pts[i][0] - last[0], pts[i][1] - last[1]) >= 0.5) {
      out.push(pts[i]);
      orig.push(i);
    }
  }
  if (out.length === 1) { out.push(pts[pts.length - 1]); orig.push(pts.length - 1); }
  return { pts: out, orig };
}

/** Absorbs level runs shorter than minRun px into their longer neighbour. lv: number per segment. */
function smoothLevels(pts, lv, minRun) {
  const runs = [];
  for (let i = 0; i < lv.length; i++) {
    const len = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    const r = runs[runs.length - 1];
    if (r && r.lv === lv[i]) { r.end = i + 1; r.len += len; } else runs.push({ lv: lv[i], start: i, end: i + 1, len });
  }
  for (;;) {
    if (runs.length < 2) break;
    let si = -1, sl = minRun;
    for (let i = 0; i < runs.length; i++) if (runs[i].len < sl) { sl = runs[i].len; si = i; }
    if (si < 0) break;
    const L = runs[si - 1], R = runs[si + 1];
    const into = !R || (L && L.len >= R.len) ? si - 1 : si + 1;
    runs[into].len += runs[si].len;
    runs[into].start = Math.min(runs[into].start, runs[si].start);
    runs[into].end = Math.max(runs[into].end, runs[si].end);
    runs.splice(si, 1);
    // coalesce equal neighbours
    for (let i = runs.length - 1; i > 0; i--) {
      if (runs[i].lv === runs[i - 1].lv) {
        runs[i - 1].end = runs[i].end;
        runs[i - 1].len += runs[i].len;
        runs.splice(i, 1);
      }
    }
  }
  const out = new Array(lv.length);
  for (const r of runs) for (let i = r.start; i < r.end; i++) out[i] = r.lv;
  return out;
}

/** Best-route polyline -> [{ p, q, bw, a, b }] simplified segments (a,b = original index range). */
function bestSegments(px, levels, tolScale) {
  const { pts, orig } = dedupe(px);
  const nSeg = pts.length - 1;
  let lv = new Array(nSeg).fill(0);
  for (let j = 0; j < nSeg; j++) {
    let m = 0;
    for (let i = orig[j]; i < orig[j + 1]; i++) m = Math.max(m, levels[i] ?? 0);
    lv[j] = m;
  }
  const tol = BEST_TOL * tolScale;
  lv = smoothLevels(pts, lv, tol * 2);
  const forced = [0];
  for (let j = 1; j < nSeg; j++) if (lv[j] !== lv[j - 1]) forced.push(j);
  forced.push(nSeg);
  const keep = simplify(pts, forced, tol);
  const segs = [];
  for (let k = 0; k + 1 < keep.length; k++) {
    let m = 0;
    for (let j = keep[k]; j < keep[k + 1]; j++) m = Math.max(m, lv[j]);
    segs.push({ p: pts[keep[k]], q: pts[keep[k + 1]], bw: LEVEL_BW[m], a: orig[keep[k]], b: orig[keep[k + 1]] });
  }
  return segs;
}

function altSegments(px, tolScale, maxDiv) {
  const { pts } = dedupe(px);
  if (pts.length < 2) return [];
  let tol = ALT_TOL * tolScale, keep;
  for (let i = 0; i < 60; i++) {
    keep = simplify(pts, [0, pts.length - 1], tol);
    if (keep.length - 1 <= maxDiv) break;
    tol *= 1.3;
  }
  const out = [];
  for (let k = 0; k + 1 < keep.length; k++) out.push({ p: pts[keep[k]], q: pts[keep[k + 1]] });
  return out.slice(0, maxDiv);
}

// ---------------------------------------------------------------------------------------
// label placement

const LABEL_BOUNDS = { x0: 286, y0: 8, x1: 792, y1: 364 };

function makeObstacles() {
  const segs = [], rects = [], labels = [];
  const hitsRect = (r, o, m) => r.x < o.x + o.w + m && r.x + r.w > o.x - m && r.y < o.y + o.h + m && r.y + r.h > o.y - m;
  const collides = (r) => {
    if (r.x < LABEL_BOUNDS.x0 || r.y < LABEL_BOUNDS.y0 || r.x + r.w > LABEL_BOUNDS.x1 || r.y + r.h > LABEL_BOUNDS.y1) return true;
    for (const l of labels) if (hitsRect(r, l, 3)) return true;
    for (const o of rects) if (hitsRect(r, o, 2)) return true;
    for (const s of segs) {
      const m = s.r + 2;
      const L = Math.hypot(s.q[0] - s.p[0], s.q[1] - s.p[1]);
      const n = Math.max(1, Math.ceil(L / 2));
      for (let i = 0; i <= n; i++) {
        const x = s.p[0] + ((s.q[0] - s.p[0]) * i) / n, y = s.p[1] + ((s.q[1] - s.p[1]) * i) / n;
        if (x > r.x - m && x < r.x + r.w + m && y > r.y - m && y < r.y + r.h + m) return true;
      }
    }
    return false;
  };
  return { segs, rects, labels, collides };
}

/** Arc-length point + unit tangent at fraction f along px[a..b]. */
function pointAlong(px, a, b, f) {
  a = Math.max(0, Math.min(px.length - 1, a));
  b = Math.max(0, Math.min(px.length - 1, b));
  if (b <= a) b = Math.min(px.length - 1, a + 1);
  let total = 0;
  for (let i = a; i < b; i++) total += Math.hypot(px[i + 1][0] - px[i][0], px[i + 1][1] - px[i][1]);
  if (total < 1e-6) return null;
  let want = total * f;
  for (let i = a; i < b; i++) {
    const dx = px[i + 1][0] - px[i][0], dy = px[i + 1][1] - px[i][1];
    const l = Math.hypot(dx, dy);
    if (want <= l || i === b - 1) {
      const t = l ? Math.min(1, want / l) : 0;
      return { p: [px[i][0] + dx * t, px[i][1] + dy * t], t: l ? [dx / l, dy / l] : [1, 0], total };
    }
    want -= l;
  }
  return null;
}

// ---------------------------------------------------------------------------------------
// left panel

function leftPanel(b, data) {
  const best = data.best || {};
  const alts = Array.isArray(data.alts) ? data.alts : [];
  b.text(24, 18, data.title || 'Commute', 16, true, 24);
  const mins = String(Math.round(best.min ?? 0));
  b.text(22, 40, mins, 40);
  b.text(24 + mins.length * 24 + 6, 62, 'min', 16);
  b.text(24, 92, best.via ? `via ${best.via}` : '', 16, false, 24);
  b.text(24, 114, best.delayMin > 0 ? `+${Math.round(best.delayMin)} min vs. usual` : 'Normal traffic', 12, true, 30);
  b.hair([24, 140], [250, 140]);

  const rows = [best, ...alts].slice(0, 3);
  let y = 150;
  rows.forEach((r, i) => {
    const gray = i !== 0;
    let short = r.short || String(r.via || '').split(' & ')[0];
    if (short.length > 12) short = short.replace(/\s+(Ave|Rd|St|Dr|Blvd|Pkwy|Ln|Hwy|Fwy|Way|Ct|Pl)$/i, '');
    b.text(24, y, short, 16, gray, 12);
    const mt = `${Math.round(r.min ?? 0)} min`;
    b.text(150, y, mt, 16, gray);
    if (r.delayMin > 0) b.text(Math.max(222, 150 + Math.ceil(mt.length * 9.6) + 8), y + 3, `+${Math.round(r.delayMin)}`, 12, true);
    y += 26;
  });
  b.hair([24, 232], [250, 232]);

  let x = 24;
  for (const [lvl, word] of [['free', 'clear'], ['slow', 'slow'], ['jam', 'heavy']]) {
    b.bar([x, 254], [x + 18, 254], BW[lvl], false);
    b.text(x + 24, 247, word, 12, true);
    x += 76;
  }

  if (data.alert) {
    const a = '! ' + clean(data.alert), max = 32;
    let at = a.length <= max ? a.length : a.lastIndexOf(' ', max);
    if (at <= 0) at = max;
    b.text(24, 274, a.slice(0, at), 12, false, max);
    const rest = a.slice(at).trim();
    if (rest) b.text(34, 290, rest, 12, false, max - 1);
  }
  if (data.notice) b.text(24, 314, clean(data.notice), 12, false, 32);   // e.g. "Rescan SwitchBot login by Mon"
  b.text(24, 336, data.updated || '', 12, true, 32);
  b.hair([272, 18], [272, 354]);
}

// ---------------------------------------------------------------------------------------
// assemble one attempt

function prepare(data) {
  const route = data.route || {};
  const coords = (route.coords || []).filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]));
  const altCoords = (data.altCoords || []).map((a) => (a || []).filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))).filter((a) => a.length >= 2);
  const all = [...coords, ...altCoords.flat()];
  if (!all.length) return { empty: true };
  const proj = makeProjector(all);
  const px = coords.map(proj);
  const levels = new Array(Math.max(0, coords.length - 1)).fill(0);
  (route.level || []).forEach((l, i) => { if (i < levels.length) levels[i] = LEVEL_NUM[l] ?? 0; });
  return { empty: false, px, levels, altPx: altCoords.map((a) => a.map(proj)), roads: route.roads || [] };
}

function pickRoads(geo, maxLabels) {
  // longest piece per distinct name, sorted by meters
  const byName = new Map();
  for (const r of geo.roads) {
    const name = clean(r.name);
    if (!name) continue;
    const cur = byName.get(name);
    if (!cur || r.meters > cur.meters) byName.set(name, { name, from: r.from, to: r.to, meters: r.meters });
  }
  return [...byName.values()].sort((a, b) => b.meters - a.meters).slice(0, maxLabels + 2);
}

function assemble(data, geo, opt, idBase) {
  const b = makeBuilder(idBase);
  leftPanel(b, data);
  let bestBars = 0;
  if (geo.empty) return { comps: b.comps, bestBars };

  const obs = makeObstacles();

  // alternates first (faint), then the best route on top
  for (const ap of geo.altPx) {
    for (const s of altSegments(ap, opt.tolScale, opt.altMax)) {
      b.hair(s.p, s.q);
      obs.segs.push({ p: s.p, q: s.q, r: 0.5 });
    }
  }
  const segs = geo.px.length >= 2 ? bestSegments(geo.px, geo.levels, opt.tolScale) : [];
  for (const s of segs) {
    const before = b.comps.length;
    b.bar(s.p, s.q, s.bw);
    bestBars += b.comps.length - before;
    obs.segs.push({ p: s.p, q: s.q, r: s.bw + 1 });
  }

  // markers
  const start = geo.px[0], end = geo.px[geo.px.length - 1] || start;
  const sx = Math.round(start[0]), sy = Math.round(start[1]), ex = Math.round(end[0]), ey = Math.round(end[1]);
  b.box(sx - 7, sy - 7, 14, 14, 2);
  b.box(ex - 9, ey - 9, 18, 18, 2);
  b.box(ex - 3, ey - 3, 6, 6, 3);
  obs.rects.push({ x: sx - 7, y: sy - 7, w: 14, h: 14 }, { x: ex - 9, y: ey - 9, w: 18, h: 18 });

  if (opt.labels > 0) {
    const FS = 12;
    const SUFFIX = /\s+(Ave|Rd|St|Dr|Blvd|Pkwy|Ln|Hwy|Fwy|Way|Ct|Pl)$/i;
    const place = (str, candidates, maxChars) => {
      const full = cut(clean(str), maxChars);
      const short = full.replace(SUFFIX, '');
      for (const s of new Set([full, short])) {
        if (!s) continue;
        const w = textWidth(s.length, FS);
        const h = FS + 2; // collision height (glyph box)
        for (const c of candidates(w, h)) {
          const r = {
            x: Math.round(Math.max(LABEL_BOUNDS.x0, Math.min(LABEL_BOUNDS.x1 - w, c.x))),
            y: Math.round(Math.max(LABEL_BOUNDS.y0, Math.min(LABEL_BOUNDS.y1 - h, c.y))),
            w,
            h,
          };
          if (!obs.collides(r)) {
            const t = b.text(r.x, r.y - 2, s, FS, false);
            if (t) { obs.labels.push(r); return true; }
          }
        }
      }
      return false;
    };

    // from / to labels: around their markers
    const around = (mx, my, half) => (w, h) => {
      const out = [];
      for (const g of [4, 8]) {
        const d = half + g;
        out.push(
          { x: mx + d, y: my - h / 2 }, { x: mx - d - w, y: my - h / 2 },
          { x: mx - w / 2, y: my - d - h }, { x: mx - w / 2, y: my + d },
          { x: mx + d, y: my - d - h + 4 }, { x: mx - d - w, y: my - d - h + 4 },
          { x: mx + d, y: my + d - 4 }, { x: mx - d - w, y: my + d - 4 },
        );
      }
      return out;
    };
    const fromL = data.from?.label, toL = data.to?.label;
    let used = 0;
    if (toL) used += place(toL, around(ex, ey, 9), 14) ? 1 : 0;
    if (fromL) used += place(fromL, around(sx, sy, 7), 14) ? 1 : 0;

    // road labels: midpoint of the run, offset perpendicular, first free spot wins
    let placed = 0;
    for (const road of pickRoads(geo, opt.labels)) {
      if (placed >= opt.labels) break;
      const candidates = (w, h) => {
        const list = [];
        for (const f of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9]) {
          const pa = pointAlong(geo.px, road.from, road.to, f);
          if (!pa) continue;
          if (f === 0.5 && pa.total < 18) return [];
          const n = [-pa.t[1], pa.t[0]];
          const ext = Math.abs(n[0]) * w / 2 + Math.abs(n[1]) * h / 2;
          for (const off of [10, 14, 20, 28, 36]) {
            for (const side of [-1, 1]) {
              const d = off + ext;
              const cx = pa.p[0] + n[0] * d * side, cy = pa.p[1] + n[1] * d * side;
              list.push({ x: cx - w / 2, y: cy - h / 2, cost: off + 40 * Math.abs(f - 0.5) + (side > 0 ? 0.1 : 0) });
            }
          }
        }
        return list.sort((a, c) => a.cost - c.cost);
      };
      if (place(road.name, candidates, 16)) placed++;
    }
  }
  return { comps: b.comps, bestBars };
}

const byteSize = (comps) => Buffer.byteLength(JSON.stringify(comps));

/**
 * build(BoardData, { idBase }) -> Component[]
 * Enforces <= LIMITS.maxComponents and <= LIMITS.maxBytes by raising the simplification
 * tolerance (and finally dropping alternates / labels) until the page fits.
 */
export function build(data, { idBase = 770000 } = {}) {
  const geo = prepare(data);
  const schedule = [];
  for (let s = 1, i = 0; i < 26; i++, s *= 1.25) schedule.push({ tolScale: s, altMax: LIMITS.maxAltDividers, labels: LIMITS.maxRoadLabels });
  schedule.push({ tolScale: 1e4, altMax: 4, labels: 3 }, { tolScale: 1e4, altMax: 2, labels: 2 }, { tolScale: 1e4, altMax: 0, labels: 0 });
  let last;
  for (const opt of schedule) {
    last = assemble(data, geo, opt, idBase);
    if (last.comps.length <= LIMITS.maxComponents && byteSize(last.comps) <= LIMITS.maxBytes && last.bestBars <= LIMITS.maxBestBars) break;
  }
  return last.comps;
}

export { byteSize };
