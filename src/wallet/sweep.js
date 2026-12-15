// Operator-side tooling (never imported by the server): derive keys from the seed and
// sweep USDT from users' deposit addresses into cold storage.
'use strict';
const { HDKey } = require('@scure/bip32');
const { mnemonicToSeedSync, validateMnemonic, generateMnemonic } = require('@scure/bip39');
const { wordlist } = require('@scure/bip39/wordlists/english');
const { secp256k1 } = require('@noble/curves/secp256k1');
const evm = require('./evm');

const ACCOUNT_PATH = "m/44'/60'/0'/0";

function seedFromMnemonic(mnemonic) {
  const m = String(mnemonic).trim().toLowerCase().replace(/\s+/g, ' ');
  if (!validateMnemonic(m, wordlist)) throw new Error('That is not a valid BIP-39 mnemonic (check spelling and word count)');
  return HDKey.fromMasterSeed(mnemonicToSeedSync(m));
}
function accountXpub(mnemonic) {
  return seedFromMnemonic(mnemonic).derive(ACCOUNT_PATH).publicExtendedKey;
}
function privateKeyAt(mnemonic, index) {
  const k = seedFromMnemonic(mnemonic).derive(`${ACCOUNT_PATH}/${index}`);
  return evm.toHex(k.privateKey);
}
function newMnemonic() { return generateMnemonic(wordlist, 256); }
function newHotKey() {
  const priv = evm.toHex(secp256k1.utils.randomPrivateKey());
  return { privateKey: priv, address: evm.addressFromPrivateKey(priv) };
}

async function waitForReceipt(cfg, hash, timeoutMs = 180_000) {
  const t0 = Date.now();
  for (;;) {
    const r = await evm.rpc(cfg.rpc, 'eth_getTransactionReceipt', [hash]);
    if (r) { if (r.status !== '0x1') throw new Error(`transaction ${hash} reverted`); return r; }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${hash}`);
    await new Promise((res) => setTimeout(res, 1500));
  }
}
async function send(cfg, priv, to, data, value, gasLimit, gasPrice) {
  const from = evm.addressFromPrivateKey(priv);
  const nonce = evm.hexToNum(await evm.rpc(cfg.rpc, 'eth_getTransactionCount', [from, 'pending']));
  const tx = evm.signLegacyTx({ chainId: cfg.chainId, nonce, gasPrice, gasLimit, to, value, data }, priv);
  await evm.rpc(cfg.rpc, 'eth_sendRawTransaction', [tx.raw]);
  await waitForReceipt(cfg, tx.hash);
  return tx.hash;
}

// Moves USDT from deposit addresses [from, to) into `cold`. dryRun (default) only reports.
async function sweepDeposits({ cfg, mnemonic, from = 0, to, cold, gasKey, minUsd = 5, dryRun = true, log = () => {} }) {
  if (!evm.isAddress(cold)) throw new Error('cold address is invalid');
  const master = seedFromMnemonic(mnemonic);
  const token = cfg.payContract || cfg.contracts[0];
  const gasPrice = (BigInt(await evm.rpc(cfg.rpc, 'eth_gasPrice', [])) * 120n) / 100n;
  const report = [];
  for (let i = from; i < to; i++) {
    const priv = evm.toHex(master.derive(`${ACCOUNT_PATH}/${i}`).privateKey);
    const addr = evm.addressFromPrivateKey(priv);
    const units = BigInt(await evm.rpc(cfg.rpc, 'eth_call', [{ to: token, data: evm.erc20BalanceData(addr) }, 'latest']));
    const usd = evm.fromBaseUnitsToCents(units, cfg.decimals);
    if (usd < minUsd) continue;
    const row = { index: i, address: addr, usd, swept: false };
    report.push(row);
    if (dryRun) continue;
    const data = evm.erc20TransferData(cold, units);
    const est = BigInt(await evm.rpc(cfg.rpc, 'eth_estimateGas', [{ from: addr, to: token, data }]).catch(() => '0x' + (100000).toString(16)));
    const gasLimit = (est * 130n) / 100n;
    const need = gasLimit * gasPrice;
    const have = BigInt(await evm.rpc(cfg.rpc, 'eth_getBalance', [addr, 'latest']));
    if (have < need) {
      if (!gasKey) throw new Error(`address #${i} has no gas and no --gas-key was given`);
      log(`#${i}: topping up ${cfg.nativeSymbol || 'native'} for gas`);
      await send(cfg, gasKey, addr, '0x', need - have + need / 10n, 21_000n, gasPrice);
    }
    log(`#${i}: sweeping $${usd} -> ${cold}`);
    row.tx = await send(cfg, priv, token, data, 0n, gasLimit, gasPrice);
    row.swept = true;
  }
  return report;
}

// Moves the native gas token (e.g. BNB accidentally sent to a deposit address)
// from addresses [from, to) into `cold`. Each address pays its own gas out of the
// balance being swept. dryRun (default) only reports.
async function sweepNative({ cfg, mnemonic, from = 0, to, cold, minNative = '0.001', dryRun = true, log = () => {} }) {
  if (!evm.isAddress(cold)) throw new Error('cold address is invalid');
  const master = seedFromMnemonic(mnemonic);
  const gasPrice = (BigInt(await evm.rpc(cfg.rpc, 'eth_gasPrice', [])) * 120n) / 100n;
  const gasLimit = 21_000n;
  const gas = gasLimit * gasPrice;
  const min = evm.toBaseUnits(minNative, 18);
  const report = [];
  for (let i = from; i < to; i++) {
    const priv = evm.toHex(master.derive(`${ACCOUNT_PATH}/${i}`).privateKey);
    const addr = evm.addressFromPrivateKey(priv);
    const balance = BigInt(await evm.rpc(cfg.rpc, 'eth_getBalance', [addr, 'latest']));
    if (balance <= gas) continue;
    const value = balance - gas;
    if (value < min) continue;
    const row = { index: i, address: addr, native: evm.fromBaseUnitsToCents(value, 18), swept: false };
    report.push(row);
    if (dryRun) continue;
    log(`#${i}: sweeping native ${cfg.nativeSymbol || ''} -> ${cold}`);
    row.tx = await send(cfg, priv, cold, '0x', value, gasLimit, gasPrice);
    row.swept = true;
  }
  return report;
}

module.exports = { ACCOUNT_PATH, seedFromMnemonic, accountXpub, privateKeyAt, newMnemonic, newHotKey, sweepDeposits, sweepNative };
