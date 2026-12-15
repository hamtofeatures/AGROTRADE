// Unit tests for the admin/money hardening: TOTP, token TTLs, kill switches,
// payout cap + hold, two-admin approvals, FX sanity band and block confirmations.
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700'; // tests state their rate; production has no built-in one
process.env.AGRO_DEPOSIT_ADDRESS_BEP20 = '0x' + 'e'.repeat(40); // env-pinned before modules load

const require = createRequire(import.meta.url);
const { Engine, PAYOUT_DAILY_CAP_UGX } = require('../src/engine.js');
const { Api } = require('../src/api.js');
const { totpAt, verifyTotp, totpUri } = require('../src/auth.js');
const { verifyCryptoDeposit } = require('../src/chaincheck.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  e._verifyCrypto = async () => ({ ok: true, confirmed: true, amountUsd: 10 });
  return e;
}

function makeUser(e, id, role = 'user') {
  const u = { id, username: id, role, balance: 1_000_000, kycLevel: 1, positions: [], txs: [] };
  e.state.users[u.id] = u;
  return u;
}

test('TOTP matches the RFC 6238 SHA-1 test vector and verifies with a time window', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // base32 of "12345678901234567890"
  assert.equal(totpAt(secret, 1), '287082'); // t=59s per RFC 6238 (8-digit 94287082 truncated to 6)
  assert.equal(verifyTotp(secret, String(totpAt(secret, Math.floor(Date.now() / 30_000)))), true);
  assert.equal(verifyTotp(secret, '000000'), false);
  assert.equal(verifyTotp(secret, '28708'), false);
  assert.ok(totpUri(secret).startsWith('otpauth://totp/'));
});

test('admin sessions expire in 15 minutes, user sessions in 7 days', () => {
  const e = makeEngine();
  const api = new Api(e);
  const admin = makeUser(e, 'usr_admin', 'admin');
  const user = makeUser(e, 'usr_user');
  const a = api.issueToken(admin, null);
  const u = api.issueToken(user, null);
  const s = e.state;
  const aRec = s.tokens[createHash('sha256').update(a).digest('hex')];
  const uRec = s.tokens[createHash('sha256').update(u).digest('hex')];
  assert.equal(aRec.expiresAt - aRec.createdAt, 15 * 60_000);
  assert.equal(uRec.expiresAt - uRec.createdAt, 7 * 24 * 3600_000);
});

test('deposit addresses pinned by the environment override everything', () => {
  const e = makeEngine();
  const info = e.cryptoAssetInfo().find((a) => a.id === 'USDT-BEP20');
  assert.equal(info.address, '0x' + 'e'.repeat(40));
  assert.equal(info.pinnedByEnv, true);
});

test('kill switches block deposits and withdrawals independently', () => {
  const e = makeEngine();
  const u = makeUser(e, 'usr_u1');
  e.state.moneyFlags.depositsPaused = true;
  const d = e.requestCryptoDeposit(u, { asset: 'USDT-BEP20', txHash: '0x' + 'a'.repeat(64), amountUsd: 10 });
  assert.match(d.error, /Deposits are temporarily paused/);
  e.state.moneyFlags.depositsPaused = false;
  e.state.moneyFlags.withdrawalsPaused = true;
  const w = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10 });
  assert.match(w.error, /Withdrawals are temporarily paused/);
  e.state.moneyFlags.withdrawalsPaused = false;
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  const ok = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10 });
  assert.equal(ok.error, undefined);
});

test('withdrawals are held for 24h after a first deposit', () => {
  const e = makeEngine();
  const u = makeUser(e, 'usr_u2');
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  u.firstDepositAt = Date.now() - 3600_000; // deposited 1h ago
  const blocked = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10 });
  assert.match(blocked.error, /24 hours/);
  u.firstDepositAt = Date.now() - 25 * 3600_000;
  const ok = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10 });
  assert.equal(ok.error, undefined);
});

test('the global daily payout cap stops new withdrawals', () => {
  const e = makeEngine();
  const u = makeUser(e, 'usr_u3');
  u.firstDepositAt = Date.now() - 25 * 3600_000;
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  e.state.withdrawals.push({ userId: 'other', amount: PAYOUT_DAILY_CAP_UGX, status: 'paid', createdAt: Date.now() });
  const w = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 50 });
  assert.match(w.error, /payout cap/);
});

test('a large withdrawal raises an instant admin alert', () => {
  const e = makeEngine();
  const u = makeUser(e, 'usr_u4');
  u.balance = 10_000_000;
  makeUser(e, 'usr_admin4', 'admin');
  u.firstDepositAt = Date.now() - 25 * 3600_000;
  e.state.priceFeed = e.state.priceFeed || {};
  e.state.priceFeed.usdUgx = 3700; e.state.priceFeed.fxAt = Date.now();
  const r = e.requestCryptoWithdrawal(u, { asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 400 }); // 1.48M UGX
  assert.equal(r.error, undefined);
  assert.ok((e.state.auditLog || []).some((a) => a.action === 'withdrawal_large'));
  assert.ok((e.state.notifications || []).some((n) => /LARGE withdrawal/.test(n.message)));
});

test('two-admin rule: first auto-pay records approval, the second distinct admin pays', async () => {
  const e = makeEngine();
  const a1 = makeUser(e, 'usr_op1', 'admin');
  const a2 = makeUser(e, 'usr_op2', 'admin');
  const w = {
    id: 'wd_x', userId: 'usr_u5', username: 'u5', method: 'crypto', asset: 'USDT-BEP20',
    address: '0x' + 'b'.repeat(40), amountUsd: 10, amount: 37_000, feeUgx: 370, netUgx: 36_630,
    status: 'pending', createdAt: Date.now(),
  };
  e.state.withdrawals.unshift(w);
  let payouts = 0;
  e._exchangeWithdraw = async () => { payouts++; return { ok: true, id: 'bin1' }; };

  const r1 = await e.autoPayCryptoWithdrawal(a1, 'wd_x');
  assert.equal(r1.awaitingSecondAdmin, true);
  assert.equal(payouts, 0);
  assert.equal(w.autopayApprovals.length, 1);

  const r1b = await e.autoPayCryptoWithdrawal(a1, 'wd_x'); // same admin again changes nothing
  assert.equal(r1b.awaitingSecondAdmin, true);
  assert.equal(payouts, 0);

  const r2 = await e.autoPayCryptoWithdrawal(a2, 'wd_x');
  assert.equal(r2.awaitingSecondAdmin, undefined);
  assert.equal(payouts, 1);
  assert.equal(w.autoPayId, 'bin1');
});

test('with a single admin, auto-pay executes immediately (operator never locked out)', async () => {
  const e = makeEngine();
  const a1 = makeUser(e, 'usr_solo', 'admin');
  const w = { id: 'wd_y', userId: 'u', username: 'u', method: 'crypto', asset: 'USDT-BEP20', address: '0x' + 'b'.repeat(40), amountUsd: 10, amount: 37_000, status: 'pending', createdAt: Date.now() };
  e.state.withdrawals.unshift(w);
  let payouts = 0;
  e._exchangeWithdraw = async () => { payouts++; return { ok: true, id: 'bin2' }; };
  const r = await e.autoPayCryptoWithdrawal(a1, 'wd_y');
  assert.equal(r.awaitingSecondAdmin, undefined);
  assert.equal(payouts, 1);
});

test('a >5% FX jump pauses deposits and freezes credits at the last good rate', () => {
  const e = makeEngine();
  e.applyUsdUgxRate(3700);
  assert.equal(e.rateSanityPaused(), false);
  e.applyUsdUgxRate(4000); // +8.1%
  assert.equal(e.rateSanityPaused(), true);
  assert.equal(e.state.priceFeed.usdUgx, 3700); // credits keep the last good rate
  e.applyUsdUgxRate(3720); // back inside the band of lastGood
  assert.equal(e.rateSanityPaused(), false);
  assert.equal(e.state.priceFeed.usdUgx, 3720);
});

test('EVM deposits wait for several block confirmations before crediting', async () => {
  const addr = '0x' + 'b'.repeat(40);
  const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const paddedTo = '0x' + addr.slice(2).toLowerCase().padStart(64, '0');
  const contract = '0x55d398326f99059ff775485246999027b3197955';
  const log = { address: contract, topics: [topic, '0x' + '0'.repeat(64), paddedTo], data: '0x' + (10n * 10n ** 18n).toString(16).padStart(64, '0') }; // $10, 18 decimals

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (_url, opts) => {
      const method = JSON.parse(opts.body).method;
      return { json: async () => ({ result: method === 'eth_blockNumber' ? '0x10' : { status: '0x1', blockNumber: '0x10', logs: [log] } }) };
    };
    const few = await verifyCryptoDeposit({ asset: 'USDT-BEP20', txHash: '0x' + 'c'.repeat(64), address: addr });
    assert.equal(few.retryable, true); // head = receipt block → 1 confirmation < 3

    globalThis.fetch = async (_url, opts) => {
      const method = JSON.parse(opts.body).method;
      return { json: async () => ({ result: method === 'eth_blockNumber' ? '0x14' : { status: '0x1', blockNumber: '0x10', logs: [log] } }) };
    };
    const enough = await verifyCryptoDeposit({ asset: 'USDT-BEP20', txHash: '0x' + 'c'.repeat(64), address: addr });
    assert.equal(enough.ok, true);
    assert.equal(enough.confirmed, true);
    assert.equal(enough.amountUsd, 10);
  } finally {
    globalThis.fetch = origFetch;
  }
});
