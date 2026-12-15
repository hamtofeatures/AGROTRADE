// EVM primitives for AGROTRADE's native wallets: RLP, legacy (EIP-155) transaction
// signing, ERC-20 transfer calldata, address derivation and a minimal JSON-RPC client.
// Cryptography comes from audited, dependency-free libraries (@noble/*, @scure/*);
// nothing here is hand-rolled except RLP and tx serialisation, and both are
// cross-checked byte-for-byte against `ethers` in scripts/wallet.test.mjs.
'use strict';
const { secp256k1 } = require('@noble/curves/secp256k1');
const { keccak_256 } = require('@noble/hashes/sha3');
const { bytesToHex, hexToBytes, concatBytes } = require('@noble/hashes/utils');

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ERC20_TRANSFER_SELECTOR = 'a9059cbb';
const ERC20_BALANCE_SELECTOR = '70a08231';

const toHex = (u8) => '0x' + bytesToHex(u8);
function fromHex(s) {
  let h = String(s).replace(/^0x/i, '');
  if (h.length % 2) h = '0' + h;
  return hexToBytes(h);
}
function intToBytes(n) {
  n = BigInt(n);
  if (n < 0n) throw new Error('negative integer');
  if (n === 0n) return new Uint8Array(0);
  return fromHex(n.toString(16));
}

// ---------- RLP ----------
function lenPrefix(len, offset) {
  if (len < 56) return Uint8Array.of(offset + len);
  const l = intToBytes(len);
  return concatBytes(Uint8Array.of(offset + 55 + l.length), l);
}
function rlp(x) {
  if (x instanceof Uint8Array) {
    if (x.length === 1 && x[0] < 0x80) return x;
    return concatBytes(lenPrefix(x.length, 0x80), x);
  }
  if (Array.isArray(x)) {
    const body = concatBytes(...x.map(rlp));
    return concatBytes(lenPrefix(body.length, 0xc0), body);
  }
  throw new Error('rlp: unsupported type');
}

// ---------- addresses ----------
function addressFromPublicKey(pub) {
  // accepts compressed (33) or uncompressed (65) secp256k1 public keys
  const raw = secp256k1.ProjectivePoint.fromHex(pub).toRawBytes(false);
  return toChecksumAddress(toHex(keccak_256(raw.slice(1)).slice(-20)));
}
function addressFromPrivateKey(priv) {
  return addressFromPublicKey(secp256k1.getPublicKey(typeof priv === 'string' ? fromHex(priv) : priv, false));
}
function toChecksumAddress(addr) {
  const a = String(addr).toLowerCase().replace(/^0x/, '');
  const h = bytesToHex(keccak_256(new TextEncoder().encode(a)));
  let out = '0x';
  for (let i = 0; i < 40; i++) out += parseInt(h[i], 16) >= 8 ? a[i].toUpperCase() : a[i];
  return out;
}
const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ''));

// ---------- amounts (no floating point on token amounts) ----------
// "12.34" (string or number, at most 6 decimals) -> base units as BigInt
function toBaseUnits(amount, decimals) {
  const s = (typeof amount === 'number' ? amount.toFixed(6) : String(amount)).trim();
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error('invalid amount');
  const [i, f = ''] = s.split('.');
  const micro = BigInt(i + f.padEnd(6, '0'));            // 6-decimal fixed point
  if (decimals >= 6) return micro * 10n ** BigInt(decimals - 6);
  return micro / 10n ** BigInt(6 - decimals);
}
// base units -> number of USD, rounded DOWN to cents
function fromBaseUnitsToCents(units, decimals) {
  const u = BigInt(units);
  const perCent = 10n ** BigInt(Math.max(0, decimals - 2));
  return Number(u / perCent) / 100;
}

// ---------- ERC-20 ----------
const pad32 = (hex) => hex.replace(/^0x/, '').toLowerCase().padStart(64, '0');
function erc20TransferData(to, units) {
  return '0x' + ERC20_TRANSFER_SELECTOR + pad32(to) + BigInt(units).toString(16).padStart(64, '0');
}
const erc20BalanceData = (owner) => '0x' + ERC20_BALANCE_SELECTOR + pad32(owner);

// ---------- legacy EIP-155 transaction ----------
function signLegacyTx(tx, privateKey) {
  const priv = typeof privateKey === 'string' ? fromHex(privateKey) : privateKey;
  const chainId = BigInt(tx.chainId);
  const fields = [intToBytes(tx.nonce), intToBytes(tx.gasPrice), intToBytes(tx.gasLimit), fromHex(tx.to), intToBytes(tx.value || 0), fromHex(tx.data || '0x')];
  const sighash = keccak_256(rlp([...fields, intToBytes(chainId), new Uint8Array(0), new Uint8Array(0)]));
  const sig = secp256k1.sign(sighash, priv, { lowS: true });
  const v = BigInt(sig.recovery) + chainId * 2n + 35n;
  const raw = rlp([...fields, intToBytes(v), intToBytes(sig.r), intToBytes(sig.s)]);
  return { raw: toHex(raw), hash: toHex(keccak_256(raw)) };
}

// ---------- JSON-RPC ----------
async function rpc(url, method, params = [], timeoutMs = 12_000) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`RPC HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) { const e = new Error(`RPC ${method}: ${j.error.message}`); e.rpcCode = j.error.code; throw e; }
  return j.result;
}
const hexToNum = (h) => Number(BigInt(h));

module.exports = {
  TRANSFER_TOPIC, rlp, toHex, fromHex, intToBytes, keccak256: (u8) => keccak_256(u8),
  addressFromPublicKey, addressFromPrivateKey, toChecksumAddress, isAddress,
  toBaseUnits, fromBaseUnitsToCents, erc20TransferData, erc20BalanceData, signLegacyTx, rpc, hexToNum, pad32,
};
