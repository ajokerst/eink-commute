# eink-commute: module contract

A single Docker container (Node 22, **no npm dependencies**, ES modules) that:
1. serves a local web UI to pick Home and Work and see a live preview,
2. every few minutes computes the best route Home→Work (morning) or Work→Home (afternoon)
   using the user's own OSRM server + live ODOT/OHGO traffic,
3. draws that route on a SwitchBot Weather Station e-ink page and publishes it.

Runs in Docker. Data dir mounted at `/data`. Everything is plain Node
(`node:http`, global `fetch`, `node:crypto`, `node:fs/promises`). No build step.

## Layout

```
src/
  server.js        # HTTP server, API, scheduler, wiring
  config.js        # load/save /data/config.json, defaults
  geocode.js       # Nominatim search proxy, with cache + 1 req/s
  routing.js       # OSRM alternatives -> candidate routes
  traffic.js       # OHGO fetch + match delays/incidents to routes
  plan.js          # pick best route, produce BoardData
  board.js         # BoardData -> SwitchBot components
  preview.js       # components -> SVG string (device-faithful)
  switchbot.js     # QR + email/password sign-in, token refresh/re-login, device lookup, update + release
  livetraffic.js   # optional TomTom live delay along each OSRM route 
public/
  index.html, app.js, style.css
test/
  fixtures/*.json  # synthetic OSRM, Nominatim and OHGO samples
  *.test.js        # node:test, run with `node --test test/`
Dockerfile, docker-compose.yml, .env.example, deploy.ps1, logs.ps1, status.ps1, stop.ps1, README.md
```

## Shared data shapes

```js
// A point. Always [lon, lat] in arrays (GeoJSON order), {lat, lon} in objects.
Place = { label: string, lat: number, lon: number }          // label e.g. "Home" or a short address

// routing.js
Route = {
  id: string,                       // 'r0', 'r1', ...
  coords: [[lon,lat], ...],         // full geometry (OSRM geojson)
  baseSec: number,                  // OSRM duration (free-flow)
  meters: number,
  roads: [ { name: string,          // display name, e.g. "I-71", "Reading Rd", "US-22"
             from: number, to: number,   // index range into coords (inclusive from, exclusive-ish to)
             meters: number } ],    // only "major" pieces: >= 800 m, consecutive same-name merged
  via: string                       // 1-2 most significant road names joined, e.g. "Reading Rd & I-71"
}
getRoutes(fromPlace, toPlace, { osrmUrl, fetch }) -> Promise<Route[]>   // up to 3, OSRM ?alternatives=3

// traffic.js
TrafficFeed = { delays: [ ...raw OHGO travel-delay objects ], incidents: [ ...raw OHGO incidents ], fetchedAt: ms }
fetchTraffic({ apiKey, fetch, bbox }) -> Promise<TrafficFeed>   // GET https://publicapi.ohgo.com/api/v1/travel-delays
                                                                 // and /incidents ; header Authorization: APIKEY <key>
                                                                 // OHGO field names may be camelCase or PascalCase: accept both.
applyTraffic(route, feed) -> RouteTraffic
RouteTraffic = {
  level: ('free'|'slow'|'jam')[],   // one per coords segment (coords.length - 1)
  delaySec: number,                 // sum of matched OHGO DelayTime (minutes*60), each OHGO item counted once
  incidents: [ { text: string, at: [lon,lat] } ],   // incidents within 150 m of the route
  matched: [ { id, road, dir, level, delayMin } ]   // for the status page / debugging
}
// Matching rules: an OHGO delay item applies to a route if its lat/lon is within 250 m of the route polyline
// AND its direction ("Westbound"/"Eastbound"/"Northbound"/"Southbound"/"Both") agrees with the local
// route heading at the nearest segment (within 60 degrees; "Both" always agrees).
// Level from speed ratio current/normal: < 0.45 jam, < 0.75 slow, else free.
// Spread the level over the route segments within ~1.5 km either side of the nearest point
// (or the mile-marker span if you can derive it; keep it simple).
// An incident near the route makes nearby segments at least 'slow' and adds 3 minutes.

// plan.js
plan({ routes, feed, direction, now, tz }) -> BoardData
BoardData = {
  title: 'To work' | 'To home',
  best: { id, via, min: number, delayMin: number },          // min = round((baseSec + delaySec)/60)
  alts: [ { id, via, min, delayMin } ],                        // other routes, sorted by min
  route: { coords, level, roads },                             // the best route geometry + per-segment level
  altCoords: [ [[lon,lat],...], ... ],                         // other routes' geometry (drawn faint)
  from: Place, to: Place,
  alert: string|null,                                          // first incident on the best route, short text
  updated: string                                              // e.g. "Updated 7:42 AM"
}
// Best = smallest (baseSec + delaySec). Ties keep the previously chosen route id if passed in (opts.prevBestId)
// so the board does not flip back and forth: switch only if the new best is >= 2 min faster.

// board.js
build(BoardData, { idBase = 770000 }) -> Component[]   // SwitchBot components, see "Device rules"
// preview.js
toSvg(Component[]) -> string        // 800x372 SVG that renders the components the way the DEVICE does
```

## SwitchBot component format (stored by the backend)

```js
Component = { id: '770001', type: 'text'|'decorFrame'|'divider', name: '',
  css: JSON.stringify({ x, y, w, h, z, ...style }),
  extra: JSON.stringify({ dataMode:'text', source:'custom', refresh:'1h', content:{ text? }, locked:false, visible:true }) }
// text style:       fontSize (12|16|24|40), fontWeight 400, align 'left', textColor 'black'|'gray'
// decorFrame style: borderColor 'black', borderWidth n, rotation deg (0..179), backgroundColor never used
// divider style:    rotation deg; always draws a 1 px black line through the box's vertical centre, full width
```

## Device rules (verified on the real panel; the renderer MUST follow them)

- Drawable area for us: **800 x 372**, origin top-left. Keep content >= 8 px from every edge.
- **Only black decorFrame borders render.** gray/white borders are drawn as WHITE (they erase what is under them).
  Fills (backgroundColor) are ignored. So: never use gray/white frames.
- **Solid bar** = decorFrame with `h = 2 * borderWidth` (the border fills the box). Length = w.
  Rotation is about the box centre, any angle works. A road segment from p to q:
  `L = |q-p| + bw` (overlap joints), `ang = atan2` in degrees normalised to 0..179,
  `x = round(cx - L/2)`, `y = round(cy - bw)`, `w = L`, `h = 2*bw`.
- Hollow frame = decorFrame with h > 2*bw: draws a black rectangle outline.
- Native `divider` = 1 px black line, length w, rotated about centre. Good for hairlines.
- Text: device pixel font. Sizes 12/16/24/40 work. `textColor:'gray'` renders lighter. Use **left align only**.
  Approximate glyph width = 0.6 * fontSize. Text box w must fit the string; h = fontSize + 6.
- The **rightmost ~150 px read faint**: keep important text in x < 650.
- Drawing order = z = array order. Later components paint over earlier ones.
- Practical budget: **<= 90 components and <= 30 KB** of JSON per page (45 comps / 14 KB verified fine).
- Component ids: numeric strings, stable prefix `77xxxx`.

## Board design

Left panel x 16..256 (fixed width):
`title` gray 16 px; big minutes 40 px + "min" 16 px; "via <best.via>" 16 px; delay line gray 12 px;
divider; up to 3 route rows (via short name, minutes, +delay; best black, others gray); divider;
legend (clear/slow/heavy bars); alert (2 lines max, 12 px, wrap on spaces); updated stamp gray 12 px at bottom;
vertical divider at x=272.

Map area x 288..792, y 8..364: **fit the bounding box of best route + alternates** (equirectangular with
cos(lat) x-scale, preserve aspect, 14 px padding). Simplify each projected polyline (Douglas-Peucker in pixels,
tolerance ~3 px) and then merge runs so the best route uses at most ~32 bars. Each bar's width comes from the
worst level among the segments it covers: free bw2, slow bw4, jam bw7 (on the map only; the legend must match).
Alternates: drawn first, as native dividers (1 px) with tolerance ~5 px, max 10 dividers per alternate.
Markers: start = hollow 14x14 frame bw2; end = hollow 18x18 bw2 + solid 6x6 core (bw3).
Labels: up to 4 road labels (12 px, black) for the best route's longest roads, placed at the midpoint of the
road's run, offset perpendicular by 10-14 px, choosing the side/offset that does not overlap any bar/marker box or
another label (test candidate rects). Drop a label if nothing fits. Also label start/end with from.label/to.label
when it fits.

## Settings / persistence

`/data/config.json`:
```js
{ home: Place|null, work: Place|null,
  schedule: { days: ['Mon','Tue','Wed','Thu','Fri'], start: '05:30', end: '21:00', switchToHome: '12:00', everyMin: 5 },
  templateId: null, deviceName: '', tz: 'America/New_York', enabled: true }
// templateId null = no page chosen, nothing is pushed. deviceName '' = first Weather Station. TZ_NAME overrides tz on load.
```
`/data/secrets.json` (never returned by the API, only `{ set: true/false }`):
`{ sbUserId, sbRefreshToken, sbAccessToken?, sbAccessExpiresAt?, sbAccount?, sbClientId?, sbEmail?, sbPassword? }`,
`ohgoApiKey` (or env `OHGO_API_KEY`), `tomtomApiKey` (or env `TOMTOM_API_KEY`).
Status flags: `{ switchbot, switchbotAccount, switchbotExpiresAt, switchbotExpired, switchbotMethod: 'password'|'token'|'qr'|null, ohgo, tomtom }`.
Token order in `SwitchBot.token()`: valid access token -> refresh (with the client id that issued it) -> sign in again with the
saved email/password -> error. A `resultCode` 401 inside HTTP 200 is treated like HTTP 401 (one renewal, one retry).
`/data/state.json`: `{ lastHash, lastPushAt, lastBestId, lastRun: {...} }`.

## Environment

`PORT` (8080), `OSRM_URL` (default `http://host.docker.internal:5002`), `OHGO_API_KEY`, `TZ_NAME`,
`DATA_DIR` (`/data`), `DRY_RUN` (if `1`, never call SwitchBot update/release), `TOMTOM_API_KEY`,
`SWITCHBOT_CLIENT_ID` (override for the email/password sign-in client id), `OHGO_REGION` (default `columbus`),
`ALLOWED_HOSTS` (extra Host names to answer), `HOST` (listen address, default `127.0.0.1`; the image sets `0.0.0.0`).

## Live delay (livetraffic.js)

```js
liveDelays(routes, { apiKey, fetch, cache, now }) -> { byId: Map(routeId -> { liveSec, noTrafficSec, historicSec, delaySec, meters }), warnings }
// POST https://api.tomtom.com/routing/1/calculateRoute/{lat,lon}:{lat,lon}/json?traffic=true&computeTravelTimeFor=all
//   body { supportingPoints: [{latitude, longitude}, ...] }  (route reconstruction; <= 150 points, >= 150 m apart)
// delaySec = trafficDelayInSeconds, else live - noTraffic; answers cached 4 min; length off > 15% -> ignored with a warning.
```
`route.liveDelaySec` is set by the server; `plan()` uses `max(OHGO delay, liveDelaySec)`.
