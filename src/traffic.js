// OHGO fetch + matching of travel delays / incidents onto a Route (see CONTRACT.md).

const OHGO = 'https://publicapi.ohgo.com/api/v1';
const DELAY_RADIUS_M = 250;
const INCIDENT_RADIUS_M = 150;
const DELAY_SPREAD_M = 1500;      // levels spread this far either side of the nearest point
const INCIDENT_SPREAD_M = 500;
const INCIDENT_DELAY_SEC = 180;
const MAX_HEADING_DIFF = 60;
const MAX_PAGES = 10;
const DEFAULT_REGION = 'columbus';  // OHGO_REGION overrides

// ---------- fetching ----------

function lowerKeys(o) {
  const m = new Map();
  for (const k of Object.keys(o ?? {})) m.set(k.toLowerCase(), o[k]);
  return m;
}

/** Case-insensitive field getter: get(item, 'delayTime') works for delayTime / DelayTime. */
export function field(item, name) {
  if (!item) return undefined;
  if (item[name] !== undefined) return item[name];
  const pascal = name[0].toUpperCase() + name.slice(1);
  if (item[pascal] !== undefined) return item[pascal];
  return lowerKeys(item).get(name.toLowerCase());
}

function resultsOf(json) {
  if (Array.isArray(json)) return json;
  return json?.results ?? json?.Results ?? [];
}

function nextLink(json) {
  const links = json?.links ?? json?.Links;
  if (!Array.isArray(links)) return null;
  const l = links.find((x) => /next/i.test(field(x, 'rel') ?? ''));
  return l ? (field(l, 'href') ?? null) : null;
}

async function getAll(url, headers, fetch, what) {
  const out = [];
  let next = url;
  for (let page = 0; next && page < MAX_PAGES; page++) {
    let res;
    try {
      res = await fetch(next, { headers });
    } catch (e) {
      throw new Error(`OHGO ${what} request failed: ${e.message}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`OHGO API key rejected (HTTP ${res.status}). Check OHGO_API_KEY.`);
    }
    if (!res.ok) throw new Error(`OHGO ${what} request failed: HTTP ${res.status}`);
    let json;
    try {
      json = await res.json();
    } catch (e) {
      throw new Error(`OHGO ${what} returned invalid JSON: ${e.message}`);
    }
    out.push(...resultsOf(json));
    const n = nextLink(json);
    // the API key is sent with every page, so only follow links that stay on OHGO
    next = n && n !== next && n.startsWith(`${new URL(OHGO).origin}/`) ? n : null;
  }
  return out;
}

function inBbox(item, bbox) {
  if (!bbox) return true;
  const b = Array.isArray(bbox)
    ? { minLon: bbox[0], minLat: bbox[1], maxLon: bbox[2], maxLat: bbox[3] }
    : bbox;
  const lat = Number(field(item, 'latitude'));
  const lon = Number(field(item, 'longitude'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
}

/**
 * bbox (optional) is [minLon, minLat, maxLon, maxLat] or {minLon,minLat,maxLon,maxLat};
 * items outside it are dropped client-side.
 */
export async function fetchTraffic({ apiKey, fetch = globalThis.fetch, bbox, region = DEFAULT_REGION } = {}) {
  if (!apiKey) throw new Error('OHGO API key is not set (OHGO_API_KEY).');
  const headers = { Authorization: `APIKEY ${apiKey}`, Accept: 'application/json' };
  const where = `region=${encodeURIComponent(region)}`;
  const [delays, incidents] = await Promise.all([
    getAll(`${OHGO}/travel-delays?${where}`, headers, fetch, 'travel-delays'),
    getAll(`${OHGO}/incidents?${where}`, headers, fetch, 'incidents'),
  ]);
  return {
    delays: delays.filter((d) => inBbox(d, bbox)),
    incidents: incidents.filter((d) => inBbox(d, bbox)),
    fetchedAt: Date.now(),
  };
}

// ---------- geometry ----------

const M_PER_DEG = 111320;

/** Build per-route projection helpers (equirectangular about the route's mean latitude). */
function projector(coords) {
  let lat0 = 0;
  for (const c of coords) lat0 += c[1];
  lat0 /= coords.length || 1;
  const kx = Math.cos((lat0 * Math.PI) / 180) * M_PER_DEG;
  const ky = M_PER_DEG;
  return {
    xy: (lon, lat) => [lon * kx, lat * ky],
  };
}

/**
 * Prepare a route for matching: projected points, segment lengths, cumulative distance.
 * Cached per coords array.
 */
const prepCache = new WeakMap();
function prepare(route) {
  const hit = prepCache.get(route.coords);
  if (hit) return hit;
  const { xy } = projector(route.coords);
  const pts = route.coords.map((c) => xy(c[0], c[1]));
  const segLen = [];
  const cum = [0];
  const heading = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dy = pts[i + 1][1] - pts[i][1];
    const len = Math.hypot(dx, dy);
    segLen.push(len);
    cum.push(cum[i] + len);
    // compass bearing: 0 = north, 90 = east
    heading.push(((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360);
  }
  const p = { xy, pts, segLen, cum, heading, total: cum[cum.length - 1] };
  prepCache.set(route.coords, p);
  return p;
}

/** Distance (m) from point to segment i, plus the along-route distance of the projection. */
function distToSegment(prep, i, px, py) {
  const [ax, ay] = prep.pts[i];
  const [bx, by] = prep.pts[i + 1];
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return { d: Math.hypot(px - cx, py - cy), along: prep.cum[i] + t * prep.segLen[i] };
}

const DIRS = {
  northbound: 0, nb: 0, north: 0,
  eastbound: 90, eb: 90, east: 90,
  southbound: 180, sb: 180, south: 180,
  westbound: 270, wb: 270, west: 270,
};

/** Bearing for a direction word, or null for "Both"/unknown (always agrees). */
export function directionBearing(dir) {
  if (typeof dir !== 'string') return null;
  const b = DIRS[dir.trim().toLowerCase()];
  return b === undefined ? null : b;
}

function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Nearest segment within `radius` metres whose heading agrees with `dir`.
 * Returns { d, along, seg } or null.
 */
function locate(prep, lon, lat, radius, dir) {
  const [px, py] = prep.xy(lon, lat);
  const want = directionBearing(dir);
  let best = null;
  for (let i = 0; i < prep.segLen.length; i++) {
    // cheap reject using the bounding box of the segment
    const [ax, ay] = prep.pts[i];
    const [bx, by] = prep.pts[i + 1];
    if (px < Math.min(ax, bx) - radius || px > Math.max(ax, bx) + radius ||
        py < Math.min(ay, by) - radius || py > Math.max(ay, by) + radius) continue;
    if (prep.segLen[i] === 0) continue;
    const r = distToSegment(prep, i, px, py);
    if (r.d > radius) continue;
    if (want !== null && angleDiff(prep.heading[i], want) > MAX_HEADING_DIFF) continue;
    if (!best || r.d < best.d) best = { d: r.d, along: r.along, seg: i };
  }
  return best;
}

// ---------- matching ----------

const RANK = { free: 0, slow: 1, jam: 2 };

export function levelFromSpeeds(item) {
  const cur = Number(field(item, 'currentAvgSpeed'));
  const norm = Number(field(item, 'normalAvgSpeed'));
  let ratio = null;
  if (Number.isFinite(cur) && Number.isFinite(norm) && norm > 0) ratio = cur / norm;
  else {
    // fall back on travel time vs delay: normal time = travelTime - delayTime
    const tt = Number(field(item, 'travelTime'));
    const dl = Number(field(item, 'delayTime'));
    if (Number.isFinite(tt) && tt > 0 && Number.isFinite(dl)) ratio = Math.max(0, tt - dl) / tt;
  }
  if (ratio === null) return 'free';
  if (ratio < 0.45) return 'jam';
  if (ratio < 0.75) return 'slow';
  return 'free';
}

function raise(level, from, to, floor) {
  for (let i = from; i < to; i++) {
    if (RANK[floor] > RANK[level[i]]) level[i] = floor;
  }
}

/** Raise all segments whose midpoint is within `spread` metres (along the route) of `along`. */
function spreadLevel(level, prep, along, spread, floor) {
  for (let i = 0; i < level.length; i++) {
    const mid = prep.cum[i] + prep.segLen[i] / 2;
    if (Math.abs(mid - along) <= spread || (prep.cum[i] <= along && along <= prep.cum[i + 1])) {
      raise(level, i, i + 1, floor);
    }
  }
}

export function incidentText(inc) {
  const cat = field(inc, 'category');
  const loc = field(inc, 'location');
  const desc = field(inc, 'description');
  const parts = [];
  if (cat && loc) return `${cat}: ${loc}`;
  if (cat) parts.push(cat);
  if (loc) parts.push(loc);
  if (!parts.length && desc) parts.push(desc);
  return parts.join(': ') || 'Incident';
}

/**
 * Match OHGO delays / incidents to a route.
 * See CONTRACT.md. Incidents also respect their direction field (when it is a compass direction),
 * so a crash on the opposite carriageway is not reported.
 */
export function applyTraffic(route, feed) {
  const segCount = Math.max(0, route.coords.length - 1);
  const level = new Array(segCount).fill('free');
  const out = { level, delaySec: 0, incidents: [], matched: [] };
  if (segCount === 0) return out;
  const prep = prepare(route);

  const seen = new Set();
  for (const item of feed?.delays ?? []) {
    const lat = Number(field(item, 'latitude'));
    const lon = Number(field(item, 'longitude'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const id = field(item, 'id');
    if (id !== undefined && seen.has(id)) continue;
    const hit = locate(prep, lon, lat, DELAY_RADIUS_M, field(item, 'direction'));
    if (!hit) continue;
    if (id !== undefined) seen.add(id);
    const lv = levelFromSpeeds(item);
    const delayMin = Math.max(0, Number(field(item, 'delayTime')) || 0);
    spreadLevel(level, prep, hit.along, DELAY_SPREAD_M, lv);
    out.delaySec += delayMin * 60;
    out.matched.push({
      id,
      road: field(item, 'routeName') ?? field(item, 'location') ?? '',
      dir: field(item, 'direction') ?? '',
      level: lv,
      delayMin,
    });
  }

  const seenInc = new Set();
  for (const inc of feed?.incidents ?? []) {
    const lat = Number(field(inc, 'latitude'));
    const lon = Number(field(inc, 'longitude'));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const id = field(inc, 'id');
    if (id !== undefined && seenInc.has(id)) continue;
    const hit = locate(prep, lon, lat, INCIDENT_RADIUS_M, field(inc, 'direction'));
    if (!hit) continue;
    if (id !== undefined) seenInc.add(id);
    spreadLevel(level, prep, hit.along, INCIDENT_SPREAD_M, 'slow');
    out.delaySec += INCIDENT_DELAY_SEC;
    out.incidents.push({ text: incidentText(inc), at: [lon, lat] });
  }
  return out;
}
