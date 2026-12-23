// Persistence: config.json, secrets.json, state.json in DATA_DIR (default /data).
// Writes are atomic (tmp file + rename). Secrets are never logged.
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function defaultConfig(env = process.env) {
  return {
    home: null,
    work: null,
    schedule: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], start: '05:30', end: '21:00', switchToHome: '12:00', everyMin: 5 },
    templateId: null,              // the page to draw on; chosen after sign-in so nothing is overwritten by guessing
    deviceName: '',                // empty = the first Weather Station on the account
    tz: env.TZ_NAME && validTz(env.TZ_NAME) ? env.TZ_NAME : 'America/New_York',
    enabled: true,
  };
}

export const DEFAULT_STATE = Object.freeze({ lastHash: null, lastPushAt: 0, lastBestId: null, lastRun: null });

let tmpCounter = 0;
const writeChains = new Map(); // path -> promise, serialises writes to one file

export async function atomicWrite(file, data, mode = 0o600) {
  const prev = writeChains.get(file) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
    try {
      await fs.writeFile(tmp, typeof data === 'string' ? data : JSON.stringify(data, null, 2), { mode });
      await fs.rename(tmp, file);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  });
  writeChains.set(file, next);
  try { await next; } finally { if (writeChains.get(file) === next) writeChains.delete(file); }
}

async function readJson(file, fallback, { strict = false } = {}) {
  try {
    const txt = await fs.readFile(file, 'utf8');
    const v = JSON.parse(txt.replace(/^\uFEFF/, ''));   // editors on Windows may add a byte order mark
    return v && typeof v === 'object' ? v : fallback;
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw new Error(`${path.basename(file)} cannot be read. Fix or delete it, then try again.`);
    if (e.code !== 'ENOENT') console.warn(`[config] could not read ${path.basename(file)}: ${e.message}`);
    return fallback;
  }
}

// ---- validation -------------------------------------------------------------

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validPlace(p) {
  return p && typeof p === 'object' && Number.isFinite(+p.lat) && Number.isFinite(+p.lon)
    && Math.abs(+p.lat) <= 90 && Math.abs(+p.lon) <= 180;
}

function cleanPlace(p, fallbackLabel) {
  return { label: String(p.label || fallbackLabel).slice(0, 120), lat: +(+p.lat).toFixed(6), lon: +(+p.lon).toFixed(6) };
}

function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// Merge a (partial) update over the current config. Throws Error with .status=400 on bad input.
export function mergeConfig(current, patch, env = process.env) {
  const bad = (msg) => { const e = new Error(msg); e.status = 400; throw e; };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) bad('Body must be a JSON object');
  const out = structuredClone({ ...defaultConfig(env), ...current });
  for (const key of ['home', 'work']) {
    if (!(key in patch)) continue;
    if (patch[key] === null) { out[key] = null; continue; }
    if (!validPlace(patch[key])) bad(`${key} must be {label, lat, lon}`);
    out[key] = cleanPlace(patch[key], key === 'home' ? 'Home' : 'Work');
  }
  if ('schedule' in patch) {
    const s = patch.schedule;
    if (!s || typeof s !== 'object') bad('schedule must be an object');
    const sch = { ...out.schedule };
    if ('days' in s) {
      if (!Array.isArray(s.days) || s.days.some(d => !DAYS.includes(d))) bad(`schedule.days must be a list of ${DAYS.join(', ')}`);
      sch.days = DAYS.filter(d => s.days.includes(d));
    }
    for (const k of ['start', 'end', 'switchToHome']) {
      if (!(k in s)) continue;
      if (typeof s[k] !== 'string' || !HHMM.test(s[k])) bad(`schedule.${k} must be HH:MM`);
      sch[k] = s[k];
    }
    if ('everyMin' in s) {
      const n = Number(s.everyMin);
      if (!Number.isInteger(n) || n < 1 || n > 240) bad('schedule.everyMin must be a whole number from 1 to 240');
      sch.everyMin = n;
    }
    const toMin = (t) => +t.slice(0, 2) * 60 + +t.slice(3);
    if (toMin(sch.start) >= toMin(sch.end)) bad('schedule.start must be earlier than schedule.end');
    out.schedule = sch;
  }
  if ('templateId' in patch) {
    const n = Number(patch.templateId);
    if (!Number.isInteger(n) || n <= 0) bad('templateId must be a positive integer');
    out.templateId = n;
  }
  if ('deviceName' in patch) {
    if (typeof patch.deviceName !== 'string' || patch.deviceName.length > 100) bad('deviceName must be a string');
    out.deviceName = patch.deviceName.trim();
  }
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') bad('enabled must be true or false');
    out.enabled = patch.enabled;
  }
  if ('tz' in patch) {
    if (typeof patch.tz !== 'string' || !validTz(patch.tz)) bad('tz must be an IANA time zone name');
    out.tz = patch.tz;
  }
  return out;
}

// ---- stores -----------------------------------------------------------------

export async function loadConfig(dataDir, env = process.env) {
  const raw = await readJson(path.join(dataDir, 'config.json'), {});
  const d = defaultConfig(env);
  const cfg = { ...d, ...raw, schedule: { ...d.schedule, ...(raw.schedule ?? {}) } };
  // the web page has no time zone control, so TZ_NAME must still apply after config.json exists
  if (env.TZ_NAME && validTz(env.TZ_NAME)) cfg.tz = env.TZ_NAME;
  return cfg;
}

export async function saveConfig(dataDir, cfg) {
  await atomicWrite(path.join(dataDir, 'config.json'), cfg, 0o644);
}

export async function loadState(dataDir) {
  return { ...DEFAULT_STATE, ...(await readJson(path.join(dataDir, 'state.json'), {})) };
}

export async function saveState(dataDir, st) {
  await atomicWrite(path.join(dataDir, 'state.json'), st, 0o644);
}

// Secrets store compatible with SwitchBot: async get() / set(patch). null/undefined values delete a key.
export function createSecretsStore(dataDir) {
  const file = path.join(dataDir, 'secrets.json');
  let queue = Promise.resolve();
  return {
    async get() { return readJson(file, {}); },
    set(patch) {
      const run = queue.then(async () => {
        // never write over a file that exists but cannot be read: that would discard saved credentials
        const cur = await readJson(file, {}, { strict: true });
        const next = { ...cur, ...patch };
        for (const k of Object.keys(next)) if (next[k] == null) delete next[k];
        await atomicWrite(file, next, 0o600);
        return next;
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}

// Convenience facade used by server.js
export function createStores(dataDir, env = process.env) {
  return {
    dataDir,
    loadConfig: () => loadConfig(dataDir, env),
    saveConfig: (c) => saveConfig(dataDir, c),
    loadState: () => loadState(dataDir),
    saveState: (s) => saveState(dataDir, s),
    secrets: createSecretsStore(dataDir),
  };
}
