// FX safety: no hardcoded production rate, stale/missing rates stop money, licensed provider + cross-check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-fx-')), 'state.json');
process.env.AGRO_DEPOSIT_ADDRESS_BEP20 = '0x' + 'd'.repeat(40);
delete process.env.AGRO_PRICE_OFFLINE;               // production behaviour: no built-in rate
delete process.env.AGRO_FX_BOOTSTRAP_USDUGX;
const require = createRequire(import.meta.url);
const prices = require('../src/prices.js');
const { Engine } = require('../src/engine.js');

const env = (o) => ({ AGRO_FX_FREE_FALLBACK: '1', ...o });
const http = (map) => async (url) => {
  const k = Object.keys(map).find((x) => url.includes(x));
  if (!k) throw new Error('no route ' + url);
  if (map[k] instanceof Error) throw map[k];
  return map[k];
};
const FREE = 'open.er-api.com';

test('licensed provider is preferred; the free feed becomes a cross-check', async () => {
  prices.setHttpForTests(http({ 'openexchangerates.org': { rates: { UGX: 3650.5 } }, [FREE]: { rates: { UGX: 3660 } } }));
  const r = await prices.fetchFxDetailed(env({ AGRO_FX_PROVIDER: 'openexchangerates', AGRO_FX_API_KEY: 'k' }));
  assert.equal(r.rate, 3650.5); assert.equal(r.source, 'openexchangerates');
  assert.ok(Math.abs(r.crossCheck.deltaPct) < 1);
  prices.setHttpForTests(http({ 'v6.exchangerate-api.com': { conversion_rate: 3700 }, [FREE]: { rates: { UGX: 3300 } } }));
  const r2 = await prices.fetchFxDetailed(env({ AGRO_FX_PROVIDER: 'exchangerate-api', AGRO_FX_API_KEY: 'k' }));
  assert.equal(r2.rate, 3700); assert.ok(r2.crossCheck.deltaPct < -3, 'a big disagreement is reported');
  prices.setHttpForTests(http({ 'fx.example.com': { data: { quote: { UGX: 3701 } } } }));
  const r3 = await prices.fetchFxDetailed(env({ AGRO_FX_PROVIDER: 'custom', AGRO_FX_URL: 'https://fx.example.com/x', AGRO_FX_PATH: 'data.quote.UGX', AGRO_FX_FREE_FALLBACK: '0' }));
  assert.equal(r3.rate, 3701);
});

test('falls back to the free feed when the licensed provider fails, unless told not to', async () => {
  prices.setHttpForTests(http({ 'openexchangerates.org': new Error('HTTP 401'), [FREE]: { rates: { UGX: 3720 } } }));
  const r = await prices.fetchFxDetailed(env({ AGRO_FX_PROVIDER: 'openexchangerates', AGRO_FX_API_KEY: 'k' }));
  assert.equal(r.rate, 3720); assert.match(r.source, /licensed provider failed/);
  await assert.rejects(() => prices.fetchFxDetailed(env({ AGRO_FX_PROVIDER: 'openexchangerates', AGRO_FX_API_KEY: 'k', AGRO_FX_FREE_FALLBACK: '0' })), /FX unavailable/);
});

test('garbage rates are rejected, not used', async () => {
  for (const bad of [0, -5, 37, 3_700_000, 'abc', null]) {
    prices.setHttpForTests(http({ [FREE]: { rates: { UGX: bad } } }));
    await assert.rejects(() => prices.fetchFxDetailed(env({})), /FX unavailable/, String(bad));
  }
});

test('engine: no rate => no conversion; stale rate => no conversion; fresh rate => works', async () => {
  const eng = new Engine();
  assert.equal(eng.fxRateOrNull(), null, 'nothing hardcoded in production');
  assert.equal(eng.fxUnavailable(), true);
  const u = { id: 'u1', username: 'amy', role: 'user', balance: 0, txs: [], phraseHashes: ['x'], kycLevel: 1 };
  eng.state.users.u1 = u;
  assert.match(eng.requestCryptoDeposit(u, { asset: 'USDT-BEP20', amountUsd: 20, txHash: '0x' + 'a'.repeat(64) }).error || '', /exchange rate is temporarily unavailable/i);
  eng.applyUsdUgxRate(3700);
  assert.equal(eng.fxRateOrNull(), 3700);
  eng.state.priceFeed.fxAt = Date.now() - 7 * 3600_000;          // 7h old
  assert.equal(eng.fxRateOrNull(), null, 'stale after 6h');
  assert.equal(eng.usdUgxRate(), 3700, 'display still shows the last known rate');
  eng.state.priceFeed.fxAt = Date.now() - 60_000;
  assert.equal(eng.fxRateOrNull(), 3700);
});

test('wallet deposits are held (not mis-credited, not lost) while there is no rate, then credited', () => {
  const eng = new Engine();
  const u = { id: 'u2', username: 'bob', role: 'user', balance: 0, txs: [], phraseHashes: ['x'], walletIndex: 0 };
  eng.state.users.u2 = u;
  const tr = { txHash: '0x' + 'b'.repeat(64), logIndex: 3, usd: 50, units: 50n * 10n ** 18n, from: '0x' + '1'.repeat(40), to: '0x' + '2'.repeat(40) };
  eng.creditWalletTransfer('USDT-BEP20', tr, u);
  assert.equal(u.balance, 0);
  assert.equal(eng.state.wallet.held.length, 1);
  eng.applyUsdUgxRate(3600);
  eng.releaseHeldWalletDeposits();
  assert.equal(u.balance, 50 * 3600, 'credited at the rate that exists when it is released');
  assert.equal(eng.state.wallet.held.length, 0);
});

test('markets expose their world reference for transparency', () => {
  const eng = new Engine();
  eng.applyUsdUgxRate(3700);
  eng.state.priceFeed.world = { MAIZE: { symbol: 'ZC=F', usdPerKg: 0.2, ugxPerKg: 740, marketTime: 1 } };
  eng.state.priceFeed.factors = { MAIZE: 1.62 };
  const m = Object.values(eng.state.markets).find((x) => x.base === 'MAIZE');
  const ref = eng.marketReference(m);
  assert.equal(ref.base.symbol, 'ZC=F'); assert.equal(ref.base.usdPerKg, 0.2); assert.equal(ref.base.factor, 1.62);
  assert.equal(ref.usdUgx, 3700); assert.ok(ref.fairUgx > 0);
  assert.equal(ref.quote.symbol, null, 'a leg with no world benchmark says so instead of inventing one');
});
