/**
 * app.js (kundli) — the public Kundli page. Anyone signs in with their own
 * Google account, keeps their own and their family's kundlis, and chats with
 * CosmicMath. Self-contained (own fetch wrapper, own GIS init), same reasoning
 * as frontend/form/. The server scopes every call to the verified email, so
 * nothing here can reach another person's data.
 */
import { ideasFor } from './questions.js';
import { autoRead, canListen, canSpeak, createMic, isSpeaking, setAutoRead, speak, speechText, stopSpeech, unlockSpeech } from './voice.js';

const API_URL = 'https://jxybttdluexpbwsjzney.supabase.co/functions/v1/api';
const GOOGLE_CLIENT_ID = '741282599231-qcp7doaqr32vd44eue2lrp6utijpa3s2.apps.googleusercontent.com';
const TOKEN_KEY = 'ssa_kundli_idtoken';
const app = document.getElementById('app');

const ABBR = { Sun: 'Su', Moon: 'Mo', Mars: 'Ma', Mercury: 'Me', Jupiter: 'Ju', Venus: 'Ve', Saturn: 'Sa', Rahu: 'Ra', Ketu: 'Ke' };
const SIGNS = ['Aries', 'Taurus', 'Gemini', 'Cancer', 'Leo', 'Virgo', 'Libra', 'Scorpio', 'Sagittarius', 'Capricorn', 'Aquarius', 'Pisces'];
const SOUTH_GRID = [[11, 0, 1, 2], [10, null, null, 3], [9, null, null, 4], [8, 7, 6, 5]];

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—');
const fmtBirth = (k) => `${fmtDate(k.birthDate + 'T12:00:00')} · ${k.timeUnknown && k.rectification?.status !== 'applied' ? 'time not known' : `${fmtTime12(k.birthTime)}${k.timeUnknown ? ' (estimated)' : ''}`}`;

// ---------------------------------------------------------------- auth

function jwtPayload(t) { try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; } }
function getToken() {
  try {
    const t = sessionStorage.getItem(TOKEN_KEY);
    const p = t && jwtPayload(t);
    if (p && p.exp * 1000 > Date.now() + 30000) return t;
    sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage blocked: the user simply signs in again */ }
  return '';
}
function setToken(t) { try { sessionStorage.setItem(TOKEN_KEY, t); } catch { memoryToken = t; } }
let memoryToken = '';
// After one Google sign-in the device is handed a long-lived session (90 days, sliding) that is sent instead of
// the Google token, which expires in about an hour; so a device that has signed in once stays signed in.
const SESSION_KEY = 'ssa_kundli_session';
function getSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (s && s.token && new Date(s.expiresAt).getTime() > Date.now() + 60000) return s.token;
    localStorage.removeItem(SESSION_KEY);
  } catch { /* storage blocked: the person signs in again next visit */ }
  return '';
}
// Who is signed in, for the avatar on the Sign out button. The picture only comes with a fresh Google sign-in, so it is kept on the device.
const PROFILE_KEY = 'ssa_kundli_profile';
function getProfile() { try { return JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null') || {}; } catch { return {}; } }
const setProfile = (p) => { try { localStorage.setItem(PROFILE_KEY, JSON.stringify(p)); } catch { /* ignore */ } };
const clearProfile = () => { try { localStorage.removeItem(PROFILE_KEY); } catch { /* ignore */ } };
const setSession = (token, expiresAt) => { try { localStorage.setItem(SESSION_KEY, JSON.stringify({ token, expiresAt })); } catch { /* ignore */ } };
const clearSession = () => { try { localStorage.removeItem(SESSION_KEY); } catch { /* ignore */ } };
function deviceLabelGuess() {
  const ua = navigator.userAgent || '';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Device';
  return `${/CriOS|Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser'} on ${os}`;
}
const currentToken = () => getToken() || (memoryToken && (jwtPayload(memoryToken)?.exp * 1000 > Date.now() ? memoryToken : ''));

class AuthError extends Error {}
class AccessError extends Error {}

async function call(action, payload = {}) {
  const sessionToken = getSession();
  const kundliIdToken = sessionToken ? '' : currentToken();
  if (!sessionToken && !kundliIdToken) throw new AuthError('Please sign in with Google');
  const res = await fetch(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ action, payload, ...(sessionToken ? { kundliSessionToken: sessionToken } : { kundliIdToken }) }) });
  let parsed;
  try { parsed = await res.json(); } catch { throw new Error('Unexpected response from server'); }
  if (!parsed.ok) {
    if (parsed.error?.code === 'AUTH_INVALID_TOKEN') { clearSession(); try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } memoryToken = ''; throw new AuthError(parsed.error.message); }
    if (parsed.error?.code === 'ACCESS_DISABLED') throw new AccessError(parsed.error.message);
    throw new Error(parsed.error?.message || 'Something went wrong');
  }
  return parsed.data;
}

// What happens once Google has handed over a verified credential, whichever way it arrived (button pop-up or full-page return).
async function completeSignIn(credential) {
  // A fresh Google sign-in replaces any remembered session on this device, or the old account's session would answer the next call.
  clearSession();
  setToken(credential);
  const gp = jwtPayload(credential);
  if (gp) setProfile({ name: gp.name || '', email: String(gp.email || '').toLowerCase(), picture: gp.picture || '' });
  // Trade the Google token for a long-lived device session; if that fails this visit simply keeps using Google's.
  // The first call after a quiet spell can fail while the server wakes up; call() drops the token on that failure, so it is put back for a second try instead of bouncing a good sign-in to this screen.
  for (let attempt = 0; attempt < 2; attempt++) {
    try { const out = await call('kundliPublic_remember', { deviceLabel: deviceLabelGuess() }); setSession(out.sessionToken, out.expiresAt); break; } catch { setToken(credential); }
  }
  renderList();
}

// Full-page Google sign-in. The pop-up button cannot hand its result back inside an iPhone Home Screen app (the person is left on a blank
// page), so there Google is opened as an ordinary page and returns to this address with the signed ID token in the URL fragment.
// https://cosmicmath.in/ must be listed as an authorised redirect URI for the Google client.
const OAUTH_KEY = 'ssa_kundli_oauth';
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
function randomString() { return Array.from(crypto.getRandomValues(new Uint8Array(16))).map((b) => b.toString(16).padStart(2, '0')).join(''); }
function startFullPageSignIn() {
  const state = randomString(), nonce = randomString();
  try { localStorage.setItem(OAUTH_KEY, JSON.stringify({ state, nonce, at: Date.now() })); } catch { /* the return check then refuses, and the person sees the sign-in screen again */ }
  const q = new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: `${location.origin}/`, response_type: 'id_token', scope: 'openid email profile', nonce, state, prompt: 'select_account' });
  location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
}
// Returns true when this page load was Google handing a sign-in back.
function handleFullPageReturn() {
  if (!location.hash.includes('id_token=') && !location.hash.includes('error=')) return false;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(OAUTH_KEY) || 'null'); localStorage.removeItem(OAUTH_KEY); } catch { /* treated as no saved check */ }
  const token = params.get('id_token');
  const p = token && jwtPayload(token);
  const fresh = saved && Date.now() - saved.at < 15 * 60 * 1000;
  if (!token || !p || !fresh || params.get('state') !== saved.state || p.nonce !== saved.nonce || p.exp * 1000 < Date.now()) {
    showSignIn(params.get('error') ? 'Google sign-in was cancelled. Please try again.' : 'That sign-in could not be checked. Please try again.');
    return true;
  }
  completeSignIn(token);
  return true;
}

function showSignIn(message = '') {
  app.innerHTML = `<div class="wrap"><div class="panel"><div class="signin">
    <h1 class="sr-only">Cosmic Math</h1>
    <p class="muted s-intro">This App is made as per Global Privacy Regulations, Your Data is exclusively visible to you only.</p>
    <div class="s-act">
    ${message ? `<p class="error">${esc(message)}</p>` : ''}
    ${isStandalone() ? '<button type="button" class="btn-primary" id="gfull">Sign In</button>' : '<div id="gbtn"></div><p class="muted" id="gtrouble" hidden style="margin-top:12px;"><button type="button" class="btn-link" id="gfull">Trouble signing in? Use a full-page sign-in</button></p>'}
    </div>
    <div class="s-rest">
    <p class="muted">This is a prediction, not a guarantee.</p>
    <p class="tribute"><span class="tl">This APP is a humble tribute to our</span> <span class="tl">great Pandit Shree Viresh Jain, whose wisdom</span> <span class="tl">lights the way for all who seek the stars.</span></p>
    </div>
  </div></div></div>`;
  document.getElementById('gfull').addEventListener('click', startFullPageSignIn);
  if (isStandalone()) return;
  const init = () => {
    window.google.accounts.id.initialize({
      client_id: GOOGLE_CLIENT_ID,
      callback: (r) => completeSignIn(r.credential),
    });
    window.google.accounts.id.renderButton(document.getElementById('gbtn'), { type: 'standard', theme: 'outline', size: 'large', shape: 'pill', text: 'signin' });
  };
  // The full-page fallback only matters when Google's button cannot load or render (in-app browsers, blockers), so it stays hidden otherwise.
  const showFallback = () => { const el = document.getElementById('gtrouble'); if (el) el.hidden = false; };
  const checkRendered = () => setTimeout(() => { if (!document.querySelector('#gbtn iframe, #gbtn div[role="button"]')) showFallback(); }, 2500);
  if (window.google?.accounts?.id) { init(); checkRendered(); }
  else {
    let waited = 0;
    const t = setInterval(() => {
      waited += 100;
      if (window.google?.accounts?.id) { clearInterval(t); init(); checkRendered(); }
      else if (waited >= 6000) { clearInterval(t); showFallback(); }
    }, 100);
  }
}

function showBlocked(message) {
  app.innerHTML = `<div class="wrap"><div class="panel"><div class="signin">
    <h1>Cosmic Math</h1><p class="error">${esc(message)}</p>
    <button class="btn-secondary" id="blockedOut">Sign out</button></div></div></div>`;
  document.getElementById('blockedOut').addEventListener('click', signOut);
}

async function signOut() {
  const session = getSession();
  if (session) { try { await call('kundliPublic_logout', { sessionToken: session }); } catch { /* the device is signed out here either way */ } }
  clearSession();
  clearProfile();
  chooseId('');
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  memoryToken = '';
  window.google?.accounts?.id?.disableAutoSelect();
  showSignIn();
}

// Any call may find the sign-in expired (Google tokens last about an hour).
async function guarded(fn) {
  try { return await fn(); } catch (err) {
    if (err instanceof AuthError) { showSignIn('Your sign-in expired. Please sign in again.'); return undefined; }
    if (err instanceof AccessError) { showBlocked(err.message); return undefined; }
    throw err;
  }
}

// A phone suspends a request the moment the app is left, and the browser then reports "Load failed" although the server usually still
// finishes and saves the answer. So after a network failure wait until the app is back in front, look for the saved answer, and only
// resend if it never arrived.
const isNetworkError = (e) => e instanceof TypeError || /load failed|failed to fetch|network ?error|network connection/i.test(String((e && e.message) || ''));
const whenVisible = () => (document.visibilityState === 'visible' ? Promise.resolve() : new Promise((res) => { const on = () => { if (document.visibilityState === 'visible') { document.removeEventListener('visibilitychange', on); res(); } }; document.addEventListener('visibilitychange', on); }));
async function askSurvivingBackground(send, loadHistory, question) {
  const sentAt = Date.now() - 10000;
  try { return await send(); } catch (err) {
    if (!isNetworkError(err)) throw err;
    await whenVisible();
    for (let i = 0; i < 8; i++) {
      try {
        const found = (await loadHistory() || []).find((x) => x.question === question && Date.parse(x.askedAt) >= sentAt);
        if (found) return { entry: found };
      } catch { /* still offline; try again */ }
      await new Promise((r) => setTimeout(r, 3000));
    }
    return send();
  }
}

// ---------------------------------------------------------------- list

const initialOf = (w) => (String(w.name || w.email || '?').trim()[0] || '?').toUpperCase();
function avatarHtml(w) {
  return w.picture
    ? `<img class="avatar" src="${esc(w.picture)}" alt="" width="24" height="24" referrerpolicy="no-referrer" />`
    : `<span class="avatar avatar--initial" aria-hidden="true">${esc(initialOf(w))}</span>`;
}


// ---------------------------------------------------------------- daily 7am notifications

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
// iPhone and iPad only deliver web push to an app added to the Home Screen; every other browser can subscribe in the page itself.
function pushSupport() {
  if (!window.isSecureContext) return { ok: false, reason: 'Notifications need a secure (https) connection.' };
  if (isIos() && !isStandalone()) return { ok: false, reason: 'On iPhone and iPad, first tap Share, then "Add to Home Screen", and open Cosmic Math from the Home Screen. Notifications can be turned on there.' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { ok: false, reason: 'This browser does not support notifications. Try Chrome, Edge, Firefox or Safari, or add Cosmic Math to your Home Screen.' };
  return { ok: true };
}
function keyToBytes(b64) {
  const raw = atob((b64 + '='.repeat((4 - (b64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function pushRegistration() { return navigator.serviceWorker.ready; }
async function pushState() {
  const sup = pushSupport();
  if (!sup.ok) return { supported: false, reason: sup.reason, subscribed: false };
  const sub = await (await pushRegistration()).pushManager.getSubscription();
  return { supported: true, subscribed: !!sub && Notification.permission === 'granted', blocked: Notification.permission === 'denied' };
}
// Must run from a tap: browsers only show the permission prompt for a user gesture.
async function enablePush() {
  const sup = pushSupport();
  if (!sup.ok) throw new Error(sup.reason);
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(perm === 'denied' ? 'Notifications are blocked for this site. Allow them in your browser or phone settings, then try again.' : 'Permission was not given.');
  const { publicKey } = await call('kundliPublic_pushConfig');
  const reg = await pushRegistration();
  const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyToBytes(publicKey) });
  await call('kundliPublic_pushSubscribe', { subscription: sub.toJSON(), userAgent: navigator.userAgent });
}
async function disablePush() {
  const sub = await (await pushRegistration()).pushManager.getSubscription();
  if (!sub) return;
  try { await call('kundliPublic_pushUnsubscribe', { endpoint: sub.endpoint }); } finally { await sub.unsubscribe(); }
}

// The red number on the Notifications button: notices that are valid now and have not been opened yet on this device, for the person chosen on Home. Opening a notice tile
// marks it as seen. Kept in this browser only; it is a convenience, so a cleared or blocked store just shows every valid notice as new again.
const SEEN_KEY = 'cm_seen_notices';
const seenNotices = () => { try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch { return new Set(); } };
function markNoticesSeen(items) {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify([...new Set([...seenNotices(), ...items.map((n) => n.id)])].slice(-40))); } catch { /* storage unavailable */ }
}
function drawNoticeBadge(count) {
  const badge = document.getElementById('notifyBadge'), btn = document.getElementById('notifyToggle');
  if (!badge || !btn) return;
  badge.hidden = !count; badge.textContent = count > 9 ? '9+' : String(count);
  btn.setAttribute('aria-label', count ? `Information, ${count} new` : 'Information');
}
async function refreshNoticeBadge() {
  if (!selectedId) { drawNoticeBadge(0); return; }
  try {
    const r = await call('kundliPublic_notices', { kundliId: selectedId });
    const seen = seenNotices();
    drawNoticeBadge(r.needsMine ? 0 : (r.items || []).filter((n) => Date.parse(n.validUntil) > Date.now() && !seen.has(n.id)).length);
  } catch { /* no badge if it cannot be checked */ }
}
// Notifications are shown as square tiles. Tapping one opens it in a popup, and in that popup a swipe from right to left moves to the next tile (left to right, back).
// The tiles follow the person chosen on Home, like Ask, Check and Chart. The last answer is kept on this device (stale-while-revalidate) so the popup fills at once and
// then refreshes. Times in Today, Nazar and Good time use the phone's location, or a city typed in, or the birth place.
// Cells may carry a second line after a newline (stars, how to wear), shown smaller under the first.
function ntileTable(t) {
  const cell = (c) => { const [a, ...r] = String(c).split('\n'); return `${esc(a)}${r.length ? `<small>${esc(r.join(' '))}</small>` : ''}`; };
  return `<div class="ntile-tablewrap"><table class="ntile-table"><thead><tr>${t.head.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${t.rows.map((r) => `<tr>${r.map((c, i) => (i ? `<td>${cell(c)}</td>` : `<th scope="row">${cell(c)}</th>`)).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const TILE_ICONS = { daily: '\u{1F305}', sky: '\u{1F319}', headsup: '\u{26A0}\u{FE0F}', debts: '⚖️', today: '\u{1F4C5}', changes: '\u{1F504}', festivals: '\u{1FA94}', goodtime: '⏰', nazar: '\u{1F9FF}', vastu: '\u{1F3E0}', gemstone: '\u{1F48E}', metal: '\u{1F517}' };
const LOC_KEY = 'cm_place', CACHE_KEY = 'cm_notif_cache';
const loadPlace = () => { try { return JSON.parse(localStorage.getItem(LOC_KEY) || 'null'); } catch { return null; } };
const savePlace = (p) => { try { if (p) localStorage.setItem(LOC_KEY, JSON.stringify(p)); else localStorage.removeItem(LOC_KEY); } catch { /* storage unavailable */ } };
const placeAskedOff = () => { try { return localStorage.getItem(LOC_KEY + '_off') === '1'; } catch { return false; } };
const setPlaceAskedOff = (v) => { try { if (v) localStorage.setItem(LOC_KEY + '_off', '1'); else localStorage.removeItem(LOC_KEY + '_off'); } catch { /* storage unavailable */ } };
const istDay = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const loadCache = (key) => { try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); return c && c.key === key && c.day === istDay() ? c : null; } catch { return null; } };
const saveCache = (key, notices, extras) => { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ key, day: istDay(), notices, extras })); } catch { /* storage unavailable */ } };
function phonePlace() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('This device cannot share its location. Type a city instead.')); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: Number(pos.coords.latitude.toFixed(4)), lon: Number(pos.coords.longitude.toFixed(4)), tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      (err) => reject(new Error(err.code === 1 ? 'Location is blocked for this site. Allow it in your browser or phone settings, or type a city.' : 'Could not get your location. Type a city instead.')),
      { timeout: 8000, maximumAge: 600000 });
  });
}
// The phone's location is taken when the app opens, not when the popup does: the permission prompt is shown then if the browser has not been asked yet, and the position is
// refreshed silently once it is allowed. A typed city is an explicit choice and is left alone; a refusal just leaves the times on the birth place.
let autoPlaceDone = false;
async function autoPlace() {
  if (autoPlaceDone) return;
  autoPlaceDone = true;
  if (loadPlace()?.city) return;
  let state = 'unknown';
  try { state = (await navigator.permissions.query({ name: 'geolocation' })).state; } catch { /* no Permissions API: the saved flag stands in */ }
  if (state === 'denied' || (state === 'unknown' && placeAskedOff())) return;
  try { savePlace(await phonePlace()); } catch { if (state === 'unknown') setPlaceAskedOff(true); }
}
// The page behind a popup must not scroll with it. Counted, since the tile popup opens on top of the notifications popup.
let scrollLocks = 0;
function lockScroll() { if (scrollLocks++ === 0) { document.documentElement.style.overflow = 'hidden'; document.body.style.overflow = 'hidden'; } }
function unlockScroll() { if (scrollLocks > 0 && --scrollLocks === 0) { document.documentElement.style.overflow = ''; document.body.style.overflow = ''; } }
// The days and times in a tile as a calendar file (.ics), which Google, Apple and Outlook calendars all open. Times are UTC so they land at the right local time everywhere;
// a weekly remedy carries its last date (UNTIL), and each event carries a reminder 30 minutes before.
const icsEscape = (t) => String(t).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsFold = (line) => { const out = []; let s = line; while (s.length > 70) { out.push(s.slice(0, 70)); s = ' ' + s.slice(70); } out.push(s); return out.join('\r\n'); };
const icsStamp = (iso) => iso.replace(/[-:]/g, '');
function icsFor(events) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Cosmic Math//Remedies//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  const now = icsStamp(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'));
  for (const e of events) {
    lines.push('BEGIN:VEVENT', `UID:${e.id}@cosmicmath.in`, `DTSTAMP:${now}`);
    if (e.allDay) lines.push(`DTSTART;VALUE=DATE:${e.allDay.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${new Date(Date.parse(`${e.allDay}T00:00:00Z`) + 86400000).toISOString().slice(0, 10).replace(/-/g, '')}`);
    else lines.push(`DTSTART:${icsStamp(e.start)}`, `DTEND:${icsStamp(e.end)}`);
    lines.push(`SUMMARY:${icsEscape(e.title)}`, `DESCRIPTION:${icsEscape(e.description)}`);
    if (e.weeklyUntil) lines.push(`RRULE:FREQ=WEEKLY;UNTIL=${e.weeklyUntil.replace(/-/g, '')}T235959Z`);
    lines.push('BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(e.title)}`, 'END:VALARM', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}
function downloadIcs(events, who) {
  const url = URL.createObjectURL(new Blob([icsFor(events)], { type: 'text/calendar;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = `${String(who || 'cosmic-math').replace(/[^\w]+/g, '-').toLowerCase()}-remedies.ics`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
// Whether an old debt is active now and until when, or when it next becomes active, so a debt that is in the chart but not running is not left unexplained.
const debtStatus = (d) => {
  const day = (iso) => fmtDate(`${iso}T12:00:00`);
  if (d.activeNow) return `Running now${d.activeUntil ? `, until ${day(d.activeUntil)}` : ''}.`;
  return d.nextFrom ? `Not running now. Next active from ${day(d.nextFrom)}.` : 'Not running now, and not active in the next five years.';
};
// Icons for the bottom row (inline coloured SVG): a calendar with a plus, and a download arrow for the file.
const CAL_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2.5" fill="#fff" stroke="#D9D2C3" stroke-width="0.8"/><path d="M3.5 7.5A2.5 2.5 0 0 1 6 5h12a2.5 2.5 0 0 1 2.5 2.5V10h-17z" fill="#E5484D"/><rect x="7.5" y="3" width="2" height="4" rx="1" fill="#B8343A"/><rect x="14.5" y="3" width="2" height="4" rx="1" fill="#B8343A"/><path d="M12 12.8v5M9.5 15.3h5" stroke="#2F9E6B" stroke-width="2.2" stroke-linecap="round"/></svg>';
const FILE_ICON = '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><rect x="4" y="3.5" width="16" height="17" rx="2.5" fill="#fff" stroke="#D9D2C3" stroke-width="0.8"/><path d="M12 7v7.5M8.8 11.8 12 15l3.2-3.2" fill="none" stroke="#3B82F6" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 18h8" stroke="#E5484D" stroke-width="2" stroke-linecap="round"/></svg>';
function buildTiles(r, x) {
  const seen = seenNotices();
  const tiles = [];
  const person = x?.person || r.person || '';
  for (const n of (r.items || [])) {
    if (!(Date.parse(n.validUntil) > Date.now())) continue;
    const lines = String(n.body).split('\n').filter(Boolean);
    tiles.push({ noticeId: n.id, key: n.kind === 'sky' ? 'sky' : '', events: n.events || [], icon: TILE_ICONS[n.kind] || '\u{1F514}', title: n.title, hint: lines[0] || '', blocks: [{ lines }], unseen: !seen.has(n.id) });
  }
  if (Array.isArray(r.debts)) {
    const running = r.debts.filter((d) => d.activeNow).length;
    tiles.push({ key: 'debts', events: Object.values(x?.debtCalendar || {}).flat(), icon: TILE_ICONS.debts, title: 'Old debts', hint: r.debts.length ? `${r.debts.length} in the chart${running ? `, ${running} running now` : ''}` : 'None clear in the chart',
      blocks: r.debts.length ? r.debts.map((d) => ({ title: d.title + (d.activeNow ? ' (running now)' : ''), lines: [debtStatus(d), d.why, `Affects: ${d.areasText}`, `Remedy: ${d.remedy}`] })) : [{ lines: ['No clear old debt shows in this chart.'] }] });
  }
  for (const s of (x?.sections || [])) tiles.push({ key: s.id, events: s.events || [], icon: TILE_ICONS[s.id] || '✨', title: s.title, hint: s.hint || s.items.slice(0, 2).map((i) => i.title).join(' · '), intro: s.intro, blocks: s.items, locatable: ['today', 'goodtime', 'nazar'].includes(s.id) });
  tiles.forEach((t) => { t.person = person; });
  return tiles;
}
function tilesGridHtml(tiles) {
  return `<div class="ntiles">${tiles.map((t, i) => `<button type="button" class="ntile" data-i="${i}"><span class="ntile-icon" aria-hidden="true">${t.icon}</span><b>${esc(t.title)}</b><small>${esc(t.hint)}</small>${t.unseen ? '<span class="ntile-dot" aria-label="New"></span>' : ''}</button>`).join('')}</div>`;
}
// "Ask more" on an Information result: the Ask screen opens for the chosen person with this question already typed in the box, for the person to
// edit and send (same as tapping a suggested question). Worded per tile so the answer is about that remedy, not the whole tile. Mirrors KundliReading.js.
function askQuestion(tile, block) {
  const title = block && block.title ? block.title.replace(/\s*\(running now\)$/, '') : '';
  if (!title) return `Tell me more about "${tile.title}" for me: why it applies to my chart and what I should do.`;
  if (tile.key === 'nazar') return `Tell me more about this nazar remedy for me: ${title}. Why does my chart need it, and how exactly should I do it?`;
  if (tile.key === 'vastu') return `Tell me more about this Vastu advice for me: ${title}. Why does it suit my chart?`;
  if (tile.key === 'goodtime') return `Tell me more about the good time to start: ${title}. Which day and time suit me best, and why?`;
  if (tile.key === 'changes') return `Tell me more about the ${title.toLowerCase()} in my chart. What do they mean for me and what should I do?`;
  return `Tell me more about "${title}" (${tile.title}) for me.`;
}
let pendingQuestion = '';    // a question waiting to be put in the Ask box once that screen is drawn
let fillAsk = null;          // puts text in the Ask box of the screen now showing
function askFromInfo(question) {
  if (!selectedId) return;
  pendingQuestion = question;
  if (detailId === selectedId && fillAsk && document.getElementById('q')) { showTab('ask'); const q = pendingQuestion; pendingQuestion = ''; fillAsk(q); window.scrollTo(0, 0); return; }
  goTab('ask');
}
function openTileDetail(tiles, start, onOpen, ctl) {
  let i = start;
  const overlay = document.createElement('div');
  overlay.className = 'ntile-overlay';
  overlay.innerHTML = `<div class="ntile-panel" role="dialog" aria-modal="true"><div class="ntile-head"><button type="button" class="ntile-nav" data-d="-1" aria-label="Previous">&lsaquo;</button><h2 class="ntile-title"></h2><button type="button" class="ntile-nav" data-d="1" aria-label="Next">&rsaquo;</button></div><div class="ntile-body"></div><div class="ntile-foot"><span class="ntile-count"></span><button type="button" class="btn-primary ntile-close">Close</button></div></div>`;
  document.body.appendChild(overlay);
  lockScroll();
  const q = (sel) => overlay.querySelector(sel), body = q('.ntile-body');
  const askQs = [];
  const locHtml = () => `<div class="ntile-loc"><span>\u{1F4CD} Times for <b>${esc(ctl.label || 'the birth place')}</b></span><button type="button" class="ntile-loc-btn" data-act="toggle">Change</button></div><div class="ntile-loc-form" hidden><div class="ntile-loc-city"><input type="text" placeholder="Type a city" aria-label="City" /><button type="button" class="ntile-loc-btn" data-act="city">Set</button></div><p class="ntile-loc-err" hidden></p></div>`;
  const draw = (dir) => {
    const t = tiles[i];
    q('.ntile-title').textContent = `${t.icon} ${t.title}`;
    askQs.length = 0;
    const askBtn = (question) => { askQs.push(question); return `<button type="button" class="btn-secondary ntile-ask" data-ask="${askQs.length - 1}">Ask more</button>`; };
    const canAsk = !!ctl?.askMore && !!t.person;
    // One button under each titled result (each remedy), or a single one at the end of a tile whose results have no titles.
    body.innerHTML = (t.person ? `<p class="ntile-for">For <b>${esc(t.person)}</b></p>` : '') + (t.locatable && ctl ? locHtml() : '') + (t.intro ? `<p class="muted">${esc(t.intro)}</p>` : '') + t.blocks.map((b) => `${b.title ? `<h4>${esc(b.title)}</h4>` : ''}${b.table ? ntileTable(b.table) : ''}${b.lines.map((l) => `<p>${esc(l)}</p>`).join('')}${canAsk && b.title ? askBtn(askQuestion(t, b)) : ''}`).join('') + (canAsk && !t.blocks.some((b) => b.title) ? askBtn(askQuestion(t, null)) : '');
    body.scrollTop = 0;
    q('.ntile-count').textContent = `${i + 1} of ${tiles.length}`;
    overlay.querySelectorAll('.ntile-nav').forEach((b) => { b.disabled = (Number(b.dataset.d) < 0 && i === 0) || (Number(b.dataset.d) > 0 && i === tiles.length - 1); });
    body.classList.remove('ntile-from-right', 'ntile-from-left'); void body.offsetWidth;
    if (dir) body.classList.add(dir > 0 ? 'ntile-from-right' : 'ntile-from-left');
    onOpen?.(t, i);
  };
  body.addEventListener('click', async (e) => {
    const ask = e.target.closest('[data-ask]');
    if (ask && ctl?.askMore) { const question = askQs[Number(ask.dataset.ask)]; close(); ctl.askMore(question); return; }
    const b = e.target.closest('[data-act]');
    if (!b || !ctl) return;
    const form = body.querySelector('.ntile-loc-form'), err = body.querySelector('.ntile-loc-err');
    if (b.dataset.act === 'toggle') { form.hidden = !form.hidden; return; }
    err.hidden = true; b.disabled = true;
    try {
      const v = body.querySelector('.ntile-loc-city input').value.trim();
      if (v.length < 2) throw new Error('Type a city name.');
      await ctl.onPlace({ city: v });
      draw(0);
    } catch (ex) { err.textContent = ex.message; err.hidden = false; b.disabled = false; }
  });
  const go = (d) => { const n = i + d; if (n >= 0 && n < tiles.length) { i = n; draw(d); } };
  const close = () => { document.removeEventListener('keydown', onKey); overlay.remove(); unlockScroll(); };
  const onKey = (e) => { if (e.target.tagName === 'INPUT') return; if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1); else if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  overlay.querySelectorAll('.ntile-nav').forEach((b) => b.addEventListener('click', () => go(Number(b.dataset.d))));
  q('.ntile-close').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  let x0 = null, y0 = null;
  const panel = q('.ntile-panel');
  panel.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  panel.addEventListener('touchend', (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
  }, { passive: true });
  draw(0);
}
// Fills the tile grid: from the saved copy at once, then from the server. apiNotices and apiExtras take the payload and return the server answer.
function startNotifyLoad(list, apiNotices, apiExtras, apiCalendar, ui) {
  let place = loadPlace(), notices = null, extras = null;
  const tiles = [], ctl = { label: '', askMore: (question) => { ui?.close?.(); askFromInfo(question); } };
  const sel = () => selectedId;
  const placeKey = () => (place ? (place.city || `${place.lat},${place.lon}`) : 'birth');
  const cacheKey = () => `${sel()}|${placeKey()}`;
  const extrasPayload = () => ({ kundliId: sel(), ...(place ? { place: place.city ? { city: place.city } : { lat: place.lat, lon: place.lon, tz: place.tz } } : {}) });
  if (apiCalendar) ctl.auto = (t) => apiCalendar({ ...extrasPayload(), tile: t.key });
  // One button for every tile at once, shown once the extra sections have loaded so the count is complete.
  const allEvents = () => { const m = new Map(); for (const t of tiles) for (const e of t.events || []) m.set(e.id, e); return [...m.values()]; };
  // The Add-all buttons live in the popup's bottom row (ui.bar), beside Close, and say how it went in ui.msg. Shown once the extra sections have loaded so the count is complete.
  const onAll = async (e) => {
    const b = e.currentTarget, msg = ui.msg;
    msg.hidden = false;
    if (b.dataset.all === 'ics') { downloadIcs(allEvents(), tiles[0]?.person); msg.textContent = 'The calendar file is ready. Open it to add the events.'; return; }
    b.disabled = true; msg.textContent = 'Adding everything\u2026 this can take a little while.';
    try { const r = await apiCalendar({ ...extrasPayload(), tile: 'all' }); msg.textContent = `Added ${r.added} to your Google Calendar${r.skipped ? `, ${r.skipped} were already there` : ''}.`; } catch (ex) { msg.textContent = ex.message; }
    b.disabled = false;
  };
  const renderBar = () => {
    if (!ui?.bar) return;
    ui.bar.querySelectorAll('[data-all]').forEach((b) => b.remove());
    const n = extras === null ? 0 : allEvents().length;
    if (!n) return;
    const end = ui.bar.querySelector('[data-bar-end]');
    const add = (kind, icon, label, cls) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.dataset.all = kind; b.innerHTML = icon; b.setAttribute('aria-label', label); b.title = `${label}: ${n} events from the tiles, each with a reminder 30 minutes before`; b.addEventListener('click', onAll); ui.bar.insertBefore(b, end); };
    if (apiCalendar) add('auto', CAL_ICON, 'Add all to my Google Calendar', 'btn-secondary');
    add('ics', apiCalendar ? FILE_ICON : CAL_ICON, apiCalendar ? 'Add all as a calendar file' : 'Add all to calendar', 'btn-secondary');
  };
  const render = () => {
    tiles.splice(0, tiles.length, ...buildTiles(notices || {}, extras));
    ctl.label = extras?.place?.label || '';
    list.innerHTML = tilesGridHtml(tiles) + (extras === null ? '<p class="muted">Loading more&hellip;</p>' : '');
    renderBar();
    if (ui?.title && tiles[0]?.person) ui.title.textContent = `${tiles[0].person}: Information`;
    list.querySelectorAll('.ntile').forEach((b) => b.addEventListener('click', () => openTileDetail(tiles, Number(b.dataset.i), (t, idx) => {
      if (!t.noticeId || !t.unseen) return;
      markNoticesSeen([{ id: t.noticeId }]); t.unseen = false;
      list.querySelector(`.ntile[data-i="${idx}"] .ntile-dot`)?.remove();
      drawNoticeBadge(tiles.filter((x) => x.noticeId && x.unseen).length);
    }, ctl)));
  };
  ctl.onPlace = async (p) => {
    const before = place;
    place = p;
    savePlace(p);
    try {
      const x = await apiExtras(extrasPayload());
      if (p?.city && x.place?.source !== 'city') throw new Error('Could not find that city. Try another name.');
      extras = x.needsMine ? { sections: [] } : x;
      saveCache(cacheKey(), notices, extras);
      render();
    } catch (err) { place = before; savePlace(before); throw err; }
  };
  const cached = sel() ? loadCache(cacheKey()) : null;
  if (cached) { notices = cached.notices; extras = cached.extras; render(); }
  (async () => {
    if (!sel()) { list.innerHTML = '<p class="muted">Choose a person on the Home screen to see their information.</p>'; return; }
    try {
      const n = await apiNotices({ kundliId: sel() });
      if (n.needsMine) { list.innerHTML = '<p class="muted">Choose a person on the Home screen to see their information.</p>'; return; }
      notices = n; render();
    } catch (e) { if (!notices) { list.innerHTML = `<p class="muted">Could not load: ${esc(e.message)}</p>`; return; } }
    const loadX = async () => {
      try { const x = await apiExtras(extrasPayload()); extras = x.needsMine ? { sections: [] } : x; saveCache(cacheKey(), notices, extras); render(); }
      catch { if (extras === null) { extras = { sections: [] }; render(); } }
    };
    await loadX();
  })();
}

// The Notifications button in the pinned bottom row (beside Feedback) opens one popup that holds everything: the tiles for the person chosen on Home, the single on/off switch
// for every notification (the daily forecast and the Amavasya, Purnima and grahan reminders all use the one push subscription of this device), and Send now.
function openNotifications() {
  document.getElementById('notifPopup')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'notifPopup';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto;overscroll-behavior:contain;z-index:40;';
  overlay.innerHTML = `<div class="panel" role="dialog" aria-modal="true" style="max-width:480px;width:100%;margin-top:24px;"><h2 style="margin:0 0 10px;" id="nTitle">Information</h2>
    <p class="muted" id="nStatus" hidden></p>
    <p class="error" id="nErr" hidden></p>
    <div id="nList"><p class="muted">Loading&hellip;</p></div>
    <p class="ntile-cal-msg" id="nAllMsg" hidden></p>
    <div class="actions ntile-bar" id="nBar"><button type="button" class="btn-secondary" id="nToggle" hidden></button><button type="button" class="btn-secondary" id="nTest" hidden>Send now</button><button type="button" class="btn-primary" id="nClose" data-bar-end>Close</button></div></div>`;
  document.body.appendChild(overlay);
  lockScroll();
  const $ = (id) => overlay.querySelector(id);
  const closeIt = () => { overlay.remove(); unlockScroll(); };
  $('#nClose').addEventListener('click', closeIt);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeIt(); });
  const show = (m) => { $('#nErr').hidden = !m; $('#nErr').textContent = m || ''; };
  const run = async (el, fn) => { show(''); el.disabled = true; try { await fn(); } catch (e) { show(e.message); } el.disabled = false; };
  const draw = async () => {
    const st = await pushState().catch(() => ({ supported: false, reason: 'Could not check notifications on this device.', subscribed: false }));
    // On or off is told by the button itself (Turn off or Turn on); the line is only for a reason notifications cannot work here.
    const setStatus = (t) => { $('#nStatus').textContent = t || ''; $('#nStatus').hidden = !t; };
    if (!st.supported) { setStatus(st.reason); $('#nToggle').hidden = true; $('#nTest').hidden = true; return; }
    setStatus(st.blocked ? 'Notifications are blocked in settings.' : '');
    $('#nToggle').hidden = false; $('#nToggle').textContent = st.subscribed ? 'Turn off' : 'Turn on';
    $('#nTest').hidden = !st.subscribed;
    $('#nToggle').onclick = async () => { await run($('#nToggle'), st.subscribed ? disablePush : enablePush); draw(); };
    $('#nTest').onclick = () => run($('#nTest'), () => call('kundliPublic_pushTest'));
  };
  draw();
  startNotifyLoad($('#nList'), (p) => call('kundliPublic_notices', p), (p) => call('kundliPublic_notifyExtras', p), null, { bar: $('#nBar'), msg: $('#nAllMsg'), title: $('#nTitle'), close: closeIt });
}

// The 7 am notification opens this: today's forecast in a popup, readable in full.
function showDailyPopup(m) {
  document.getElementById('dailyPopup')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'dailyPopup';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:16px;overflow-y:auto;z-index:40;';
  overlay.innerHTML = `<div class="panel" role="dialog" aria-modal="true" style="max-width:480px;width:100%;"><h2 style="margin:0 0 10px;">${esc(m.title)}</h2>
    ${String(m.body).split('\n').filter(Boolean).map((l) => `<p style="margin:0 0 10px;line-height:1.5;">${esc(l)}</p>`).join('')}
    <div class="actions"><button class="btn-primary" id="dailyClose">Close</button></div></div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('#dailyClose').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}
let pendingDaily = new URLSearchParams(location.search).has('daily');
async function openDailyFromLink() {
  pendingDaily = false;
  try { history.replaceState(null, '', location.pathname + location.hash); } catch { /* ignore */ }
  showDailyPopup({ title: 'Daily forecast', body: 'Loading today\u2019s forecast\u2026' });
  try { showDailyPopup(await call('kundliPublic_dailyForecast')); } catch (err) { showDailyPopup({ title: 'Daily forecast', body: err.message }); }
}
// The Amavasya, Purnima and grahan reminder opens the same popup with the next such day for the person's own chart.
let pendingSky = new URLSearchParams(location.search).has('sky');
// The heads-up before a difficult stretch opens the Information panel, where its tile is listed with the dates and what to take care of.
let pendingHeadsUp = new URLSearchParams(location.search).has('headsup');
function openHeadsUpFromLink() {
  pendingHeadsUp = false;
  try { history.replaceState(null, '', location.pathname + location.hash); } catch { /* ignore */ }
  openNotifications();
}
async function openSkyFromLink() {
  pendingSky = false;
  try { history.replaceState(null, '', location.pathname + location.hash); } catch { /* ignore */ }
  showDailyPopup({ title: 'Amavasya, Purnima and grahan', body: 'Loading\u2026' });
  try { showDailyPopup(await call('kundliPublic_skyEvents')); } catch (err) { showDailyPopup({ title: 'Amavasya, Purnima and grahan', body: err.message }); }
}
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'daily') showDailyPopup(e.data); });

async function renderList() {
  peopleCache = null;
  detailId = '';
  document.body.classList.remove('locked', 'typing');
  if (!getSession() && !currentToken()) return showSignIn();
  app.innerHTML = `<div class="wrap"><p class="muted">Loading&hellip;</p></div>`;
  let data;
  try { data = await guarded(() => call('kundliPublic_list')); } catch (err) { app.innerHTML = `<div class="wrap"><p class="error">${esc(err.message)}</p></div>`; return; }
  if (!data) return;
  const items = data.items;
  knownIds = items.map((k) => k.kundliId);
  syncedId = (items.find((k) => k.isMine) || {}).kundliId || '';
  if (items.length === 1) chooseId(items[0].kundliId);
  else if (selectedId && !knownIds.includes(selectedId)) chooseId('');
  // Someone who chose a person before (the old "This is me" tick, or on another device) keeps that choice here.
  if (!selectedId && syncedId) chooseId(syncedId);
  // While choosing a person for Ask, Check or Chart the list shows names only; every option stays on the Person tab.
  const pickMode = !!(pickTab && items.length);
  const prof = getProfile();
  const me = data.me || {};
  const who = { email: me.email || prof.email || '', name: me.name || prof.name || '', picture: prof.email && me.email && prof.email !== me.email ? '' : (prof.picture || '') };
  app.innerHTML = `<div class="wrap wrap--tabs${pickMode ? '' : ' wrap--home'}">
    <div class="top top--home"><h1>Cosmic Math</h1>${pickMode ? '' : `<div class="top-tools"><button type="button" class="btn-secondary btn-small" id="langBtn" title="Language CosmicMath answers in${lang ? ` (${esc(langName(lang))})` : ''}">Language</button><button class="btn-secondary btn-small signout" id="signOut" title="${esc(who.email ? `Signed in as ${who.email}` : 'Sign out')}">${avatarHtml(who)}Sign out</button></div>`}</div>
    ${pickMode ? `<p class="pick-prompt">Choose a person to continue to ${esc((TABS.find((t) => t[0] === pickTab) || [0, ''])[1])}.</p>` : '<div class="intro-row"><p class="muted">Add yourself and family, then ask CosmicMath about any of them.</p><button type="button" class="btn-primary btn-small" id="addBtn">+ Add a<br>birth chart</button></div>'}
    ${pickMode ? `<div class="tiles tiles--pick">${items.map((k) => `<div class="tile tile--pick" role="button" tabindex="0" data-open="${esc(k.kundliId)}"><b>${esc(k.name)}</b></div>`).join('')}</div>` : items.length ? `<div class="tiles">${items.map((k) => `<div class="tile tile--compact${k.kundliId === selectedId ? ' tile--selected' : ''}" role="button" tabindex="0" aria-pressed="${k.kundliId === selectedId}" data-select="${esc(k.kundliId)}"><b class="tile-name">${esc(k.name)}</b><span class="tile-actions"><button type="button" class="btn-secondary btn-small" data-edit="${esc(k.kundliId)}">Edit</button><button type="button" class="btn-danger btn-small" data-del="${esc(k.kundliId)}">Delete</button></span><span class="muted tile-line">${esc(fmtBirth(k))}${k.place ? ` &middot; ${esc(k.place)}` : ''}</span>${k.timeUnknown ? `<span class="tile-note">${k.rectification?.status === 'applied' ? `Birth time estimated at ${esc(fmtTime12(k.birthTime))} from life events.` : 'Birth time not known, so answers are approximate.'} <button type="button" class="btn-link" data-rectify="${esc(k.kundliId)}">${k.rectification?.status === 'applied' ? 'Redo' : 'Find birth time'}</button></span>` : ''}</div>`).join('')}</div>`
      : `<div class="panel"><p class="muted">No one added yet. Tap &ldquo;Add a birth chart&rdquo; to begin.</p></div>`}
    ${pickMode ? '' : `<div class="home-dock" id="homeDock"><div class="home-dock-inner"><div class="footer-actions"><button type="button" class="btn-primary" id="notifyToggle">Information<span class="notify-badge" id="notifyBadge" hidden></span></button><button type="button" class="btn-secondary" id="fbBtn">Feedback or complaint</button></div></div></div>`}
    ${tabBarHtml(pickTab || 'home')}
  </div>`;
  wireTabs();
  // On phones the forecast / Feedback row is pinned above the tab bar; the list (forecast panel included) gets bottom room for exactly its height.
  const dock = document.getElementById('homeDock');
  if (dock) {
    const wrapEl = app.querySelector('.wrap');
    const fitDock = () => wrapEl.style.setProperty('--dock-h', `${dock.offsetHeight}px`);
    fitDock();
    if (window.ResizeObserver) new ResizeObserver(fitDock).observe(dock);
  }
  document.getElementById('signOut')?.addEventListener('click', signOut);
  // A picture that fails to load (blocked, expired link) falls back to the letter.
  document.querySelector('#signOut img.avatar')?.addEventListener('error', (e) => { e.target.replaceWith(Object.assign(document.createElement('span'), { className: 'avatar avatar--initial', textContent: initialOf(who) })); });
  onLangChange = null;
  wireFooter();
  document.getElementById('notifyToggle')?.addEventListener('click', openNotifications);
  if (!pickMode) { refreshNoticeBadge(); autoPlace(); }
  if (pendingDaily) openDailyFromLink();
  if (pendingSky) openSkyFromLink();
  if (pendingHeadsUp && !pickMode) openHeadsUpFromLink();
  document.getElementById('addBtn')?.addEventListener('click', () => openModal(null, renderList));
  app.querySelectorAll('[data-rectify]').forEach((btn) => {
    btn.addEventListener('keydown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => { e.stopPropagation(); openRectify(btn.dataset.rectify); });
  });
  // Edit and Delete sit on the tile, since a phone has no person screen header to hold them.
  app.querySelectorAll('[data-edit], [data-del]').forEach((btn) => {
    btn.addEventListener('keydown', (e) => e.stopPropagation());
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const k = items.find((x) => x.kundliId === (btn.dataset.edit || btn.dataset.del));
      if (!k) return;
      if (btn.dataset.edit) { openModal(k, renderList); return; }
      if (!window.confirm(`Delete ${k.name} and the saved chat? This cannot be undone.`)) return;
      btn.disabled = true;
      try { await guarded(() => call('kundliPublic_delete', { kundliId: k.kundliId })); if (selectedId === k.kundliId) chooseId(''); renderList(); } catch (err) { alert(err.message); btn.disabled = false; }
    });
  });
  // Tapping a tile on Home makes that person the one Ask, Check and Chart work on; it does not leave Home.
  app.querySelectorAll('[data-select]').forEach((el) => {
    const pick = (e) => {
      if (e.target.closest('button, label, input, a')) return;
      chooseId(el.dataset.select);
      app.querySelectorAll('[data-select]').forEach((t) => { const on = t === el; t.classList.toggle('tile--selected', on); t.setAttribute('aria-pressed', String(on)); });
    };
    el.addEventListener('click', pick);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { pick(e); e.preventDefault(); } });
  });
  app.querySelectorAll('[data-open]').forEach((el) => {
    // Picking a person carries on to the tab that was tapped, or the one used last.
    const go = () => { chooseId(el.dataset.open); pickTab = ''; renderDetail(el.dataset.open); };
    el.addEventListener('click', go);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  });
}

// ---------------------------------------------------------------- person + chat

// How much of the bottom of the screen the on-screen keyboard covers, as a CSS variable, so the full-screen chat always ends at the keyboard
// (a pinch-zoom is ignored). Where the browser already shrinks the page for the keyboard this stays 0.
if (window.visualViewport) {
  const syncKeyboard = () => {
    const vv = window.visualViewport;
    document.documentElement.style.setProperty('--kb', (vv.scale > 1.01 ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))) + 'px');
  };
  window.visualViewport.addEventListener('resize', syncKeyboard);
  window.visualViewport.addEventListener('scroll', syncKeyboard);
}

// Bottom tab bar on every screen (phones and tablets). Ask, Check and Chart work on one person, so tapping one asks
// who first unless a person is already chosen; Home is the list of everyone, and the screen the app opens on. On wide screens the bar is hidden and the
// page shows everything, as before. Mirrors KundliReading.js.
let detailTab = 'ask';       // last of ask / check / chart that was open
let selectedId = '';         // the person the tabs work on, remembered on this device
let pickTab = '';            // a tab was tapped with nobody chosen: the Person list then asks "whose chart?"
// Suggested questions a person did not ask stay in the chat under the answer they came with, still tappable. Kept for this visit only.
const leftovers = new Map();
const leftKey = (kundliId, askedAt) => `${kundliId}|${askedAt || 'start'}`;
const fuBlock = (curiosity, sugg, old) => `<div class="fu${old ? ' fu--old' : ''}">${curiosity ? `<p>${esc(curiosity)}</p>` : ''}<div class="fu-chips">${sugg.map((t) => `<button type="button" class="fu-chip" aria-pressed="false">${esc(t)}</button>`).join('')}</div></div>`;
const leftoverHtml = (kundliId, askedAt) => { const r = leftovers.get(leftKey(kundliId, askedAt)); return r && r.length ? fuBlock('More to ask:', r, true) : ''; };
const threadHtml = (kundliId, hist, hint) => (hist.length ? leftoverHtml(kundliId, '') + [...hist].reverse().map((e) => answerHtml(e) + leftoverHtml(kundliId, e.askedAt)).join('') : hint);

let knownIds = [];           // people from the last list load, to check selectedId against
let detailId = '';           // the person whose screen is showing now, empty on the list
const SELECTED_KEY = 'ssa_kundli_selected';
try { selectedId = localStorage.getItem(SELECTED_KEY) || ''; } catch { /* storage blocked: nobody is remembered */ }
// The person chosen on Home drives Ask, Check, Chart and the Notifications. The choice is also sent to the server (the one chart it keeps as the person's current one), so the
// daily 7 am forecast and the Amavasya, Purnima and grahan reminders, which are sent from there, are for the same person.
let syncedId = '';
const chooseId = (id) => {
  selectedId = id;
  try { if (id) localStorage.setItem(SELECTED_KEY, id); else localStorage.removeItem(SELECTED_KEY); } catch { /* ignore */ }
  if (id && id !== syncedId) { syncedId = id; call('kundliPublic_setMine', { kundliId: id, mine: true }).catch(() => { syncedId = ''; }); }
  refreshNoticeBadge();
};
const TABS = [['home', 'Home'], ['ask', 'Ask'], ['check', 'Check'], ['chart', 'Chart']];
const TAB_ICONS = {
  home: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>',
  ask: '<path d="M4 5h16v11H9l-5 4z"/>',
  check: '<circle cx="12" cy="12" r="8"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/>',
  chart: '<rect x="4" y="4" width="16" height="16"/><path d="M4 12h16M12 4v16"/>',
};
const tabBarHtml = (active) => `<nav class="tabbar" aria-label="Sections">${TABS.map(([id, label]) => `<button type="button" data-tab="${id}"${id === active ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${TAB_ICONS[id]}</svg><span>${label}</span></button>`).join('')}</nav>`;
// The chat's full-screen lock must only hold while the chat itself is showing, or the other tabs could not scroll.
function syncLock() {
  const c = document.getElementById('chat');
  document.body.classList.toggle('locked', !!c && c.classList.contains('full') && (!true || detailTab === 'ask'));
}
function showTab(id) {
  detailTab = id;
  app.querySelectorAll('.pane').forEach((p) => p.classList.toggle('pane--off', p.dataset.pane !== id));
  app.querySelectorAll('.tabbar [data-tab]').forEach((b) => (b.dataset.tab === id ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  syncLock();
}
function goTab(id) {
  window.scrollTo(0, 0);
  if (id === 'home') { pickTab = ''; renderList(); return; }
  if (knownIds.length === 1) chooseId(knownIds[0]);
  if (!selectedId || !knownIds.includes(selectedId)) { detailTab = id; pickTab = id; renderList(); return; }
  if (detailId === selectedId) showTab(id); else { detailTab = id; renderDetail(selectedId); }
}
function wireTabs() {
  app.querySelectorAll('.tabbar [data-tab]').forEach((b) => b.addEventListener('click', () => goTab(b.dataset.tab)));
}

async function renderDetail(kundliId) {
  app.innerHTML = `<div class="wrap"><p class="muted">Calculating chart&hellip;</p></div>`;
  let data;
  try { data = await guarded(() => call('kundliPublic_get', { kundliId })); } catch (err) { app.innerHTML = `<div class="wrap"><p class="error">${esc(err.message)}</p><button class="btn-secondary" id="back">Back</button></div>`; document.getElementById('back').addEventListener('click', renderList); return; }
  if (!data) return;
  const { kundli: k, chart, history } = data;
  let hist = [...history];
  onLangChange = null;
  detailId = kundliId;
  chooseId(kundliId);
  // A person added just now is not in the list loaded earlier; without this the tab bar thinks nobody is chosen (or picks the only older person).
  if (!knownIds.includes(kundliId)) knownIds = [...knownIds, kundliId];
  if (!['ask', 'check', 'chart'].includes(detailTab)) detailTab = 'ask';

  app.innerHTML = `<div class="wrap wrap--tabs">
    <button class="btn-link" id="back">&larr; Everyone</button>
    <div class="top"><h1>${esc(k.name)}</h1><button type="button" class="btn-secondary btn-small change-person" id="changePerson">Change</button></div>
    <p class="muted born-line">Born ${esc(fmtBirth(k))} &middot; ${esc(k.place || '')}</p>
    <div class="pane" data-pane="person">
    <div style="display:flex;gap:8px;margin:8px 0;"><button class="btn-secondary btn-small" id="edit">Edit</button><button class="btn-danger btn-small" id="del">Delete</button></div>
    </div>
    ${k.timeUnknown ? `<div class="timebanner"><span>${k.rectification?.status === 'applied' ? `Birth time estimated at ${esc(fmtTime12(k.birthTime))} from life events, so answers about houses are approximate.` : 'Birth time not known, so answers are approximate until you find it.'}</span><button type="button" class="btn-secondary btn-small" id="rectifyBtn">${k.rectification?.status === 'applied' ? 'Redo' : 'Find birth time'}</button></div>` : ''}

    <div class="pane" data-pane="ask">
    <div class="panel chat" id="chat">
      <div class="top"><h2 style="margin:0;"><span class="chat-title-wide">Ask CosmicMath</span><span class="chat-title-name">${esc(k.name)}</span></h2><div class="tools"><button class="btn-secondary btn-small ideas-btn" id="ideas" aria-label="Question ideas" title="Question ideas">i</button><button class="btn-secondary btn-small" id="langTop">Language</button>${canSpeak ? `<button class="btn-secondary btn-small" id="voiceOn" aria-pressed="${autoRead()}" title="Read new answers aloud">&#128266;<span class="lg"> Voice</span></button>` : ''}<button class="btn-secondary btn-small" id="clear" ${hist.length ? '' : 'hidden'}>Clear chat</button><button class="btn-secondary btn-small chat-change" id="chatChange">Change</button><button class="btn-secondary btn-small" id="full" aria-pressed="false">Full<span class="lg"> screen</span></button></div></div>
      <div class="thread" id="thread" aria-live="polite">${threadHtml(kundliId, hist, hintHtml())}</div>
      <p class="muted" id="langStatus" hidden></p>
      <p class="error" id="askErr" hidden></p>
      <form class="composer" id="askForm">
        <textarea id="q" rows="1" placeholder="Ask anything, e.g. Will I get a promotion this year?"></textarea>
        <div class="send-col">
          ${canListen ? '<button class="btn-secondary mic" id="mic" type="button" aria-label="Talk to ask" aria-pressed="false" title="Talk to ask">&#127908;</button>' : ''}
          <button class="btn-primary" id="send" type="submit">Send</button>
        </div>
      </form>
    </div>
    </div>

    <div class="pane" data-pane="check">
    ${SUIT_KINDS.map((kd) => suitTileHtml(kd, k)).join('')}
    </div>

    <div class="pane" data-pane="chart">
    <div class="panel"><details ${true ? 'open' : ''}><summary>Birth chart</summary>${southChartHtml(chart)}<div class="table-scroll">${planetTableHtml(chart)}</div></details></div>
    </div>
    <div class="pane" data-pane="person">${footerHtml()}</div>
    ${tabBarHtml(detailTab)}
  </div>`;
  wireFooter();
  wireTabs();
  showTab(detailTab);
  app.querySelectorAll('.suit-form').forEach((form) => form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const kind = form.dataset.kind, tile = form.closest('.suit-tile');
    const val = form.querySelector('.suit-val').value.trim();
    const err = tile.querySelector('.suit-err'), out = tile.querySelector('.suit-out'), go = form.querySelector('.suit-go');
    err.hidden = true;
    if (!val) { err.textContent = 'Please type what to check.'; err.hidden = false; return; }
    const inc = kind === 'company' ? isoFromDmy(form.querySelector('.suit-date').value) : '';
    if (inc === null) { err.textContent = 'Please type the date of incorporation as dd/mm/yyyy.'; err.hidden = false; return; }
    go.disabled = true; go.textContent = 'Checking\u2026';
    try {
      const r = await guarded(() => call('kundliPublic_suitability', { kundliId: k.kundliId, kind, value: val, ...(kind === 'company' ? { incorporationDate: inc || undefined, incorporationPlace: form.querySelector('.suit-place').value.trim() || undefined } : {}) }));
      if (r) { out.innerHTML = suitabilityHtml(r); wireGrowth(out); out.hidden = false; }
    } catch (ex) { err.textContent = ex.message; err.hidden = false; out.hidden = true; }
    go.disabled = false; go.textContent = 'Check';
  }));
  document.getElementById('langTop').addEventListener('click', openLanguage);

  document.getElementById('back').addEventListener('click', renderList);
  for (const id of ['changePerson', 'chatChange']) document.getElementById(id)?.addEventListener('click', () => { pickTab = detailTab; renderList(); });
  document.getElementById('edit').addEventListener('click', () => openModal(k, () => renderDetail(k.kundliId)));
  document.getElementById('rectifyBtn')?.addEventListener('click', () => openRectify(k.kundliId));
  document.getElementById('del').addEventListener('click', async (e) => {
    if (!window.confirm(`Delete ${k.name} and the saved chat? This cannot be undone.`)) return;
    e.target.disabled = true;
    try { await guarded(() => call('kundliPublic_delete', { kundliId: k.kundliId })); renderList(); } catch (err) { alert(err.message); e.target.disabled = false; }
  });

  const thread = document.getElementById('thread');
  const clearBtn = document.getElementById('clear');
  const qBox = document.getElementById('q');
  // A one-line box on a phone cannot hold the long example.
  if (true) qBox.placeholder = 'Ask anything\u2026';
  const sendBtn = document.getElementById('send');
  // While typing on a phone the keyboard owns the bottom of the screen: the tab bar steps aside and only the message box stays above the keyboard.
  const setTyping = (on) => document.body.classList.toggle('typing', on && true);
  qBox.addEventListener('focus', () => setTyping(true));
  qBox.addEventListener('blur', () => setTyping(false));
  // Tapping Send does not move focus mid-tap, so the layout does not jump under the finger; the box is released after the send (see submit).
  sendBtn.addEventListener('pointerdown', (e) => { if (document.activeElement === qBox) e.preventDefault(); });
  // A fresh answer is brought to its top, so the person reads it from the start instead of scrolling back up from the bottom.
  let landOnAnswer = false;
  let voiceAsked = false, speakNext = false, askedNow = false, speakingFor = '';
  // Suggestions left unasked by the question now being answered; kept under their answer once it arrives.
  let pendingLeft = null;
  // The button of the answer being read says Stop, so a tap during the automatic reading is not mistaken for a Listen that did nothing.
  const paintListen = () => thread.querySelectorAll('[data-speak]').forEach((b) => { b.innerHTML = speakingFor === b.dataset.speak ? '&#9209; Stop' : '&#128266; Listen'; });
  const readOut = (entry) => {
    speakingFor = entry.askedAt; paintListen();
    speak(speechText(entry), entry.lang || lang).then(() => { if (speakingFor === entry.askedAt) { speakingFor = ''; paintListen(); } });
  };
  const commitLeft = () => { if (pendingLeft) leftovers.set(pendingLeft.key, pendingLeft.rest); pendingLeft = null; };
  const toBottom = () => {
    const latest = landOnAnswer && [...thread.querySelectorAll('.ans')].pop();
    // scrollIntoView moves the chat box and the page together; on a phone the page itself had been left scrolled down at the composer.
    if (latest) { latest.scrollIntoView({ block: 'start' }); return; }
    thread.scrollTop = thread.scrollHeight;
  };
  const syncBar = () => {
    const has = !!thread.querySelector('.ans');
    clearBtn.hidden = !has;
    if (!has && !thread.querySelector('.hint')) { thread.innerHTML = hintHtml(); renderFollowUps(); }
  };
  // Answers are written by CosmicMath in the chosen language, so only the headings of a non-English answer need fetching (cached server-side per language).
  const needLabels = () => [...new Set(hist.map((x) => x.lang).filter((c) => c && c !== 'en' && !labelCache.has(c)))];
  const fetchLabels = async (codes) => {
    const status = document.getElementById('langStatus');
    if (status) { status.textContent = 'Preparing\u2026'; status.hidden = false; }
    try {
      for (const c of codes) {
        const out = await guarded(() => call('kundliPublic_labels', { language: c }));
        if (out) labelCache.set(c, out.labels);
      }
    } catch (err) {
      const errEl = document.getElementById('askErr');
      if (errEl) { errEl.textContent = err.message; errEl.hidden = false; }
    } finally { if (status) status.hidden = true; }
  };
  const refreshLanguage = async () => {
    const codes = needLabels();
    if (codes.length) await fetchLabels(codes);
    thread.innerHTML = threadHtml(k.kundliId, hist, hintHtml());
    clearBtn.hidden = !hist.length;
    toBottom();
    renderFollowUps();
    // A question asked by voice is answered by voice.
    if ((speakNext || (autoRead() && askedNow)) && hist[0]) { askedNow = false; speakNext = false; readOut(hist[0]); }
  };
  // Picking a language only affects new questions; fetch its headings now so the next answer shows at once.
  onLangChange = () => { if (lang && lang !== 'en' && !labelCache.has(lang)) fetchLabels([lang]); };
  if (needLabels().length) refreshLanguage(); else toBottom();
  // CSS-driven full screen (the browser Fullscreen API is not available on iPhones).
  const chat = document.getElementById('chat');
  const fullBtn = document.getElementById('full');
  const setFull = (on) => {
    chat.classList.toggle('full', on);
    syncLock();
    fullBtn.innerHTML = on ? 'Exit<span class="lg"> full screen</span>' : 'Full<span class="lg"> screen</span>';
    fullBtn.setAttribute('aria-pressed', String(on));
    toBottom();
  };
  // Opening a person starts in full screen; leaving it is remembered on this device until the person goes full screen again.
  const FULL_KEY = 'ssa_kundli_chatfull';
  const choose = (on) => { setFull(on); try { localStorage.setItem(FULL_KEY, on ? '1' : '0'); } catch { /* ignore */ } };
  fullBtn.addEventListener('click', () => choose(!chat.classList.contains('full')));
  const onEsc = (e) => {
    if (!chat.isConnected) { document.removeEventListener('keydown', onEsc); document.body.classList.remove('locked'); return; }
    if (e.key === 'Escape' && chat.classList.contains('full')) choose(false);
  };
  // On phones and tablets the chat is always full screen, WhatsApp style, with the tab bar kept below it. Wide screens keep the remembered choice.
  let startFull = true;
  try { if (!true) startFull = localStorage.getItem(FULL_KEY) !== '0'; } catch { /* default to full screen */ }
  if (startFull) setFull(true);
  document.addEventListener('keydown', onEsc);
  thread.addEventListener('click', (ev) => {
    const sp = ev.target.closest('[data-speak]');
    if (!sp) return;
    // Tapping the answer being read stops it; tapping another (or one while nothing plays) starts it.
    if (isSpeaking() && speakingFor === sp.dataset.speak) { stopSpeech(); return; }
    const entry = hist.find((x) => x.askedAt === sp.dataset.speak);
    if (entry) readOut(entry);
  });
  thread.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-fb]');
    if (!b) return;
    const e = hist.find((x) => x.askedAt === b.dataset.at);
    if (!e) return;
    const row = b.closest('.fb');
    row.querySelectorAll('button').forEach((x) => { x.disabled = true; });
    try {
      await guarded(() => call('kundliPublic_answerFeedback', { kundliId: k.kundliId, askedAt: e.askedAt, rating: b.dataset.fb }));
      e.feedback = b.dataset.fb;
      row.outerHTML = feedbackHtml(e, (e.lang && labelCache.get(e.lang)) || L_EN);
    } catch (err) { alert(err.message); row.querySelectorAll('button').forEach((x) => { x.disabled = false; }); }
  });
  thread.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('[data-del]');
    if (!btn || !window.confirm('Delete this question and its answer?')) return;
    btn.disabled = true;
    try { await guarded(() => call('kundliPublic_deleteAnswers', { kundliId: k.kundliId, askedAt: btn.dataset.del })); btn.closest('.ans').remove(); hist = hist.filter((x) => x.askedAt !== btn.dataset.del); syncBar(); } catch (err) { alert(err.message); btn.disabled = false; }
  });
  clearBtn.addEventListener('click', async () => {
    if (!window.confirm('Delete the whole chat for this person? This cannot be undone.')) return;
    clearBtn.disabled = true;
    try { await guarded(() => call('kundliPublic_deleteAnswers', { kundliId: k.kundliId, all: true })); thread.innerHTML = ''; hist = []; syncBar(); } catch (err) { alert(err.message); }
    clearBtn.disabled = false;
  });
  const grow = () => { qBox.style.height = 'auto'; qBox.style.height = `${Math.min(qBox.scrollHeight, 140)}px`; };
  qBox.addEventListener('input', grow);
  // Used by "Ask more" on an Information result: replaces what was typed with that question and leaves the cursor at its end.
  fillAsk = (text) => { qBox.value = text; grow(); syncChips(); qBox.focus(); qBox.setSelectionRange(text.length, text.length); };

  // Keeps the chat alive: after every answer (and on an empty chat) a teaser and three tappable next questions sit at the bottom of the thread.
  // Shown in the chat when the personal opening cannot be prepared, so a new person still has questions to tap.
  const FALLBACK = { curiosity: 'Not sure what to ask? Tap any question below, or type your own.', suggestions: ["Will I get a promotion this year?", "How will my business perform this year?", "How is my health expected to be?", "How will my married life be?", "When is a good time to change my job?", "Will I have financial gains this year?", "When will I get married?", "Is this a good time to buy a house or property?"].slice(0, 4) };
  let starter = null;
  const renderFollowUps = async () => {
    thread.querySelectorAll('.fu:not(.fu--old)').forEach((n) => n.remove());
    const a = hist[0] && hist[0].answer;
    let data = a && a.curiosity && Array.isArray(a.suggestions) && a.suggestions.length ? a : null;
    if (!hist.length) {
      if (!starter) { try { starter = await call('kundliPublic_starter', { kundliId: k.kundliId, language: lang || undefined }); } catch { starter = FALLBACK; } }
      data = starter;
    }
    if (!data || (!a && hist.length)) return;
    thread.querySelectorAll('.fu:not(.fu--old)').forEach((n) => n.remove());
    thread.insertAdjacentHTML('beforeend', fuBlock(data.curiosity, data.suggestions, false));
    toBottom();
  };
  thread.addEventListener('click', (e) => {
    const chip = e.target.closest('.fu-chip');
    if (!chip) return;
    // Suggestions are added to the question box for the person to edit and send; tapping several joins them, tapping one again takes it out.
    toggleAsk(chip.textContent);
    qBox.focus(); qBox.setSelectionRange(qBox.value.length, qBox.value.length);
  });
  const toggleAsk = (t) => {
    qBox.value = qBox.value.includes(t) ? qBox.value.replace(t, '').replace(/\s{2,}/g, ' ').trim() : `${qBox.value.trim()} ${t}`.trim();
    grow(); syncChips();
  };
  const syncChips = (scope = thread) => scope.querySelectorAll('.fu-chip').forEach((c) => c.setAttribute('aria-pressed', String(qBox.value.includes(c.textContent))));
  qBox.addEventListener('input', () => syncChips());
  // Arrived here from "Ask more" on an Information result: the question is waiting, so type it in now that the box exists.
  if (pendingQuestion) { const waiting = pendingQuestion; pendingQuestion = ''; fillAsk(waiting); }
  // The "i" button: ten ideas per topic. Tapping adds them to the question box (several can be joined); asked ones drop out and new ones appear next time.
  document.getElementById('ideas').addEventListener('click', () => {
    const o = document.createElement('div');
    o.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto;z-index:30;';
    const topics = ideasFor(hist.map((x) => x.question));
    o.innerHTML = `<div class="panel" style="max-width:520px;width:100%;margin-top:24px;"><h2>Questions you can ask</h2>
      <p class="muted" id="quotaLine" aria-live="polite"></p>
      <p class="muted">Tap a question to put it in the question box; tap several to ask them together. Questions you have asked are replaced by new ones.</p>
      <div class="ideas">${topics.map(([topic, list], i) => `<details${i === 0 ? ' open' : ''}><summary>${esc(topic)}</summary><div class="fu-chips">${list.map((q) => `<button type="button" class="fu-chip" aria-pressed="false">${esc(q)}</button>`).join('')}</div></details>`).join('')}</div>
      <div class="actions" style="margin-top:12px;"><button type="button" class="btn-primary" id="ideasDone">Done</button></div></div>`;
    document.body.appendChild(o);
    syncChips(o);
    // Best effort: the panel is useful without the count, and the server still enforces the limit.
    call('kundliPublic_quota').then((q) => {
      const line = o.querySelector('#quotaLine');
      if (line) line.innerHTML = `Questions left today: <b>${q.remaining}</b> of ${q.limit}`;
    }).catch(() => {});
    o.querySelector('#ideasDone').addEventListener('click', () => o.remove());
    o.addEventListener('click', (e) => { if (e.target === o) o.remove(); });
    o.querySelector('.ideas').addEventListener('click', (e) => { const chip = e.target.closest('.fu-chip'); if (chip) { toggleAsk(chip.textContent); syncChips(o); } });
  });
  renderFollowUps();

  qBox.addEventListener('keydown', (e) => {
    // Touch keyboards keep Enter as a new line; the Send button sends.
    if (e.key === 'Enter' && !e.shiftKey && !window.matchMedia('(pointer: coarse)').matches) { e.preventDefault(); document.getElementById('askForm').requestSubmit(); }
  });
  // Mic: tap, speak, and the question is sent when you stop talking; the answer is then read aloud.
  const voiceBtn = document.getElementById('voiceOn');
  voiceBtn?.addEventListener('click', () => { const on = !autoRead(); setAutoRead(on); voiceBtn.setAttribute('aria-pressed', String(on)); if (on) unlockSpeech(); else stopSpeech(); });
  const micBtn = document.getElementById('mic');
  if (micBtn) {
    const mic = createMic({
      getLang: () => lang,
      onText: (t) => { qBox.value = t; grow(); },
      onError: (m) => { const e = document.getElementById('askErr'); e.textContent = m; e.hidden = false; },
      onEnd: (text) => {
        micBtn.setAttribute('aria-pressed', 'false'); micBtn.classList.remove('mic--on');
        if (text && !sendBtn.disabled) { voiceAsked = true; document.getElementById('askForm').requestSubmit(); }
      },
    });
    micBtn.addEventListener('pointerdown', (e) => e.preventDefault());
    micBtn.addEventListener('click', () => {
      stopSpeech(); unlockSpeech();
      if (mic.active) { mic.stop(); return; }
      document.getElementById('askErr').hidden = true;
      micBtn.setAttribute('aria-pressed', 'true'); micBtn.classList.add('mic--on');
      mic.start();
    });
  }
  // Picker bubble: tick whose kundlis to read together, or answer for this person alone.
  const showPicker = (question, people) => {
    const box = document.createElement('div');
    box.className = 'msg msg--pandit picker';
    box.innerHTML = people.length > 1
      ? `<p>Whose kundlis should I read together for this?</p>
      ${people.map((p) => `<label class="pick"><input type="checkbox" value="${esc(p.kundliId)}" ${p.kundliId === k.kundliId ? 'checked' : ''} /> ${esc(p.name)}</label>`).join('')}
      <p class="error" hidden></p>
      <div class="actions"><button type="button" class="btn-primary btn-small" data-go>Combine and answer</button><button type="button" class="btn-secondary btn-small" data-solo>Just ${esc(k.name)}</button></div>`
      : `<p>For a family reading I need the other family members&rsquo; kundlis. Go back to Everyone, add them with Add a birth chart, then ask again.</p>
      <div class="actions"><button type="button" class="btn-secondary btn-small" data-solo>Answer for ${esc(k.name)} only</button></div>`;
    thread.appendChild(box);
    toBottom();
    const run = async (ids) => {
      box.querySelectorAll('button, input').forEach((n) => { n.disabled = true; });
      box.innerHTML = '<p class="muted">CosmicMath is studying the charts&hellip;</p>';
      try {
        const place = (await askPlace(question)) || undefined;
        const out = await askSurvivingBackground(() => guarded(() => call('kundliPublic_ask', { kundliId: k.kundliId, question, kundliIds: ids, language: lang || undefined, place })), () => call('kundliPublic_get', { kundliId: k.kundliId }).then((d) => d.history), question);
        thread.querySelectorAll('.pending, .picker').forEach((n) => n.remove());
        if (!out) return;
        commitLeft(); hist.unshift(out.entry); landOnAnswer = true;
        await refreshLanguage();
      } catch (err) {
        thread.querySelectorAll('.pending, .picker').forEach((n) => n.remove());
        qBox.value = question; grow();
        const errEl = document.getElementById('askErr');
        errEl.textContent = err.message; errEl.hidden = false;
        syncBar();
      } finally { sendBtn.disabled = false; toBottom(); }
    };
    box.querySelector('[data-solo]').addEventListener('click', () => run(undefined));
    box.querySelector('[data-go]')?.addEventListener('click', () => {
      const ids = [...box.querySelectorAll('input:checked')].map((i) => i.value);
      if (ids.length < 2) { const e = box.querySelector('.error'); e.textContent = 'Tick at least two people.'; e.hidden = false; return; }
      run(ids);
    });
  };
  document.getElementById('askForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const question = qBox.value.trim();
    const errEl = document.getElementById('askErr');
    errEl.hidden = true;
    speakNext = voiceAsked; voiceAsked = false; askedNow = true;
    stopSpeech();
    if (!question || sendBtn.disabled) return;
    sendBtn.disabled = true;
    const block = thread.querySelector('.fu:not(.fu--old)');
    const rest = block ? [...block.querySelectorAll('.fu-chip')].map((c) => c.textContent).filter((t) => !question.includes(t)) : [];
    pendingLeft = rest.length ? { key: leftKey(k.kundliId, hist[0] && hist[0].askedAt), rest } : null;
    thread.querySelector('.hint')?.remove();
    thread.insertAdjacentHTML('beforeend', `<div class="msg msg--me pending"><p>${esc(question)}</p></div><div class="msg msg--pandit typing"><p class="muted">CosmicMath is studying the chart&hellip;</p></div>`);
    qBox.value = ''; grow(); landOnAnswer = false;
    // On a touch screen the keyboard closes once a question is sent so the answer can be read.
    if (window.matchMedia('(pointer: coarse)').matches) qBox.blur();
    toBottom();
    const dropPending = () => thread.querySelectorAll('.pending, .typing').forEach((n) => n.remove());
    try {
      if (COMBINE_RE.test(question) || COMBINE_MATTER_RE.test(question)) {
        const people = await guarded(loadPeople);
        // A house or partnership question with only one chart saved has nobody to combine with, so it is just answered; explicit family wording still explains how to add people.
        if (people && (people.length > 1 || COMBINE_RE.test(question))) {
          thread.querySelector('.typing')?.remove();
          showPicker(question, people);
          return;
        }
      }
      const place = (await askPlace(question)) || undefined;
      const out = await askSurvivingBackground(() => guarded(() => call('kundliPublic_ask', { kundliId: k.kundliId, question, language: lang || undefined, place })), () => call('kundliPublic_get', { kundliId: k.kundliId }).then((d) => d.history), question);
      dropPending();
      if (!out) return;
      commitLeft(); hist.unshift(out.entry); landOnAnswer = true;
      await refreshLanguage();
    } catch (err) {
      dropPending();
      qBox.value = question; grow();
      errEl.textContent = err.message; errEl.hidden = false;
      syncBar();
    } finally {
      // The picker keeps the send button locked until a choice is made.
      if (!thread.querySelector('.picker')) sendBtn.disabled = false;
      toBottom();
    }
  });
}

// A question about the family as a whole offers a picker of whose kundlis to read
// together; the server only ever sees the ids the person ticked.
const COMBINE_RE = /\b(family|families|household|together|combined?|joint(ly)?|all of us|each of us|everyone|me and my|my (wife|husband|spouse|partner|parents|mother|father|children|kids|son|daughter|brother|sister)s?\s+(and|&)|all (of )?(my|the) (family|members))\b/i;
// Matters that really need the family charts read together: a house or property, a residence, a partnership or a new venture. Asking one
// offers the "whose kundlis" choice, which can always be skipped with "Just <name>". Other family wording is in COMBINE_RE above.
const COMBINE_MATTER_RE = /\b(houses?|propert(y|ies)|residen(ce|tial)|real estate|flats?|apartments?|plots?|villas?|bungalows?|new (home|house)|(buy|buying|purchase|purchasing|construct|constructing|build|building|shift|shifting|move|moving|rent|renting|sell|selling) (a |an |the |my |our )?(home|land)|partnerships?|business partners?|new venture|joint venture|(start|starting|open|opening|launch|launching) (a |an |our |my )?(new )?(business|venture|company|firm|startup|shop)|co-?found(er|ers)?)\b/i;
let peopleCache = null;
async function loadPeople() {
  if (!peopleCache) peopleCache = (await call('kundliPublic_list')).items.map((p) => ({ kundliId: p.kundliId, name: p.name }));
  return peopleCache;
}

// ---------------------------------------------------------------- reading language
// Answers come in simple Indian English unless another language was picked on this device.
const INDIAN_LANGS = [['en', 'English'], ['hinglish', 'Hinglish'], ['hi', 'हिन्दी'], ['gu', 'ગુજરાતી'], ['mr', 'मराठी'], ['bn', 'বাংলা'], ['ta', 'தமிழ்'], ['te', 'తెలుగు'], ['kn', 'ಕನ್ನಡ'], ['ml', 'മലയാളം'], ['pa', 'ਪੰਜਾਬੀ'], ['ur', 'اردو']];
const FOREIGN_LANGS = [['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['pt', 'Português'], ['it', 'Italiano'], ['ru', 'Русский'], ['ar', 'العربية'], ['zh', '中文'], ['ja', '日本語'], ['ko', '한국어'], ['id', 'Bahasa Indonesia'], ['tr', 'Türkçe']];
const LANGS = [...INDIAN_LANGS, ...FOREIGN_LANGS];
const L_EN = {
  why: 'Why', period: 'Current period', started: 'Started', changes: 'Changes', bestTimings: 'Favourable window', highestChances: 'The highest chances for this matter are from {from} to {to}.', goodChances: 'There are also good chances from {from} to {to}.',
  vastuTitle: 'Vastu for your chart', vastuSeat: 'Sitting direction', vastuKeepLight: 'Keep light and clean', muhurtaBest: 'Best time', muhurtaNone: 'No good day found in these days. Ask for a longer stretch.', muhurtaNow: 'Good times today',
  protTitle: 'Protection from nazar and negative energy', protWhy: 'Why you are open to it', protDasha: 'Your running period', protSteps: 'What to do (one remedy is enough)', protAvoid: 'Avoid', protRelief: 'When it eases', protNote: 'This is traditional guidance for peace of mind. It does not replace medical or professional help.',
  muhurtaAsked: 'The days you asked about', muhurtaAvoid: 'Not a good day for this', muhurtaOutOfRange: 'I can only check from today up to two months ahead.', muhurtaOverall: 'The best days overall',
  fbAsk: 'Was this right about your past?', fbRight: 'Yes, right', fbPartly: 'Partly', fbWrong: 'No, wrong', fbThanks: 'Thank you. You said: {rating}',
  approxNote: 'Approximate windows. They depend on the exact birth time and are not a guarantee.', remedy: 'Remedy', gemPriority: 'Priority', gemSupported: 'Supported period', gemMain: 'Main period', gemSub: 'Sub-period', gemNow: 'running now', gemStart: 'Best day to start', gemNotWith: 'Do not wear with', gemBasis: 'Why this rating', gemStarsNote: 'Stars show how strong the stone is for your chart. Priority is the order to wear them for your question.', gemNotWithNote: 'in the same hand or on the same chain', gemstone: 'Gemstone', gemAvoid: 'Not advised', gemGraha: 'Graha', gemHouse: 'House', gemPeriod: 'Period', gemBenefits: 'Benefits', gemHow: 'How to wear', gemWhen: 'When to wear', gemFinger: 'Finger', gemMetal: 'Metal', gemMantra: 'Mantra', gemDonation: 'Donation', gemDay: 'Day', disclaimer: 'This is a prediction, not a guarantee.',
};
let lang = (() => { try { return localStorage.getItem('kundliLang') || 'en'; } catch { return 'en'; } })();
const setLang = (c) => { lang = c || 'en'; try { localStorage.setItem('kundliLang', lang); } catch { /* ignore */ } };
const langName = (c) => (LANGS.find((l) => l[0] === c) || [c, c])[1];
const labelCache = new Map();
let onLangChange = null;

const hintHtml = () => '<p class="hint muted">Ask your first question below. You can follow up on any answer, CosmicMath remembers this conversation.</p>';

// Best timings sit in their own section, never merged into Period, and carry a caution so they are not read as a promise.

// Day-and-hour timing for an activity: computed on the server from the panchang and this chart, never written by the AI.
const MUHURTA_WORDS = /muhurat|mahurat|muhurta|chaughadiya|choghadiya|\bhora\b|rahu ?kaal|panchak|vichudo|vinchudo|abhijit|auspicious|shubh|good (day|time)|best (day|time)|right (day|time)|when (should|can|to)|which day|what time/i;
function askPlace(question) {
  let tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* no Intl zone */ }
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('kundliGeo') || 'null'); } catch { /* ignore */ }
  if (cached && Date.now() - cached.at < 12 * 3600000) return Promise.resolve(cached.city ? { city: cached.city } : { lat: cached.lat, lon: cached.lon, tz });
  const save = (v) => { try { localStorage.setItem('kundliGeo', JSON.stringify({ ...v, at: Date.now() })); } catch { /* quota or private window */ } };
  // No coordinates (denied, unsupported, timed out): for a timing question ask the city once, so the times are never for the wrong place.
  const typed = () => {
    if (!MUHURTA_WORDS.test(question)) return null;
    const c = (window.prompt('Which city are you in right now? Times differ by place.') || '').trim();
    if (c.length < 2) return null;
    save({ city: c });
    return { city: c };
  };
  if (!navigator.geolocation) return Promise.resolve(typed());
  return new Promise((resolve) => navigator.geolocation.getCurrentPosition((pos) => {
    const loc = { lat: pos.coords.latitude, lon: pos.coords.longitude };
    save(loc);
    resolve({ ...loc, tz });
  }, () => resolve(typed()), { timeout: 8000, maximumAge: 3600000 }));
}


// Chart-specific nazar and negative-energy plan; only shown when the person asked, never part of the ordinary Remedy.
function protectionHtml(pr, L = L_EN) {
  if (!pr || !Array.isArray(pr.steps) || !pr.steps.length) return '';
  const lab = (k) => L[k] || L_EN[k];
  const steps = pr.steps.map((x) => `<li><b>${esc(x.planet)}:</b> ${esc(x.what)}<br><span class="muh-why">${esc(x.when)} · ${esc(x.why)}</span></li>`).join('');
  return `<h4 class="h--main">${esc(lab('protTitle'))}</h4><p><b>${esc(lab('protWhy'))}:</b> ${esc(pr.why)}</p><p><b>${esc(lab('protDasha'))}:</b> ${esc(pr.dashaLink)}</p><p><b>${esc(lab('protSteps'))}</b></p><ol>${steps}</ol>${pr.avoid ? `<p><b>${esc(lab('protAvoid'))}:</b> ${esc(pr.avoid)}</p>` : ''}${pr.whenRelief ? `<p><b>${esc(lab('protRelief'))}:</b> ${esc(pr.whenRelief)}</p>` : ''}<p class="muh-why">${esc(lab('protNote'))}</p>`;
}


// Chart-specific vastu answer; only shown when the person asked, never part of the Remedy.
function vastuHtml(v, L = L_EN) {
  if (!v || !Array.isArray(v.items) || !v.items.length) return '';
  const lab = (k) => L[k] || L_EN[k];
  const items = v.items.map((x) => `<li><b>${esc(x.place)}: ${esc(x.direction)}</b><br><span class="muh-why">${esc(x.why)}</span></li>`).join('');
  return `<h4 class="h--main">${esc(lab('vastuTitle'))}</h4><ul>${items}</ul>${v.seat ? `<p><b>${esc(lab('vastuSeat'))}:</b> ${esc(v.seat)}</p>` : ''}${v.keepLight ? `<p><b>${esc(lab('vastuKeepLight'))}:</b> ${esc(v.keepLight)}</p>` : ''}`;
}

function muhurtaHtml(m, L = L_EN, P = '') {
  if (!m || !Array.isArray(m.bestDays)) return '';
  const lab = (k) => L[k] || L_EN[k];
  const dd = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const days = m.bestDays.map((d) => `<div class="${P}muh-day"><p><b>${esc(dd(d.date))}</b>${d.line ? ` <span class="${P}muh-why">${esc(d.line)}</span>` : ''}</p>${d.note ? `<p class="${P}muh-why">${esc(d.note)}</p>` : ''}<ul>${d.windows.map((w) => `<li>${esc(w.from)} to ${esc(w.to)} <span class="${P}muh-why">${esc(w.slot)}</span></li>`).join('')}</ul></div>`).join('');
  const now = Array.isArray(m.goodSlots) && m.goodSlots.length ? `<p><b>${esc(lab('muhurtaNow'))}</b></p><ul>${m.goodSlots.map((x) => `<li>${esc(x.from)} to ${esc(x.to)} <span class="${P}muh-why">${esc(x.name)}</span></li>`).join('')}</ul>` : '';
  const asked = Array.isArray(m.askedDays) && m.askedDays.length
    ? `<p><b>${esc(lab('muhurtaAsked'))}</b></p>${m.askedDays.map((d) => d.outOfRange
      ? `<div class="${P}muh-day"><p><b>${esc(dd(d.date))}</b> <span class="${P}muh-why">${esc(lab('muhurtaOutOfRange'))}</span></p></div>`
      : `<div class="${P}muh-day"><p><b>${esc(dd(d.date))}</b>${d.line ? ` <span class="${P}muh-why">${esc(d.line)}</span>` : ''}</p>${d.note ? `<p class="${P}muh-why">${esc(d.note)}</p>` : ''}${d.ok ? `<ul>${d.windows.map((w) => `<li>${esc(w.from)} to ${esc(w.to)} <span class="${P}muh-why">${esc(w.slot)}</span></li>`).join('')}</ul>` : `<p>${esc(lab('muhurtaAvoid'))}: <span class="${P}muh-why">${esc(d.reasons.join(', '))}</span></p>`}</div>`).join('')}`
    : '';
  const body = m.activity === 'general' && now ? now : (asked + (asked && days ? `<p><b>${esc(lab('muhurtaOverall'))}</b></p>` : '') + (days || `<p>${esc(lab('muhurtaNone'))}</p>`));
  return `<h4 class="h--main">${esc(lab('muhurtaBest'))} · ${esc(m.label)}</h4><p class="${P}muh-why">${esc(m.place)}</p>${body}`;
}

function bestTimingsHtml(bt, L = L_EN, loc = '', next = '') {
  const wins = bt && Array.isArray(bt.windows) ? bt.windows : [];
  if (!wins.length && !next) return '';
  // Health windows carry the day as well, other topics stay at month level.
  const mon = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString(`${loc || 'en'}-IN`, { ...(bt && bt.matter === 'health' ? { day: 'numeric' } : {}), month: 'short', year: 'numeric', timeZone: 'UTC' });
  // KP supports the topic: dated sentences for the window(s). Otherwise the AI's line on the next favourable stretch.
  const sentence = (w) => {
    const key = w.strength === 'highest' ? 'highestChances' : 'goodChances';
    const tpl = L[key] && L[key].includes('{from}') && L[key].includes('{to}') ? L[key] : L_EN[key];
    return tpl.replace('{from}', mon(w.from)).replace('{to}', mon(w.to));
  };
  return `<h4 class="h--main">${esc(L.bestTimings)}</h4>${wins.length ? `${wins.map((w) => `<p>${esc(sentence(w))}</p>`).join('')}<p class="bt-note">${esc(L.approxNote)}</p>` : `<p>${esc(next)}</p>`}`;
}

// One card per stone, all stones that suit the current period. Labels come from L so they follow the answer language.
const GEM_ROWS = [['gemGraha', 'planet'], ['gemHouse', 'house'], ['gemPeriod', 'period'], ['gemBenefits', 'benefits'], ['gemHow', 'howToWear'], ['gemWhen', 'whenToWear'], ['gemFinger', 'finger'], ['gemMetal', 'metal'], ['gemMantra', 'mantra'], ['gemDonation', 'donation'], ['gemDay', 'day']];

// Rating, supported periods, start day and clashing stones come from the server (decided from the chart); this only draws them.
function gemExtrasHtml(g, L) {
  const lab = (k) => L[k] || L_EN[k];
  const mon = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  const day = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const per = Array.isArray(g.supported) && g.supported.length ? g.supported.map((x) => `${esc(lab(x.level === 'main' ? 'gemMain' : 'gemSub'))}: ${esc(mon(x.from))} - ${esc(mon(x.to))}${x.now ? ` (${esc(lab('gemNow'))})` : ''}`).join('<br>') : '';
  const why = Array.isArray(g.basis) && g.basis.length ? `<dt>${esc(lab('gemBasis'))}</dt><dd>${esc(g.basis.join('; '))}</dd>` : '';
  return `${why}${per ? `<dt>${esc(lab('gemSupported'))}</dt><dd>${per}</dd>` : ''}${g.startOn ? `<dt>${esc(lab('gemStart'))}</dt><dd>${esc(day(g.startOn.date))}</dd>` : ''}${Array.isArray(g.notWith) && g.notWith.length ? `<dt>${esc(lab('gemNotWith'))}</dt><dd>${g.notWith.map(esc).join(', ')} (${esc(lab('gemNotWithNote'))})</dd>` : ''}`;
}
const gemStars = (n) => '★'.repeat(n) + '☆'.repeat(Math.max(0, 5 - n));
function metalsHtml(a) {
  const ms = Array.isArray(a.metals) ? a.metals : [];
  if (!ms.length) return '';
  return `<h4 class="h--main">Metals</h4>${ms.map((m) => `<div class="gem"><h5 class="gem-title">${esc(m.metal || '')} · ${esc(m.planet || '')}</h5><dl class="gem-rows">${[['Wear as', m.form], ['Where', m.where], ['Other option', m.alt], ['Start on', m.startOn], ['Benefits', m.benefits]].map(([l, v]) => (v ? `<dt>${l}</dt><dd>${esc(v)}</dd>` : '')).join('')}</dl></div>`).join('')}`;
}

function gemstoneHtml(a, L) {
  const gems = Array.isArray(a.gemstones) ? a.gemstones : [];
  if (!gems.length) return a.gemstone ? `<h4 class="h--main">${esc(L.gemstone || L_EN.gemstone)}</h4><p>${esc(a.gemstone)}</p>` : '';
  const lab = (k) => L[k] || L_EN[k];
  return `<h4 class="h--main">${esc(lab('gemstone'))}</h4>${a.gemstone ? `<p>${esc(a.gemstone)}</p>` : ''}<p class="muted">${esc(lab('gemStarsNote'))}</p>${gems.map((g) => `<div class="gem"><h5 class="gem-title">${g.priority ? `${esc(lab('gemPriority'))} ${g.priority} · ` : ''}${esc(g.stone || '')}${g.advice === 'caution' ? ' ⚠' : ''} <span title="${g.stars || ''}/5">${g.stars ? gemStars(g.stars) : ''}</span></h5><dl class="gem-rows">${gemExtrasHtml(g, L)}${GEM_ROWS.map(([lk, f]) => (g[f] ? `<dt>${esc(lab(lk))}</dt><dd>${esc(g[f])}</dd>` : '')).join('')}</dl></div>`).join('')}${a.gemstoneAvoid ? `<p class="gem-avoid"><b>${esc(lab('gemAvoid'))}:</b> ${esc(a.gemstoneAvoid)}</p>` : ''}`;
}

// The model sometimes returns the two characters "" for an empty field; that is text to the page, so it is blanked before it is shown (also for chats saved earlier).
function unquoteBlank(ans) {
  const out = { ...ans };
  for (const k of ['started', 'timing', 'next', 'remedy', 'basis', 'gemstone']) if (typeof out[k] === 'string' && /^[\s"'`\u201c\u201d\u2018\u2019]*$/.test(out[k])) out[k] = '';
  return out;
}

// Android shows a round clock dial for time boxes and each phone's region decides the date order, so dates and times are typed with
// the slashes and colon added as you go: dd/mm/yyyy and a 12-hour hh:mm with AM or PM. Values still travel as ISO dates and HH:MM.
document.addEventListener('input', (e) => {
  const t = e.target;
  if (!(t instanceof HTMLInputElement)) return;
  if (t.matches('[data-dmy]')) {
    const d = t.value.replace(/\D/g, '').slice(0, 8);
    t.value = d.length > 4 ? `${d.slice(0, 2)}/${d.slice(2, 4)}/${d.slice(4)}` : d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
  } else if (t.matches('[data-hm]')) {
    const d = t.value.replace(/\D/g, '').slice(0, 4);
    t.value = d.length > 2 ? `${d.slice(0, 2)}:${d.slice(2)}` : d;
  }
});
const dmyFromIso = (iso) => { const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
// '' when empty, HH:MM when valid, null when it is not a real time.
const hmFromText = (v) => { const t = String(v || '').trim(); if (!t) return ''; const m = t.match(/^(\d{2}):(\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? t : null; };
const DMY_ATTRS = 'type="text" inputmode="numeric" maxlength="10" placeholder="dd/mm/yyyy" autocomplete="off" data-dmy';
const HM_ATTRS = 'type="text" inputmode="numeric" maxlength="5" placeholder="hh:mm" autocomplete="off" data-hm';
// Times are typed and shown on a 12-hour clock with AM or PM; they still travel to the server as 24-hour HH:MM.
const hm12 = (hm) => { const m = String(hm || '').match(/^(\d{2}):(\d{2})/); if (!m) return { text: '', ap: 'AM' }; const h = Number(m[1]) % 24; return { text: `${String(h % 12 || 12).padStart(2, '0')}:${m[2]}`, ap: h >= 12 ? 'PM' : 'AM' }; };
const fmtTime12 = (hm) => { const m = String(hm || '').match(/^(\d{2}):(\d{2})/); if (!m) return ''; const h = Number(m[1]) % 24; return `${h % 12 || 12}:${m[2]} ${h >= 12 ? 'pm' : 'am'}`; };
// '' when empty, HH:MM (24-hour) when valid, null when it is not a real 12-hour time.
const hmFromText12 = (v, ap) => { const t = String(v || '').trim(); if (!t) return ''; const m = t.match(/^(\d{1,2}):(\d{2})$/); if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) > 59) return null; return `${String((Number(m[1]) % 12) + (ap === 'PM' ? 12 : 0)).padStart(2, '0')}:${m[2]}`; };
const apSelect = (name, ap, attrs = '') => `<select ${name ? `name="${name}" ` : ''}aria-label="AM or PM" ${attrs}><option value="AM"${ap === 'AM' ? ' selected' : ''}>AM</option><option value="PM"${ap === 'PM' ? ' selected' : ''}>PM</option></select>`;

// '' when empty, the ISO date when valid, null when it is not a real date.
function isoFromDmy(v) {
  const t = String(v || '').trim();
  if (!t) return '';
  const m = t.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
  return dt.getUTCFullYear() === +m[3] && dt.getUTCMonth() === +m[2] - 1 && dt.getUTCDate() === +m[1] ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

// "Was this right?" on an answer about the past: three taps, kept with the answer. The verdict behind it stays on the server.
const FB_RATINGS = [['right', 'fbRight'], ['partly', 'fbPartly'], ['wrong', 'fbWrong']];
function feedbackHtml(e, L) {
  if (!e.canRate) return '';
  const t = (k) => L[k] || L_EN[k];
  const name = Object.fromEntries(FB_RATINGS.map(([r, k]) => [r, t(k)]));
  return `<div class="fb"><span class="fb-q">${esc(t('fbAsk'))}</span>${FB_RATINGS.map(([r]) => `<button type="button" class="fb-btn${e.feedback === r ? ' is-on' : ''}" data-fb="${r}" data-at="${esc(e.askedAt)}">${esc(name[r])}</button>`).join('')}${e.feedback ? `<span class="fb-thanks">${esc(t('fbThanks').replace('{rating}', name[e.feedback]))}</span>` : ''}</div>`;
}

function answerHtml(e) {
  const L = (e.lang && labelCache.get(e.lang)) || L_EN;
  const a = unquoteBlank(e.answer || {});
  return `<div class="ans" style="display:flex;flex-direction:column;gap:8px;">
    <div class="msg msg--me"><p dir="auto">${esc(e.question)}</p>${e.combinedWith?.length ? `<p class="basis" style="color:#d6e8e6;">Combined: ${esc(e.combinedWith.join(', '))}</p>` : ''}</div>
    <div class="msg msg--pandit" dir="auto"><p>${esc(a.answer || a.conclusion || '')}</p>${a.basis ? `<p class="basis">${esc(a.basis)}</p>` : ''}${Array.isArray(a.perPerson) && a.perPerson.length ? `<ul class="perperson">${a.perPerson.map((p) => `<li><b>${esc(p.name)}:</b> ${esc(p.note)}</li>`).join('')}</ul>` : ''}${a.yearView ? `<h4 class="h--main">${esc(a.yearTitle || '')}</h4><p>${esc(a.yearView)}</p>` : ''}${a.started || a.timing ? `<h4 class="h--main">${esc(L.period)}</h4>${a.started ? `<p class="pline"><b>${esc(L.started)}:</b> ${esc(a.started)}</p>` : ''}${a.timing ? `<p class="pline"><b>${esc(L.changes)}:</b> ${esc(a.timing)}</p>` : ''}` : ''}${bestTimingsHtml(a.bestTimings, L, e.lang, a.next)}${muhurtaHtml(a.muhurta, L)}${protectionHtml(a.protection, L)}${vastuHtml(a.vastu, L)}${a.remedy ? `<h4 class="h--main">${esc(L.remedy)}</h4><p>${esc(a.remedy)}</p>` : ''}${gemstoneHtml(a, L)}${metalsHtml(a)}
      ${feedbackHtml(e, L)}
      <div class="msg-actions">${canSpeak ? `<button type="button" class="btn-link del" data-speak="${esc(e.askedAt)}">&#128266; Listen</button>` : '<span></span>'}<button type="button" class="btn-link del" data-del="${esc(e.askedAt)}">Delete</button></div></div>
  </div>`;
}

function southChartHtml(chart) {
  const inSign = Array.from({ length: 12 }, () => []);
  chart.planets.forEach((p) => inSign[p.signIndex].push(`${ABBR[p.name]}${p.retrograde && p.name !== 'Rahu' && p.name !== 'Ketu' ? '℞' : ''}`));
  const lagna = chart.lagna.signIndex;
  const cell = (s) => `<div class="cell ${s === lagna ? 'lagna' : ''}"><small>${SIGNS[s].slice(0, 3)}${s === lagna ? ' · Asc' : ''}</small>${inSign[s].join(' ')}</div>`;
  const cells = SOUTH_GRID.flat().filter((s) => s !== null).map(cell).join('');
  return `<div class="chart">${cells}<div class="center">Rashi<br>${esc(chart.input.name || '')}</div></div>`;
}

function planetTableHtml(chart) {
  return `<table><thead><tr><th>Planet</th><th>Sign</th><th>House</th><th>Nakshatra</th></tr></thead><tbody>${chart.planets.map((p) => `<tr><td>${p.name}</td><td>${p.sign}</td><td>${p.house}</td><td>${p.nakshatra} ${p.nakshatraPada}</td></tr>`).join('')}</tbody></table>`;
}

// ---------------------------------------------------------------- add / edit

// ---------------------------------------------------------------- name, mobile number and company check
const SUIT_HINT = { name: 'e.g. Rohit Sharma', mobile: 'e.g. 98765 43210', company: 'e.g. Sharma Trading Pvt Ltd' };
// The Check tab shows one tile per kind, each with its own box, button and result.
const SUIT_KINDS = [
  ['name', 'Name check', (n) => `Does the name you use daily suit ${n}? A short verdict, with spelling adjustments.`, 'Name to check'],
  ['mobile', 'Mobile number check', (n) => `Does a mobile number suit ${n}? A short verdict, with the ideal digit total.`, 'Mobile number to check'],
  ['company', 'Company name check', (n) => `Does a company name suit ${n}? Type it complete, with Pvt Ltd or Private Limited as it is written. Add the date and place it was incorporated for a deeper reading; no time is needed.`, 'Company name to check'],
];
function suitTileHtml([kind, title, blurb, label], k) {
  return `<div class="panel suit-tile" data-suit="${kind}">
      <h2 style="margin:0 0 6px;">${title}</h2>
      <p class="muted">${esc(blurb(k.name))}</p>
      <form class="suit-form" data-kind="${kind}">
        <input class="suit-val" type="text" maxlength="80" placeholder="${SUIT_HINT[kind]}" aria-label="${label}"${kind === 'mobile' ? ' inputmode="tel"' : ''} />
        ${kind === 'company' ? '<label class="suit-field">Date of incorporation (optional)<input class="suit-date" type="text" inputmode="numeric" maxlength="10" placeholder="dd/mm/yyyy" autocomplete="off" data-dmy /></label><label class="suit-field">Place of incorporation (optional)<input class="suit-place" type="text" maxlength="80" placeholder="e.g. Pune" /></label>' : ''}
        <button class="btn-primary suit-go" type="submit">Check</button>
      </form>
      <p class="error suit-err" hidden></p>
      <div class="suit-out msg msg--pandit" hidden></div>
    </div>`;
}
// The company growth line, five years at a time: a quarterly score drawn as a small SVG, with a picker for the five-year span.
// Every span is drawn up front and the picker only shows one of them, so there is no state to keep.
const growthSpans = (g) => { const out = []; for (let y = g.startYear; y <= g.startYear + Math.floor(g.points.length / 4) - 1; y += 5) out.push(y); return out; };
function growthSvg(g, from) {
  const W = 320, H = 150, L = 38, R = 10, T = 12, B = 24, pw = W - L - R, ph = H - T - B;
  const y = (v) => T + ph * (1 - v / 100);
  const pts = [];
  for (let i = 0; i < 20; i++) { const v = g.points[(from - g.startYear) * 4 + i]; if (v != null) pts.push([L + (pw * i) / 19, y(v), i]); }
  // Same bands, accent line and now dot as the trend graph above so the two read as one family.
  const bands = [[100, 65, '#3E9B6B', 'High'], [65, 35, '#D9A23B', 'Mid'], [35, 0, '#D2574F', 'Low']].map(([hi, lo, c, n]) => `<rect x="${L}" y="${y(hi)}" width="${pw}" height="${y(lo) - y(hi)}" fill="${c}" fill-opacity=".13" /><text x="${L - 6}" y="${(y(hi) + y(lo)) / 2 + 3}" text-anchor="end" font-size="9" font-weight="600" fill="${c}">${n}</text>`).join('');
  const years = [0, 1, 2, 3, 4].map((k) => `<text x="${L + (pw * (k * 4)) / 19}" y="${H - 8}" text-anchor="middle" font-size="9" fill="currentColor" fill-opacity=".7">${from + k}</text>`).join('');
  const line = pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
  const area = pts.length ? `${pts[0][0].toFixed(1)},${y(0)} ${line} ${pts[pts.length - 1][0].toFixed(1)},${y(0)}` : '';
  const nowI = (g.nowYear - from) * 4 + Math.floor(new Date().getMonth() / 3);
  const nx = L + (pw * nowI) / 19, np = pts.find((p) => p[2] === nowI);
  const now = nowI >= 0 && nowI < 20 ? `<line x1="${nx}" x2="${nx}" y1="${T}" y2="${T + ph}" stroke="currentColor" stroke-dasharray="3 3" stroke-opacity=".55" />${np ? `<circle cx="${nx}" cy="${np[1]}" r="4" fill="var(--accent)" stroke="var(--bg, #fff)" stroke-width="1.5" />` : ''}<text x="${nx + (nx > W - 40 ? -4 : 4)}" y="${T + 9}" text-anchor="${nx > W - 40 ? 'end' : 'start'}" font-size="9" font-weight="600" fill="currentColor">now</text>` : '';
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Company growth ${from} to ${from + 4}">${bands}<polygon points="${area}" fill="var(--accent)" fill-opacity=".14" />${now}<polyline fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${line}" />${years}</svg>`;
}
function growthHtml(g) {
  const spans = growthSpans(g);
  const cur = spans.filter((y) => y <= g.nowYear).pop() ?? spans[0];
  return `<div class="growth"><p class="bc-sub">Growth over the years</p><label class="growth-pick">Years <select class="growth-sel">${spans.map((y) => `<option value="${y}"${y === cur ? ' selected' : ''}>${y} to ${y + 4}</option>`).join('')}</select></label>${spans.map((y) => `<div class="growth-span" data-from="${y}"${y === cur ? '' : ' hidden'}>${growthSvg(g, y)}</div>`).join('')}<p class="muted">A rough trend from the company's own periods and Saturn and Jupiter, to be read by its ups and downs, not as a figure.${g.uncertain ? ' The time of incorporation is unknown, so it can shift.' : ''}</p></div>`;
}
function wireGrowth(root) {
  const sel = root.querySelector('.growth-sel');
  if (sel) sel.addEventListener('change', () => root.querySelectorAll('.growth-span').forEach((d) => { d.hidden = d.dataset.from !== sel.value; }));
}
// One Benefits and one Cautions heading with a short list under each, instead of "Benefit:" and "Caution:" repeated on every line.
const benCau = (o, max = 99) => {
  const part = (label, arr) => (arr && arr.length ? `<p class="bc-h"><b>${label}</b></p><ul class="bc-list">${arr.slice(0, max).map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '');
  return part('Benefits', o.benefits) + part('Cautions', o.cautions);
};
// The structured side of a result: which planets suit the matter, which work against it, the totals that would suit, and a folded
// planet-by-planet table showing how each verdict was reached. Same code on both Kundli surfaces.
const SUIT_STATUS = { ALIGNED: ['Aligned', 'ok'], SUPPORTIVE: ['Supportive', 'ok'], MIXED: ['Mixed', 'mid'], NEUTRAL: ['Neutral', 'mid'], CONFLICT: ['Against', 'bad'] };
const SUIT_HOUSE_MEANING = { 6: 'debts, rivals, illness', 8: 'obstacles and sudden setbacks', 12: 'expenses and losses' };
const suitOrd = (n) => `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`;
function suitEngineHtml(r) {
  const e = r.engine;
  if (!e || !Array.isArray(e.planetFit)) return '';
  const chip = (p, cls) => `<span class="suit-chip suit-chip--${cls}">${esc(p.planet)} ${p.number}</span>`;
  const out = [];
  out.push(`<p class="suit-step"><b>Planets that suit this</b><br>${e.targetBenefics.length ? e.targetBenefics.map((p) => chip(p, 'ok')).join('') : 'None clearly in this chart.'}</p>`);
  if (e.malefics.length) out.push(`<p class="suit-step"><b>Planets to avoid</b><br>${e.malefics.map((p) => chip(p, 'bad')).join('')}</p>`);
  const tc = e.corrections && e.corrections.targetCompounds;
  if (tc && tc.length) out.push(`<p class="suit-step"><b>Totals that suit</b><br>${tc.slice(0, 14).join(', ')}${tc.length > 14 ? ' and more' : ''}</p>`);
  const rows = e.planetFit.map((p) => {
    const [label, cls] = SUIT_STATUS[p.status] || [p.status, 'mid'];
    const matter = r.kind === 'company' ? 'business' : 'money';
    const houses = (l) => l.map((x) => suitOrd(x.house)).join(', ');
    const against = p.blocks.map((x) => `${suitOrd(x.house)} (${SUIT_HOUSE_MEANING[x.house] || 'a difficult house'})`).join(', ');
    const text = [p.helps.length ? `Supports ${matter} (${houses(p.helps)}).` : '', p.blocks.length ? `Pulls against it through ${against}.` : ''].filter(Boolean).join(' ');
    return `<li><span class="suit-chip suit-chip--${cls}">${esc(p.planet)} ${p.number}</span> <b>${label}</b>${text ? `<br>${esc(text)}` : ''}</li>`;
  }).join('');
  out.push(`<details class="suit-more"><summary>How this was worked out</summary><p class="muted">Each planet is read by the houses it signifies in your KP chart: through the star of a planet sitting in the house, itself sitting there, the star of the owner, and owning it. Its sub lord counts at half. For a name or mobile the 6th house helps earning only partly, as it is also debt and illness; for a company it counts against.</p><ul class="suit-planets">${rows}</ul></details>`);
  return out.join('');
}

function suitabilityHtml(r) {
  // Short on purpose: one headline, then one tight paragraph per step (numbers first, then the KP verdict), so a result is a few lines, not a page.
  const out = [`<p class="suit-head"><b>${esc(r.input)}</b> <span class="suit-badge suit-badge--${r.verdict === 'Favourable' ? 'ok' : r.verdict === 'Unfavourable' ? 'bad' : 'mid'}">${esc(r.verdict)}</span></p>`];
  for (const b of r.blocks || []) {
    const body = (b.lines || []).map((t) => esc(t)).join('<br>');
    const items = b.items && b.items.length ? `${body ? '<br>' : ''}${b.items.map((t) => `&bull; ${esc(t)}`).join('<br>')}` : '';
    out.push(`<p class="suit-step"><b>${esc(b.title)}${b.tag ? `: ${esc(b.tag)}` : ''}</b>${body || b.items?.length ? '<br>' : ''}${body}${items}</p>`);
  }
  out.push(suitEngineHtml(r));
  // A company with a date of incorporation keeps its chart (Moon, this year, life periods, growth line), folded away until asked for.
  const cc = r.companyChart;
  if (cc) {
    const inner = [`<p>Moon on that date: ${cc.moons.map((m) => `<b>${esc(m.nakshatra)}</b> (${esc(m.rashi)}${cc.moons.length > 1 ? `, ${m.percent}%` : ''})`).join(', ')}</p>`];
    if (cc.note) inner.push(`<p class="muted">${esc(cc.note)}</p>`);
    if (cc.placeFallback) inner.push(`<p class="muted">The place was not given or not found, so the time zone of your birth place was used.</p>`);
    const sub = (title, o) => { const h = benCau(o, 2) || (o.note ? `<p class="muted">${esc(o.note)}</p>` : ''); if (h) inner.push(`<p class="bc-sub">${title}</p>${h}`); };
    sub('You and the company', cc.owner); sub('This year', cc.transit);
    const lf = cc.lifetime;
    if (lf && lf.periods.length) {
      inner.push(`<p class="bc-sub">Lifetime</p><ul class="bc-list">${lf.periods.map((x) => `<li><b>${x.now ? 'Now' : 'Next'}: ${esc(x.lord)}, ${x.from} to ${x.to}.</b> ${esc(x.text)}.</li>`).join('')}</ul>`);
      if (lf.note) inner.push(`<p class="muted">${esc(lf.note)}</p>`);
    }
    if (cc.growth && cc.growth.points.length >= 20) inner.push(growthHtml(cc.growth));
    out.push(`<details class="suit-more"><summary>Company chart (from ${esc(cc.date)})</summary>${inner.join('')}</details>`);
  }
  out.push(`<p class="kundli-bt-note kundli-disc">A prediction, not a guarantee.</p>`);
  return out.join('');
}

// ---------------------------------------------------------------- footer: feedback and language
function footerHtml() {
  return `<div class="footer-actions"><button type="button" class="btn-secondary" id="fbBtn">Feedback or complaint</button><button type="button" class="btn-secondary" id="langBtn">Answer in your language${lang ? ` (${esc(langName(lang))})` : ''}</button></div>`;
}
function wireFooter() {
  document.getElementById('fbBtn')?.addEventListener('click', openFeedback);
  document.getElementById('langBtn')?.addEventListener('click', openLanguage);
}
function overlayPanel(html) {
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto;z-index:30;';
  overlay.innerHTML = `<div class="panel" style="max-width:480px;width:100%;margin-top:24px;">${html}</div>`;
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
  return overlay;
}
function openFeedback() {
  const o = overlayPanel(`<h2>Tell us</h2>
    <form id="fb">
      <label>What is this about?<select name="kind"><option value="feedback">Feedback</option><option value="complaint">Complaint</option><option value="feature">Feature request</option></select></label>
      <label>Your message<textarea name="message" rows="5" maxlength="2000" required placeholder="Write in any language"></textarea></label>
      <p class="error" id="fbErr" hidden></p>
      <p class="muted" id="fbOk" hidden>Thank you. Your message has reached us.</p>
      <div class="actions"><button type="button" class="btn-secondary" id="fbCancel">Close</button><button type="submit" class="btn-primary">Send</button></div>
    </form>`);
  o.querySelector('#fbCancel').addEventListener('click', () => o.remove());
  o.querySelector('#fb').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const err = o.querySelector('#fbErr');
    err.hidden = true;
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const out = await guarded(() => call('kundliPublic_feedback', { kind: fd.get('kind'), message: fd.get('message') }));
      if (!out) { o.remove(); return; }
      e.target.querySelector('textarea').value = '';
      o.querySelector('#fbOk').hidden = false;
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    btn.disabled = false;
  });
}
function openLanguage() {
  const o = overlayPanel(`<h2>Answer in your language</h2>
    <p class="muted">CosmicMath answers your new questions in the language you pick. It starts in simple English.</p>
    ${[['Indian', INDIAN_LANGS], ['Foreign', FOREIGN_LANGS]].map(([title, list]) => `<p class="muted"><b>${title}</b></p><div class="actions" style="flex-wrap:wrap;">${list.map(([c, n]) => `<button type="button" class="btn-secondary btn-small" data-lang="${c}">${lang === c ? '&#10003; ' : ''}${esc(n)}</button>`).join('')}</div>`).join('')}
    <div class="actions"><button type="button" class="btn-secondary" id="langCancel">Close</button></div>`);
  o.querySelector('#langCancel').addEventListener('click', () => o.remove());
  o.querySelectorAll('[data-lang]').forEach((b) => b.addEventListener('click', () => {
    setLang(b.dataset.lang);
    o.remove();
    const lb = document.getElementById('langBtn');
    if (lb) lb.textContent = `Answer in your language${lang ? ` (${langName(lang)})` : ''}`;
    onLangChange?.();
  }));
}

// ------------------------------------------------------------ birth time rectification
// For people who do not know their birth time: they remember dated life events and the server tests every candidate time.
const TIME_WINDOWS = [['', 'Not sure, any time of the day'], ['00:00-06:00', 'Night or early morning (12 am to 6 am)'], ['06:00-12:00', 'Morning (6 am to 12 pm)'], ['12:00-18:00', 'Afternoon (12 pm to 6 pm)'], ['18:00-24:00', 'Evening or night (6 pm to 12 am)']];
const CONF_TEXT = { high: 'Good match', medium: 'Fair match', low: 'Weak match, add more events' };

function rectResultsHtml(r) {
  if (!r?.windows?.length) return '';
  const applied = r.status === 'applied';
  return `<p class="rect-conf rect-conf--${esc(r.confidence)}"><b>${esc(CONF_TEXT[r.confidence] || '')}.</b> These are the likely rising-sign windows. A remembered date is rarely exact, so treat the result as an estimate.</p>
    ${r.windows.map((w, i) => `<div class="gem"><h5 class="gem-title">${i === 0 ? 'Most likely: ' : ''}${esc(w.lagna)} rising &middot; ${esc(fmtTime12(w.from))} to ${esc(fmtTime12(w.to))} &middot; ${w.matchPercent}% fit</h5>
      ${w.events ? `<ul class="rect-events">${w.events.map((e) => `<li>${esc(e.label)} (${esc(e.date)}): ${esc(e.maha)} / ${esc(e.antar)} period, <b>${esc(e.fit)}</b> fit</li>`).join('')}</ul>` : ''}
      <div class="rect-use"><span class="hm12"><input ${HM_ATTRS} value="${esc(hm12(w.suggested).text)}" data-rect-time="${i}" aria-label="Birth time inside this window" />${apSelect('', hm12(w.suggested).ap, `data-rect-ap="${i}"`)}</span><button type="button" class="btn-primary btn-small" data-rect-use="${i}">${applied && r.appliedTime >= w.from && r.appliedTime <= w.to ? 'Using this time' : 'Use this time'}</button></div></div>`).join('')}`;
}

async function openRectify(kundliId) {
  let k;
  try { const out = await guarded(() => call('kundliPublic_get', { kundliId })); if (!out) return; k = out.kundli; } catch (err) { window.alert(err.message); return; }
  const r0 = k.rectification;
  const kinds = k.rectifyKinds || [];
  const eventRow = (e = {}) => `<div class="rect-row"><select class="rect-kind" aria-label="Type of event"><option value="">Type of event</option>${kinds.map((x) => `<option value="${esc(x.kind)}" ${e.kind === x.kind ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select><input ${DMY_ATTRS} class="rect-date" aria-label="Date of the event" value="${dmyFromIso(e.date)}" /><button type="button" class="btn-secondary btn-small rect-rm" aria-label="Remove this event">&times;</button></div>`;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto;z-index:30;';
  overlay.innerHTML = `
    <div class="panel" style="max-width:560px;width:100%;margin-top:24px;">
      <div class="top"><h2 style="margin:0;">Find ${esc(k.name)}'s birth time</h2><button type="button" class="btn-link modal-close" aria-label="Close">&times;</button></div>
      <div>
        <p class="muted">Add big events from life with their dates, such as marriage, a child's birth, a first job, buying a house, moving abroad, a serious illness or losing a parent. Every possible birth time is tested against them. Three or more events with dates close to the real ones work best.</p>
        <label>Birth time, as far as anyone remembers
          <select id="rectWindow">${TIME_WINDOWS.map(([v, n]) => `<option value="${v}" ${r0 && `${r0.from}-${r0.to}` === v ? 'selected' : ''}>${n}</option>`).join('')}</select>
        </label>
        <div id="rectRows">${(r0?.events?.length ? r0.events : [{}, {}, {}]).map(eventRow).join('')}</div>
        <button type="button" class="btn-secondary btn-small" id="rectAdd">+ Add event</button>
        <p class="error" id="rectError" hidden></p>
        <div class="actions">
          <button type="button" class="btn-secondary" id="rectSkip">Skip for now</button>
          <button type="button" class="btn-primary" id="rectGo">Find likely birth time</button>
        </div>
        <div id="rectResults">${rectResultsHtml(r0)}</div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const close = () => { overlay.remove(); };
  const finish = () => { overlay.remove(); renderDetail(kundliId); };
  const err = overlay.querySelector('#rectError');
  overlay.querySelector('.modal-close').addEventListener('click', finish);
  overlay.querySelector('#rectSkip').addEventListener('click', finish);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(); });
  const rows = overlay.querySelector('#rectRows');
  overlay.querySelector('#rectAdd').addEventListener('click', () => { if (rows.children.length < 10) rows.insertAdjacentHTML('beforeend', eventRow()); });
  rows.addEventListener('click', (e) => { if (e.target.classList.contains('rect-rm') && rows.children.length > 1) e.target.closest('.rect-row').remove(); });
  let current = r0;
  overlay.querySelector('#rectGo').addEventListener('click', async (e) => {
    err.hidden = true;
    const events = [...rows.children].map((row) => ({ kind: row.querySelector('.rect-kind').value, date: isoFromDmy(row.querySelector('.rect-date').value) })).filter((x) => x.kind || x.date);
    if (events.some((x) => x.date === null)) { err.textContent = 'Please type each event date as dd/mm/yyyy.'; err.hidden = false; return; }
    const [from, to] = (overlay.querySelector('#rectWindow').value || '').split('-');
    e.target.disabled = true; e.target.textContent = 'Testing every possible time…';
    try {
      const out = await guarded(() => call('kundliPublic_rectify', { kundliId, events, from: from || undefined, to: to || undefined }));
      if (!out) { close(); return; }
      current = out.rectification;
      overlay.querySelector('#rectResults').innerHTML = rectResultsHtml(current);
    } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    e.target.disabled = false; e.target.textContent = 'Find likely birth time';
  });
  overlay.querySelector('#rectResults').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-rect-use]');
    if (!b || !current) return;
    const time = hmFromText12(overlay.querySelector(`[data-rect-time="${b.dataset.rectUse}"]`).value, overlay.querySelector(`[data-rect-ap="${b.dataset.rectUse}"]`).value);
    if (!time) { err.textContent = 'Please type the birth time as hh:mm and choose AM or PM.'; err.hidden = false; return; }
    b.disabled = true; b.textContent = 'Saving…';
    try { const done = await guarded(() => call('kundliPublic_rectifyApply', { kundliId, time })); if (!done) { close(); return; } finish(); } catch (ex) { err.textContent = ex.message; err.hidden = false; b.disabled = false; b.textContent = 'Use this time'; }
  });
}

// Live check of the place of birth while typing: found, near match with suggestions, or not found.
function wirePlaceCheck(overlay, check, P) {
  const input = overlay.querySelector('input[name="place"]');
  const box = overlay.querySelector('#placeStatus');
  let timer = null, seq = 0, lastQ = null;
  const show = (cls, html) => { box.className = `place-status place-status--${cls}`; box.innerHTML = html; };
  const chips = (list) => list.map((s, i) => `<button type="button" class="place-chip" data-pick="${i}">${esc(s.label)}</button>`).join('');
  const run = async () => {
    const q = input.value.trim();
    const mine = ++seq;
    lastQ = q;
    if (q.length < 2) { box.className = 'place-status'; box.textContent = ''; return; }
    show('wait', 'Checking the place…');
    let r;
    try { r = await check(q); } catch { if (mine === seq) show('wait', 'Could not check the place right now. You can still save, the place is checked again then.'); return; }
    if (mine !== seq || !r) return;
    if (r.status === 'ok') show('ok', `&#10003; Place found: <b>${esc(r.best.label)}</b>`);
    else if (r.status === 'check') show('check', `${r.best ? `Did you mean <b>${esc(r.best.label)}</b>? ` : ''}Tap the right one:<div class="place-chips">${chips(r.suggestions)}</div>`);
    else if (r.status === 'notfound') show('bad', '&#10007; This place was not found. Check the spelling, or add the state or country, for example Jaipur, Rajasthan.');
    else box.textContent = '';
    box._list = r.suggestions || [];
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 450); });
  // Re-rendering on blur would replace the suggestion buttons before a tap on one lands, so blur only checks text not yet checked.
  input.addEventListener('blur', () => { clearTimeout(timer); if (input.value.trim() !== lastQ) run(); });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b || !box._list) return;
    input.value = box._list[Number(b.dataset.pick)].label;
    run();
  });
  if (input.value.trim().length >= 2) run();
}

function openModal(k, done) {
  const isEdit = !!k;
  const overlay = document.createElement('div');
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:flex-start;justify-content:center;padding:16px;overflow-y:auto;z-index:30;';
  overlay.innerHTML = `<div class="panel" style="max-width:480px;width:100%;margin-top:24px;">
    <h2>${isEdit ? 'Edit' : 'Add a'} person</h2>
    <form id="f">
      <label>Name <input type="text" name="name" required value="${esc(k?.name || '')}" /></label>
      <div class="row">
        <label>Date of birth <input ${DMY_ATTRS} name="birthDate" required value="${dmyFromIso(k?.birthDate)}" /></label>
        <div>
          <label>Time of birth <span class="hm12"><input ${HM_ATTRS} name="birthTime" ${k?.timeUnknown ? 'disabled' : 'required'} value="${esc(k?.timeUnknown ? '' : hm12(k?.birthTime).text)}" />${apSelect('birthAp', hm12(k?.birthTime).ap, k?.timeUnknown ? 'disabled' : '')}</span></label>
          <label class="tu"><input type="checkbox" name="timeUnknown" ${k?.timeUnknown ? 'checked' : ''} style="width:auto;" /> (time not known)</label>
        </div>
      </div>
      <label>Place of birth <input type="text" name="place" required autocomplete="off" placeholder="e.g. Jaipur, Rajasthan" value="${esc(k?.place || '')}" /></label>
      <div id="placeStatus" class="place-status" aria-live="polite"></div>
      <p class="muted" id="timeHint">${k?.timeUnknown ? 'We will help you find the birth time from life events.' : 'The exact birth time matters: the ascendant changes about every two hours.'}</p>
      <label>Gender (optional)<select name="gender">${['', 'Male', 'Female', 'Other'].map((g) => `<option value="${g}" ${k?.gender === g ? 'selected' : ''}>${g || 'Prefer not to say'}</option>`).join('')}</select></label>
      <p class="error" id="ferr" hidden></p>
      <div class="actions"><button type="button" class="btn-secondary" id="cancel">Cancel</button><button type="submit" class="btn-primary">${isEdit ? 'Save changes' : 'Create'}</button></div>
    </form></div>`;
  document.body.appendChild(overlay);
  const close = () => overlay.remove();
  overlay.querySelector('#cancel').addEventListener('click', close);
  wirePlaceCheck(overlay, (q) => guarded(() => call('kundliPublic_checkPlace', { query: q })), '');
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  const tu = overlay.querySelector('input[name="timeUnknown"]');
  const timeInput = overlay.querySelector('input[name="birthTime"]');
  tu.addEventListener('change', () => {
    timeInput.disabled = tu.checked; timeInput.required = !tu.checked; if (tu.checked) timeInput.value = ''; overlay.querySelector('select[name="birthAp"]').disabled = tu.checked;
    overlay.querySelector('#timeHint').textContent = tu.checked ? 'We will help you find the birth time from life events.' : 'The exact birth time matters: the ascendant changes about every two hours.';
  });
  overlay.querySelector('#f').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const errEl = overlay.querySelector('#ferr');
    errEl.hidden = true;
    const birthIso = isoFromDmy(fd.get('birthDate')), birthHm = hmFromText12(fd.get('birthTime'), fd.get('birthAp'));
    if (!birthIso) { errEl.textContent = 'Please type the date of birth as dd/mm/yyyy.'; errEl.hidden = false; return; }
    if (birthHm === null || (!birthHm && fd.get('timeUnknown') !== 'on')) { errEl.textContent = 'Please type the time of birth as hh:mm, choose AM or PM, or tick "time not known".'; errEl.hidden = false; return; }
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true; btn.textContent = 'Finding place…';
    try {
      // Coordinates and time zone are worked out server-side from the place.
      const out = await guarded(() => call('kundliPublic_save', { kundliId: k?.kundliId, name: fd.get('name'), gender: fd.get('gender'), birthDate: birthIso, birthTime: birthHm, timeUnknown: fd.get('timeUnknown') === 'on', place: fd.get('place') }));
      if (!out) { close(); return; }
      close();
      // A new kundli without a birth time goes straight to finding it; an edit only does when no time has been settled yet.
      // A new person opens on Ask so the chat carries on from there.
      if (!isEdit) { detailTab = 'ask'; pickTab = ''; }
      if (fd.get('timeUnknown') === 'on' && (!isEdit || k?.rectification?.status !== 'applied')) { openRectify(out.kundliId); return; }
      if (isEdit) done(); else renderDetail(out.kundliId);
    } catch (err) {
      errEl.textContent = err.message; errEl.hidden = false;
      btn.disabled = false; btn.textContent = isEdit ? 'Save changes' : 'Create';
    }
  });
}

if (handleFullPageReturn()) { /* signing in */ } else if (getSession() || currentToken()) renderList(); else showSignIn();

// ---------------------------------------------------------------- add to home screen
// Phones get a popup on every visit until the page runs as an installed app. Chrome and Edge install from the popup's own
// button (the browser then shows its one confirmation); iPhone Safari and other browsers cannot be installed from a page,
// so for them the popup shows the two taps to make instead.
let installEvent = null;
function installPopup() {
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  if (standalone || !window.matchMedia('(max-width: 600px)').matches) return;
  try { if (sessionStorage.getItem('kundliInstallDismissed')) return; } catch { /* ask again */ }
  let pop = document.getElementById('installPop');
  if (!pop) { pop = document.createElement('div'); pop.id = 'installPop'; pop.className = 'installpop'; document.body.appendChild(pop); }
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent || '');
  const how = ios
    ? 'Tap the <b>Share</b> button at the bottom of Safari, then choose <b>Add to Home Screen</b>.'
    : 'Open your browser menu (&#8942;), then choose <b>Add to Home screen</b> or <b>Install app</b>.';
  pop.innerHTML = `<div class="installpop-card" role="dialog" aria-modal="true" aria-labelledby="installTitle">
    <img src="icons/icon-192.png" alt="" width="64" height="64" />
    <h2 id="installTitle">Install CosmicMath</h2>
    <p class="muted">${installEvent ? 'Keep it on your home screen and open it like an app.' : how}</p>
    <div class="actions" style="justify-content:center;">
      ${installEvent ? '<button type="button" class="btn-primary" id="installGo">Install</button>' : ''}
      <button type="button" class="btn-secondary" id="installX">${installEvent ? 'Not now' : 'Got it'}</button>
    </div></div>`;
  const close = () => { try { sessionStorage.setItem('kundliInstallDismissed', '1'); } catch { /* ignore */ } pop.remove(); };
  document.getElementById('installX').addEventListener('click', close);
  document.getElementById('installGo')?.addEventListener('click', async () => {
    const ev = installEvent; installEvent = null; pop.remove();
    try { await ev.prompt(); } catch { /* the browser declined to show it */ }
  });
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; installPopup(); });
window.addEventListener('appinstalled', () => document.getElementById('installPop')?.remove());
installPopup();
// A tapped notification should not wait for the home list to load first: when already signed in, the popup starts at once.
const openedByLink = pendingDaily || pendingSky || pendingHeadsUp;
if (getSession() || currentToken()) { if (pendingDaily) openDailyFromLink(); else if (pendingSky) openSkyFromLink(); }
// iPhone home-screen apps often drop the ?daily=1 part of the link on a tap and just open the app, so the service worker also leaves a note saying which push
// was tapped (sw.js). Read it on launch and whenever the app comes back to the front; when the link already did the job the note is only cleared.
async function applyTapNote(handledByLink) {
  let kind = '';
  try {
    const c = await caches.open('cm-tap'), r = await c.match('/__tap');
    if (r) { await c.delete('/__tap'); const t = await r.json(); if (Date.now() - t.at < 10 * 60000) kind = t.kind; }
  } catch { /* no Cache API: the link alone has to do */ }
  if (!kind || handledByLink) return;
  if (kind === 'daily') pendingDaily = true; else if (kind === 'sky') pendingSky = true; else if (kind === 'headsup') pendingHeadsUp = true;
  // Not signed in yet: the flag waits, and Home opens it right after sign-in.
  if (!(getSession() || currentToken())) return;
  if (pendingDaily) openDailyFromLink(); else if (pendingSky) openSkyFromLink(); else if (pendingHeadsUp && document.getElementById('notifyToggle')) openHeadsUpFromLink();
}
applyTapNote(openedByLink);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') applyTapNote(false); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { /* installing still works from the browser menu */ });
