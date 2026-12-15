// Native-token deposits (BNB sent to a personal deposit address): scanner filtering,
// price-feed caching and fallback, and end-to-end crediting to the user's UGX balance.
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
process.env.AGRO_FX_BOOTSTRAP_USDUGX = '3700';
process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-native-')), 'state.json');

const evm = require('../src/wallet/evm.js');
const { NativeWallet } = require('../src/wallet/index.js');
const CRYPTO_ASSETS = require('../src/chaincheck.js').ASSETS;
const prices = require('../src/prices.js');
const { Engine, round } = require('../src/engine.js');

const ADDR = '0x' + 'a'.repeat(40);
const OTHER = '0x' + 'b'.repeat(40);
const HOT = '0x' + 'c'.repeat(40);

const CHAINS = {
  'BNB-BEP20': { native: true, chainId: 56, rpc: 'http://rpc.test', confirmations: 15, decimals: 18, contracts: [], nativeSymbol: 'BNB' },
};

test('BNB-BEP20 is a native, deposit-only, auto-credited asset', () => {
  const a = CRYPTO_ASSETS['BNB-BEP20'];
  assert.ok(a, 'BNB-BEP20 must exist in ASSETS');
  assert.equal(a.native, true);
  assert.equal(a.nativeOnly, true);
  assert.equal(a.auto, true);
  assert.equal(a.chainId, 56);
  assert.equal(a.nativeSymbol, 'BNB');
});

test('defaultChains keeps the native flag and verify() needs no token contract for native assets', async () => {
  const { defaultChains } = require('../src/wallet/index.js');
  const chains = defaultChains({ AGRO_WALLET_NETWORKS: 'BNB' });
  const c = chains['BNB-BEP20'];
  assert.ok(c, 'BNB-BEP20 must be built from AGRO_WALLET_NETWORKS=BNB');
  assert.equal(c.native, true, 'the native flag must survive defaultChains (this was the boot-time StackUnderflow bug)');
  assert.equal(c.payContract, undefined, 'native assets have no token contract');

  const nw = new NativeWallet({ chains, xpub: null, hotKey: null, requireVerify: true });
  const orig = evm.rpc;
  evm.rpc = async (rpc, method) => {
    if (method === 'eth_chainId') return '0x38';                       // 56
    throw new Error(`eth_call must never run for a native asset, got ${method}`);
  };
  try {
    const status = await nw.verify('BNB-BEP20');
    assert.equal(status['BNB-BEP20'].ok, true, 'native asset verifies on chain id alone');
  } finally { evm.rpc = orig; }
});

test('scanNativeDeposits: only watched addresses, only real value, operator outflows excluded', async () => {
  const blocks = {
    70: [{ hash: '0x71', from: HOT, to: ADDR, value: '0x1', transactionIndex: '0x0', blockNumber: '0x46' }],                    // operator top-up: excluded
    72: [
      { hash: '0x72a', from: OTHER, to: ADDR, value: '0x' + (5n * 10n ** 17n).toString(16), transactionIndex: '0x0', blockNumber: '0x48' },   // 0.5 BNB: credited
      { hash: '0x72b', from: OTHER, to: OTHER, value: '0x' + (5n * 10n ** 17n).toString(16), transactionIndex: '0x1', blockNumber: '0x48' },  // not watched
    ],
    73: [
      { hash: '0x73a', from: OTHER, to: ADDR, value: '0x0', transactionIndex: '0x0', blockNumber: '0x49' },                       // zero value: skipped
      { hash: '0x73b', from: OTHER, to: ADDR, value: '0x' + (1n * 10n ** 17n).toString(16), transactionIndex: '0x2', blockNumber: '0x49' },   // 0.1 BNB: credited
    ],
  };
  const orig = evm.rpc;
  evm.rpc = async (rpc, method, params) => {
    if (method === 'eth_blockNumber') return '0x' + (100).toString(16);
    if (method === 'eth_getBlockByNumber') {
      const n = Number.parseInt(params[0], 16);
      return { transactions: blocks[n] || [] };
    }
    throw new Error('unexpected rpc ' + method);
  };
  try {
    const nw = new NativeWallet({ chains: CHAINS, xpub: null, hotKey: null, requireVerify: false });
    const r = await nw.scanNativeDeposits('BNB-BEP20', 70, [ADDR], 200, [HOT]);
    assert.equal(r.next, 86, 'cursor advances past the scanned range (latest 100 - 15 conf)');
    assert.deepEqual(r.transfers.map((t) => t.txHash), ['0x72a', '0x73b']);
    assert.equal(r.transfers[0].units, 5n * 10n ** 17n);
    assert.equal(r.transfers[0].to, ADDR.toLowerCase());
    // first run: cursor starts at the safe head, nothing credited from history
    const first = await nw.scanNativeDeposits('BNB-BEP20', null, [ADDR], 200, [HOT]);
    assert.deepEqual(first.transfers, []);
    assert.equal(first.next, 86);
  } finally { evm.rpc = orig; }
});

test('cryptoUsdPrice: caches for a minute, falls back to the last good price, then null', async () => {
  const e = new Engine(); e.save = () => {};
  let calls = 0;
  const orig = prices.fetchCryptoUsd;
  prices.fetchCryptoUsd = async () => { calls += 1; return 600; };
  try {
    assert.equal(await e.cryptoUsdPrice('BNB-BEP20'), 600);
    assert.equal(await e.cryptoUsdPrice('BNB-BEP20'), 600, 'second call inside the cache window');
    assert.equal(calls, 1, 'price is fetched once per cache window');
    prices.fetchCryptoUsd = async () => { throw new Error('feed down'); };
    e._cryptoPx.at -= 120_000;                                  // cache window expired
    assert.equal(await e.cryptoUsdPrice('BNB-BEP20'), 600, 'last good price held for 10 minutes');
    e._cryptoPx.at -= 600_000;                                  // stale beyond 10 minutes
    assert.equal(await e.cryptoUsdPrice('BNB-BEP20'), null, 'no trustworthy price -> null');
    assert.equal(await e.cryptoUsdPrice('USDT-BEP20'), null, 'non-native assets have no engine-side price');
  } finally { prices.fetchCryptoUsd = orig; }
});

test('a native transfer credits the user in UGX and can never double-credit', () => {
  const e = new Engine(); e.save = () => {};
  e.state.marketHours.force = 'open';
  const u = { id: 'usr_bnb', username: 'bnbfan', role: 'user', balance: 0, kycLevel: 1, positions: [], txs: [] };
  e.state.users[u.id] = u;
  const tr = { txHash: '0x' + 'e'.repeat(64), logIndex: 0, units: 5n * 10n ** 16n, native: true, usd: 30 };   // 0.05 BNB @ $600
  e.creditWalletTransfer('BNB-BEP20', tr, u);
  assert.equal(u.balance, round(30 * 3700, 2), 'credited in UGX at the live rate');
  const dep = e.state.deposits.find((d) => d.asset === 'BNB-BEP20');
  assert.ok(dep, 'deposit recorded with the BNB asset');
  assert.equal(dep.amountUsd, 30);
  assert.equal(dep.status, 'approved');
  e.creditWalletTransfer('BNB-BEP20', tr, u);
  assert.equal(u.balance, round(30 * 3700, 2), 'idempotent: the same transfer never credits twice');
});

test('fetchCryptoUsd falls through blocked Binance to the next working source', async () => {
  const origHttp = prices.setHttpForTests;
  const http = (map) => async (url) => {
    const k = Object.keys(map).find((x) => url.includes(x));
    if (!k) throw new Error('no route ' + url);
    if (map[k] instanceof Error) throw map[k];
    return map[k];
  };
  try {
    prices.setHttpForTests(http({
      'api.binance.com': new Error('HTTP 451 for https://api.binance.com'),
      'okx.com': { data: [{ last: '601.25' }] },
    }));
    assert.equal(await prices.fetchCryptoUsd('BNB'), 601.25, 'OKX serves the price when Binance is geo-blocked');

    prices.setHttpForTests(http({
      'api.binance.com': new Error('HTTP 451'),
      'okx.com': new Error('HTTP 403'),
      'bybit.com': { result: { list: [{ lastPrice: '600.9' }] } },
    }));
    assert.equal(await prices.fetchCryptoUsd('BNB'), 600.9, 'Bybit serves the price when Binance and OKX fail');

    prices.setHttpForTests(http({
      'api.binance.com': new Error('HTTP 451'),
      'okx.com': new Error('HTTP 403'),
      'bybit.com': new Error('HTTP 403'),
      'coingecko.com': { binancecoin: { usd: 599.5 } },
    }));
    assert.equal(await prices.fetchCryptoUsd('BNB'), 599.5, 'CoinGecko is the last resort');

    prices.setHttpForTests(http({ 'api.binance.com': new Error('HTTP 451') }));
    await assert.rejects(() => prices.fetchCryptoUsd('BNB'), /all sources failed/, 'every source down -> hard error');
  } finally { prices.setHttpForTests(undefined); }
});
