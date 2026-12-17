/* AGROTRADE mobile-first SPA */
'use strict';

const $ = (sel) => document.querySelector(sel);
function setHtml(el, html) {
  if (!el || el.innerHTML === html) return;
  el.innerHTML = html;
}
const fmt = (n, dp = 0) => Number(n).toLocaleString('en-UG', { maximumFractionDigits: dp, minimumFractionDigits: dp });
const fmtUgx = (n) => `${fmt(n)} UGX`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (name, size = 13) => `<svg class="ic ic-s${size}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const S = {
  token: localStorage.getItem('agro_token') || null,
  hideBalance: localStorage.getItem('agro_hide_balance') === '1',
  user: null,
  markets: [],
  commodities: [],
  paused: false,
  tab: 'markets',
  prevHash: null,
  curHash: null,
  tabNav: false,
  selectedPair: localStorage.getItem('agro_pair') || 'MAIZE-BEANS',
  chartTf: localStorage.getItem('agro_tf') || '15m',
  chartVol: localStorage.getItem('agro_cvol') || '1',
  chartInd: localStorage.getItem('agro_ind') || '',
  chartType: localStorage.getItem('agro_ctype') || 'candle',
  chartMA: localStorage.getItem('agro_cma') || '1',
  tradeSide: 'long',
  orderType: 'market',
  pendingChallenge: null, // { challengeId, positions, username }
  countries: [],
  geo: null, // { latitude, longitude } from the browser, fetched in the background
  timers: [],
};

/* ---- offline cache: last-known markets/candles so graphs & trends survive being offline ---- */
function saveMarketSnapshot(r) {
  try {
    const ms = {};
    for (const m of (r.markets || [])) {
      ms[m.id] = Object.assign({}, m, {
        candles: (m.candles || []).slice(-120),
        hourCandles: (m.hourCandles || []).slice(-168),
        dayCandles: (m.dayCandles || []).slice(-35),
      });
    }
    localStorage.setItem('agro_markets_cache', JSON.stringify({ savedAt: Date.now(), markets: ms, commodities: r.commodities, paused: r.paused, marketHours: r.marketHours }));
  } catch (_) { /* storage full — the older snapshot stays in place */ }
}
function loadMarketSnapshot() {
  try { return JSON.parse(localStorage.getItem('agro_markets_cache') || 'null'); } catch (_) { return null; }
}
function setOfflineBanner(on) {
  const b = $('#offline-banner');
  if (!b) return;
  const snap = loadMarketSnapshot();
  if (on && snap) {
    const when = new Date(snap.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setHtml(b, `${ic('wifi-off')} Offline — showing trends saved at ${when}. Everything updates when you're back online.`);
    b.classList.remove('hidden');
  } else {
    b.classList.add('hidden');
  }
}
function applyMarketSnapshot(snap, offline) {
  if (!snap || !snap.markets) return false;
  S.markets = Array.isArray(snap.markets) ? snap.markets : Object.values(snap.markets);
  S.commodities = snap.commodities || [];
  S.paused = !!snap.paused;
  S.marketHours = snap.marketHours || {};
  setOfflineBanner(!!offline);
  renderViewIfDynamic();
  return true;
}
window.addEventListener('online', () => { setOfflineBanner(false); refreshMarkets(); });
window.addEventListener('offline', () => { if (loadMarketSnapshot()) setOfflineBanner(true); });

function curCountry() {
  const code = S.user?.currency || 'UGX';
  return S.countries.find((c) => c.currency === code) || { code: 'UG', currency: 'UGX', symbol: 'UGX', fxUgx: 1 };
}
const cur = () => curCountry().currency;
const toUgx = (local) => Number(local || 0) * curCountry().fxUgx;
function money(n, dp) {
  const c = curCountry();
  const v = Number(n || 0) / c.fxUgx;
  const digits = dp != null ? dp : (Math.abs(v) > 0 && Math.abs(v) < 100 ? 2 : 0);
  return `${fmt(v, digits)} ${c.symbol}`;
}
function moneyNum(n, dp) {
  const c = curCountry();
  const v = Number(n || 0) / c.fxUgx;
  return fmt(v, dp != null ? dp : (Math.abs(v) > 0 && Math.abs(v) < 100 ? 2 : 0));
}
function getPosition(ms = 6000) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('no geolocation'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      (err) => reject(err),
      { timeout: ms, maximumAge: 300000 }
    );
  });
}

function primeLocation() {
  if (S._locBusy || S.geo) return;
  S._locBusy = true;
  getPosition(8000).then((pos) => { S.geo = pos; }).catch(() => {}).finally(() => { S._locBusy = false; });
}

let apiBusy = false;
async function api(path, method = 'GET', body) {
  if (method !== 'GET' && apiBusy) throw Object.assign(new Error('Please wait — finishing the previous action'), { busy: true });
  if (method !== 'GET') apiBusy = true;
  const ctrl = new AbortController();
  const tmr = setTimeout(() => ctrl.abort(), 15000);
  try {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: ctrl.signal,
  });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error || 'Request failed'), { json, status: res.status });
  return json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Connection timed out — check your internet and try again');
    if (e instanceof TypeError) throw new Error('Cannot reach the server — check your internet connection and try again');
    throw e;
  } finally { clearTimeout(tmr); if (method !== 'GET') apiBusy = false; }
}

async function adminApi(path, method = 'GET', body = {}) {
  try {
    return await api(path, method, { ...body, totp: S.adminTotp || undefined });
  } catch (e) {
    if (/authenticator/i.test(e.message)) {
      const code = prompt('Enter your admin authenticator code (2FA):');
      if (code == null) throw e;
      S.adminTotp = code.trim();
      return api(path, method, { ...body, totp: S.adminTotp });
    }
    throw e;
  }
}

function busyBtn(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = 'Please wait…'; }
  else if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isErr ? ' err' : ''}`;
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add('hidden'), 2600);
}

function clearTimers() {
  S.timers.forEach(clearInterval);
  S.timers = [];
}

/* ================= AUTH ================= */

function showAuthStep(step) {
  ['choice', 'login', 'register', 'phrase-user', 'phrase', 'challenge', 'demo', 'forgot'].forEach((x) => {
    const el = $(`#auth-step-${x}`);
    if (el) el.classList.toggle('hidden', x !== step);
  });
  $('#auth-error').textContent = '';
  $('#demo-error').textContent = '';
  const pu = $('#phrase-user-error');
  if (pu) pu.textContent = '';
  const re = $('#reg-error');
  if (re) re.textContent = '';
  const fe = $('#forgot-error');
  if (fe) fe.textContent = '';
  if (step === 'login') $('#auth-email').focus();
  if (step === 'register') { $('#auth-username').focus(); primeLocation(); }
}

async function register(override = false, silentCountry = null) {
  const username = $('#auth-username').value.trim();
  const email = $('#reg-email').value.trim();
  const password = $('#reg-password').value;
  const regErr = $('#reg-error');
  if (regErr) regErr.textContent = '';
  if (!email || !password) { if (regErr) regErr.textContent = 'Enter your email and a password (min 8 characters)'; return; }
  if (!$('#terms-accepted').checked) {
    if (regErr) regErr.textContent = 'Please accept the Terms & Conditions to continue';
    return;
  }
  primeLocation();
  busyBtn($('#btn-register'), true);
  try {
    const r = await api('auth/register', 'POST', {
      username,
      email,
      password,
      country: $('#auth-country').value,
      lat: S.geo ? S.geo.latitude : null,
      lon: S.geo ? S.geo.longitude : null,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      refCode: $('#auth-ref') ? $('#auth-ref').value.trim().toUpperCase() : '',
      override,
    });
    S.pendingAuth = { email: email.trim().toLowerCase(), password };
    $('#phrase-grid').innerHTML = r.phrase
      .map((w, i) => `<div class="phrase-word"><span>${i + 1}</span>${esc(w)}</div>`)
      .join('');
    $('#phrase-written').checked = false;
    $('#btn-phrase-done').disabled = true;
    $('#btn-phrase-done').textContent = 'Continue to my account';
    showAuthStep('phrase');
    $('#reg-password').value = '';
    toast(`Account ready — wallet in ${r.currency}`);
  } catch (e) {
    if (e.json?.detectedCode && !silentCountry) {
      await register(true, e.json.detectedCode);
    } else if (regErr) {
      regErr.textContent = e.message;
    }
  } finally { busyBtn($('#btn-register'), false); }
}

async function emailLogin() {
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  $('#auth-error').textContent = '';
  if (!email || !password) { $('#auth-error').textContent = 'Enter your email and password'; return; }
  busyBtn($('#btn-login'), true);
  try {
    const tf = $('#auth-totp');
    const r = await api('auth/login', 'POST', { email, password, totp: tf && tf.value ? tf.value.trim() : undefined });
    finishLogin(r);
  } catch (e) {
    $('#auth-error').textContent = e.message;
    if (/authenticator/i.test(e.message)) {
      const f = $('#totp-field');
      if (f) f.classList.remove('hidden');
    }
  } finally { busyBtn($('#btn-login'), false); }
}

function finishLogin(r) {
  S.token = r.token;
  S.user = r.user;
  S.pendingChallenge = null;
  S.pendingAuth = null;
  localStorage.setItem('agro_token', r.token);
  enterApp();
}

async function phraseLoginStart() {
  const username = $('#phrase-username').value.trim();
  const err = $('#phrase-user-error');
  if (err) err.textContent = '';
  if (!username) { if (err) err.textContent = 'Enter your username'; return; }
  try {
    const r = await api('auth/challenge', 'POST', { username });
    S.pendingChallenge = { ...r, username };
    $('#challenge-inputs').innerHTML = r.positions
      .map((p, i) => `<div class="field"><label>Word #${p}</label><input id="chal-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p} of your phrase" /></div>`)
      .join('');
    $('#challenge-error').textContent = '';
    showAuthStep('challenge');
    const first = $('#chal-word-0');
    if (first) first.focus();
  } catch (e) {
    if (err) err.textContent = e.message;
  }
}

async function verifyLogin() {
  const c = S.pendingChallenge;
  if (!c) return;
  const words = c.positions.map((_, i) => $(`#chal-word-${i}`).value);
  $('#challenge-error').textContent = '';
  try {
    const tf = $('#auth-totp');
    const r = await api('auth/login', 'POST', { username: c.username, challengeId: c.challengeId, words, totp: tf && tf.value ? tf.value.trim() : undefined });
    finishLogin(r);
  } catch (e) {
    $('#challenge-error').textContent = e.message;
    if (/authenticator/i.test(e.message)) { const f = $('#totp-field'); if (f) f.classList.remove('hidden'); }
  }
}

async function forgotPasswordStart() {
  const username = $('#forgot-username').value.trim();
  const err = $('#forgot-error');
  if (err) err.textContent = '';
  if (!username) { if (err) err.textContent = 'Enter your username'; return; }
  try {
    const r = await api('auth/forgot-password', 'POST', { username });
    S.pendingReset = { ...r, username };
    $('#forgot-inputs').innerHTML = r.positions
      .map((p, i) => `<div class="field"><label>Word #${p}</label><input id="forgot-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p} of your phrase" /></div>`)
      .join('');
    $('#forgot-step-username').classList.add('hidden');
    $('#forgot-step-words').classList.remove('hidden');
    const first = $('#forgot-word-0');
    if (first) first.focus();
  } catch (e) {
    if (err) err.textContent = e.message;
  }
}

async function forgotPasswordReset() {
  const c = S.pendingReset;
  const err = $('#forgot-error');
  if (!c) return;
  if (err) err.textContent = '';
  const words = c.positions.map((_, i) => $(`#forgot-word-${i}`).value);
  try {
    await api('auth/reset-password', 'POST', { username: c.username, challengeId: c.challengeId, words, newPassword: $('#forgot-pass').value, confirmPassword: $('#forgot-pass2').value });
    S.pendingReset = null;
    $('#forgot-pass').value = '';
    $('#forgot-pass2').value = '';
    $('#forgot-step-words').classList.add('hidden');
    $('#forgot-step-done').classList.remove('hidden');
  } catch (e) {
    if (err) err.textContent = e.message;
  }
}

async function logout() {
  try { await api('auth/logout', 'POST'); } catch (_) { /* ignore */ }
  localStorage.removeItem('agro_token');
  location.reload();
}

async function enterDemo() {
  const user = $('#demo-user').value.trim().toLowerCase();
  const pass = $('#demo-pass').value;
  $('#demo-error').textContent = '';
  busyBtn($('#btn-demo'), true);
  try {
    const r = await api('auth/demo', 'POST', { username: user, password: pass });
    S.token = r.token;
    S.user = r.user;
    S.practice = true;
    localStorage.setItem('agro_token', r.token);
    $('#demo-user').value = '';
    $('#demo-pass').value = '';
    enterApp();
  } catch (e) {
    $('#demo-error').textContent = e.message;
  } finally { busyBtn($('#btn-demo'), false); }
}

async function refreshMe() {
  try {
    const r = await api('me');
    S.user = r.user;
    S.myAlerts = r.alerts;
    S.risk = r.risk;
    S.perf = r.performance;
    $('#practice-strip').classList.toggle('hidden', !S.user.demo);
    S.unreadNotif = r.unreadNotifications || 0;
    updateNotifBadge();
    renderViewIfDynamic();
  } catch (e) {
    if (e.status === 401 || String(e.message).includes('Unauthorized')) { S.token = null; localStorage.removeItem('agro_token'); location.reload(); }
  }
}

async function refreshMarkets() {
  try {
    const r = await api('markets');
    S.markets = r.markets;
    S.commodities = r.commodities;
    S.paused = r.paused;
    S.marketHours = r.marketHours || {};
    $('#paused-banner').classList.toggle('hidden', !S.paused);
    const cb = $('#closed-banner');
    if (cb) {
      const mh = S.marketHours;
      const closed = S.paused || mh.open === false;
      cb.classList.toggle('hidden', !closed);
      if (closed && !S.paused && mh.nextChangeAt) {
        const hrs = Math.max(0, (mh.nextChangeAt - Date.now()) / 3600_000);
        const when = hrs >= 24 ? `${Math.floor(hrs / 24)}d ${Math.round(hrs % 24)}h` : `${Math.max(1, Math.round(hrs))}h`;
        setHtml(cb, `${ic('lock')} Market closed — ${mh.nextChangeOpens ? 'opens' : 'closes'} ${when} from now (${mh.schedule || 'Mon 00:00 – Sat 00:00 EAT'})`);
      }
    }
    saveMarketSnapshot(r);
    setOfflineBanner(false);
    if (S.tab === 'trade') drawMainChart();   // first paint after login: markets often arrive after renderTab
  } catch (_) {
    if (S.markets && S.markets.length) { setOfflineBanner(navigator.onLine === false); return; }
    applyMarketSnapshot(loadMarketSnapshot(), true);
  }
}

function renderViewIfDynamic() {
  // 'admin' is deliberately excluded: the Command Centre refreshes itself on
  // its own quiet timer and must never rebuild on every 2s market tick.
  if (['trade', 'earn', 'wallet', 'account', 'settings'].includes(S.tab)) renderTab(S.tab, true);
}

/* ================= TABS ================= */

function enterApp() {
  $('#auth-screen').classList.add('hidden');
  $('#main-screen').classList.remove('hidden');
  const demo = !!S.user.demo;
  $('#practice-strip').classList.toggle('hidden', !demo);
  if (demo) S.practice = true;
  // The admin account is oversight-only: hide the trader tabs and land on Watchtower.
  const admin = S.user?.role === 'admin';
  document.querySelectorAll('.tab').forEach((b) => {
    const t = b.dataset.tab;
    if (admin && ['home', 'markets', 'trade', 'wallet', 'earn'].includes(t)) b.classList.add('hidden');
    else if (!admin && t === 'admin') b.classList.add('hidden');
    else b.classList.remove('hidden');
  });
  if (admin && !/^#\/(admin|account|settings)/.test(location.hash || '')) history.replaceState(null, '', '#/admin');
  startLiveData();
  applyMarketSnapshot(loadMarketSnapshot(), navigator.onLine === false);
  refreshMe();
  refreshMarkets();
  if (!location.hash || location.hash === '#') history.replaceState(null, '', admin ? '#/admin' : '#/home');
  renderTab(currentRoute().tab, false);
}

/* ================= ROUTER ================= */

const TAB_ROOTS = ['home', 'markets', 'trade', 'wallet', 'earn', 'account', 'more', 'admin', 'settings'];

const TERMS_HTML = `
<h4>1. Eligibility</h4><p>You must be 18 or older. One account per person.</p>
<h4>2. What AGROTRADE is</h4><p>A cash-settled price-trading venue for maize, beans, coffee, rice and soybeans. No goods are bought, sold or delivered. You trade price movements only, against the platform's automated market maker, in your local currency.</p>
<h4>3. Risk</h4><p>Trading is high-risk. You can lose some or all of your funds. Only trade money you can afford to lose. Past price moves do not predict future ones.</p>
<h4>4. Prices and risk-managing adjustments</h4><p>Prices move with supply and demand. When the market is strongly one-sided, the platform's market maker may adjust its quote by up to 2.5% to manage its risk, which can move the price against open positions. When one side of the market clearly dominates, it may also extend the day's move towards that day's range edge against the heavier side, in published steps of at most 2.5% each, until the edge is reached. Positions that have lost 10% or more of their margin may be closed at the adjusted price. Every adjustment is published in the public log under How prices work.</p>
<h4>5. Market hours</h4><p>Monday 00:00 to Saturday 00:00 East Africa Time. Trading is paused outside these hours or when the operator pauses the market.</p>
<h4>6. Deposits, withdrawals and transfers</h4><p>Deposits are credited after confirmation. Withdrawals and transfers are confirmed with words from your secret phrase and may be limited until you verify your ID. Keep your secret phrase private and written down: it cannot be recovered.</p>
<h4>7. Points and rewards</h4><p>XP points have no cash value. Referrals pay points, never cash.</p>
<h4>8. Account safety</h4><p>You are responsible for your login and devices. Report anything suspicious through Support. Accounts used for fraud or abuse may be suspended.</p>
<h4>9. Changes</h4><p>These terms may be updated. Continued use means you accept the current version.</p>`;

const GUIDE_HTML = `
<h4>Getting started</h4><ul><li>Create an account, or try Practice mode with no real money.</li><li>Write down your 12-word secret phrase and keep it safe.</li><li>Add funds in Wallet, then open Trade.</li></ul>
<h4>Markets</h4><p>Each market is a crop price, such as Maize / Beans. Tap one to open its chart. Use Gainers and Losers to filter.</p>
<h4>Trading</h4><ul><li><b>Buy</b> if you think the price will rise, <b>Sell</b> if you think it will fall.</li><li>Pick the amount, check the summary, then confirm.</li><li>Close a position any time from Trade to take profit or cut loss.</li><li>Use <b>Swap</b> for a simple one-tap exchange between cash and a crop price.</li></ul>
<h4>Wallet</h4><p>Add funds, withdraw, send to another AGROTRADE user, or receive with your wallet address or QR code.</p>
<h4>Earn</h4><p>Provide liquidity to earn trading fees, join ready-made strategies, and protect a price with a floor or cap.</p>
<h4>Price alerts</h4><p>Set a level on any market. You will be notified in the app when the price crosses it.</p>
<h4>Staying safe</h4><ul><li>Never share your secret phrase or PIN.</li><li>Verify your ID to raise your limits.</li><li>Trade only what you can afford to lose.</li></ul>
<h4>Need help?</h4><p>Open Account, then Support, and send a request.</p>`;

function renderMd(src) {
  const esc2 = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) => esc2(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*(?!\s)(.+?)\*(?=[\s).,;:]|$)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, t, u) => /^https?:/.test(u) ? `<a href="${u}" target="_blank" rel="noopener">${t}</a>` : t);
  const lines = src.replace(/\r/g, '').split('\n');
  const out = []; let list = null, li = null, para = [], quote = [], tbl = [];
  const flushI = () => { if (li !== null) { out.push(`<li>${inline(li)}</li>`); li = null; } };
  const flushP = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const flushL = () => { flushI(); if (list) { out.push(`</${list}>`); list = null; } };
  const flushQ = () => { if (quote.length) { out.push(`<blockquote><p>${inline(quote.join(' '))}</p></blockquote>`); quote = []; } };
  const flushT = () => {
    if (!tbl.length) return;
    const rows = tbl.filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)).map((r) => r.replace(/^\s*\||\|\s*$/g, '').split('|').map((x) => x.trim()));
    out.push('<div class="tbl-wrap"><table>' + rows.map((r, i) => `<tr>${r.map((x) => `<${i ? 'td' : 'th'}>${inline(x)}</${i ? 'td' : 'th'}>`).join('')}</tr>`).join('') + '</table></div>');
    tbl = [];
  };
  const flushAll = () => { flushP(); flushL(); flushQ(); flushT(); };
  let first = true;
  for (const raw of lines) {
    const l = raw.trimEnd();
    let m;
    if (/^\s*\|/.test(l)) { flushP(); flushL(); flushQ(); tbl.push(l); continue; } else flushT();
    if (!l.trim()) { flushAll(); continue; }
    if ((m = l.match(/^(#{1,4})\s+(.*)/))) {
      flushAll();
      if (first && m[1].length === 1) { first = false; continue; } // card already has a title
      const n = Math.min(m[1].length + 1, 4);
      out.push(`<h${n}>${inline(m[2].replace(/^[^\w(]+\s*/, (x) => (/\d/.test(x) ? x : ''))) }</h${n}>`);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) { flushAll(); out.push('<hr>'); continue; }
    if ((m = l.match(/^>\s?(.*)/))) { flushP(); flushL(); quote.push(m[1]); continue; } else flushQ();
    if ((m = l.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/))) {
      flushP();
      const tag = /^\s*\d+\./.test(l) ? 'ol' : 'ul';
      if (list !== tag) { flushL(); out.push(`<${tag}>`); list = tag; }
      flushI(); li = m[1];
      continue;
    }
    if (list && li !== null) { li += ' ' + l.trim(); continue; }
    flushL(); para.push(l.trim());
  }
  flushAll();
  return out.join('\n');
}
async function loadDoc(file, fallback, box) {
  try {
    const r = await fetch(`/${file}.md`, { cache: 'no-cache' });
    if (!r.ok) throw new Error('missing');
    box.innerHTML = renderMd(await r.text());
  } catch (_) { box.innerHTML = fallback; }
}

const TITLES = {
  home: 'AGROTRADE', more: 'More', markets: 'Markets', trade: 'Trade', swap: 'Swap', wallet: 'Wallet', earn: 'Earn',
  account: 'Account', admin: 'Watchtower', settings: 'Account',
  leaderboard: 'Top traders', alerts: 'My price alerts',
  deposit: 'Add funds', receive: 'Receive money', withdraw: 'Withdraw', send: 'Send funds',
  liquidity: 'Liquidity pools', protect: 'Price protection',
  kyc: 'Verification', community: 'Trading community', support: 'Support',
  security: 'Security', about: 'About', terms: 'Terms & Conditions', guide: 'User guide', notifications: 'Notifications', referral: 'Referral & rewards',
  prices: 'How prices work',
};

function currentRoute() {
  const h = location.hash || '#/home';
  const seg = h.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const tab = TAB_ROOTS.includes(seg[0]) ? seg[0] : 'home';
  return { tab, sub: seg.slice(1) };
}

function tabRootOf(h) {
  const seg = String(h || '').replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  return TAB_ROOTS.includes(seg[0]) ? seg[0] : 'home';
}

function go(route) {
  if (location.hash === route) renderTab(currentRoute().tab, false);
  else location.hash = route;
}

function setTab(tab) {
  go(tab === 'settings' ? '#/account' : `#/${tab}`);
}

function syncStateFromRoute(r) {
  if (r.tab === 'wallet' && !S.user?.demo) {
    const s0 = r.sub[0] || '';
    S.walletView = ['deposit', 'withdraw', 'send', 'receive'].includes(s0) ? s0 : 'root';
    if (s0 === 'deposit') S.depMode = r.sub[1] === 'external' ? 'external' : null;
    if (s0 === 'send') S.sendMode = r.sub[1] === 'app' ? 'app' : null;
  }
  if (r.tab === 'account' || r.tab === 'settings') S.settingsView = r.sub[0] || null;
  if (r.tab === 'earn') S.earnView = ['liquidity', 'protect'].includes(r.sub[0]) ? r.sub[0] : null;
  if (r.tab === 'trade' && r.sub[0] && r.sub[0] !== 'swap' && S.markets.some((m) => m.id === r.sub[0])) {
    S.selectedPair = r.sub[0];
    localStorage.setItem('agro_pair', S.selectedPair);
  }
}

function routeTitle(r) {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (r.tab === 'trade') return r.sub[0] === 'swap' ? 'Swap' : (m ? `${m.base} / ${m.quote}` : 'Trade');
  if (r.tab === 'markets' && r.sub[0]) return TITLES[r.sub[0]] || 'Markets';
  if (r.tab === 'wallet' && r.sub[0] && !S.user?.demo) return TITLES[r.sub[0]] || 'Wallet';
  if ((r.tab === 'account' || r.tab === 'settings') && r.sub[0]) return TITLES[r.sub[0]] || 'Account';
  if (r.tab === 'earn' && r.sub[0]) return TITLES[r.sub[0]] || 'Earn';
  return TITLES[r.tab] || 'AGROTRADE';
}

function updateChrome(r) {
  S.tab = r.tab === 'settings' ? 'account' : r.tab;
  document.body.dataset.tab = S.tab; // lets desktop CSS re-grid per tab
  const title = routeTitle(r);
  const ttl = $('#ttl');
  if (ttl && ttl.textContent !== title) ttl.textContent = title;
  document.title = `${title} \u2014 AGROTRADE`;
  const isRoot = r.sub.length === 0 && r.tab !== 'admin';
  const fromOtherTab = !!S.prevHash && S.prevHash !== location.hash && tabRootOf(S.prevHash) !== r.tab;
  $('#nav-back').classList.toggle('hidden', isRoot && !fromOtherTab);
  document.querySelectorAll('.tab').forEach((b) => {
    if (b.dataset.tab === S.tab) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  tickStatusClock();
}

function tickStatusClock() {
  const el = $('#sb-clock');
  if (el) el.textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}
setInterval(tickStatusClock, 30000);

/* ================= THEME — Auto / Light / Dark, chosen in the app ================= */

const THEME_KEY = 'agro_theme';

function themePref() {
  try { return localStorage.getItem(THEME_KEY) || 'auto'; } catch (_) { return 'auto'; }
}

function isLightTheme() {
  const pref = themePref();
  if (pref === 'light') return true;
  if (pref === 'dark') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

function applyTheme() {
  document.documentElement.dataset.theme = isLightTheme() ? 'light' : 'dark';
  const meta = $('#meta-theme');
  if (meta) meta.setAttribute('content', isLightTheme() ? '#f4f6f8' : '#08080b');
}

function setThemePref(pref) {
  try { localStorage.setItem(THEME_KEY, pref); } catch (_) {}
  applyTheme();
  if (!$('#main-screen').classList.contains('hidden')) renderTab(currentRoute().tab, true);
}

if (window.matchMedia) {
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (themePref() !== 'auto') return;
      applyTheme();
      if (!$('#main-screen').classList.contains('hidden')) renderTab(currentRoute().tab, true);
    });
  } catch (_) {}
}

window.addEventListener('hashchange', () => {
  if ($('#main-screen').classList.contains('hidden')) return;
  renderTab(currentRoute().tab, false);
});

function renderTab(tab, isUpdate = false) {
  if (location.hash !== S.curHash) {
    if (!S.tabNav) S.prevHash = S.curHash || S.prevHash || null;
    S.tabNav = false;
    S.curHash = location.hash;
  }
  const r = currentRoute();
  if (S.user?.role === 'admin' && ['home', 'markets', 'trade', 'wallet', 'earn'].includes(r.tab)) return setTab('admin');
  if (tab && tab !== r.tab && tab !== 'settings') return setTab(tab);
  syncStateFromRoute(r);
  updateChrome(r);
  const el = $('#view');
  const scroll = el.scrollTop;
  let view;
  if (r.tab === 'markets' && r.sub[0] === 'leaderboard') view = viewLeaderboard;
  else if (r.tab === 'markets' && r.sub[0] === 'alerts') view = viewAlerts;
  else if (r.tab === 'trade' && r.sub[0] === 'swap') view = viewSwap;
  else if (r.tab === 'trade') view = viewTrade;
  else if (r.tab === 'wallet') view = viewWallet;
  else if (r.tab === 'earn') view = viewEarn;
  else if (r.tab === 'admin') view = viewAdmin;
  else if (r.tab === 'account' || r.tab === 'settings') view = viewSettings;
  else if (r.tab === 'home') view = viewHome;
  else if (r.tab === 'more') view = viewMore;
  else view = viewMarkets;
  view(el, isUpdate);
  el.scrollTop = isUpdate ? scroll : 0;
}

/* ================= HOME (demo overview) ================= */

const HOME_CARD_COLORS = {
  'MAIZE-BEANS': { color: '#34d399', gs: 'rgba(52, 211, 153, 0.18)', cls: 'gcx-maize' },
  'COFFEE-RICE': { color: '#f59e0b', gs: 'rgba(245, 158, 11, 0.18)', cls: 'gcx-coffee' },
  'SOYBEANS-RICE': { color: '#5b8cff', gs: 'rgba(91, 140, 255, 0.18)', cls: 'gcx-soy' },
};
const HOME_WALLET_THEME = { color: '#e879f9', gs: 'rgba(232, 121, 249, 0.18)', cls: 'gcx-wallet' };
const HOME_ICONS = { MAIZE: '\u{1F33D}', COFFEE: '\u2615', SOYBEANS: '\u{1FAB8}', BEANS: '\u{1FAB8}', RICE: '\u{1F35A}', WHEAT: '\u{1F33E}' };
let HOME_TICK = null;

function homePositions() {
  return S.practice ? (S.user?.paper?.positions || []) : (S.user?.positions || []);
}

function homeTotals() {
  let pnl = 0, margin = 0;
  for (const p of homePositions()) {
    const m = S.markets.find((x) => x.id === p.pair);
    const px = m ? m.priceUgx : p.entryUgx;
    pnl += p.side === 'long' ? p.qtyBase * (px - p.entryUgx) : p.qtyBase * (p.entryUgx - px);
    margin += p.margin || 0;
  }
  const balance = S.user?.demo ? (S.user?.paper?.balance || 0) : (S.user?.balance || 0);
  return { balance, margin, pnl, equity: balance + margin + pnl, count: homePositions().length };
}

function homeCards() {
  const wallet = {
    id: 'wallet', name: 'Wallet cash', icon: '\u25C8', pair: null,
    ...HOME_WALLET_THEME,
    main: () => money(homeTotals().balance),
    sub: () => S.hideBalance ? 'hidden' : fmtUgx(homeTotals().balance),
    rows: () => {
      const t = homeTotals();
      return [
        { left: 'Available cash', sub: 'Connected wallet', right: money(t.balance), rsub: S.user?.demo ? 'practice money' : 'instant' },
        { left: 'In open trades', sub: `${t.count} position${t.count === 1 ? '' : 's'}`, right: money(t.margin), rsub: 'isolated margin' },
      ];
    },
  };
  const markets = S.markets.slice(0, 3).map((m) => {
    const theme = HOME_CARD_COLORS[m.id] || { color: '#34d399', gs: 'rgba(52, 211, 153, 0.18)', cls: 'gcx-maize' };
    return {
      id: m.id, name: m.id, icon: HOME_ICONS[m.base] || '\u{1F4C8}', pair: m.id, ...theme,
      main: () => money(m.priceUgx),
      sub: () => `${moneyNum(m.priceUgx)} / unit`,
      rows: () => {
        const mine = homePositions().filter((p) => p.pair === m.id);
        const exposure = mine.reduce((a, p) => a + (p.margin || 0), 0);
        const up = (m.change24h || 0) >= 0;
        return [
          { left: `${m.base} / ${m.quote}`, sub: 'Cash-settled pair', right: money(m.priceUgx), rsub: `${up ? '+' : ''}${(m.change24h || 0).toFixed(2)}% 24h` },
          { left: 'Your exposure', sub: mine.length ? `${mine[0].side === 'long' ? 'Long' : 'Short'} \u00B7 isolated` : 'No open position', right: money(exposure), rsub: mine.length ? 'Active' : 'Tap to trade' },
        ];
      },
    };
  });
  return [markets[0], wallet, ...markets.slice(1)].filter(Boolean);
}

function homeStop() {
  if (HOME_TICK) { clearInterval(HOME_TICK); HOME_TICK = null; }
}

function homeDrawRing(canvas, cards, activeIdx, state) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height, cx = W / 2, cy = H / 2;
  ctx.clearRect(0, 0, W, H);
  if (!state.dots) {
    state.dots = [];
    [{ r: 78, count: 44, size: 1.5 }, { r: 90, count: 54, size: 1.7 }, { r: 102, count: 64, size: 1.9 }, { r: 114, count: 72, size: 1.5 }].forEach((ring, ri) => {
      for (let i = 0; i < ring.count; i++) {
        const baseAngle = (i / ring.count) * Math.PI * 2 - Math.PI / 2;
        state.dots.push({
          angle: baseAngle + Math.cos(i * 5.7 + ri * 2.2) * 0.025,
          r: ring.r + Math.sin(i * 7.3 + ri * 3.1) * 3.2,
          size: ring.size + Math.sin(i * 3.3) * 0.35,
          phase: i * 0.4 + ri,
        });
      }
    });
  }
  const total = cards.reduce((a, c) => a + 1, 0);
  const bounds = cards.map((c, i) => ({ start: i / total, end: (i + 1) / total, color: c.color }));
  const active = bounds[Math.min(activeIdx, bounds.length - 1)];
  const light = isLightTheme();
  state.pulse = (state.pulse || 0) + 0.045;
  state.spin = (state.spin || 0) + 0.0065;
  for (let i = 0; i < state.dots.length; i++) {
    const d = state.dots[i];
    const a = d.angle + state.spin * (i % 4 === 0 ? -0.55 : 1);
    const norm = ((a + Math.PI / 2) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2) / (Math.PI * 2);
    const inActive = norm >= active.start && norm < active.end;
    const breath = 0.85 + 0.15 * Math.sin(state.pulse + d.phase);
    const rNow = d.r + Math.sin(state.pulse * 0.65 + d.phase) * 2.2;
    const x = cx + Math.cos(a) * (rNow * 2);
    const y = cy + Math.sin(a) * (rNow * 2);
    if (inActive) {
      ctx.beginPath(); ctx.arc(x, y, d.size * 3.2 * breath, 0, Math.PI * 2);
      ctx.fillStyle = active.color + '44'; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, d.size * 2.0 * breath, 0, Math.PI * 2);
      ctx.fillStyle = light ? '#0f172a' : '#ffffff'; ctx.shadowColor = active.color; ctx.shadowBlur = 14; ctx.fill(); ctx.shadowBlur = 0;
    } else {
      ctx.beginPath(); ctx.arc(x, y, d.size * 1.4, 0, Math.PI * 2);
      ctx.fillStyle = light ? `rgba(15,23,42,${0.26 + 0.1 * breath})` : `rgba(255,255,255,${0.22 + 0.08 * breath})`; ctx.fill();
    }
  }
}

function viewHome(el, isUpdate) {
  homeStop();
  if (!isUpdate || el.dataset.hview !== '1') {
    el.dataset.hview = '1';
    delete el.dataset.hactive;
    const closed = S.paused || (S.marketHours && S.marketHours.open === false);
    const monthName = new Date().toLocaleString('en-US', { month: 'long' });
    el.innerHTML = `
      <div class="home-wrap">
        <div class="home-top">
          <div class="home-brand">
            <img class="home-logo" src="/icon-512.png" alt="" />
            <div class="home-brand-txt"><b>AGROTRADE</b><small>${esc(monthName)}</small></div>
          </div>
          <div class="home-top-r">
            <span class="home-open glass-chip${closed ? ' closed' : ''}"><i class="pulse-dot" aria-hidden="true"></i>${closed ? 'Market Closed' : 'Market Open'}</span>
            <span class="home-cur glass-chip mono">${esc(cur())} \u25BE</span>
          </div>
        </div>
        <div class="home-ring-wrap">
          <canvas id="dot-ring" width="488" height="488" aria-label="Portfolio allocation ring"></canvas>
          <div class="home-ring-center">
            <div id="ring-main" class="mono">\u2013</div>
            <div id="ring-sub" class="mono">Portfolio equity</div>
            <div id="ring-pct" class="mono">\u2013</div>
          </div>
        </div>
        <div class="glow-carousel" id="glow-carousel"></div>
        <div class="glow-dots" id="glow-dots"></div>
        <div class="home-breakdown" id="home-breakdown"></div>
      </div>`;
    let scrollTimer = null;
    $('#glow-carousel').addEventListener('scroll', () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const track = $('#glow-carousel');
        if (!track) return;
        const center = track.scrollLeft + track.clientWidth / 2;
        let best = 0, dist = Infinity;
        track.querySelectorAll('[data-gc]').forEach((b) => {
          const d = Math.abs(b.offsetLeft + b.clientWidth / 2 - center);
          if (d < dist) { dist = d; best = Number(b.dataset.gc); }
        });
        if (best !== Number(el.dataset.hactive || 0)) homeSetActive(el, best, false);
      }, 70);
    });
  }
  if (!el.dataset.hactive) el.dataset.hactive = '1';
  const ringState = el._ringState || (el._ringState = {});
  const ring = $('#dot-ring');

  const renderCarousel = () => {
    const cs = homeCards();
    const a = Math.min(Number(el.dataset.hactive), cs.length - 1);
    el.dataset.hactive = String(a);
    setHtml($('#glow-carousel'), cs.map((card, i) => `
      <button class="glow-card ${card.cls}${i === a ? ' active' : ''}" data-gc="${i}">
        <span class="gc-glow"></span><span class="gc-sheen"></span>
        <span class="gc-head"><b class="gc-ic">${card.icon}</b>${esc(card.name)}</span>
        <span class="gc-main mono">${card.main()}</span>
        <span class="gc-sub mono">${esc(card.sub())}</span>
      </button>`).join(''));
    setHtml($('#glow-dots'), cs.map((_, i) => `<button data-gd="${i}" class="${i === a ? 'on' : ''}" aria-label="Card ${i + 1}"></button>`).join(''));
    $('#glow-carousel').querySelectorAll('[data-gc]').forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.gc);
        const card = homeCards()[idx];
        if (idx === Number(el.dataset.hactive) && card.pair) return go(`#/trade/${card.pair}`);
        homeSetActive(el, idx, true);
      };
    });
    $('#glow-dots').querySelectorAll('[data-gd]').forEach((b) => { b.onclick = () => homeSetActive(el, Number(b.dataset.gd), true); });
  };

  const paintBreakdown = () => {
    const cs = homeCards();
    const a = Math.min(Number(el.dataset.hactive), cs.length - 1);
    const c = cs[a];
    const t = homeTotals();
    const rm = $('#ring-main'), rs = $('#ring-sub'), rp = $('#ring-pct');
    if (rm) rm.textContent = money(t.equity);
    if (rs) rs.textContent = c.name;
    if (rp) {
      const up = t.pnl >= 0;
      rp.textContent = `${up ? '+' : '-'}${money(Math.abs(t.pnl))} PnL`;
      const light = isLightTheme();
      rp.style.color = up ? (light ? '#047857' : '#6ee7b7') : (light ? '#b91c1c' : '#fca5a5');
    }
    document.documentElement.style.setProperty('--active-glow', c.color);
    document.documentElement.style.setProperty('--active-glow-soft', c.gs);
    const bd = $('#home-breakdown');
    if (bd) {
      bd.className = `home-breakdown ${c.cls}`;
      setHtml(bd, c.rows().map((r) => `
        <div class="bd-row">
          <span class="bd-l"><b>${esc(r.left)}</b><small>${esc(r.sub)}</small></span>
          <span class="bd-r"><b class="mono">${esc(r.right)}</b><small>${esc(r.rsub)}</small></span>
        </div>`).join(''));
    }
    homeDrawRing(ring, cs, a, ringState);
  };

  function homeSetActive(box, idx, scroll) {
    const cs = homeCards();
    box.dataset.hactive = String(Math.min(idx, cs.length - 1));
    document.querySelectorAll('#glow-carousel .glow-card').forEach((n, i) => n.classList.toggle('active', i === idx));
    document.querySelectorAll('#glow-dots [data-gd]').forEach((n, i) => n.classList.toggle('on', i === idx));
    paintBreakdown();
    if (scroll) {
      const target = $('#glow-carousel')?.querySelector(`[data-gc="${idx}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }

  renderCarousel();
  paintBreakdown();
  const raf = () => {
    if (!$('#dot-ring') || S.tab !== 'home') return;
    const cs = homeCards();
    homeDrawRing($('#dot-ring'), cs, Math.min(Number(el.dataset.hactive), cs.length - 1), ringState);
    requestAnimationFrame(raf);
  };
  requestAnimationFrame(raf);
  HOME_TICK = setInterval(() => { if (S.tab === 'home' && $('#dot-ring')) paintBreakdown(); else homeStop(); }, 2500);
}

/* ================= MORE (demo hub) ================= */

function viewMore(el, isUpdate) {
  if (isUpdate && el.dataset.mview === 'hub') return;
  el.dataset.mview = 'hub';
  el.dataset.tabMatch = '1';
  const admin = S.user?.role === 'admin';
  const row = (icon, label, sub, route) => `
    <button class="more-row" data-go="${route}">
      <span class="more-ic">${ic(icon, 20)}</span>
      <span class="more-txt"><b>${esc(label)}</b><small>${esc(sub)}</small></span>
      <span class="more-arrow">\u203A</span>
    </button>`;
  el.innerHTML = `
    <div class="more-wrap">
      <div class="more-hero card">
        <div class="logo logo-row"><img class="logo-ic" src="/icon-512.png" alt="" />AGROTRADE</div>
        <p class="sub">Trade crop prices. No delivery.</p>
        <div class="more-stats">
          <div><b class="mono">${homePositions().length}</b><small>open positions</small></div>
          <div><b class="mono">${S.markets.length}</b><small>markets</small></div>
          <div><b class="mono">${S.user?.demo ? 'Demo' : (S.user?.kycStatus === 'approved' ? 'Verified' : 'Basic')}</b><small>account tier</small></div>
        </div>
      </div>
      <div class="more-sec-h">Appearance</div>
      <div class="more-list card">
        <div class="theme-seg" id="theme-seg" role="group" aria-label="App theme">
          <button data-th="auto" class="${themePref() === 'auto' ? 'on' : ''}">Auto (phone)</button>
          <button data-th="light" class="${themePref() === 'light' ? 'on' : ''}">Light</button>
          <button data-th="dark" class="${themePref() === 'dark' ? 'on' : ''}">Dark</button>
        </div>
      </div>
      ${admin ? `
      <div class="more-sec-h">Oversight</div>
      <div class="more-list card">${row('shield', 'Watchtower', 'Admin oversight console', '#/admin')}</div>
      ` : `
      <div class="more-sec-h">Trade</div>
      <div class="more-list card">
        ${row('chart', 'Markets', 'Prices, movers and watchlist', '#/markets')}
        ${row('swap', 'Swap', 'Instant commodity swap', '#/trade/swap')}
      </div>
      <div class="more-sec-h">Earn</div>
      <div class="more-list card">
        ${row('drop', 'Liquidity pools', 'Earn from trading fees', '#/earn/liquidity')}
        ${row('shield', 'Price protection', 'Insure your harvest income', '#/earn/protect')}
      </div>
      <div class="more-sec-h">Discover</div>
      <div class="more-list card">
        ${row('chat', 'Trading community', 'Chat with other traders', '#/account/community')}
        ${row('trophy', 'Top traders', 'Monthly leaderboard', '#/markets/leaderboard')}
        ${row('bell', 'Price alerts', 'Your alert rules', '#/markets/alerts')}
      </div>
      `}
      <div class="more-sec-h">Account</div>
      <div class="more-list card">
        ${row('user', 'Account & security', S.user?.username ? `@${S.user.username}` : 'Profile, KYC, settings', '#/account')}
      </div>
    </div>`;
  el.querySelectorAll('[data-go]').forEach((b) => { b.onclick = () => go(b.dataset.go); });
  el.querySelectorAll('#theme-seg [data-th]').forEach((b) => { b.onclick = () => setThemePref(b.dataset.th); });
}

/* ================= MARKETS ================= */

function spark(m, w = 88, h = 26) {
  const pts = (m.sparkline || []).filter((v) => Number.isFinite(v));
  if (pts.length < 2) return '';
  const lo = Math.min(...pts), hi = Math.max(...pts);
  const range = hi - lo || 1;
  const step = w / (pts.length - 1);
  const d = pts.map((v, i2) => `${(i2 * step).toFixed(1)},${(h - 2 - ((v - lo) / range) * (h - 4)).toFixed(1)}`).join(' ');
  const up = pts[pts.length - 1] >= pts[0];
  return `<svg class="spark${up ? '' : ' dn'}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${d}" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>`;
}

function flash(el, dir) {
  if (!el || !dir) return;
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  el.classList.remove('fu', 'fd');
  void el.offsetWidth;
  el.classList.add(dir);
}

function pillHtml(m) {
  const up = (m.change24h || 0) >= 0;
  return `<span class="pill ${up ? 'up' : 'dn'}" data-chg>${ic(up ? 'trend-up' : 'trend-down', 11)} ${up ? '+' : ''}${(m.change24h || 0).toFixed(2)}%</span>`;
}

function updateMrow(row, m) {
  if (!row) return;
  const priceEl = row.querySelector('.pr b');
  if (priceEl && priceEl.textContent !== fmt(m.priceUgx)) {
    priceEl.textContent = fmt(m.priceUgx);
    if (m._flash) { flash(priceEl, m._flash); m._flash = null; }
  }
  const pill = row.querySelector('[data-chg]');
  if (pill) {
    const up = (m.change24h || 0) >= 0;
    const txt = `${up ? '+' : ''}${(m.change24h || 0).toFixed(2)}%`;
    if (pill.dataset.txt !== txt) {
      pill.dataset.txt = txt;
      setHtml(pill, `${ic(up ? 'trend-up' : 'trend-down', 11)} ${txt}`);
    }
    pill.classList.toggle('up', up);
    pill.classList.toggle('dn', !up);
  }
  const sp = row.querySelector('.spk');
  if (sp) setHtml(sp, spark(m));
}

function updateMoversDom() {
  const mv = $('#movers-strip');
  if (!mv) return;
  const top = [...S.markets].sort((a, b) => Math.abs(b.change24h || 0) - Math.abs(a.change24h || 0)).slice(0, 4);
  const sig = top.map((m) => m.id).join(',');
  if (mv.dataset.rows !== sig) {
    mv.dataset.rows = sig;
    mv.innerHTML = top.map((m) => `
      <div class="mover" data-pair="${m.id}">
        <div class="mv-name">${m.base} / ${m.quote}</div>
        <div class="mv-price"></div>
        <div class="mv-spark"></div>
        <span class="pill up" data-chg></span>
      </div>`).join('');
    mv.querySelectorAll('[data-pair]').forEach((row) => {
      row.onclick = () => { S.selectedPair = row.dataset.pair; localStorage.setItem('agro_pair', S.selectedPair); go('#/trade/' + row.dataset.pair); };
    });
  }
  top.forEach((m) => {
    const row = mv.querySelector(`[data-pair="${m.id}"]`);
    if (!row) return;
    const p = row.querySelector('.mv-price');
    if (p && p.textContent !== fmt(m.priceUgx)) {
      p.textContent = fmt(m.priceUgx);
      if (m._flash) { flash(p, m._flash); m._flash = null; }
    }
    const pill = row.querySelector('[data-chg]');
    if (pill) {
      const up = (m.change24h || 0) >= 0;
      const txt = `${up ? '+' : ''}${(m.change24h || 0).toFixed(2)}%`;
      if (pill.dataset.txt !== txt) { pill.dataset.txt = txt; setHtml(pill, `${ic(up ? 'trend-up' : 'trend-down', 11)} ${txt}`); }
      pill.classList.toggle('up', up);
      pill.classList.toggle('dn', !up);
    }
    const sp = row.querySelector('.mv-spark');
    if (sp) setHtml(sp, spark(m, 120, 30));
  });
}

function updateMarketsDom() {
  const list = $('#market-list');
  if (!list) return;
  const q = (S.mkQ || '').toLowerCase();
  const f = S.mkF || 'all';
  const shown = S.markets.filter((m) => (f === 'all' || (f === 'up' ? m.change24h >= 0 : m.change24h < 0)) && m.id.toLowerCase().includes(q));
  for (const m of shown) updateMrow(list.querySelector(`[data-pair="${m.id}"]`), m);
  updateMoversDom();
}

function viewMarkets(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.mview !== 'root') {
    el.dataset.tabMatch = '1';
    el.dataset.mview = 'root';
    const refCard = S.user?.role === 'admin'
      ? '<div class="card"><h3>Commodity reference prices</h3><div id="commodity-list" class="muted"></div></div>'
      : '';
    el.innerHTML = `
      <input class="search" id="mk-search" autocomplete="off" placeholder="Search markets\u2026" />
      <div class="chips" id="mk-filter">
        <button class="chip2 on" data-mf="all">All</button>
        <button class="chip2" data-mf="up">Gainers</button>
        <button class="chip2" data-mf="dn">Losers</button>
      </div>
      <div class="h2">Top movers \u2014 24h</div>
      <div class="movers" id="movers-strip">${S.markets.length ? '' : '<div class="sk u1" ></div><div class="sk u1" ></div><div class="sk u1" ></div>'}</div>
      <div class="h2">Watchlist</div>
      <div class="sec" id="market-list">${S.markets.length ? '' : '<div class="sk"></div><div class="sk"></div><div class="sk"></div><div class="sk"></div><div class="sk"></div>'}</div>
      <div class="chips u2" >
        <button class="chip2" data-mk-nav="#/markets/leaderboard">${ic('trophy', 14)} Top traders</button>
        <button class="chip2" data-mk-nav="#/markets/alerts">${ic('bell', 14)} My price alerts</button>
      </div>
      ${refCard}`;
    el.querySelectorAll('[data-mk-nav]').forEach((b) => { b.onclick = () => go(b.dataset.mkNav); });
    el.dataset.tabMatch = '1';
  }
  const list = $('#market-list');
  if (list && S.markets.length) {
    const q = (S.mkQ || '').toLowerCase();
    const f = S.mkF || 'all';
    const shown = S.markets.filter((m) => (f === 'all' || (f === 'up' ? m.change24h >= 0 : m.change24h < 0)) && m.id.toLowerCase().includes(q));
    const sig = shown.map((m) => m.id).join(',');
    if (list.dataset.rows !== sig) {
      list.dataset.rows = sig;
      list.innerHTML = shown.length ? shown.map((m) => `
      <button class="mrow" data-pair="${m.id}">
        ${cropIcon(m.base)}
        <div class="g">
          <b>${m.base} / ${m.quote}</b>
          <span class="spk"></span>
        </div>
        <div class="pr">
          <b></b>
          ${pillHtml(m)}
        </div>
      </button>`).join('') : '<div class="empty">No market matches your search</div>';
      list.querySelectorAll('.mrow[data-pair]').forEach((row) => {
        row.onclick = () => { S.selectedPair = row.dataset.pair; localStorage.setItem('agro_pair', S.selectedPair); go('#/trade/' + row.dataset.pair); };
      });
    }
    shown.forEach((m) => updateMrow(list.querySelector(`[data-pair="${m.id}"]`), m));
  }
  const mkSearch = $('#mk-search');
  if (mkSearch && !mkSearch.dataset.wired) {
    mkSearch.dataset.wired = '1';
    mkSearch.oninput = () => { S.mkQ = mkSearch.value; renderTab('markets', true); };
  }
  const mkFilter = $('#mk-filter');
  if (mkFilter && !mkFilter.dataset.wired) {
    mkFilter.dataset.wired = '1';
    mkFilter.querySelectorAll('[data-mf]').forEach((b) => {
      b.onclick = () => {
        S.mkF = b.dataset.mf;
        mkFilter.querySelectorAll('[data-mf]').forEach((x) => x.classList.toggle('on', x === b));
        renderTab('markets', true);
      };
    });
  }
  updateMoversDom();
  const cl = $('#commodity-list');
  if (cl) setHtml(cl, S.commodities.map((c) => `<span class="chip">${c.name}: <b class="green">${fmt(c.ugx)}</b> UGX/unit</span>`).join(''));
}

function viewLeaderboard(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.mview !== 'lb') {
    el.dataset.tabMatch = '1';
    el.dataset.mview = 'lb';
    el.innerHTML = '<div class="sec" id="leader-list"><div class="sk"></div><div class="sk"></div><div class="sk"></div></div><p class="muted u3" >Ranked by total profit across closed trades.</p>';
  }
  const lb = $('#leader-list');
  if (lb && Date.now() - (S._lbAt || 0) > 10000) {
    S._lbAt = Date.now();
    api('leaderboard').then((r) => {
      if (!$('#leader-list')) return;
      setHtml(lb, r.leaders.length
        ? r.leaders.map((l, i) => `<div class="arow"><div class="g"><b><span class="rank${i === 0 ? ' rank-gold' : ''}">${i + 1}</span> ${esc(l.username)}</b></div><span class="${l.pnlTotalUgx >= 0 ? 'green' : 'red'}">${l.pnlTotalUgx >= 0 ? '+' : ''}${fmt(l.pnlTotalUgx)} UGX <small class="muted">${l.winRatePct}% win</small></span></div>`).join('')
        : '<div class="empty">No closed trades yet \u2014 be the first on the board</div>');
    }).catch(() => {});
  }
}

function viewAlerts(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.mview !== 'al') {
    el.dataset.tabMatch = '1';
    el.dataset.mview = 'al';
    el.innerHTML = `
      <div class="sec" id="alerts-sec">
        <div class="arow u4" ><div class="g"><b>My price alerts</b><small>We notify you here when a price crosses your level.</small></div></div>
        <div id="alerts-list"></div>
      </div>
      <p class="muted u3" >To add an alert, open a market on the Markets tab and tap the ${ic('bell', 12)} button.</p>`;
  }
  const al = $('#alerts-list');
  if (al) {
    const mine = (S.myAlerts || []);
    if (!mine.length) setHtml(al, '<div class="empty">No alerts yet</div>');
    else {
      setHtml(al, mine.map((a) => `
      <div class="arow">
        <div class="g"><b>${esc(a.pair)} ${a.direction === 'above' ? '\u2265' : '\u2264'} ${fmt(a.priceUgx)} UGX</b><small>${a.status}</small></div>
        <span class="badge ${a.status}">${a.status}</span>
        <button class="btn sm ghost" data-del-alert="${a.id}">${ic('x', 12)}</button>
      </div>`).join(''));
      al.querySelectorAll('[data-del-alert]').forEach((b) => {
        b.onclick = async () => {
          try { await api(`alerts/${b.dataset.delAlert}`, 'DELETE'); refreshMe(); renderTab('markets', true); }
          catch (e) { toast(e.message, true); }
        };
      });
    }
  }
}

/* ================= TRADE ================= */

function viewTrade(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.tview !== 'trade') {
    el.dataset.tabMatch = '1';
    el.dataset.tview = 'trade';
    el.innerHTML = `
      <div class="trade-wrap">
      <div class="trade-main">
      <section class="tr-head">
        <div class="pairbar" id="pairbar" role="tablist" aria-label="Markets"></div>
        <div class="tr-price">
          <div class="tr-price-top">
            <span class="tr-lbl">Pair price <button class="info-btn" data-info="price" aria-label="About this price">${ic('info', 14)}</button></span>
            <span class="tr-quick">
              <button id="btn-trade-alert" class="icon-chip" aria-label="Set a price alert">${ic('bell', 17)}</button>
              <button id="btn-go-swap" class="icon-chip wide">${ic('swap', 16)} Swap</button>
            </span>
          </div>
          <div class="tr-price-row"><span id="trade-price" class="tr-px">\u2013</span><span class="tr-cur">UGX</span></div>
          <div class="tr-chg-row"><span id="trade-chg"></span><span id="trade-meta" class="meta-chips"></span></div>
        </div>
      </section>
      <div class="card chart-card" id="chart-card">
        <div class="chart-bar">
          <span class="chart-name" id="chart-name"></span>
          <span class="chart-btns">
            <button class="icon-chip sq" id="btn-ctype" aria-label="Switch candles / line">${ic('candles', 18)}</button>
            <button class="icon-chip sq" id="btn-ind-menu" aria-label="Indicators">${ic('sliders', 18)}</button>
            <button class="icon-chip sq" id="btn-full" aria-label="Full screen chart">${ic('expand', 18)}</button>
          </span>
        </div>
        <canvas id="main-chart" class="chart" width="900" height="360"></canvas>
        <div class="tf-row" id="tf-seg">
          <button data-tf="1m">1m</button><button data-tf="5m">5m</button><button data-tf="15m">15m</button><button data-tf="1H">1H</button><button data-tf="4H">4H</button><button data-tf="1D">1D</button>
          <button class="tf-reset hidden" id="btn-ch-reset" aria-label="Reset zoom">${ic('refresh', 14)}</button>
        </div>
        <div class="muted chart-cap" id="chart-caption"></div>
      </div>
      <div class="stats24" id="stats24"></div>
      <div class="card ref-card" id="ref-card"></div>
      <div class="card pos-card-wrap"><div class="row"><h3 id="pos-list-title">Open positions</h3><span class="muted u11" id="pos-range"></span></div><div id="pos-list"></div></div>
      <div class="card"><h3>Pending orders</h3><div id="order-list"></div></div>
      </div>
      <div class="trade-side">
      <div class="card tk-card" id="ticket-card">
        <div class="seg-pill" id="tk-ot"><button data-ot="market">Market</button><button data-ot="limit">Limit</button></div>
        <div class="tk-row"><span class="tk-l"><span id="tk-lots-label">Amount (lots)</span><button class="info-btn" data-info="lots" aria-label="About lots">${ic('info', 14)}</button></span>
          <span class="stp"><button type="button" data-stp="tk-lots" data-d="-1" aria-label="Decrease">\u2212</button><input id="tk-lots" type="number" inputmode="decimal" min="0" step="any" placeholder="10" /><button type="button" data-stp="tk-lots" data-d="1" aria-label="Increase">+</button></span></div>
        <div class="muted tk-hint" id="tk-amt-hint"></div>
        <div class="tk-row hidden" id="tk-limit-field"><span class="tk-l">Limit price (UGX)</span>
          <span class="stp"><button type="button" data-stp="tk-limit" data-d="-1" aria-label="Decrease">\u2212</button><input id="tk-limit" type="number" step="any" inputmode="decimal" /><button type="button" data-stp="tk-limit" data-d="1" aria-label="Increase">+</button></span></div>
        <div class="tk-row"><span class="tk-l">Leverage<button class="info-btn" data-info="lev" aria-label="About leverage">${ic('info', 14)}</button></span><div class="lev-seg" id="tk-lev"></div></div>
        <div class="tk-row"><span class="tk-l">Stop loss (UGX)<button class="info-btn" data-info="sl" aria-label="About stop loss">${ic('info', 14)}</button></span>
          <span class="stp"><button type="button" data-stp="tk-sl" data-d="-1" aria-label="Decrease">\u2212</button><input id="tk-sl" type="number" step="any" inputmode="decimal" placeholder="optional" /><button type="button" data-stp="tk-sl" data-d="1" aria-label="Increase">+</button></span></div>
        <div class="tk-row"><span class="tk-l">Take profit (UGX)<button class="info-btn" data-info="tp" aria-label="About take profit">${ic('info', 14)}</button></span>
          <span class="stp"><button type="button" data-stp="tk-tp" data-d="-1" aria-label="Decrease">\u2212</button><input id="tk-tp" type="number" step="any" inputmode="decimal" placeholder="optional" /><button type="button" data-stp="tk-tp" data-d="1" aria-label="Increase">+</button></span></div>
        <div class="tk-actions">
          <button id="tk-buy" class="tk-btn buy"><span class="tk-t">${ic('trend-up', 20)} BUY LONG</span><span class="tk-sub" id="tk-buy-sub"></span></button>
          <button id="tk-sell" class="tk-btn sell"><span class="tk-t">${ic('trend-down', 20)} SELL SHORT</span><span class="tk-sub" id="tk-sell-sub"></span></button>
        </div>
        <details class="tk-details"><summary>Order summary and risk</summary><div class="sum" id="tk-sum"></div></details>
        <p class="muted tk-note" id="tk-note">When the market is strongly one-sided, the platform's market maker can adjust its quote by up to 2.5% to manage its risk, which can move the price against open positions. <a class="link" href="#/account/prices">How prices work</a></p>
      </div>
      <div class="card" id="ob-card">
        <div class="row">
          <h3>Market order book</h3>
          <div class="seg-mini" id="ob-tab"><button data-ob="book" class="active">Book</button><button data-ob="trades">My trades</button></div>
        </div>
        <div id="ob-book"><div class="empty">Loading\u2026</div></div>
        <div id="ob-trades" class="hidden"></div>
        <p class="muted u13" id="ob-hint">The platform quotes every level \u2014 tap any row to fill the ticket, or the middle price for a market order.</p>
      </div>
      </div>
      `;

    // ---- pair bar ----
    $('#pairbar').onclick = (e) => {
      const b = e.target.closest('[data-pair]');
      if (!b || b.dataset.pair === S.selectedPair) return;
      S.selectedPair = b.dataset.pair; localStorage.setItem('agro_pair', S.selectedPair);
      go('#/trade/' + S.selectedPair);
    };
    $('#btn-go-swap').onclick = () => go('#/trade/swap');
    $('#btn-trade-alert').onclick = createAlertForPair;

    // ---- info bubbles ----
    const INFO = {
      price: 'The price of one lot (one unit of the base commodity) in UGX, quoted by the platform.',
      lots: '1 lot = 1 unit of the base commodity. Position size = lots \u00d7 price.',
      lev: 'Leverage multiplies your position and your risk. Higher leverage means faster liquidation.',
      sl: 'Closes the position automatically if the price moves against you to this level.',
      tp: 'Closes the position automatically to lock in profit at this level.',
    };
    const infoClick = (e) => {
      const ib = e.target.closest('.info-btn');
      if (ib && INFO[ib.dataset.info]) toast(INFO[ib.dataset.info]);
    };
    $('.tr-head').addEventListener('click', infoClick);
    $('#ticket-card').addEventListener('click', infoClick);

    // ---- chart controls ----
    const syncChartUi = () => {
      $('#tf-seg').querySelectorAll('button[data-tf]').forEach((b) => b.classList.toggle('active', b.dataset.tf === (TF_DEFS[S.chartTf] ? S.chartTf : '15m')));
      const bt = $('#btn-ctype'); bt.innerHTML = ic(S.chartType === 'line' ? 'line' : 'candles', 18); bt.classList.toggle('on', S.chartType === 'line');
      $('#btn-ind-menu').classList.toggle('on', !!S.chartInd || S.chartMA !== '0');
    };
    $('#tf-seg').querySelectorAll('button[data-tf]').forEach((b) => {
      b.onclick = () => { S.chartTf = b.dataset.tf; localStorage.setItem('agro_tf', S.chartTf); syncChartUi(); drawMainChart(); };
    });
    $('#btn-ctype').onclick = () => { S.chartType = S.chartType === 'line' ? 'candle' : 'line'; localStorage.setItem('agro_ctype', S.chartType); syncChartUi(); drawMainChart(); };
    $('#btn-ch-reset').onclick = () => { CV.vis = 0; CV.off = 0; CV.cross = null; drawMainChart(); };
    $('#btn-full').onclick = () => {
      const card = $('#chart-card'), on = !card.classList.contains('chart-full');
      card.classList.toggle('chart-full', on);
      document.body.classList.toggle('chart-fs', on);
      $('#btn-full').innerHTML = ic(on ? 'collapse' : 'expand', 18);
      setTimeout(drawMainChart, 30);
    };
    if (!window.__chartFsResize) { window.__chartFsResize = true; window.addEventListener('resize', () => { if ($('#chart-card')?.classList.contains('chart-full')) drawMainChart(); }); }
    $('#btn-ind-menu').onclick = () => {
      const row = (k, label, sub, on) => `<button class="ind-row ${on ? 'on' : ''}" data-ind="${k}"><span><b>${label}</b><small>${sub}</small></span><span class="ind-tick">${on ? ic('check', 18) : ''}</span></button>`;
      const draw = () => setHtml($('#ind-list'),
        row('ma', 'Moving averages', 'SMA(10) orange \u2022 SMA(30) blue', S.chartMA !== '0')
        + row('vol', 'Volume', 'Real traded value per candle', S.chartVol !== '0')
        + row('RSI', 'RSI (14)', 'Momentum, 30 / 70 bands', S.chartInd === 'RSI')
        + row('MACD', 'MACD (12, 26, 9)', 'Trend and momentum', S.chartInd === 'MACD'));
      openSheet(`<h2>Indicators</h2><div id="ind-list" class="ind-list"></div><button class="btn ghost u9" id="ind-done">Done</button>`);
      draw();
      $('#ind-done').onclick = closeSheet;
      $('#ind-list').onclick = (e) => {
        const b = e.target.closest('[data-ind]'); if (!b) return;
        const k = b.dataset.ind;
        if (k === 'ma') { S.chartMA = S.chartMA === '0' ? '1' : '0'; localStorage.setItem('agro_cma', S.chartMA); }
        else if (k === 'vol') { S.chartVol = S.chartVol === '0' ? '1' : '0'; localStorage.setItem('agro_cvol', S.chartVol); }
        else { S.chartInd = S.chartInd === k ? '' : k; localStorage.setItem('agro_ind', S.chartInd); }
        draw(); syncChartUi(); drawMainChart();
      };
    };
    syncChartUi();
    bindChartGestures($('#main-chart'));

    // ---- inline order ticket ----
    $('#tk-ot').querySelectorAll('button[data-ot]').forEach((b) => {
      b.onclick = () => { S.orderType = b.dataset.ot; syncTicketOt(); updateTicketDom(); };
    });
    for (const id of ['tk-lots', 'tk-limit', 'tk-sl', 'tk-tp']) $('#' + id).addEventListener('input', updateTicketDom);
    $('#ticket-card').addEventListener('click', (e) => {
      const sb = e.target.closest('[data-stp]');
      if (!sb) return;
      const m = S.markets.find((x) => x.id === S.selectedPair);
      const inp = $('#' + sb.dataset.stp), d = Number(sb.dataset.d);
      if (!inp || !m) return;
      const isLots = sb.dataset.stp === 'tk-lots';
      const step = isLots ? 1 : tickStep(m.priceUgx);
      let cur = Number(inp.value);
      if (!inp.value || !Number.isFinite(cur)) cur = isLots ? 0 : m.priceUgx;
      const next = Math.max(0, Math.round((cur + d * step) * 100) / 100);
      inp.value = String(next);
      inp.dispatchEvent(new Event('input'));
    });
    $('#tk-buy').onclick = () => submitTicket('long');
    $('#tk-sell').onclick = () => submitTicket('short');
    // ---- order book ----
    $('#ob-tab').querySelectorAll('button[data-ob]').forEach((b) => {
      b.onclick = () => {
        $('#ob-tab').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        const book = b.dataset.ob === 'book';
        $('#ob-book').classList.toggle('hidden', !book);
        $('#ob-trades').classList.toggle('hidden', book);
        $('#ob-hint').classList.toggle('hidden', !book);
        if (!book) renderMyTrades();
      };
    });
    $('#ob-book').onclick = (e) => {
      const row = e.target.closest('[data-price]');
      if (!row) return;
      const price = Number(row.dataset.price), lots = Number(row.dataset.lots);
      if (row.dataset.kind === 'mid') { S.orderType = 'market'; }
      else {
        S.orderType = 'limit';
        const inp = $('#tk-limit');
        if (inp) inp.value = String(price);
        if (lots) $('#tk-lots').value = String(lots);
      }
      syncTicketOt();
      updateTicketDom();
      toast(`Ticket filled: ${S.orderType === 'limit' ? 'limit ' + fmt(price, 2) + ' UGX' : 'market order'}${lots ? ' \u2022 ' + lots + ' lots' : ''}`);
    };
    syncTicketOt();
    renderTicketLev();
  }

  renderPairbar();

  updateTradeHeader();
  updatePosRange();
  updateTicketDom();
  updateOrderBookDom();
  drawMainChart();

  if (S.user?.demo) S.practice = true;

  const posList = $('#pos-list');
  if (posList) {
    const real = (S.user?.positions || []).slice().reverse();
    const paper = S.practice ? (S.user?.paper?.positions || []).slice().reverse() : [];
    const positions = S.practice ? paper : real;
    $('#pos-list-title').textContent = S.practice ? `Practice positions (${positions.length})` : `My positions (${positions.length})`;
    if (!positions.length) setHtml(posList, `<div class="empty">${S.practice ? 'No practice positions' : 'No open positions'}</div>`);
    else setHtml(posList, positions.map((p) => {
      const mm = S.markets.find((x) => x.id === p.pair);
      const priceUgx = mm ? mm.priceUgx : p.entryUgx;
      const pnl = p.side === 'long' ? p.qtyBase * (priceUgx - p.entryUgx) : p.qtyBase * (p.entryUgx - priceUgx);
      const pct = p.margin ? (pnl / p.margin) * 100 : 0;
      const isLong = p.side === 'long';
      return `
      <div class="pos-card ${isLong ? 'long' : 'short'}">
        <div class="pos-top">
          <span class="pos-pair"><b>${mm ? `${esc(mm.base)} / ${esc(mm.quote)}` : esc(p.pair)}</b> <span class="pos-badge ${isLong ? 'up' : 'dn'}">${isLong ? 'LONG' : 'SHORT'}</span></span>
          ${p.tag !== 'swap' ? `<button class="btn small ghost pos-close" data-close="${p.id}" data-paper="${p.tag === 'paper' ? 1 : 0}">Close</button>` : '<span class="muted u11">Swap</span>'}
        </div>
        <div class="pos-grid">
          <div><small>Size</small><b>${fmt(p.qtyBase, 2)} lots</b></div>
          <div><small>Entry</small><b>${fmt(p.entryUgx, 2)}</b></div>
          <div class="r"><small>P/L (UGX)</small><b class="${pnl >= 0 ? 'green' : 'red'}">${pnl >= 0 ? '+' : '\u2212'}${fmt(Math.abs(pnl), 2)}</b><em class="${pnl >= 0 ? 'green' : 'red'}">(${pnl >= 0 ? '+' : '\u2212'}${Math.abs(pct).toFixed(2)}%)</em></div>
        </div>
        <div class="pos-foot muted"><span>SL ${p.stopLoss ? fmt(p.stopLoss, 2) : '\u2013'}</span><span>TP ${p.takeProfit ? fmt(p.takeProfit, 2) : '\u2013'}</span></div>
      </div>`;
    }).join(''));
    posList.querySelectorAll('[data-close]').forEach((b) => {
      b.onclick = async () => {
        try {
          const r = b.dataset.paper === '1'
            ? await api(`paper/${b.dataset.close}/close`, 'POST')
            : await api(`positions/${b.dataset.close}/close`, 'POST');
          toast(`${b.dataset.paper === '1' ? 'Practice closed' : 'Closed'}. PnL ${r.result.pnl >= 0 ? '+' : ''}${b.dataset.paper === '1' ? fmt(r.result.pnl) + ' UGX (paper)' : money(r.result.pnl)}`);
          refreshMe();
        }
        catch (e) { toast(e.message, true); }
      };
    });
  }

  const ordList = $('#order-list');
  if (ordList) {
    const orders = (S.user?.pendingOrders || []).slice().reverse();
    if (!orders.length) setHtml(ordList, '<div class="empty">No pending orders</div>');
    else setHtml(ordList, orders.map((o) => `
      <div class="pos-row row">
        <span><b>${o.side === 'long' ? 'BUY' : 'SELL'}</b> limit @ ${fmt(o.triggerPriceUgx)} UGX \u2022 ${fmt(o.notionalUgx)} UGX ${o.leverage}x</span>
        <button class="btn small ghost" data-cancel="${o.id}">${ic('x')}</button>
      </div>`).join(''));
    ordList.querySelectorAll('[data-cancel]').forEach((b) => {
      b.onclick = async () => { try { await api(`orders/${b.dataset.cancel}`, 'DELETE'); refreshMe(); } catch (e) { toast(e.message, true); } };
    });
  }
}

function tickStep(price) {
  const raw = Math.max(1, price * 0.002);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * mag;
}

function renderPairbar() {
  const bar = $('#pairbar');
  if (!bar || !S.markets.length) return;
  const sig = S.markets.map((m) => m.id).join(',') + '|' + S.selectedPair;
  if (bar.dataset.sig === sig) return;
  bar.dataset.sig = sig;
  bar.innerHTML = S.markets.map((m) => `<button class="pair-chip ${m.id === S.selectedPair ? 'active' : ''}" data-pair="${esc(m.id)}" role="tab" aria-selected="${m.id === S.selectedPair}">
      <span class="pair">${cropIcon(m.base)}${cropIcon(m.quote)}</span>
      <span class="pc-name">${esc(m.base)} / ${esc(m.quote)}</span>
      ${m.id === S.selectedPair ? ic('chevron-down', 16) : ''}
    </button>`).join('');
  const act = bar.querySelector('.active');
  if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function renderRefCard(m) {
  const box = $('#ref-card');
  if (!box || !m.ref) return;
  const r = m.ref;
  const row = (k, v, cls = '') => `<div class="ref-row"><span>${k}</span><b class="${cls}">${v}</b></div>`;
  const b = r.base || {};
  const dev = r.fairUgx > 0 ? ((m.priceUgx / r.fairUgx - 1) * 100) : 0;
  const time = (t) => (t ? new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '\u2013');
  const rows = [
    b.usdPerKg ? row(`${esc(b.commodity)} world price`, `$${Number(b.usdPerKg).toFixed(3)} / kg <small class="muted">(${esc(b.symbol)})</small>`) : row(`${esc(b.commodity || m.base)} world price`, '<span class="muted">no world benchmark</span>'),
    b.worldUgxPerKg ? row('World price in UGX', `${fmt(b.worldUgxPerKg, 0)} UGX / kg`) : '',
    r.usdUgx ? row('USD / UGX', `${fmt(r.usdUgx, 2)} <small class="muted">${r.fxSource ? esc(r.fxSource) : ''}</small>`) : row('USD / UGX', '<span class="red">unavailable</span>'),
    row('AGROTRADE fair value (local)', `${fmt(r.fairUgx, 2)} UGX`),
    row('Quoted vs fair value', `${dev >= 0 ? '+' : '\u2212'}${Math.abs(dev).toFixed(2)}%`, Math.abs(dev) < 1 ? '' : (dev > 0 ? 'green' : 'red')),
  ].join('');
  setHtml(box, `<div class="row"><h3>World reference</h3><span class="mchip ${r.live ? 'live' : ''}">${r.live ? '<i class="live-dot"></i>Live' : 'Not live'} \u2022 ${time(r.asOf)}</span></div>${rows}
    <p class="muted ref-note">World futures are wholesale benchmarks. AGROTRADE converts them to UGX and calibrates them to local farm-gate levels${b.factor ? ` (\u00d7${b.factor})`: ''}; the platform then quotes around that fair value.</p>`);
}

function updateTradeHeader() {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return;
  const priceEl = $('#trade-price'), chgEl = $('#trade-chg');
  if (!priceEl) return;
  priceEl.textContent = fmt(m.priceUgx, 2);
  const nm = $('#chart-name'); if (nm) nm.textContent = `${m.base} / ${m.quote}`;
  const up = m.change24h >= 0;
  const prevPx = m.change24h > -100 ? m.priceUgx / (1 + m.change24h / 100) : m.priceUgx;
  const abs = m.priceUgx - prevPx;
  setHtml(chgEl, `<span class="pill big ${up ? 'up' : 'dn'}">${ic(up ? 'trend-up' : 'trend-down', 13)} ${up ? '+' : '\u2212'}${Math.abs(m.change24h).toFixed(2)}% <span class="pill-abs">(${up ? '+' : '\u2212'}${fmt(Math.abs(abs), 2)})</span></span>`);
  const meta = $('#trade-meta');
  if (meta) {
    const live = S.autoPrices && S.autoPrices.enabled && !S.autoPrices.offline;
    setHtml(meta, `${live ? '<span class="mchip live"><i class="live-dot"></i>Live</span>' : ''}<span class="mchip">Spread ${m.spreadBps} bps</span>${m.shock ? `<span class="mchip ${m.shock.pct > 0 ? 'up' : 'dn'}">${ic('bolt', 12)} ${m.shock.pct > 0 ? '+' : ''}${m.shock.pct}%</span>` : ''}`);
  }
  const st = $('#stats24');
  if (st) {
    const hi = m.dayHighUgx || m.priceUgx, lo = m.dayLowUgx || m.priceUgx;
    const cell = (icon, k, v, cls = '') => `<div class="st24"><span class="st-ic">${ic(icon, 20)}</span><div><small>${k}</small><b class="${cls}">${v}</b></div></div>`;
    setHtml(st, cell('trend-up', '24H High', fmt(hi, 2)) + cell('trend-down', '24H Low', fmt(lo, 2))
      + cell('chart', '24H Volume', money(m.volume24h || 0)) + cell(up ? 'trend-up' : 'trend-down', '24H Change', `${up ? '+' : '\u2212'}${Math.abs(m.change24h).toFixed(2)}%`, up ? 'green' : 'red'));
  }
  renderRefCard(m);
  renderPairbar();
  if (m._flash) { flash(priceEl, m._flash); m._flash = null; }
}

const TF_DEFS = {
  '1m': { candles: 'candles', caption: '1-minute candles' },
  '5m': { candles: 'candles', aggMs: 5 * 60_000, caption: '5-minute candles' },
  '15m': { candles: 'candles', aggMs: 15 * 60_000, caption: '15-minute candles' },
  '1H': { candles: 'hourCandles', caption: 'hourly candles' },
  '4H': { candles: 'hourCandles', aggMs: 4 * 3600_000, caption: '4-hour candles' },
  '1D': { candles: 'dayCandles', caption: 'daily candles' },
};
const TF_VIS = { '1m': 60, '5m': 48, '15m': 48, '1H': 48, '4H': 42, '1D': 30 };

function aggCandles(cs, periodMs) {
  const out = [];
  for (const c of cs) {
    // Aggregate on East Africa time so 4H candles open at 00:00/04:00/... EAT
    // (for 1m/5m/15m the +3h offset is a whole multiple, so nothing changes there).
    const b = Math.floor((c.t + EAT_OFFSET_MS) / periodMs) * periodMs - EAT_OFFSET_MS;
    const last = out[out.length - 1];
    if (!last || last.t !== b) out.push({ t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 });
    else { last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; last.v = (last.v || 0) + (c.v || 0); }
  }
  return out;
}

function rsiSeries(closes, n = 14) {
  const out = closes.map(() => null);
  let g = 0, l = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0);
    if (i <= n) { g += u; l += w; if (i === n) { g /= n; l /= n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } }
    else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + w) / n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); }
  }
  return out;
}

function emaSeries(a, n) {
  const k = 2 / (n + 1);
  const out = [];
  let e = a[0];
  a.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); });
  return out;
}

/* ---- Pro chart: axes, live price tag, crosshair + OHLC, pan / pinch zoom, candles or line ---- */
const CV = { key: '', vis: 0, off: 0, cross: null, ptrs: new Map(), gesture: null, tap: null };

function chartSeries(m) {
  const tf = TF_DEFS[S.chartTf] ? S.chartTf : '15m';
  const def = TF_DEFS[tf];
  let cs = (m[def.candles] || []).slice();
  if (def.aggMs) cs = aggCandles(cs, def.aggMs);
  const fallback = cs.length < 2;
  if (fallback && (m.candles || []).length > cs.length) cs = (m.candles || []).slice();
  return { cs, def, tf, fallback };
}

// Append an alpha channel to a CSS color without assuming 6-digit hex:
// handles #rgb, #rrggbb and rgb(); unknown formats are returned untouched.
function withAlpha(col, alphaHex) {
  const c = String(col || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(c)) return c + alphaHex;
  const m3 = /^#([0-9a-fA-F]{3})$/.exec(c);
  if (m3) return '#' + [...m3[1]].map((ch) => ch + ch).join('') + alphaHex;
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(c);
  if (rgb) return `rgba(${rgb[1]},${rgb[2]},${rgb[3]},${parseInt(alphaHex, 16) / 255})`;
  return c;
}

function niceStep(range, target) {
  const raw = range / target, mag = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}
const chartFmt = (v, step) => (step < 1 ? Number(v).toLocaleString('en-UG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : fmt(v));

function chartGeom(w, h, ind, vol) {
  const axisW = 60, padT = 34, padB = 22, padL = 6, gap = 8;
  const subH = ind ? 66 : 0, volH = vol ? 54 : 0;
  const below = (vol ? volH + gap : 0) + (ind ? subH + gap : 0);
  const mainBot = h - padB - below;
  const volTop = mainBot + gap, volBot = volTop + volH;
  const subTop = (vol ? volBot : mainBot) + gap;
  return { w, h, axisW, padL, padT, padB, plotR: w - axisW, mainTop: padT, mainBot, volTop, volBot, subTop, subBot: h - padB, hasVol: !!vol };
}

function chartView(cs, g) {
  const avail = cs.length;
  const maxVis = Math.max(avail + 2, 14);
  if (!CV.vis) CV.vis = Math.min(Math.max(avail, 14), TF_VIS[S.chartTf] || 60);
  CV.vis = Math.max(8, Math.min(maxVis, CV.vis));
  const maxOff = Math.max(0, avail - Math.min(avail, Math.round(CV.vis) - 2));
  CV.off = Math.max(0, Math.min(maxOff, CV.off));
  const vis = Math.round(CV.vis);
  const slot = (g.plotR - g.padL) / vis;
  const last = avail - 1 - Math.round(CV.off);       // index of right-most candle
  const first = Math.max(0, last - vis + 3);          // 2 slots of space on the right
  return { vis, slot, first, last, maxOff, plotR: g.plotR };
}

function drawMainChart() {
  const canvas = $('#main-chart');
  if (!canvas) return;
  const m = S.markets.find((x) => x.id === S.selectedPair);
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || canvas.parentElement.clientWidth || 340;
  const full = !!$('#chart-card')?.classList.contains('chart-full');
  const cssH = full ? Math.max(300, window.innerHeight - 190) : 300 + (S.chartVol !== '0' ? 58 : 0) + (S.chartInd ? 74 : 0);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) { canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr); canvas.style.height = cssH + 'px'; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = cssW, h = cssH;
  ctx.clearRect(0, 0, w, h);
  const cap = $('#chart-caption');
  const cMuted = cssVar('--muted'), cLine = cssVar('--line'), cText = cssVar('--text'), cUp = cssVar('--green'), cDn = cssVar('--red'), cPanel = cssVar('--panel-2');
  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const hasAny = m && ((m.candles && m.candles.length) || (m.hourCandles && m.hourCandles.length) || (m.dayCandles && m.dayCandles.length));
  if (!m || !hasAny) {
    ctx.fillStyle = cMuted; ctx.font = `13px ${FONT}`; ctx.textAlign = 'center';
    ctx.fillText('Loading chart…', w / 2, h / 2); ctx.textAlign = 'left';
    return;
  }
  const { cs, def, tf, fallback } = chartSeries(m);
  const key = `${S.selectedPair}|${tf}`;
  if (CV.key !== key) { CV.key = key; CV.vis = 0; CV.off = 0; CV.cross = null; }
  if (cap) cap.textContent = fallback
    ? `${TF_DEFS['1m'].caption} • building ${def.caption.toLowerCase()} — not enough data yet • drag to pan, pinch to zoom, tap for details`
    : `${def.caption} • drag to pan, pinch to zoom, tap for details`;
  const resetBtn = $('#btn-ch-reset');
  if (resetBtn) resetBtn.classList.toggle('hidden', !(CV.off > 0 || (CV.vis && Math.round(CV.vis) !== Math.min(Math.max(cs.length, 14), TF_VIS[tf] || 60))));

  const ind = S.chartInd, type = S.chartType === 'line' ? 'line' : 'candle', showMA = S.chartMA !== '0';
  const showVol = S.chartVol !== '0';
  const g = chartGeom(w, h, ind, showVol);
  const v = chartView(cs, g);
  const vc = cs.slice(v.first, v.last + 1);
  if (!vc.length) {
    ctx.fillStyle = cMuted; ctx.font = `13px ${FONT}`; ctx.textAlign = 'center';
    ctx.fillText('Loading chart…', w / 2, h / 2); ctx.textAlign = 'left';
    return;
  }
  const closesAll = cs.map((c) => c.c);

  /* price scale */
  let lo = Math.min(...vc.map((c) => c.l)), hi = Math.max(...vc.map((c) => c.h));
  const live = m.priceUgx;
  if (CV.off === 0 && live) { lo = Math.min(lo, live); hi = Math.max(hi, live); }
  const posLines = (S.practice ? (S.user?.paper?.positions || []) : (S.user?.positions || [])).filter((p) => p.pair === S.selectedPair);
  if (!hi || hi === lo) { hi = (lo || 1) * 1.001; lo = (lo || 1) * 0.999; }
  const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  const step = niceStep(hi - lo, 5);
  const plotH = g.mainBot - g.mainTop;
  const Y = (p) => g.mainBot - ((p - lo) / (hi - lo)) * plotH;
  const X = (i) => g.plotR - (v.last - i) * v.slot - v.slot * 1.5;   // latest candle sits at the right, with breathing room

  /* grid + price axis */
  ctx.font = `11px ${FONT}`; ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  for (let p = Math.ceil(lo / step) * step; p <= hi; p += step) {
    const yy = Math.round(Y(p)) + 0.5;
    ctx.strokeStyle = cLine; ctx.globalAlpha = 0.55;
    ctx.beginPath(); ctx.moveTo(g.padL, yy); ctx.lineTo(g.plotR, yy); ctx.stroke();
    ctx.globalAlpha = 1; ctx.fillStyle = cMuted; ctx.textAlign = 'left';
    ctx.fillText(chartFmt(p, step), g.plotR + 6, yy);
  }

  /* time axis */
  const span = vc[vc.length - 1].t - vc[0].t;
  const tfmt = (t, long) => {
    const d = new Date(t);
    if (span > 36 * 3600_000 || long === 'day') return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  };
  ctx.fillStyle = cMuted; ctx.textBaseline = 'alphabetic'; ctx.textAlign = 'center';
  const every = Math.max(1, Math.ceil(78 / v.slot));
  for (let idx = v.last; idx >= v.first; idx -= every) {
    const x = X(idx);
    if (x < g.padL + 24) break;
    ctx.fillText(tfmt(cs[idx].t), Math.min(g.plotR - 22, x), h - 6);
    ctx.strokeStyle = cLine; ctx.globalAlpha = 0.35;
    ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, g.mainTop); ctx.lineTo(Math.round(x) + 0.5, g.mainBot); ctx.stroke(); ctx.globalAlpha = 1;
  }
  ctx.textAlign = 'left';

  /* clip plot */
  ctx.save();
  ctx.beginPath(); ctx.rect(g.padL, g.mainTop - 4, g.plotR - g.padL, plotH + 8); ctx.clip();

  const lastC = cs[cs.length - 1];
  const trendUp = (live || lastC.c) >= vc[0].o;
  if (type === 'line') {
    const col = trendUp ? cUp : cDn;
    ctx.beginPath();
    vc.forEach((c, i) => { const x = X(v.first + i), y = Y(c.c); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.stroke();
    ctx.lineTo(X(v.last), g.mainBot); ctx.lineTo(X(v.first), g.mainBot); ctx.closePath();
    const grad = ctx.createLinearGradient(0, g.mainTop, 0, g.mainBot);
    grad.addColorStop(0, withAlpha(col, '40')); grad.addColorStop(1, withAlpha(col, '00'));
    ctx.fillStyle = grad; ctx.fill();
  } else {
    const bw = Math.max(2, Math.min(16, v.slot * 0.68));
    vc.forEach((c, i) => {
      const x = Math.round(X(v.first + i));
      const up = c.c >= c.o, col = up ? cUp : cDn;
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(x + 0.5, Y(c.h)); ctx.lineTo(x + 0.5, Y(c.l)); ctx.stroke();
      const top = Y(Math.max(c.o, c.c)), bot = Y(Math.min(c.o, c.c));
      const bh = Math.max(1.5, bot - top);
      if (bw >= 5) { ctx.beginPath(); ctx.roundRect(x - bw / 2, top, bw, bh, Math.min(2, bw / 4)); ctx.fill(); } else ctx.fillRect(x - bw / 2, top, bw, bh);
    });
  }

  /* moving averages (computed on the full series so they stay correct when panning) */
  const maLine = (arr, color) => {
    ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.beginPath();
    let started = false;
    for (let i = v.first; i <= v.last; i++) { if (arr[i] == null) continue; const x = X(i), y = Y(arr[i]); if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y); }
    ctx.stroke();
  };
  const smaOf = (n) => closesAll.map((_, i) => (i < n - 1 ? null : closesAll.slice(i - n + 1, i + 1).reduce((s2, x) => s2 + x, 0) / n));
  const sma10 = smaOf(10), sma30 = smaOf(30);
  if (showMA) { maLine(sma10, '#f59e0b'); maLine(sma30, '#3b82f6'); }

  /* open-position entry lines */
  posLines.forEach((p) => {
    const yy = Math.round(Y(p.entryUgx)) + 0.5;
    if (yy < g.mainTop - 4 || yy > g.mainBot + 4) return;
    ctx.setLineDash([2, 4]); ctx.strokeStyle = p.side === 'long' ? cUp : cDn; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(g.padL, yy); ctx.lineTo(g.plotR, yy); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = p.side === 'long' ? cUp : cDn; ctx.font = `600 10px ${FONT}`; ctx.textBaseline = 'bottom';
    ctx.fillText(`${p.side === 'long' ? 'BUY' : 'SELL'} ${chartFmt(p.entryUgx, step)}`, g.padL + 6, yy - 2);
  });
  ctx.restore();

  /* live price line + tag */
  const tag = (txt, yy, bg, fg = '#fff') => {
    ctx.font = `600 11px ${FONT}`;
    const th = 18, ty = Math.max(g.mainTop - 2, Math.min(g.mainBot + 2, yy)) - th / 2;
    ctx.fillStyle = bg; ctx.beginPath(); ctx.roundRect(g.plotR + 1, ty, g.axisW - 2, th, 4); ctx.fill();
    ctx.fillStyle = fg; ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
    ctx.fillText(txt, g.plotR + g.axisW / 2, ty + th / 2 + 0.5); ctx.textAlign = 'left';
  };
  if (CV.off === 0 && live && live >= lo && live <= hi) {
    const yy = Math.round(Y(live)) + 0.5, col = live >= lastC.o ? cUp : cDn;
    ctx.setLineDash([4, 4]); ctx.strokeStyle = col; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(g.padL, yy); ctx.lineTo(g.plotR, yy); ctx.stroke(); ctx.setLineDash([]);
    tag(chartFmt(live, step), yy, col, trendUp ? '#04130a' : '#fff');
  }

  /* volume panel: real traded notional per candle (UGX) */
  const volFmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(n >= 1e4 ? 1 : 2) + 'K' : String(Math.round(n)));
  let volLegend = null;
  if (showVol) {
    const vt = g.volTop, vb = g.volBot, vh = vb - vt;
    let vmax = 0;
    for (let i = v.first; i <= v.last; i++) vmax = Math.max(vmax, cs[i].v || 0);
    ctx.strokeStyle = cLine; ctx.globalAlpha = 0.5; ctx.beginPath(); ctx.moveTo(g.padL, vt + 0.5); ctx.lineTo(g.plotR, vt + 0.5); ctx.stroke(); ctx.globalAlpha = 1;
    ctx.save(); ctx.beginPath(); ctx.rect(g.padL, vt, g.plotR - g.padL, vh); ctx.clip();
    const bwv = Math.max(2, Math.min(14, v.slot * 0.72));
    for (let i = v.first; i <= v.last; i++) {
      const vol = cs[i].v || 0;
      if (!vol) continue;
      const hh = Math.max(1.5, (vol / vmax) * (vh - 16));
      ctx.fillStyle = withAlpha(cs[i].c >= cs[i].o ? cUp : cDn, 'aa');
      ctx.fillRect(X(i) - bwv / 2, vb - hh, bwv, hh);
    }
    ctx.restore();
    ctx.font = `11px ${FONT}`; ctx.textBaseline = 'middle'; ctx.fillStyle = cMuted;
    ctx.fillText(vmax ? volFmt(vmax) : '0', g.plotR + 6, vt + 8);
    ctx.fillText('0', g.plotR + 6, vb - 6);
    if (!vmax) { ctx.textAlign = 'center'; ctx.fillText('No trades in this range yet', (g.padL + g.plotR) / 2, vt + vh / 2 + 6); ctx.textAlign = 'left'; }
    volLegend = true;
  }

  /* sub-panel (RSI / MACD) */
  if (ind) {
    const st = g.subTop, sb = g.subBot, sh = sb - st;
    ctx.strokeStyle = cLine; ctx.lineWidth = 1; ctx.strokeRect(g.padL + 0.5, st + 0.5, g.plotR - g.padL - 1, sh);
    ctx.save(); ctx.beginPath(); ctx.rect(g.padL, st, g.plotR - g.padL, sh); ctx.clip();
    const sline = (arr, color, fy) => { ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath(); let s0 = false; for (let i = v.first; i <= v.last; i++) { if (arr[i] == null) continue; const x = X(i), y = fy(arr[i]); if (!s0) { ctx.moveTo(x, y); s0 = true; } else ctx.lineTo(x, y); } ctx.stroke(); };
    ctx.fillStyle = cMuted; ctx.font = `600 10px ${FONT}`; ctx.textBaseline = 'top';
    if (ind === 'RSI') {
      const r = rsiSeries(closesAll), fy = (x) => sb - (x / 100) * sh;
      ctx.fillStyle = cPanel; ctx.fillRect(g.padL, fy(70), g.plotR - g.padL, fy(30) - fy(70));
      ctx.setLineDash([3, 3]); ctx.strokeStyle = cLine;
      [30, 70].forEach((l2) => { ctx.beginPath(); ctx.moveTo(g.padL, fy(l2)); ctx.lineTo(g.plotR, fy(l2)); ctx.stroke(); });
      ctx.setLineDash([]);
      sline(r, '#8b5cf6', fy);
      ctx.fillStyle = cMuted; ctx.fillText('RSI 14', g.padL + 6, st + 4);
      ctx.restore();
      ctx.fillStyle = cMuted; ctx.font = `11px ${FONT}`; ctx.textBaseline = 'middle';
      [30, 70].forEach((l2) => ctx.fillText(String(l2), g.plotR + 6, fy(l2)));
    } else {
      const e12 = emaSeries(closesAll, 12), e26 = emaSeries(closesAll, 26);
      const mc = e12.map((x, i) => x - e26[i]), sg = emaSeries(mc, 9);
      let mx = 1e-9; for (let i = v.first; i <= v.last; i++) mx = Math.max(mx, Math.abs(mc[i]), Math.abs(sg[i]));
      const fy = (x) => st + sh / 2 - (x / mx) * (sh / 2 - 5);
      ctx.strokeStyle = cLine; ctx.beginPath(); ctx.moveTo(g.padL, fy(0)); ctx.lineTo(g.plotR, fy(0)); ctx.stroke();
      const bw2 = Math.max(1.5, Math.min(12, v.slot * 0.6));
      for (let i = v.first; i <= v.last; i++) { const hv = mc[i] - sg[i]; ctx.fillStyle = withAlpha(hv >= 0 ? cUp : cDn, 'aa'); const y0 = fy(0), y1 = fy(hv); ctx.fillRect(X(i) - bw2 / 2, Math.min(y0, y1), bw2, Math.abs(y1 - y0) || 1); }
      sline(mc, '#3b82f6', fy); sline(sg, '#f59e0b', fy);
      ctx.fillStyle = cMuted; ctx.fillText('MACD 12 26 9', g.padL + 6, st + 4);
      ctx.restore();
    }
  }

  /* legend (OHLC of hovered or latest candle) */
  let ci = v.last;
  if (CV.cross) ci = Math.max(v.first, Math.min(v.last, v.last - Math.round((g.plotR - v.slot * 1.5 - CV.cross.x) / v.slot)));
  const c0 = cs[ci] || lastC, prevC = cs[ci - 1] || c0;
  const chg = prevC.c ? ((c0.c - prevC.c) / prevC.c) * 100 : 0, up0 = c0.c >= c0.o;
  ctx.textBaseline = 'alphabetic'; ctx.font = `600 11px ${FONT}`;
  const segs = [['O', c0.o], ['H', c0.h], ['L', c0.l], ['C', c0.c]];
  let lx = g.padL + 2;
  segs.forEach(([k, val]) => {
    ctx.fillStyle = cMuted; ctx.fillText(k, lx, 14); lx += ctx.measureText(k).width + 3;
    ctx.fillStyle = up0 ? cUp : cDn; const t = chartFmt(val, step); ctx.fillText(t, lx, 14); lx += ctx.measureText(t).width + 9;
  });
  ctx.fillStyle = up0 ? cUp : cDn; ctx.fillText(`${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%`, lx, 14);
  if (showMA) {
    let mx2 = g.padL + 2; ctx.font = `600 10.5px ${FONT}`;
    [['SMA(10)', sma10[ci], '#f59e0b'], ['SMA(30)', sma30[ci], '#3b82f6']].forEach(([lab, val, col]) => {
      if (val == null) return;
      ctx.fillStyle = col; ctx.fillRect(mx2, 24.5, 10, 2.5); mx2 += 14;
      ctx.fillStyle = cMuted; ctx.fillText(lab, mx2, 28); mx2 += ctx.measureText(lab).width + 5;
      ctx.fillStyle = col; const t = chartFmt(val, step); ctx.fillText(t, mx2, 28); mx2 += ctx.measureText(t).width + 12;
    });
  }

  if (volLegend) {
    ctx.font = `600 10.5px ${FONT}`; ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = cMuted; ctx.fillText('Volume', g.padL + 4, g.volTop + 14);
    ctx.fillStyle = up0 ? cUp : cDn; ctx.fillText(volFmt(c0.v || 0), g.padL + 4 + ctx.measureText('Volume ').width + 2, g.volTop + 14);
  }

  /* crosshair */
  if (CV.cross && CV.cross.x >= g.padL && CV.cross.x <= g.plotR) {
    const cx = Math.round(X(ci)) + 0.5;
    const cy = Math.max(g.mainTop, Math.min(g.mainBot, CV.cross.y));
    ctx.setLineDash([4, 4]); ctx.strokeStyle = cMuted; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx, g.mainTop); ctx.lineTo(cx, g.subBot); ctx.stroke();
    if (CV.cross.y <= g.mainBot) { ctx.beginPath(); ctx.moveTo(g.padL, cy + 0.5); ctx.lineTo(g.plotR, cy + 0.5); ctx.stroke(); }
    ctx.setLineDash([]);
    if (CV.cross.y <= g.mainBot) tag(chartFmt(lo + ((g.mainBot - cy) / plotH) * (hi - lo), step), cy, cText, cssVar('--bg'));
    ctx.font = `600 11px ${FONT}`;
    const tt = tfmt(c0.t) + (span > 36 * 3600_000 ? '' : ''), tw = ctx.measureText(tt).width + 12;
    const tx = Math.max(g.padL, Math.min(g.plotR - tw, cx - tw / 2));
    ctx.fillStyle = cText; ctx.beginPath(); ctx.roundRect(tx, h - g.padB + 2, tw, 17, 4); ctx.fill();
    ctx.fillStyle = cssVar('--bg'); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(tt, tx + tw / 2, h - g.padB + 11); ctx.textAlign = 'left';
  }
  canvas._g = g; canvas._v = v;
}

function bindChartGestures(canvas) {
  if (canvas._bound) return;
  canvas._bound = true;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const redraw = () => requestAnimationFrame(drawMainChart);
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture?.(e.pointerId);
    const p = pos(e);
    CV.ptrs.set(e.pointerId, p);
    if (CV.ptrs.size === 2) {
      const [a, b] = [...CV.ptrs.values()];
      CV.gesture = { type: 'pinch', d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, vis0: CV.vis };
      CV.cross = null;
    } else {
      CV.gesture = { type: 'maybe', x0: p.x, y0: p.y, off0: CV.off, t0: Date.now(), moved: false };
      if (e.pointerType === 'mouse') { CV.cross = p; redraw(); }
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = pos(e);
    if (!CV.ptrs.has(e.pointerId)) { if (e.pointerType === 'mouse') { CV.cross = p; redraw(); } return; }
    CV.ptrs.set(e.pointerId, p);
    const gst = CV.gesture; if (!gst) return;
    if (gst.type === 'pinch' && CV.ptrs.size >= 2) {
      const [a, b] = [...CV.ptrs.values()];
      CV.vis = gst.vis0 * (gst.d0 / (Math.hypot(a.x - b.x, a.y - b.y) || 1));
      redraw(); return;
    }
    const dx = p.x - gst.x0, dy = p.y - gst.y0;
    if (gst.type === 'maybe' && Math.abs(dx) > 7 && Math.abs(dx) > Math.abs(dy)) { gst.type = 'pan'; gst.moved = true; CV.cross = null; }
    if (gst.type === 'pan') {
      const slot = canvas._v ? canvas._v.slot : 8;
      CV.off = gst.off0 + dx / slot;
      redraw();
    } else if (e.pointerType === 'mouse') { CV.cross = p; redraw(); }
  });
  const end = (e) => {
    const gst = CV.gesture;
    const p = CV.ptrs.get(e.pointerId);
    CV.ptrs.delete(e.pointerId);
    if (gst && gst.type === 'maybe' && p && Date.now() - gst.t0 < 400 && e.type === 'pointerup') {
      const g = canvas._g;
      if (g && p.x > g.plotR) CV.cross = null; else CV.cross = p;
      redraw();
    }
    if (gst && gst.type === 'pan') CV.off = Math.round(CV.off);
    if (CV.ptrs.size === 0) CV.gesture = null;
    else if (CV.ptrs.size === 1) { const only = [...CV.ptrs.values()][0]; CV.gesture = { type: 'maybe', x0: only.x, y0: only.y, off0: CV.off, t0: 0, moved: true }; }
    redraw();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { CV.cross = null; redraw(); } });
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); CV.vis = (CV.vis || 60) * (e.deltaY > 0 ? 1.12 : 0.89); redraw(); }, { passive: false });
  canvas.addEventListener('dblclick', () => { CV.vis = 0; CV.off = 0; CV.cross = null; redraw(); });
  if (!window.__chartResize) { window.__chartResize = true; window.addEventListener('resize', () => requestAnimationFrame(drawMainChart)); }
}

/* ================= ORDER SHEET ================= */

function openSheet(html) {
  const sheet = $('#sheet');
  if (!sheet) return;
  setHtml(sheet, `<div class="grab"></div>${html}`);
  document.body.classList.add('sh');
}

function closeSheet() {
  document.body.classList.remove('sh');
}

function orderLev() {
  return Number(document.querySelector('#os-lev .chip2.on')?.dataset.lev || 1);
}

function updateOrderSheetSummary() {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return;
  const amtLocal = Number($('#os-amount')?.value || 0);
  const amt = toUgx(amtLocal);
  const lev = orderLev();
  const side = S.tradeSide;
  const spread = (m.spreadBps || 0) / 10000;
  const entry = side === 'long' ? m.priceUgx * (1 + spread / 2) : m.priceUgx * (1 - spread / 2);
  const margin = amt / lev;
  const worst = margin * 0.9;
  const sum = $('#os-sum');
  if (sum) setHtml(sum, `
    <div><span>Price now</span><b>${fmt(m.priceUgx)} UGX</b></div>
    <div><span>Est. price you'll get</span><b>${fmt(entry, 2)} UGX</b></div>
    <div><span>Margin required (${lev}x)</span><b>${moneyNum(margin)}</b></div>
    <div><span>Most you can lose</span><b class="red">${moneyNum(worst)}</b></div>
    <div><span>Worst case</span><span>liquidation at 90% of margin</span></div>`);
  const hint = $('#os-amt-hint');
  if (hint) hint.textContent = amtLocal ? `\u2248 ${fmt(toUgx(amtLocal))} UGX` : '';
  const btn = $('#os-submit');
  if (btn) btn.textContent = amtLocal > 0
    ? `${side === 'long' ? 'Buy' : 'Sell'} ${fmt(amtLocal)} ${cur()} of ${m.base} / ${m.quote}`
    : `Enter an amount to ${side === 'long' ? 'buy' : 'sell'} ${m.base} / ${m.quote}`;
}

/* ================= INLINE ORDER TICKET + ORDER BOOK (Trade tab) ================= */

const TK_LEVS = [1, 2, 3, 5];

// Keep the chart's candle arrays alive between full market refreshes: every stream
// tick (2s) is folded into the live 1m / hourly / daily candle exactly like the
// engine does server-side. Daily buckets align to EAT midnight (UTC+3, no DST).
const EAT_OFFSET_MS = 3 * 3600_000;
const LIVE_CANDLE_MAX = 1500;

function upsertLiveCandle(arr, periodMs, p, alignOffsetMs = 0) {
  if (!Array.isArray(arr)) return;
  const bucket = Math.floor((Date.now() + alignOffsetMs) / periodMs) * periodMs - alignOffsetMs;
  const last = arr[arr.length - 1];
  if (!last || last.t !== bucket) {
    arr.push({ t: bucket, o: p, h: p, l: p, c: p, v: 0 });
    if (arr.length > LIVE_CANDLE_MAX) arr.shift();
  } else {
    if (p > last.h) last.h = p;
    if (p < last.l) last.l = p;
    last.c = p;
  }
}

function foldTickIntoCandles(m, p) {
  upsertLiveCandle(m.candles, 60_000, p);
  upsertLiveCandle(m.hourCandles, 3_600_000, p);
  upsertLiveCandle(m.dayCandles, 86_400_000, p, EAT_OFFSET_MS);
}

function ticketLev() {
  return Number(document.querySelector('#tk-lev .chip2.on')?.dataset.lev || 1);
}

function renderTicketLev() {
  const wrap = $('#tk-lev');
  if (!wrap) return;
  const maxLev = Math.max(1, Math.min(5, Number(S.risk?.maxLeverage) || TK_LEVS[TK_LEVS.length - 1]));
  const levs = TK_LEVS.filter((l) => l <= maxLev);
  const cur = ticketLev();
  const eff = levs.includes(cur) ? cur : levs[levs.length - 1];
  S.tkLev = eff;
  wrap.innerHTML = levs.map((l) => `<button class="chip2 ${l === eff ? 'on' : ''}" data-lev="${l}">${l}x</button>`).join('')
    + (maxLev < 5 ? ` <span class="muted u13">new accounts trade at max ${maxLev}x for the grace period</span>` : '');
  wrap.querySelectorAll('.chip2').forEach((b) => {
    b.onclick = () => {
      S.tkLev = Number(b.dataset.lev);
      wrap.querySelectorAll('.chip2').forEach((x) => x.classList.toggle('on', x === b));
      updateTicketDom();
    };
  });
}

function syncTicketOt() {
  const seg = $('#tk-ot');
  if (!seg) return;
  S.orderType = S.orderType === 'limit' ? 'limit' : 'market';
  seg.querySelectorAll('button[data-ot]').forEach((b) => b.classList.toggle('active', b.dataset.ot === S.orderType));
  $('#tk-limit-field').classList.toggle('hidden', S.orderType !== 'limit');
}

// The all-in price the house quotes for `lots` at `side`, spread + market impact included
// (same rule the engine uses when the order actually fills).
function ticketEntryUgx(side, lots, m) {
  const spread = (m.spreadBps || 0) / 10_000;
  const depth = m.depthUgx || 20_000_000;
  const impact = (m.impactK || 0.15) * Math.min(1, (lots * m.priceUgx) / depth);
  return side === 'long' ? m.priceUgx * (1 + spread / 2 + impact) : m.priceUgx * (1 - spread / 2 - impact);
}

function updatePosRange() {
  const el = $('#pos-range');
  if (!el) return;
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m || !(m.dayLowUgx > 0)) { el.textContent = ''; return; }
  el.textContent = `24H range ${fmt(m.dayLowUgx)} \u2013 ${fmt(m.dayHighUgx || m.dayLowUgx)}`;
}

function updateTicketDom() {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m || !$('#tk-sum')) return;
  const lots = Number($('#tk-lots')?.value || 0);
  const lev = ticketLev();
  setHtml($('#tk-buy-sub'), `Expect ${esc(m.base)} to strengthen vs ${esc(m.quote)}`);
  setHtml($('#tk-sell-sub'), `Expect ${esc(m.base)} to weaken vs ${esc(m.quote)}`);
  $('#tk-lots-label').textContent = 'Amount (lots)';
  const closed = S.paused || (S.marketHours && S.marketHours.open === false);
  const notional = lots > 0 ? lots * m.priceUgx : 0;
  const maxNotional = Number(S.risk?.maxNotionalUgx) || 20_000_000;
  const margin = notional / lev;
  const hint = $('#tk-amt-hint');
  if (hint) hint.textContent = lots > 0 ? `\u2248 ${money(notional)} notional at the current price` : '1 lot = 1 unit of the base commodity';
  const sum = $('#tk-sum');
  if (sum) setHtml(sum, `
    <div><span>Price now</span><b>${fmt(m.priceUgx)} UGX</b></div>
    <div><span>Bid / Ask</span><b><span class="green">${fmt(m.bidUgx || m.priceUgx, 2)}</span> / <span class="red">${fmt(m.askUgx || m.priceUgx, 2)}</span></b></div>
    <div><span>Notional (${fmt(lots || 0)} lots)</span><b>${money(notional)}</b></div>
    <div><span>Est. margin required (${lev}x)</span><b>${money(margin)}</b></div>
    <div><span>Most you can lose</span><b class="red">${money(margin * 0.9)}</b></div>
    ${notional > maxNotional ? `<div><span class="red">Above the max position size (${money(maxNotional)}) \u2014 reduce lots or leverage</span></div>` : ''}
  `);
  const blockMsg = closed ? 'Market is closed \u2014 Monday 00:00 to Saturday 00:00 EAT' : (!lots || lots <= 0 ? 'Enter an amount in lots' : '');
  for (const id of ['tk-buy', 'tk-sell']) {
    const b = $(`#${id}`);
    if (b) b.disabled = !!blockMsg || notional > maxNotional;
  }
}

async function submitTicket(side) {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return;
  const lots = Number($('#tk-lots')?.value || 0);
  if (!(lots > 0)) return toast('Enter an amount in lots first', true);
  const lev = ticketLev();
  const sl = Number($('#tk-sl')?.value) || null;
  const tp = Number($('#tk-tp')?.value) || null;
  const btn = $(side === 'long' ? '#tk-buy' : '#tk-sell');
  btn.disabled = true;
  const label = btn.innerHTML;
  try {
    if (S.orderType === 'limit') {
      const trigger = Number($('#tk-limit')?.value);
      if (!trigger) { toast('Enter a limit price', true); return; }
      if (S.practice) throw new Error('Practice accounts place market orders only');
      await api('orders', 'POST', { pair: S.selectedPair, side, type: 'limit', triggerPrice: trigger, notionalUgx: Math.round(lots * trigger), leverage: lev, stopLoss: sl || undefined, takeProfit: tp || undefined });
      toast(`Limit order placed \u2014 ${side === 'long' ? 'buys' : 'sells'} ${fmt(lots)} lots at ${fmt(trigger)} UGX`);
    } else {
      const notional = Math.round(ticketEntryUgx(side, lots, m) * lots);
      if (S.practice) {
        const r = await api('paper/order', 'POST', { pair: S.selectedPair, side, notionalUgx: notional, leverage: lev, stopLoss: sl, takeProfit: tp });
        toast(`Practice: ${side === 'long' ? 'bought' : 'sold'} ${fmt(r.position.qtyBase, 2)} lots at ${fmt(r.position.entryUgx, 2)} UGX`);
      } else {
        const r = await api('positions', 'POST', { pair: S.selectedPair, side, notionalUgx: notional, leverage: lev, stopLoss: sl, takeProfit: tp });
        toast(`${side === 'long' ? 'Bought' : 'Sold'} ${fmt(r.position.qtyBase, 2)} lots at ${fmt(r.position.entryUgx, 2)} UGX`);
      }
    }
    refreshMe();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
    updateTicketDom();
  }
}

// The book is the house's own quote ladder: each level is a slice of the market's
// depth quoted at the engine's real spread + impact rule, so what you see is what fills.
const OB_FRACS = [0.0025, 0.005, 0.01, 0.02];

function obLevels(m) {
  const spread = (m.spreadBps || 0) / 10_000;
  const depth = m.depthUgx || 20_000_000;
  return OB_FRACS.map((f) => {
    const notional = depth * f;
    const impact = (m.impactK || 0.15) * f;
    const bid = m.priceUgx * (1 - spread / 2 - impact);
    const ask = m.priceUgx * (1 + spread / 2 + impact);
    return { notional, bid, ask, lots: Math.round(notional / ((bid + ask) / 2)) };
  });
}

function updateOrderBookDom() {
  const wrap = $('#ob-book');
  if (!wrap || wrap.classList.contains('hidden')) return;
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m || !(m.priceUgx > 0)) return;
  const lv = obLevels(m);
  const maxLots = Math.max(...lv.map((l) => l.lots), 1);
  const row = (kind, price, lots, f) => `
    <button class="ob-row ${kind}" data-kind="${kind}" data-price="${(Math.round(price * 100) / 100).toFixed(2)}" data-lots="${lots}">
      <i class="ob-bar" data-w="${Math.round((f / OB_FRACS[OB_FRACS.length - 1]) * 100)}"></i>
      <span class="px">${fmt(price, 2)}</span>
      <span class="sz">${fmt(lots, 0)}</span>
    </button>`;
  const asks = lv.slice().reverse().map((l, i) => row('ask', l.ask, l.lots, OB_FRACS[OB_FRACS.length - 1 - i])).join('');
  const bids = lv.map((l, i) => row('bid', l.bid, l.lots, OB_FRACS[i])).join('');
  setHtml(wrap, `
    <div class="ob-cols ob-head muted u11"><span>You sell at (bid)</span><span>You buy at (ask)</span></div>
    <div class="ob-cols">${asks}</div>
    <button class="ob-mid" data-kind="mid" data-lots="0">
      <span class="u11 muted">spread ${(m.spreadBps || 0).toFixed(0)} bps</span>
      <b>${fmt(m.priceUgx, 2)} UGX</b>
      <span class="u11 muted">tap = market</span>
    </button>
    <div class="ob-cols">${bids}</div>
  `);
  wrap.querySelectorAll('.ob-bar').forEach((el) => { el.style.width = (el.dataset.w || 0) + '%'; });
}

function renderMyTrades() {
  const wrap = $('#ob-trades');
  if (!wrap) return;
  const txs = (S.user?.txs || []).filter((t) => ['trade_open', 'trade_close', 'order_filled', 'auto_close'].includes(t.type)).slice(0, 12);
  if (!txs.length) { setHtml(wrap, '<div class="empty">No trades yet \u2014 your fills will appear here</div>'); return; }
  setHtml(wrap, txs.map((t) => `
    <div class="pos-row row">
      <span class="u12">${esc(t.note || t.type)}</span>
      <span class="muted u11">${new Date(t.t).toLocaleString()}</span>
    </div>`).join(''));
}

function openOrderSheet(side) {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return toast('Market is still loading \u2014 try again in a moment', true);
  S.tradeSide = side;
  S.orderType = S.orderType === 'limit' ? 'limit' : 'market';
  const lev = S.sheetLev || 1;
  openSheet(`
    <h2>${side === 'long' ? 'Buy' : 'Sell'} ${m.base} / ${m.quote}</h2>
    <div class="chips" id="os-ot">
      <button class="chip2 ${S.orderType === 'market' ? 'on' : ''}" data-ot="market">Market</button>
      <button class="chip2 ${S.orderType === 'limit' ? 'on' : ''}" data-ot="limit">Limit</button>
    </div>
    <div class="field"><label>Amount (${esc(cur())})</label><input class="in" id="os-amount" type="number" inputmode="numeric" placeholder="200000" /><div class="muted u13"  id="os-amt-hint"></div></div>
    <div class="field"><label>Leverage \u2014 higher leverage means faster liquidation</label><div class="chips" id="os-lev">${[1, 2, 3, 5].map((l) => `<button class="chip2 ${l === lev ? 'on' : ''}" data-lev="${l}">${l}x</button>`).join('')}</div></div>
    <div class="field ${S.orderType === 'limit' ? '' : 'hidden'}" id="os-limit-field"><label>Limit price (UGX)</label><input class="in" id="os-limit" type="number" step="any" inputmode="decimal" placeholder="${fmt(m.priceUgx)}" /></div>
    <div class="field"><label>Take profit (UGX, optional)</label><input id="os-tp" type="number" step="any" inputmode="decimal" placeholder="optional" /></div>
    <div class="field"><label>Stop loss (UGX, optional)</label><input id="os-sl" type="number" step="any" inputmode="decimal" placeholder="optional" /></div>
    <div class="sum" id="os-sum"></div>
    <p class="muted u14" >When the market is strongly one-sided, the platform's market maker can adjust its quote by up to 2.5% to manage its risk, and can extend the day's move towards the day's range edge against the heavier side \u2014 <a href="#/account/prices">How prices work</a></p>
    <button id="os-submit" class="btn ${side === 'long' ? '' : 'sell'}"></button>
    <button id="os-cancel" class="btn ghost u12" >Cancel</button>
  `);
  const sheet = $('#sheet');
  sheet.querySelectorAll('#os-ot .chip2').forEach((b) => {
    b.onclick = () => {
      S.orderType = b.dataset.ot;
      sheet.querySelectorAll('#os-ot .chip2').forEach((x) => x.classList.toggle('on', x === b));
      $('#os-limit-field').classList.toggle('hidden', S.orderType !== 'limit');
    };
  });
  sheet.querySelectorAll('#os-lev .chip2').forEach((b) => {
    b.onclick = () => {
      S.sheetLev = Number(b.dataset.lev);
      sheet.querySelectorAll('#os-lev .chip2').forEach((x) => x.classList.toggle('on', x === b));
      updateOrderSheetSummary();
    };
  });
  $('#os-amount').addEventListener('input', updateOrderSheetSummary);
  $('#os-submit').onclick = submitSheetOrder;
  $('#os-cancel').onclick = closeSheet;
  updateOrderSheetSummary();
}

function sheetReceipt(ok, line) {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  openSheet(`
    ${ok ? '<div class="ok"><svg aria-hidden="true"><use href="#i-check"/></svg></div>' : ''}
    <h2 class="u15">${ok ? 'Confirmed' : 'Failed'}</h2>
    <p class="muted u16" >${esc(line)}</p>
    <div class="sum">
      <div><span>Market</span><b>${m ? `${m.base} / ${m.quote}` : '\u2014'}</b></div>
      <div><span>Status</span><b class="green">Confirmed</b></div>
    </div>
    <button id="os-done" class="btn">Done</button>
  `);
  const d = $('#os-done');
  if (d) d.onclick = () => { closeSheet(); renderTab(currentRoute().tab, true); };
}

async function submitSheetOrder() {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return;
  const amtLocal = Number($('#os-amount')?.value || 0);
  const amt = toUgx(amtLocal);
  const lev = orderLev();
  const side = S.tradeSide;
  const sl = Number($('#os-sl')?.value) || null;
  const tp = Number($('#os-tp')?.value) || null;
  if (!amt || amt <= 0) { toast('Enter an amount first', true); return; }
  const btn = $('#os-submit');
  btn.disabled = true;
  btn.textContent = 'Pending\u2026';
  try {
    if (S.practice) {
      if (S.orderType === 'limit') throw new Error('Practice accounts place market orders only');
      const r = await api('paper/order', 'POST', { pair: S.selectedPair, side, notionalUgx: amt, leverage: lev, stopLoss: sl, takeProfit: tp });
      sheetReceipt(true, `${side === 'long' ? 'Bought' : 'Sold'} ${fmt(r.position.qtyBase, 2)} ${m.base} at ${fmt(r.position.entryUgx, 2)} UGX \u2014 practice money`);
    } else if (S.orderType === 'limit') {
      const trigger = Number($('#os-limit')?.value);
      if (!trigger) { btn.disabled = false; updateOrderSheetSummary(); return toast('Enter a limit price', true); }
      await api('orders', 'POST', { pair: S.selectedPair, side, type: 'limit', triggerPrice: trigger, notionalUgx: amt, leverage: lev, stopLoss: sl || undefined, takeProfit: tp || undefined });
      sheetReceipt(true, `Limit order placed \u2014 ${side === 'long' ? 'buys' : 'sells'} when the price reaches ${fmt(trigger)} UGX`);
    } else {
      const r = await api('positions', 'POST', { pair: S.selectedPair, side, notionalUgx: amt, leverage: lev, stopLoss: sl, takeProfit: tp });
      const p = r.position;
      sheetReceipt(true, `${side === 'long' ? 'Bought' : 'Sold'} ${fmt(p.qtyBase, 2)} ${m.base} at ${fmt(p.entryUgx, 2)} UGX`);
    }
    refreshMe();
  } catch (e) {
    btn.disabled = false;
    updateOrderSheetSummary();
    toast(e.message, true);
  }
}

async function createAlertForPair() {
  const price = prompt(`Alert when ${S.selectedPair} price (UGX) crosses which level?\nType like 5000 above / 4000 below as: 5000 above`);
  if (!price) return;
  const [val, dirRaw] = price.trim().split(/\s+/);
  const direction = dirRaw === 'below' ? 'below' : 'above';
  try {
    await api('alerts', 'POST', { pair: S.selectedPair, direction, priceUgx: Number(val) });
    toast('Alert created');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

/* ================= SWAP ================= */

function viewSwap(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    el.innerHTML = `
      <div class="card">
        <h3>Simple Swap</h3>
        <p class="sub">Swap cash for a crop price, or back.</p>
        <div class="field u17" ><label>Market</label><select id="swap-pair"></select></div>
        <div class="field"><label id="swap-amt-label">You pay (UGX)</label><input id="swap-amount" type="number" inputmode="numeric" placeholder="50000" /><div class="muted u10"  id="swap-amt-hint"></div></div>
        <div id="swap-quote" class="muted u18" ></div>
        <div class="row">
          <button id="btn-swap-buy" class="btn primary u19" >UGX → Commodity</button>
          <button id="btn-swap-sell" class="btn ghost u19" >Commodity → UGX</button>
        </div>
      </div>
      <div class="card"><h3>My commodity balances (swaps)</h3><div id="swap-holdings"></div></div>`;
    el.dataset.tabMatch = '1';
    $('#btn-swap-buy').onclick = () => { S.swapDir = 'ugx-to-commodity'; doSwap('ugx-to-commodity'); };
    $('#btn-swap-sell').onclick = () => { S.swapDir = 'commodity-to-ugx'; doSwap('commodity-to-ugx'); };
  }
  const sel = $('#swap-pair');
  if (sel && sel.options.length !== S.markets.length) {
    sel.innerHTML = S.markets.map((m) => `<option value="${m.id}">${m.base} / ${m.quote}</option>`).join('');
  }
  if (sel && !sel.dataset.wired) {
    sel.dataset.wired = '1';
    sel.onchange = () => refreshSwapQuote();
  }
  const swapAmtEl = $('#swap-amount');
  if (swapAmtEl && !swapAmtEl.dataset.wired) {
    swapAmtEl.dataset.wired = '1';
    swapAmtEl.oninput = () => {
      clearTimeout(S.swapQuoteTimer);
      S.swapQuoteTimer = setTimeout(refreshSwapQuote, 300);
    };
  }
  const swapLabel = $('#swap-amt-label'), swapHint = $('#swap-amt-hint'), swapAmt = $('#swap-amount');
  if (swapLabel) swapLabel.textContent = `You pay (${cur()})`;
  if (swapHint && swapAmt) swapHint.textContent = swapAmt.value ? `≈ ${fmt(toUgx(Number(swapAmt.value)))} UGX` : '';
  const hold = $('#swap-holdings');
  if (hold) {
    const swaps = (S.user?.positions || []).filter((p) => p.tag === 'swap');
    if (!swaps.length) setHtml(hold, '<div class="empty">No swapped commodity balances</div>');
    else setHtml(hold, swaps.map((p) => {
      const mm = S.markets.find((x) => x.id === p.pair);
      const value = p.qtyBase * (mm ? mm.priceUgx : p.entryUgx);
      return `
      <div class="pos-row row">
        <span><b>${fmt(p.qtyBase, 2)} ${p.pair.split('-')[0]}</b><br><span class="muted u11" >≈ ${fmt(value)} UGX</span></span>
        <button class="btn small ghost" data-swapback="${p.id}">Swap back → UGX</button>
      </div>`;
    }).join(''));
    hold.querySelectorAll('[data-swapback]').forEach((b) => {
      b.onclick = async () => {
        try {
          const r = await api('swap', 'POST', { pair: S.selectedPair || 'MAIZE-BEANS', direction: 'commodity-to-ugx', amountUgx: 1e12 });
          toast(`Swapped back. PnL ${r.result.pnl >= 0 ? '+' : ''}${money(r.result.pnl)}`);
          refreshMe();
        } catch (e) { toast(e.message, true); }
      };
    });
  }
}

async function refreshSwapQuote() {
  const box = $('#swap-quote');
  if (!box) return;
  const pair = $('#swap-pair')?.value;
  const amt = Number($('#swap-amount')?.value);
  const dir = S.swapDir || 'ugx-to-commodity';
  if (!pair || !amt || amt <= 0) { box.innerHTML = ''; return; }
  try {
    const q = await api('swap/quote', 'POST', { pair, direction: dir, amountUgx: toUgx(amt) });
    const impactCls = Math.abs(q.priceImpactPct) > 2 ? 'red' : (Math.abs(q.priceImpactPct) > 0.5 ? '' : 'green');
    box.innerHTML = dir === 'ugx-to-commodity'
      ? `<div class="row"><span>Rate</span><b>${fmt(q.rateUgxPerUnit)} UGX/unit</b></div>
         <div class="row"><span>You receive (est.)</span><b>${fmt(q.estimatedQty, 2)} ${pair.split('-')[0]}</b></div>
         <div class="row"><span>Fee</span><span>${q.feePct}%</span></div>
         <div class="row"><span>Price impact</span><span class="${impactCls}">${q.priceImpactPct >= 0 ? '+' : ''}${q.priceImpactPct}%</span></div>
         <div class="row"><span>Minimum received (1% guard)</span><span>${fmt(q.minReceivedQty, 2)} ${pair.split('-')[0]}</span></div>`
      : `<div class="row"><span>Rate</span><b>${fmt(q.rateUgxPerUnit)} UGX/unit</b></div>
         <div class="row"><span>You receive (est.)</span><b>${fmt(q.estimatedUgx)} UGX</b></div>
         <div class="row"><span>Fee</span><span>${q.feePct}%</span></div>
         <div class="row"><span>Price impact</span><span class="${impactCls}">${q.priceImpactPct >= 0 ? '+' : ''}${q.priceImpactPct}%</span></div>
         <div class="row"><span>Minimum received (1% guard)</span><span>${fmt(q.minReceivedUgx)} UGX</span></div>`;
  } catch (e) { box.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
}

async function doSwap(direction) {
  const pair = $('#swap-pair').value;
  const amount = Number($('#swap-amount').value);
  if (!amount || amount <= 0) return toast('Enter an amount', true);
  try {
    const r = await api('swap', 'POST', { pair, direction, amountUgx: toUgx(amount), maxSlippagePct: 1 });
    if (direction === 'ugx-to-commodity') {
      toast(`Swapped! You now hold ${fmt(r.position.qtyBase, 2)} ${pair.split('-')[0]}`);
    } else {
      toast(`Swapped back. PnL ${r.result.pnl >= 0 ? '+' : ''}${money(r.result.pnl)}`);
    }
    $('#swap-amount').value = '';
    const qb = $('#swap-quote');
    if (qb) qb.innerHTML = '';
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

/* ================= EARN ================= */

function viewEarn(el, isUpdate) {
  const view = S.earnView === 'protect' || S.earnView === 'liquidity' ? S.earnView : null;
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.earnView !== String(view)) {
    el.dataset.tabMatch = '1';
    el.dataset.earnView = String(view);
    if (!view) {
      el.innerHTML = `
      <div class="tile-grid">
        <button class="tile" data-ev="liquidity">
          <svg class="ic u20"  aria-hidden="true"><use href="#i-drop"/></svg>
          <b>Liquidity</b>
          <span class="muted">Stake in pools &amp; vaults — earn trading fees</span>
        </button>
        <button class="tile" data-ev="protect">
          <svg class="ic u20"  aria-hidden="true"><use href="#i-shield"/></svg>
          <b>Price protection</b>
          <span class="muted">Insure a floor or cap on any market</span>
        </button>
      </div>`;
      el.querySelectorAll('[data-ev]').forEach((b) => {
        b.onclick = () => go('#/earn/' + b.dataset.ev);
      });
      return;
    }
    el.innerHTML = `<button id="btn-earn-back" class="btn small ghost">← Back</button><div id="earn-sub" class="u9"></div>`;
    $('#btn-earn-back').onclick = () => go('#/earn');
  }
  const sub = $('#earn-sub');
  if (!sub) return;
  if (view === 'protect') renderProtectView(sub, isUpdate);
  else renderLiquidityView(sub, isUpdate);
}

function renderLiquidityView(body, isUpdate) {
  if (!isUpdate || !body.dataset.built) {
    body.dataset.built = '1';
    S.lpMonths = [3, 6, 12, 24].includes(S.lpMonths) ? S.lpMonths : 6;
    body.innerHTML = `
      <div class="card"><h3>Liquidity pools</h3>
        <p class="sub">Earn a share of trading fees. Stake is locked for the term you choose.</p>
        <div class="field"><label>Staking term (fixed)</label>
          <div class="seg" id="lp-term"><button data-lm="3">3 mo</button><button data-lm="6">6 mo</button><button data-lm="12">12 mo</button><button data-lm="24">24 mo</button></div>
        </div>
        <div id="pools"></div>
      </div>
      <div class="card"><h3>Strategy Vaults <span class="badge dev">in development</span></h3>
        <p class="sub">Ready-made strategies. Join with one action. Early access — strategy engines still being tuned.</p>
        <div id="vaults"></div>
      </div>`;
    $('#lp-term').querySelectorAll('[data-lm]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.lm) === S.lpMonths);
      b.onclick = () => {
        S.lpMonths = Number(b.dataset.lm);
        $('#lp-term').querySelectorAll('[data-lm]').forEach((x) => x.classList.toggle('active', x === b));
      };
    });
  }
  api('pools').then((r) => {
    const el2 = $('#pools');
    if (!el2) return;
    if (el2.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    const saved = {};
    el2.querySelectorAll('input[id^="lp-amt-"]').forEach((inp) => { saved[inp.id] = inp.value; });
    setHtml(el2, r.pools.map((p) => {
      const locked = p.myLockedUntil && Date.now() < p.myLockedUntil;
      return `
      <div class="pos-row">
        <div class="row"><b>${p.pair}</b><span class="muted u11" >pool ${fmt(p.totalUgx)} UGX • fees accrued ${fmt(p.accruedUgx)}</span></div>
        <div class="row muted u11" ><span>my stake ${fmt(p.mySharesUgx)} UGX (value ≈ ${fmt(p.myValueUgx)})${locked ? ` • <span class="red"><svg class="ic u21"  aria-hidden="true"><use href="#i-lock"/></svg> locked until ${new Date(p.myLockedUntil).toLocaleDateString()}</span>` : ''}</span></div>
        <div class="row u12" >
          <input id="lp-amt-${p.pair}" type="number" inputmode="numeric" placeholder="Amount ${cur()}" class="u22" />
          <button class="btn small primary" data-lp-add="${p.pair}">Add ${S.lpMonths}mo</button>
          <button class="btn small ghost" data-lp-remove="${p.pair}" ${locked ? 'disabled title="Stake is locked"' : ''}>Exit</button>
        </div>
      </div>`;
    }).join(''));
    el2.querySelectorAll('input[id^="lp-amt-"]').forEach((inp) => { if (saved[inp.id] !== undefined) inp.value = saved[inp.id]; });
    el2.querySelectorAll('[data-lp-add]').forEach((b) => {
      b.onclick = async () => {
        const amt = toUgx(Number($(`#lp-amt-${b.dataset.lpAdd}`).value));
        try { await api(`pools/${b.dataset.lpAdd}/add`, 'POST', { amountUgx: amt, months: S.lpMonths }); toast(`Liquidity added — locked for ${S.lpMonths} months`); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
    el2.querySelectorAll('[data-lp-remove]').forEach((b) => {
      b.onclick = async () => {
        try { const r = await api(`pools/${b.dataset.lpRemove}/remove`, 'POST', { sharePct: 1 }); toast(`Exited pool, received ${money(r.result.payout)}`); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
  }).catch(() => {});

  api('vaults').then((r) => {
    const el2 = $('#vaults');
    if (!el2) return;
    setHtml(el2, r.vaults.map((v) => `
      <div class="pos-row">
        <div class="row"><b>${esc(v.name)}</b><span class="muted">~${v.apyHint}% APY target</span></div>
        <p class="muted u23" >${esc(v.desc)}</p>
        <div class="row muted u11" ><span>TVL ${fmt(v.tvlUgx)} UGX</span><span>my stake ${fmt(v.myStakeUgx)} UGX</span></div>
        <div class="row u12" >
          <input id="vault-amt-${v.id}" type="number" inputmode="numeric" placeholder="Amount ${cur()}" class="u22" />
          <button class="btn small primary" data-vault-join="${v.id}">Join</button>
          ${v.myStakeUgx > 0 ? `<button class="btn small ghost" data-vault-leave="${v.id}">Leave</button>` : ''}
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-vault-join]').forEach((b) => {
      b.onclick = async () => {
        const amt = toUgx(Number($(`#vault-amt-${b.dataset.vaultJoin}`).value));
        try { await api(`vaults/${b.dataset.vaultJoin}/join`, 'POST', { amountUgx: amt }); toast('Joined vault (beta)'); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
    el2.querySelectorAll('[data-vault-leave]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`vaults/${b.dataset.vaultLeave}/leave`, 'POST'); toast('Left vault'); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
  }).catch(() => {});
}

function renderProtectView(body, isUpdate) {
  if (isUpdate && body.dataset.built) {
    refreshProtectList();
    return;
  }
  body.dataset.built = '1';
  const demo = !!S.user?.demo;
  body.innerHTML = `
      <div class="card">
        <h3>Price protection</h3>
        <p class="sub">Insure your price. A <b>floor</b> pays you if the market ends <b>below</b> your strike; a <b>cap</b> pays if it ends <b>above</b>. Settled automatically on the expiry day and paid from the Admin Treasury.</p>
        ${demo ? `<p class="risk-note">${ic('flask')} Demo account — protection needs real funds. Log out and create a real account.</p>` : ''}
        <div class="field u9" ><label>Market</label><select id="prot-pair"></select></div>
        <div class="field"><label>Type</label>
          <div class="seg" id="prot-kind"><button data-pk="floor" class="active"><svg class="ic u24"  aria-hidden="true"><use href="#i-shield"/></svg> Floor</button><button data-pk="cap"><svg class="ic u24"  aria-hidden="true"><use href="#i-lock"/></svg> Cap</button></div>
        </div>
        <div class="field"><label>Amount (UGX)</label><input id="prot-amt" type="number" inputmode="numeric" placeholder="500000" /></div>
        <div class="field"><label>Strike (% of today's price)</label><input id="prot-strike" type="number" inputmode="numeric" value="90" /></div>
        <div class="field"><label>Term (fixed)</label>
          <div class="seg" id="prot-term"><button data-pm="3">3 mo</button><button data-pm="6">6 mo</button><button data-pm="12">12 mo</button><button data-pm="24">24 mo</button></div>
        </div>
        <div class="field"><label>Payout depth (max % of amount paid out)</label>
          <div class="seg" id="prot-depth"><button data-pd="10">10%</button><button data-pd="25" class="active">25%</button><button data-pd="50">50%</button></div>
        </div>
        <div id="prot-quote" class="muted u25" ></div>
        <button id="btn-prot-buy" class="btn primary u12"  ${demo ? 'disabled' : ''}>Buy protection</button>
      </div>
      <div class="card"><h3>My protections</h3><div id="prot-list" class="muted">…</div></div>`;
  const sel = $('#prot-pair');
  sel.innerHTML = S.markets.map((m) => `<option value="${m.id}">${m.base} / ${m.quote}</option>`).join('');
  if (S.markets.some((m) => m.id === S.selectedPair)) sel.value = S.selectedPair;
  S.protKind = S.protKind === 'cap' ? 'cap' : 'floor';
  S.protDepth = S.protDepth || 25;
  S.protMonths = [3, 6, 12, 24].includes(S.protMonths) ? S.protMonths : 3;
  $('#prot-term').querySelectorAll('[data-pm]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.pm) === S.protMonths);
    b.onclick = () => {
      S.protMonths = Number(b.dataset.pm);
      $('#prot-term').querySelectorAll('[data-pm]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  sel.onchange = () => refreshProtectQuote();
  $('#prot-kind').querySelectorAll('[data-pk]').forEach((b) => {
    b.classList.toggle('active', b.dataset.pk === S.protKind);
    b.onclick = () => {
      S.protKind = b.dataset.pk;
      $('#prot-kind').querySelectorAll('[data-pk]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  $('#prot-depth').querySelectorAll('[data-pd]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.pd) === S.protDepth);
    b.onclick = () => {
      S.protDepth = Number(b.dataset.pd);
      $('#prot-depth').querySelectorAll('[data-pd]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  ['prot-amt', 'prot-strike'].forEach((id) => {
    const inp = $(`#${id}`);
    if (inp) inp.oninput = () => {
      clearTimeout(S.protQuoteTimer);
      S.protQuoteTimer = setTimeout(refreshProtectQuote, 300);
    };
  });
  $('#btn-prot-buy').onclick = buyProtection;

  async function refreshProtectQuote() {
    const box = $('#prot-quote');
    if (!box) return;
    const amt = Number($('#prot-amt')?.value);
    const strike = Number($('#prot-strike')?.value);
    if (!amt || amt <= 0 || !strike) { box.innerHTML = ''; return; }
    try {
      const q = await api('protect/quote', 'POST', {
        marketId: $('#prot-pair').value,
        kind: S.protKind,
        notionalUgx: toUgx(amt),
        strikePct: strike,
        depthPct: S.protDepth,
        months: S.protMonths,
      });
      if (q.error) { box.innerHTML = `<span class="red">${esc(q.error)}</span>`; return; }
      box.innerHTML = `
        <div class="row"><span>Premium (paid today)</span><b>${fmt(q.premiumUgx)} UGX</b></div>
        <div class="row"><span>Pays up to</span><b class="green">${fmt(q.maxPayoutUgx)} UGX</b></div>
        <div class="row"><span>Strike price</span><span>${fmt(q.strikeUgx)} UGX</span></div>
        <div class="row"><span>Term</span><span>${q.months} months</span></div>
        <div class="row"><span>Expires</span><span>${new Date(q.expiryAt).toLocaleDateString()}</span></div>`;
      S.protLastQuote = q;
    } catch (e) { box.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
  }

  async function buyProtection() {
    const amt = Number($('#prot-amt')?.value);
    const strike = Number($('#prot-strike')?.value);
    if (!amt || amt <= 0 || !strike) return toast('Fill the amount and strike first', true);
    try {
      const r = await api('protect/buy', 'POST', {
        marketId: $('#prot-pair').value,
        kind: S.protKind,
        notionalUgx: toUgx(amt),
        strikePct: strike,
        depthPct: S.protDepth,
        months: S.protMonths,
      });
      if (r.error) return toast(r.error, true);
      toast(`Protection active — pays up to ${fmt(r.protection.maxPayoutUgx)} UGX`);
      refreshMe();
      renderTab('earn', true);
    } catch (e) { toast(e.message, true); }
  }

  refreshProtectList();
}

function refreshProtectList() {
  api('protect').then((r) => {
    const list = $('#prot-list');
    if (!list) return;
    if (!r.protections.length) { setHtml(list, '<div class="empty">No protections yet</div>'); return; }
    setHtml(list, r.protections.map((p) => `
      <div class="row">
        <span><b>${p.kind === 'floor' ? '<svg class="ic u24"  aria-hidden="true"><use href="#i-shield"/></svg> Floor' : '<svg class="ic u24"  aria-hidden="true"><use href="#i-lock"/></svg> Cap'} ${esc(p.marketId)}</b><br><span class="muted u11" >strike ${fmt(p.strikeUgx)} UGX • up to ${fmt(p.maxPayoutUgx)} UGX • ${p.months || Math.round((p.expiryAt - p.openedAt) / 86_400_000 / 30)} months • ends ${new Date(p.expiryAt).toLocaleDateString()}</span></span>
        <span class="badge ${p.status}">${p.status}${p.status === 'settled' && p.payoutUgx > 0 ? ` +${fmt(p.payoutUgx)}` : ''}</span>
      </div>`).join('<hr class="divider"/>'));
  }).catch(() => {});
}

const CROP_ICONS = { MAIZE: 'corn', BEANS: 'beans', COFFEE: 'coffee', RICE: 'rice', SOYBEANS: 'soy' };
function cropIcon(base) {
  const id = CROP_ICONS[base];
  return id ? `<span class="mic mic-${id}"><svg aria-hidden="true"><use href="#i-${id}"/></svg></span>` : '';
}
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#24332b';
}

/* ================= WALLET ================= */

const FAQ_ITEMS = [
  ['How does a swap work?', 'A swap converts your cash into commodity exposure (or back) in one tap at the current market price. A small fee applies and a slippage guard protects you if the price moves too much while the swap executes.'],
  ['What does “cash-settled” mean?', 'No maize, beans or coffee ever changes hands. You only earn or lose the difference between the price you opened at and the price when you closed.'],
  ['Who is on the other side of my trade?', 'The platform\u2019s automated market maker \u2014 a service that quotes both buy and sell prices continuously and takes the opposite side of trades to keep the market liquid.'],
  ['What is liquidity provision?', 'You add funds to a market pool and earn a share of that market’s trading fees. The pool’s value moves with prices, so it can also lose value (impermanent loss).'],
  ['When can I trade?', 'The market opens Monday 00:00 and closes Saturday 00:00 (East Africa Time). Outside those hours prices are paused and orders cannot fill.'],
  ['I lost my phrase — can you restore my account?', 'Your secret phrase is the only proof of ownership of a real account. Keep it offline and private. The operator cannot recover it for you.'],
];

/* ================= SETTINGS ================= */

function viewSettings(el, isUpdate) {
  const view = ['kyc', 'community', 'support', 'security', 'about', 'terms', 'guide', 'notifications', 'referral', 'prices'].includes(S.settingsView) ? S.settingsView : 'root';
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.sview !== view) {
    el.dataset.tabMatch = '1';
    el.dataset.sview = view;
    const demo = !!S.user?.demo;
    if (view === 'root') {
      const u = S.user || {};
      const kycDone = kycStepsDone();
      const kycText = kycDone >= 3 ? 'Verified' : kycDone > 0 ? `${kycDone} of 3 steps done` : 'Not started';
      el.innerHTML = `
      <div class="hero u26" >
        <span class="asset-ic u27" >${ic('user', 22)}</span>
        <div class="u28">
          <b class="u29">@${esc(u.username || '')}</b>
          <div class="muted u11" >${esc(u.country || '')} \u2022 ${esc(u.currency || '')} \u2022 ${demo ? 'Practice account' : 'Real account'}</div>
        </div>
      </div>
      <div class="sec-h">Account &amp; security</div>
      <div class="sec">
        <button class="arow" data-sv="kyc">${ic('id', 20)}<div class="g"><b>Verification</b><small>${kycText}</small><div class="kyc-track"><span class="${kycDone > 0 ? 'done' : ''}"></span><span class="${kycDone > 1 ? 'done' : ''}"></span><span class="${kycDone > 2 ? 'done' : ''}"></span></div></div></button>
        <button class="arow" data-sv="security">${ic('lock', 20)}<div class="g"><b>Security &amp; sessions</b><small>Devices</small></div></button>
        <button class="arow" data-sv="notifications">${ic('bell', 20)}<div class="g"><b>Notifications</b></div></button>
        ${S.user?.role === 'admin' ? `<button class="arow" data-adm="1">${ic('shield', 20)}<div class="g"><b>Watchtower</b><small>Admin tools \u2014 deposits, withdrawals, market</small></div></button>` : ''}
      </div>
      <div class="sec-h">Community &amp; rewards</div>
      <div class="sec">
        <button class="arow" data-sv="community">${ic('chat', 20)}<div class="g"><b>Trading community</b></div></button>
        <button class="arow" data-sv="referral">${ic('gift', 20)}<div class="g"><b>Referral &amp; rewards</b><small>Invite friends, earn XP</small></div></button>
      </div>
      <div class="sec-h">Help &amp; info</div>
      <div class="sec">
        <button class="arow" data-sv="support">${ic('info', 20)}<div class="g"><b>Support</b></div></button>
        <button class="arow" data-sv="guide">${ic('book', 20)}<div class="g"><b>User guide</b></div></button>
        <button class="arow" data-sv="terms">${ic('id', 20)}<div class="g"><b>Terms &amp; Conditions</b></div></button>
        <button class="arow" data-sv="prices">${ic('bolt', 20)}<div class="g"><b>How prices work</b><small>Price rules and adjustment log</small></div></button>
        <button class="arow" data-sv="about">${ic('globe', 20)}<div class="g"><b>About</b></div></button>
      </div>
      <div class="sec">
        <button class="arow danger" id="btn-logout">${ic('x', 20)}<div class="g"><b>Log out</b></div></button>
      </div>
`;
      $('#btn-logout').onclick = logout;
      el.querySelectorAll('[data-sv]').forEach((b) => {
        b.onclick = () => go(`#/account/${b.dataset.sv}`);
      });
      const admBtn = el.querySelector('[data-adm]');
      if (admBtn) admBtn.onclick = () => go('#/admin');
      return;
    }
    let body = '';
    if (view === 'kyc') {
      body = demo
        ? `<div class="card"><h3>ID verification</h3><p class="sub">${ic('flask')} Demo account \u2014 verification is disabled. Log out and create a real account to verify your ID and unlock higher limits.</p></div>`
        : '<div class="card"><h3>Verify your ID \u2014 higher limits</h3><div id="kyc-box" class="muted">\u2026</div></div>';
    } else if (view === 'community') {
      body = communityViewHtml();
    } else if (view === 'support') {
      body = supportViewHtml();
    } else if (view === 'notifications') {
      body = `<div class="card"><h3>Notifications</h3><p class="sub">Deposits, withdrawals, alerts.</p><div id="notif-list" class="muted u34" >\u2026</div><button id="btn-notif-read" class="btn small ghost u12" >Mark all as read</button></div>
      <div class="card u9" >
        <h3>SMS notifications</h3>
        <p class="sub">Get alerts by SMS too.</p>
        <div class="field u12" ><label>Phone (with country code)</label><input id="profile-phone" inputmode="tel" placeholder="25677xxxxxxx" /></div>
        <button id="btn-save-phone" class="btn small primary">Save phone</button>
        ${S.user?.phone && !S.user?.phoneVerified ? `
        <div class="field u9" ><label>Verify this phone \u2014 6-digit code</label><input id="phone-code" inputmode="numeric" maxlength="6" placeholder="123456" /></div>
        <div class="row u35" >
          <button id="btn-phone-code" class="btn small ghost">Send code</button>
          <button id="btn-phone-verify" class="btn small primary">Verify</button>
        </div>` : S.user?.phoneVerified ? '<p class="sub green u12" >Phone verified \u2014 SMS alerts active</p>' : ''}
      </div>`;
    } else if (view === 'referral') {
      body = `<div class="card">
        <h3>${ic('gift')} Invite &amp; earn XP</h3>
        <p class="sub">Invite a friend: you get <b>+100 XP</b>, they get <b>+50 XP</b>.</p>
        <div class="row"><span>Your code</span><b id="ref-code" class="u36">\u2026</b></div>
        <div class="row muted u11" ><span>Share link</span><code id="ref-link" class="u37">\u2026</code></div>
        <div class="row"><span>XP points</span><b class="green" id="ref-xp">\u2026</b></div>
        <div class="row"><span>Friends invited</span><b id="ref-count">\u2026</b></div>
        <button id="btn-share-ref" class="btn small ghost u12" >Share invite</button>
      </div>
      <div class="card">
        <h3>${ic('trophy')} XP leaderboard</h3>
        <div id="xp-leader-list" class="muted">\u2026</div>
      </div>
      <div class="card">
        <h3>${ic('layers')} NFT rewards \u2014 coming soon</h3>
        <p class="sub">Rewards coming soon. XP never expires.</p>
        <button class="btn small ghost u38" disabled >Redeem points \u2014 coming soon</button>
      </div>`;
    } else if (view === 'prices') {
      body = `<div class="card"><h3>${ic('bolt')} How prices work</h3>
        <p class="sub">Prices move only through supply and demand: when more traders buy, the price rises; when more sell, it falls. Every trade is against the platform's automated market maker, which quotes both sides and keeps the market liquid.</p>
        <p class="sub"><b>Risk-managing adjustments.</b> When the market is strongly one-sided, the platform can adjust its quote by up to <b>2.5%</b> to manage its risk \u2014 an adjustment can move the price against open positions \u2014 and positions that have lost <b>10% or more</b> of their margin can be closed at the adjusted price. <b>Daily range.</b> When one side of the market clearly dominates, the platform may also extend the day's move towards that day's range edge against the heavier side \u2014 in published steps of at most 2.5% each, stopping at the edge. A balanced market is left alone. Adjustments ride the normal price rule, are capped, and every one is published below as it happens.</p>
        <div id="adjust-list" class="muted u39" >\u2026</div>
      </div>`;
    } else if (view === 'terms') {
      body = `<div class="card doc"><h3>Terms &amp; Conditions</h3><div id="doc-body" class="muted">Loading\u2026</div></div>`;
    } else if (view === 'guide') {
      body = `<div class="card doc"><h3>User guide</h3><div id="doc-body" class="muted">Loading\u2026</div></div>`;
    } else if (view === 'security') {
      body = '<div class="card"><h3>Security \u2014 signed-in devices</h3><div id="sessions-box" class="muted">\u2026</div><button id="btn-signout-all" class="btn small ghost u9" >Sign out all other devices</button></div>'
        + (S.user?.demo ? '' : `<div class="card u9" ><h3>Change password</h3>
        <p class="sub">Changing your password signs out all other devices and holds withdrawals for 24 hours \u2014 a protection against stolen accounts.</p>
        <div class="field"><label>Current password</label><input id="cp-current" type="password" autocomplete="current-password" /></div>
        <div class="field"><label>New password</label><input id="cp-new" type="password" autocomplete="new-password" placeholder="8+ characters, letters and numbers" /></div>
        <div class="field"><label>Repeat new password</label><input id="cp-new2" type="password" autocomplete="new-password" /></div>
        <button id="btn-changepw" class="btn small primary">Change password</button></div>`);
    } else if (view === 'about') {
      body = `<div class="card"><h3>About AGROTRADE</h3>
        <p class="sub">AGROTRADE is a mobile-first, cash-settled price-trading venue for African agricultural commodities \u2014 maize, beans, coffee, rice and soybeans. No goods are delivered; you trade price movements only, against the platform's automated market maker, in your local currency.</p>
        <p class="muted u40" >Market hours: Monday 00:00 \u2192 Saturday 00:00 (East Africa Time). Support: open a ticket in the Support tile.</p>
        <p class="muted u11" >build ${esc(((document.querySelector('script[src*="app.js"]') || {}).src || '').split('?')[1] || 'dev')}</p>
      </div>`;
    }
    el.innerHTML = `<button id="btn-settings-back" class="btn small ghost">\u2190 Back</button>${body}`;
    $('#btn-settings-back').onclick = () => go('#/account');
    S.supOpen = null; S.supNew = false;
    const docBox = $('#doc-body');
    if (docBox) loadDoc(view === 'terms' ? 'TERMS' : 'GUIDE', view === 'terms' ? TERMS_HTML : GUIDE_HTML, docBox);
    S._kycAt = 0; S._commAt = 0; S._supAt = 0; S._notifAt = 0; S._refAt = 0;
    const shareRef = $('#btn-share-ref');
    if (shareRef) {
      shareRef.onclick = async () => {
        const link = `${location.origin}/?ref=${S.user.refCode}`;
        if (navigator.share) { try { await navigator.share({ title: 'AGROTRADE', text: 'Trade commodity prices with me on AGROTRADE:', url: link }); return; } catch (_) {} }
        try { await navigator.clipboard.writeText(link); toast('Invite link copied'); } catch (_) { toast(link); }
      };
    }
    const chatBtn = $('#btn-chat-send');
    if (chatBtn) {
      chatBtn.onclick = sendChat;
      $('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
    }
    const phoneInput = $('#profile-phone');
    if (phoneInput && phoneInput.value === '' && S.user?.phone) phoneInput.value = S.user.phone;
    const sp = $('#btn-save-phone');
    if (sp) sp.onclick = savePhone;
    const pcode = $('#btn-phone-code');
    if (pcode) pcode.onclick = async () => {
      try { await api('profile/phone/verify-request', 'POST', {}); toast('Verification code sent \u2014 check your SMS or notifications'); }
      catch (e) { toast(e.message, true); }
    };
    const pverify = $('#btn-phone-verify');
    if (pverify) pverify.onclick = async () => {
      try {
        await api('profile/phone/verify', 'POST', { code: $('#phone-code').value.trim() });
        if (S.user) S.user.phoneVerified = true;
        toast('Phone verified');
        renderTab(currentRoute().tab, false);
      } catch (e) { toast(e.message, true); }
    };
    const nr = $('#btn-notif-read');
    if (nr) nr.onclick = async () => {
      try { await api('notifications/read', 'POST', {}); S.unreadNotif = 0; updateNotifBadge(); loadNotifications(); toast('All notifications marked as read'); }
      catch (e) { toast(e.message, true); }
    };
  }
  const nowMs = Date.now();
  if (S.settingsView === 'kyc' && !S.user?.demo && nowMs - (S._kycAt || 0) > 15000) { S._kycAt = nowMs; renderKycBox(); }
  if (S.settingsView === 'community' && nowMs - (S._commAt || 0) > 5000) { S._commAt = nowMs; loadCommunity(); }
  if (S.settingsView === 'support' && nowMs - (S._supAt || 0) > 5000) { S._supAt = nowMs; loadSupport(); }
  if (S.settingsView === 'notifications' && nowMs - (S._notifAt || 0) > 5000) { S._notifAt = nowMs; loadNotifications(); }
  if (S.settingsView === 'referral' && nowMs - (S._refAt || 0) > 8000) { S._refAt = nowMs; loadReferral(); }
  if (S.settingsView === 'prices' && nowMs - (S._adjAt || 0) > 15000) { S._adjAt = nowMs; loadAdjustments(); }
  const notifPhone = $('#profile-phone');
  if (notifPhone && notifPhone.value === '' && S.user?.phone) notifPhone.value = S.user.phone;
  const sessBox = $('#sessions-box');
  if (sessBox && !sessBox.dataset.loaded) {
    sessBox.dataset.loaded = '1';
    api('auth/sessions').then((r) => {
      const bx = $('#sessions-box');
      if (!bx) return;
      setHtml(bx, r.sessions.map((s) => `
        <div class="row u11" >
          <span>${esc(String(s.ua || 'device').slice(0, 44))}<br><span class="muted">${esc(s.ip || 'unknown IP')} \u2022 ${new Date(s.createdAt).toLocaleString()}${s.current ? ' \u2022 <b class="green">this device</b>' : ''}</span></span>
        </div>`).join('<hr class="divider"/>'));
    }).catch(() => { sessBox.textContent = '\u2014'; });
  }
  const btnSo = $('#btn-signout-all');
  if (btnSo && !btnSo.dataset.wired) {
    btnSo.dataset.wired = '1';
    btnSo.onclick = async () => {
      try { const r = await api('auth/sessions/signout-all', 'POST', {}); toast(`Signed out ${r.removed} other device(s)`); go('#/account/security'); }
      catch (e) { toast(e.message, true); }
    };
  }
  const cp = $('#btn-changepw');
  if (cp && !cp.dataset.wired) {
    cp.dataset.wired = '1';
    cp.onclick = async () => {
      try {
        await api('auth/password', 'POST', { currentPassword: $('#cp-current').value, newPassword: $('#cp-new').value, confirmPassword: $('#cp-new2').value });
        toast('Password changed \u2014 other devices were signed out');
        $('#cp-current').value = ''; $('#cp-new').value = ''; $('#cp-new2').value = '';
      } catch (e) { toast(e.message, true); }
    };
  }
  const faq = $('#faq-box');
  if (faq && !faq.dataset.wired) {
    faq.dataset.wired = '1';
    faq.innerHTML = FAQ_ITEMS.map((f) => `<div><b class="faq-q">${f[0]}</b><div class="muted faq-a">${f[1]}</div></div>`).join('');
  }
}

function viewWallet(el, isUpdate) {
  const demo = !!S.user?.demo;
  const view = demo ? 'root' : (['deposit', 'withdraw', 'send', 'receive'].includes(S.walletView) ? S.walletView : 'root');
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.wview !== view) {
    el.dataset.tabMatch = '1';
    el.dataset.wview = view;
    if (demo) {
      el.innerHTML = `
      <div class="card risk-note">${ic('flask')} <b>Demo account</b> \u2014 you are trading with practice money. Deposits, withdrawals and ID verification are disabled. Log out and create a real account to trade with actual funds.</div>
      <div class="card">
        <h3>Practice balance</h3>
        <div class="stat-grid"><div class="stat"><div class="v">${fmt(S.user?.paper?.balance || 0)} UGX</div><div class="k">paper money</div></div><div class="stat"><div class="v">${(S.user?.paper?.positions || []).length}</div><div class="k">practice positions</div></div></div>
        <p class="sub u12" >Your demo trades and PnL are saved \u2014 come back any time with the same nickname.</p>
      </div>
      <div class="card"><h3>My performance</h3><div id="perf-box" class="muted">\u2026</div></div>
      <div class="card"><h3>Portfolio allocation</h3><div id="alloc-box" class="muted">\u2026</div></div>
      <div class="card"><h3>History</h3><div id="tx-list"></div></div>`;
    } else if (view === 'root') {
      el.innerHTML = `
      <div class="bank-card" id="bank-card">
        <div class="row u43" >
          <div class="emv-chip" aria-hidden="true"></div>
          <span class="bank-card-brand">AGROTRADE</span>
        </div>
        <div class="bank-balance-row">
          <div>
            <div class="bank-label">Balance</div>
            <div class="bank-balance"><span id="wallet-big-balance">${S.hideBalance ? '\u2022\u2022\u2022\u2022\u2022\u2022' : money(S.user?.balance || 0)}</span></div>
          </div>
          <button id="btn-eye" class="eye-btn" title="Show or hide balance"><svg class="ic" aria-hidden="true"><use href="#i-eye"/></svg></button>
        </div>
        <div class="bank-sub" id="wallet-chip-state">loading wallet\u2026</div>
      </div>
      <div class="acts">
        <button class="act" data-wv="deposit"><svg aria-hidden="true"><use href="#i-deposit"/></svg>Deposit</button>
        <button class="act" data-wv="send"><svg aria-hidden="true"><use href="#i-share"/></svg>Send</button>
        <button class="act" data-wv="withdraw"><svg aria-hidden="true"><use href="#i-withdraw"/></svg>Withdraw</button>
        <button class="act" data-wv="swap"><svg aria-hidden="true"><use href="#i-swap"/></svg>Swap</button>
      </div>
      <div id="pending-deps" class="u9"></div>
      <div class="card u9" >
        <h3>Assets</h3>
        <div id="assets-box" class="muted">\u2026</div>
      </div>
      <div class="card"><h3>My performance</h3><div id="perf-box" class="muted">\u2026</div></div>
      <div class="card"><h3>Portfolio allocation</h3><div id="alloc-box" class="muted">\u2026</div></div>
      <div class="card"><h3>History</h3><div id="tx-list"></div></div>`;
      el.querySelectorAll('[data-wv]').forEach((b) => {
        b.onclick = () => {
          const v = b.dataset.wv;
          if (v === 'swap') return go('#/trade/swap');
          if (v === 'deposit') S.depMode = null;
          if (v === 'send') S.sendMode = null;
          go('#/wallet/' + v);
        };
      });
      const eye = $('#btn-eye');
      if (eye) eye.onclick = () => {
        S.hideBalance = !S.hideBalance;
        localStorage.setItem('agro_hide_balance', S.hideBalance ? '1' : '');
        renderTab('wallet', true);
      };
      loadCryptoAssets();
      loadPendingDeps();
    } else {
      let body = '';
      if (view === 'deposit' && S.depMode !== 'external') {
        body = `
        <div class="card">
          <h3>Add funds</h3>
          <p class="sub">Choose a method.</p>
          <div class="tile-grid u9" >
            <button class="tile" data-dep="internal">
              <b>In-app deposit</b>
              <span class="muted">Receive from another AGROTRADE user \u2014 share your wallet address or QR</span>
            </button>
            <button class="tile" data-dep="external">
              <b>From an external exchange</b>
              <span class="muted">Send USDT from Binance, OKX or any wallet to the AGROTRADE deposit addresses</span>
            </button>
          </div>
        </div>`;
      } else if (view === 'deposit') {
        body = `
        <div class="card">
          <h3>Deposit from an external exchange</h3>
          <p class="sub">Send USDT from Binance, OKX or any wallet to your address below. It is credited automatically once the network confirms it.</p>
          <div id="dep-addr-list" class="u9"></div>
          <div class="muted u44" id="dep-limit-note" ></div>
          <div id="dep-manual"><div class="field u9" ><label>Sent on another network? Paste the TxID</label><div class="seg" id="dep-asset-seg"></div></div>
          <div class="field"><label>Amount you sent (USD)</label><input id="dep-usd" type="number" step="any" inputmode="decimal" placeholder="50" /></div>
          <div class="field"><label>Transaction hash (TxID)</label><input id="dep-hash" placeholder="paste the full TxID" /><div class="muted u10" >Transfers inside an exchange (by UID or Pay ID) have no TxID \u2014 withdraw on-chain first, then submit the on-chain hash.</div></div>
          <div class="muted u40" id="dep-crypto-note" ></div>
          <button id="btn-deposit" class="btn primary">Submit deposit</button></div>
          <div id="my-deposits" class="u9"></div>
        </div>`;
      } else if (view === 'receive') {
        const w0 = (S.user?.wallets || [])[0] || {};
        body = `
        <div class="card">
          <h3>Receive money</h3>
          <p class="sub">Share your AGROTRADE wallet address with another user \u2014 they tap Send, enter this address and the amount, and the money lands in your wallet instantly.</p>
          <div class="field u9" ><label>Your AGROTRADE wallet address</label><div class="row"><code id="agt-addr" class="u45">${esc(w0.address || '\u2014')}</code><button id="btn-copy-agt" class="btn small ghost">Copy</button></div></div>
          <div class="field"><label>Scan the QR from another AGROTRADE phone</label><div id="agt-qr" class="qr-box"></div></div>
        </div>`;
      } else if (view === 'withdraw') {
        body = `
        <div class="card">
          <h3>Withdraw</h3>
          <p class="sub">For your security, sending money is confirmed with words from your secret phrase. The operator then pays your USDT on-chain from the Admin Treasury.</p>
          <div class="field u9" ><label>Asset</label><div class="seg" id="wd-asset-seg"></div></div>
          <div class="field"><label>Your wallet address (must match the network)</label><input id="wd-addr" placeholder="paste your address" class="u11" /></div>
          <div class="field"><label>Amount (USD)</label><input id="wd-usd" type="number" step="any" inputmode="decimal" placeholder="50" /><div class="muted u10"  id="wd-crypto-note"></div></div>
          <button id="btn-withdraw-crypto" class="btn ghost">Continue \u2014 verify with phrase</button>
          <div id="wd-confirm" class="hidden"></div>
          <div id="my-withdrawals" class="u9"></div>
        </div>`;
      } else if (view === 'send' && S.sendMode !== 'app') {
        body = `
        <div class="card">
          <h3>Send funds</h3>
          <p class="sub">Choose where to send.</p>
          <div class="tile-grid u9" >
            <button class="tile" data-send="app">
              <b>In-app send</b>
              <span class="muted">Send money to another AGROTRADE user by username, email or AGT address</span>
            </button>
            <button class="tile" data-send="withdraw">
              <b>Withdrawal</b>
              <span class="muted">Cash out \u2014 paid in USDT on-chain to your own wallet address</span>
            </button>
          </div>
        </div>`;
      } else if (view === 'send') {
        body = `
        <div class="card">
          <h3>Send to another user</h3>
          <p class="sub">Send money instantly to any AGROTRADE account \u2014 confirmed with words from your connected wallet's phrase.</p>
          <div class="field u9" ><label>Recipient username, email or AGT address</label><input id="tr-to" placeholder="@username, their email or AGT\u2026" autocapitalize="none" /></div>
          <div class="field"><label>Amount (${esc(S.user?.currency || 'UGX')})</label><input id="tr-amount" type="number" step="any" inputmode="decimal" placeholder="5000" /><div class="muted u10"  id="tr-note"></div></div>
          <button id="btn-transfer" class="btn ghost">Continue \u2014 verify with phrase</button>
          <div id="tr-confirm" class="hidden"></div>
        </div>`;
      }
      el.innerHTML = `<button id="btn-wallet-back" class="btn small ghost">\u2190 Wallet</button>${body}`;
      $('#btn-wallet-back').onclick = () => go('#/wallet');
      const db = $('#btn-deposit');
      if (db) db.onclick = submitDeposit;
      const wb = $('#btn-withdraw-crypto');
      if (wb) wb.onclick = prepareWithdrawal;
      const tb = $('#btn-transfer');
      if (tb) {
        tb.onclick = prepareTransfer;
        $('#tr-amount').addEventListener('input', () => {
          const note = $('#tr-note');
          if (note) note.textContent = Number($('#tr-amount').value || 0) > 0 ? `\u2248 ${fmt(toUgx(Number($('#tr-amount').value)))} UGX` : '';
        });
      }
      const ca = $('#btn-copy-agt');
      if (ca) ca.onclick = async () => {
        const ad = $('#agt-addr');
        try { await navigator.clipboard.writeText(ad.textContent); toast('Wallet address copied'); } catch (_) { toast('Copy failed \u2014 select the address manually', true); }
      };
      const aq = $('#agt-qr');
      const agtAddr = ((S.user?.wallets || [])[0] || {}).address;
      if (aq && agtAddr) {
        try {
          const qr = window.qrcode(0, 'M');
          qr.addData(agtAddr);
          qr.make();
          aq.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
        } catch (_) { aq.innerHTML = '<span class="muted u40" >QR unavailable \u2014 share the address instead</span>'; }
      }
      if (view === 'deposit') { renderExternalAddresses(); loadCryptoAssets(); }
      if (view === 'withdraw') loadWdCryptoAssets();
      S.depAsset = S.depAsset || null;
    }
  }
  if (!demo) {
    const bb = $('#wallet-big-balance');
    if (bb && S.user) bb.textContent = S.hideBalance ? '\u2022\u2022\u2022\u2022\u2022\u2022' : money(S.user.balance || 0);
    const ab = $('#assets-box');
    if (ab) {
      const cash = S.user?.balance || 0;
      const rows = [`<div class="asset-row"><span class="asset-ic cash">\u20a6</span><span class="asset-name"><b>Cash</b><br><span class="muted u40" >UGX \u2022 trading balance</span></span><span class="asset-amt"><b>${fmt(cash)}</b> ${esc(S.user?.currency || 'UGX')}</span></div>`];
      (S.cryptoAssets || []).forEach((a) => rows.push(`<div class="asset-row"><span class="asset-ic">\u20bf</span><span class="asset-name"><b>USDT ${esc(a.network.split(' ')[0] || a.id.replace('USDT-', ''))}</b><br><span class="muted u40" >${esc(a.network)}</span></span></div>`));
      setHtml(ab, rows.join('') || '<div class="empty">Loading assets\u2026</div>');
    }
    const w0 = (S.user?.wallets || [])[0];
    if (w0) {
      const st = $('#wallet-chip-state');
      if (st) st.textContent = `Main wallet \u2022 @${esc(S.user?.username || '')}`;
      const ad = $('#agt-addr');
      if (ad && w0.address && ad.textContent !== w0.address) ad.textContent = w0.address;
    }
  }
  const perf = S.perf;
  const pb = $('#perf-box');
  if (pb && perf) {
    setHtml(pb, `
      <div class="stat-grid">
        <div class="stat"><div class="v ${perf.pnlTotalUgx >= 0 ? 'green' : 'red'}">${perf.pnlTotalUgx >= 0 ? '+' : ''}${fmt(perf.pnlTotalUgx)}</div><div class="k">Total PnL (UGX)</div></div>
        <div class="stat"><div class="v">${perf.winRatePct}%</div><div class="k">Win rate</div></div>
        <div class="stat"><div class="v">${perf.closedTrades}</div><div class="k">Closed trades</div></div>
        <div class="stat"><div class="v">${fmt(perf.bestUgx)}</div><div class="k">Best trade</div></div>
        <div class="stat"><div class="v">${fmt(perf.worstUgx)}</div><div class="k">Worst trade</div></div>
      </div>`);
  }
  const alloc = $('#alloc-box');
  if (alloc) {
    const PALETTE = ['#22c55e', '#3b82f6', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6'];
    const cash = S.user?.demo ? (S.user?.paper?.balance || 0) : (S.user?.balance || 0);
    const pos = S.user?.demo ? (S.user?.paper?.positions || []) : (S.user?.positions || []);
    const parts = cash > 0 ? [{ label: 'Cash', value: cash, color: PALETTE[0] }] : [];
    pos.forEach((p) => {
      if (!p.pair || !p.qtyBase || p.qtyBase <= 0) return;
      const mm = S.markets.find((x) => x.id === p.pair);
      const val = p.qtyBase * (mm ? mm.priceUgx : (p.entryUgx || 0));
      if (val <= 0) return;
      const ex = parts.find((x) => x.label === p.pair);
      if (ex) ex.value += val;
      else parts.push({ label: p.pair, value: val, color: PALETTE[parts.length % PALETTE.length] });
    });
    const total = parts.reduce((a, x) => a + x.value, 0);
    if (total <= 0) setHtml(alloc, '<div class="empty">No funds or positions yet</div>');
    else {
      const C = 2 * Math.PI * 48;
      let off = 0;
      const segs = parts.map((x) => {
        const frac = x.value / total;
        const seg = `<circle r="48" cx="60" cy="60" fill="none" stroke="${x.color}" stroke-width="16" stroke-dasharray="${(frac * C).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-off * C).toFixed(2)}" transform="rotate(-90 60 60)"/>`;
        off += frac;
        return seg;
      }).join('');
      setHtml(alloc, `
        <div class="row alloc-row">
          <svg width="120" height="120" viewBox="0 0 120 120" class="alloc-svg">${segs}</svg>
          <div class="alloc-legend">${parts.map((x) => `<div class="row"><span><span class="lg-chip" data-c="${x.color}"></span>${esc(x.label)}</span><span>${((x.value / total) * 100).toFixed(1)}% \u2022 ${fmt(x.value)}</span></div>`).join('')}</div>
        </div>`);
      // Colors are applied via CSSOM (not inline style attributes) so the
      // strict CSP (style-src 'self') holds.
      alloc.querySelectorAll('.lg-chip').forEach((el) => { el.style.background = el.dataset.c || 'var(--muted)'; });
    }
  }
  const tx = $('#tx-list');
  if (tx) {
    const txs = (S.user?.txs || []).slice(0, 60);
    if (!txs.length) setHtml(tx, '<div class="empty">No activity yet</div>');
    else {
      const TX_ICONS = { shock_close: 'bolt', trade_open: 'swap', trade_close: 'swap', deposit: 'deposit', withdraw_pending: 'withdraw', lp_add: 'drop', lp_remove: 'drop', vault_join: 'vault', vault_leave: 'vault', protect_buy: 'shield', protect_payout: 'shield' };
      const groups = new Map();
      for (const t of txs) {
        const key = new Date(t.t).toDateString();
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(t);
      }
      let rows = '';
      for (const [key, list] of groups) {
        rows += `<div class="day-h">${dayLabel(new Date(key))}</div>`;
        rows += list.map((t) => {
          const idx = txs.indexOf(t);
          const isPaper = (t.meta && t.meta.paper) || t.type === 'paper_close' || t.type === 'paper_auto';
          const icon = isPaper ? ic('flask') : (TX_ICONS[t.type] ? ic(TX_ICONS[t.type]) : ic('clock'));
          return `
      <div class="txrow" data-txi="${idx}">
        ${icon}
        <div class="g">${esc(t.note || t.type)}<small>${new Date(t.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${isPaper ? ' \u2022 practice money' : ''}</small></div>
        <span class="amt ${t.amount >= 0 ? 'green' : 'red'}">${t.amount >= 0 ? '+' : ''}${money(t.amount)}</span>
      </div>`;
        }).join('');
      }
      setHtml(tx, `<div class="sec u46" >${rows}</div>`);
      tx.querySelectorAll('[data-txi]').forEach((row) => {
        row.onclick = () => txReceipt(txs[Number(row.dataset.txi)]);
      });
    }
  }
  const deps = $('#my-deposits');
  if (deps) {
    api('deposits').then((r) => {
      setHtml(deps, r.deposits.slice(0, 5).map((d) => `
        <div class="row u42" >
          <span>${money(d.amount)} \u2022 ${esc(assetNetwork(d.asset))} \u2022 <code>${esc(d.txId)}</code></span>
          <span class="badge ${d.status}">${d.status}</span>
        </div>`).join(''));
    }).catch(() => {});
  }
  const wds = $('#my-withdrawals');
  if (wds) {
    api('withdrawals').then((r) => {
      setHtml(wds, r.withdrawals.slice(0, 5).map((w) => `
        <div class="row u42" >
          <span>${w.method === 'crypto' ? `\u20bf ${w.asset} ($${w.amountUsd}) \u2192 <code class="u40">${esc(String(w.address).slice(0, 12))}\u2026</code>${w.txId ? ` <a class="link" href="${esc(w.explorer || '#')}" target="_blank" rel="noopener">tx \u2197</a>` : ''}` : `${money(w.amount)} \u2192 ${esc(w.phone)}`}</span>
          <span class="badge ${w.status}">${w.status}</span>
        </div>`).join(''));
    }).catch(() => {});
  }
  const depCur = cur();
  document.querySelectorAll('.dep-cur, .wd-cur').forEach((x) => { x.textContent = depCur; });
}


/* ================= COMMUNITY + SUPPORT (chat UI) ================= */
const timeHM = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function dayLabel(t) {
  const d = new Date(t), today = new Date();
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((start(today) - start(d)) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}
function ago(t) {
  const s = Math.max(1, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 604800) return `${Math.floor(s / 86400)}d`;
  return new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function avatarHtml(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `<span class="av av-h${h % 12}">${esc(String(name).charAt(0).toUpperCase() || '?')}</span>`;
}
/* shared: list of messages -> bubbles with day separators and grouping.
   items: [{ id, t, who, text, mine, system }] in chronological order */
function bubblesHtml(items, opts = {}) {
  let out = '', lastDay = '', prev = null;
  for (const m of items) {
    const day = dayLabel(m.t);
    if (day !== lastDay) { out += `<div class="day-sep"><span>${esc(day)}</span></div>`; lastDay = day; prev = null; }
    const grouped = prev && prev.who === m.who && m.t - prev.t < 5 * 60 * 1000;
    out += `<div class="msg ${m.mine ? 'mine' : 'theirs'}${grouped ? ' grouped' : ''}">
      ${!m.mine && opts.avatars ? (grouped ? '<span class="av-gap"></span>' : avatarHtml(m.who)) : ''}
      <div class="msg-main">
        ${!m.mine && !grouped ? `<div class="msg-who">${m.system ? `${ic('shield', 12)} ` : ''}${esc(m.label || m.who)}</div>` : ''}
        <div class="bubble">${esc(m.text).replace(/\n/g, '<br>')}<span class="msg-t">${timeHM(m.t)}${opts.del && m.id ? ` <button class="msg-del" data-delmsg="${esc(m.id)}" aria-label="Delete message">${ic('x', 11)}</button>` : ''}</span></div>
      </div>
    </div>`;
    prev = m;
  }
  return out;
}
function stickyScroll(box, html, force) {
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  if (box.dataset.html === html && !force) return;
  box.dataset.html = html;
  box.innerHTML = html;
  if (force || nearBottom) box.scrollTop = box.scrollHeight;
}

/* ---------- community: multi-room chat ---------- */
async function loadRooms() {
  try {
    const r = await api('rooms');
    S._rooms = r;
    const chips = $('#room-chips');
    if (chips && r.rooms) {
      chips.innerHTML = r.rooms.map((room) => {
        const label = room.flag ? `${room.flag} ${esc(room.name)}` : esc(room.name);
        return `<button class="room-chip${S.room === room.id ? ' on' : ''}${room.kind === 'staff' ? ' staff' : ''}" data-room="${room.id}">${label}</button>`;
      }).join('');
      chips.onclick = (e) => {
        const b = e.target.closest('[data-room]');
        if (!b || b.dataset.room === S.room) return;
        S.room = b.dataset.room;
        S.roomReply = null;
        chips.querySelectorAll('[data-room]').forEach((x) => x.classList.toggle('on', x.dataset.room === S.room));
        const list = $('#community-list');
        if (list) { delete list.dataset.loaded; list.innerHTML = '<div class="chat-empty">…</div>'; }
        loadCommunity(true);
      };
    }
  } catch (_) { /* ignore */ }
}

function roomMsgHtml(m, opts) {
  const mine = m.username === S.user?.username;
  const reply = m.replyTo
    ? `<div class="msg-quote"><b>@${esc(m.replyTo.username)}</b> ${esc(String(m.replyTo.text).slice(0, 80))}</div>`
    : '';
  const reactions = Object.entries(m.reactions || {})
    .map(([emoji, users]) => `<button class="react${users.includes(S.user?.username) ? ' mine' : ''}" data-react="${esc(m.id)}" data-emoji="${esc(emoji)}">${esc(emoji)} ${users.length}</button>`)
    .join('');
  const canModerate = opts.canModerate;
  const actions = [
    opts.canPost ? `<button class="msg-act" data-replyto="${esc(m.id)}" title="Reply">${ic('reply', 12)}</button>` : '',
    opts.canPost ? `<span class="react-add" data-openreact="${esc(m.id)}">😊</span>` : '',
    !mine ? `<button class="msg-act" data-report="${esc(m.id)}" title="Report">${ic('flag', 12)}</button>` : '',
    canModerate ? `<button class="msg-act" data-pin="${esc(m.id)}" title="Pin">${ic('pin', 12)}</button>` : '',
    canModerate ? `<button class="msg-act" data-delmsg="${esc(m.id)}" title="Delete">${ic('x', 12)}</button>` : '',
  ].join('');
  return `<div class="msg ${mine ? 'mine' : 'theirs'}">
    ${!mine && opts.avatars ? avatarHtml(m.username) : ''}
    <div class="msg-main">
      ${!mine ? `<div class="msg-who">${esc(m.username)}</div>` : ''}
      <div class="bubble">${reply}${esc(m.text).replace(/\n/g, '<br>')}<span class="msg-t">${timeHM(m.t)}${actions}</span></div>
      ${reactions ? `<div class="msg-reacts">${reactions}</div>` : ''}
    </div>
  </div>`;
}

async function loadCommunity(force) {
  const list = $('#community-list');
  if (!list) return;
  // always refresh the room list: the view is re-rendered on every visit and
  // the chips carry their click handlers, so they must be rebuilt and rebound
  await loadRooms();
  const roomId = S.room || 'global';
  try {
    const r = await api(`rooms/${roomId}`);
    if (!$('#community-list')) return;
    const items = r.messages.slice().reverse();
    const first = !list.dataset.loaded;
    list.dataset.loaded = '1';
    const cnt = $('#chat-count');
    if (cnt) cnt.textContent = r.room?.name || '';
    const head = $('#chat-head-name');
    if (head) head.textContent = r.room?.name || '';
    const pinnedHtml = r.pinned?.length
      ? `<div class="pin-banner">${ic('pin', 13)}${r.pinned.map((p) => `<span>${esc(p.text).slice(0, 120)}</span>`).join('')}${r.canModerate ? `<button class="msg-act" data-unpin="${r.pinned.map((p) => p.id).join(',')}" title="Unpin all">${ic('x', 12)}</button>` : ''}</div>`
      : '';
    const rules = $('#chat-rules-line');
    if (rules && r.room?.desc) rules.textContent = r.room.desc;
    const body = items.length
      ? items.map((m) => roomMsgHtml(m, { avatars: true, canPost: r.canPost, canModerate: r.canModerate })).join('')
      : `<div class="chat-empty">${ic('chat', 28)}<b>No messages yet</b><span>Be the first to say hello.</span></div>`;
    const html = pinnedHtml + body;
    stickyScroll(list, html, force || first);
    list.parentElement.dataset.canpost = r.canPost ? '1' : '';
    list.parentElement.dataset.canmod = r.canModerate ? '1' : '';
    list.onclick = async (e) => {
      const box = list.parentElement;
      const react = e.target.closest('[data-react]');
      const openreact = e.target.closest('[data-openreact]');
      const rep = e.target.closest('[data-report]');
      const del = e.target.closest('[data-delmsg]');
      const pin = e.target.closest('[data-pin]');
      const unpin = e.target.closest('[data-unpin]');
      const reply = e.target.closest('[data-replyto]');
      if (react) {
        try { await api(`rooms/${roomId}/messages/${react.dataset.react}/react`, 'POST', { emoji: react.dataset.emoji }); loadCommunity(); } catch (err) { toast(err.message, true); }
      } else if (openreact) {
        showReactPicker(openreact.dataset.openreact);
      } else if (rep) {
        try { await api(`rooms/${roomId}/messages/${rep.dataset.report}/report`, 'POST', {}); toast('Reported to the moderators'); } catch (err) { toast(err.message, true); }
      } else if (del && box.dataset.canmod) {
        try { await api(`rooms/${roomId}/messages/${del.dataset.delmsg}`, 'DELETE'); loadCommunity(); } catch (err) { toast(err.message, true); }
      } else if (pin && box.dataset.canmod) {
        try { await api(`rooms/${roomId}/pin`, 'POST', { messageId: pin.dataset.pin }); loadCommunity(true); toast('Pinned'); } catch (err) { toast(err.message, true); }
      } else if (unpin && box.dataset.canmod) {
        try {
          for (const pid of unpin.dataset.unpin.split(',')) await api(`rooms/${roomId}/pin/${pid}`, 'DELETE');
          loadCommunity(true);
        } catch (err) { toast(err.message, true); }
      } else if (reply && box.dataset.canpost) {
        const src = items.find((m) => m.id === reply.dataset.replyto);
        if (src) { S.roomReply = { id: src.id, username: src.username, text: src.text }; renderRoomReplyBar(); const inp = $('#chat-input'); if (inp) inp.focus(); }
      }
    };
  } catch (err) {
    if (err && /403|private/i.test(String(err.message))) { S.room = 'global'; }
  }
}

function showReactPicker(messageId) {
  const reactions = (S._rooms?.reactions || ['👍', '❤️', '😂', '😮', '😢', '🔥']);
  const bar = $('#react-picker');
  if (!bar) return;
  bar.innerHTML = reactions.map((em) => `<button data-pick="${esc(em)}" data-for="${esc(messageId)}">${esc(em)}</button>`).join('');
  bar.classList.add('open');
  bar.onclick = async (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    bar.classList.remove('open');
    bar.innerHTML = '';
    try { await api(`rooms/${S.room}/messages/${b.dataset.for}/react`, 'POST', { emoji: b.dataset.pick }); loadCommunity(); } catch (err) { toast(err.message, true); }
  };
}

function renderRoomReplyBar() {
  const bar = $('#reply-bar');
  if (!bar) return;
  if (!S.roomReply) { bar.innerHTML = ''; bar.classList.remove('open'); return; }
  bar.classList.add('open');
  bar.innerHTML = `<div class="reply-prev"><span>↩ @${esc(S.roomReply.username)}: ${esc(String(S.roomReply.text).slice(0, 60))}</span><button id="btn-reply-cancel" class="msg-act">${ic('x', 13)}</button></div>`;
  $('#btn-reply-cancel').onclick = () => { S.roomReply = null; renderRoomReplyBar(); };
}

async function sendChat() {
  const inp = $('#chat-input');
  const text = inp ? inp.value.trim() : '';
  if (!text) return;
  const btn = $('#btn-chat-send');
  if (btn) btn.disabled = true;
  try {
    await api(`rooms/${S.room || 'global'}/messages`, 'POST', { text, replyTo: S.roomReply?.id || null });
    if (inp) { inp.value = ''; inp.focus(); }
    S.roomReply = null;
    renderRoomReplyBar();
    await loadCommunity(true);
  } catch (e) { toast(e.message, true); }
  if (btn) btn.disabled = false;
}

function communityViewHtml() {
  const demo = !!S.user?.demo;
  const staff = S.user?.role === 'admin' || S.user?.role === 'support';
  S.room = S.room || 'global';
  return `<div class="chat-card">
    <div class="chat-head">
      <span class="chat-head-ic">${ic('chat', 20)}</span>
      <div class="chat-head-t"><b id="chat-head-name">Community</b><small id="chat-count">Pick a room</small></div>
    </div>
    <div id="room-chips" class="room-chips"></div>
    <div class="chat-rules">${ic('shield', 13)} <span id="chat-rules-line">Be respectful. Never share your phrase, PIN or payment details.</span></div>
    <div id="community-list" class="chat-list" aria-live="polite"></div>
    <div id="react-picker" class="react-picker"></div>
    <div id="reply-bar" class="reply-bar"></div>
    ${demo
      ? '<div class="chat-closed">Practice accounts can read the chat but cannot post. Create a real account to join in.</div>'
      : `<div class="chat-bar"><input id="chat-input" placeholder="Message the room" maxlength="500" autocomplete="off" enterkeyhint="send" /><button id="btn-chat-send" class="send-btn" aria-label="Send">${ic('arrow-up', 20)}</button></div>`}
    ${staff ? '<div class="chat-staff-note">You are signed in as staff — you can moderate and see the private staff room.</div>' : ''}
  </div>`;
}

/* ---------- support ---------- */
const SUP_TOPICS = ['Deposit', 'Withdrawal', 'Account', 'Trading', 'KYC', 'Other'];
const SUP_STATUS_LABELS = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved', closed: 'Closed' };
const supSeen = () => { try { return JSON.parse(localStorage.getItem('agro_sup_seen') || '{}'); } catch (_) { return {}; } };
const supMarkSeen = (t) => { const s = supSeen(); s[t.id] = t.messages.length; try { localStorage.setItem('agro_sup_seen', JSON.stringify(s)); } catch (_) { /* ignore */ } };

function supportViewHtml() {
  return `<div id="support-box" class="sup-box"><div class="chat-empty muted">Loading…</div></div>
    <div class="sec-h">Frequently asked</div>
    <div class="card" id="faq-box"></div>`;
}

async function loadSupport() {
  if (!$('#support-box')) return;
  try {
    const r = await api('support');
    if (!$('#support-box')) return;
    S._sup = r;
    if (S.supNew) return; // never wipe a form being typed
    if (S.supOpen) {
      const t = r.tickets.find((x) => x.id === S.supOpen);
      if (t) return updateSupportThread(t, r.isAdmin);
      S.supOpen = null;
    }
    renderSupportList();
  } catch (_) { /* ignore */ }
}

const pageBack = (show) => { const b = $('#btn-settings-back'); if (b) b.classList.toggle('hidden', !show); };

function renderSupportList() {
  const box = $('#support-box');
  pageBack(true);
  const r = S._sup;
  if (!box || !r) return;
  const seen = supSeen();
  const staff = !!r.staff;
  const statusOf = (t) => t.status || 'open';
  const isActive = (t) => ['open', 'in_progress'].includes(statusOf(t));
  const active = r.tickets.filter((t) => isActive(t));
  const done = r.tickets.filter((t) => !isActive(t));
  const f = S.supFilter === 'closed' ? 'closed' : 'open';
  const shown = f === 'open' ? active : done;
  const prioBadge = (p) => p && p !== 'normal' ? ` <span class="sup-prio ${p}">${p === 'urgent' ? '!! ' : ''}${esc(p)}</span>` : '';
  const catChip = (c) => c ? `<span class="sup-cat">${esc(c)}</span>` : '';
  const row = (t) => {
    const last = t.messages[t.messages.length - 1] || {};
    const unread = !staff && last.by === 'admin' && t.messages.length > (seen[t.id] || 0);
    const st = statusOf(t);
    const prev = String(last.text || '').replace(/\s+/g, ' ');
    return `<button class="tk" data-ticket="${esc(t.id)}">
      <span class="tk-ic ${isActive(t) ? 'open' : ''}">${ic(isActive(t) ? 'chat' : 'check', 18)}</span>
      <span class="tk-main">
        <span class="tk-top"><b>#${t.number || '?'} ${esc(t.subject)}</b><small>${ago(last.t || t.createdAt)}</small></span>
        <span class="tk-prev">${catChip(t.category)}${prioBadge(t.priority)} <span class="sup-status ${st}">${SUP_STATUS_LABELS[st] || st}</span>${t.assignedTo && staff ? ` · <em>@${esc(t.assignedTo)}</em>` : ''} · ${staff ? `<em>@${esc(t.username)}</em> · ` : ''}${last.by === 'admin' ? 'Support: ' : (staff ? '' : 'You: ')}${esc(prev.slice(0, 60))}${prev.length > 60 ? '…' : ''}</span>
      </span>
      ${unread ? '<span class="tk-dot" aria-label="New reply"></span>' : ''}
    </button>`;
  };
  box.innerHTML = `
    <div class="sup-top">
      <div class="seg sup-seg">
        <button data-f="open" class="${f === 'open' ? 'active' : ''}">Open${active.length ? ` (${active.length})` : ''}</button>
        <button data-f="closed" class="${f === 'closed' ? 'active' : ''}">Done${done.length ? ` (${done.length})` : ''}</button>
      </div>
      <button id="btn-support-new" class="btn small">+ New request</button>
    </div>
    ${staff ? `<div class="sup-staff-note">${ic('shield', 12)} Staff view — you see every ticket. Reply to a ticket to claim it.</div>` : ''}
    ${shown.length
      ? `<div class="sec tk-list">${shown.map(row).join('')}</div>`
      : `<div class="chat-empty">${ic('phone', 28)}<b>${f === 'open' ? 'No open requests' : 'Nothing closed yet'}</b><span>${f === 'open' ? 'Need help? Send us a request and we will reply here.' : 'Resolved requests appear here.'}</span></div>`}`;
  box.onclick = (e) => {
    const fb = e.target.closest('[data-f]');
    const tk = e.target.closest('[data-ticket]');
    if (fb) { S.supFilter = fb.dataset.f; renderSupportList(); }
    else if (tk) { S.supOpen = tk.dataset.ticket; const t = S._sup.tickets.find((x) => x.id === S.supOpen); if (t) renderSupportThread(t, S._sup.isAdmin); }
    else if (e.target.closest('#btn-support-new')) { S.supNew = true; renderSupportNew(); }
  };
}

function renderSupportNew(topic = '') {
  const box = $('#support-box');
  if (!box) return;
  pageBack(false);
  box.onclick = null;
  let chosen = topic;
  box.innerHTML = `
    <div class="thread-head"><button id="btn-sup-back" class="ib" aria-label="Back">${ic('back', 22)}</button><div class="thread-t"><b>New request</b><small>We reply here in the app</small></div></div>
    <div class="card">
      <div class="field"><label>Topic</label><div class="chips" id="sup-topics">${SUP_TOPICS.map((t) => `<button class="chip2${t === topic ? ' on' : ''}" data-topic="${t}">${t}</button>`).join('')}</div></div>
      <div class="field"><label for="sup-subject">Subject</label><input id="sup-subject" placeholder="Short summary" maxlength="120" value="${esc(topic ? topic + ': ' : '')}" /></div>
      <div class="field"><label for="sup-text">Details</label><textarea id="sup-text" rows="5" placeholder="What happened, when, and any amounts involved" maxlength="1000"></textarea></div>
      <div id="sup-error" class="error"></div>
      <button id="btn-sup-send" class="btn primary u19">Send request</button>
    </div>`;
  const leave = () => { S.supNew = false; loadSupport(); renderSupportList(); };
  $('#btn-sup-back').onclick = leave;
  $('#sup-topics').onclick = (e) => {
    const b = e.target.closest('[data-topic]');
    if (!b) return;
    chosen = b.dataset.topic;
    box.querySelectorAll('[data-topic]').forEach((x) => x.classList.toggle('on', x === b));
    const s = $('#sup-subject');
    if (!s.value.trim() || SUP_TOPICS.some((t) => s.value === t + ': ')) s.value = b.dataset.topic + ': ';
    s.focus();
  };
  $('#btn-sup-send').onclick = async () => {
    const se = $('#sup-error'); se.textContent = '';
    const btn = $('#btn-sup-send'); btn.disabled = true;
    try {
      const r = await api('support', 'POST', { subject: $('#sup-subject').value.trim(), text: $('#sup-text').value.trim(), category: chosen });
      toast('Request sent');
      S.supNew = false; S.supFilter = 'open';
      await loadSupport();
      const t = S._sup?.tickets.find((x) => x.id === r.ticket?.id);
      if (t) { S.supOpen = t.id; renderSupportThread(t, S._sup.isAdmin); } else renderSupportList();
    } catch (e) { se.textContent = e.message; btn.disabled = false; }
  };
}

function supportItems(t, isAdmin) {
  return t.messages.map((m) => ({
    t: m.t, who: m.by === 'admin' ? 'support' : t.username, label: m.by === 'admin' ? 'Support' : `@${t.username}`,
    system: m.by === 'admin', text: m.text, mine: isAdmin ? m.by === 'admin' : m.by === 'user',
  }));
}

function renderSupportThread(t, isAdmin) {
  const box = $('#support-box');
  if (!box) return;
  pageBack(false);
  supMarkSeen(t);
  const st = t.status || 'open';
  const closed = st === 'closed';
  box.onclick = null;
  const staffBar = isAdmin && !closed
    ? `<div class="sup-staff-bar">
        <div class="sup-staff-row">
          ${st === 'open' ? `<button class="btn small" data-supstatus="in_progress">Start working</button>` : ''}
          ${st !== 'resolved' ? `<button class="btn small primary" data-supstatus="resolved">Mark resolved</button>` : ''}
          <button class="btn small ghost" data-supstatus="closed">Close</button>
        </div>
        <div class="sup-staff-row">
          <button class="btn small ghost" data-supassign>${t.assignedTo === S.user?.username ? 'Release' : 'Assign to me'}</button>
          <select id="sup-prio" class="sup-prio-sel" aria-label="Priority">
            ${['low', 'normal', 'high', 'urgent'].map((p) => `<option value="${p}"${(t.priority || 'normal') === p ? ' selected' : ''}>${p}</option>`).join('')}
          </select>
        </div>
      </div>`
    : '';
  box.innerHTML = `
    <div class="thread-head">
      <button id="btn-sup-back" class="ib" aria-label="Back to requests">${ic('back', 22)}</button>
      <div class="thread-t"><b>#${t.number || '?'} ${esc(t.subject)}</b><small>${esc(t.category || 'Other')}${t.assignedTo ? ` · @${esc(t.assignedTo)}` : ''} · Opened ${esc(dayLabel(t.createdAt))}</small></div>
      <span class="badge ${st === 'resolved' || st === 'closed' ? 'approved' : 'pending'}">${SUP_STATUS_LABELS[st] || st}</span>
    </div>
    <div class="chat-card thread-card">
      <div id="sup-msgs" class="chat-list"></div>
      ${closed
        ? '<div class="chat-closed">This request is closed. Open a new one if you still need help.<button id="btn-sup-again" class="btn small u12">+ New request</button></div>'
        : `<div class="chat-bar"><input id="sup-reply" placeholder="Write a reply" maxlength="1000" autocomplete="off" enterkeyhint="send" /><button id="btn-sup-reply" class="send-btn" aria-label="Send">${ic('arrow-up', 20)}</button></div>`}
    </div>
    ${staffBar}`;
  stickyScroll($('#sup-msgs'), bubblesHtml(supportItems(t, isAdmin), { avatars: false }), true);
  $('#btn-sup-back').onclick = () => { S.supOpen = null; loadSupport(); renderSupportList(); };
  const again = $('#btn-sup-again');
  if (again) again.onclick = () => { S.supNew = true; S.supOpen = null; renderSupportNew(); };
  const input = $('#sup-reply');
  const send = async () => {
    const text = input.value.trim();
    if (!text) return;
    const btn = $('#btn-sup-reply'); btn.disabled = true;
    try {
      await api(`support/${t.id}`, 'POST', { text });
      t.messages.push({ by: isAdmin ? 'admin' : 'user', text, t: Date.now() });
      input.value = '';
      stickyScroll($('#sup-msgs'), bubblesHtml(supportItems(t, isAdmin), { avatars: false }), true);
      supMarkSeen(t);
    } catch (e) { toast(e.message, true); }
    btn.disabled = false;
  };
  if (input) { $('#btn-sup-reply').onclick = send; input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); }); }
  box.querySelectorAll('[data-supstatus]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`support/${t.id}/status`, 'POST', { status: b.dataset.supstatus });
        toast(b.dataset.supstatus === 'resolved' ? 'Marked as resolved' : 'Status updated');
        await loadSupport();
        const nt = S._sup?.tickets.find((x) => x.id === t.id);
        if (nt && S.supOpen === t.id) renderSupportThread(nt, S._sup.isAdmin); else renderSupportList();
      } catch (e) { toast(e.message, true); }
    };
  });
  const assignBtn = box.querySelector('[data-supassign]');
  if (assignBtn) assignBtn.onclick = async () => {
    try {
      await api(`support/${t.id}/assign`, 'POST', { unassign: t.assignedTo === S.user?.username });
      await loadSupport();
      const nt = S._sup?.tickets.find((x) => x.id === t.id);
      if (nt && S.supOpen === t.id) renderSupportThread(nt, S._sup.isAdmin);
    } catch (e) { toast(e.message, true); }
  };
  const prioSel = $('#sup-prio');
  if (prioSel) prioSel.onchange = async () => {
    try { await api(`support/${t.id}/priority`, 'POST', { priority: prioSel.value }); toast('Priority updated'); }
    catch (e) { toast(e.message, true); }
  };
}

function updateSupportThread(t, isAdmin) {
  const msgs = $('#sup-msgs');
  const st = t.status || 'open';
  const closedNow = st === 'closed';
  const closedShown = !$('#sup-reply');
  const statusChanged = t._shownStatus && t._shownStatus !== st;
  t._shownStatus = st;
  if (!msgs || closedNow !== closedShown || statusChanged) { renderSupportThread(t, isAdmin); return; }
  stickyScroll(msgs, bubblesHtml(supportItems(t, isAdmin), { avatars: false }));
  supMarkSeen(t);
}

function renderKycBox() {
  const box = $('#kyc-box');
  if (!box) return;
  api('kyc').then((info) => {
    if (!$('#kyc-box')) return;
    const limits = info.kycLevel ? '5,000,000 UGX/day deposits • 5,000,000 UGX/day withdrawals' : '50,000 UGX/day deposits • 20,000 UGX/day withdrawals';
    const k = info.kyc || {};
    if (info.kycLevel >= 1 && k.status === 'approved') {
      setHtml(box, `<p class="sub green"><svg class="ic u24"  aria-hidden="true"><use href="#i-check"/></svg> Verified — ${esc(limits)}${k.botNotes ? `<br><span class="muted u40" >${ic('bot')} ${esc(k.botNotes.join(' • '))}</span>` : ''}</p>`);
      return;
    }
    if (info.requirePayment) {
      setHtml(box, `<p class="sub red"><svg class="ic u24"  aria-hidden="true"><use href="#i-x"/></svg> Liveness failed ${info.maxAttempts} times — the verification bots rejected your attempts.</p>
        <p class="sub">Pay the <b>${fmt(info.retryFeeUgx)} UGX</b> re-verification fee from your balance if you want to verify again.</p>
        <button id="btn-kyc-pay" class="btn small primary">Pay ${fmt(info.retryFeeUgx)} UGX &amp; retry verification</button>`);
      $('#btn-kyc-pay').onclick = payKycRetry;
      return;
    }
    if (k.status === 'pending' && k.liveness === 'passed') {
      setHtml(box, `<p class="sub">${ic('bot')} Liveness check passed — the bots compared your face with your ${esc(k.docLabel || 'document')}. ${ic('clock')} Awaiting final operator approval. Limits: ${esc(limits)}.</p>`);
      return;
    }
    if (k.status === 'pending' && info.challenge) {
      setHtml(box, `<p class="sub">${ic('bot')} <b>Bot liveness check</b> — into the camera, please: <b>${esc(info.challenge.action)}</b>, then capture your selfie.</p>
        <div class="field u12" ><label>Selfie (front camera)</label><input id="kyc-selfie" type="file" accept="image/*" capture="user" /></div>
        <button id="btn-kyc-selfie" class="btn small primary">Run liveness check</button>
        <div class="muted u10" >Attempt ${(info.attempts || 0) + 1} of ${info.maxAttempts} — failed attempts count toward the limit.</div>`);
      $('#btn-kyc-selfie').onclick = submitSelfie;
      return;
    }
    const docSeg = `
      <div class="field u12" ><label>Document type</label>
        <div class="seg" id="kyc-doc-seg"><button data-doc="national_id" class="${(S.kycDoc || 'national_id') === 'national_id' ? 'active' : ''}">${ic('id')} National ID</button><button data-doc="passport" class="${S.kycDoc === 'passport' ? 'active' : ''}">${ic('globe')} Passport</button></div>
      </div>`;
    const failNote = k.status === 'rejected' && k.liveness === 'failed'
      ? `<p class="sub red"><svg class="ic u24"  aria-hidden="true"><use href="#i-x"/></svg> Liveness failed: ${esc(k.livenessReason || 'rejected by the bots')}. ${Math.max(0, info.maxAttempts - info.attempts)} free attempts left.</p>`
      : `<p class="sub">Current limits: ${esc(limits)}. Verify to raise them — the bots run a live face check against your document.</p>`;
    setHtml(box, `${failNote}
      ${docSeg}
      <div class="field u12" ><label>Full name (as on document)</label><input id="kyc-name" /></div>
      <div class="field"><label>${S.kycDoc === 'passport' ? 'Passport' : 'National ID'} number</label><input id="kyc-id" /></div>
      <div class="field"><label>Phone for SMS (with country code)</label><input id="kyc-phone" inputmode="tel" placeholder="25677xxxxxxx" /></div>
      <button id="btn-kyc" class="btn small primary">Submit document → liveness check</button>`);
    box.querySelectorAll('#kyc-doc-seg button').forEach((b) => {
      b.onclick = () => { S.kycDoc = b.dataset.doc; renderKycBox(); };
    });
    $('#btn-kyc').onclick = submitKyc;
  }).catch(() => {
    if (!$('#kyc-box')) return;
    setHtml(box, '<p class="sub red">Verification panel could not load — pull down to refresh, then open Settings again.</p>');
  });
}

async function submitKyc() {
  try {
    const r = await api('kyc', 'POST', {
      fullName: $('#kyc-name').value.trim(),
      idNumber: $('#kyc-id').value.trim(),
      docType: S.kycDoc || 'national_id',
      phone: ($('#kyc-phone') ? $('#kyc-phone').value.trim() : ''),
    });
    S.kycChallenge = r.liveness;
    toast('Document submitted — now complete the bot liveness check');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function submitSelfie() {
  const inp = $('#kyc-selfie');
  const f = inp && inp.files && inp.files[0];
  if (!f) return toast('Capture the selfie first', true);
  try {
    const dataUrl = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(new Error('Could not read the photo'));
      fr.readAsDataURL(f);
    });
    const r = await api('kyc/liveness', 'POST', { selfie: dataUrl });
    const lv = r.liveness || {};
    if (lv.passed) toast('Liveness passed — the operator now does the final approval');
    else if (lv.requirePayment) toast(`Liveness failed: ${lv.reason || 'rejected'}. Pay the re-verification fee to try again`, true);
    else if (lv.resubmit) toast(lv.error || 'Liveness check expired — submit your document again', true);
    else toast(`Liveness failed: ${lv.reason || 'rejected'}. ${lv.attemptsLeft} attempt(s) left`, true);
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function payKycRetry() {
  try {
    await api('kyc/pay-retry', 'POST', {});
    toast('Re-verification fee paid — you can submit your document again');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function loadReferral() {
  const code = $('#ref-code');
  if (code && S.user) code.textContent = S.user.refCode || '\u2014';
  const xpEl = $('#ref-xp');
  if (xpEl && S.user) xpEl.textContent = `${fmt(S.user.xp || 0)} XP`;
  const cnt = $('#ref-count');
  if (cnt && S.user) cnt.textContent = String(S.user.refCount || 0);
  const linkEl = $('#ref-link');
  if (linkEl && S.user) linkEl.textContent = `${location.origin}/?ref=${S.user.refCode}`;
  const lb = $('#xp-leader-list');
  if (!lb) return;
  try {
    const r = await api('referral/leaderboard');
    setHtml(lb, r.leaders.length
      ? r.leaders.map((l, i) => `<div class="row u42" ><span><span class="rank${i === 0 ? ' rank-gold' : ''}">${i + 1}</span> ${esc(l.username)}${l.refCount ? ` <span class="muted u40" >\u2022 ${l.refCount} invited</span>` : ''}</span><b class="green">${fmt(l.xp)} XP</b></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No XP earned yet \u2014 invite a friend to top the board</div>');
  } catch (_) { lb.textContent = '\u2014'; }
}

async function savePhone() {
  try {
    await api('profile', 'POST', { phone: $('#profile-phone').value.trim() });
    toast('Phone saved — SMS notifications enabled');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

function updateNotifBadge() {
  const b = $('#notif-badge');
  if (!b) return;
  const n = S.unreadNotif || 0;
  b.textContent = n > 99 ? '99+' : String(n);
  b.classList.toggle('hidden', n === 0);
}

async function loadAdjustments() {
  const box = $('#adjust-list');
  if (!box) return;
  try {
    const r = await api('adjustments');
    const list = r.adjustments || [];
    if (!list.length) { setHtml(box, '<div class="empty">No adjustments have happened yet \u2014 they only occur when the market is strongly one-sided.</div>'); return; }
    setHtml(box, `<p class="sub u52" >Last ${list.length} adjustment${list.length === 1 ? '' : 's'} \u2014 published as they happen:</p>` + list.map((a) => `
      <div class="row u42" >
        <span>${esc(a.pair)}</span>
        <span class="${a.pct > 0 ? 'green' : 'red'}">${ic('bolt')} ${a.pct > 0 ? '+' : ''}${a.pct}%</span>
        <span class="muted">${a.closed ? `${a.closed} position${a.closed === 1 ? '' : 's'} closed` : 'no positions closed'} \u2022 ${new Date(a.t).toLocaleString()}</span>
      </div>`).join('<hr class="divider"/>'));
  } catch (e) { setHtml(box, `<div class="empty">Could not load the log \u2014 ${esc(e.message)}</div>`); }
}

async function loadNotifications() {
  try {
    const r = await api('notifications');
    S.unreadNotif = r.unread || 0;
    updateNotifBadge();
    const box = $('#notif-list');
    if (!box) return;
    if (!r.notifications.length) {
      setHtml(box, '<div class="empty">No notifications yet — deposits, withdrawals, transfers, price alerts and market events will show up here.</div>');
      return;
    }
    setHtml(box, r.notifications.map((n) => `
      <div class="row u47" >
        <span>${n.t ? new Date(n.t).toLocaleString() : ''}<br><span class="muted">${esc(n.message)}</span></span>
      </div>`).join('<hr class="divider"/>'));
  } catch (_) { /* notifications endpoint not available */ }
}

function renderExternalAddresses() {
  const list = $('#dep-addr-list');
  if (!list) return;
  const assets = S.cryptoAssets || [];
  if (!assets.length) {
    list.innerHTML = '<button id="dep-addr-retry" class="btn small ghost">Load deposit addresses</button><span class="muted u53" >Fetching the AGROTRADE addresses\u2026</span>';
    const rb = $('#dep-addr-retry');
    if (rb) rb.onclick = () => loadCryptoAssets();
    return;
  }
  const nat = assets.filter((a) => a.native);
  const manual = assets.filter((a) => !a.native);
  const natCard = nat.length ? `
    <div class="dep-net dep-mine">
      <div class="row u55" ><b>Your personal deposit address</b><button class="btn small ghost" data-copy="${nat[0].id}">Copy</button></div>
      <code class="u56">${esc(nat[0].address)}</code>
      <div class="muted u10">Accepted assets \u2014 choose any of these in your exchange or wallet:</div>
      <div class="net-chips">${nat.map((a) => `<span class="mchip net-chip">${esc(a.id.replace('USDT-', 'USDT '))}${a.confirmations ? ` \u2022 ${a.confirmations} conf.` : ''}</span>`).join('')}</div>
      <div class="qr-box u12" data-qrbox="${nat[0].id}"></div>
      <button class="btn small ghost u57" data-qr="${nat[0].id}">\u2b07 Download QR code</button>
      <div class="muted u10">Works for the assets listed above only. This address is yours alone \u2014 deposits are credited automatically, no TxID needed. Other coins or networks cannot be recovered.</div>
    </div>` : '';
  list.innerHTML = natCard + manual.map((a) => `
    <div class="dep-net u54" >
      <div class="row u55" >
        <b class="u42">USDT \u2022 ${esc(a.network)}</b>
        <button class="btn small ghost" data-copy="${a.id}">Copy</button>
      </div>
      <code class="u56">${esc(a.address)}</code>
      <div class="qr-box u12" data-qrbox="${a.id}" ></div>
      <button class="btn small ghost u57" data-qr="${a.id}" >\u2b07 Download QR code</button>
      <div class="muted u10" >${a.auto ? 'Auto-verified on-chain by the watcher' : 'Verified by the operator'}</div>
    </div>`).join('');
  const shown = [...(nat.length ? [nat[0]] : []), ...manual];
  shown.forEach((a) => {
    const cb = list.querySelector(`[data-copy="${a.id}"]`);
    if (cb) cb.onclick = async () => {
      try { await navigator.clipboard.writeText(a.address); toast(`${a.network} address copied`); } catch (_) { toast('Copy failed \u2014 select the address manually', true); }
    };
    const box = list.querySelector(`[data-qrbox="${a.id}"]`);
    const btn = list.querySelector(`[data-qr="${a.id}"]`);
    let qr = null;
    try { qr = window.qrcode(0, 'M'); qr.addData(a.address); qr.make(); } catch (_) {}
    if (box) box.innerHTML = qr ? qr.createSvgTag({ cellSize: 3, margin: 2 }) : '<span class="muted u40" >QR unavailable \u2014 copy the address instead</span>';
    if (btn) btn.onclick = qr ? () => {
      const link = document.createElement('a');
      link.href = qr.createDataURL(10, 4);
      link.download = `agrotrade-deposit-${a.id}.gif`;
      link.click();
      toast('QR code downloaded \u2014 open it and scan from another screen');
    } : () => toast('QR unavailable \u2014 copy the address instead', true);
  });
}

function assetNetwork(id) {
  const known = { 'USDT-BEP20': 'BNB Chain', 'USDT-XLAYER': 'X Layer', 'USDT-SOL': 'Solana', 'USDT-ERC20': 'Ethereum', 'USDT-POLYGON': 'Polygon', 'USDT-ARBITRUM': 'Arbitrum', 'USDT-OPTIMISM': 'Optimism', 'USDT-AVALANCHE': 'Avalanche' };
  const live = (S.cryptoAssets || []).find((a) => a.id === id);
  return (live && live.short) || known[id] || id || 'crypto';
}

const TX_HASH_RES = {
  'USDT-BEP20': /^0x[0-9a-fA-F]{64}$/,
  'USDT-XLAYER': /^0x[0-9a-fA-F]{64}$/,
  'USDT-ERC20': /^0x[0-9a-fA-F]{64}$/,
  'USDT-POLYGON': /^0x[0-9a-fA-F]{64}$/,
  'USDT-ARBITRUM': /^0x[0-9a-fA-F]{64}$/,
  'USDT-OPTIMISM': /^0x[0-9a-fA-F]{64}$/,
  'USDT-AVALANCHE': /^0x[0-9a-fA-F]{64}$/,
  'USDT-SOL': /^[1-9A-HJ-NP-Za-km-z]{32,88}$/,
};

async function loadPendingDeps() {
  const el = $('#pending-deps');
  if (!el) return;
  try {
    const r = await api('deposits');
    if (!$('#pending-deps')) return;
    const pend = (r.deposits || []).filter((d) => d.status === 'pending').slice(0, 3);
    setHtml(el, pend.length ? `<div class="muted u58" >Pending deposits</div>` + pend.map((d) => `
      <div class="row u42" >
        <span>${money(d.amount)} \u2022 ${esc(assetNetwork(d.asset))} \u2022 <code class="u40">${esc(String(d.txId || '').slice(0, 14))}\u2026</code></span>
        <span class="badge ${d.status}">${d.status}</span>
      </div>`).join('') : '');
  } catch (_) { /* stay quiet */ }
}

async function loadCryptoAssets() {
  try {
    const r = await api('wallets');
    S.cryptoAssets = r.assets || [];
    S.usdUgx = r.usdUgx;
    renderExternalAddresses();
    const lim = $('#dep-limit-note');
    if (lim && r.depositLimitUgx != null && (r.assets || []).some((x) => !x.native)) {
      lim.textContent = `Daily deposit limit at your verification level: ${fmt(r.depositLimitUgx)} UGX — used today: ${fmt(r.depositUsedUgx || 0)} UGX. Verify your ID to raise it.`;
    }
    const seg = $('#dep-asset-seg');
    if (!seg) return;
    const manualAssets = S.cryptoAssets.filter((a) => !a.native);
    const manualBox = $('#dep-manual');
    if (manualBox) manualBox.classList.toggle('hidden', !manualAssets.length);
    if (!manualAssets.length) {
      if (!S.cryptoAssets.length) seg.innerHTML = '<span class="muted">No crypto assets accepted yet</span>';
      return;
    }
    if (!S.depAsset || !manualAssets.some((a) => a.id === S.depAsset)) S.depAsset = manualAssets[0].id;
    seg.innerHTML = manualAssets.map((a) => `<button data-asset="${a.id}" class="${a.id === S.depAsset ? 'active' : ''}">${a.id.replace('USDT-', 'USDT ')}</button>`).join('');
    seg.querySelectorAll('[data-asset]').forEach((b) => {
      b.onclick = () => { S.depAsset = b.dataset.asset; loadCryptoAssets(); };
    });
    const noteEl = $('#dep-crypto-note');
    const usdEl = $('#dep-usd');
    const updNote = () => { if (noteEl) noteEl.textContent = S.usdUgx ? `\u2248 ${fmt(Number(usdEl && usdEl.value || 0) * S.usdUgx)} UGX at today's rate (${Number(S.usdUgx).toFixed(0)}/USD) \u2014 credited in UGX` : ''; };
    updNote();
    if (usdEl) usdEl.oninput = updNote;
  } catch (e) { renderExternalAddresses(); }
}

async function loadWdCryptoAssets() {
  try {
    const r = await api('wallets');
    S.cryptoAssets = r.assets || [];
    S.usdUgx = r.usdUgx;
    const seg = $('#wd-asset-seg');
    if (!seg) return;
    const wdAssets = (r.assets || []).filter((a) => !a.nativeOnly);   // native-chain assets (BNB) are deposit-only
    if (!wdAssets.length) {
      seg.innerHTML = '<span class="muted">No crypto assets available for payouts yet</span>';
      return;
    }
    if (!S.wdAsset || !wdAssets.some((a) => a.id === S.wdAsset)) S.wdAsset = wdAssets[0].id;
    seg.innerHTML = wdAssets.map((a) => `<button data-wasset="${a.id}" class="${a.id === S.wdAsset ? 'active' : ''}">${a.id.replace('USDT-', 'USDT ')}</button>`).join('');
    seg.querySelectorAll('[data-wasset]').forEach((b) => {
      b.onclick = () => { S.wdAsset = b.dataset.wasset; loadWdCryptoAssets(); };
    });
    const a = wdAssets.find((x) => x.id === S.wdAsset);
    const upd = () => {
      const usd = Number($('#wd-usd').value || 0);
      $('#wd-crypto-note').textContent = S.usdUgx ? `≈ ${fmt(usd * S.usdUgx)} UGX — 1% network fee, you receive ≈ ${fmt(usd * S.usdUgx * 0.99)} UGX in ${a.id.replace('USDT-', 'USDT ')}` : '';
    };
    upd();
    $('#wd-usd').oninput = upd;
  } catch (e) { /* wallets endpoint not available */ }
}

async function submitDeposit() {
  const asset = S.depAsset;
  const amountUsd = Number($('#dep-usd').value);
  const txHash = $('#dep-hash').value.trim();
  if (!asset) return toast('Choose an asset', true);
  if (!(amountUsd >= 5)) return toast('Minimum crypto deposit is 5 USD', true);
  if (txHash.length < 10) return toast('Paste the full transaction hash (TxID)', true);
  const re = TX_HASH_RES[asset];
  if (re && !re.test(txHash)) {
    return toast(asset === 'USDT-SOL'
      ? 'That does not look like a Solana transaction signature (base58). Transfers by UID or Pay ID have no TxID — withdraw on-chain first.'
      : 'That does not look like a valid transaction hash — it should be 0x followed by 64 hex characters. Transfers by UID or Pay ID have no TxID — withdraw on-chain first.', true);
  }
  const db = $('#btn-deposit');
  if (db) { db.disabled = true; db.textContent = 'Submitting\u2026'; }
  try {
    await api('deposits', 'POST', { method: 'crypto', asset, amountUsd, txHash });
    toast('Deposit submitted — the watcher verifies it on-chain and credits your account automatically');
    go('#/wallet');
  } catch (e) {
    toast(e.message, true);
    if (db) { db.disabled = false; db.textContent = 'Submit deposit'; }
  }
}

async function prepareTransfer() {
  const to = $('#tr-to').value.trim();
  const amount = Number($('#tr-amount').value || 0);
  const errNote = $('#tr-note');
  if (!to) { if (errNote) errNote.textContent = 'Enter the recipient username, email or AGT address'; return; }
  if (!(amount > 0)) { if (errNote) errNote.textContent = 'Enter an amount to send'; return; }
  const amountUgx = Math.round(toUgx(amount));
  try {
    const r = await api(`mywallets/${S.user.activeWalletId}/challenge`, 'POST', {});
    const conf = $('#tr-confirm');
    if (!conf) return;
    conf.classList.remove('hidden');
    setHtml(conf, `
      <div class="risk-note u12" >${ic('lock')} Sending <b>${fmt(amountUgx)} UGX</b> to <b>${esc(to)}</b>. Enter these ${r.positions.length} words from your <b>${esc(r.walletName)}</b> phrase to confirm:</div>
      ${r.positions.map((p, i) => `<div class="field"><label>Word #${p}</label><input id="tr-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p} of your phrase" /></div>`).join('')}
      <div id="tr-error" class="error"></div>
      <button id="btn-tr-confirm" class="btn primary u19" >Confirm &amp; send</button>`);
    $('#btn-tr-confirm').onclick = async () => {
      const words = r.positions.map((_, i) => $(`#tr-word-${i}`).value);
      const te = $('#tr-error');
      if (te) te.textContent = '';
      try {
        const rr = await api('transfer', 'POST', { to, amountUgx, challengeId: r.challengeId, words });
        setHtml(conf, `<p class="sub green">${ic('check')} Money sent.</p>`);
        toast(`Sent ${fmt(rr.amount)} UGX to ${to}`);
        $('#tr-to').value = '';
        $('#tr-amount').value = '';
        refreshMe();
      } catch (e) { if (te) te.textContent = e.message; }
    };
  } catch (e) {
    if (errNote) errNote.textContent = e.message;
  }
}

async function prepareWithdrawal() {
  const asset = S.wdAsset;
  const address = $('#wd-addr').value.trim();
  const amountUsd = Number($('#wd-usd').value);
  if (!asset) return toast('Choose an asset', true);
  if (address.length < 20) return toast('Paste your wallet address', true);
  if (!(amountUsd >= 10)) return toast('Minimum crypto withdrawal is 10 USD', true);
  try {
    const r = await api('withdrawals/prepare', 'POST', { method: 'crypto', asset, address, amountUsd });
    S.wdTxn = { txnId: r.txnId, crypto: true };
    showWdConfirm(r, `sending ${amountUsd} USD in ${asset} to <code class="u40">${esc(address)}</code>`);
  } catch (e) { toast(e.message, true); }
}

function showWdConfirm(r, descHtml) {
  const conf = $('#wd-confirm');
  conf.classList.remove('hidden');
  conf.innerHTML = `
    <hr class="divider" />
    <h3 class="u59">Confirm ${descHtml}</h3>
    <p class="muted u60" >Enter these words from your secret phrase, in this order:</p>
    ${r.positions.map((p, i) => `<div class="field"><label>Word #${p}</label><input id="wd-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p}" /></div>`).join('')}
    <div id="wd-error" class="error"></div>
    <div class="row">
      <button id="btn-wd-confirm" class="btn primary u19" >Confirm &amp; submit</button>
      <button id="btn-wd-cancel" class="btn ghost u19" >Cancel</button>
    </div>`;
  $('#btn-wd-confirm').onclick = confirmWithdrawal;
  $('#btn-wd-cancel').onclick = () => { conf.classList.add('hidden'); conf.innerHTML = ''; };
  conf.scrollIntoView({ behavior: 'smooth' });
}

async function confirmWithdrawal() {
  const r0 = S.wdTxn;
  if (!r0) return;
  const positions = [...$('#wd-confirm').querySelectorAll('input')].filter((i) => i.id.startsWith('wd-word-'));
  const words = positions.map((i) => i.value);
  $('#wd-error') && ($('#wd-error').textContent = '');
  try {
    await api('withdrawals/confirm', 'POST', { txnId: r0.txnId, words });
    toast('Withdrawal submitted — the operator will pay you shortly');
    S.wdTxn = null;
    const conf = $('#wd-confirm');
    conf.classList.add('hidden');
    conf.innerHTML = '';
    $('#wd-addr').value = ''; $('#wd-usd').value = '';
    refreshMe();
  } catch (e) {
    const err = $('#wd-error');
    if (err) err.textContent = e.message;
    else toast(e.message, true);
  }
}

/* ================= ADMIN (Watchtower) ================= */

const ADM_TABS = [
  ['overview', 'Dashboard', 'chart'],
  ['markets', 'Markets', 'trend-up'],
  ['users', 'Users', 'user'],
  ['positions', 'Trades', 'coins'],
  ['money', 'Wallets', 'wallet'],
  ['kyc', 'KYC', 'shield'],
  ['reports', 'Reports', 'book'],
  ['activity', 'Notifications', 'bell'],
  ['logs', 'System logs', 'layers'],
  ['controls', 'Settings', 'bot'],
];

function viewAdmin(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    el.innerHTML = `
      <div class="adm-shell">
        <button class="adm-burger" id="adm-burger" aria-label="Menu">${ic('bot')}</button>
        <aside class="adm-side" id="adm-side">
          <div class="adm-brand"><b>AGROTRADE</b><span>Admin Command Centre</span></div>
          <nav class="adm-nav">${ADM_TABS.map(([id, label, icon]) => `<button class="adm-nav-btn" data-admtab="${id}">${ic(icon, 15)}<span>${label}</span></button>`).join('')}</nav>
          <div class="adm-side-foot">
            <div class="muted u11">${esc(S.user?.username || 'admin')}<br/>2FA ${S.adminTotp ? 'armed' : 'on action'}</div>
            <button class="btn small ghost" id="adm-signout">Sign out</button>
          </div>
        </aside>
        <div class="adm-main">
          <div class="adm-topbar">
            <input id="adm-search" placeholder="Search users, trades, or pairs..." autocomplete="off" />
            <span class="adm-status"><i class="adm-dot"></i> Online</span>
            <span class="muted u11" id="adm-updated"></span>
            <button class="adm-bell" id="adm-bell" aria-label="Notifications">${ic('bell', 15)}<span class="adm-badge hidden" id="adm-badge"></span></button>
          </div>
          <div id="adm-pane"></div>
        </div>
      </div>`;
    el.dataset.tabMatch = '1';
    el.querySelectorAll('[data-admtab]').forEach((b) => {
      b.onclick = () => { S.adminPane = b.dataset.admtab; $('#adm-side')?.classList.remove('open'); renderTab('admin', true); };
    });
    $('#adm-burger')?.addEventListener('click', () => $('#adm-side')?.classList.toggle('open'));
    $('#adm-signout')?.addEventListener('click', () => logout());
    $('#adm-bell')?.addEventListener('click', () => { S.adminPane = 'activity'; renderTab('admin', true); });
    $('#adm-search')?.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      S.adminSearchQ = e.target.value.trim();
      S.adminPane = 'users';
      renderTab('admin', true);
    });
  }
  if (!S.adminPane) S.adminPane = 'overview';
  el.querySelectorAll('[data-admtab]').forEach((b) => b.classList.toggle('active', b.dataset.admtab === S.adminPane));
  const pane = $('#adm-pane');
  if (!pane) return;
  const render = { overview: admDashboard, markets: admMarkets, users: admUsers, positions: admPositions, money: admMoney, kyc: admKyc, reports: admReports, activity: admActivity, logs: admLogs, controls: admControls }[S.adminPane] || admDashboard;
  render(pane);
  const stamp = $('#adm-updated');
  if (stamp) stamp.textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

// Build-once skeleton: each admin pane writes its DOM only the first time it
// opens (or when a different pane takes over the container). Background
// refreshes then patch only the data containers, so nothing blinks, scroll
// position survives, and open text inputs are never wiped.
function admSkel(pane, name, html) {
  if (pane.dataset.pane === name && pane.dataset.built) return false;
  pane.dataset.pane = name;
  pane.dataset.built = '1';
  pane.innerHTML = html;
  return true;
}

function ccKpi(label, value, sub, sparkline) {
  return `<div class="card cc-kpi"><span class="muted u11">${label}</span><b>${value}</b>
    <span class="muted u11">${sub || ''}</span>${sparkline && sparkline.length > 1 ? `<div class="cc-spark">${spark({ sparkline }, 110, 26)}</div>` : ''}</div>`;
}

function admHealthRow(h) {
  const badge = h.level === 'ok' ? '<span class="badge approved">OK</span>' : h.level === 'info' ? '<span class="badge pending">note</span>' : '<span class="badge rejected">check</span>';
  return `<div class="row u11"><span>${badge} ${esc(h.msg)}</span></div>`;
}

async function admDashboard(pane) {
  admSkel(pane, 'dashboard', `
    <div class="cc-kpis" id="cc-kpis"><p class="muted">Loading&hellip;</p></div>
    <div class="card"><h3>${ic('bolt')} Operational queue</h3><div id="cc-queue" class="cc-queue"></div></div>
    <div class="cc-cols">
      <div class="card"><h3>${ic('coins')} Top trading pairs</h3><div id="cc-pairs"></div></div>
      <div class="card"><h3>${ic('user')} User statistics</h3><div id="cc-userstats"></div></div>
    </div>
    <div class="card"><h3>${ic('clock')} Recent activity</h3><div id="cc-recent"></div></div>
    <div class="card"><h3>${ic('alert')} Needs your attention</h3><div id="adm-health"></div></div>`);
  try {
    const [s, w] = await Promise.all([api('admin/stats'), api('admin/watchtower').catch(() => null)]);
    if (w) { S.moneyFlags = w.moneyFlags || S.moneyFlags; S.paused = !!w.paused; }
    const k = s.kpis;
    const kpis = $('#cc-kpis');
    if (kpis) setHtml(kpis, [
      ccKpi('Total users', fmt(k.users), `${s.userStats.active} active 24h / ${s.userStats.suspended} suspended`),
      ccKpi('Trades', fmt(k.trades24h), `24h &bull; ${fmt(k.tradesAll)} all-time`),
      ccKpi('Volume UGX', fmt(k.volume24hUgx), `24h &bull; ${fmt(k.volumeAllUgx)} all-time`, s.volumeSpark),
      ccKpi('Platform revenue', fmt(k.revenueUgx), `treasury ${fmt(k.treasuryUgx)} + LP ${fmt(k.lpUgx)}`),
    ].join(''));
    const q = s.queues;
    const queue = $('#cc-queue');
    if (queue) {
      const items = [
        ['money', 'Pending withdrawals', q.pendingWithdrawals, 'wallet'],
        ['money', 'Pending deposits', q.pendingDeposits, 'deposit'],
        ['kyc', 'Pending KYC reviews', q.pendingKyc, 'shield'],
        ['activity', 'Open support tickets', q.openSupport, 'chat'],
        ['markets', q.paused ? 'Market PAUSED - resume' : 'Pause markets', null, 'stop'],
      ];
      setHtml(queue, items.map(([tab, label, n, icon]) => `<button class="cc-q" data-qtab="${tab}">${ic(icon)}<span>${label}</span>${n != null ? `<b class="${n ? 'red' : 'muted'}">${n}</b>` : ''}</button>`).join(''));
      queue.querySelectorAll('[data-qtab]').forEach((b) => { b.onclick = () => { S.adminPane = b.dataset.qtab; renderTab('admin', true); }; });
    }
    const pairs = $('#cc-pairs');
    if (pairs) setHtml(pairs, s.pairs.length ? s.pairs.map((p) => `
      <div class="row u42"><span><b>${esc(p.id)}</b><br/><span class="muted u11">${fmt(p.priceUgx)} UGX</span></span>
      <span>${spark({ sparkline: p.sparkline }, 90, 24)}<span class="pill ${p.change24h >= 0 ? 'up' : 'dn'}">${p.change24h >= 0 ? '+' : ''}${p.change24h.toFixed(2)}%</span> <span class="muted u11">vol ${fmt(p.volume24h)}</span></span></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No markets yet</div>');
    const us = s.userStats;
    const total = Math.max(1, us.active + us.inactive);
    const ustats = $('#cc-userstats');
    if (ustats) {
      setHtml(ustats, `
      <div class="row u42"><span>Active (24h)</span><b>${us.active}</b></div>
      <div class="row u42"><span>Inactive</span><b>${us.inactive}</b></div>
      <div class="row u42"><span>Suspended</span><b class="${us.suspended ? 'red' : ''}">${us.suspended}</b></div>
      <div class="row u42"><span>Demo accounts</span><b>${us.demo}</b></div>
      <div class="cc-bar"><i class="cc-fill" data-w="${Math.round((us.active / total) * 100)}"></i></div>
      <div class="muted u11">${Math.round((us.active / total) * 100)}% of users were active in the last 24h</div>`);
      ustats.querySelectorAll('.cc-fill').forEach((i) => { i.style.width = `${i.dataset.w}%`; });
    }
    const recent = $('#cc-recent');
    if (recent) setHtml(recent, s.recent.length ? s.recent.map((r) => `
      <div class="row u11"><span>${r.kind === 'trade' ? ic('trend-up') : r.kind === 'register' ? ic('user') : r.kind === 'kyc' ? ic('shield') : ic('withdraw')} ${esc(r.text)}</span><span class="muted">${new Date(r.t).toLocaleString()}</span></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No activity yet</div>');
    const health = $('#adm-health');
    if (health) setHtml(health, (w && w.health || []).length ? (w.health).map(admHealthRow).join('<hr class="divider"/>') : '<div class="empty">All clear</div>');
    const bell = $('#adm-badge');
    if (bell) {
      const n = q.pendingWithdrawals + q.pendingDeposits + q.pendingKyc + q.openSupport;
      bell.textContent = n > 99 ? '99+' : n || '';
      bell.classList.toggle('hidden', !n);
    }
  } catch (e) { const kpis = $('#cc-kpis'); if (kpis) kpis.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function admMarkets(pane) {
  admSkel(pane, 'markets', `
    <div class="card"><h3>Markets &mdash; live view</h3>
      <div class="row u12"><span>Market status</span><button id="btn-pause" class="btn small ghost">&hellip;</button></div>
      <div class="row u12"><span>Trading hours &mdash; Mon 00:00 &rarr; Sat 00:00 EAT</span><button id="btn-hours" class="btn small ghost">&hellip;</button></div>
      <div id="wt-markets" class="u17"></div></div>
    <div class="card"><h3>${ic('globe')} World price feed</h3><p class="sub">Reference prices update automatically from real world futures converted to UGX. The demand/supply engine still moves prices inside the published band around the reference.</p><div id="feed-status" class="muted u42"></div>
      <div class="row u12"><span>Automatic updates</span><button id="btn-feed-toggle" class="btn small ghost">&hellip;</button></div>
      <div class="row u12"><span>Poll interval (ms, min 2000)</span><span><input id="feed-poll" type="number" min="2000" step="500" class="u63" /><button id="btn-feed-poll" class="btn small primary">Set</button></span></div>
    </div>
    <div class="card"><h3>Reference prices &mdash; oracle (UGX)</h3><p class="sub">The house may drift max &plusmn;40% around these operator-set reference prices (tunable via AGRO_REFERENCE_BAND_PCT).</p><div id="seed-list"></div><button id="btn-seed" class="btn primary">Apply reference prices</button></div>`);
  try {
    const w = await api('admin/watchtower');
    S.feedState = w.priceFeed; S.paused = !!w.paused;
    const bp0 = $('#btn-pause');
    if (bp0) bp0.textContent = w.paused ? 'Resume market' : 'Pause market';
    const wm = $('#wt-markets');
    if (wm) setHtml(wm, w.markets.map((m) => `
      <div class="row u42">
        <span><b>${m.id}</b></span>
        <span class="muted">${fmt(m.priceUgx)} UGX (&theta; ${fmt(m.thetaUgx)}) &bull; spr ${m.spreadBps}bps &bull; inv ${fmt(m.houseInventoryUgx)} (${m.invUsagePct}% of limit) &bull; vol ${fmt(m.volume24h)} &bull; LP ${fmt(m.lpUgx)}${m.lastHouseFlow ? ` &bull; <span class="green">last ${m.lastHouseFlow.side === 'long' ? 'buy' : 'sell'} ${fmt(m.lastHouseFlow.notionalUgx)} ${m.lastHouseFlow.agoSec}s ago</span>` : ''}</span>
      </div>`).join('<hr class="divider"/>'));
    const feedEl = $('#feed-status');
    if (feedEl) {
      const f = w.priceFeed;
      const status = f.offline ? '<span class="badge pending">offline mode</span>' : f.enabled ? '<span class="badge approved">ON</span>' : '<span class="badge rejected">OFF</span>';
      const fh = f.lastError ? `<span class="badge rejected">error: ${esc(f.lastError)}</span>` : f.lastOkAt ? '<span class="badge approved">healthy</span>' : '<span class="badge pending">waiting for first fetch</span>';
      const worldRows = Object.entries(f.world || {}).map(([sym, v]) => {
        const c = S.commodities.find((x) => x.symbol === sym);
        return `<div class="row u11"><span>${c ? c.name : sym} <span class="muted">(world ${fmt(v.usdPerKg)} USD/kg)</span></span><span class="muted">${fmt(v.ugxPerKg)} UGX/kg &times; factor ${Number(f.factors[sym] || 1).toFixed(3)} &rarr; ref ${c ? fmt(c.ugx) : '-'}</span></div>`;
      }).join('<hr class="divider"/>');
      feedEl.innerHTML = `
        <div class="row u42"><span>Status</span><span>${status} ${fh}</span></div>
        <div class="row u42"><span>USD/UGX (fx)</span><span>${f.usdUgx ? Number(f.usdUgx).toFixed(2) : '-'}${f.rateSanityPaused ? ' <span class="badge rejected">sanity pause</span>' : ''}</span></div>
        <div class="row u42"><span>Poll interval</span><span>${f.pollMs} ms</span></div>
        <div class="row u42"><span>Last successful fetch</span><span>${f.lastOkAt ? new Date(f.lastOkAt).toLocaleTimeString() : '-'}</span></div>
        ${worldRows ? `<hr class="divider"/>${worldRows}` : ''}`;
      const ft = $('#btn-feed-toggle'); if (ft) ft.textContent = f.enabled ? 'Auto: ON (turn off)' : 'Auto: OFF (turn on)';
      const pi = $('#feed-poll'); if (pi && !pi.value) pi.value = f.pollMs;
    }
  } catch (e) { const wm = $('#wt-markets'); if (wm) wm.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  if (S.marketHours) { const bh = $('#btn-hours'); if (bh) bh.textContent = S.marketHours.force === 'open' ? 'Forced open - back to schedule' : S.marketHours.open ? 'Open now (on schedule)' : 'Closed - force open'; }
  const seed = $('#seed-list');
  if (seed && !seed.children.length) {
    seed.innerHTML = S.commodities.map((c) => `
      <div class="row u57"><span>${c.name}</span><input data-seed="${c.symbol}" type="number" value="${c.ugx}" class="u64" /></div>`).join('');
  }
  const bp = $('#btn-pause');
  if (bp) bp.onclick = async () => {
    try { const r = await api('admin/pause', 'POST', { paused: !S.paused }); S.paused = r.paused; toast(r.paused ? 'Market paused' : 'Market resumed'); refreshMarkets(); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
  const sd = $('#btn-seed');
  if (sd) sd.onclick = async () => {
    const prices = {};
    pane.querySelectorAll('[data-seed]').forEach((i) => { if (Number(i.value) > 0) prices[i.dataset.seed] = Number(i.value); });
    try { await api('admin/seed', 'POST', { prices }); toast('Prices seeded'); refreshMarkets(); }
    catch (e) { toast(e.message, true); }
  };
  const bh = $('#btn-hours');
  if (bh) bh.onclick = async () => {
    const force = (S.marketHours && S.marketHours.force === 'open') ? '' : 'open';
    try {
      const r = await api('admin/markethours', 'POST', { force });
      S.marketHours = r.marketHours;
      toast(force === 'open' ? 'Market forced open (overrides schedule)' : 'Back to schedule: Mon 00:00 - Sat 00:00 EAT');
      refreshMarkets();
      renderTab('admin', true);
    } catch (e) { toast(e.message, true); }
  };
  const ft = $('#btn-feed-toggle');
  if (ft) ft.onclick = async () => {
    try { const r = await api('admin/autoprices', 'POST', { enabled: !(S.feedState && S.feedState.enabled) }); S.feedState = r.priceFeed; toast(r.priceFeed.enabled ? 'Auto world prices ON' : 'Auto world prices OFF'); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
  const fp = $('#btn-feed-poll');
  if (fp) fp.onclick = async () => {
    const ms = Number($('#feed-poll').value);
    if (!(ms >= 2000)) { toast('Minimum interval is 2000 ms', true); return; }
    try { const r = await api('admin/autoprices', 'POST', { pollMs: ms }); S.feedState = r.priceFeed; toast(`Feed interval set to ${r.priceFeed.pollMs} ms`); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
}

async function admUsers(pane) {
  admSkel(pane, 'users', `
    <div class="card"><h3>People on the platform</h3>
      <p class="sub">Every account with balance, open exposure, KYC and location-check status. Tap a row to open the user's full file: positions with live PnL, ledger, deposits and withdrawals — plus suspend, role and sign-out controls.</p>
      <input id="adm-user-q" placeholder="Search username or email" autocomplete="off" />
      <div id="adm-users" class="tbl-wrap"></div>
    </div>`);
  let timer = null;
  const load = async () => {
    const qEl = $('#adm-user-q');
    const q = qEl ? qEl.value.trim() : '';
    try {
      const r = await api(`admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`);
      const box = $('#adm-users');
      if (!box) return;
      if (!r.users.length) { setHtml(box, '<div class="empty">No users match</div>'); return; }
      const kycPill = (st) => `<span class="badge ${st === 'approved' ? 'approved' : st === 'pending' ? 'pending' : 'rejected'}">${esc(st)}</span>`;
      setHtml(box, `<table class="adm-tbl"><thead><tr><th>User</th><th>Email</th><th class="num">Balance</th><th class="num">Positions</th><th>KYC</th><th>Last active</th></tr></thead><tbody>
        ${r.users.map((u) => `
        <tr data-user="${esc(u.username)}">
          <td><b>${esc(u.username)}</b>${u.demo ? ' <span class="badge pending">demo</span>' : ''}<br/><span class="muted u11">${esc(u.country)} &bull; loc ${esc(u.locStatus)}</span></td>
          <td class="muted u11">${esc(u.email || '\u2014')}</td>
          <td class="num">${fmt(u.balance)} ${esc(u.currency)}</td>
          <td class="num">${u.positions} <span class="muted u11">(${fmt(u.openNotionalUgx)})</span></td>
          <td>${kycPill(u.kycStatus)}</td>
          <td class="muted u11">${u.lastActiveAt ? new Date(u.lastActiveAt).toLocaleString() : '-'}</td>
        </tr>`).join('')}
        </tbody></table>`);
      box.querySelectorAll('tr[data-user]').forEach((row) => {
        row.onclick = () => toggleAdmUser(row.dataset.user, row);
      });
    } catch (e) { toast(e.message, true); }
  };
  const qi = $('#adm-user-q');
  if (qi) qi.oninput = () => { clearTimeout(timer); timer = setTimeout(load, 300); };
  if (S.adminSearchQ && qi) { qi.value = S.adminSearchQ; S.adminSearchQ = ''; }
  load();
}

async function admKyc(pane) {
  admSkel(pane, 'kyc', `<div class="card"><h3>${ic('shield')} ID verifications (KYC)</h3>
    <p class="sub">Approving KYC unlocks higher daily deposit and withdrawal limits for the user. Rejections need a note and are audit-logged.</p>
    <div id="admin-kyc"><p class="muted">Loading&hellip;</p></div></div>`);
  try {
    const r = await api('admin/kyc');
    const el2 = $('#admin-kyc');
    if (!el2) return;
    if (!r.pending.length) { setHtml(el2, '<div class="empty">No pending verifications</div>'); return; }
    setHtml(el2, r.pending.map((k) => `
      <div class="pos-row">
        <div class="row"><b>${esc(k.username)}</b><span class="muted">${esc(k.kyc.fullName)} &bull; ${esc(k.kyc.docLabel || 'document')} ${esc(k.kyc.idNumber)} &bull; ${ic('bot')} liveness: ${esc(k.kyc.liveness || 'pending')}</span></div>
        <div class="row u12">
          <button class="btn small primary" data-kyc-approve="${k.userId}">${ic('check')} Approve</button>
          <button class="btn small sell" data-kyc-reject="${k.userId}">${ic('x')} Reject</button>
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-kyc-approve]').forEach((b) => {
      b.onclick = async () => { try { await api(`admin/kyc/${b.dataset.kycApprove}/review`, 'POST', { approve: true }); toast('KYC approved'); renderTab('admin', true); } catch (e) { toast(e.message, true); } };
    });
    el2.querySelectorAll('[data-kyc-reject]').forEach((b) => {
      b.onclick = async () => { try { await api(`admin/kyc/${b.dataset.kycReject}/review`, 'POST', { approve: false }); toast('KYC rejected'); renderTab('admin', true); } catch (e) { toast(e.message, true); } };
    });
  } catch (e) { const el2 = $('#admin-kyc'); if (el2) el2.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function toggleAdmUser(username, row) {
  const open = row.nextElementSibling;
  if (open && (open.classList.contains('adm-detail') || open.classList.contains('adm-detail-row'))) { open.remove(); return; }
  const isRow = row.tagName === 'TR';
  const holder = document.createElement(isRow ? 'tr' : 'div');
  if (isRow) {
    holder.className = 'adm-detail-row';
    holder.innerHTML = '<td colspan="6"><div class="adm-detail u12"><div class="muted">Loading user file&hellip;</div></div></td>';
  } else {
    holder.className = 'adm-detail u12';
    holder.innerHTML = '<div class="muted">Loading user file&hellip;</div>';
  }
  row.after(holder);
  const detail = isRow ? holder.querySelector('.adm-detail') : holder;
  try {
    const r = await api(`admin/user/${encodeURIComponent(username)}`);
    const u = r.user;
    const posRows = r.positions.length ? r.positions.map((p) => `
      <div class="row u11"><span>${esc(p.pair)} &bull; <b>${p.side.toUpperCase()}</b> ${fmt(p.qtyBase)} @ ${fmt(p.entryUgx)} &bull; ${p.leverage}x &bull; margin ${fmt(p.margin)}</span>
      <span class="muted">mark ${fmt(p.markUgx)} &bull; <b class="${p.pnlUgx >= 0 ? 'green' : 'red'}">${p.pnlUgx >= 0 ? '+' : ''}${fmt(p.pnlUgx)} UGX (${p.pnlPct}%)</b></span></div>`).join('<hr class="divider"/>') : '<div class="empty">No open positions</div>';
    const txRows = r.txs.length ? r.txs.map((t) => `
      <div class="row u11"><span><b>${esc(t.type)}</b> ${esc(t.note || '')}</span><span class="muted">${t.amount >= 0 ? '+' : ''}${fmt(t.amount)} &bull; ${new Date(t.t).toLocaleString()}</span></div>`).join('<hr class="divider"/>') : '<div class="empty">No ledger entries</div>';
    const depRows = r.deposits.length ? r.deposits.map((d) => `
      <div class="row u11"><span><b>deposit</b> ${esc(d.method)} ${esc(d.asset || d.network || '')}</span><span class="muted">${fmt(d.amount)} UGX &bull; ${esc(d.status)} &bull; ${d.createdAt || d.t ? new Date(d.createdAt || d.t).toLocaleString() : '-'}</span></div>`).join('<hr class="divider"/>') : '<div class="empty">No deposits</div>';
    const wdRows = r.withdrawals.length ? r.withdrawals.map((x) => `
      <div class="row u11"><span><b>withdrawal</b> ${esc(x.method)} &rarr; ${esc(x.address || x.phone || '')}</span><span class="muted">${fmt(x.amount)} UGX &bull; ${esc(x.status)} &bull; ${x.createdAt || x.t ? new Date(x.createdAt || x.t).toLocaleString() : '-'}</span></div>`).join('<hr class="divider"/>') : '<div class="empty">No withdrawals</div>';
    detail.innerHTML = `
      <div class="row"><b>${esc(u.username)}</b><span class="muted">${esc(u.email || 'no email')} &bull; balance ${fmt(u.balance)} ${esc(u.currency)} &bull; kyc ${esc(u.kycStatus)}${u.kycFullName ? ` (${esc(u.kycFullName)})` : ''}${u.suspended ? ' &bull; <span class="badge rejected">suspended</span>' : ''}${u.role && u.role !== 'user' ? ` &bull; role ${esc(u.role)}` : ''}</span></div>
      <p class="sub u11">Open positions (live PnL at the house price)</p>${posRows}
      <p class="sub u11">Recent ledger</p>${txRows}
      <p class="sub u11">Deposits</p>${depRows}
      <p class="sub u11">Withdrawals</p>${wdRows}
      <p class="sub u11">Account management (audit-logged, 2FA-checked)</p>
      <div class="row u12 adm-actions">
        ${u.suspended
          ? `<button class="btn small primary" data-mgmt="unsuspend" data-user="${esc(u.username)}">${ic('check')} Unsuspend</button>`
          : `<button class="btn small sell" data-mgmt="suspend" data-user="${esc(u.username)}">${ic('stop')} Suspend</button>`}
        <button class="btn small ghost" data-mgmt="signout" data-user="${esc(u.username)}">${ic('x')} Sign out all devices</button>
        <button class="btn small ghost" data-mgmt="role" data-user="${esc(u.username)}" data-role="${esc(u.role || 'user')}">${ic('user')} Set role</button>
      </div>`;
    detail.querySelectorAll('[data-mgmt]').forEach((b) => {
      b.onclick = () => admManageUser(b.dataset.mgmt, b.dataset.user, b.dataset.role);
    });
  } catch (e) {
    detail.innerHTML = `<span class="red">${esc(e.message)}</span>`;
  }
}

async function admManageUser(action, username, currentRole) {
  if (action === 'role') {
    const role = prompt(`Role for @${username} (user or support; admins are managed in code)`, currentRole === 'support' ? 'support' : 'user');
    if (role !== 'user' && role !== 'support') return;
    try { await adminApi('admin/users/manage', 'POST', { username, action: 'role', role, reason: `role set to ${role}` }); toast(`@${username} role set to ${role}`); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
    return;
  }
  const verb = action === 'suspend' ? 'suspend' : action === 'unsuspend' ? 'unsuspend' : 'sign out all devices for';
  const reason = prompt(`Reason to ${verb} @${username} (recorded in the audit log)`);
  if (!reason || !reason.trim()) { toast('A reason is required — action cancelled', true); return; }
  try { await adminApi('admin/users/manage', 'POST', { username, action, reason: reason.trim() }); toast(`Done: ${verb} @${username}`); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

async function admPositions(pane) {
  admSkel(pane, 'positions', `
    <div class="card"><h3>Open positions &mdash; every trader vs the house</h3>
      <p class="sub">Sorted with the biggest user losses first (those are the house's gains). PnL is live at the current house price.</p>
      <div id="adm-pos"></div></div>
    <div class="card"><h3>Crowd per market &mdash; where users are exposed</h3>
      <p class="sub">The house prices move against the crowd: when one side gets crowded, the published rules (range walk and one-directional adjustments) work in the house's favour.</p>
      <div id="adm-bymarket"></div></div>`);
  try {
    const r = await api('admin/positions');
    const pos = $('#adm-pos');
    if (pos) setHtml(pos, r.positions.length
      ? `<div class="tbl-wrap"><table class="adm-tbl"><thead><tr><th>User</th><th>Pair</th><th>Side</th><th class="num">Entry &rarr; Mark</th><th class="num">Lev</th><th class="num">Margin</th><th class="num">PnL</th><th>Opened</th></tr></thead><tbody>
        ${r.positions.map((p) => `
        <tr>
          <td><b>${esc(p.username)}</b>${p.demo ? ' <span class="badge pending">demo</span>' : ''}</td>
          <td>${esc(p.pair)}</td>
          <td><span class="pill ${p.side === 'long' ? 'up' : 'dn'}">${p.side.toUpperCase()}</span></td>
          <td class="num">${fmt(p.entryUgx)} &rarr; ${fmt(p.markUgx)}</td>
          <td class="num">${p.leverage}x</td>
          <td class="num">${fmt(p.margin)}</td>
          <td class="num ${p.pnlUgx >= 0 ? 'green' : 'red'}">${p.pnlUgx >= 0 ? '+' : ''}${fmt(p.pnlUgx)} <span class="muted u11">(${p.pnlPct}%)</span></td>
          <td class="muted u11">${new Date(p.openedAt).toLocaleString()}</td>
        </tr>`).join('')}
        </tbody></table></div>`
      : '<div class="empty">No open positions right now</div>');
    const bm = $('#adm-bymarket');
    if (bm) setHtml(bm, r.byMarket.map((m) => `
      <div class="row u42"><span><b>${esc(m.pair)}</b></span>
      <span class="muted">users long ${m.longs} (${fmt(m.longNotionalUgx)}) vs short ${m.shorts} (${fmt(m.shortNotionalUgx)}) &bull; house inventory ${fmt(m.houseInventoryUgx)} (${m.invUsagePct}% of limit) &bull; net demand ${fmt(m.netDemandUgx)}</span></div>`).join('<hr class="divider"/>'));
  } catch (e) { const pos = $('#adm-pos'); if (pos) pos.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function admMoney(pane) {
  admSkel(pane, 'money', `
    <div class="card"><h3>AGROTRADE wallet</h3><div id="admin-wallet"><p class="muted">Loading&hellip;</p></div></div>
    <div class="card"><h3>&#8383; Crypto deposit wallets</h3><p class="sub">Receiving addresses for BNB Chain (BEP20), X Layer and Solana are pinned by environment variables - users send USDT here and submit the TxID; you verify and approve each deposit below.</p><div id="admin-wallets"></div><button id="btn-save-wallets" class="btn primary u12">Save addresses</button><div id="autopay-status" class="muted u44"></div></div>
    <div class="card"><h3>Pending deposits</h3><div id="admin-deposits"></div></div>
    <div class="card"><h3>Pending withdrawals</h3><div id="admin-withdrawals"></div></div>`);
  try {
    const r = await api('admin/watchtower');
    S.moneyFlags = r.moneyFlags || S.moneyFlags; S.autopay = r.autopay;
    const ap = $('#autopay-status');
    if (ap) setHtml(ap, r.autopay?.configured
      ? `${ic('bolt')} Auto-pay: ${esc(r.autopay.exchange || 'connected')} - pay crypto withdrawals straight from pending requests`
      : 'Auto-pay: not connected - set AGRO_HOT_EVM_KEY (AGROTRADE wallet) on the server to pay withdrawals automatically (payouts stay manual until then)');
    loadAdminWallet();
  } catch (e) { /* watchtower fetch failed */ }
  try {
    const r = await api('wallets');
    const box = $('#admin-wallets');
    if (box && !box.children.length) {
      box.innerHTML = r.assets.map((a) => `<div class="row u57"><span>${esc(a.id)}</span><input data-wallet="${esc(a.id)}" value="${esc(a.address || '')}" placeholder="your ${esc(a.network)} address" class="u65" /></div>`).join('');
    }
    const bsw = $('#btn-save-wallets');
    if (bsw) bsw.onclick = async () => {
      const wallets = {};
      box.querySelectorAll('[data-wallet]').forEach((i) => { if (i.value.trim()) wallets[i.dataset.wallet] = i.value.trim(); });
      try { await adminApi('admin/wallets', 'POST', { wallets }); toast('Crypto addresses saved'); } catch (e) { toast(e.message, true); }
    };
  } catch (e) { /* wallets fetch failed */ }
  try {
    const r = await api('admin/deposits');
    const el2 = $('#admin-deposits');
    if (!el2) return;
    const pend = r.deposits.filter((d) => d.status === 'pending');
    if (!pend.length) { setHtml(el2, '<div class="empty">No pending deposits</div>'); return; }
    setHtml(el2, `<div class="tbl-wrap"><table class="adm-tbl"><thead><tr><th>User</th><th class="num">Amount</th><th>Method</th><th>Tx</th><th>Actions</th></tr></thead><tbody>
      ${pend.map((d) => `
      <tr>
        <td><b>${esc(d.username)}</b></td>
        <td class="num">${fmt(d.amount)} UGX${d.method === 'crypto' ? ` <span class="muted u11">($${Number(d.amountUsd).toFixed(2)})</span>` : ''}</td>
        <td class="u11">${d.method === 'crypto' ? `&#8383; ${esc(d.asset)}` : esc(d.network)}</td>
        <td class="u11"><code class="u40">${esc(String(d.txId || '').slice(0, 18))}</code>${d.explorer ? ` <a class="link" href="${esc(d.explorer)}" target="_blank" rel="noopener">&#8599;</a>` : ''}</td>
        <td><div class="row u12">
          <button class="btn small primary" data-approve-dep="${d.id}">${ic('check')} Approve</button>
          <button class="btn small sell" data-reject-dep="${d.id}">${ic('x')} Reject</button>
        </div></td>
      </tr>`).join('')}
      </tbody></table></div>`);
    el2.querySelectorAll('[data-approve-dep]').forEach((b) => b.onclick = () => reviewDeposit(b.dataset.approveDep, true));
    el2.querySelectorAll('[data-reject-dep]').forEach((b) => b.onclick = () => reviewDeposit(b.dataset.rejectDep, false));
  } catch (e) { /* deposits fetch failed */ }
  try {
    const r = await api('admin/withdrawals');
    const el2 = $('#admin-withdrawals');
    if (!el2) return;
    const pend = r.withdrawals.filter((x) => x.status === 'pending');
    if (!pend.length) { setHtml(el2, '<div class="empty">No pending withdrawals</div>'); return; }
    setHtml(el2, `<div class="tbl-wrap"><table class="adm-tbl"><thead><tr><th>User</th><th class="num">Amount</th><th>Destination</th><th>Actions</th></tr></thead><tbody>
      ${pend.map((x) => `
      <tr>
        <td><b>${esc(x.username)}</b></td>
        <td class="num">${x.method === 'crypto' ? `$${x.amountUsd} <span class="muted u11">${esc(x.asset)}, net ${fmt(x.netUgx)} UGX</span>` : `${fmt(x.amount)} UGX`}</td>
        <td class="u11"><code class="u40">${esc(x.address || x.phone || '')}</code></td>
        <td><div class="row u12">
          ${x.method === 'crypto' && S.autopay?.configured ? `<button class="btn small" data-autopay-wd="${x.id}">${ic('bolt')} ${x.payout ? `Payout ${esc(x.payout.state)}` : `Pay`}</button>` : ''}
          <button class="btn small primary" data-pay-wd="${x.id}">${ic('check')} Paid</button>
          <button class="btn small sell" data-reject-wd="${x.id}">${ic('x')} Reject</button>
        </div></td>
      </tr>`).join('')}
      </tbody></table></div>`);
    el2.querySelectorAll('[data-pay-wd]').forEach((b) => b.onclick = () => reviewWithdrawal(b.dataset.payWd, true));
    el2.querySelectorAll('[data-reject-wd]').forEach((b) => b.onclick = () => reviewWithdrawal(b.dataset.rejectWd, false));
    el2.querySelectorAll('[data-autopay-wd]').forEach((b) => b.onclick = () => autoPayWithdrawal(b.dataset.autopayWd));
  } catch (e) { /* withdrawals fetch failed */ }
}

async function admActivity(pane) {
  admSkel(pane, 'activity', `
    <div class="card"><h3>${ic('bell')} Admin alerts &amp; notifications</h3>
      <p class="sub">Centralized alerts: large withdrawals, failed logins, FX pauses and support escalations. Every protected action is also in System logs.</p>
      <div id="wt-notifs"><p class="muted">Loading&hellip;</p></div></div>`);
  try {
    const w = await api('admin/watchtower');
    const n = $('#wt-notifs');
    if (n) setHtml(n, (w.adminAlerts || []).length
      ? w.adminAlerts.map((x) => `<div class="row u11"><span>${esc(x.message || x.text || '')}</span><span class="muted">${x.t ? new Date(x.t).toLocaleString() : esc(x.status || '')}</span></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No notifications yet</div>');
  } catch (e) { const n = $('#wt-notifs'); if (n) n.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function admLogs(pane) {
  admSkel(pane, 'logs', `
    <div class="card"><h3>${ic('layers')} Audit log &mdash; every protected action</h3>
      <p class="sub">Hash-chained: every entry commits to the one before it. The off-box mirror (platform log / AGRO_AUDIT_FILE / webhook) proves tampering - verify with scripts/verify-audit.mjs.</p>
      <div id="cc-chain" class="muted u11"></div>
      <input id="adm-audit-q" placeholder="Filter by action, actor or details (e.g. withdrawal, suspend, shock)" autocomplete="off" />
      <div id="wt-audit"><p class="muted">Loading&hellip;</p></div></div>
    <div class="card"><h3>Security events</h3>
      <p class="sub">Failed logins, lockouts and password resets, straight from the audit chain.</p>
      <div id="cc-sec"><p class="muted">Loading&hellip;</p></div></div>`);
  let timer = null;
  const SEC = ['login_locked', 'password_reset_via_phrase', 'user_suspended', 'user_unsuspended', 'user_sessions_revoked', 'user_role_changed'];
  const loadAudit = async () => {
    const qEl = $('#adm-audit-q');
    const q = qEl ? qEl.value.trim() : '';
    try {
      const r = await api(`admin/audit?limit=200${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      const box = $('#wt-audit');
      if (!box) return;
      setHtml(box, r.log.length
        ? `<table class="adm-tbl"><thead><tr><th>Time</th><th class="num">#</th><th>Action</th><th>Actor</th><th>Details</th></tr></thead><tbody>
          ${r.log.map((a) => `
          <tr>
            <td class="muted u11">${new Date(a.t).toLocaleString()}</td>
            <td class="num muted u11">${a.seq}</td>
            <td><b>${esc(a.action)}</b></td>
            <td class="muted">${esc(a.actor)}</td>
            <td class="u11">${esc(a.details || '')}</td>
          </tr>`).join('')}
          </tbody></table>`
        : '<div class="empty">Nothing matches that filter</div>');
      const chain = $('#cc-chain');
      if (chain) chain.innerHTML = r.head
        ? `<span class="badge approved">hash chain live</span> <code class="u40">${esc(String(r.head).slice(0, 16))}&hellip;</code>`
        : '<span class="badge pending">empty chain</span>';
      const sec = $('#cc-sec');
      if (sec) {
        const events = r.log.filter((a) => SEC.includes(a.action));
        setHtml(sec, events.length
          ? `<table class="adm-tbl"><thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead><tbody>
            ${events.map((a) => `<tr><td class="muted u11">${new Date(a.t).toLocaleString()}</td><td><b>${esc(a.action)}</b></td><td class="u11">${esc(a.details || '')}</td></tr>`).join('')}
            </tbody></table>`
          : '<div class="empty">No security events in the latest 200 entries</div>');
      }
    } catch (e) { const box = $('#wt-audit'); if (box) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  };
  const qi = $('#adm-audit-q');
  if (qi) qi.oninput = () => { clearTimeout(timer); timer = setTimeout(loadAudit, 300); };
  loadAudit();
}

async function admControls(pane) {
  admSkel(pane, 'controls', `
    <div class="card"><h3>${ic('lock')} Money kill switches</h3><p class="sub">Stop money movement in one tap without touching the market. The daily payout cap is set by environment variable.</p>
      <div class="row u12"><span>Deposits</span><button id="btn-dep-switch" class="btn small ghost">&hellip;</button></div>
      <div class="row u12"><span>Withdrawals</span><button id="btn-wd-switch" class="btn small ghost">&hellip;</button></div>
      <div id="payout-cap" class="muted u62"></div></div>
    <div class="card"><h3>${ic('bot')} Market-making bots &amp; treasury</h3>
      <div class="row u12"><span>Market-making bots</span><button id="btn-bots" class="btn small ghost">&hellip;</button></div>
      <div class="row u12"><span>Fund bots (UGX)</span>
        <span><input id="bot-fund" type="number" placeholder="5000000" class="u61" /><button id="btn-fund-bots" class="btn small primary">Fund</button></span>
      </div>
      <div class="row u12"><span>Fund treasury (UGX)</span>
        <span><input id="trs-fund" type="number" placeholder="10000000" class="u61" /><button id="btn-fund-treasury" class="btn small primary">Fund</button></span>
      </div>
    </div>
    <div class="card"><h3>${ic('shield')} Security policies</h3>
      <p class="sub">Admin login uses the 12-word recovery phrase plus TOTP 2FA when AGRO_ADMIN_TOTP_SECRET is set. IP allowlisting is controlled by AGRO_ADMIN_IPS. Every protected action lands in the hash-chained audit log.</p>
      <div id="sec-status" class="muted u42"><p class="muted">Loading&hellip;</p></div></div>`);
  try {
    const w = await api('admin/watchtower');
    S.moneyFlags = w.moneyFlags || S.moneyFlags; S.adminBots = w.bots; S.adminTreasury = w.treasury;
    const ds = $('#btn-dep-switch'); const ws = $('#btn-wd-switch');
    if (ds) ds.textContent = w.moneyFlags && w.moneyFlags.depositsPaused ? 'Paused - tap to open' : 'Open - tap to pause';
    if (ws) ws.textContent = w.moneyFlags && w.moneyFlags.withdrawalsPaused ? 'Paused - tap to open' : 'Open - tap to pause';
    const pc = $('#payout-cap');
    if (pc) pc.textContent = `Payout cap: ${fmt(w.payoutCapUgx)} UGX/day - paid today: ${fmt(w.paidTodayUgx)} UGX${w.totpRequired ? ' - admin 2FA on payouts' : ''}`;
    const bb = $('#btn-bots');
    if (bb) bb.textContent = w.bots.enabled ? 'Bots: ON (turn off)' : 'Bots: OFF (turn on)';
    const sec = $('#sec-status');
    if (sec) {
      setHtml(sec, `
        <div class="row u12"><span>TOTP 2FA (admin actions)</span><span>${w.totpRequired ? '<span class="badge approved">enforced</span>' : '<span class="badge pending">optional (no AGRO_ADMIN_TOTP_SECRET)</span>'}</span></div>
        <div class="row u12"><span>Off-box audit sink</span><span>${w.auditSinkConfigured ? '<span class="badge approved">configured</span>' : '<span class="badge rejected">not configured (AGRO_AUDIT_WEBHOOK)</span>'}</span></div>
        <div class="row u12"><span>Admin IP allowlist</span><span>${w.adminIpsConfigured ? '<span class="badge approved">configured</span>' : '<span class="badge pending">open (AGRO_ADMIN_IPS)</span>'}</span></div>`);
    }
  } catch (e) { const pc = $('#payout-cap'); if (pc) pc.textContent = e.message; }
  const dsw = $('#btn-dep-switch');
  if (dsw) dsw.onclick = async () => { try { const r = await adminApi('admin/money-flags', 'POST', { depositsPaused: !(S.moneyFlags && S.moneyFlags.depositsPaused) }); S.moneyFlags = r.moneyFlags; toast(r.moneyFlags.depositsPaused ? 'Deposits paused' : 'Deposits open'); renderTab('admin', true); } catch (e) { toast(e.message, true); } };
  const wsw = $('#btn-wd-switch');
  if (wsw) wsw.onclick = async () => { try { const r = await adminApi('admin/money-flags', 'POST', { withdrawalsPaused: !(S.moneyFlags && S.moneyFlags.withdrawalsPaused) }); S.moneyFlags = r.moneyFlags; toast(r.moneyFlags.withdrawalsPaused ? 'Withdrawals paused' : 'Withdrawals open'); renderTab('admin', true); } catch (e) { toast(e.message, true); } };
  const bb = $('#btn-bots');
  if (bb) bb.onclick = async () => {
    try { const r = await api('admin/bots', 'POST', { enabled: !S.adminBots?.enabled }); S.adminBots = r.bots; toast(r.bots.enabled ? 'Bots ON' : 'Bots OFF'); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
  const fb = $('#btn-fund-bots');
  if (fb) fb.onclick = async () => {
    try { const r = await api('admin/bots', 'POST', { fundUgx: Number($('#bot-fund').value) }); S.adminBots = r.bots; toast('Bots funded'); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
  const ftr = $('#btn-fund-treasury');
  if (ftr) ftr.onclick = async () => {
    try { const r = await api('admin/treasury', 'POST', { fundUgx: Number($('#trs-fund').value) }); S.adminTreasury = r.treasury; toast('Treasury funded'); renderTab('admin', true); }
    catch (e) { toast(e.message, true); }
  };
}

async function admReports(pane) {
  admSkel(pane, 'reports', `
    <div class="card"><h3>${ic('book')} Financial report</h3><p class="sub">Fee revenue, platform balances and money flows by status, for reconciliation and accounting.</p>
      <div id="cc-reports"><p class="muted">Loading&hellip;</p></div></div>
    <div class="card"><h3>Volume by market</h3><div id="cc-rep-markets"></div></div>`);
  try {
    const r = await api('admin/reports');
    const box = $('#cc-reports');
    if (!box) return;
    const statusTable = (title, map) => {
      const rows = Object.entries(map || {});
      return `<p class="sub u11">${title}</p>${rows.length
        ? rows.map(([st, v]) => `<div class="row u42"><span class="badge ${st === 'approved' || st === 'credited' ? 'approved' : st === 'rejected' ? 'rejected' : 'pending'}">${esc(st)}</span><span>${v.count} &bull; ${fmt(v.amountUgx)} UGX</span></div>`).join('<hr class="divider"/>')
        : '<div class="empty">None recorded</div>'}`;
    };
    setHtml(box, `
      <div class="row u42"><span>Treasury fees earned</span><b>${fmt(r.fees.treasuryUgx)} UGX</b></div>
      <div class="row u42"><span>LP pool fees accrued</span><b>${fmt(r.fees.lpUgx)} UGX</b></div>
      <hr class="divider"/>
      <div class="row u42"><span>User balances (real accounts)</span><b>${fmt(r.balances.userBalancesUgx)} UGX</b></div>
      <div class="row u42"><span>Liquidity pool TVL</span><b>${fmt(r.balances.lpTvlUgx)} UGX</b></div>
      <div class="row u42"><span>Vault TVL</span><b>${fmt(r.balances.vaultTvlUgx)} UGX</b></div>
      <div class="row u42"><span>Treasury balance</span><b>${fmt(r.balances.treasuryUgx)} UGX</b></div>
      <hr class="divider"/>
      ${statusTable('Deposits by status', r.deposits)}
      ${statusTable('Withdrawals by status', r.withdrawals)}`);
    const mk = $('#cc-rep-markets');
    if (mk) setHtml(mk, r.markets.length
      ? r.markets.map((m) => `<div class="row u42"><span><b>${esc(m.id)}</b></span><span class="muted">24h volume ${fmt(m.volume24hUgx)} UGX &bull; LP fees ${fmt(m.lpAccruedUgx)} UGX</span></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No markets yet</div>');
  } catch (e) { const box = $('#cc-reports'); if (box) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
}

async function reviewDeposit(id, approve) {
  try { const r = await adminApi(`admin/deposits/${id}/review`, 'POST', { approve }); toast(r.awaitingSecondAdmin ? 'Recorded — a second admin must confirm this large deposit' : approve ? 'Deposit approved & credited' : 'Deposit rejected'); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

async function loadAdminWallet() {
  const box = $('#admin-wallet');
  if (!box) return;
  try {
    const r = await adminApi('admin/wallet');
    if (!r.configured) { setHtml(box, '<p class="muted">Native wallets are off. Set <code>AGRO_EVM_XPUB</code> (deposit addresses) and <code>AGRO_HOT_EVM_KEY</code> (payouts) on the server.</p>'); return; }
    const row = (x) => `<div class="row u12"><b>${esc(assetNetwork(x.asset))}</b><span>${x.hot ? (x.hot.error ? `<span class="red">${esc(x.hot.error)}</span>` : `$${fmt(x.hot.tokenUsd)} USDT • ${x.hot.native.toFixed(4)} ${esc(x.hot.nativeSymbol)} gas`) : 'deposits only'}${x.scan && x.scan.error ? ` • <span class="red">scan: ${esc(x.scan.error.slice(0, 40))}</span>` : ''}</span></div>`;
    setHtml(box, `
      <div class="muted u11">Hot wallet ${r.hotAddress ? `<code class="u40">${esc(r.hotAddress)}</code>` : '(deposits only)'} • limits $${fmt(r.limits.perTxUsd)} per payout, $${fmt(r.limits.dailyUsd)} per day • sent today $${fmt(r.sentTodayUsd)}</div>
      ${r.assets.map(row).join('')}
      ${(r.networks || []).filter((n) => !n.ok).map((n) => `<div class="row u12"><b>${esc(n.label)}</b><span class="red">OFF \u2014 ${esc(n.error || 'not verified yet')}</span></div>`).join('')}
      <div class="muted u11">${r.addressesIssued} user addresses issued${r.held ? ` • <b>${r.held} deposits held</b> while deposits are paused` : ''}${r.dust.length ? ` • ${r.dust.length} dust deposits not credited` : ''}</div>
      ${r.inFlight.map((f) => `<div class="row u12"><span>${esc(f.id)} • $${fmt(f.usd)}</span><span class="badge ${f.state === 'failed' ? 'rejected' : 'pending'}">${esc(f.state)}</span></div>`).join('')}`);
  } catch (e) { setHtml(box, `<p class="muted">${esc(e.message)}</p>`); }
}

async function autoPayWithdrawal(id) {
  try { const r = await adminApi(`admin/withdrawals/${id}/autopay`, 'POST', {}); toast(r.awaitingSecondAdmin ? 'Recorded — a second admin must confirm this payout' : (r.withdrawal.payout ? 'Signed and sent — settles automatically when confirmed' : 'Submitted') + (r.withdrawal.txId ? ' — tx recorded, verify then approve' : ' — confirm it arrived, then approve')); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

async function reviewWithdrawal(id, approve) {
  let txId;
  if (approve) {
    txId = prompt('Payout TxID (paste after sending on-chain — optional, can leave blank):');
    if (txId === null) return;
  }
  try { const r = await adminApi(`admin/withdrawals/${id}/review`, 'POST', { approve, txId }); toast(r.awaitingSecondAdmin ? 'Recorded — a second admin must confirm' : approve ? 'Withdrawal paid from treasury' : 'Withdrawal rejected & refunded'); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

/* ================= LIVE DATA (SSE) ================= */

let sse = null;
let sseRetry = 0;
let lastTickAt = 0;

function startLiveData() {
  if (!S.timers) S.timers = [];
  S.timers.push(setInterval(refreshMe, 10000));
  S.timers.push(setInterval(checkStale, 5000));
  // Command Centre quiet refresh: re-fetch data every 20s while the admin view
  // is on screen. The build-once skeletons mean this only patches data
  // containers — never while the admin is typing or a user drawer is open.
  S.timers.push(setInterval(() => {
    if (S.tab !== 'admin' || document.hidden) return;
    const ae = document.activeElement;
    if (ae && ae.closest && ae.closest('#adm-pane') && ['INPUT', 'TEXTAREA', 'SELECT'].includes(ae.tagName)) return;
    if (document.querySelector('.adm-detail')) return;
    renderTab('admin', true);
  }, 20000));
  if (typeof EventSource === 'undefined') {
    S.timers.push(setInterval(refreshMarkets, 2500));
    return;
  }
  // The stream carries prices, not candles; the tick handler folds prices into the
  // live candles locally. Re-sync the full candle history once a minute so the
  // chart always matches the engine (and recovers from any drift).
  S.timers.push(setInterval(refreshMarkets, 60_000));
  sseOpen();
  document.addEventListener('visibilitychange', onVisChange);
  window.addEventListener('pagehide', sseClose);
}

function sseOpen() {
  if (sse || document.hidden) return;
  clearTimeout(sseRetry);
  try {
    sse = new EventSource('/api/stream');
    sse.onmessage = (ev) => {
      if (!ev.data || ev.data === 'ping') return;
      try { applyStreamTick(JSON.parse(ev.data)); } catch (_) { /* ignore malformed frame */ }
    };
    sse.onerror = () => {
      sseClose();
      sseRetry = setTimeout(sseOpen, 3000);
    };
  } catch (_) {
    S.timers.push(setInterval(refreshMarkets, 2500));
  }
}

function sseClose() {
  if (sse) {
    try { sse.close(); } catch (_) { /* already closed */ }
    sse = null;
  }
}

function onVisChange() {
  if (document.hidden) {
    sseClose();
  } else {
    sseOpen();
    refreshMe();
    refreshMarkets();
  }
}

function checkStale() {
  const b = $('#stale-banner');
  if (!b) return;
  const stale = !document.hidden && S.markets.length > 0 && lastTickAt && Date.now() - lastTickAt > 12000;
  b.classList.toggle('hidden', !stale);
}

function applyStreamTick(d) {
  lastTickAt = Date.now();
  const sb = $('#stale-banner');
  if (sb) sb.classList.add('hidden');
  if (typeof d.paused === 'boolean') S.paused = d.paused;
  if (d.marketHours) S.marketHours = d.marketHours;
  const pb = $('#paused-banner');
  if (pb) pb.classList.toggle('hidden', !S.paused);
  const cb = $('#closed-banner');
  if (cb) {
    const mh = S.marketHours || {};
    const closed = S.paused || mh.open === false;
    cb.classList.toggle('hidden', !closed);
  }
  if (!Array.isArray(d.markets)) return;
  for (const t of d.markets) {
    const m = S.markets.find((x) => x.id === t.id);
    if (!m) continue;
    if (t.priceUgx != null && t.priceUgx !== m.priceUgx) {
      const prev = m.priceUgx;
      m.priceUgx = t.priceUgx;
      m._flash = prev == null ? null : t.priceUgx > prev ? 'fu' : t.priceUgx < prev ? 'fd' : null;
    }
    if (t.priceUgx != null && typeof t.priceUgx === 'number' && t.priceUgx > 0) foldTickIntoCandles(m, t.priceUgx);
    if (t.change24h != null) m.change24h = t.change24h;
    if (t.spreadBps != null) m.spreadBps = t.spreadBps;
    if (t.bidUgx != null) m.bidUgx = t.bidUgx;
    if (t.askUgx != null) m.askUgx = t.askUgx;
    if (t.dayHighUgx != null) m.dayHighUgx = t.dayHighUgx;
    if (t.dayLowUgx != null) m.dayLowUgx = t.dayLowUgx;
    if (t.volume24h != null) m.volume24h = t.volume24h;
    if (t.shock !== undefined) m.shock = t.shock;
    if (Array.isArray(t.spark) && t.spark.length) m.sparkline = t.spark;
  }
  const route = currentRoute();
  if (route.tab === 'markets') updateMarketsDom();
  else if (route.tab === 'trade') {
    updateTradeHeader();
    updateTicketDom();
    updateOrderBookDom();
    if (route.sub[0] !== 'swap') drawMainChart();
  }
  if (Date.now() - (S._snapAt || 0) > 30000) {
    S._snapAt = Date.now();
    saveMarketSnapshot({ markets: S.markets, commodities: S.commodities, paused: S.paused, marketHours: S.marketHours });
  }
}

/* ================= SHARED HELPERS ================= */

function txReceipt(t) {
  if (!t) return;
  const TX_ICONS = { shock_close: 'bolt', trade_open: 'swap', trade_close: 'swap', deposit: 'deposit', withdraw_pending: 'withdraw', lp_add: 'drop', lp_remove: 'drop', vault_join: 'vault', vault_leave: 'vault', protect_buy: 'shield', protect_payout: 'shield' };
  const isPaper = (t.meta && t.meta.paper) || t.type === 'paper_close' || t.type === 'paper_auto';
  const icon = isPaper ? 'flask' : (TX_ICONS[t.type] || 'clock');
  openSheet(`
    <div class="ok"><svg aria-hidden="true"><use href="#i-${icon}"/></svg></div>
    <h2 class="u15">${esc(t.note || t.type)}</h2>
    <div class="sum">
      <div><span>Amount</span><b class="${t.amount >= 0 ? 'green' : 'red'}">${t.amount >= 0 ? '+' : ''}${money(t.amount)}</b></div>
      <div><span>Date</span><b>${new Date(t.t).toLocaleString()}</b></div>
      <div><span>Status</span><b class="green">Completed</b></div>
      ${isPaper ? '<div><span>Type</span><b>Practice money</b></div>' : ''}
    </div>
    <button id="txr-done" class="btn ghost">Close</button>
  `);
  const d = $('#txr-done');
  if (d) d.onclick = closeSheet;
}

function kycStepsDone() {
  const st = S.user?.kycStatus || 'none';
  if (st === 'approved') return 3;
  if (st === 'pending') return 2;
  if (st === 'rejected') return 1;
  return 0;
}

/* ================= BOOT ================= */

$('#btn-login').onclick = emailLogin;
$('#btn-goto-register').onclick = () => showAuthStep('register');
$('#btn-goto-phrase-login').onclick = () => showAuthStep('phrase-user');
$('#btn-back-login').onclick = () => showAuthStep('login');
$('#btn-back-login-2').onclick = () => showAuthStep('login');
$('#btn-phrase-user-next').onclick = phraseLoginStart;
$('#phrase-username').addEventListener('keydown', (e) => { if (e.key === 'Enter') phraseLoginStart(); });
$('#auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') emailLogin(); });
$('#btn-forgot').onclick = () => {
  const ferr = $('#forgot-error');
  if (ferr) ferr.textContent = '';
  $('#forgot-step-username').classList.remove('hidden');
  $('#forgot-step-words').classList.add('hidden');
  $('#forgot-step-done').classList.add('hidden');
  const fu = $('#forgot-username');
  fu.value = $('#auth-email').value.includes('@') ? '' : $('#auth-email').value.trim();
  showAuthStep('forgot');
  fu.focus();
};
$('#btn-forgot-back-login').onclick = () => showAuthStep('login');
$('#btn-forgot-start').onclick = forgotPasswordStart;
$('#forgot-username').addEventListener('keydown', (e) => { if (e.key === 'Enter') forgotPasswordStart(); });
$('#btn-forgot-reset').onclick = forgotPasswordReset;
$('#btn-forgot-tologin').onclick = () => showAuthStep('login');
$('#btn-demo').onclick = enterDemo;
$('#demo-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') enterDemo(); });
$('#demo-exit').onclick = (e) => { e.preventDefault(); logout(); };
$('#btn-register').onclick = () => register();
$('#btn-verify').onclick = verifyLogin;
$('#btn-challenge-back').onclick = () => showAuthStep('phrase-user');
$('#btn-choice-real').onclick = () => showAuthStep('login');
$('#btn-choice-demo').onclick = () => showAuthStep('demo');
$('#btn-back-choice-demo').onclick = () => showAuthStep('choice');
$('#phrase-written').onchange = (e) => { $('#btn-phrase-done').disabled = !e.target.checked; };
$('#btn-phrase-done').onclick = async () => {
  if (S.pendingAuth) {
    try {
      const r = await api('auth/login', 'POST', { email: S.pendingAuth.email, password: S.pendingAuth.password });
      finishLogin(r);
    } catch (e) {
      showAuthStep('login');
      $('#auth-email').value = S.pendingAuth.email;
      $('#auth-error').textContent = 'Account created — log in with your email and password';
    }
  } else {
    showAuthStep('login');
  }
};
$('#btn-notif').onclick = () => go('#/account/notifications');
$('#view').addEventListener('click', (e) => {
  const dep = e.target.closest('[data-dep]');
  if (dep) {
    if (dep.dataset.dep === 'internal') return go('#/wallet/receive');
    S.depMode = 'external';
    go('#/wallet/deposit/external');
    return;
  }
  const snd = e.target.closest('[data-send]');
  if (snd) {
    if (snd.dataset.send === 'withdraw') return go('#/wallet/withdraw');
    S.sendMode = 'app';
    go('#/wallet/send/app');
  }
});
document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => { S.tabNav = true; go(b.dataset.route); }; });
$('#nav-back').onclick = () => { if (currentRoute().tab === 'admin') go('#/account'); else history.back(); };
$('#veil').onclick = closeSheet;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
$('#auth-username').addEventListener('keydown', (e) => { if (e.key === 'Enter') register(); });
$('#reg-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') register(); });

let _availTimer = 0;
let _availSeq = 0;
async function checkAvailability() {
  const seq = ++_availSeq;
  const uh = $('#username-hint');
  const eh = $('#email-hint');
  const username = $('#auth-username').value.trim().toLowerCase();
  const email = $('#reg-email').value.trim().toLowerCase();
  const q = [];
  if (username.length >= 3) q.push(`username=${encodeURIComponent(username)}`);
  if (email.includes('@') && email.includes('.')) q.push(`email=${encodeURIComponent(email)}`);
  if (!q.length) {
    if (uh) { uh.textContent = ''; uh.style.color = ''; }
    if (eh) { eh.textContent = ''; eh.style.color = ''; }
    return;
  }
  clearTimeout(_availTimer);
  _availTimer = setTimeout(async () => {
    try {
      const r = await api(`auth/availability?${q.join('&')}`);
      if (seq !== _availSeq) return;
      if (uh) {
        const v = r.username;
        setHtml(uh, v ? `${v.ok ? ic('check') : ic('x')} ${esc(v.reason)}` : '');
        uh.style.color = v && !v.ok ? '#ef4444' : '';
      }
      if (eh) {
        const v = r.email;
        setHtml(eh, v ? `${v.ok ? ic('check') : ic('x')} ${esc(v.reason)}` : '');
        eh.style.color = v && !v.ok ? '#ef4444' : '';
      }
    } catch (_) { /* hints stay silent when the check fails */ }
  }, 400);
}
$('#auth-username').addEventListener('input', checkAvailability);
$('#reg-email').addEventListener('input', checkAvailability);

async function boot() {
  applyTheme();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!sessionStorage.getItem('agro_sw_reloaded')) {
        sessionStorage.setItem('agro_sw_reloaded', '1');
        location.reload();
      }
    });
  }
  const refParam = new URLSearchParams(location.search).get('ref');
  if (refParam) {
    localStorage.setItem('agro_ref', refParam.toUpperCase());
    history.replaceState(null, '', location.pathname);
  }
  try {
    const r = await api('config');
    S.countries = r.countries;
    S.tzMap = r.timezones;
    S.autoPrices = r.autoPrices || {};
  } catch (_) { /* select stays empty; server default UG applies */ }
  const sel = $('#auth-country');
  if (sel && S.countries.length) {
    sel.innerHTML = S.countries.map((c) => `<option value="${c.code}">${c.flag} ${c.name} — ${c.currency}</option>`).join('');
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const code = S.tzMap[tz];
      if (code) {
        sel.value = code;
        $('#loc-detect-note').textContent = `— we detected ${tz.replace(/_/g, ' ')}`;
      }
    } catch (_) { /* keep default */ }
  }
  const refInput = $('#auth-ref');
  if (refInput && !refInput.value) refInput.value = localStorage.getItem('agro_ref') || '';
  if (S.token) {
    // Only a real 401 from the server proves the session is dead. A timeout
    // or unreachable host (e.g. the server waking from idle) used to wipe the
    // token here and log the user out on every refresh — so retry instead,
    // and if the server stays unreachable, KEEP the token for the next try.
    let me = null;
    let invalid = false;
    for (let attempt = 0; attempt < 3 && !me; attempt++) {
      try {
        me = await api('me');
      } catch (e) {
        if (e.status === 401 || String(e.message).includes('Unauthorized')) { invalid = true; break; }
        if (attempt < 2) await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
      }
    }
    if (me) {
      S.user = me.user;
      enterApp();
      return;
    }
    if (invalid) {
      S.token = null;
      localStorage.removeItem('agro_token');
    } else {
      showAuthStep('choice');
      const err = $('#auth-error');
      if (err) err.textContent = 'Cannot reach the server right now — your session is kept, try again in a moment';
      return;
    }
  }
  showAuthStep('choice');
}

boot();

;(function(){const t=document.getElementById('terms-text'); if(t) loadDoc('TERMS', TERMS_HTML, t);})();
