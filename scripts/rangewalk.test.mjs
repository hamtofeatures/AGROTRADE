// Daily range walk: when the crowd is one-sided, the house extends the day's
// move to the range edge AGAINST the heavier side — one-directional, in the
// house's favour, in published steps within the 2.5% cap. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Engine, REFERENCE_DRIFT_BAND_PCT } = require('../src/engine.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  return e;
}

// Open a REAL position through the house so user exposure and house inventory
// stay consistent (a synthetic position would distort the dealer skew on close).
function openReal(e, id, pair, side, notionalUgx) {
  const u = {
    id, username: 'u' + id, email: id + '@x.test', balance: 100_000_000,
    positions: [], txs: [], createdAt: Date.now(), dayStartEquity: 100_000_000,
  };
  e.state.users[id] = u;
  const r = e.executeMarketOrder(u, pair, side, notionalUgx, 1, {});
  assert.ok(r.ok, 'real position open failed: ' + (r.error || ''));
  return u;
}

function step(e, m) {
  m.nextRangeWalkAt = 0; // bypass the cadence gate
  const before = e.midUgx(m);
  e.maybeRangeWalk(m);
  return { before, after: e.midUgx(m) };
}

test('users net long: the price walks DOWN to the day minimum, in capped published steps', () => {
  const e = makeEngine();
  const m = e.state.markets['MAIZE-BEANS'];
  openReal(e, 'u1', 'MAIZE-BEANS', 'long', 20_000_000); // heavy crowd long (max position size)
  const ref = e.referenceUgx(m);
  const min = ref * (1 - REFERENCE_DRIFT_BAND_PCT / 100);

  const path = [];
  for (let i = 0; i < 30; i++) {
    const p = step(e, m);
    path.push(p);
    if (Math.abs((m.rangeWalk?.targetUgx - p.after) / p.after) < 0.002) break;
  }
  assert.ok(path.length > 3, 'the walk should take several published steps');
  for (const p of path) assert.ok(p.after <= p.before * 1.0001, 'price must never move against the house during the walk');
  // the published adjustment (the theta move) is capped at 2.5% per step; the raw
  // mid may additionally snap when a forced close unwinds the dealer skew
  for (const a of e.state.adjustLog) assert.ok(Math.abs(a.pct) <= 2.51, 'published step exceeds the 2.5% cap: ' + a.pct);
  const end = e.midUgx(m);
  assert.ok(end <= min * 1.02, `walk must reach the day minimum: end=${end} min=${min}`);
  assert.ok(e.state.adjustLog.length >= path.length, 'adjustments must be published');
  assert.ok(e.state.auditLog.some((a) => a.action === 'price_adjustment' && a.details.includes('day range extension')));
});

test('users net short: the price walks UP to the day maximum', () => {
  const e = makeEngine();
  const m = e.state.markets['COFFEE-RICE'];
  openReal(e, 'u2', 'COFFEE-RICE', 'short', 18_000_000); // heavy crowd short
  const ref = e.referenceUgx(m);
  const max = ref * (1 + REFERENCE_DRIFT_BAND_PCT / 100);

  const path = [];
  for (let i = 0; i < 30; i++) {
    const p = step(e, m);
    path.push(p);
    if (Math.abs((m.rangeWalk?.targetUgx - p.after) / p.after) < 0.002) break;
  }
  for (const p of path) assert.ok(p.after >= p.before * 0.9999, 'price must only rise against net-short users');
  for (const a of e.state.adjustLog) assert.ok(Math.abs(a.pct) <= 2.51, 'published step exceeds the 2.5% cap: ' + a.pct);
  const end = e.midUgx(m);
  assert.ok(end >= max * 0.98, `walk must reach the day maximum: end=${end} max=${max}`);
});

test('a balanced book is left alone', () => {
  const e = makeEngine();
  const m = e.state.markets['SOYBEANS-RICE'];
  openReal(e, 'u3', 'SOYBEANS-RICE', 'long', 6_000_000);
  openReal(e, 'u4', 'SOYBEANS-RICE', 'short', 6_000_000); // equal and opposite
  const logLen = e.state.adjustLog.length;
  e.maybeRangeWalk(m);
  assert.equal(m.rangeWalk, null, 'no walk target for a balanced book');
  assert.equal(e.state.adjustLog.length, logLen, 'no adjustments for a balanced book');
});

test('the walk follows the crowd: if the heavier side flips, the target flips too', () => {
  const e = makeEngine();
  const m = e.state.markets['MAIZE-BEANS'];
  const u = openReal(e, 'u5', 'MAIZE-BEANS', 'long', 20_000_000);
  e.maybeRangeWalk(m);
  assert.ok(m.rangeWalk && m.rangeWalk.dir === -1, 'net-long crowd must push the target down');
  // crowd flips to net short: close the long, open a short of the same size
  const pos = u.positions[0];
  e.closePosition(u, pos.id);
  openReal(e, 'u5', 'MAIZE-BEANS', 'short', 20_000_000);
  m.nextRangeWalkAt = 0;
  e.maybeRangeWalk(m);
  assert.ok(m.rangeWalk && m.rangeWalk.dir === 1, 'net-short crowd must push the target up');
});
