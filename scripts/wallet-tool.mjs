#!/usr/bin/env node
// AGROTRADE wallet tool. RUN THIS ON AN OFFLINE / TRUSTED MACHINE, never on the server.
//
//   node scripts/wallet-tool.mjs new                    create the master seed (24 words) + xpub + a hot key
//   node scripts/wallet-tool.mjs xpub                   print the xpub for a mnemonic read from stdin
//   node scripts/wallet-tool.mjs check <xpub> <index>   show the deposit address the SERVER will give user #index
//   node scripts/wallet-tool.mjs hotkey                 create a fresh hot-wallet key
//   node scripts/wallet-tool.mjs sweep --asset USDT-BEP20 --to <cold> [--from 0 --count 200 --min 5 --gas-key 0x.. --execute]
//        (mnemonic on stdin; dry run unless --execute; needs the chain RPC reachable)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const W = require('../src/wallet/sweep.js');
const { loadXpub, deriveEvmAddress } = require('../src/wallet/hdkey.js');
const { defaultChains } = require('../src/wallet/index.js');

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n, d) => { const i = rest.indexOf('--' + n); return i < 0 ? d : (rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : true); };
const stdin = () => readFileSync(0, 'utf8').trim();
const banner = (t) => console.log('\n' + '='.repeat(64) + '\n' + t + '\n' + '='.repeat(64));

if (cmd === 'new') {
  const mnemonic = W.newMnemonic();
  const hot = W.newHotKey();
  banner('1. MASTER SEED — write these 24 words on paper. Anyone with them can take ALL user deposits.\n   Never type them on the server, never store them digitally, keep 2 copies in 2 places.');
  console.log(mnemonic);
  banner('2. PUBLIC KEY for the server  →  set as AGRO_EVM_XPUB   (safe: it cannot spend)');
  console.log(W.accountXpub(mnemonic));
  const xk = loadXpub(W.accountXpub(mnemonic));
  console.log('\nFirst user addresses (the server should show you exactly these):');
  for (let i = 0; i < 3; i++) console.log(`  #${i}  ${deriveEvmAddress(xk, i)}`);
  banner('3. HOT WALLET — set as AGRO_HOT_EVM_KEY on the server. Fund it with a SMALL float only.\n   (BNB for gas on BNB Chain, OKB for gas on X Layer, and USDT to pay withdrawals.)');
  console.log('address     ' + hot.address + '\nprivate key ' + hot.privateKey);
  console.log('\nNext: keep the mnemonic OFFLINE. Put only the xpub and the hot key in the server environment.\n');
} else if (cmd === 'xpub') {
  console.log(W.accountXpub(stdin()));
} else if (cmd === 'hotkey') {
  const h = W.newHotKey();
  console.log('address     ' + h.address + '\nprivate key ' + h.privateKey);
} else if (cmd === 'check') {
  const [xpub, idx] = rest;
  console.log(deriveEvmAddress(loadXpub(xpub), Number(idx)));
} else if (cmd === 'sweep') {
  const asset = flag('asset', 'USDT-BEP20'), cold = flag('to'), from = Number(flag('from', 0)), count = Number(flag('count', 200));
  const cfg = defaultChains()[asset];
  if (!cfg) { console.error('unknown asset'); process.exit(2); }
  if (process.env.AGRO_SWEEP_RPC) cfg.rpc = process.env.AGRO_SWEEP_RPC;
  if (!cold || cold === true) { console.error('--to <cold address> is required'); process.exit(2); }
  const execute = flag('execute', false) === true;
  const rows = await W.sweepDeposits({ cfg, mnemonic: stdin(), from, to: from + count, cold, gasKey: flag('gas-key', undefined), minUsd: Number(flag('min', 5)), dryRun: !execute, log: console.log });
  console.table(rows);
  console.log(execute ? 'done.' : 'dry run only — add --execute to move funds.');
} else {
  console.error(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 11).join('\n').replace(/^\/\/ ?/gm, ''));
  process.exit(cmd ? 2 : 0);
}
