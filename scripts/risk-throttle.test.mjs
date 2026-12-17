// Regression tests for the internal house risk throttle (hysteresis):
// the normal -> throttled -> reduce_only state machine on house inventory,
// the 10s transition cooldown, the spread boost, and — when shadow mode is
// off — the crowded-side clip cap, the +15 bps surcharge and the treasury-fee
// rebate on unwinding flow. Shadow mode (the default) must never block orders
// or change fees. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700';
process.env.AGRO_DEPOSIT_ADDRESS_BEP20 = '0x' + 'e'.repeat(40);

const require = createRequire(import.meta.url);
const { Engine, RISK_TRIGGER_RATIO, RISK_RELEASE_RATIO, RISK_REDUCE_ONLY_RATIO, RISK_COOLDOWN_MS } = require('../src/engine.js');

const M = 'MAIZE-BEANS';

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  return e;
}

function makeUser(e, id, balance = 100_000_000) {
  const u = { id, username: id, role: 'user', balance, kycLevel: 1, positions: [], pendingOrders: [], txs: [], createdAt: Date.now() - 4 * 24 * 3600_000 };
  e.state.users[u.id] = u;
  return u;
}

// house inventory base for a target |invRatio| (invRatio = houseInvBase*theta/invLimit)
function invBaseForRatio(m, ratio) {
  return (ratio * m.invLimitUgx) / m.thetaUgx;
}

function setMode(e, m, mode, ratio) {
  m.riskMode = mode;
  m.lastRiskTransitionAt = Date.now() - 2 * RISK_COOLDOWN_MS;
  m.houseInvBase = invBaseForRatio(m, ratio);
}

test('risk state machine: normal -> throttled at 40% with a hedge target and an audit entry', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  m.houseInvBase = invBaseForRatio(m, 0.5);
  const mode = e.botsReact(m);
  assert.equal(mode, 'throttled');
  assert.equal(m.riskMode, 'throttled');
  assert.ok(m.riskTargetHedgeUgx > 0, 'throttled mode must publish a hedge target');
  const entry = (e.state.auditLog || []).find((a) => a.action === 'house_risk' && /Risk throttle MAIZE-BEANS: normal -> throttled/.test(a.details || ''));
  assert.ok(entry, 'transition must be audited');
});

test('risk state machine: reduce_only at 80%, hysteresis holds between 20% and 40%', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  m.houseInvBase = invBaseForRatio(m, 0.85);
  assert.equal(e.botsReact(m), 'reduce_only');
  // between release (20%) and trigger (40%): an existing throttle must NOT flap back to normal
  setMode(e, m, 'throttled', RISK_TRIGGER_RATIO - 0.1);
  assert.equal(e.botsReact(m), 'throttled', 'mode must hold while ratio is between the release and trigger bands');
});

test('risk state machine: releases to normal only below 20%', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  setMode(e, m, 'reduce_only', RISK_RELEASE_RATIO - 0.05);
  const mode = e.botsReact(m);
  assert.equal(mode, 'normal');
  assert.equal(m.riskTargetHedgeUgx, 0);
});

test('the 10s cooldown blocks flapping transitions', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  m.riskMode = 'normal';
  m.lastRiskTransitionAt = Date.now(); // just transitioned
  m.houseInvBase = invBaseForRatio(m, 0.6);
  e.botsReact(m);
  assert.equal(m.riskMode, 'normal', 'a transition inside the cooldown window must be suppressed');
  m.lastRiskTransitionAt = Date.now() - RISK_COOLDOWN_MS - 1;
  e.botsReact(m);
  assert.equal(m.riskMode, 'throttled', 'after the cooldown the transition goes through');
});

test('throttled and reduce_only widen the effective spread beyond the inventory stress boost', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  m.riskMode = 'throttled';
  m.houseInvBase = invBaseForRatio(m, 0.5);
  e.botsReact(m);
  const stress = 0.5;
  const base = m.spreadBps * (1 + 1.5 * stress);
  assert.equal(m.effectiveSpreadBps, Math.round(base * 1.25 * 100) / 100);
  m.riskMode = 'reduce_only';
  m.lastRiskTransitionAt = Date.now(); // freeze the mode: 0.5 is inside the throttle band, so the machine would demote it
  e.botsReact(m);
  assert.equal(m.effectiveSpreadBps, Math.round(base * 1.5 * 100) / 100);
});

test('shadow mode (default) logs the mode but never blocks orders or changes fees', () => {
  const e = makeEngine();
  assert.equal(e.riskShadowOnly, true, 'shadow mode must be the default');
  const m = e.state.markets[M];
  const u = makeUser(e, 'alice');
  setMode(e, m, 'reduce_only', 0.5);
  const feesBefore = e.state.treasury.feesUgx;
  const lpBefore = m.lp.accruedUgx;
  const r = e.executeMarketOrder(u, M, 'short', 2_000_000, 2); // adds house exposure
  assert.equal(r.error, undefined, r.error);
  const fee = e.state.treasury.feesUgx - feesBefore;
  assert.equal(fee, Math.round(2_000_000 * 10 / 10_000 * 100) / 100, 'shadow mode must keep the plain 10 bps treasury fee');
  assert.equal(m.lp.accruedUgx - lpBefore, Math.round(2_000_000 * 30 / 10_000 * 100) / 100, 'LP fee untouched');
});

test('enforced: reduce_only rejects risk-adding orders but always accepts unwinding ones', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  const u = makeUser(e, 'bob');
  e.riskShadowOnly = false;
  setMode(e, m, 'reduce_only', 0.5);
  const blocked = e.executeMarketOrder(u, M, 'short', 2_000_000, 2); // house takes the same side -> adds risk
  assert.match(blocked.error, /reduce-only/, 'crowded-side flow must be rejected in reduce_only');
  const allowed = e.executeMarketOrder(u, M, 'long', 2_000_000, 2); // house takes the opposite side -> unwinds
  assert.equal(allowed.error, undefined, allowed.error);
});

test('enforced: throttled mode caps a single crowded order at 50% of the size cap', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  const u = makeUser(e, 'carol');
  e.riskShadowOnly = false;
  setMode(e, m, 'throttled', 0.5);
  const tooBig = e.executeMarketOrder(u, M, 'short', 15_000_000, 5);
  assert.match(tooBig.error, /max order size/i, 'oversized crowded clips must be rejected while throttled');
  const ok = e.executeMarketOrder(u, M, 'short', 5_000_000, 5);
  assert.equal(ok.error, undefined, ok.error);
});

test('enforced: crowded flow pays +15 bps surcharge, unwinding flow pays no treasury fee (LP fee intact)', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  e.riskShadowOnly = false;
  setMode(e, m, 'throttled', 0.5);
  const u = makeUser(e, 'dave');
  const lpBefore = m.lp.accruedUgx;
  const feesBefore = e.state.treasury.feesUgx;
  const r = e.executeMarketOrder(u, M, 'short', 4_000_000, 5); // adds risk, throttled
  assert.equal(r.error, undefined, r.error);
  assert.equal(e.state.treasury.feesUgx - feesBefore, 4_000_000 * 25 / 10_000, '10 bps fee + 15 bps surcharge expected');
  assert.equal(m.lp.accruedUgx - lpBefore, 4_000_000 * 30 / 10_000, 'LP fee must stay 30 bps');
  const u2 = makeUser(e, 'erin');
  const feesBefore2 = e.state.treasury.feesUgx;
  const lpBefore2 = m.lp.accruedUgx;
  const r2 = e.executeMarketOrder(u2, M, 'long', 4_000_000, 5); // unwinds the house, throttled
  assert.equal(r2.error, undefined, r2.error);
  assert.equal(e.state.treasury.feesUgx - feesBefore2, 0, 'unwinding flow must get the full treasury-fee rebate');
  assert.equal(m.lp.accruedUgx - lpBefore2, 4_000_000 * 30 / 10_000, 'LP fee intact on the rebate side');
});

test('enforced: the balance check includes the throttled surcharge so an exact-balance user is rejected, never pushed negative', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  e.riskShadowOnly = false;
  setMode(e, m, 'throttled', 0.5);
  const notional = 4_000_000;
  const margin = notional / 5;
  const exactForPlainFees = margin + notional * 40 / 10_000; // 10 bps treasury + 30 bps LP only
  const u = makeUser(e, 'frank', exactForPlainFees);
  const r = e.executeMarketOrder(u, M, 'short', notional, 5); // adds risk, throttled -> 55 bps due
  assert.match(r.error, /Insufficient balance for margin and fees/, 'exact-plain-fee balance must not pass the enforced check');
  assert.equal(u.balance, exactForPlainFees, 'balance must be untouched on rejection');
  assert.equal(u.positions.length, 0);
  const u2 = makeUser(e, 'gina', margin + notional * 55 / 10_000);
  const r2 = e.executeMarketOrder(u2, M, 'short', notional, 5);
  assert.equal(r2.error, undefined, r2.error);
  assert.ok(u2.balance >= 0, 'a user who affords margin + surcharge must never end negative');
});

test('enforced: the unwinding rebate must not be falsely rejected by the pre-surcharge fee estimate', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  e.riskShadowOnly = false;
  setMode(e, m, 'throttled', 0.5);
  const notional = 4_000_000;
  const margin = notional / 5;
  const u = makeUser(e, 'hank', margin + notional * 30 / 10_000); // exactly margin + LP fee (treasury fee rebated)
  const r = e.executeMarketOrder(u, M, 'long', notional, 5); // unwinds the house
  assert.equal(r.error, undefined, r.error);
  assert.ok(u.balance >= 0, 'rebated flow must not be rejected for fees it does not owe');
});

test('hedge target reads 0 in the hysteresis band while the mode holds reduce_only', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  m.houseInvBase = invBaseForRatio(m, 0.85);
  assert.equal(e.botsReact(m), 'reduce_only');
  assert.ok(m.riskTargetHedgeUgx > 0);
  m.houseInvBase = invBaseForRatio(m, (RISK_RELEASE_RATIO + RISK_TRIGGER_RATIO) / 2);
  assert.equal(e.botsReact(m), 'reduce_only', 'mode must hold between the release and trigger bands');
  assert.equal(m.riskTargetHedgeUgx, 0, 'no excess above the trigger band means no displayed hedge target');
});

test('riskEventsToday resets on the EAT calendar day rollover', () => {
  const e = makeEngine();
  const m = e.state.markets[M];
  setMode(e, m, 'throttled', 0.5); // no transition: mode already matches the band
  m.riskEventDay = new Date(Date.now() + 3 * 3600_000 - 24 * 3600_000).toISOString().slice(0, 10);
  m.riskEventsToday = 7;
  e.botsReact(m);
  assert.equal(m.riskEventsToday, 0, 'yesterday\'s risk events must not leak into the new EAT day');
});

test('risk constants keep the hysteresis bands ordered', () => {
  assert.ok(RISK_RELEASE_RATIO < RISK_TRIGGER_RATIO, 'release band must sit below the trigger');
  assert.ok(RISK_TRIGGER_RATIO < RISK_REDUCE_ONLY_RATIO, 'reduce-only band must sit above the trigger');
  assert.ok(RISK_COOLDOWN_MS >= 10_000, 'cooldown must be at least 10s');
});
