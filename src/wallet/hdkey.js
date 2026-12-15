// Per-user deposit addresses are derived from an EXTENDED PUBLIC KEY (xpub).
// The server never sees the seed or any private key that can spend a deposit
// address: it can only compute addresses and watch them. Sweeping deposits is an
// offline operator task (scripts/wallet-tool.mjs).
'use strict';
const { HDKey } = require('@scure/bip32');
const { addressFromPublicKey } = require('./evm');

// xpub of path m/44'/60'/0'/0 (the "external chain" of account 0)
function loadXpub(xpub) {
  const k = HDKey.fromExtendedKey(String(xpub).trim());
  if (k.privateKey) throw new Error('AGRO_EVM_XPUB contains a private key (xprv). Refusing to start: only the PUBLIC key (xpub) may be on the server.');
  return k;
}
function deriveEvmAddress(xpubKey, index) {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) throw new Error('bad wallet index');
  const child = xpubKey.deriveChild(index);
  return addressFromPublicKey(child.publicKey);
}
module.exports = { loadXpub, deriveEvmAddress };
