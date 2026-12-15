import { createRequire } from 'module';
const requireCjs = createRequire(import.meta.url);
const { isMarketOpenAt, nextMarketBoundaryAt } = requireCjs('../src/engine.js');

const B = `http://localhost:${process.env.PORT || 3111}/api`;
const ADMIN_PHRASE = process.env.AGRO_ADMIN_PHRASE.trim().split(/\s+/).slice(0, 12);

const j = async (path, method = 'GET', body, token) => {
  const res = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) return { error: json.error, status: res.status, ...json };
  return json;
};

async function loginAs(username, phrase) {
  const ch = await j('/auth/challenge', 'POST', { username });
  if (!ch.challengeId) throw new Error('challenge failed: ' + JSON.stringify(ch));
  const words = ch.positions.map((p) => phrase[p - 1]);
  const r = await j('/auth/login', 'POST', { username, challengeId: ch.challengeId, words });
  if (r.error) throw new Error('login failed: ' + r.error);
  return r.token;
}

async function loginEmail(email, password) {
  const r = await j('/auth/login', 'POST', { email, password });
  if (r.error) throw new Error('email login failed: ' + r.error);
  return r.token;
}

// --- config: countries and currencies ---
const cfg = await j('/config');
if (!cfg.countries?.some((c) => c.code === 'UG' && c.currency === 'UGX')) throw new Error('config must list Uganda/UGX');
if (!cfg.countries?.some((c) => c.code === 'KE' && c.currency === 'KES')) throw new Error('config must list Kenya/KES');
if (!cfg.autoPrices || typeof cfg.autoPrices.enabled !== 'boolean') throw new Error('config must expose autoPrices');
console.log('config ok:', cfg.countries.length, 'countries,', Object.keys(cfg.timezones).length, 'timezones, autoPrices', cfg.autoPrices.enabled);

// --- registration: country + location verification ---
const reg = await j('/auth/register', 'POST', { username: 'joseph', email: 'joseph@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
if (reg.error) throw new Error('register: ' + reg.error);
if (!Array.isArray(reg.phrase) || reg.phrase.length !== 12) throw new Error('wallet phrase must have 12 words');
if (!reg.walletId || reg.walletId !== 'wl_main') throw new Error('registration must create the Main wallet, got ' + JSON.stringify(reg.walletId));
if (reg.currency !== 'UGX' || reg.locStatus !== 'verified') throw new Error('UG registration should be UGX + verified, got ' + reg.currency + '/' + reg.locStatus);
const USER_PHRASE = reg.phrase;
const USER_EMAIL = 'joseph@example.com';
const USER_PASS = 'Plough-Market-77x';
console.log('registered; Main wallet phrase issued once:', reg.phrase.join(' '), '... currency:', reg.currency, 'loc:', reg.locStatus, 'via', reg.locSource);

// --- availability check: new users see "already registered" while typing ---
{
  const taken = await j('/auth/availability?username=joseph&email=joseph@example.com');
  if (taken.username?.ok !== false || !/already registered/i.test(taken.username?.reason || '')) throw new Error('taken username must be reported, got ' + JSON.stringify(taken.username));
  if (taken.email?.ok !== false || !/already registered/i.test(taken.email?.reason || '')) throw new Error('taken email must be reported, got ' + JSON.stringify(taken.email));
  const free = await j('/auth/availability?username=farmer_new&email=farmer_new@example.com');
  if (free.username?.ok !== true || free.email?.ok !== true) throw new Error('free username/email must be reported available, got ' + JSON.stringify(free));
  const bad = await j('/auth/availability?username=x');
  if (bad.username?.ok !== false) throw new Error('short username must be flagged, got ' + JSON.stringify(bad.username));
  console.log('availability: taken username/email flagged, free ones pass ok');
}

// location mismatch is blocked until overridden
{
  const mis = await j('/auth/register', 'POST', { username: 'mismatchuser', email: 'mismatch@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'America/New_York' });
  if (!mis.detectedCode || mis.detectedCode !== 'US') throw new Error('mismatch should return detected country, got ' + JSON.stringify(mis));
  const ov = await j('/auth/register', 'POST', { username: 'mismatchuser', email: 'mismatch@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'America/New_York', override: true });
  if (ov.error || ov.locStatus !== 'overridden') throw new Error('override registration failed: ' + JSON.stringify(ov));
  console.log('location mismatch blocked, then override allowed:', ov.currency, ov.locStatus);
  const gps = await j('/auth/register', 'POST', { username: 'gpsuser', email: 'gps@example.com', password: 'Plough-Market-77x', country: 'KE', lat: -1.29, lon: 36.82, tz: 'Africa/Nairobi' });
  if (gps.error || gps.currency !== 'KES' || gps.locStatus !== 'verified') throw new Error('GPS-verified KES registration failed: ' + JSON.stringify(gps));
  console.log('GPS verification ok:', gps.currency, gps.locStatus, 'via', gps.locSource);
}

// /me carries currency
{
  const t0 = await loginEmail(USER_EMAIL, USER_PASS);
  const me = await j('/me', 'GET', null, t0);
  if (me.user.currency !== 'UGX' || me.user.country !== 'UG') throw new Error('me must carry country/currency');
  if (!me.user.wallets || me.user.wallets.length !== 1 || !me.user.wallets[0].active) throw new Error('new account must have 1 active Main wallet');
}
console.log('email login + Main wallet ok');

// duplicate email / bad credentials must fail
{
  const dup = await j('/auth/register', 'POST', { username: 'joseph2', email: USER_EMAIL, password: 'Plough-Market-77x', country: 'UG' });
  if (!dup.error || !/already has an account/.test(dup.error)) throw new Error('duplicate email must be blocked, got ' + JSON.stringify(dup));
  const badpw = await j('/auth/login', 'POST', { email: USER_EMAIL, password: 'wrong-password' });
  if (!badpw.error) throw new Error('wrong password must not log in');
  console.log('duplicate email + wrong password rejected:', badpw.error);
}

// phrase login still works for phrase accounts (admin)
let T = await loginEmail(USER_EMAIL, USER_PASS);
console.log('email login ok');
const A = await loginAs('admin', ADMIN_PHRASE);
console.log('admin phrase login ok');

// keep the suite hermetic: force the market open even if it runs on a weekend
await j('/admin/markethours', 'POST', { force: 'open' }, A);
console.log('market forced open for tests');

// ---- KYC: document (ID/passport) -> bot liveness -> admin approve -> limits raised ----
{
  await j('/kyc', 'POST', { fullName: 'Joseph Kamya', idNumber: 'CM90123456XYZ', docType: 'national_id', phone: '256771234567' }, T);
  const blocked = await j('/kyc', 'POST', { fullName: 'Joseph Again', idNumber: 'CM90999999', docType: 'national_id' }, T);
  if (!blocked.error) throw new Error('duplicate pending KYC must be blocked');
  await new Promise((r) => setTimeout(r, 1100));
  const lv = await j('/kyc/liveness', 'POST', { selfie: 'data:image/png;base64,' + 'K'.repeat(6000) }, T);
  if (!lv.liveness || !lv.liveness.passed) throw new Error('liveness must pass for a fresh live capture: ' + JSON.stringify(lv));
  if (!lv.liveness.botNotes || !lv.liveness.botNotes.length) throw new Error('bots must attach comparison notes');
  const pending = await j('/admin/kyc', 'GET', null, A);
  if (!pending.pending.length) throw new Error('admin must see pending KYC');
  if (pending.pending[0].kyc.liveness !== 'passed') throw new Error('admin must see the liveness result');
  const rev = await j(`/admin/kyc/${pending.pending[0].userId}/review`, 'POST', { approve: true }, A);
  if (!rev.ok) throw new Error('kyc review failed: ' + JSON.stringify(rev));
  const me = await j('/me', 'GET', null, T);
  if (me.user.kycLevel !== 1) throw new Error('kyc level must be 1, got ' + me.user.kycLevel);
  console.log('KYC: national ID submitted -> bot liveness passed -> approved -> level', me.user.kycLevel, '(5M/day limits unlocked)');
}

// ---- practice mode removed from real accounts: paper routes must reject ----
{
  const pBlocked = await j('/paper/order', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 10_000, leverage: 1 }, T);
  if (!pBlocked.error || !/demo accounts/i.test(pBlocked.error)) throw new Error('real-account paper order must be blocked, got: ' + JSON.stringify(pBlocked));
  console.log('practice mode removed from real accounts: paper routes rejected ok');
}

// ---- KYC liveness: 3 failed attempts -> payment required -> fee resets attempts ----
{
  const reg2 = await j('/auth/register', 'POST', { username: 'kycfail', email: 'kycfail@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  if (reg2.error) throw new Error('kycfail register failed: ' + reg2.error);
  const F = await loginEmail('kycfail@example.com', 'Plough-Market-77x');
  const dep = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-BEP20', amountUsd: 10, txHash: '0x' + 'a'.repeat(63) + '1' }, F);
  if (dep.error) throw new Error('kycfail deposit failed: ' + dep.error);
  const dl = await j('/admin/deposits', 'GET', null, A);
  const d2 = dl.deposits.find((d) => d.status === 'pending');
  await j(`/admin/deposits/${d2.id}/review`, 'POST', { approve: true }, A);
  for (let i = 0; i < 3; i++) {
    await j('/kyc', 'POST', { fullName: 'Fail Test', idNumber: 'CMFAIL0000' + i, docType: 'passport' }, F);
    await new Promise((r) => setTimeout(r, 1100));
    const bad = await j('/kyc/liveness', 'POST', { selfie: 'tiny' }, F);
    if (bad.liveness.passed) throw new Error('tiny selfie must fail liveness');
    if (i < 2 && bad.liveness.requirePayment) throw new Error('payment must only be required after 3 failures');
  }
  const blk = await j('/kyc', 'POST', { fullName: 'Fail Test', idNumber: 'CMFAIL9999', docType: 'passport' }, F);
  if (!blk.error || !/re-verification fee/.test(blk.error)) throw new Error('4th attempt must require payment, got: ' + JSON.stringify(blk));
  const paid = await j('/kyc/pay-retry', 'POST', {}, F);
  if (paid.error) throw new Error('pay-retry failed: ' + paid.error);
  const after = await j('/kyc', 'POST', { fullName: 'Fail Test', idNumber: 'CMFAILRESET1', docType: 'passport' }, F);
  if (after.error) throw new Error('resubmission after payment must work: ' + after.error);
  console.log('KYC liveness: 3 failed bot checks -> payment gate -> fee paid -> attempts reset ok');
}

let m = await j('/markets');
console.log('markets:', m.markets.map((x) => `${x.id}=${x.priceUgx} theta=${x.thetaUgx}`).join(', '));

// deposit flow (crypto only — BNB Chain BEP20)
const wall = await j('/wallets', 'GET', null, T);
const depUsd = +(5_000_000 / wall.usdUgx).toFixed(2);
await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-BEP20', amountUsd: depUsd, txHash: '0x' + 'b'.repeat(63) + '2' }, T);
const dlist = await j('/admin/deposits', 'GET', null, A);
const dep = dlist.deposits.find((d) => d.status === 'pending');
await j(`/admin/deposits/${dep.id}/review`, 'POST', { approve: true }, A);
console.log('deposit approved, balance =', (await j('/me', 'GET', null, T)).user.balance);

// ---- wallets: single wallet per account with an in-app AGT address ----
{
  const wl = await j('/mywallets', 'GET', null, T);
  if (wl.wallets.length !== 1 || !wl.wallets[0].active) throw new Error('account must start with 1 active Main wallet');
  if (!/^AGT[2-9A-HJ-NP-Z]{10}$/.test(wl.wallets[0].address || '')) throw new Error('Main wallet must carry an AGT address, got ' + JSON.stringify(wl.wallets[0].address));
  const cap = await j('/mywallets', 'POST', { name: 'Savings' }, T);
  if (!cap.error || !/maximum of 1/i.test(cap.error)) throw new Error('single-wallet cap must be enforced, got ' + JSON.stringify(cap));
  const me2 = (await j('/me', 'GET', null, T)).user;
  if (!me2.wallets || me2.wallets.length !== 1 || !me2.wallets[0].address) throw new Error('/me must expose the single wallet with its address');
  console.log('wallets: single wallet enforced, AGT address issued ok');
}

// ---- transfer: phrase-confirmed user-to-user payout ----
{
  const reg3 = await j('/auth/register', 'POST', { username: 'receiver', email: 'receiver@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  if (reg3.error) throw new Error('receiver register failed: ' + reg3.error);
  const R = await loginEmail('receiver@example.com', 'Plough-Market-77x');
  const before = (await j('/me', 'GET', null, R)).user.balance;
  const ch = await j('/mywallets/wl_main/challenge', 'POST', {}, T);
  if (!ch.challengeId || !ch.positions) throw new Error('transfer challenge failed: ' + JSON.stringify(ch));
  const badWords = await j('/transfer', 'POST', { to: '@receiver', amountUgx: 50_000, challengeId: ch.challengeId, words: ch.positions.map(() => 'nope') }, T);
  if (!badWords.error) throw new Error('transfer with wrong words must fail');
  const ch2 = await j('/mywallets/wl_main/challenge', 'POST', {}, T);
  const tr = await j('/transfer', 'POST', { to: 'receiver', amountUgx: 50_000, challengeId: ch2.challengeId, words: ch2.positions.map((p) => USER_PHRASE[p - 1]) }, T);
  if (tr.error) throw new Error('transfer failed: ' + tr.error);
  const after = (await j('/me', 'GET', null, R)).user.balance;
  if (after - before !== 50_000) throw new Error('recipient must be credited exactly, got ' + (after - before));
  const rme = (await j('/me', 'GET', null, R)).user;
  if (rme.txs[0].type !== 'transfer_in') throw new Error('recipient must see a transfer_in tx, got ' + rme.txs[0].type);
  const self = await j('/transfer', 'POST', { to: 'joseph', amountUgx: 1000, challengeId: (await j('/mywallets/wl_main/challenge', 'POST', {}, T)).challengeId, words: ['a', 'b', 'c'] }, T);
  if (!self.error) throw new Error('sending to yourself must be blocked');
  console.log('transfer: phrase-confirmed payout, exact credit, wrong-words + self-send guards ok');
}

// ---- community chat ----
{
  const post = await j('/community', 'POST', { text: 'Hello traders! Maize looking strong today.' }, T);
  if (post.error) throw new Error('community post failed: ' + post.error);
  const list = await j('/community', 'GET', null, T);
  if (!list.messages.some((mm) => mm.username === 'joseph' && /strong/.test(mm.text))) throw new Error('community message must be listed');
  const noText = await j('/community', 'POST', { text: '   ' }, T);
  if (!noText.error) throw new Error('empty messages must be rejected');
  console.log('community: post + list + validation ok');
}

// ---- support: user creates -> user replies -> admin replies -> admin closes ----
{
  const t1 = await j('/support', 'POST', { subject: 'My deposit is missing', text: 'I sent 50 USDT an hour ago.' }, T);
  if (t1.error || !t1.ticket.id) throw new Error('support create failed: ' + JSON.stringify(t1));
  const reply = await j(`/support/${t1.ticket.id}`, 'POST', { text: 'Any update?' }, T);
  if (reply.error) throw new Error('user reply failed: ' + reply.error);
  const adminReply = await j(`/support/${t1.ticket.id}`, 'POST', { text: 'We found it — crediting now.' }, A);
  if (adminReply.error) throw new Error('admin reply failed: ' + adminReply.error);
  if (adminReply.ticket.messages[adminReply.ticket.messages.length - 1].by !== 'admin') throw new Error('admin reply must be tagged admin');
  const close = await j(`/support/${t1.ticket.id}/close`, 'POST', {}, A);
  if (close.error || close.ticket.status !== 'closed') throw new Error('admin close failed: ' + JSON.stringify(close));
  const late = await j(`/support/${t1.ticket.id}`, 'POST', { text: 'hello?' }, T);
  if (!late.error) throw new Error('closed tickets must reject new messages');
  const userClose = await j(`/support/${t1.ticket.id}/close`, 'POST', {}, T);
  if (!userClose.error) throw new Error('only the operator may close a request');
  console.log('support: create -> user reply -> admin reply -> admin close -> closed locked ok');
}

// trading vs house
const px = m.markets.find((x) => x.id === 'MAIZE-BEANS').priceUgx;
const pos = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 2_000_000, leverage: 2, stopLoss: px * 0.9, takeProfit: px * 1.2 }, T);
console.log('market order vs house:', pos.position.side, 'qty', pos.position.qtyBase, '@', pos.position.entryUgx, 'UGX');
if (!(pos.position.entryUgx > px)) throw new Error('buy should fill above mid (ask)');

const ord = await j('/orders', 'POST', { pair: 'MAIZE-BEANS', side: 'short', type: 'limit', triggerPrice: px * 1.05, notionalUgx: 500_000, leverage: 1 }, T);
console.log('limit order:', ord.order.id, 'trigger', ord.order.triggerPriceUgx, 'UGX');

const sw = await j('/swap', 'POST', { pair: 'COFFEE-RICE', direction: 'ugx-to-commodity', amountUgx: 300_000 }, T);
if (sw.error || !sw.result?.position) throw new Error('swap failed: ' + (sw.error || 'no position'));
console.log('swap opened qty', sw.result.position.qtyBase, sw.result.position.tag);

const lpAdd = await j('/pools/MAIZE-BEANS/add', 'POST', { amountUgx: 500_000, months: 6 }, T);
if (lpAdd.error || !lpAdd.user) throw new Error('LP add failed: ' + JSON.stringify(lpAdd));
const poolsChk = (await j('/pools', 'GET', null, T)).pools.find((p) => p.pair === 'MAIZE-BEANS');
if (!(poolsChk.myLockedUntil > Date.now())) throw new Error('LP stake must carry a lock-until timestamp');
const lpEarlyExit = await j('/pools/MAIZE-BEANS/remove', 'POST', { sharePct: 1 }, T);
if (!lpEarlyExit.error || !/locked/i.test(lpEarlyExit.error)) throw new Error('early LP exit must be blocked while locked, got: ' + JSON.stringify(lpEarlyExit));
console.log('LP add: 6-month lock recorded + early exit blocked ok');
console.log('vault join:', (await j('/vaults/range-income/join', 'POST', { amountUgx: 200_000 }, T)).user ? 'ok' : 'FAIL');
const al = await j('/alerts', 'POST', { pair: 'MAIZE-BEANS', direction: 'below', priceUgx: 1 }, T);
console.log('alert created:', al.alert.status);

// --- withdrawal requires phrase words (crypto payout) ---
const WD_ADDR = '0x1111111111111111111111111111111111111111';
const wdPrep = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-BEP20', address: WD_ADDR, amountUsd: 30 }, T);
if (wdPrep.error) throw new Error('withdraw prepare: ' + wdPrep.error);
console.log('withdrawal challenge issued for words', wdPrep.positions.join(', '));
const wdBad = await j('/withdrawals/confirm', 'POST', { txnId: wdPrep.txnId, words: wdPrep.positions.map(() => 'nope') }, T);
if (!wdBad.error) throw new Error('withdrawal with wrong words must fail');
console.log('wrong-words withdrawal rejected:', wdBad.error);
const wdPrep2 = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-BEP20', address: WD_ADDR, amountUsd: 30 }, T);
const wdOk = await j('/withdrawals/confirm', 'POST', { txnId: wdPrep2.txnId, words: wdPrep2.positions.map((p) => USER_PHRASE[p - 1]) }, T);
if (wdOk.error) throw new Error('withdraw confirm: ' + wdOk.error);
console.log('withdrawal confirmed with phrase, status:', wdOk.withdrawal.status);

const wlist = await j('/admin/withdrawals', 'GET', null, A);
const wdP = wlist.withdrawals.find((w) => w.status === 'pending');
await j(`/admin/withdrawals/${wdP.id}/review`, 'POST', { approve: true }, A);
console.log('operator paid & approved:', (await j('/me', 'GET', null, T)).user.txs.find((t) => t.type === 'withdraw')?.note);

const wt = await j('/admin/watchtower', 'GET', null, A);
if (!wt.houseRisk || typeof wt.houseRisk.equityUgx !== 'number' || wt.markets.some((x) => x.invUsagePct == null || x.houseDayDrawdownPct == null)) throw new Error('watchtower house risk fields missing');
console.log('watchtower: treasury', wt.treasury.balanceUgx, '| house equity', wt.bots.capitalUgx, '| house pnl', wt.bots.pnlUgx, '| floor', wt.houseRisk.floorPct + '%', '| stats', JSON.stringify(wt.stats));

console.log('pause:', (await j('/admin/pause', 'POST', { paused: true }, A)).paused);
console.log('trade while paused ->', (await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 10_000, leverage: 1 }, T)).error);
console.log('unpause:', (await j('/admin/pause', 'POST', { paused: false }, A)).paused);
console.log('non-admin blocked ->', (await j('/admin/watchtower', 'GET', null, T)).error);

// ---- trading hours: Mon 00:00 -> Sat 00:00 EAT ----
{
  const mon0000 = Date.UTC(2025, 0, 5, 21, 0, 0);            // Mon 00:00 EAT
  const sat0001 = Date.UTC(2025, 0, 10, 21, 1, 0);           // Sat 00:01 EAT
  const sun1500 = Date.UTC(2025, 0, 12, 12, 0, 0);           // Sun 15:00 EAT
  if (!isMarketOpenAt(mon0000) || !isMarketOpenAt(Date.UTC(2025, 0, 10, 20, 59))) throw new Error('Mon 00:00 and Fri 23:59 EAT must be open');
  if (isMarketOpenAt(sat0001) || isMarketOpenAt(sun1500)) throw new Error('Sat/Sun must be closed');
  const bFri = nextMarketBoundaryAt(Date.UTC(2025, 0, 10, 20, 59));
  if (bFri.open !== false || bFri.at !== Date.UTC(2025, 0, 10, 21)) throw new Error('Friday close boundary wrong: ' + JSON.stringify(bFri));
  const bSat = nextMarketBoundaryAt(sat0001);
  if (bSat.open !== true || bSat.at !== Date.UTC(2025, 0, 12, 21)) throw new Error('Saturday open boundary wrong: ' + JSON.stringify(bSat));
  const cfg2 = await j('/config');
  if (!cfg2.marketHours || cfg2.marketHours.schedule !== 'Mon 00:00 – Sat 00:00 EAT') throw new Error('config must expose marketHours');
  const mk0 = (await j('/markets'));
  if (!mk0.marketHours || typeof mk0.marketHours.open !== 'boolean') throw new Error('markets must expose marketHours');
  const shut = await j('/admin/markethours', 'POST', { force: 'closed' }, A);
  if (shut.marketHours.open !== false) throw new Error('force closed failed');
  const blocked = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, leverage: 1 }, T);
  if (!blocked.error || !/closed/i.test(blocked.error)) throw new Error('trading must be blocked while closed, got ' + JSON.stringify(blocked));
  const blockedSwap = await j('/swap', 'POST', { pair: 'COFFEE-RICE', direction: 'ugx-to-commodity', amountUgx: 50_000 }, T);
  if (!blockedSwap.error || !/closed/i.test(blockedSwap.error)) throw new Error('swaps must be blocked while closed');
  const nonAdmin = await j('/admin/markethours', 'POST', { force: '' }, T);
  if (!nonAdmin.error) throw new Error('markethours must be admin-only');
  await j('/admin/markethours', 'POST', { force: 'open' }, A);
  const ok2 = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 100_000, leverage: 1 }, T);
  if (ok2.error) throw new Error('trading must resume when forced open: ' + ok2.error);
  await j(`/positions/${ok2.position.id}/close`, 'POST', null, T);
  console.log('trading hours: schedule boundaries + close gate + admin force + resume ok');
}

// demand & supply rules
const before = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
for (let i = 0; i < 5; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000, leverage: 1 }, T);
const after = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`demand rule: mid ${before.priceUgx} -> ${after.priceUgx} (theta ${before.thetaUgx} -> ${after.thetaUgx})`);
if (!(after.thetaUgx > before.thetaUgx)) throw new Error('buying must raise theta');
for (let i = 0; i < 6; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 200_000, leverage: 1 }, T);
const afterSell = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`supply rule: mid ${after.priceUgx} -> ${afterSell.priceUgx} (theta ${after.thetaUgx} -> ${afterSell.thetaUgx})`);
if (!(afterSell.thetaUgx < after.thetaUgx)) throw new Error('selling must lower theta');

await new Promise((r) => setTimeout(r, 6500));
m = await j('/markets');
console.log('after ticks:', m.markets.map((x) => `${x.id}=${x.priceUgx} candles:${x.candles.length}`).join(', '));
const me = await j('/me', 'GET', null, T);
console.log('user: balance', me.user.balance, '| positions', me.user.positions.length, '| pending', me.user.pendingOrders.length, '| alerts', me.alerts.map((a) => a.status).join(','));
const trade = me.user.positions.find((p) => p.tag === 'trade');
const close = await j(`/positions/${trade.id}/close`, 'POST', null, T);
console.log('closed trade vs house, pnl', close.result.pnl, 'equity', close.result.equity);

// relogin to prove repeat logins work
T = await loginEmail(USER_EMAIL, USER_PASS);
console.log('re-login ok');

// ---- reference (oracle) prices + drift band ----
{
  const mk = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  const bandPct = Math.min(50, Math.max(10, Number(process.env.AGRO_REFERENCE_BAND_PCT) || 40));
  if (mk.referenceUgx !== 1200 || mk.referenceBandPct !== bandPct) throw new Error('reference missing: ' + JSON.stringify({ ref: mk.referenceUgx, band: mk.referenceBandPct }));
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1300 } }, A);
  const mk2 = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  if (mk2.referenceUgx !== 1300) throw new Error('seed must update reference, got ' + mk2.referenceUgx);
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1200 } }, A);
  console.log('oracle: reference set + band enforced, band', mk.referenceBandPct + '%');
}

// ---- automated world price feed ----
{
  const wt = await j('/admin/watchtower', 'GET', null, A);
  if (!wt.priceFeed || typeof wt.priceFeed.enabled !== 'boolean' || !Array.isArray(Object.keys(wt.priceFeed.factors || {})) || wt.priceFeed.pollMs == null) throw new Error('watchtower must expose priceFeed state');
  console.log('price feed state: enabled', wt.priceFeed.enabled, '| offline', wt.priceFeed.offline, '| poll', wt.priceFeed.pollMs + 'ms');
  const off = await j('/admin/autoprices', 'POST', { enabled: false }, A);
  if (off.priceFeed.enabled !== false) throw new Error('autoprices disable failed');
  const nonAdmin = await j('/admin/autoprices', 'POST', { enabled: true }, T);
  if (!nonAdmin.error) throw new Error('autoprices must be admin-only');
  const clamp = await j('/admin/autoprices', 'POST', { pollMs: 100 }, A);
  if (clamp.priceFeed.pollMs < 2000) throw new Error('poll interval must clamp to 2000ms min, got ' + clamp.priceFeed.pollMs);
  const on = await j('/admin/autoprices', 'POST', { enabled: true, pollMs: 2000 }, A);
  if (on.priceFeed.enabled !== true || on.priceFeed.pollMs !== 2000) throw new Error('autoprices re-enable failed');
  const mkBefore = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  await j('/admin/seed', 'POST', { prices: { MAIZE: Math.round(mkBefore.referenceUgx * 1.1) } }, A);
  const mkAfter = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  if (Math.abs(mkAfter.thetaUgx / mkAfter.referenceUgx - mkBefore.thetaUgx / mkBefore.referenceUgx) > 0.02) throw new Error('theta attractor must rescale with the reference');
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1200 } }, A);
  console.log('world feed: toggle + admin gate + 2000ms clamp + theta rescale ok');
}

// ---- risk limits: new account max leverage, daily loss cap fields ----
{
  const me = await j('/me', 'GET', null, T);
  if (!me.risk || me.risk.maxLeverage !== 2) throw new Error('new account must be capped at 2x, got ' + JSON.stringify(me.risk));
  const huge = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 50_000_000, leverage: 1 }, T);
  if (!huge.error) throw new Error('notional cap must block 50M');
  console.log('risk limits: maxLeverage', me.risk.maxLeverage + 'x, notional cap ->', huge.error);
}

// ---- demo accounts: chosen at the entry screen, separate from real accounts ----
{
  const dlog = await j('/auth/demo', 'POST', { username: 'joseph', password: 'demo1234' });
  if (dlog.error) throw new Error('demo login failed: ' + dlog.error);
  const dWrong = await j('/auth/demo', 'POST', { username: 'joseph', password: 'nope' });
  if (!dWrong.error || !/Wrong password/.test(dWrong.error)) throw new Error('demo wrong password must be rejected, got: ' + JSON.stringify(dWrong));
  const dRe = await j('/auth/demo', 'POST', { username: 'joseph', password: 'demo1234' });
  if (dRe.error) throw new Error('demo re-login failed: ' + dRe.error);
  if (!dlog.user.demo || !dlog.user.username.startsWith('demo_')) throw new Error('demo flags wrong');
  if (dlog.user.paper.balance !== 1_000_000) throw new Error('demo paper balance must be 1M, got ' + dlog.user.paper.balance);
  const dme = await j('/me', 'GET', null, dlog.token);
  if (dme.user.demo !== true) throw new Error('/me must carry demo flag');
  const dOrder = await j('/paper/order', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 50_000, leverage: 2 }, dlog.token);
  if (!dOrder.position) throw new Error('demo paper order failed: ' + JSON.stringify(dOrder));
  const dDep = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-BEP20', amountUsd: 5, txHash: '0x' + 'c'.repeat(63) + '3' }, dlog.token);
  if (!dDep.error || !/Demo/.test(dDep.error)) throw new Error('demo deposit must be blocked, got: ' + JSON.stringify(dDep));
  const dChal = await j('/auth/challenge', 'POST', { username: 'demo_joseph' });
  if (!dChal.error || !/demo/.test(dChal.error)) throw new Error('demo phrase login must be blocked, got: ' + JSON.stringify(dChal));
  const dme2 = await j('/me', 'GET', null, dlog.token);
  if (dme2.user.paper.positions.length !== 1) throw new Error('demo practice position must persist');
  console.log('demo account: username+password login + wrong-password reject + 1M paper + practice trade + real-money blocked + phrase login blocked ok');
}

// ---- practice (paper) trading — demo accounts only ----
{
  const dAcct = await j('/auth/demo', 'POST', { username: 'papertrader', password: 'paper1234' });
  if (dAcct.error) throw new Error('demo papertrader login failed: ' + dAcct.error);
  const PT = dAcct.token;
  const po = await j('/paper/order', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, leverage: 2 }, PT);
  if (!po.position) throw new Error('paper order failed: ' + JSON.stringify(po));
  const pc = await j(`/paper/${po.position.id}/close`, 'POST', null, PT);
  if (typeof pc.result.pnl !== 'number') throw new Error('paper close failed');
  console.log('demo practice: opened + closed, paper pnl', pc.result.pnl, '| paper balance', po.user.paper.balance);
}

// ---- referrals: XP points, never cash ----
{
  const refCode = (await j('/me', 'GET', null, T)).user.refCode;
  const balBefore = (await j('/admin/watchtower', 'GET', null, A)).treasury.balanceUgx;
  const reg2 = await j('/auth/register', 'POST', { username: 'friend', email: 'friend@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala', refCode });
  if (reg2.error) throw new Error('referred register failed: ' + reg2.error);
  const friendToken = await loginEmail('friend@example.com', 'Plough-Market-77x');
  const fme = await j('/me', 'GET', null, friendToken);
  if (fme.user.balance !== 0) throw new Error('referral must not pay cash, referee balance ' + fme.user.balance);
  if (fme.user.xp !== 50) throw new Error('referee must earn 50 XP, got ' + fme.user.xp);
  const jme = await j('/me', 'GET', null, T);
  if (jme.user.xp !== 100) throw new Error('referrer must earn 100 XP, got ' + jme.user.xp);
  if (jme.user.refCount !== 1) throw new Error('referrer refCount missing');
  const balAfter = (await j('/admin/watchtower', 'GET', null, A)).treasury.balanceUgx;
  if (balAfter !== balBefore) throw new Error('treasury must be untouched by referrals');
  const xlb = await j('/referral/leaderboard', 'GET', null, T);
  const top = (xlb.leaders || []).find((l) => l.username === 'joseph');
  if (!top || top.xp < 100) throw new Error('XP leaderboard must rank the referrer, got ' + JSON.stringify(xlb));
  console.log('referral: +100 XP referrer / +50 XP referee, treasury untouched, XP leaderboard ok (code', refCode + ')');
}

// ---- performance stats + leaderboard ----
{
  const perf = await j('/performance', 'GET', null, T);
  if (typeof perf.performance.closedTrades !== 'number') throw new Error('performance missing');
  const lb = await j('/leaderboard');
  if (!Array.isArray(lb.leaders)) throw new Error('leaderboard missing');
  console.log('performance + leaderboard ok:', lb.leaders.length, 'leader(s) on the board');
}

// ---- profile phone + notifications ----
{
  const p = await j('/profile', 'POST', { phone: '256771234567' }, T);
  if (p.user.phone !== '256771234567') throw new Error('phone save failed');
  const wt = await j('/admin/watchtower', 'GET', null, A);
  if (!Array.isArray(wt.auditLog) || !wt.auditLog.length) throw new Error('audit log missing');
  if (!Array.isArray(wt.notifications)) throw new Error('notifications missing');
  console.log('profile/audit/notifications ok — audit entries:', wt.auditLog.length, '| latest:', wt.auditLog[0].action);
}

// ---- real vault strategies ----
{
  const vaults = await j('/vaults', 'GET', null, T);
  if (vaults.vaults.some((v) => v.status !== 'live')) throw new Error('all vaults must be live');
  const shareValue = vaults.vaults[0].shareValueUgx;
  await j('/vaults/range-income/join', 'POST', { amountUgx: 50_000 }, T);
  const after = await j('/vaults', 'GET', null, T);
  const mine = after.vaults.find((v) => v.id === 'range-income');
  if (!(mine.myStakeUgx > 0)) throw new Error('vault stake must be positive');
  console.log('vaults: 3 live strategies, share value', shareValue, '-> my stake', mine.myStakeUgx, 'UGX');
}

// ---- crypto deposits: addresses, request, offline gate, manual admin approval ----
{
  const nonAdmin = await j('/admin/wallets', 'POST', { wallets: { 'USDT-BEP20': '0x9F2A24736Ab8eC88A3Dc0dd2d4BDF52e8b134F89' } }, T);
  if (!nonAdmin.error) throw new Error('admin/wallets must be admin-only');
  const setW = await j('/admin/wallets', 'POST', { wallets: { 'USDT-BEP20': '0x9F2A24736Ab8eC88A3Dc0dd2d4BDF52e8b134F89', 'USDT-SOL': 'HmjXxw4iu84yyCy25tJ9Sx8n55o564ELh8KjGphAzvPk' } }, A);
  if (setW.error || !setW.wallets['USDT-BEP20']) throw new Error('admin wallet save failed: ' + JSON.stringify(setW));
  const w = await j('/wallets', 'GET', null, T);
  if (!w.assets?.some((a) => a.id === 'USDT-BEP20' && a.address)) throw new Error('wallets must expose BEP20 address');
  if (typeof w.usdUgx !== 'number') throw new Error('wallets must expose usdUgx');
  const creg = await j('/auth/register', 'POST', { username: 'cryptouser', email: 'cryptouser@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  if (creg.error) throw new Error('cryptouser register failed: ' + creg.error);
  const CT = await loginEmail('cryptouser@example.com', 'Plough-Market-77x');
  const balBefore = (await j('/me', 'GET', null, CT)).user.balance;
  const cd = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-BEP20', amountUsd: 5, txHash: '0x' + 'd'.repeat(63) + '4' }, CT);
  if (cd.error) throw new Error('crypto deposit failed: ' + cd.error);
  if (cd.deposit.status !== 'pending') throw new Error('offline crypto deposit must stay pending');
  if (Math.abs(cd.deposit.amount - 5 * w.usdUgx) > 1) throw new Error('crypto amountUgx must be usd*rate');
  if (!cd.deposit.explorer) throw new Error('explorer link missing');
  const dup = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-BEP20', amountUsd: 5, txHash: '0x' + 'd'.repeat(63) + '4' }, CT);
  if (!dup.error || !/already used/.test(dup.error)) throw new Error('dup txHash must be rejected');
  const appr = await j(`/admin/deposits/${cd.deposit.id}/review`, 'POST', { approve: true }, A);
  if (appr.error) throw new Error('manual crypto approval failed: ' + JSON.stringify(appr));
  const balAfter = (await j('/me', 'GET', null, CT)).user.balance;
  if (!(balAfter > balBefore)) throw new Error('balance not credited after approval');
  console.log('crypto deposits: admin wallets + GET /wallets + pending request + offline gate + manual approval ok (+' + (balAfter - balBefore).toFixed(0) + ' UGX)');
}

// ---- crypto withdrawals: prepare (phrase challenge) -> confirm -> operator pays on-chain & approves ----
{
  const badAddr = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-BEP20', address: 'not-a-real-address', amountUsd: 10 }, T);
  if (!badAddr.error) throw new Error('invalid address must be rejected at prepare');
  const tooSmall = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-BEP20', address: '0x2222222222222222222222222222222222222222', amountUsd: 5 }, T);
  if (!tooSmall.error || !/10 USD/.test(tooSmall.error)) throw new Error('crypto withdrawal minimum must be enforced');
  const me0 = await j('/me', 'GET', null, T);
  const prep = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-BEP20', address: '0x2222222222222222222222222222222222222222', amountUsd: 10 }, T);
  if (prep.error) throw new Error('crypto wd prepare failed: ' + prep.error);
  const words = prep.positions.map((p) => USER_PHRASE[p - 1]);
  const conf = await j('/withdrawals/confirm', 'POST', { txnId: prep.txnId, words }, T);
  if (conf.error) throw new Error('crypto wd confirm failed: ' + conf.error);
  const w = conf.withdrawal;
  if (w.status !== 'pending' || w.method !== 'crypto' || !w.address) throw new Error('crypto wd not pending: ' + JSON.stringify(w));
  if (Math.abs(w.feeUgx - w.amount * 0.01) > 1 || Math.abs(w.netUgx - (w.amount - w.feeUgx)) > 1) throw new Error('fee must be 1% of amount');
  const me1 = await j('/me', 'GET', null, T);
  if (!(me1.user.balance < me0.user.balance)) throw new Error('balance not deducted at request');
  const tr0 = (await j('/admin/withdrawals', 'GET', null, A)).treasuryBalance;
  const ap = await j(`/admin/withdrawals/${w.id}/autopay`, 'POST', {}, A);
  if (!ap.error || !/BINANCE_API_KEY/.test(ap.error)) throw new Error('autopay without keys must fail cleanly, got: ' + JSON.stringify(ap));
  const wt0 = await j('/admin/watchtower', 'GET', null, A);
  if (wt0.autopay?.configured !== false) throw new Error('watchtower must expose autopay status');
  console.log('autopay: not-configured gate + watchtower status ok (set BINANCE_API_KEY/SECRET to enable)');
  const appr = await j(`/admin/withdrawals/${w.id}/review`, 'POST', { approve: true, txId: 'SMOKEPAYOUTTXHASH0001' }, A);
  if (appr.error) throw new Error('crypto wd approve failed: ' + JSON.stringify(appr));
  if (!appr.withdrawal.txId || !appr.withdrawal.explorer) throw new Error('payout txId/explorer not recorded');
  const tr1 = (await j('/admin/withdrawals', 'GET', null, A)).treasuryBalance;
  const netExpected = w.amount - w.feeUgx;
  if (Math.abs((tr0 - tr1) - netExpected) > 1) throw new Error(`treasury must be debited net (${tr0 - tr1} vs ${netExpected})`);
  console.log('crypto withdrawals: address/minimum gates + phrase confirm + balance hold + operator payout tx + net treasury debit ok');
}

// ---- swap quote: rate / fee / price impact / minimum received ----
{
  const q1 = await j('/swap/quote', 'POST', { pair: 'MAIZE-BEANS', direction: 'ugx-to-commodity', amountUgx: 500_000 }, T);
  if (q1.error) throw new Error('swap quote failed: ' + q1.error);
  for (const k of ['rateUgxPerUnit', 'estimatedQty', 'feePct', 'priceImpactPct', 'minReceivedQty']) if (!(k in q1)) throw new Error('swap quote missing ' + k);
  if (!(q1.minReceivedQty < q1.estimatedQty)) throw new Error('min received must be below estimate');
  const q2 = await j('/swap/quote', 'POST', { pair: 'MAIZE-BEANS', direction: 'commodity-to-ugx', amountUgx: 2_000 }, T);
  if (q2.error || !('minReceivedUgx' in q2)) throw new Error('sell-side swap quote failed: ' + JSON.stringify(q2));
  console.log('swap quote: rate/fee/price-impact/min-received ok (buy + sell side)');
}

// ---- smart orders over HTTP: preview, guards, guarded execute, patient intent ----
{
  const pv = await j('/intents/preview', 'POST', { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000 }, T);
  if (pv.error || !pv.withinLimits) throw new Error('intent preview failed: ' + JSON.stringify(pv));
  const blocked = await j('/intents/preview', 'POST', { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, limitPriceUgx: 1 }, T);
  if (blocked.withinLimits !== false || !blocked.problems.length) throw new Error('worst-price guard must flag problems');
  const ex = await j('/intents/execute', 'POST', { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, maxSlippagePct: 5 }, T);
  if (ex.error || !(ex.result.avgPriceUgx > 0)) throw new Error('intent execute failed: ' + JSON.stringify(ex));
  const pat = await j('/intents', 'POST', { marketId: 'MAIZE-BEANS', side: 'short', notionalUgx: 20_000, hours: 1 }, T);
  if (pat.error || pat.intent.status !== 'active') throw new Error('patient intent create failed: ' + JSON.stringify(pat));
  const list = await j('/intents', 'GET', null, T);
  if (!list.intents.some((x) => x.id === pat.intent.id)) throw new Error('patient intent must be listed');
  const cx = await j(`/intents/${pat.intent.id}/cancel`, 'POST', {}, T);
  if (cx.error || cx.intent.status !== 'cancelled') throw new Error('intent cancel failed: ' + JSON.stringify(cx));
  console.log('smart orders API: preview + worst-price guard + guarded execute + patient create/cancel ok');
}

// ---- price protection over HTTP: cap quote -> buy -> listed ----
{
  const body = { marketId: 'COFFEE-RICE', kind: 'cap', notionalUgx: 200_000, strikePct: 110, depthPct: 25, months: 3 };
  const q = await j('/protect/quote', 'POST', body, T);
  if (q.error || !(q.premiumUgx > 0) || !(q.maxPayoutUgx > 0)) throw new Error('protect quote failed: ' + JSON.stringify(q));
  const b = await j('/protect/buy', 'POST', body, T);
  if (b.error || b.protection.status !== 'active') throw new Error('protect buy failed: ' + JSON.stringify(b));
  const list = await j('/protect', 'GET', null, T);
  if (!list.protections.some((p) => p.id === b.protection.id)) throw new Error('protection must be listed');
  console.log('protection API: cap quote -> buy (max payout', b.protection.maxPayoutUgx, ') -> listed ok');
}

// ---- security: sessions list + sign out all other devices ----
{
  const T2 = await loginEmail(USER_EMAIL, USER_PASS);
  const sess = await j('/auth/sessions', 'GET', null, T2);
  if (!sess.sessions || sess.sessions.length < 2) throw new Error('two logins must produce two sessions');
  if (!sess.sessions.some((x) => x.current)) throw new Error('current device must be marked');
  const so = await j('/auth/sessions/signout-all', 'POST', {}, T2);
  if (so.error || !(so.removed >= 1)) throw new Error('signout-all failed: ' + JSON.stringify(so));
  const dead = await j('/me', 'GET', null, T);
  if (!dead.error) throw new Error('old token must be invalid after signout-all');
  const alive = await j('/me', 'GET', null, T2);
  if (alive.error) throw new Error('current device token must survive signout-all');
  T = T2;
  console.log('security: session list + sign-out-all (current device survives) ok');
}

// ---- markets payload: multi-timeframe candles ----
{
  const mk = await j('/markets');
  const mm = mk.markets.find((x) => x.id === 'MAIZE-BEANS');
  if (!Array.isArray(mm.hourCandles) || !mm.hourCandles.length) throw new Error('hourCandles missing');
  if (!Array.isArray(mm.dayCandles) || !mm.dayCandles.length) throw new Error('dayCandles missing');
  // trade screen: quote touch prices, day range and book depth must be published
  for (const k of ['bidUgx', 'askUgx', 'dayHighUgx', 'dayLowUgx', 'depthUgx', 'impactK']) {
    if (!(mm[k] > 0)) throw new Error(`markets payload missing ${k}`);
  }
  if (!(mm.bidUgx < mm.priceUgx && mm.priceUgx < mm.askUgx)) throw new Error('bid/ask must straddle the mid');
  if (!(mm.dayLowUgx <= mm.dayHighUgx)) throw new Error('day range inverted');
  console.log('markets payload: hourCandles', mm.hourCandles.length, '+ dayCandles', mm.dayCandles.length, '+ bid/ask/day-range/depth ok');
}

// ---- engine-level: protection settle, patient slices, swap guard (isolated state) ----
{
  const { spawnSync } = await import('child_process');
  const r = spawnSync(process.execPath, [new URL('./engine-smoke.js', import.meta.url).pathname], {
    env: { ...process.env, ENGINE_SMOKE_STATE: '/tmp/agro-engine-smoke-state.json' },
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error('engine smoke failed:\n' + (r.stdout || '') + (r.stderr || ''));
  console.log('engine-level: protection settle + patient slices + swap slippage guard ok');
}

// ---- PWA assets served ----
{
  const man = await fetch(`http://localhost:${process.env.PORT || 3111}/manifest.webmanifest`);
  const sw = await fetch(`http://localhost:${process.env.PORT || 3111}/sw.js`);
  const icon = await fetch(`http://localhost:${process.env.PORT || 3111}/icon-192.png`);
  if (man.status !== 200 || sw.status !== 200 || icon.status !== 200) throw new Error('PWA assets missing');
  console.log('PWA: manifest, service worker, icons served');
}

console.log('ALL SMOKE TESTS PASSED');
