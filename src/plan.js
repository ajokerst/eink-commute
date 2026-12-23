// Pick the best route and produce BoardData (see CONTRACT.md).
import { applyTraffic } from './traffic.js';

const SWITCH_MARGIN_SEC = 120;
const ALERT_MAX = 60;

export function formatUpdated(now, tz = 'America/New_York') {
  const d = now instanceof Date ? now : new Date(now ?? Date.now());
  const s = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz,
  }).format(d);
  // newer ICU puts a narrow no-break space before AM/PM; the device font wants a plain space
  return `Updated ${s.replace(/[  ]/g, ' ')}`;
}

export function shortenAlert(text, max = ALERT_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 3).trimEnd()}...`;
}

const minutes = (sec) => Math.round(sec / 60);
const isFreeway = (n) => /^I-\d/.test(n);

// Name each route by what sets it apart from the others: its longest road that the
// other routes don't use (the "short" name), plus its longest freeway when that differs.
// Falls back to the route's own via when every road is shared.
export function distinctNames(routes) {
  const used = routes.map((r) => new Set((r.roads ?? []).map((x) => x.name)));
  return routes.map((r, i) => {
    const len = new Map();
    for (const x of r.roads ?? []) len.set(x.name, (len.get(x.name) ?? 0) + x.meters);
    const byLen = [...len.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const unique = byLen.filter((n) => used.every((s, j) => j === i || !s.has(n)));
    const short = unique.find((n) => !isFreeway(n)) ?? unique[0] ?? (r.via || 'Direct').split(' & ')[0];
    const fwy = unique.find(isFreeway) ?? byLen.find(isFreeway);
    const via = fwy && fwy !== short ? `${short} & ${fwy}` : short;
    return { short, via: routes.length > 1 ? via : (r.via || via) };
  });
}

export function plan({ routes, feed, direction, now, tz, from, to, prevBestId } = {}) {
  if (!Array.isArray(routes) || routes.length === 0) throw new Error('plan: no routes to choose from');
  if (direction !== 'toWork' && direction !== 'toHome') {
    throw new Error(`plan: direction must be 'toWork' or 'toHome', got ${JSON.stringify(direction)}`);
  }
  const f = feed ?? { delays: [], incidents: [] };

  const names = distinctNames(routes);
  const scored = routes.map((route, i) => {
    let traffic = applyTraffic(route, f);
    // Optional live delay along this route (TomTom, see livetraffic.js). Both sources measure the same
    // slowdown, so the bigger one wins rather than adding them up.
    const live = Number(route.liveDelaySec);
    if (Number.isFinite(live) && live > traffic.delaySec) traffic = { ...traffic, delaySec: live, delaySource: 'tomtom' };
    return { route, traffic, total: route.baseSec + traffic.delaySec, name: names[i] };
  });

  // fastest; ties keep input order
  let best = scored.reduce((b, s) => (s.total < b.total ? s : b), scored[0]);
  const prev = prevBestId ? scored.find((s) => s.route.id === prevBestId) : null;
  if (prev && prev !== best && best.total > prev.total - SWITCH_MARGIN_SEC) best = prev;

  const summary = (s) => ({
    id: s.route.id,
    via: s.name.via,
    short: s.name.short,
    min: minutes(s.total),
    delayMin: minutes(s.traffic.delaySec),
  });
  const others = scored
    .filter((s) => s !== best)
    .sort((a, b) => a.total - b.total);

  const firstIncident = best.traffic.incidents[0];
  return {
    title: direction === 'toWork' ? 'To work' : 'To home',
    best: summary(best),
    alts: others.map(summary),
    route: { coords: best.route.coords, level: best.traffic.level, roads: best.route.roads },
    altCoords: others.map((s) => s.route.coords),
    from,
    to,
    alert: firstIncident ? shortenAlert(firstIncident.text) : null,
    updated: formatUpdated(now, tz),
  };
}
