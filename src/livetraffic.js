// Optional live traffic from TomTom Routing.
//
// For each OSRM route we ask TomTom for the travel time *along that same route*: the route's own
// points go in as `supportingPoints`, so TomTom reconstructs it instead of picking its own way.
// TomTom answers with live, no-traffic and historic times; the live delay is fed into plan(),
// where the bigger of the OHGO and TomTom delays wins. Off unless a TomTom key is set.
//
// Quota: one request per route per cycle (up to 3), cached for CACHE_MS so the preview and the
// scheduled cycle share answers. 5-minute cycles on weekdays 05:30-21:00 is about 12k requests a
// month; TomTom's published free tier was 20k Routing requests a month (check before relying on it).
// NOT yet verified with a real key from this app: failures only add a warning, never stop a cycle.
import crypto from 'node:crypto';

const API = 'https://api.tomtom.com/routing/1/calculateRoute/';
const CACHE_MS = 4 * 60_000;
const MAX_POINTS = 150;          // supporting points per request
const MIN_GAP_M = 150;           // spacing between supporting points
const MAX_LENGTH_DIFF = 0.15;    // ignore TomTom's answer if its route length is >15% off ours

function metersBetween([lon1, lat1], [lon2, lat2]) {
  const kx = 111320 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180), ky = 110540;
  return Math.hypot((lon2 - lon1) * kx, (lat2 - lat1) * ky);
}

// Thin a [lon,lat] polyline to points at least MIN_GAP_M apart, at most MAX_POINTS, always keeping both ends.
export function supportingPoints(coords, maxPoints = MAX_POINTS, minGap = MIN_GAP_M) {
  if (!Array.isArray(coords) || coords.length < 2) throw new Error('route has no geometry');
  let kept = [coords[0]];
  for (let i = 1; i < coords.length - 1; i++) {
    if (metersBetween(kept[kept.length - 1], coords[i]) >= minGap) kept.push(coords[i]);
  }
  kept.push(coords[coords.length - 1]);
  if (kept.length > maxPoints) {
    const step = (kept.length - 1) / (maxPoints - 1);
    kept = Array.from({ length: maxPoints }, (_, k) => kept[Math.round(k * step)]);
  }
  return kept.map(([lon, lat]) => ({ latitude: +lat.toFixed(6), longitude: +lon.toFixed(6) }));
}

function routeKey(route) {
  const c = route.coords;
  return crypto.createHash('sha1').update(JSON.stringify([c[0], c[c.length - 1], c.length, route.meters ?? 0])).digest('hex');
}

// Read a TomTom summary into { liveSec, noTrafficSec, historicSec, delaySec, meters }. Units: seconds, metres.
export function readSummary(summary) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const liveSec = n(summary?.travelTimeInSeconds);
  if (liveSec == null) throw new Error('TomTom reply has no travel time');
  const noTrafficSec = n(summary.noTrafficTravelTimeInSeconds);
  const historicSec = n(summary.historicTrafficTravelTimeInSeconds);
  let delaySec = n(summary.trafficDelayInSeconds);
  if (delaySec == null) delaySec = noTrafficSec != null ? liveSec - noTrafficSec : 0;
  return { liveSec, noTrafficSec, historicSec, delaySec: Math.max(0, Math.round(delaySec)), meters: n(summary.lengthInMeters) };
}

async function askTomTom(route, { apiKey, fetch }) {
  const c = route.coords;
  const [o, d] = [c[0], c[c.length - 1]];
  const loc = `${o[1]},${o[0]}:${d[1]},${d[0]}`;          // TomTom wants lat,lon
  const q = new URLSearchParams({ key: apiKey, traffic: 'true', travelMode: 'car', routeType: 'fastest',
    computeTravelTimeFor: 'all', routeRepresentation: 'summaryOnly' });
  const r = await fetch(`${API}${loc}/json?${q}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ supportingPoints: supportingPoints(c) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!r.ok) {
    let msg = '';
    try { const j = await r.json(); msg = j?.detailedError?.message || j?.error?.description || ''; } catch { /* not JSON */ }
    throw new Error(`HTTP ${r.status}${msg ? ': ' + String(msg).slice(0, 120) : ''}`);
  }
  const j = await r.json();
  const summary = j?.routes?.[0]?.summary;
  if (!summary) throw new Error('reply has no route');
  return readSummary(summary);
}

// routes: OSRM routes ({ id, coords:[[lon,lat],...], meters }).
// Returns { byId: Map(routeId -> { liveSec, noTrafficSec, historicSec, delaySec, meters }), warnings: string[] }.
// A route TomTom could not follow closely (length off by more than 15%) is left out with a warning.
export async function liveDelays(routes, { apiKey, fetch = globalThis.fetch, cache = new Map(), now = Date.now } = {}) {
  if (!apiKey) throw new Error('no TomTom API key');
  const byId = new Map();
  const warnings = [];
  for (const route of routes ?? []) {
    const key = routeKey(route);
    const hit = cache.get(key);
    let res;
    if (hit && now() - hit.at < CACHE_MS) res = hit.res;
    else {
      try {
        res = await askTomTom(route, { apiKey, fetch });
        cache.set(key, { at: now(), res });
      } catch (e) {
        warnings.push(`route ${route.id}: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`);
        continue;
      }
    }
    if (route.meters && res.meters && Math.abs(res.meters - route.meters) / route.meters > MAX_LENGTH_DIFF) {
      warnings.push(`route ${route.id}: TomTom followed a different road (${Math.round(res.meters)} m vs ${Math.round(route.meters)} m), ignored`);
      continue;
    }
    byId.set(route.id, res);
  }
  for (const [k, v] of cache) if (now() - v.at >= CACHE_MS) cache.delete(k);   // keep the cache small
  return { byId, warnings };
}
