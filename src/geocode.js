// Nominatim proxy: search + reverse. Polite: descriptive User-Agent, <= 1 request/second
// (serialised queue), 24 h in-memory cache.
const BASE = 'https://nominatim.openstreetmap.org';
export const USER_AGENT = 'eink-commute/1.0 (personal e-ink commute board)';
const DAY_MS = 24 * 3600 * 1000;

const SUFFIX = {
  Road: 'Rd', Street: 'St', Avenue: 'Ave', Drive: 'Dr', Boulevard: 'Blvd', Lane: 'Ln', Court: 'Ct',
  Parkway: 'Pkwy', Highway: 'Hwy', Circle: 'Cir', Place: 'Pl', Terrace: 'Ter', Trail: 'Trl', Way: 'Way',
  North: 'N', South: 'S', East: 'E', West: 'W',
};

export function abbreviateRoad(road) {
  return String(road).split(/\s+/).map((w, i, a) => (i === 0 && a.length > 1 && /^(North|South|East|West)$/.test(w) ? SUFFIX[w] : (i > 0 ? (SUFFIX[w] ?? w) : w))).join(' ');
}

// "1301, Western Avenue, Queensgate, Cincinnati, Millcreek Township, Hamilton County, Ohio, 45203, United States"
//   -> "1301 Western Ave, Cincinnati"
// Uses structured `address` when Nominatim returns it, else falls back to parsing display_name.
export function shortLabel(item) {
  const a = item.address;
  if (a && (a.road || a.city || a.town || a.village)) {
    const city = a.city || a.town || a.village || a.hamlet || a.suburb || a.municipality || '';
    const street = a.road ? [a.house_number, abbreviateRoad(a.road)].filter(Boolean).join(' ') : (item.name || '');
    const out = [street, city].filter(Boolean).join(', ');
    if (out) return out;
  }
  const parts = String(item.display_name ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (!parts.length) return String(item.name ?? 'Unknown place');
  const county = parts.findIndex(p => /\bCounty$|\bParish$/.test(p));
  const tail = county > 0 ? parts.slice(0, county) : parts.slice(0, Math.max(1, parts.length - 3));
  const numIdx = tail.findIndex(p => /^\d+[A-Za-z]?$/.test(p));
  let head, rest;
  if (numIdx >= 0 && tail[numIdx + 1]) {
    head = `${tail[numIdx]} ${abbreviateRoad(tail[numIdx + 1])}`;
    rest = tail.slice(numIdx + 2);
    if (numIdx > 0) head = `${tail[0]} (${head})`; // POI name + address
  } else {
    head = tail[0];
    rest = tail.slice(1);
  }
  const places = rest.filter(p => !/Township$|^Village of |^City of /.test(p));
  const city = places[places.length - 1];
  return city ? `${head}, ${city}` : head;
}

function normalise(item) {
  return { label: shortLabel(item), lat: +item.lat, lon: +item.lon };
}

export function createGeocoder({ fetch: baseFetch, minGapMs = 1000, ttlMs = DAY_MS, now = Date.now } = {}) {
  const cache = new Map(); // key -> { at, value }
  let chain = Promise.resolve();
  let lastStart = 0;

  function limited(fn) {
    const run = chain.then(async () => {
      const wait = lastStart + minGapMs - Date.now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      lastStart = Date.now();
      return fn();
    });
    chain = run.catch(() => {});
    return run;
  }

  async function cached(key, fetcher) {
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    const value = await fetcher();
    cache.set(key, { at: now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  }

  async function getJson(url, f) {
    const r = await (f ?? baseFetch ?? globalThis.fetch)(url, { headers: { 'user-agent': USER_AGENT, 'accept-language': 'en' } });
    if (!r.ok) throw new Error(`Nominatim answered ${r.status}`);
    return r.json();
  }

  return {
    async search(q, opts = {}) {
      const query = String(q ?? '').trim().replace(/\s+/g, ' ');
      if (query.length < 3) return [];
      const key = 's:' + query.toLowerCase();
      return cached(key, () => limited(async () => {
        const url = `${BASE}/search?format=jsonv2&limit=5&countrycodes=us&addressdetails=1&q=${encodeURIComponent(query)}`;
        const j = await getJson(url, opts.fetch);
        return (Array.isArray(j) ? j : []).map(normalise);
      }));
    },
    async reverse(lat, lon, opts = {}) {
      const la = Number(lat), lo = Number(lon);
      if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) throw new Error('lat/lon required');
      const key = `r:${la.toFixed(5)},${lo.toFixed(5)}`;
      return cached(key, () => limited(async () => {
        const url = `${BASE}/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=${la}&lon=${lo}`;
        const j = await getJson(url, opts.fetch);
        if (!j || j.error) return { label: `${la.toFixed(4)}, ${lo.toFixed(4)}`, lat: la, lon: lo };
        return { label: shortLabel(j), lat: la, lon: lo }; // keep the clicked point, not the snapped address point
      }));
    },
    clear() { cache.clear(); },
  };
}

const defaultGeocoder = createGeocoder();
export const search = (q, opts) => defaultGeocoder.search(q, opts);
export const reverse = (lat, lon, opts) => defaultGeocoder.reverse(lat, lon, opts);
