// Native wallet primitives, cross-checked byte-for-byte against `ethers`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { ethers } from 'ethers';
const require = createRequire(import.meta.url);
const evm = require('../../src/wallet/evm.js');
const { loadXpub, deriveEvmAddress } = require('../../src/wallet/hdkey.js');

const PRIV = '0x' + '4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';

test('address from private key matches ethers', () => {
  assert.equal(evm.addressFromPrivateKey(PRIV), new ethers.Wallet(PRIV).address);
  assert.equal(evm.addressFromPrivateKey('0x' + '11'.repeat(32)), new ethers.Wallet('0x' + '11'.repeat(32)).address);
});

test('legacy EIP-155 transaction serialisation and signature match ethers', async () => {
  const to = '0x55d398326f99059fF775485246999027B3197955';
  const data = evm.erc20TransferData('0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A', 12_345_678_000_000_000_000n);
  for (const chainId of [56, 196, 1337]) {
    for (const nonce of [0, 1, 255, 70000]) {
      const mine = evm.signLegacyTx({ chainId, nonce, gasPrice: 3_000_000_000n, gasLimit: 65_000, to, value: 0, data }, PRIV);
      const w = new ethers.Wallet(PRIV);
      const tx = ethers.Transaction.from({ type: 0, chainId, nonce, gasPrice: 3_000_000_000n, gasLimit: 65_000, to, value: 0, data });
      tx.signature = w.signingKey.sign(tx.unsignedHash);
      assert.equal(mine.raw, tx.serialized, `raw tx chain ${chainId} nonce ${nonce}`);
      assert.equal(mine.hash, tx.hash, 'tx hash');
      assert.equal(ethers.Transaction.from(mine.raw).from, w.address, 'recovers to the signer');
    }
  }
});

test('xpub-derived deposit addresses equal the HD wallet addresses (and the server cannot hold a private key)', () => {
  const mnemonic = 'test test test test test test test test test test test junk';
  const account = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0");
  const xpub = account.neuter().extendedKey;
  const key = loadXpub(xpub);
  for (const i of [0, 1, 2, 17, 1000, 123456]) assert.equal(deriveEvmAddress(key, i), account.deriveChild(i).address, `index ${i}`);
  assert.throws(() => loadXpub(account.extendedKey), /private key/i, 'an xprv must be refused');
  assert.throws(() => deriveEvmAddress(key, -1));
});

test('token amounts are exact (no floating point)', () => {
  assert.equal(evm.toBaseUnits('12.34', 18), 12_340_000_000_000_000_000n);
  assert.equal(evm.toBaseUnits(0.1, 6), 100_000n);
  assert.equal(evm.toBaseUnits('5', 6), 5_000_000n);
  assert.equal(evm.toBaseUnits('0.000001', 18), 1_000_000_000_000n);
  assert.throws(() => evm.toBaseUnits('1e3', 6));
  assert.throws(() => evm.toBaseUnits('-1', 6));
  assert.equal(evm.fromBaseUnitsToCents(12_349_999_999_999_999_999n, 18), 12.34, 'rounds down to cents');
  assert.equal(evm.fromBaseUnitsToCents(7_999_999n, 6), 7.99);
});

test('checksum addresses match ethers', () => {
  for (const a of ['0x55d398326f99059ff775485246999027b3197955', '0x1e4a5963abfd975d8c9021ce480b42188849d41d', '0x' + 'ab'.repeat(20)]) {
    assert.equal(evm.toChecksumAddress(a), ethers.getAddress(a));
  }
});
