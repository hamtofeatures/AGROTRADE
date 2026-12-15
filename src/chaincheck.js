'use strict';

// On-chain deposit verification for international users paying USDT from
// wallets and exchanges (Binance, OKX, ...). Accepted networks:
//   - USDT-BEP20:  BNB Chain  (USDT 0x55d3...7955, 18 decimals)
//   - USDT-XLAYER: X Layer    (USDT 0x1E4a...D41d and USDT0 0x779D...3736, 6 decimals)
//   - USDT-SOL:    Solana     (USDT mint Es9v...wNYB, 6 decimals)
//
// The verifier reads the transaction from free public JSON-RPC endpoints, checks
// that the operator's hardcoded address really received USDT and returns the
// received amount. The engine credits instantly when the verified amount covers
// the declared amount; unreachable chains fall back to operator manual review.

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const SOL_USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const ASSETS = {
  'USDT-BEP20': {
    name: 'USDT (Tether) — BNB Chain (BEP20)',
    network: 'BNB Chain (BEP20)',
    short: 'BNB Chain', key: 'BSC', chainId: 56, nativeSymbol: 'BNB', confirmations: 15, maxGas: 120_000,
    auto: true,
    explorer: (h) => `https://bscscan.com/tx/${h}`,
    decimals: 18,
    rpc: process.env.AGRO_BSC_RPC || 'https://bsc-rpc.publicnode.com',
    contracts: ['0x55d398326f99059fF775485246999027B3197955'],
  },
  'USDT-XLAYER': {
    name: 'USDT (Tether) — X Layer (OKX)',
    network: 'X Layer',
    short: 'X Layer', key: 'XLAYER', chainId: 196, nativeSymbol: 'OKB', confirmations: 20, maxGas: 250_000,
    auto: true,
    explorer: (h) => `https://www.oklink.com/xl/tx/${h}`,
    decimals: 6,
    rpc: process.env.AGRO_XLAYER_RPC || 'https://rpc.xlayer.tech',
    contracts: ['0x1E4a5963aBFD975d8c9021ce480b42188849D41d', '0x779Ded0c9e1022225f8E0630b35a9b54bE713736'],
  },
  'USDT-SOL': {
    name: 'USDT (Tether) — Solana',
    network: 'Solana',
    auto: true,
    explorer: (h) => `https://solscan.io/tx/${h}`,
    decimals: 6,
    rpc: process.env.AGRO_SOL_RPC || 'https://solana-rpc.publicnode.com',
    contracts: [SOL_USDT_MINT],
  },
};

// More EVM networks. They are credited automatically through the user's personal
// address (nativeOnly): there is no pinned address and no TxID form for them. Each one
// is switched on with AGRO_WALLET_NETWORKS and verified on-chain at startup (chain id,
// token decimals and symbol), so a wrong contract can never silently go live.
const EVM_EXTRA = {
  'BNB-BEP20': { name: 'BNB — BNB Chain (native)', network: 'BNB Chain (BEP20)', short: 'BNB Chain', key: 'BSC', chainId: 56, nativeSymbol: 'BNB', confirmations: 15, maxGas: 0, decimals: 18,
    native: true,
    rpc: process.env.AGRO_BSC_RPC || 'https://bsc-rpc.publicnode.com', contracts: [],
    explorer: (h) => `https://bscscan.com/tx/${h}` },
  'USDT-ERC20': { name: 'USDT (Tether) — Ethereum (ERC20)', network: 'Ethereum (ERC20)', short: 'Ethereum', key: 'ETH', chainId: 1, nativeSymbol: 'ETH', confirmations: 12, maxGas: 150_000, decimals: 6,
    rpc: process.env.AGRO_ETH_RPC || 'https://ethereum-rpc.publicnode.com', contracts: ['0xdAC17F958D2ee523a2206206994597C13D831ec7'], explorer: (h) => `https://etherscan.io/tx/${h}` },
  'USDT-POLYGON': { name: 'USDT (Tether) — Polygon', network: 'Polygon (PoS)', short: 'Polygon', key: 'POLYGON', chainId: 137, nativeSymbol: 'POL', confirmations: 64, maxGas: 150_000, decimals: 6,
    rpc: process.env.AGRO_POLYGON_RPC || 'https://polygon-bor-rpc.publicnode.com', contracts: ['0xc2132D05D31c914a87C6611C10748AEb04B58e8F'], explorer: (h) => `https://polygonscan.com/tx/${h}` },
  'USDT-ARBITRUM': { name: 'USDT (Tether) — Arbitrum One', network: 'Arbitrum One', short: 'Arbitrum', key: 'ARBITRUM', chainId: 42161, nativeSymbol: 'ETH', confirmations: 30, maxGas: 1_500_000, decimals: 6,
    rpc: process.env.AGRO_ARBITRUM_RPC || 'https://arbitrum-one-rpc.publicnode.com', contracts: ['0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'], explorer: (h) => `https://arbiscan.io/tx/${h}` },
  'USDT-OPTIMISM': { name: 'USDT (Tether) — Optimism', network: 'Optimism', short: 'Optimism', key: 'OPTIMISM', chainId: 10, nativeSymbol: 'ETH', confirmations: 30, maxGas: 400_000, decimals: 6,
    rpc: process.env.AGRO_OPTIMISM_RPC || 'https://optimism-rpc.publicnode.com', contracts: ['0x94b008aA00579c1307B0EF2c499aD98a8ce58e58'], explorer: (h) => `https://optimistic.etherscan.io/tx/${h}` },
  'USDT-AVALANCHE': { name: 'USDT (Tether) — Avalanche C-Chain', network: 'Avalanche C-Chain', short: 'Avalanche', key: 'AVALANCHE', chainId: 43114, nativeSymbol: 'AVAX', confirmations: 20, maxGas: 150_000, decimals: 6,
    rpc: process.env.AGRO_AVALANCHE_RPC || 'https://avalanche-c-chain-rpc.publicnode.com', contracts: ['0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7'], explorer: (h) => `https://snowtrace.io/tx/${h}` },
};
for (const [id, cfg] of Object.entries(EVM_EXTRA)) ASSETS[id] = { ...cfg, auto: true, nativeOnly: true };

const ADDRESS_RES = {
  'USDT-BEP20': /^0x[a-fA-F0-9]{40}$/,
  'USDT-XLAYER': /^0x[a-fA-F0-9]{40}$/,
  'USDT-SOL': /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  ...Object.fromEntries(Object.keys(EVM_EXTRA).map((k) => [k, /^0x[a-fA-F0-9]{40}$/])),
};

function isValidAddress(asset, address) {
  const re = ADDRESS_RES[asset];
  if (!re) return false;
  return re.test(String(address || '').trim());
}

const TX_RES = {
  'USDT-BEP20': /^0x[0-9a-fA-F]{64}$/,
  'USDT-XLAYER': /^0x[0-9a-fA-F]{64}$/,
  'USDT-SOL': /^[1-9A-HJ-NP-Za-km-z]{32,88}$/,
  ...Object.fromEntries(Object.keys(EVM_EXTRA).map((k) => [k, /^0x[0-9a-fA-F]{64}$/])),
};

function isValidTxHash(asset, hash) {
  const re = TX_RES[asset];
  if (!re) return false;
  return re.test(String(hash || '').trim());
}

async function rpcPost(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  const j = await res.json();
  if (j.error) throw new Error(String(j.error.message || 'RPC error').slice(0, 120));
  return j.result;
}

const MIN_CONFIRMATIONS = Math.max(1, Number(process.env.AGRO_MIN_CONFIRMATIONS) || 3);

async function verifyEvmUsdt(asset, txHash, address) {
  const cfg = ASSETS[asset];
  const receipt = await rpcPost(cfg.rpc, 'eth_getTransactionReceipt', [txHash]);
  if (!receipt) return { confirmed: false, retryable: true, error: 'Transaction not found on-chain yet' };
  if (receipt.status !== '0x1') return { confirmed: false, error: 'Transaction failed on-chain' };
  const confirmations = Number(BigInt(await rpcPost(cfg.rpc, 'eth_blockNumber', [])) - BigInt(receipt.blockNumber) + 1n);
  if (confirmations < MIN_CONFIRMATIONS) {
    return { confirmed: false, retryable: true, error: `Waiting for block confirmations (${confirmations}/${MIN_CONFIRMATIONS})` };
  }
  const padded = `0x${String(address).toLowerCase().replace(/^0x/, '').padStart(64, '0')}`;
  const contracts = cfg.contracts.map((c) => c.toLowerCase());
  let raw = 0n;
  for (const log of receipt.logs || []) {
    if (!contracts.includes(String(log.address || '').toLowerCase())) continue;
    const topics = log.topics || [];
    if (topics.length !== 3 || String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) continue;
    if (String(topics[2]).toLowerCase() !== padded) continue;
    raw += BigInt(log.data);
  }
  if (raw <= 0n) return { confirmed: true, error: 'No USDT transfer to the deposit address found in this transaction' };
  return { confirmed: true, amountUsd: Number(raw) / 10 ** cfg.decimals };
}

async function verifySolUsdt(txHash, address) {
  const cfg = ASSETS['USDT-SOL'];
  const tx = await rpcPost(cfg.rpc, 'getTransaction', [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'finalized' }]);
  if (!tx || !tx.meta) return { confirmed: false, retryable: true, error: 'Transaction not found on-chain yet' };
  if (tx.meta.err) return { confirmed: false, error: 'Transaction failed on-chain' };
  const keys = ((tx.transaction || {}).message || {}).accountKeys || [];
  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];
  let raw = 0n;
  for (const pb of post) {
    if (pb.mint !== SOL_USDT_MINT) continue;
    const acct = keys[pb.accountIndex] || {};
    const pubkey = String(acct.pubkey || '');
    if (String(pb.owner || '') !== address && pubkey !== address) continue;
    const before = pre.find((x) => x.accountIndex === pb.accountIndex && x.mint === SOL_USDT_MINT);
    const delta = BigInt((pb.uiTokenAmount && pb.uiTokenAmount.amount) || 0) - BigInt((before && before.uiTokenAmount && before.uiTokenAmount.amount) || 0);
    if (delta > 0n) raw += delta;
  }
  if (raw <= 0n) return { confirmed: true, error: 'No USDT transfer to the deposit address found in this transaction' };
  return { confirmed: true, amountUsd: Number(raw) / 10 ** cfg.decimals };
}

// Returns { ok: true, confirmed, amountUsd } when the chain check succeeded,
// { ok: false, confirmed, error } when the tx exists but fails checks (fraud signal),
// or { manual: true, error } when the network could not be reached (fall back to
// the operator's manual review instead of blocking the user).
async function verifyCryptoDeposit({ asset, txHash, address }) {
  const cfg = ASSETS[asset];
  if (!cfg) return { manual: true, error: 'Unknown asset' };
  if (!isValidAddress(asset, address)) return { ok: false, confirmed: false, error: 'Deposit address does not match this network' };
  try {
    const r = asset === 'USDT-SOL'
      ? await verifySolUsdt(txHash, address)
      : await verifyEvmUsdt(asset, txHash, address);
    if (r.error && !r.amountUsd) return { ok: false, confirmed: false, error: r.error, retryable: !!r.retryable };
    return { ok: true, confirmed: !!r.confirmed, amountUsd: r.amountUsd };
  } catch (e) {
    return { manual: true, error: String(e.message || e).slice(0, 140) };
  }
}

module.exports = { ASSETS, verifyCryptoDeposit, isValidAddress, isValidTxHash };
