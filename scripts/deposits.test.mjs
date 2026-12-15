// Unit tests for crypto-deposit money safety: the double-credit race, shortfall
// handling, watcher retry rules, TxID reuse and daily-limit accounting.
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700'; // tests state their rate; production has no built-in one
process.env.AGRO_DEPOSIT_ADDRESS_BEP20 = '0x' + 'd'.repeat(40); // test-only addresses: nothing is compiled into the server
process.env.AGRO_DEPOSIT_ADDRESS_XLAYER = '0x' + 'c'.repeat(40);
process.env.AGRO_DEPOSIT_ADDRESS_SOL = '1'.repeat(44);
const { Engine, round } = require('../src/engine.js');
const { verifyCryptoDeposit, isValidTxHash } = require('../src/chaincheck.js');

const HASH = '0x' + 'a'.repeat(64);
const ADDR = '0x' + 'b'.repeat(40);

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {}; // no disk writes in tests
  e._verifyCrypto = async () => ({ ok: true, confirmed: true, amountUsd: 10 });
  return e;
}

function makeUser(e, balance) {
  const u = {
    id: 'usr_dep',
    username: 'depositor',
    role: 'user',
    balance,
    kycLevel: 0,
    positions: [],
    txs: [],
  };
  e.state.users[u.id] = u;
  return u;
}

function makeDeposit(e, u, over = {}) {
  const d = {
    id: 'dep_test1',
    userId: u.id,
    username: u.username,
    method: 'crypto',
    asset: 'USDT-BEP20',
    amountUsd: 10,
    amount: 37_000,
    address: ADDR,
    txId: HASH,
    txHash: HASH,
    status: 'pending',
    createdAt: Date.now(),
    ...over,
  };
  e.state.deposits.unshift(d);
  return d;
}

test('concurrent verification of one deposit credits only once (in-flight guard)', async () => {
  const e = makeEngine();
  const u = makeUser(e, 0);
  const d = makeDeposit(e, u);
  let calls = 0;
  e._verifyCrypto = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, confirmed: true, amountUsd: 10 };
  };
  await Promise.all([e.verifyCryptoDeposit(d), e.verifyCryptoDeposit(d), e.verifyCryptoDeposit(d)]);
  assert.equal(calls, 1);
  assert.equal(u.balance, 37_000);
});

test('a deposit approved while the chain check is in flight is not credited twice', async () => {
  const e = makeEngine();
  const u = makeUser(e, 0);
  const d = makeDeposit(e, u);
  let resolveVer;
  e._verifyCrypto = () => new Promise((res) => { resolveVer = res; });
  const p = e.verifyCryptoDeposit(d);
  d.status = 'approved'; // the operator approves while the verifier is awaiting the chain
  u.balance = round(u.balance + d.amount, 2);
  resolveVer({ ok: true, confirmed: true, amountUsd: 10 });
  await p;
  assert.equal(u.balance, 37_000); // only the manual credit, no auto credit on top
});

test('a shortfall deposit is re-marked to the on-chain amount, once, and the watcher stops re-checking', async () => {
  const e = makeEngine();
  const u = makeUser(e, 0);
  const d = makeDeposit(e, u);
  let calls = 0;
  e._verifyCrypto = async () => { calls++; return { ok: true, confirmed: true, amountUsd: 5 }; };
  await e.verifyCryptoDeposit(d);
  assert.equal(d.shortfall, true);
  assert.equal(d.status, 'pending');
  assert.equal(d.amount, round(5 * 3700, 2)); // approving now credits what arrived
  assert.equal(d.amountUsd, 5);
  const auditsBefore = (e.state.auditLog || []).filter((a) => a.action === 'crypto_deposit_shortfall').length;
  assert.equal(auditsBefore, 1);
  e.processPendingDeposits(Date.now() + 10 * 60_000);
  assert.equal(calls, 1); // shortfall deposits are not re-checked every 30s
});

test('a retryable chain result keeps the retryable flag so the watcher keeps checking', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ json: async () => ({ result: null }) }); // receipt not found on-chain yet
  try {
    const r = await verifyCryptoDeposit({ asset: 'USDT-BEP20', txHash: HASH, address: ADDR });
    assert.equal(r.retryable, true);
    assert.equal(r.ok, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('transaction hashes are validated per network', () => {
  assert.equal(isValidTxHash('USDT-BEP20', HASH), true);
  assert.equal(isValidTxHash('USDT-BEP20', '0x' + 'a'.repeat(63)), false);
  assert.equal(isValidTxHash('USDT-BEP20', 'binance-internal-transfer-12345'), false);
  assert.equal(isValidTxHash('USDT-XLAYER', HASH), true);
  assert.equal(isValidTxHash('USDT-SOL', '5VerTkMqwXa7pfipnNjeVvDS6dbbtSVQpXFTFxKAfSGc4fDg5jHByRcWmVZMx3Wz9kJiLqLJxzjBnHhYrjZbBzTm'), true);
  assert.equal(isValidTxHash('USDT-SOL', HASH), false); // 0x hex is not valid on Solana
  assert.equal(isValidTxHash('USDT-SOL', 'short'), false);
});

test('a rejected deposit does not burn the TxID and an invalid hash is rejected with guidance', () => {
  const e = makeEngine();
  const u = makeUser(e, 1_000_000);
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();

  const over = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', txHash: HASH, amountUsd: 20 }); // 74,000 UGX > 50,000 cap
  assert.match(over.error, /Daily deposit limit/);

  const ok = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', txHash: HASH, amountUsd: 10 }); // same hash, within limit
  assert.equal(ok.error, undefined);
  assert.equal(ok.deposit.status, 'pending');

  const bad = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', txHash: 'binance-internal-transfer-1', amountUsd: 10 });
  assert.match(bad.error, /valid transaction hash/);
  assert.match(bad.error, /withdraw on-chain first/);

  const dup = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', txHash: HASH, amountUsd: 10 });
  assert.match(dup.error, /already used/);
});

test('daily deposit flow ignores chain-rejected deposits and other days (EAT midnight)', () => {
  const e = makeEngine();
  const u = makeUser(e, 0);
  e.state.deposits.push(
    { userId: u.id, amount: 40_000, status: 'pending', chainRejected: true, createdAt: Date.now() },
    { userId: u.id, amount: 10_000, status: 'pending', createdAt: Date.now() - 2 * 86_400_000 },
    { userId: u.id, amount: 5_000, status: 'pending', createdAt: Date.now() },
  );
  assert.equal(e.dailyFlowUgx(u, 'deposit'), 5_000);
});
