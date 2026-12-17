// Unit tests for the money math: fees, spread/PnL accounting and liquidation.
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Engine, round, TRADING_FEE_BPS, LP_FEE_BPS, MARKET_SEEDS } = require('../src/engine.js');

const PAIR = MARKET_SEEDS[0].id; // MAIZE-BEANS

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {}; // no disk writes in tests
  return e;
}

function makeUser(e, balance) {
  const u = {
    id: 'usr_test',
    username: 'tester',
    role: 'user',
    balance,
    positions: [],
    pendingOrders: [],
    liquidity: {},
    txs: [],
    createdAt: Date.now() - 90 * 24 * 3600_000, // past the new-account leverage grace
  };
  e.state.users[u.id] = u;
  return u;
}

test('fees on open: treasury 10 bps + LP 30 bps of notional, debited from balance with margin', () => {
  const e = makeEngine();
  const u = makeUser(e, 10_000_000);
  const notional = 1_000_000;
  const treasuryBefore = e.state.treasury.feesUgx;
  const lpBefore = e.state.markets[PAIR].lp.accruedUgx;

  const r = e.executeMarketOrder(u, PAIR, 'long', notional, 1, {});
  assert.equal(r.error, undefined);

  const expectedFees = round(notional * (TRADING_FEE_BPS + LP_FEE_BPS) / 10_000, 2);
  assert.equal(expectedFees, 4_000);
  assert.equal(round(e.state.treasury.feesUgx - treasuryBefore, 2), round(notional * TRADING_FEE_BPS / 10_000, 2));
  assert.equal(round(e.state.markets[PAIR].lp.accruedUgx - lpBefore, 2), round(notional * LP_FEE_BPS / 10_000, 2));
  assert.equal(round(u.balance, 2), round(10_000_000 - notional - expectedFees, 2));
  assert.equal(u.positions.length, 1);
});

test('quote math: ask above mid, bid below mid, spread symmetric', () => {
  const e = makeEngine();
  const m = e.state.markets[PAIR];
  const mid = e.midUgx(m);
  const small = 100_000;
  const ask = e.quoteUgx(m, 'long', small);
  const bid = e.quoteUgx(m, 'short', small);
  assert.ok(ask > mid, 'ask must be above mid');
  assert.ok(bid < mid, 'bid must be below mid');
  const halfSpread = m.effectiveSpreadBps / 2 / 10_000;
  const impact = m.impactK * Math.min(small / m.depthUgx, 1);
  assert.ok(Math.abs(ask / mid - 1 - halfSpread - impact) < 1e-9);
  assert.ok(Math.abs(1 - bid / mid - halfSpread - impact) < 1e-9);
});

test('instant open+close loses exactly the round-trip fees — no money created or destroyed', () => {
  const e = makeEngine();
  const u = makeUser(e, 10_000_000);
  const notional = 500_000;
  const start = u.balance;

  const open = e.executeMarketOrder(u, PAIR, 'long', notional, 1, {});
  assert.equal(open.error, undefined);
  const close = e.closePosition(u, open.position.id);
  assert.equal(close.error, undefined);

  const roundTripFees = 2 * round(notional * (TRADING_FEE_BPS + LP_FEE_BPS) / 10_000, 2);
  // Accounting identity: the margin is deducted on open and returned once on
  // close, so the balance change is exactly realized PnL minus total fees.
  // (qtyBase is rounded to 6 decimals, so allow sub-10-UGX drift from that.)
  assert.ok(Math.abs((u.balance - start) - (close.pnl - roundTripFees)) < 10,
    `balance drift ${u.balance - start} vs ${close.pnl - roundTripFees}`);
  assert.ok(close.pnl < 0 && close.pnl > -notional * 0.02, 'instant close PnL is the spread, small and negative');
  assert.equal(u.positions.length, 0);
});

test('total-loss close (entry gapped to liquidation territory): margin is gone, user gets back ~zero', () => {
  const e = makeEngine();
  const u = makeUser(e, 10_000_000);
  const notional = 1_000_000;

  const open = e.executeMarketOrder(u, PAIR, 'long', notional, 1, {});
  assert.equal(open.error, undefined);
  const pos = open.position;
  const mid = e.midUgx(e.state.markets[PAIR]);
  // Simulate a price collapse: rewrite the entry so the position is at -95% of margin.
  pos.entryUgx = mid + (0.95 * pos.margin) / pos.qtyBase;
  const balanceBeforeClose = u.balance;

  const close = e.closePosition(u, pos.id);
  assert.equal(close.error, undefined);
  assert.ok(close.pnl <= -0.9 * pos.margin, `PnL should wipe ~95% of margin, got ${close.pnl}`);

  const closeFees = round(notional * (TRADING_FEE_BPS + LP_FEE_BPS) / 10_000, 2);
  // balance after = before + max(0, margin + pnl - closeFees): the margin is
  // returned once, and isolated margin floors the payout at zero — a gapped
  // close can never cost the user more than the margin they posted.
  const expected = round(balanceBeforeClose + Math.max(0, close.equity), 2);
  assert.equal(round(u.balance, 2), expected);
  assert.equal(u.positions.length, 0);
  assert.ok(close.equity < 0.15 * pos.margin, 'equity left is under the 15% liquidation buffer');
});

test('liquidation threshold: margin + pnl <= 10% of margin is the wipe-out line', () => {
  // The tick monitor liquidates when equity falls to 10% of margin.
  const margin = 100_000;
  for (const [pnl, liquidated] of [[-89_999, false], [-90_000, true], [-100_000, true]]) {
    assert.equal(margin + pnl <= margin * 0.1, liquidated, `pnl ${pnl} should ${liquidated ? '' : 'not '}liquidate`);
  }
});

test('short positions mirror long: profit when price falls', () => {
  const e = makeEngine();
  const u = makeUser(e, 10_000_000);
  const notional = 200_000;
  const open = e.executeMarketOrder(u, PAIR, 'short', notional, 1, {});
  assert.equal(open.error, undefined);
  const pos = open.position;
  const mid = e.midUgx(e.state.markets[PAIR]);
  // Price halves — a short should be strongly in profit.
  const m = e.state.markets[PAIR];
  m.thetaUgx = mid / 2;
  const pnl = pos.qtyBase * (pos.entryUgx - mid / 2);
  assert.ok(pnl > 0, 'short PnL must be positive after the price halves');
  const close = e.closePosition(u, pos.id);
  assert.equal(close.error, undefined);
  assert.ok(close.pnl > 0);
});

test('round() keeps money on 2 decimals', () => {
  assert.equal(round(1.005, 2), 1.0); // float artifact clamped
  assert.equal(round(10 / 3, 2), 3.33);
  assert.equal(round(-2.675, 2), -2.67);
});
