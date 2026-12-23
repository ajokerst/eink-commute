// OSRM alternatives -> candidate Route objects (see CONTRACT.md).

const MIN_ROAD_M = 800;

const WORD_MAP = [
  [/\bRoad\b/g, 'Rd'],
  [/\bDrive\b/g, 'Dr'],
  [/\bStreet\b/g, 'St'],
  [/\bAvenue\b/g, 'Ave'],
  [/\bParkway\b/g, 'Pkwy'],
  [/\bBoulevard\b/g, 'Blvd'],
  [/\bHighway\b/g, 'Hwy'],
  [/\bLane\b/g, 'Ln'],
  [/\bCourt\b/g, 'Ct'],
  [/\bCircle\b/g, 'Cir'],
  [/\bPlace\b/g, 'Pl'],
];

/** "I 71" -> "I-71"; "US 22; SR 3" -> "US-22"; "SR 126" -> "OH-126". Takes the first ref. */
export function normalizeRef(ref) {
  if (!ref || typeof ref !== 'string') return '';
  const first = ref.split(/[;,]/)[0].trim();
  if (!first) return '';
  const m = first.match(/^([A-Za-z]+)[\s-]*(\d+[A-Za-z]?)$/);
  if (!m) return first;
  let prefix = m[1].toUpperCase();
  if (prefix === 'SR' || prefix === 'OH') prefix = 'OH';
  return `${prefix}-${m[2]}`;
}

/** "North Central Avenue" -> "Central Ave", "Central Parkway" -> "Central Pkwy". */
export function shortenName(name) {
  if (!name || typeof name !== 'string') return '';
  let s = name.trim().replace(/\s+/g, ' ');
  s = s.replace(/^(North|South|East|West)\s+(?=\S)/i, '');
  for (const [re, rep] of WORD_MAP) s = s.replace(re, rep);
  return s;
}

/** Display name for an OSRM step: ref wins, else the shortened street name, else ''. */
export function stepRoadName(step) {
  return normalizeRef(step.ref) || shortenName(step.name);
}

export function isFreeway(name) {
  return /^I-\d/.test(name);
}

function dist2(a, b) {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

/** Nearest coords index to `pt`, searching forward from `start` (monotonic). */
function nearestIndex(coords, pt, start) {
  let best = start;
  let bestD = Infinity;
  for (let i = start; i < coords.length; i++) {
    const d = dist2(coords[i], pt);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

export function buildRoads(osrmRoute) {
  const coords = osrmRoute.geometry.coordinates;
  const steps = (osrmRoute.legs ?? []).flatMap((l) => l.steps ?? []);
  if (!steps.length || coords.length < 2) return [];

  // 1. each step -> {name, from, to, meters}
  const pieces = [];
  let cursor = 0;
  const starts = steps.map((s) => {
    cursor = nearestIndex(coords, s.maneuver.location, cursor);
    return cursor;
  });
  for (let i = 0; i < steps.length; i++) {
    const from = starts[i];
    const to = i + 1 < steps.length ? starts[i + 1] : coords.length - 1;
    pieces.push({ name: stepRoadName(steps[i]), from, to, meters: steps[i].distance ?? 0 });
  }

  const mergeEqual = (list) => {
    const out = [];
    for (const p of list) {
      const last = out[out.length - 1];
      if (last && last.name === p.name) {
        last.to = Math.max(last.to, p.to);
        last.meters += p.meters;
      } else out.push({ ...p });
    }
    return out;
  };

  // 2. merge consecutive same-name steps, drop short/unnamed ones, merge again
  const major = mergeEqual(mergeEqual(pieces).filter((p) => p.name && p.meters >= MIN_ROAD_M));
  return major.map((p) => ({ name: p.name, from: p.from, to: p.to, meters: Math.round(p.meters) }));
}

export function buildVia(roads) {
  const longest = (list) => list.reduce((b, r) => (!b || r.meters > b.meters ? r : b), null);
  // sum per name so a road that appears in two pieces counts as one
  const totals = new Map();
  for (const r of roads) totals.set(r.name, (totals.get(r.name) ?? 0) + r.meters);
  const list = [...totals].map(([name, meters]) => ({ name, meters }));
  const street = longest(list.filter((r) => !isFreeway(r.name)));
  const freeway = longest(list.filter((r) => isFreeway(r.name)));
  const names = [street?.name, freeway?.name].filter(Boolean);
  if (!names.length) return 'Direct';
  return names.join(' & ');
}

export function dedupeRoutes(routes) {
  const kept = [];
  for (const r of routes) {
    const dup = kept.some((k) => k.via === r.via && Math.abs(k.baseSec - r.baseSec) < 30);
    if (!dup) kept.push(r);
  }
  return kept.map((r, i) => ({ ...r, id: `r${i}` }));
}

export function routesFromOsrm(json) {
  const raw = (json.routes ?? []).map((r) => {
    const roads = buildRoads(r);
    return {
      id: '',
      coords: r.geometry.coordinates,
      baseSec: r.duration,
      meters: r.distance,
      roads,
      via: buildVia(roads),
    };
  });
  return dedupeRoutes(raw);
}

export async function getRoutes(from, to, { osrmUrl, fetch = globalThis.fetch } = {}) {
  if (!osrmUrl) throw new Error('OSRM_URL is not set; cannot compute routes.');
  const base = String(osrmUrl).replace(/\/+$/, '');
  const url = `${base}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}` +
    '?alternatives=3&overview=full&geometries=geojson&steps=true';
  let res;
  try {
    res = await fetch(url);
  } catch (e) {
    throw new Error(`Could not reach the OSRM server at ${base} (${e.message}). Check OSRM_URL and that OSRM is running.`);
  }
  if (!res.ok) {
    throw new Error(`OSRM server at ${base} answered HTTP ${res.status}. Check OSRM_URL.`);
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    throw new Error(`OSRM server at ${base} returned invalid JSON (${e.message}). Check OSRM_URL.`);
  }
  if (json.code !== 'Ok') {
    throw new Error(`OSRM returned ${json.code}${json.message ? `: ${json.message}` : ''}. Check OSRM_URL and that the map data covers both places.`);
  }
  const routes = routesFromOsrm(json);
  if (!routes.length) throw new Error('OSRM returned no routes. Check OSRM_URL and the Home/Work locations.');
  return routes;
}
