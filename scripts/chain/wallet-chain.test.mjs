// The native wallet against a REAL EVM chain (ganache) and a REAL ERC-20 contract.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
import { startChain } from './helpers/evmchain.mjs';
const require = createRequire(import.meta.url);
const { NativeWallet } = require('../../src/wallet/index.js');

const MNEMONIC = 'test test test test test test test test test test test junk';
const account = ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, "m/44'/60'/0'/0");
const HOT = ethers.Wallet.createRandom();
const ASSET = 'USDT-BEP20';

const chain = await startChain({ port: 8599, chainId: 1337, decimals: 18 });
after(() => chain.stop());
const wallet = new NativeWallet({
  xpub: account.neuter().extendedKey, hotKey: HOT.privateKey,
  chains: { [ASSET]: { chainId: 1337, rpc: chain.url, decimals: 18, contracts: [chain.tokenAddress], payContract: chain.tokenAddress, confirmations: 3, nativeSymbol: 'BNB', maxGas: 120000 } },
});
const units = (usd) => ethers.parseUnits(String(usd), 18);

test('wallet derives the same addresses the offline seed controls', () => {
  assert.equal(wallet.depositAddress(0), account.deriveChild(0).address);
  assert.equal(wallet.depositAddress(5), account.deriveChild(5).address);
  assert.equal(wallet.hotAddress, HOT.address);
});

test('deposit scanner finds only confirmed transfers to watched addresses, exactly once', async () => {
  const a0 = wallet.depositAddress(0), a1 = wallet.depositAddress(1), a2 = wallet.depositAddress(2);
  const watched = [a0.toLowerCase(), a1.toLowerCase(), a2.toLowerCase()];
  // first run only fixes the cursor: history before activation is ignored
  await (await chain.token.transfer(a0, units(7))).wait();
  await chain.mine(4);
  const init = await wallet.scanDeposits(ASSET, null, watched);
  assert.deepEqual(init.transfers, []);
  let cursor = init.next;

  await (await chain.token.transfer(a0, units('25.5'))).wait();
  await (await chain.token.transfer(a2, units(100))).wait();
  await (await chain.token.transfer(ethers.Wallet.createRandom().address, units(999))).wait();   // someone else
  await (await chain.token.transfer(a1, units('0.019'))).wait();                                  // dust
  // Only transfers buried under >= 3 blocks may be reported; the newest ones must wait.
  let r = await wallet.scanDeposits(ASSET, cursor, watched);
  assert.ok(r.transfers.every((x) => x.blockNumber <= r.safe), 'nothing newer than the safe head is reported');
  assert.ok(!r.transfers.some((x) => x.usd === 0.01), 'the newest (dust) transfer is still unconfirmed');
  const first = r.transfers;
  cursor = r.next;
  await chain.mine(5);
  r = await wallet.scanDeposits(ASSET, cursor, watched);
  const all = [...first, ...r.transfers];
  assert.deepEqual(all.map((x) => [x.to, x.usd]).sort(), [[a0.toLowerCase(), 25.5], [a1.toLowerCase(), 0.01], [a2.toLowerCase(), 100]].sort());
  assert.equal(new Set(all.map((x) => x.txHash + ':' + x.logIndex)).size, all.length, 'no duplicates across scans');
  assert.ok(all.every((x) => /^0x[0-9a-f]{64}$/.test(x.txHash) && Number.isInteger(x.logIndex)));
  cursor = r.next;
  await chain.mine(4);
  r = await wallet.scanDeposits(ASSET, cursor, watched);
  assert.equal(r.transfers.length, 0, 'a transfer is never reported twice');
});

test('scanner copes with small block ranges (chunking) without losing or duplicating transfers', async () => {
  const a3 = wallet.depositAddress(3);
  const w = [a3.toLowerCase()];
  const start = (await wallet.scanDeposits(ASSET, null, w)).next;
  for (let i = 0; i < 4; i++) { await (await chain.token.transfer(a3, units(10 + i))).wait(); await chain.mine(1); }
  await chain.mine(5);
  let cursor = start, found = [];
  for (let i = 0; i < 40 && found.length < 4; i++) {
    const r = await wallet.scanDeposits(ASSET, cursor, w, 2);   // 2-block windows
    found.push(...r.transfers); cursor = r.next;
  }
  assert.deepEqual(found.map((t) => t.usd).sort((x, y) => x - y), [10, 11, 12, 13]);
  assert.equal(new Set(found.map((t) => t.txHash + ':' + t.logIndex)).size, 4);
});

test('hot wallet pays out: write-ahead signing, broadcast, confirmation tracking', async () => {
  await (await chain.token.transfer(HOT.address, units(500))).wait();
  await (await chain.deployer.sendTransaction({ to: HOT.address, value: ethers.parseEther('1') })).wait();
  const dest = ethers.Wallet.createRandom().address;
  const before = await chain.token.balanceOf(HOT.address);

  const p = await wallet.preparePayout(ASSET, dest, 12.34);
  assert.equal(p.units, units('12.34').toString());
  assert.equal(ethers.Transaction.from(p.raw).to, chain.tokenAddress, 'goes to the token contract, not the user');
  assert.equal(ethers.Transaction.from(p.raw).from, HOT.address);
  // nothing has happened on-chain yet (so a crash right here cannot lose or duplicate money)
  assert.equal((await wallet.txStatus(ASSET, p.hash)).state, 'unknown');
  assert.equal(await chain.token.balanceOf(dest), 0n);

  const b = await wallet.broadcast(ASSET, p.raw, p.hash);
  assert.equal(b.ok, true);
  assert.equal(b.hash.toLowerCase(), p.hash.toLowerCase());
  const s1 = await wallet.txStatus(ASSET, p.hash);
  assert.ok(['confirming'].includes(s1.state), `mined but under-confirmed, got ${s1.state}`);
  await chain.mine(4);
  assert.equal((await wallet.txStatus(ASSET, p.hash)).state, 'confirmed');
  assert.equal(await chain.token.balanceOf(dest), units('12.34'));
  assert.equal(before - (await chain.token.balanceOf(HOT.address)), units('12.34'));

  // crash recovery: asking to rebroadcast the same payout must be a no-op once the chain knows it
  const again = await wallet.broadcastIfAbsent(ASSET, p.raw, p.hash);
  assert.equal(again.ok, true);
  assert.equal(again.duplicate, true);
  assert.equal(await chain.token.balanceOf(dest), units('12.34'), 'still paid exactly once');
});

test('payouts refuse unsafe requests before signing anything', async () => {
  const dest = ethers.Wallet.createRandom().address;
  await assert.rejects(() => wallet.preparePayout(ASSET, dest, 1_000_000), /balance too low/i);
  await assert.rejects(() => wallet.preparePayout(ASSET, '0x123', 5), /invalid destination/i);
  await assert.rejects(() => wallet.preparePayout(ASSET, dest, 0), /positive|invalid/i);
  await assert.rejects(() => wallet.preparePayout(ASSET, dest, -5), /invalid/i);
  const broke = new NativeWallet({ hotKey: ethers.Wallet.createRandom().privateKey, chains: wallet.chains });
  await assert.rejects(() => broke.preparePayout(ASSET, dest, 5), /balance too low/i);
  const noGas = ethers.Wallet.createRandom();
  await (await chain.token.transfer(noGas.address, units(50))).wait();
  const gasless = new NativeWallet({ hotKey: noGas.privateKey, chains: wallet.chains });
  await assert.rejects(() => gasless.preparePayout(ASSET, dest, 5), /out of BNB|would fail/i);
});

test('consecutive payouts use increasing nonces when the caller tracks them', async () => {
  const dest = ethers.Wallet.createRandom().address;
  const p1 = await wallet.preparePayout(ASSET, dest, 1);
  await wallet.broadcast(ASSET, p1.raw, p1.hash);
  const p2 = await wallet.preparePayout(ASSET, dest, 2, p1.nonce + 1);
  assert.equal(p2.nonce, p1.nonce + 1);
  await wallet.broadcast(ASSET, p2.raw, p2.hash);
  await chain.mine(4);
  assert.equal(await chain.token.balanceOf(dest), units(3));
});

test('operator sweep: deposits move from user addresses to cold storage (dry run first), gas topped up automatically', async () => {
  const W = require('../../src/wallet/sweep.js');
  const { loadXpub, deriveEvmAddress } = require('../../src/wallet/hdkey.js');
  const mnemonic = W.newMnemonic();
  const xk = loadXpub(W.accountXpub(mnemonic));
  const cfg = wallet.chains[ASSET];
  const cold = ethers.Wallet.createRandom().address;
  const gasKey = ethers.Wallet.createRandom();
  await (await chain.deployer.sendTransaction({ to: gasKey.address, value: ethers.parseEther('3') })).wait();
  // the key the tool derives from the seed controls exactly the address the server hands to users
  for (const i of [0, 1, 2]) assert.equal(evmAddr(W.privateKeyAt(mnemonic, i)), deriveEvmAddress(xk, i));
  await (await chain.token.transfer(deriveEvmAddress(xk, 0), units(30))).wait();
  await (await chain.token.transfer(deriveEvmAddress(xk, 2), units(70))).wait();
  await (await chain.token.transfer(deriveEvmAddress(xk, 1), units(1))).wait();      // below the minimum
  const dry = await W.sweepDeposits({ cfg, mnemonic, from: 0, to: 4, cold, dryRun: true, minUsd: 5 });
  assert.deepEqual(dry.map((r) => [r.index, r.usd, r.swept]), [[0, 30, false], [2, 70, false]]);
  assert.equal(await chain.token.balanceOf(cold), 0n, 'a dry run moves nothing');
  await assert.rejects(() => W.sweepDeposits({ cfg, mnemonic, from: 0, to: 4, cold, dryRun: false, minUsd: 5 }), /no gas/i);
  const done = await W.sweepDeposits({ cfg, mnemonic, from: 0, to: 4, cold, gasKey: gasKey.privateKey, dryRun: false, minUsd: 5 });
  assert.equal(done.filter((r) => r.swept).length, 2);
  assert.equal(await chain.token.balanceOf(cold), units(100));
  assert.equal(await chain.token.balanceOf(deriveEvmAddress(xk, 1)), units(1), 'sub-minimum balance untouched');
});
function evmAddr(priv) { return new ethers.Wallet(priv).address; }
