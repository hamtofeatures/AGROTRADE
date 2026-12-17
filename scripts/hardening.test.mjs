// Regression tests for the fund-safety hardening: treasury cover accounting
// for protection, the global payout-cap boundary, withdrawal wallet stamping,
// zero-cost rejected swaps, vault exits with locked cash, the wallet-switch
// guard and demo-account route blocks. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700'; // tests state their rate; production has no built-in one
process.env.AGRO_DEPOSIT_ADDRESS_BEP20 = '0x' + 'e'.repeat(40); // env-pinned before modules load

const require = createRequire(import.meta.url);
const { Engine, PAYOUT_DAILY_CAP_UGX } = require('../src/engine.js');
const { Api } = require('../src/api.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  e._verifyCrypto = async () => ({ ok: true, confirmed: true, amountUsd: 10 });
  return e;
}

function makeUser(e, id, balance = 100_000_000) {
  const u = { id, username: id, role: 'user', balance, kycLevel: 1, positions: [], pendingOrders: [], txs: [], createdAt: Date.now() - 4 * 24 * 3600_000 };
  e.state.users[u.id] = u;
  return u;
}

test('protection cannot promise payouts beyond the treasury FREE cover (committed liabilities excluded)', () => {
  const e = makeEngine();
  const u = makeUser(e, 'alice');
  e.state.treasury.balanceUgx = 10_000_000;
  e.state.treasury.protectedUgx = 9_500_000; // already committed to live protection
  const r = e.protectBuy(u, { marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 2_000_000, strikePct: 95, depthPct: 50, months: 3 });
  assert.match(r.error, /temporarily unavailable/, 'gross balance alone must not allow new protection');
  // freeing the committed cover makes the same purchase fine again
  e.state.treasury.protectedUgx = 0;
  const ok = e.protectBuy(u, { marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 2_000_000, strikePct: 95, depthPct: 50, months: 3 });
  assert.equal(ok.error, undefined, ok.error);
});

test('the global payout cap counts the NEW withdrawal, not just today total', () => {
  const e = makeEngine();
  const u = makeUser(e, 'walter');
  u.firstDepositAt = Date.now() - 25 * 3600_000;
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  // 4,950,000 paid today: a $10 payout (37,000 UGX) still fits under the 5M cap...
  e.state.withdrawals.push({ userId: 'other', amount: PAYOUT_DAILY_CAP_UGX - 50_000, status: 'paid', createdAt: Date.now() });
  const fits = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10 });
  assert.equal(fits.error, undefined, fits.error);
  // ...but the old check (paidToday >= cap) would also let a payout OVERSHOOT the cap
  const u2 = makeUser(e, 'walter2');
  u2.firstDepositAt = Date.now() - 25 * 3600_000;
  e.state.withdrawals[0].amount = PAYOUT_DAILY_CAP_UGX - 50_000;
  const overshoot = e.requestCryptoWithdrawal(u2, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 50 });
  assert.match(overshoot.error, /payout cap/, 'paidToday + amountUgx must respect the cap');
});

test('withdrawals record the originating wallet and rejections refund with the wallet noted', () => {
  const e = makeEngine();
  const u = makeUser(e, 'carol', 1_000_000);
  u.wallets = [{ id: 'wl_main', name: 'Main', balance: 1_000_000 }, { id: 'wl_savings', name: 'Savings', balance: 0 }];
  u.activeWalletId = 'wl_main';
  u.firstDepositAt = Date.now() - 25 * 3600_000;
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  const bal0 = u.balance;
  const r = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'c'.repeat(40), amountUsd: 10 });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.withdrawal.walletId, 'wl_main', 'the withdrawal must remember the wallet it left from');
  assert.equal(r.withdrawal.walletName, 'Main');
  assert.ok(u.balance < bal0, 'the request locks the amount out of the balance');
  e.settleWithdrawal(r.withdrawal, false, 'operator');
  assert.equal(u.balance, bal0, 'a rejected withdrawal refunds the full amount');
  const note = (e.state.auditLog || []).filter((a) => a.action === 'withdrawal_reject').pop();
  assert.ok(note && /wallet Main/.test(note.details), 'the audit note names the originating wallet');
});

test('a swap rejected by the slippage guard costs nothing beyond the brief market move', () => {
  const e = makeEngine();
  const u = makeUser(e, 'dave');
  const s = e.state;
  const bal0 = u.balance;
  const orig = e.executeMarketOrder.bind(e);
  e.executeMarketOrder = (...args) => {
    const m = s.markets[args[1]];
    m.thetaUgx = m.thetaUgx * 1.05; // simulate an external price jump mid-trade
    m.netDemandUgx = 0;
    return orig(...args);
  };
  const r = e.simpleSwap(u, 'MAIZE-BEANS', 'ugx-to-commodity', 500_000, { maxSlippagePct: 0.5 });
  e.executeMarketOrder = orig;
  assert.match(r.error, /moved too much/);
  assert(!u.positions.some((p) => p.tag === 'swap' && p.status === 'open'), 'no open swap position remains');
  const loss = bal0 - u.balance;
  assert.ok(loss < 500_000 * 0.06, `open+close fees and spread must be refunded, lost ${loss.toFixed(0)} UGX`);
  const refund = (s.auditLog || []).filter((a) => a.action === 'swap_rejected_refund').pop();
  assert.ok(refund, 'the refund is audited');
  // The LP fee share of the refund comes out of the market's LP accrual, not
  // out of the treasury — the treasury only pays what it actually kept.
  assert.ok(refund.details.includes('LP pool'), 'the audit note reports the LP share');
});

test('near-the-money protection strikes pay a rising premium', () => {
  const e = makeEngine();
  const far = e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 1_000_000, strikePct: 85, depthPct: 50, months: 3 });
  const near95 = e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 1_000_000, strikePct: 95, depthPct: 50, months: 3 });
  const near99 = e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 1_000_000, strikePct: 99, depthPct: 50, months: 3 });
  const cap105 = e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'cap', notionalUgx: 1_000_000, strikePct: 105, depthPct: 50, months: 3 });
  const cap101 = e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'cap', notionalUgx: 1_000_000, strikePct: 101, depthPct: 50, months: 3 });
  assert.equal(far.error, undefined); assert.equal(near95.error, undefined);
  assert.equal(near99.error, undefined); assert.equal(cap105.error, undefined); assert.equal(cap101.error, undefined);
  assert.ok(near95.premiumUgx > far.premiumUgx * 1.5, 'a 95% floor pays well over the far-OTM premium');
  assert.ok(near99.premiumUgx > near95.premiumUgx, 'the premium keeps rising toward the money');
  assert.ok(near99.premiumUgx > far.premiumUgx * 2, 'a 1%-from-the-money floor pays roughly 2.5x');
  assert.ok(cap101.premiumUgx > cap105.premiumUgx, 'caps ramp the same way on the upside');
  assert.equal(e.protectQuote({ marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 1_000_000, strikePct: 85, depthPct: 50, months: 3 }).premiumUgx, far.premiumUgx, 'far-OTM strikes keep the base premium');
});

test('you cannot leave a vault while its cash is locked in open trades', () => {
  const e = makeEngine();
  const u = makeUser(e, 'erin');
  const v = e.state.vaults.find((x) => x.status === 'live');
  assert.ok(v, 'a live vault exists');
  const joined = e.joinVault(u, v.id, 100_000);
  assert.equal(joined.error, undefined, joined.error);
  const acc = e.vaultAccount(v);
  const before = acc.balance;
  const pos = e.executeMarketOrder(acc, 'MAIZE-BEANS', 'long', Math.floor(before * 0.8), 1, { tag: 'vault' });
  assert.equal(pos.error, undefined, pos.error);
  const blocked = e.leaveVault(u, v.id);
  assert.match(blocked.error, /locked in open trades/);
  e.closePosition(acc, pos.position.id);
  const ok = e.leaveVault(u, v.id);
  assert.equal(ok.error, undefined, ok.error, 'once trades close, leaving works');
});

test('wallet switching is blocked with open trades, pending orders or pending withdrawals', () => {
  const e = makeEngine();
  const u = makeUser(e, 'frank');
  u.wallets = [{ id: 'wl_main', name: 'Main', balance: 100_000_000 }, { id: 'wl_two', name: 'Second', balance: 50_000 }];
  u.activeWalletId = 'wl_main';
  const open = e.executeMarketOrder(u, 'MAIZE-BEANS', 'long', 100_000, 1, {});
  assert.equal(open.error, undefined, open.error);
  const blockedTrade = e.connectWallet(u, 'wl_two');
  assert.match(blockedTrade.error, /Close your trades/);
  e.closePosition(u, open.position.id);
  const pend = e.placePendingOrder(u, { pair: 'MAIZE-BEANS', side: 'long', type: 'limit', triggerPrice: 100, notionalUgx: 20_000, leverage: 1 });
  assert.equal(pend.error, undefined, pend.error);
  const blockedOrder = e.connectWallet(u, 'wl_two');
  assert.match(blockedOrder.error, /pending orders/);
  u.pendingOrders = u.pendingOrders.filter((o) => o.id !== pend.order.id);
  e.state.withdrawals.unshift({ id: 'wd_x', userId: u.id, username: u.username, amount: 10_000, status: 'pending', createdAt: Date.now() });
  const blockedWd = e.connectWallet(u, 'wl_two');
  assert.match(blockedWd.error, /withdrawals/);
  e.state.withdrawals.shift();
  const ok = e.connectWallet(u, 'wl_two');
  assert.equal(ok.error, undefined, ok.error, 'a clean account can switch freely');
  assert.equal(u.activeWalletId, 'wl_two');
});

test('demo accounts get 403 on every real-money and real-trade route', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const demo = makeUser(e, 'practice', 1_000_000);
  demo.demo = true;
  const token = api.issueToken(demo, null);
  const req = { url: new URL('http://localhost/api/x'), headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: '127.0.0.1' } };
  const routes = [
    ['POST', '/api/positions'], ['POST', '/api/orders'], ['POST', '/api/swap'], ['POST', '/api/protect/buy'],
    ['POST', '/api/intents'], ['POST', '/api/intents/execute'], ['POST', '/api/deposits'],
    ['POST', '/api/withdrawals/prepare'], ['POST', '/api/withdrawals/confirm'], ['POST', '/api/transfer'],
    ['POST', '/api/alerts'], ['POST', '/api/pools/p1/add'], ['POST', '/api/vaults/v1/join'],
    ['POST', '/api/positions/p1/close'], ['DELETE', '/api/pools/p1/remove'],
  ];
  for (const [method, path] of routes) {
    req.url = new URL(`http://localhost${path}`);
    const res = await api.route(req, method, path, {});
    assert.equal(res.status, 403, `${method} ${path} must be blocked for demo, got ${res.status}: ${JSON.stringify(res.json)}`);
    assert.match(res.json.error, /Practice accounts/);
  }
  // reads stay open so the practice UI still renders prices and history
  req.url = new URL('http://localhost/api/markets');
  const read = await api.route(req, 'GET', '/api/markets', {});
  assert.notEqual(read.status, 403, 'GET /api/markets stays available to demo');
});
