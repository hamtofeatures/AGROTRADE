// Many networks, one address: deposits arrive on different chains (different decimals),
// are credited correctly and labelled with the network; payouts work per network;
// a mis-configured network is refused instead of silently going live.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { startChain } from './helpers/evmchain.mjs';

process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-nets-')), 'state.json');
process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700';
process.env.AGRO_CRYPTO_OFFLINE = '1';
const require = createRequire(import.meta.url);
const { Engine } = require('../../src/engine.js');
const { NativeWallet, defaultChains, enabledNetworks } = require('../../src/wallet/index.js');
const { Api } = require('../../src/api.js');

const account = ethers.HDNodeWallet.fromPhrase('test test test test test test test test test test test junk', undefined, "m/44'/60'/0'/0");
const HOT = ethers.Wallet.createRandom();
const BSC = 'USDT-BEP20', POLY = 'USDT-POLYGON';
const bsc = await startChain({ port: 8620, chainId: 1337, decimals: 18 });
const poly = await startChain({ port: 8621, chainId: 1338, decimals: 6 });
after(() => { bsc.stop(); poly.stop(); });
const cfg = (chain, extra = {}) => ({ chainId: chain.chainId, rpc: chain.url, decimals: chain.decimals, contracts: [chain.tokenAddress], payContract: chain.tokenAddress, confirmations: 2, nativeSymbol: 'GAS', maxGas: 200000, ...extra });
const chains = { [BSC]: cfg(bsc, { label: 'BNB Chain (BEP20)', short: 'BNB Chain' }), [POLY]: cfg(poly, { label: 'Polygon (PoS)', short: 'Polygon' }) };
const nw = new NativeWallet({ xpub: account.neuter().extendedKey, hotKey: HOT.privateKey, chains, requireVerify: true });
const quiet = async (fn) => { const l = console.log, e = console.error; console.log = () => {}; console.error = () => {}; try { return await fn(); } finally { console.log = l; console.error = e; } };

test('a network is offered only after it passes the on-chain checks', async () => {
  assert.deepEqual(nw.assets(), [], 'nothing is live before verification');
  await nw.verify();
  assert.deepEqual(nw.assets().sort(), [BSC, POLY].sort());
  assert.ok(nw.networkList().every((n) => n.ok));
});

test('mis-configured networks are refused, with a reason', async () => {
  const bad = (override) => new NativeWallet({ xpub: account.neuter().extendedKey, requireVerify: true, chains: { [POLY]: cfg(poly, override) } });
  for (const [what, override, re] of [
    ['wrong chain id', { chainId: 56 }, /expected 56/],
    ['wrong decimals', { decimals: 18 }, /has 6 decimals, expected 18/],
    ['not a token', { contracts: [HOT.address], payContract: HOT.address }, /./],
  ]) {
    const w = bad(override); await w.verify();
    assert.deepEqual(w.assets(), [], what);
    assert.match(w.status[POLY].error, re, what);
  }
  const unreachable = new NativeWallet({ xpub: account.neuter().extendedKey, requireVerify: true, chains: { [POLY]: cfg(poly, { rpc: 'http://127.0.0.1:1' }) } });
  await unreachable.verify();
  assert.deepEqual(unreachable.assets(), [], 'an unreachable RPC keeps the network off (and is retried later)');
});

test('network selection from the environment', () => {
  assert.deepEqual(enabledNetworks({}), ['USDT-BEP20', 'USDT-XLAYER'], 'default: the two original networks');
  assert.deepEqual(enabledNetworks({ AGRO_WALLET_NETWORKS: 'bep20, erc20 ,POLYGON,nonsense' }), ['USDT-BEP20', 'USDT-ERC20', 'USDT-POLYGON']);
  const c = defaultChains({ AGRO_WALLET_NETWORKS: 'ERC20,ARBITRUM,OPTIMISM,AVALANCHE', AGRO_ERC20_CONFIRMATIONS: '7' });
  assert.deepEqual(Object.keys(c), ['USDT-ERC20', 'USDT-ARBITRUM', 'USDT-OPTIMISM', 'USDT-AVALANCHE']);
  assert.equal(c['USDT-ERC20'].chainId, 1); assert.equal(c['USDT-ERC20'].confirmations, 7); assert.equal(c['USDT-ERC20'].decimals, 6);
  assert.equal(c['USDT-AVALANCHE'].chainId, 43114); assert.equal(c['USDT-ARBITRUM'].chainId, 42161); assert.equal(c['USDT-OPTIMISM'].chainId, 10);
  assert.equal(c['USDT-ERC20'].contracts[0], '0xdAC17F958D2ee523a2206206994597C13D831ec7');
});

const eng = new Engine();
eng._nw = nw;
const user = { id: 'usr_ann', username: 'ann', role: 'user', balance: 0, lockedMargin: 0, createdAt: Date.now(), txs: [], kycLevel: 0, phraseHashes: ['x'], positions: [] };
eng.state.users[user.id] = user;
const admin = { id: 'usr_admin', username: 'admin', role: 'admin' };
let tick = 5_000_000;
const scan = async () => { tick += 20_000; await quiet(() => eng.processWalletDeposits(tick)); };
const pay = async () => { tick += 20_000; await quiet(() => eng.processWalletPayouts(tick)); };

test('one address receives USDT on both networks; each is credited at its own decimals and labelled', async () => {
  const addr = eng.walletDepositInfo(user).address;
  await scan();                                              // fixes each network's cursor
  await (await bsc.token.transfer(addr, ethers.parseUnits('30', 18))).wait();
  await (await poly.token.transfer(addr, ethers.parseUnits('12.5', 6))).wait();
  await bsc.mine(4); await poly.mine(4);
  await scan(); await scan();
  assert.equal(user.balance, Math.round((30 + 12.5) * 3700 * 100) / 100);
  const deps = eng.state.deposits.filter((d) => d.userId === user.id);
  assert.deepEqual(deps.map((d) => [d.asset, d.network, d.amountUsd]).sort(), [[BSC, 'BNB Chain (BEP20)', 30], [POLY, 'Polygon (PoS)', 12.5]].sort());
  assert.ok(user.txs.some((t) => /BNB Chain/.test(t.note)) && user.txs.some((t) => /Polygon/.test(t.note)), 'history names the network');
  assert.ok(eng.state.notifications.some((n) => /Polygon \(PoS\)/.test(JSON.stringify(n))), 'the notification names the network');
});

test('the wallet API lists every live network with the same personal address and its confirmations', async () => {
  const api = new Api(eng); api.userFromToken = () => user;
  const r = await api.handle({ method: 'GET', url: new URL('http://x/api/wallets'), headers: {}, socket: { remoteAddress: '127.0.0.1' } }, null, {});
  assert.equal(r.status, 200);
  const nets = r.json.assets.filter((a) => a.native);
  assert.deepEqual(nets.map((a) => a.id).sort(), [BSC, POLY].sort());
  assert.equal(new Set(nets.map((a) => a.address)).size, 1, 'one address for every network');
  assert.ok(nets.every((a) => a.network && a.confirmations === 2));
});

test('payout on the 6-decimal network sends the exact amount; the manual TxID flow is closed for native networks', async () => {
  await (await poly.token.transfer(HOT.address, ethers.parseUnits('500', 6))).wait();
  await (await poly.deployer.sendTransaction({ to: HOT.address, value: ethers.parseEther('1') })).wait();
  eng.state.treasury.balanceUgx = 1e9;
  const usd = 20, amount = usd * 3700, fee = amount * 0.01;
  const w = { id: 'wd_poly', userId: user.id, username: 'ann', method: 'crypto', asset: POLY, address: ethers.Wallet.createRandom().address, amountUsd: usd, amount, feeUgx: fee, netUgx: amount - fee, status: 'pending', createdAt: Date.now() };
  eng.state.withdrawals.unshift(w); user.balance -= amount;
  const r = await quiet(() => eng.autoPayCryptoWithdrawal(admin, w.id));
  assert.equal(r.ok, true, r.error);
  const sent = Math.round(usd * (w.netUgx / w.amount) * 100) / 100;
  assert.equal(await poly.token.balanceOf(w.address), ethers.parseUnits(String(sent), 6), 'exact 6-decimal amount');
  await poly.mine(4); await pay();
  assert.equal(w.status, 'paid');
  assert.match(eng.requestCryptoDeposit(user, { asset: POLY, txHash: '0x' + 'a'.repeat(64), amountUsd: 10 }).error, /credited automatically/i);
});
