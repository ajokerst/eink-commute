// Unofficial client for the SwitchBot E-Ink Home Dashboard backend, as used by the web editor
// (e-ink-home-dashboard.switch-bot.com). Verified on 2026-10-10:
//  - token refresh: account API { userId, refreshToken, clientId } -> { statusCode: 100, body: { access_token, expires_in } }
//  - templates/update replaces the whole component list of one page (needs templateId + deviceID)
//  - templates/release takes { deviceID } and publishes all of that device's pages
//
// The client ids below are the public ones of SwitchBot's own web editor, not anyone's private key.
//
// `secrets` is a store with get()/set(patch) so tokens persist across restarts.

const ACCOUNT_BASE = 'https://account.api.switchbot.net/account/api/v1';
const ACCOUNT = ACCOUNT_BASE + '/user/token/refresh';
const SERVICE_ID = 'weather_station';
// Scan-to-login status codes, as used by the web editor.
export const SCAN = { PENDING: 1, SCANNED: 2, CONFIRMED: 3, CONSUMED: 4, CANCELED: 5, EXPIRED: 6, CONFIRM_TIMEOUT: 7, FAILED: 8 };
const SCAN_NAME = { 1: 'waiting', 2: 'scanned', 3: 'confirmed', 4: 'expired', 5: 'canceled', 6: 'expired', 7: 'expired', 8: 'failed' };

async function account(fetchFn, method, path, body, token) {
  const r = await fetchFn(ACCOUNT_BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (j.statusCode !== 100 || j.body === undefined) throw new Error(`SwitchBot account ${path.split('?')[0]}: ${j.statusCode ?? r.status} ${j.message ?? ''}`.trim());
  return j.body;
}

// QR sign-in, the same flow as "Scan to log in" in the SwitchBot e-ink editor:
// 1) startScanLogin() -> show qrContent as a QR code; scan it with the SwitchBot app and confirm
// 2) pollScanLogin(qrToken) every pollInterval seconds until status is 'confirmed'
// 3) the poll then exchanges the code and saves { sbUserId, sbRefreshToken, sbAccessToken } itself.
export async function startScanLogin({ fetch: f = globalThis.fetch } = {}) {
  const b = await account(f, 'POST', '/scanlogin/qrcode', { serviceID: SERVICE_ID });
  return { qrToken: b.qrToken, qrContent: b.qrContent, expiresIn: b.expiresIn || 120, pollInterval: b.pollInterval || 2 };
}

export async function pollScanLogin(qrToken, { secrets, fetch: f = globalThis.fetch }) {
  const st = await account(f, 'GET', `/scanlogin/status?qrToken=${encodeURIComponent(qrToken)}`);
  const status = SCAN_NAME[st.status] ?? 'expired';
  if (st.status !== SCAN.CONFIRMED) return { status, pollInterval: st.pollInterval || 2 };
  if (!st.authCode) return { status: 'failed' };
  const t = await account(f, 'POST', '/scanlogin/token', { authCode: st.authCode, serviceID: SERVICE_ID });
  // Verified 2026-10-12: the QR sign-in returns an access token valid 7 days and an EMPTY refresh token,
  // so it cannot renew itself. We keep the token and remind the user to scan again before it ends.
  const access = t.accessToken ?? t.access_token, refresh = (t.refreshToken ?? t.refresh_token) || null;
  const expiresIn = t.expiresIn ?? t.expires_in ?? 3600;
  if (!access) return { status: 'failed', reason: 'no access token in SwitchBot reply' };
  const info = await account(f, 'POST', '/user/userinfo', undefined, access);
  await secrets.set({
    sbUserId: info.userID, sbRefreshToken: refresh,
    sbAccessToken: access, sbAccessExpiresAt: Date.now() + expiresIn * 1000,
    sbAccount: info.email || info.nickName || null,
  });
  return { status: 'connected', account: info.email || info.nickName || null,
    expiresAt: refresh ? null : Date.now() + expiresIn * 1000 };
}
// Email + password sign-in (follows github.com/francecesco/ha-switchbot-eink v0.4.0, MIT; see
// THIRD-PARTY-NOTICES.md). Unlike the QR sign-in it can sign in again by itself,
// so the board keeps working after the 7-day QR login would have run out.
// Client id: the official editor bundle (index-O5u-6SIn.js, checked 2026-11-06) signs in AND refreshes with
// 'AZPryXnjuGspbdpxcFZXKQDBhu' (default of its account client). The community client's older
// 'pg6fbtxbi7q3o2n4zba852d5lh' is no longer in the editor. If SwitchBot changes it, set SWITCHBOT_CLIENT_ID in .env.
export const PASSWORD_CLIENT_ID = 'AZPryXnjuGspbdpxcFZXKQDBhu';
const WEB_DEVICE_INFO = { deviceName: 'Web', deviceId: 'hub-web', appVersion: '0.0.0', model: 'Web' };

export async function passwordLogin({ email, password, remember = true, secrets, fetch: f = globalThis.fetch, clientId } = {}) {
  if (!email || !password) throw new Error('Enter your SwitchBot email and password.');
  const cid = clientId || PASSWORD_CLIENT_ID;
  const t = await account(f, 'POST', '/user/login',
    { username: email, password, deviceInfo: WEB_DEVICE_INFO, grantType: 'password', clientId: cid });
  const access = t.access_token ?? t.accessToken;
  if (!access) throw new Error('SwitchBot sign-in: no access token in the reply');
  const refresh = (t.refresh_token ?? t.refreshToken) || null;
  const expiresIn = Number(t.expires_in ?? t.expiresIn) || 3600;
  const info = await account(f, 'POST', '/user/userinfo', undefined, access);
  const acct = info.email || info.nickName || email;
  await secrets.set({
    sbUserId: info.userID, sbRefreshToken: refresh, sbClientId: cid,
    sbAccessToken: access, sbAccessExpiresAt: Date.now() + expiresIn * 1000, sbAccount: acct,
    // kept only so the app can sign in again unattended; never returned by the API or logged
    sbEmail: remember ? email : null, sbPassword: remember ? password : null,
  });
  return { status: 'connected', account: acct, remembered: !!remember };
}

const CLIENT_ID = 'AZPryXnjuGspbdpxcFZXKQDBhu'; // the web editor's public client id (pasted refresh tokens)

// Firmware V22+ appears to drop a whole page when a component carries style keys the official editor
// never sends. The editor only sends these per type (community ha-switchbot-eink layout/const.py,
// mirroring the web client); everything else (textColor, borderColor, ...) is stripped before upload.
// Position keys x, y, w, h, z are always kept. The local preview still uses the full components.
const POSITION_KEYS = ['x', 'y', 'w', 'h', 'z'];
const STYLE_WHITELIST = {
  text: ['fontSize', 'fontWeight', 'align', 'rotation'],
  divider: ['rotation'],
  decorFrame: ['borderWidth', 'rotation'],
};
export function toEditorShape(components) {
  return components.map((c) => {
    const allowed = STYLE_WHITELIST[c.type];
    if (!allowed) return c;
    let css;
    try { css = JSON.parse(c.css); } catch { return c; }
    const out = {};
    for (const k of [...POSITION_KEYS, ...allowed]) if (k in css) out[k] = css[k];
    return { ...c, css: JSON.stringify(out) };
  });
}
const API = 'https://wonderlabs.us.api.switchbot.net';
const T = '/productbiz/web/v1/user/templates/';
const PM = '/productbiz/web/v1/user/page-manager/';

export class SwitchBot {
  constructor({ secrets, fetch = globalThis.fetch, log = console }) {
    this.secrets = secrets; this.fetch = fetch; this.log = log;
  }

  async token() {
    const s = await this.secrets.get();
    const left = (s.sbAccessExpiresAt ?? 0) - Date.now();
    const canRelogin = !!(s.sbEmail && s.sbPassword);
    const renewable = !!s.sbRefreshToken || canRelogin;
    // Renewable logins are renewed 5 minutes early. A QR sign-in is not renewable: use it until it ends.
    if (s.sbAccessToken && left > (renewable ? 300_000 : 60_000)) return s.sbAccessToken;

    if (s.sbRefreshToken && s.sbUserId) {
      try {
        const r = await this.fetch(ACCOUNT, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: s.sbUserId, refreshToken: s.sbRefreshToken, clientId: s.sbClientId || CLIENT_ID }),
        });
        const j = await r.json().catch(() => ({}));
        const b = j.body ?? {};
        if (j.statusCode !== 100 || !b.access_token) {
          throw new Error(`SwitchBot token refresh failed (${j.statusCode ?? r.status} ${j.message ?? ''}). Sign in to the editor again and paste a fresh refresh token in Settings.`);
        }
        await this.secrets.set({ sbAccessToken: b.access_token, sbAccessExpiresAt: Date.now() + (b.expires_in ?? 3600) * 1000 });
        return b.access_token;
      } catch (e) {
        if (!canRelogin) throw e;
        this.log.info?.('[switchbot] token refresh failed; signing in again with the saved password');
      }
    }
    if (canRelogin) {
      await passwordLogin({ email: s.sbEmail, password: s.sbPassword, remember: true,
        secrets: this.secrets, fetch: this.fetch, clientId: s.sbClientId || PASSWORD_CLIENT_ID });
      return (await this.secrets.get()).sbAccessToken;
    }
    if (s.sbRefreshToken) throw new Error('SwitchBot user id missing. Scan a new code in Settings > SwitchBot.');
    if (s.sbAccessToken) throw new Error(`SwitchBot login expired on ${new Date(s.sbAccessExpiresAt).toLocaleString('en-US')}. Scan a new code or sign in with email and password in Settings > SwitchBot.`);
    throw new Error('SwitchBot is not connected yet. Open Settings > SwitchBot and scan the code with the SwitchBot app.');
  }

  async post(path, body, retried = false) {
    const token = await this.token();
    const r = await this.fetch(API + path, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (r.status === 401 && !retried) {               // access token revoked early: refresh once
      await this.secrets.set({ sbAccessToken: null, sbAccessExpiresAt: 0 });
      return this.post(path, body, true);
    }
    const j = await r.json();
    if (j?.resultCode === 401 && !retried) {          // the backend also reports 401 inside an HTTP 200
      await this.secrets.set({ sbAccessToken: null, sbAccessExpiresAt: 0 });
      return this.post(path, body, true);
    }
    return j;
  }

  async devices() {
    const j = await this.post('/device/v1/manage/getDeviceList');
    if (j.resultCode !== 100) throw new Error(`getDeviceList: ${j.resultCode} ${j.message}`);
    return (j.data ?? []).filter(d => d.deviceType === 'W1070000' && !d.isShare)
      .map(d => ({ id: d.deviceID, name: d.deviceName }));
  }

  async deviceId(name) {
    const list = await this.devices();
    const d = list.find(x => !name || x.name === name) ?? list[0];
    if (!d) throw new Error('No Weather Station found on this SwitchBot account');
    return d.id;
  }

  async pages(dev) {
    const j = await this.post(T + 'list', { deviceID: dev });
    if (j.resultCode !== 100) throw new Error(`templates/list: ${j.resultCode} ${j.message}`);
    return (j.data?.items ?? []).map(i => ({ id: i.templateId, name: i.name, components: (i.components ?? []).length }));
  }

  // Replace one page's components and publish. Keeps the page's name, slot and settings.
  // Since the 2026-11 firmware (V22+) the panel shows pages from the editor's newer "page manager"
  // (pages assigned to the device buttons), which keep their own copy of the components. So the
  // page-manager page with the same name as the template ("Traffic") is updated as well, the same
  // way the official editor saves it (page-manager/update, checked in its bundle on 2026-11-07).
  // Returns { templateId, pageId } (pageId null when no page-manager page has that name).
  async pushPage(dev, templateId, components) {
    components = toEditorShape(components);
    const info = await this.post(T + 'info', { templateId, deviceID: dev });
    if (info.resultCode !== 100) throw new Error(`templates/info: ${info.resultCode} ${info.message}`);
    const cur = info.data;
    const up = await this.post(T + 'update', {
      templateId, name: cur.name, enabled: cur.enabled, sortOrder: cur.sortOrder,
      templateType: cur.templateType, components, deviceID: dev,
    });
    if (up.resultCode !== 100) throw new Error(`templates/update: ${up.resultCode} ${up.message}`);
    const pageId = await this.pushManagedPage(dev, cur.name, components);
    const rel = await this.post(T + 'release', { deviceID: dev });
    if (rel.resultCode !== 100) throw new Error(`templates/release: ${rel.resultCode} ${rel.message}`);
    return { templateId, pageId };
  }

  // Update the page-manager web page called `name`, if there is exactly one. Never creates pages.
  async pushManagedPage(dev, name, components) {
    const list = await this.post(PM + 'list', { deviceID: dev });
    if (list.resultCode !== 100) throw new Error(`page-manager/list: ${list.resultCode} ${list.message}`);
    const hits = (list.data?.list ?? []).filter(p => p.pageSource === 1 && p.webPageInfo?.name === name);
    if (hits.length === 0) { this.log.info?.(`[switchbot] no page-manager page named "${name}"; template only`); return null; }
    if (hits.length > 1) throw new Error(`page-manager: ${hits.length} pages are named "${name}"; rename the extras so the board knows which one to update.`);
    const page = hits[0];
    const webPageInfo = { name, components };
    if (page.webPageInfo.commonTemplateID !== undefined) webPageInfo.commonTemplateID = page.webPageInfo.commonTemplateID;
    const r = await this.post(PM + 'update', { deviceID: dev, id: page.id, pageSource: 1, webPageInfo });
    if (r.resultCode !== 100) throw new Error(`page-manager/update: ${r.resultCode} ${r.message}`);
    return page.id;
  }
}
