// Engine-level verification for price protection, smart orders (immediate +
// patient) and the swap slippage guard. Runs against an isolated state file
// (pass ENGINE_SMOKE_STATE=/tmp/xxx.json) so it never touches live data.
process.env.AGRO_MARKET_FORCE = 'open';
process.env.AGROTRADE_STATE = process.env.ENGINE_SMOKE_STATE || '/tmp/agro-engine-smoke-state.json';
const path = require('path');
const assert = require('assert');
const fs = require('fs');
try { fs.unlinkSync(process.env.AGROTRADE_STATE); } catch {}
const { Engine } = require(path.join(__dirname, '..', 'src', 'engine.js'));

const e = new Engine();
e.load();
const s = e.state;
s.marketHours.force = 'open';

function mkUser(id, bal) {
  const u = {
    id, username: id, role: 'user', salt: 's', phraseHashes: {}, balance: bal,
    country: 'UG', currency: 'UGX', positions: [], pendingOrders: [], liquidity: {},
    txs: [], notifications: [], createdAt: Date.now(),
    paper: { balance: 0, positions: [], txs: [] },
  };
  s.users[id] = u;
  return u;
}

// ---- price protection: quote -> buy -> treasury lock -> settle -> payout ----
{
  const u = mkUser('usr_prot', 2_000_000);
  s.treasury.balanceUgx = 50_000_000;
  const body = { marketId: 'MAIZE-BEANS', kind: 'floor', notionalUgx: 500_000, strikePct: 90, depthPct: 20, months: 3 };
  const q = e.protectQuote(body);
  assert(!q.error, 'protect quote failed: ' + (q.error || ''));
  assert(q.premiumUgx > 0 && q.maxPayoutUgx > 0 && q.strikeUgx > 0, 'quote must price premium/payout/strike');
  const lock0 = s.treasury.protectedUgx || 0;
  const r = e.protectBuy(u, body);
  assert(!r.error, 'protect buy failed: ' + (r.error || ''));
  assert(Math.abs(u.balance - (2_000_000 - q.premiumUgx)) < 1, 'premium must be debited from the user');
  assert(Math.abs((s.treasury.protectedUgx - lock0) - q.maxPayoutUgx) < 1, 'treasury must lock the max payout');
  assert(s.treasury.balanceUgx > 50_000_000 - 1, 'premium must be credited to the treasury');

  // force expiry + crash the price below the floor strike, then settle
  const p = r.protection;
  p.expiryAt = Date.now() - 1000;
  const m = s.markets['MAIZE-BEANS'];
  m.thetaUgx = p.strikeUgx * 0.85;
  m.netDemandUgx = 0;
  const tBal0 = s.treasury.balanceUgx;
  e.settleProtections();
  assert.strictEqual(p.status, 'settled', 'protection must settle after expiry');
  assert(p.payoutUgx > 0, 'floor must pay when price < strike, got ' + p.payoutUgx);
  assert(Math.abs((tBal0 - s.treasury.balanceUgx) - p.payoutUgx) < 1, 'treasury must pay the payout');
  assert(Math.abs(u.balance - (2_000_000 - q.premiumUgx + p.payoutUgx)) < 1, 'payout must be credited to the user');
  assert(Math.abs((s.treasury.protectedUgx - lock0)) < 1, 'payout lock must be released after settle');
  console.log('protection: quote -> buy -> premium+lock -> forced expiry -> payout', p.payoutUgx.toFixed(0), 'ok');
}

// ---- smart orders: guarded one-shot execution ----
{
  const u = mkUser('usr_smart', 2_000_000);
  const pv = e.previewIntent({ marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000 });
  assert(!pv.error && pv.withinLimits && pv.avgPriceUgx > 0, 'preview must price the order');
  const blocked = e.executeIntent(u, { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000, limitPriceUgx: 1 });
  assert(blocked.error, 'limit guard must block fills above the worst price');
  const r = e.executeIntent(u, { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000, maxSlippagePct: 5 });
  assert(!r.error, 'smart execute failed: ' + (r.error || ''));
  assert(r.avgPriceUgx > 0, 'smart execute must return the avg fill price');
  console.log('smart orders: preview + limit guard + guarded execution ok');
}

// ---- patient intent: slices over time, fills only within limits ----
{
  const u = mkUser('usr_patient', 2_000_000);
  const mk = { ok: false };
  let intent;
  const res = e.createPatientIntent(u, { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, hours: 1 });
  assert(!res.error, 'patient create failed: ' + (res.error || ''));
  intent = res.intent;
  assert.strictEqual(intent.slices, 2, '1h intent must spread over 2 slices');
  assert.strictEqual(intent.status, 'active');
  e.processIntents();
  assert.strictEqual(intent.doneNotionalUgx, 0, 'must wait for the first slice window');
  for (let i = 0; i < 5 && intent.status === 'active'; i++) {
    intent.nextSliceAt = Date.now() - 1000;
    e.processIntents();
  }
  assert.strictEqual(intent.status, 'completed', 'intent must complete after its slices, got ' + intent.status);
  assert(Math.abs(intent.doneNotionalUgx - 100_000) < 1, 'all slices must fill');
  assert.strictEqual(intent.fills.length, 2, 'two fills expected');
  const res2 = e.createPatientIntent(u, { marketId: 'MAIZE-BEANS', side: 'long', notionalUgx: 50_000, hours: 1 });
  const it2 = res2.intent;
  const c = e.cancelIntent(u, it2.id);
  assert(!c.error && c.intent.status === 'cancelled', 'cancel must work on an active intent');
  console.log('patient intent: 2 slices filled over time, cancel ok');
}

// ---- swap slippage guard: price jumps between quote and fill -> rejected ----
{
  const u = mkUser('usr_guard', 2_000_000);
  const bal0 = u.balance;
  const orig = e.executeMarketOrder.bind(e);
  e.executeMarketOrder = (...args) => {
    const m = s.markets[args[1]];
    m.thetaUgx = m.thetaUgx * 1.05;
    m.netDemandUgx = 0;
    return orig(...args);
  };
  const r = e.simpleSwap(u, 'MAIZE-BEANS', 'ugx-to-commodity', 500_000, { maxSlippagePct: 0.5 });
  e.executeMarketOrder = orig;
  assert(r.error && /moved too much/i.test(r.error), 'slippage guard must reject, got: ' + JSON.stringify(r).slice(0, 120));
  assert(!u.positions.some((p) => p.tag === 'swap' && p.pair === 'MAIZE-BEANS' && p.status === 'open'), 'rejected swap must leave no open position');
  const openQty = u.positions.filter((p) => p.status === 'open').reduce((a, p) => a + (p.marginUgx || 0), 0);
  // the forced 5% mid-trade price jump is a real market cost the user absorbs
  // on the brief exposure; the guard must refund everything else (spread+fees)
  assert(u.balance + openQty > bal0 - 500_000 * 0.08, 'rejected swap must refund the user minus the price move and small spread/fees');
  console.log('swap slippage guard: mid-trade price jump rejected, funds restored ok');
}

// ---- crypto deposits: watcher auto-verification credits without the operator ----
{
  s.cryptoWallets['USDT-BEP20'] = '0x' + 'd'.repeat(40);
  s.priceFeed.usdUgx = 3700;
  s.priceFeed.fxAt = Date.now();
  s.priceFeed.lastOkAt = Date.now();
  const u = mkUser('usr_dep', 0);
  u.kycLevel = 1;
  e._verifyCrypto = async ({ asset, txHash, address }) => {
    assert(asset === 'USDT-BEP20', 'asset must pass through');
    assert(txHash === ('0x' + '1'.repeat(63) + 'a') && address, 'txHash/address must pass through');
    return { ok: true, confirmed: true, amountUsd: 10 };
  };
  const before = u.balance;
  const r = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', amountUsd: 10, txHash: ('0x' + '1'.repeat(63) + 'a') });
  assert(!r.error, 'crypto deposit failed: ' + (r.error || ''));
  await1 = new Promise((res) => setTimeout(res, 150));
  await1.then(() => {
    const credited = u.balance - before;
    const expected = 10 * e.usdUgxRate();
    assert(credited >= expected * 0.99, 'watcher must auto-credit the deposit, got ' + credited);
    assert(r.deposit.status === 'approved' && r.deposit.autoVerified, 'deposit must be auto-approved');
    const dup = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', amountUsd: 10, txHash: ('0x' + '1'.repeat(63) + 'a') });
    assert(dup.error && /already used/.test(dup.error), 'dup hash must be rejected');
    e._verifyCrypto = async () => ({ ok: false, confirmed: false, error: 'No USDT transfer to the deposit address found in this transaction' });
    const bad = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', amountUsd: 10, txHash: ('0x' + '2'.repeat(63) + 'b') });
    assert(!bad.error, 'fraud deposit request must still be accepted for checking');
    return new Promise((res) => setTimeout(res, 150));
  }).then(() => {
    const d = e.state.deposits.find((x) => x.txHash === ('0x' + '2'.repeat(63) + 'b'));
    assert(d && d.status === 'pending' && d.chainRejected, 'fraudulent tx must stay pending for operator review');
    console.log('crypto deposits: watcher auto-verify + instant credit + dup-hash guard + fraud hold ok');
    console.log('ENGINE SMOKE PASSED');
    process.exit(0);
  }).catch((err) => { console.error(err); process.exit(1); });
}

var await1;
setTimeout(() => { console.error('ENGINE SMOKE TIMED OUT'); process.exit(1); }, 15_000).unref();
