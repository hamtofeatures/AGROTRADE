// AGROTRADE native wallets (EVM: BNB Chain and X Layer).
//
// Trust boundaries — read before changing anything:
//   * Deposit addresses are derived from an xpub. The server can watch them and can
//     NOT spend from them. The seed lives offline with the operator.
//   * The HOT wallet key (AGRO_HOT_EVM_KEY) is the only spending key on the server.
//     It should hold a small float; every payout is capped, logged and approval-gated
//     by the engine. Treat that key like cash in a till.
//   * Nothing in this file touches balances. It only talks to chains and returns facts;
//     the engine decides what to credit or pay.
'use strict';
const evm = require('./evm');
const { loadXpub, deriveEvmAddress } = require('./hdkey');

// Which networks the operator switched on: AGRO_WALLET_NETWORKS, e.g. "BEP20,XLAYER,ERC20,POLYGON".
// Default is the two networks that were live first. Every network is verified on-chain
// (see verify()) before it is offered to users.
const NETWORK_NAMES = { BEP20: 'USDT-BEP20', XLAYER: 'USDT-XLAYER', ERC20: 'USDT-ERC20', POLYGON: 'USDT-POLYGON', ARBITRUM: 'USDT-ARBITRUM', OPTIMISM: 'USDT-OPTIMISM', AVALANCHE: 'USDT-AVALANCHE', BNB: 'BNB-BEP20' };
function enabledNetworks(env = process.env) {
  const raw = String(env.AGRO_WALLET_NETWORKS || 'BEP20,XLAYER,BNB').toUpperCase().split(/[\s,]+/).filter(Boolean);
  return raw.map((n) => NETWORK_NAMES[n]).filter(Boolean);
}

function defaultChains(env = process.env) {
  const A = require('../chaincheck').ASSETS;
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  const out = {};
  for (const asset of enabledNetworks(env)) {
    const a = A[asset];
    if (!a || !a.chainId) continue;
    const k = a.key, nm = asset.replace('USDT-', '');         // both AGRO_BSC_* and AGRO_BEP20_* spellings work
    const pick = (suffix) => env[`AGRO_${k}_${suffix}`] || env[`AGRO_${nm}_${suffix}`];
    out[asset] = {
      chainId: num(pick('CHAIN_ID'), a.chainId), rpc: a.rpc, decimals: a.decimals, contracts: a.contracts,
      payContract: pick('PAY_TOKEN') || a.contracts[0], confirmations: num(pick('CONFIRMATIONS'), a.confirmations),
      nativeSymbol: a.nativeSymbol, maxGas: a.maxGas, label: a.network, short: a.short,
      native: !!a.native,
    };
  }
  return out;
}

class NativeWallet {
  constructor({ chains, xpub, hotKey, requireVerify = false } = {}) {
    this.chains = chains || defaultChains();
    this.requireVerify = requireVerify;      // production: a network is offered only after verify() passes
    this.status = {};
    this.xpub = xpub ? loadXpub(xpub) : null;               // throws if it is an xprv
    this._hotKey = null;
    this.hotAddress = null;
    if (hotKey) {
      const k = String(hotKey).trim();
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(k)) throw new Error('AGRO_HOT_EVM_KEY must be 32 bytes of hex');
      this._hotKey = evm.fromHex(k);
      this.hotAddress = evm.addressFromPrivateKey(this._hotKey);
    }
  }
  static fromEnv(env = process.env) {
    if (!env.AGRO_EVM_XPUB && !env.AGRO_HOT_EVM_KEY) return null;
    return new NativeWallet({ xpub: env.AGRO_EVM_XPUB, hotKey: env.AGRO_HOT_EVM_KEY, requireVerify: true });
  }

  get depositsEnabled() { return !!this.xpub; }
  get payoutsEnabled() { return !!this._hotKey; }
  assets() { return Object.keys(this.chains).filter((a) => !this.requireVerify || (this.status[a] && this.status[a].ok)); }
  supports(asset) { return this.assets().includes(asset); }
  networkList() {
    return Object.entries(this.chains).map(([asset, c]) => ({
      asset, label: c.label || asset, short: c.short || asset, confirmations: c.confirmations, nativeSymbol: c.nativeSymbol,
      ok: !this.requireVerify || !!(this.status[asset] && this.status[asset].ok), error: (this.status[asset] && this.status[asset].error) || null,
    }));
  }

  // Confirms each configured network is what we think it is BEFORE money is routed through it:
  // the RPC must report the expected chain id, and the token contract must have the expected
  // decimals and a USD-like symbol. A wrong contract or RPC therefore disables that network
  // (with a visible reason) instead of silently missing deposits or paying a wrong token.
  async verify(only) {
    const decodeStr = (hex) => {
      const h = String(hex).replace(/^0x/, '');
      if (h.length === 64) return Buffer.from(h, 'hex').toString('utf8').replace(/\0+$/, '');          // bytes32 symbol
      const len = parseInt(h.slice(64, 128), 16);
      return Buffer.from(h.slice(128, 128 + len * 2), 'hex').toString('utf8');
    };
    for (const [asset, c] of Object.entries(this.chains)) {
      if (only && only !== asset) continue;
      try {
        const cid = evm.hexToNum(await evm.rpc(c.rpc, 'eth_chainId'));
        if (cid !== c.chainId) throw Object.assign(new Error(`RPC is chain ${cid}, expected ${c.chainId}`), { permanent: true });
        for (const token of (c.native || (!c.contracts.length && !c.payContract) ? [] : new Set([c.payContract, ...c.contracts]))) {
          const dec = evm.hexToNum(await evm.rpc(c.rpc, 'eth_call', [{ to: token, data: '0x313ce567' }, 'latest']));
          if (dec !== c.decimals) throw Object.assign(new Error(`token ${token.slice(0, 10)}\u2026 has ${dec} decimals, expected ${c.decimals}`), { permanent: true });
          const sym = decodeStr(await evm.rpc(c.rpc, 'eth_call', [{ to: token, data: '0x95d89b41' }, 'latest']));
          if (!/usd/i.test(sym)) throw Object.assign(new Error(`token ${token.slice(0, 10)}\u2026 symbol "${sym}" is not a USD stablecoin`), { permanent: true });
        }
        this.status[asset] = { ok: true, at: Date.now() };
      } catch (e) {
        this.status[asset] = { ok: false, error: String(e.message).slice(0, 120), permanent: !!e.permanent, at: Date.now() };
      }
    }
    return this.status;
  }

  depositAddress(index) {
    if (!this.xpub) throw new Error('deposit addresses are not configured');
    return deriveEvmAddress(this.xpub, index);
  }

  // ----- deposits -----
  // Scans confirmed blocks [fromBlock, ...] for USDT transfers INTO any of `addresses`.
  // Returns the transfers found and the next block to scan. fromBlock == null means
  // "first run": start from the current safe head (history before activation is ignored).
  async scanDeposits(asset, fromBlock, addresses, maxRange = 1000) {
    const c = this.chains[asset];
    if (!c) throw new Error('unsupported asset');
    if (c.native) return this.scanNativeDeposits(asset, fromBlock, addresses, maxRange);
    const latest = evm.hexToNum(await evm.rpc(c.rpc, 'eth_blockNumber'));
    const safe = latest - c.confirmations;
    if (fromBlock == null) return { next: Math.max(0, safe + 1), transfers: [], latest, safe };
    if (fromBlock > safe || !addresses.length) return { next: Math.max(fromBlock, Math.min(safe + 1, fromBlock + maxRange)), transfers: [], latest, safe };
    const to = Math.min(safe, fromBlock + maxRange - 1);
    const transfers = [];
    for (let i = 0; i < addresses.length; i += 40) {
      const chunk = addresses.slice(i, i + 40).map((a) => '0x' + evm.pad32(a));
      const logs = await evm.rpc(c.rpc, 'eth_getLogs', [{
        fromBlock: '0x' + fromBlock.toString(16), toBlock: '0x' + to.toString(16),
        address: c.contracts, topics: [evm.TRANSFER_TOPIC, null, chunk],
      }], 25_000);
      for (const l of logs) {
        if (l.removed || !l.topics || l.topics.length < 3) continue;
        transfers.push({
          txHash: l.transactionHash, logIndex: evm.hexToNum(l.logIndex), blockNumber: evm.hexToNum(l.blockNumber),
          contract: l.address.toLowerCase(), from: '0x' + l.topics[1].slice(-40), to: ('0x' + l.topics[2].slice(-40)).toLowerCase(),
          units: BigInt(l.data), usd: evm.fromBaseUnitsToCents(BigInt(l.data), c.decimals),
        });
      }
    }
    return { next: to + 1, transfers, latest, safe };
  }

  // Native-token deposits (e.g. BNB sent to a personal deposit address). Plain value
  // transfers do not appear in ERC20 logs, so this walks confirmed blocks and picks the
  // transactions that move value INTO a watched address. `exclude` lists operator
  // addresses (the hot wallet) whose outflows must never be credited as user deposits.
  // Blocks are capped per scan: fetching full blocks is far heavier than a getLogs call.
  async scanNativeDeposits(asset, fromBlock, addresses, maxRange = 200, exclude = []) {
    const c = this.chains[asset];
    if (!c || !c.native) throw new Error('unsupported native asset');
    const latest = evm.hexToNum(await evm.rpc(c.rpc, 'eth_blockNumber'));
    const safe = latest - c.confirmations;
    if (fromBlock == null) return { next: Math.max(0, safe + 1), transfers: [], latest, safe };
    if (fromBlock > safe || !addresses.length) return { next: Math.max(fromBlock, Math.min(safe + 1, fromBlock + maxRange)), transfers: [], latest, safe };
    const to = Math.min(safe, fromBlock + Math.max(1, Math.min(maxRange, 200)) - 1);
    const want = new Set(addresses.map((a) => a.toLowerCase()));
    const excl = new Set((exclude || []).filter(Boolean).map((a) => String(a).toLowerCase()));
    const transfers = [];
    for (let b = fromBlock; b <= to; b++) {
      const blk = await evm.rpc(c.rpc, 'eth_getBlockByNumber', ['0x' + b.toString(16), true], 25_000);
      if (!blk || !Array.isArray(blk.transactions)) continue;
      for (const tx of blk.transactions) {
        if (!tx || !tx.to || !tx.value || tx.value === '0x0') continue;
        const toA = String(tx.to).toLowerCase(), fromA = String(tx.from || '').toLowerCase();
        if (!want.has(toA) || excl.has(fromA)) continue;
        const units = BigInt(tx.value);
        if (units <= 0n) continue;
        transfers.push({
          txHash: tx.hash, logIndex: Number.parseInt(tx.transactionIndex || '0x0', 16), blockNumber: evm.hexToNum(tx.blockNumber),
          from: fromA, to: toA, units, native: true,
        });
      }
    }
    return { next: to + 1, transfers, latest, safe };
  }

  // ----- payouts -----
  async hotBalances(asset) {
    const c = this.chains[asset];
    if (!c || !this.hotAddress) throw new Error('hot wallet not configured');
    const [tok, nat] = await Promise.all([
      evm.rpc(c.rpc, 'eth_call', [{ to: c.payContract, data: evm.erc20BalanceData(this.hotAddress) }, 'latest']),
      evm.rpc(c.rpc, 'eth_getBalance', [this.hotAddress, 'latest']),
    ]);
    return { tokenUnits: BigInt(tok), nativeWei: BigInt(nat), tokenUsd: evm.fromBaseUnitsToCents(BigInt(tok), c.decimals), nativeSymbol: c.nativeSymbol };
  }

  // Builds and signs a transfer WITHOUT broadcasting, so the caller can persist it first
  // (write-ahead) and a crash between signing and sending can never double-pay.
  async preparePayout(asset, to, amountUsd, minNonce = 0) {
    const c = this.chains[asset];
    if (!c) throw new Error('unsupported asset');
    if (!this._hotKey) throw new Error('hot wallet not configured');
    if (!evm.isAddress(to)) throw new Error('invalid destination address');
    const units = evm.toBaseUnits(Number(amountUsd).toFixed(2), c.decimals);
    if (units <= 0n) throw new Error('amount must be positive');
    const [nonceHex, gasPriceHex, bal] = await Promise.all([
      evm.rpc(c.rpc, 'eth_getTransactionCount', [this.hotAddress, 'pending']),
      evm.rpc(c.rpc, 'eth_gasPrice', []),
      this.hotBalances(asset),
    ]);
    if (bal.tokenUnits < units) throw new Error(`Hot wallet token balance too low ($${bal.tokenUsd.toFixed(2)} available)`);
    const gasPrice = (BigInt(gasPriceHex) * 120n) / 100n;
    const data = evm.erc20TransferData(to, units);
    let gasLimit;
    try {
      const est = await evm.rpc(c.rpc, 'eth_estimateGas', [{ from: this.hotAddress, to: c.payContract, data }]);
      gasLimit = (BigInt(est) * 130n) / 100n;
    } catch (e) {
      throw new Error(`Transfer would fail on-chain (${String(e.message).slice(0, 80)})`);
    }
    if (gasLimit > BigInt(c.maxGas)) throw new Error('Gas estimate is abnormally high — refusing to send');
    if (bal.nativeWei < gasLimit * gasPrice) throw new Error(`Hot wallet is out of ${c.nativeSymbol} for gas`);
    const nonce = Math.max(Number(minNonce) || 0, evm.hexToNum(nonceHex));
    const signed = evm.signLegacyTx({ chainId: c.chainId, nonce, gasPrice, gasLimit, to: c.payContract, value: 0, data }, this._hotKey);
    return { ...signed, nonce, gasPrice: gasPrice.toString(), gasLimit: Number(gasLimit), units: units.toString(), to, contract: c.payContract, from: this.hotAddress };
  }

  async broadcast(asset, raw, expectedHash) {
    const c = this.chains[asset];
    try {
      const h = await evm.rpc(c.rpc, 'eth_sendRawTransaction', [raw]);
      if (expectedHash && String(h).toLowerCase() !== expectedHash.toLowerCase()) throw new Error('node returned an unexpected transaction hash');
      return { ok: true, hash: h };
    } catch (e) {
      // Re-broadcasting a transaction the network already has is not an error.
      if (/already known|known transaction|already imported|nonce too low|already exists/i.test(e.message)) return { ok: true, hash: expectedHash, duplicate: true };
      return { ok: false, error: e.message };
    }
  }

  // Crash-recovery rebroadcast. Never sends a transaction the network already knows:
  // the chain is asked about the hash first, so the same payout cannot execute twice
  // regardless of how a particular node treats duplicates.
  async broadcastIfAbsent(asset, raw, hash) {
    const st = await this.txStatus(asset, hash);
    if (st.state !== 'unknown') return { ok: true, hash, duplicate: true, state: st.state };
    return this.broadcast(asset, raw, hash);
  }

  // pending | confirming | confirmed | failed | unknown
  async txStatus(asset, hash) {
    const c = this.chains[asset];
    const r = await evm.rpc(c.rpc, 'eth_getTransactionReceipt', [hash]);
    if (!r) {
      const t = await evm.rpc(c.rpc, 'eth_getTransactionByHash', [hash]);
      return { state: t ? 'pending' : 'unknown', confirmations: 0 };
    }
    if (r.status !== '0x1') return { state: 'failed', confirmations: 0, blockNumber: evm.hexToNum(r.blockNumber) };
    const latest = evm.hexToNum(await evm.rpc(c.rpc, 'eth_blockNumber'));
    const bn = evm.hexToNum(r.blockNumber);
    const confirmations = latest - bn + 1;
    return { state: confirmations >= c.confirmations ? 'confirmed' : 'confirming', confirmations, blockNumber: bn };
  }
}

module.exports = { NativeWallet, defaultChains, enabledNetworks, NETWORK_NAMES, evm };
