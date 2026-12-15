// Unit tests for house price adjustments: one-directional house-favouring rule,
// published adjustment log, forced closes with a clear user-facing reason.
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Engine, SHOCK_MAX_PCT, SHOCK_CLOSE_LOSS_PCT } = require('../src/engine.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  return e;
}

test('adjustments are one-directional: the price only ever moves in the house\'s favour', () => {
  const origRandom = Math.random;
  Math.random = () => 0; // force the adjustment to fire on every attempt
  try {
    for (const sign of [1, -1]) {
      const e = makeEngine();
      const m = e.state.markets['MAIZE-BEANS'];
      m.houseInvBase = sign * 5000; // house loaded on one side (invRatio ~0.12)
      let fired = 0;
      for (let i = 0; i < 25; i++) {
        const mid0 = e.midUgx(m);
        const before = (e.state.adjustLog || []).length;
        e.maybeShock(m);
        if ((e.state.adjustLog || []).length > before) {
          fired++;
          const mid1 = e.midUgx(m);
          const pct = ((mid1 - mid0) / mid0) * 100;
          assert.ok(Math.abs(pct) >= 0.05, `adjustment should move the price (got ${pct}%)`);
          assert.equal(Math.sign(pct), sign, 'adjustment must follow the house exposure direction');
          assert.ok(Math.abs(pct) <= SHOCK_MAX_PCT + 0.01, `adjustment capped at ${SHOCK_MAX_PCT}% (got ${pct}%)`);
        }
        if (fired >= 4) break;
      }
      assert.ok(fired >= 1, `adjustment should fire with loaded house inventory (sign ${sign})`);
    }
  } finally {
    Math.random = origRandom;
  }
});

test('every adjustment is published to the public log', () => {
  const origRandom = Math.random;
  Math.random = () => 0;
  try {
    const e = makeEngine();
    const m = e.state.markets['COFFEE-RICE'];
    m.houseInvBase = -3000; // house short -> price must fall
    const mid0 = e.midUgx(m);
    e.maybeShock(m);
    const log = e.publicAdjustments(50);
    assert.equal(log.length, 1);
    assert.equal(log[0].pair, 'COFFEE-RICE');
    assert.ok(log[0].pct < 0, `house-short adjustment must lower the price (got ${log[0].pct}%)`);
    assert.equal(log[0].closed, 0);
    const mid1 = e.midUgx(m);
    assert.ok(mid1 < mid0);
    assert.ok(Math.abs(log[0].pct) <= SHOCK_MAX_PCT);
    const audit = e.state.auditLog.find((a) => a.action === 'price_adjustment');
    assert.ok(audit, 'audit entry uses the disclosable price_adjustment action');
  } finally {
    Math.random = origRandom;
  }
});

test('adjustments close heavily-losing positions and tell the user why', () => {
  const e = makeEngine();
  const m = e.state.markets['MAIZE-BEANS'];
  const u = { id: 'u1', username: 'u1', role: 'user', balance: 1_000_000, positions: [], txs: [] };
  e.state.users[u.id] = u;
  const entry = e.midUgx(m) * 1.3; // long opened well above the market
  const pos = { id: 'pos1', userId: 'u1', pair: 'MAIZE-BEANS', side: 'long', qtyBase: 200, entryUgx: entry, margin: 100_000, leverage: 1, openedAt: Date.now() };
  u.positions.push(pos);
  e.state.adjustLog = [{ t: Date.now(), pair: 'MAIZE-BEANS', pct: 2, closed: 0, closedPnl: 0 }];

  e.shockSweep(m, 2);

  assert.equal(u.positions.length, 0, 'position losing more than the close threshold must be closed');
  assert.ok(u.balance > 1_000_000 - 100_000, 'remaining margin plus realized PnL is credited back');
  const tx = u.txs.find((t) => t.type === 'shock_close');
  assert.ok(tx, 'a shock_close transaction is recorded');
  assert.match(tx.note, /House price adjustment/);
  assert.match(tx.note, /\+2% on MAIZE-BEANS/);
  assert.match(tx.note, /How prices work/);
  assert.doesNotMatch(tx.note, /[Mm]arket shock/, 'the word shock must not reach users');
  const notif = e.state.notifications.find((n) => n.userId === 'u1');
  assert.ok(notif && /house price adjustment/i.test(notif.message));
  assert.equal(e.state.adjustLog[0].closed, 1, 'public log entry records the forced close');
  assert.ok(typeof e.state.adjustLog[0].closedPnl === 'number');
  assert.ok(e.state.auditLog.some((a) => a.action === 'price_adjustment_close'));
});

test('positions inside the close threshold survive an adjustment', () => {
  const e = makeEngine();
  const m = e.state.markets['MAIZE-BEANS'];
  const u = { id: 'u2', username: 'u2', role: 'user', balance: 1_000_000, positions: [], txs: [] };
  e.state.users[u.id] = u;
  const pos = { id: 'pos2', userId: 'u2', pair: 'MAIZE-BEANS', side: 'long', qtyBase: 100, entryUgx: e.midUgx(m) * 1.05, margin: 100_000, leverage: 1, openedAt: Date.now() };
  u.positions.push(pos); // ~5% of margin lost -> below the 10% threshold

  e.shockSweep(m, 2);

  assert.equal(u.positions.length, 1, 'small losses are not force-closed');
  assert.equal(e.state.auditLog.filter((a) => a.action === 'price_adjustment_close').length, 0);
  assert.equal(SHOCK_CLOSE_LOSS_PCT, 10);
});
