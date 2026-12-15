'use strict';

// Automated crypto payouts through the operator's Binance account. The server
// never holds a wallet private key — it only calls Binance's withdrawal API with
// an API key that has WITHDRAWAL permission. Recommended hardening on the Binance
// side: enable withdrawal address allowlist, whitelist the VPS IP, set a daily
// withdrawal cap, and rotate the key if it is ever suspected. Credentials come
// from environment variables (BINANCE_API_KEY / BINANCE_API_SECRET) — never the
// database or the repo.

const BINANCE_BASE = process.env.BINANCE_API_BASE || 'https://api.binance.com';

// Binance network identifiers per AGROTRADE asset
const NETWORKS = {
  'USDT-BEP20': { coin: 'USDT', network: 'BSC', decimals: 2 },
  'USDT-XLAYER': { coin: 'USDT', network: 'XLAYER', decimals: 2 },
  'USDT-SOL': { coin: 'USDT', network: 'SOL', decimals: 2 },
};

function autoPayConfigured() {
  return Boolean(process.env.BINANCE_API_KEY && process.env.BINANCE_API_SECRET);
}

function signQuery(params, apiSecret) {
  const qs = new URLSearchParams(params).toString();
  const sig = require('crypto').createHmac('sha256', apiSecret).update(qs).digest('hex');
  return `${qs}&signature=${sig}`;
}

// Submits the withdrawal. Resolves { ok: true, id, txId } when Binance accepted
// the request, or { ok: false, error } when it refused. The txId may be empty
// until Binance broadcasts; the operator confirms in Watchtower before approving.
async function binanceWithdraw({ asset, address, amountUsd, withdrawOrderId }) {
  const net = NETWORKS[asset];
  if (!net) return { ok: false, error: 'Unsupported asset' };
  if (!autoPayConfigured()) return { ok: false, error: 'Binance auto-pay is not configured — set BINANCE_API_KEY and BINANCE_API_SECRET' };
  const amount = Number(amountUsd);
  const params = {
    coin: net.coin,
    network: net.network,
    address,
    amount: amount.toFixed(net.decimals),
    timestamp: Date.now(),
    recvWindow: 10_000,
  };
  if (withdrawOrderId) params.withdrawOrderId = String(withdrawOrderId).slice(0, 40);
  try {
    const res = await fetch(`${BINANCE_BASE}/sapi/v1/capital/withdraw/apply?${signQuery(params, process.env.BINANCE_API_SECRET)}`, {
      method: 'POST',
      headers: { 'X-MBX-APIKEY': process.env.BINANCE_API_KEY },
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = j.msg || j.code || `HTTP ${res.status}`;
      return { ok: false, error: `Binance refused the payout: ${msg}` };
    }
    return { ok: true, id: j.id, txId: j.txId || '' };
  } catch (e) {
    return { ok: false, error: `Could not reach Binance: ${String(e.message || e).slice(0, 120)}` };
  }
}

module.exports = { binanceWithdraw, autoPayConfigured, NETWORKS, BINANCE_BASE };
