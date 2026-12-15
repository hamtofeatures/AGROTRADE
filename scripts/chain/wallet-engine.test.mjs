// End-to-end: engine + native wallet + a real local EVM chain + a real ERC-20.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { startChain } from './helpers/evmchain.mjs';

process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-we-')), 'state.json');
process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700';   // the test states its rate: production has no built-in one
process.env.AGRO_CRYPTO_OFFLINE = '1';          // the test drives the scanner/monitor by hand
process.env.AGRO_HOT_MAX_TX_USD = '300';
process.env.AGRO_HOT_DAILY_USD = '500';
const require = createRequire(import.meta.url);
const { Engine } = require('../../src/engine.js');
const { NativeWallet } = require('../../src/wallet/index.js');

const account = ethers.HDNodeWallet.fromPhrase('test test test test test test test test test test test junk', undefined, "m/44'/60'/0'/0");
const HOT = ethers.Wallet.createRandom();
const ASSET = 'USDT-BEP20';
const chain = await startChain({ port: 8610, chainId: 1337, decimals: 18 });
after(() => chain.stop());
const nw = new NativeWallet({
  xpub: account.neuter().extendedKey, hotKey: HOT.privateKey,
  chains: { [ASSET]: { chainId: 1337, rpc: chain.url, decimals: 18, contracts: [chain.tokenAddress], payContract: chain.tokenAddress, confirmations: 2, nativeSymbol: 'BNB', maxGas: 120000 } },
});
const U = (x) => ethers.parseUnits(String(x), 18);
const quiet = async (fn) => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };

const eng = new Engine();
eng._nw = nw;
const mkUser = (name) => { const u = { id: 'usr_' + name, username: name, role: 'user', balance: 0, lockedMargin: 0, createdAt: Date.now(), txs: [], kycLevel: 0, phraseHashes: ['x'], positions: [] }; eng.state.users[u.id] = u; return u; };
const alice = mkUser('alice'), bob = mkUser('bob');
const admin = { id: 'usr_admin', username: 'admin', role: 'admin' };
let tick = 1_000_000;
const scan = async () => { tick += 20_000; await quiet(() => eng.processWalletDeposits(tick)); };
const pay = async () => { tick += 20_000; await quiet(() => eng.processWalletPayouts(tick)); };
const newWd = (user, usd) => {
  const rate = eng.usdUgxRate(), amount = usd * rate, fee = amount * 0.01;
  const w = { id: 'wd_' + Math.random().toString(36).slice(2, 8), userId: user.id, username: user.username, method: 'crypto', asset: ASSET, address: ethers.Wallet.createRandom().address, amountUsd: usd, amount, feeUgx: fee, netUgx: amount - fee, status: 'pending', createdAt: Date.now() };
  eng.state.withdrawals.unshift(w); return w;
};

test('every user gets one stable personal address, derived from the xpub', () => {
  const a = eng.walletDepositInfo(alice), b = eng.walletDepositInfo(bob);
  assert.notEqual(a.address, b.address);
  assert.equal(a.address, account.deriveChild(a.index).address);
  assert.equal(eng.walletDepositInfo(alice).address, a.address, 'stable on repeat calls');
  assert.equal(eng.walletDepositInfo({ id: 'd', demo: true, username: 'd' }), null, 'demo accounts get none');
});

test('deposits to a personal address are credited automatically, exactly once', async () => {
  const a = eng.walletDepositInfo(alice).address, b = eng.walletDepositInfo(bob).address;
  await scan();                                              // first run fixes the cursor
  await (await chain.token.transfer(a, U('40.5'))).wait();
  await (await chain.token.transfer(b, U(10))).wait();
  await (await chain.token.transfer(ethers.Wallet.createRandom().address, U(777))).wait();
  await chain.mine(4);
  await scan(); await scan(); await scan();
  const rate = eng.usdUgxRate();
  assert.equal(alice.balance, Math.round(40.5 * rate * 100) / 100);
  assert.equal(bob.balance, Math.round(10 * rate * 100) / 100);
  const deps = eng.state.deposits.filter((d) => d.userId === alice.id);
  assert.equal(deps.length, 1); assert.equal(deps[0].native, true); assert.equal(deps[0].status, 'approved');
  await chain.mine(3); await scan(); await scan();
  assert.equal(eng.state.deposits.filter((d) => d.userId === alice.id).length, 1, 'never credited twice');
});

test('dust is not credited; deposits are held (not lost) while paused, then released', async () => {
  const a = eng.walletDepositInfo(alice).address;
  const before = alice.balance;
  await (await chain.token.transfer(a, U('0.5'))).wait();
  await chain.mine(3); await scan(); await scan();
  assert.equal(alice.balance, before, 'below the minimum: not credited');
  assert.equal(eng.state.wallet.dust.length, 1);

  eng.state.moneyFlags = { ...(eng.state.moneyFlags || {}), depositsPaused: true };
  await (await chain.token.transfer(a, U(25))).wait();
  await chain.mine(3); await scan(); await scan();
  assert.equal(alice.balance, before, 'held while paused');
  assert.equal(eng.state.wallet.held.length, 1);
  eng.state.moneyFlags.depositsPaused = false;
  await scan();
  assert.equal(alice.balance, Math.round((before + 25 * eng.usdUgxRate()) * 100) / 100, 'released after the pause');
  assert.equal(eng.state.wallet.held.length, 0);
});

test('payout: admin approval signs, broadcasts, and settles automatically after confirmation', async () => {
  await (await chain.token.transfer(HOT.address, U(1000))).wait();
  await (await chain.deployer.sendTransaction({ to: HOT.address, value: ethers.parseEther('2') })).wait();
  eng.state.treasury.balanceUgx = 1e9;
  const bal0 = alice.balance;
  const w = newWd(alice, 100); alice.balance -= w.amount;
  const r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w.id));
  assert.equal(r.ok, true, r.error);
  assert.equal(w.payout.state, 'sent');
  assert.equal(w.status, 'pending', 'not settled until the chain confirms');
  const expectUsd = Math.round(100 * (w.netUgx / w.amount) * 100) / 100;
  assert.equal(await chain.token.balanceOf(w.address), U(expectUsd), 'the user receives the amount net of the fee');
  await pay();                                                // still confirming -> nothing yet
  assert.equal(w.status, 'pending');
  await chain.mine(4); await pay();
  assert.equal(w.status, 'paid'); assert.equal(w.payout.state, 'confirmed');
  assert.ok(Math.abs(eng.state.treasury.balanceUgx - (1e9 - w.netUgx)) < 0.01, 'treasury debited by the net amount');
  assert.ok(alice.txs.some((t) => t.type === 'withdraw'), 'user history shows the payout');
  assert.ok(Math.abs(alice.balance - (bal0 - w.amount)) < 0.01);
  // an admin cannot also approve it by hand (that would double-debit the treasury)
  assert.equal(await chain.token.balanceOf(w.address), U(expectUsd), 'paid exactly once');
});

test('crash between signing and broadcasting: recovery sends the same transaction, paid once', async () => {
  const w = newWd(bob, 50); bob.balance -= w.amount;
  const real = nw.broadcast.bind(nw);
  nw.broadcast = async () => ({ ok: false, error: 'connection reset' });      // the process "dies" before the node hears of it
  const r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w.id));
  nw.broadcast = real;
  assert.equal(w.payout.state, 'signed', 'the signed tx is already durable');
  assert.equal(await chain.token.balanceOf(w.address), 0n, 'nothing has been sent yet');
  const hash = w.payout.hash, nonce = w.payout.nonce;
  await pay();                                                // recovery loop re-sends the identical tx
  assert.equal(w.payout.state, 'sent');
  assert.equal(w.payout.hash, hash); assert.equal(w.payout.nonce, nonce);
  await chain.mine(4); await pay();
  assert.equal(w.status, 'paid');
  const expectUsd = Math.round(50 * (w.netUgx / w.amount) * 100) / 100;
  assert.equal(await chain.token.balanceOf(w.address), U(expectUsd), 'paid exactly once');
  await pay(); await pay();
  assert.equal(await chain.token.balanceOf(w.address), U(expectUsd), 'and still once after more cycles');
});

test('limits and switches: per-payout cap, daily cap, pause, treasury, double-click', async () => {
  const big = newWd(bob, 400);
  let r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, big.id));
  assert.match(r.error, /limit of \$300/); assert.equal(big.payout, undefined);

  const ok1 = newWd(bob, 280), ok2 = newWd(bob, 280);
  r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, ok1.id));
  assert.equal(r.ok, true, r.error);                          // 100 + 50 + 278 already sent today ≈ 430 of 500
  r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, ok2.id));
  assert.match(r.error, /Daily hot-wallet limit/);

  const dbl = await quiet(() => eng.autoPayCryptoWithdrawal(admin, ok1.id));
  assert.match(dbl.error, /already (signed|sent)/, 'a second click cannot start a second payout');

  eng.state.moneyFlags.withdrawalsPaused = true;
  const w3 = newWd(bob, 10);
  r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w3.id));
  assert.match(r.error, /paused/i);
  eng.state.moneyFlags.withdrawalsPaused = false;

  eng.state.treasury.balanceUgx = 1;
  r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w3.id));
  assert.match(r.error, /Treasury/);
});

test('a reverted/never-funded payout is surfaced, not silently settled', async () => {
  eng.state.treasury.balanceUgx = 1e9;
  const poor = new NativeWallet({ xpub: account.neuter().extendedKey, hotKey: ethers.Wallet.createRandom().privateKey, chains: nw.chains });
  const keep = eng._nw; eng._nw = poor;
  const w = newWd(bob, 20);
  const r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w.id));
  eng._nw = keep;
  assert.ok(r.error && /balance too low|out of BNB/i.test(r.error), r.error);
  assert.equal(w.payout, undefined); assert.equal(w.status, 'pending');
});

test('the audit trail recorded every step of the money path', () => {
  const actions = new Set(eng.state.auditLog.map((a) => a.action));
  for (const a of ['wallet_address_assigned', 'wallet_deposit', 'wallet_dust', 'wallet_deposit_held', 'wallet_payout_signed', 'wallet_payout_sent', 'withdrawal_paid']) assert.ok(actions.has(a), a);
});

test('users never see who approved a payout, the nonce or the raw transaction (real API route)', async () => {
  const { Api } = require('../../src/api.js');
  const api = new Api(eng);
  api.userFromToken = () => bob;                       // authenticate as bob without the login ceremony
  const r = await api.handle({ method: 'GET', url: new URL('http://x/api/withdrawals'), headers: {}, socket: { remoteAddress: '127.0.0.1' } }, null, {});
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 120));
  const withPayout = r.json.withdrawals.filter((w) => w.payout);
  assert.ok(withPayout.length >= 1, 'bob has payouts');
  for (const w of withPayout) {
    assert.deepEqual(Object.keys(w.payout), ['state']);
    assert.equal(w.autopayApprovals, undefined);
  }
  const text = JSON.stringify(r.json);
  assert.ok(!text.includes('"raw"') && !text.includes('"nonce"') && !text.includes('"by"'), 'no signing internals in the response');
});
