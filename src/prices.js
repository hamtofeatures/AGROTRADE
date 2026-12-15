'use strict';

// World price feed: pulls real market prices and live USD/UGX FX, converts them
// to UGX per kg, and hands them to the engine to use as reference prices.
//
// Sources (no API keys required):
//   - Yahoo Finance chart API for world futures:
//       ZC=F  corn (maize)        US cents per bushel   (1 bushel = 25.4014 kg)
//       KC=F  coffee (arabica)    US cents per pound    (1 lb = 0.453592 kg)
//       ZS=F  soybeans            US cents per bushel   (1 bushel = 27.2155 kg)
//       ZR=F  rough rice          USD per cwt           (1 cwt = 45.3592 kg)
//   - open.er-api.com for the live USD/UGX rate.
//
// World futures are USD wholesale benchmarks; a local calibration factor bridges
// each commodity to Ugandan farmgate levels (factor = hardcoded seed / world UGX
// price on first successful fetch, then stored in state).

const UA = { 'User-Agent': 'Mozilla/5.0 (AGROTRADE price feed)' };

const FEED = {
  MAIZE:    { symbol: 'ZC=F', unit: 'bu',  kgPerUnit: 25.4014 },
  COFFEE:   { symbol: 'KC=F', unit: 'lb',  kgPerUnit: 0.453592 },
  SOYBEANS: { symbol: 'ZS=F', unit: 'bu',  kgPerUnit: 27.2155 },
  RICE:     { symbol: 'ZR=F', unit: 'cwt', kgPerUnit: 45.3592 },
};

async function getJson(url, timeoutMs = 8000, extraHeader) {
  const headers = { ...UA };
  if (extraHeader && String(extraHeader).includes(':')) { const k = String(extraHeader).split(':')[0].trim(); headers[k] = String(extraHeader).slice(String(extraHeader).indexOf(':') + 1).trim(); }
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

// ---- FX (USD/UGX) --------------------------------------------------------------
// Preferred: a licensed provider, chosen with AGRO_FX_PROVIDER:
//   openexchangerates   needs AGRO_FX_API_KEY
//   exchangerate-api    needs AGRO_FX_API_KEY
//   custom              AGRO_FX_URL (+ AGRO_FX_PATH, default "rates.UGX", + optional AGRO_FX_HEADER "Name: value")
// The free open.er-api.com feed is used as a cross-check when a licensed provider is set,
// and as the primary source only when none is (disable with AGRO_FX_FREE_FALLBACK=0).
// Rates outside AGRO_FX_MIN..AGRO_FX_MAX (default 1500..8000) are rejected as garbage.
let httpGet = getJson;                                   // replaceable in tests
function setHttpForTests(fn) { httpGet = fn || getJson; }

const dig = (obj, path) => String(path).split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
function fxBounds(env) {
  return { min: Number(env.AGRO_FX_MIN) > 0 ? Number(env.AGRO_FX_MIN) : 1500, max: Number(env.AGRO_FX_MAX) > 0 ? Number(env.AGRO_FX_MAX) : 8000 };
}
function checkRate(rate, env, label) {
  const { min, max } = fxBounds(env);
  const r = Number(rate);
  if (!(r > 0)) throw new Error(`${label}: UGX rate missing`);
  if (r < min || r > max) throw new Error(`${label}: rate ${r} is outside the plausible range ${min}-${max}`);
  return r;
}
async function fetchFree(env) {
  const j = await httpGet('https://open.er-api.com/v6/latest/USD');
  return checkRate(j && j.rates && j.rates.UGX, env, 'open.er-api.com');
}

// ---- native-token USD prices (e.g. BNB for BEP20 native deposits) -------------
// Public tickers, no API keys. Binance is tried first, but it geo-blocks some
// datacenter IPs (HTTP 451), so the chain falls through to OKX, Bybit and
// CoinGecko. Values outside a very wide sanity band are rejected so a broken
// feed can never credit a deposit at a nonsense rate.
const CRYPTO_IDS = { BNB: 'binancecoin', OKB: 'okb', SOL: 'solana', ETH: 'ethereum', TRX: 'tron' };
const CRYPTO_SOURCES = [
  { name: 'binance', url: (s) => `https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(s)}USDT`, pick: (j) => Number(j && j.price) },
  { name: 'okx', url: (s) => `https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(s)}-USDT`, pick: (j) => Number(j && j.data && j.data[0] && j.data[0].last) },
  { name: 'bybit', url: (s) => `https://api.bybit.com/v5/market/tickers?category=spot&symbol=${encodeURIComponent(s)}USDT`, pick: (j) => Number(j && j.result && j.result.list && j.result.list[0] && j.result.list[0].lastPrice) },
  { name: 'coingecko', url: (s) => CRYPTO_IDS[s] ? `https://api.coingecko.com/api/v3/simple/price?ids=${CRYPTO_IDS[s]}&vs_currencies=usd` : null, pick: (j) => { const id = Object.values(CRYPTO_IDS).find((k) => j && j[k]); return id ? Number(j[id] && j[id].usd) : NaN; } },
];
let _lastCryptoSource = null;
async function fetchCryptoUsd(symbol) {
  const errors = [];
  for (const src of CRYPTO_SOURCES) {
    const url = src.url(symbol);
    if (!url) continue;
    try {
      const j = await httpGet(url);
      const p = src.pick(j);
      if (!(p > 0) || p > 1_000_000) throw new Error(`${symbol} price feed returned ${j && JSON.stringify(j).slice(0, 80)}`);
      if (_lastCryptoSource !== src.name) {
        _lastCryptoSource = src.name;
        if (_lastCryptoSource !== 'binance') console.log(`[prices] ${symbol} USD price source: ${src.name} (previous sources unreachable or blocked)`);
      }
      return p;
    } catch (e) { errors.push(`${src.name}: ${e.message}`); }
  }
  throw new Error(`${symbol} price unavailable — all sources failed: ${errors.join(' | ').slice(0, 200)}`);
}
async function fetchLicensed(env) {
  const prov = String(env.AGRO_FX_PROVIDER || '').toLowerCase();
  const key = encodeURIComponent(env.AGRO_FX_API_KEY || '');
  if (prov === 'openexchangerates') {
    if (!key) throw new Error('AGRO_FX_API_KEY is not set');
    const j = await httpGet(`https://openexchangerates.org/api/latest.json?app_id=${key}&symbols=UGX`);
    return checkRate(j && j.rates && j.rates.UGX, env, 'openexchangerates');
  }
  if (prov === 'exchangerate-api') {
    if (!key) throw new Error('AGRO_FX_API_KEY is not set');
    const j = await httpGet(`https://v6.exchangerate-api.com/v6/${key}/pair/USD/UGX`);
    return checkRate(j && j.conversion_rate, env, 'exchangerate-api');
  }
  if (prov === 'custom') {
    if (!/^https:\/\//.test(env.AGRO_FX_URL || '')) throw new Error('AGRO_FX_URL must be an https URL');
    const j = await httpGet(env.AGRO_FX_URL, 8000, env.AGRO_FX_HEADER);
    return checkRate(dig(j, env.AGRO_FX_PATH || 'rates.UGX'), env, 'custom FX provider');
  }
  throw new Error(`unknown AGRO_FX_PROVIDER "${prov}"`);
}
// -> { rate, source, crossCheck?: { freeRate, deltaPct } }
async function fetchFxDetailed(env = process.env) {
  const licensed = !!env.AGRO_FX_PROVIDER;
  const freeAllowed = env.AGRO_FX_FREE_FALLBACK !== '0';
  const errors = [];
  if (licensed) {
    try {
      const rate = await fetchLicensed(env);
      const out = { rate, source: String(env.AGRO_FX_PROVIDER).toLowerCase() };
      if (freeAllowed) {
        try {
          const free = await fetchFree(env);
          const deltaPct = (free / rate - 1) * 100;
          out.crossCheck = { freeRate: free, deltaPct: Number(deltaPct.toFixed(2)) };
        } catch (e) { /* cross-check is best effort */ }
      }
      return out;
    } catch (e) { errors.push(e.message); }
  }
  if (!licensed || freeAllowed) {
    try { return { rate: await fetchFree(env), source: licensed ? 'open.er-api.com (licensed provider failed)' : 'open.er-api.com' }; }
    catch (e) { errors.push(e.message); }
  }
  throw new Error(`FX unavailable: ${errors.join(' | ').slice(0, 200)}`);
}
async function fetchUsdUgx(env = process.env) { return (await fetchFxDetailed(env)).rate; }

async function fetchWorldPrices() {
  const out = {};
  for (const [commodity, cfg] of Object.entries(FEED)) {
    const sym = encodeURIComponent(cfg.symbol);
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1d&range=1d`);
    const meta = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
    const raw = meta && meta.regularMarketPrice;
    if (!(raw > 0)) throw new Error(`no price for ${cfg.symbol}`);
    const usdPerUnit = meta.currency === 'USX' ? raw / 100 : raw;
    const usdPerKg = usdPerUnit / cfg.kgPerUnit;
    out[commodity] = {
      symbol: cfg.symbol,
      raw: Number(raw),
      currency: meta.currency,
      usdPerKg: Number(usdPerKg.toFixed(6)),
      marketTime: meta.regularMarketTime || null,
    };
  }
  return out;
}

// Returns { usdUgx, world } where world[SYMBOL].ugxPerKg is the raw world price
// converted to UGX/kg (before local calibration).
async function fetchFeed() {
  const fx = await fetchFxDetailed();
  const usdUgx = fx.rate;
  const world = await fetchWorldPrices();
  for (const c of Object.values(world)) c.ugxPerKg = Number((c.usdPerKg * usdUgx).toFixed(2));
  return { usdUgx: Number(usdUgx.toFixed(2)), world, fxSource: fx.source, fxCrossCheck: fx.crossCheck || null };
}

module.exports = { FEED, fetchFeed, fetchUsdUgx, fetchFxDetailed, fetchWorldPrices, fetchCryptoUsd, setHttpForTests };
