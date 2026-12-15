// B5 infra hardening regression tests:
//  - no inline style attributes in served files (CSP is style-src 'self')
//  - audit entries mirror to the platform log and an optional off-box file
//  - daily state backups are AES-256-GCM encrypted when AGRO_BACKUP_KEY is set
// Run with: npm test   (node --test)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createHash, createDecipheriv } from 'node:crypto';

// Env must be set before the engine module loads (STATE_PATH / BACKUP_KEY are
// captured at require time). node --test runs each file in its own process,
// so these do not leak into the other test files.
const workDir = mkdtempSync(join(tmpdir(), 'agro-infra-'));
process.env.AGROTRADE_STATE = join(workDir, 'state.json');
process.env.AGRO_AUDIT_FILE = join(workDir, 'audit.jsonl');
process.env.AGRO_BACKUP_KEY = 'infra-test-backup-key';

const require = createRequire(import.meta.url);
const { Engine } = require('../src/engine.js');

const ROOT = join(dirname(new URL(import.meta.url).pathname), '..');

test('served files contain no inline style attributes (strict CSP: style-src self)', () => {
  const app = readFileSync(join(ROOT, 'public/app.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
  assert.equal((app.match(/style="/g) || []).length, 0, 'app.js must not emit style= attributes');
  assert.equal((html.match(/style="/g) || []).length, 0, 'index.html must not use style= attributes');

  const server = readFileSync(join(ROOT, 'src/server.js'), 'utf8');
  assert.ok(server.includes("style-src 'self';"), 'CSP must pin style-src to self');
  assert.ok(!server.includes('unsafe-inline'), 'CSP must not allow unsafe-inline');

  // Every generated utility class referenced by the markup must be defined.
  const css = readFileSync(join(ROOT, 'public/styles.css'), 'utf8');
  const used = new Set();
  for (const src of [app, html]) {
    for (const m of src.matchAll(/class="([^"]*)"/g)) {
      for (const c of m[1].split(/\s+/)) if (/^u\d+$/.test(c)) used.add(c);
    }
  }
  assert.ok(used.size > 50, 'expected the generated utilities to be in use');
  for (const c of used) assert.ok(css.includes(`.${c}.${c} {`), `missing utility ${c} in styles.css`);
});

test('audit entries mirror to the console log and to AGRO_AUDIT_FILE', () => {
  const e = new Engine();
  e.save = () => {};
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    e.audit('infra_test_action', 'tester', 'off-box mirror');
  } finally {
    console.log = orig;
  }
  assert.ok(lines.some((l) => l.includes('[audit]') && l.includes('infra_test_action')), 'console mirror missing');
  const raw = readFileSync(process.env.AGRO_AUDIT_FILE, 'utf8').trim().split('\n');
  const entry = JSON.parse(raw[raw.length - 1]);
  assert.equal(entry.action, 'infra_test_action');
  assert.equal(entry.actor, 'tester');
  assert.equal(entry.details, 'off-box mirror');
});

test('daily backups are AES-256-GCM encrypted when AGRO_BACKUP_KEY is set', () => {
  const e = new Engine();
  e.save = () => {};
  const state = { users: [{ id: 'u1', username: 'enc-backup-check' }] };
  writeFileSync(process.env.AGROTRADE_STATE, JSON.stringify(state));
  e.backupIfNeeded();

  const day = new Date().toISOString().slice(0, 10);
  const dir = join(dirname(process.env.AGROTRADE_STATE), 'backups');
  const target = join(dir, `state-${day}.json.enc`);
  assert.ok(existsSync(target), 'encrypted daily backup missing');
  assert.ok(!existsSync(join(dir, `state-${day}.json`)), 'no plaintext backup may exist when a key is set');

  const raw = readFileSync(target);
  assert.ok(!raw.toString('latin1').includes('enc-backup-check'), 'backup must not be readable plaintext');

  // Layout: 12-byte IV || ciphertext || 16-byte GCM auth tag.
  const key = createHash('sha256').update(process.env.AGRO_BACKUP_KEY).digest();
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const data = raw.subarray(12, raw.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  const plain = Buffer.concat([d.update(data), d.final()]).toString('utf8');
  assert.deepEqual(JSON.parse(plain), state, 'decrypted backup must match the state');
});

test('audit entries form a verifiable hash chain; edits and deletions are detected', async () => {
  const { spawnSync } = await import('node:child_process');
  const { readFileSync: rf, writeFileSync: wf } = await import('node:fs');
  const file = join(workDir, 'chain.jsonl');
  const eng = new Engine();
  eng.audit('t_one', 'alice', 'first');
  eng.audit('t_two', 'bob', 'second');
  eng.audit('t_three', 'carol', 'third');
  const mine = rf(process.env.AGRO_AUDIT_FILE, 'utf8').trim().split('\n').slice(-3);
  wf(file, mine.join('\n') + '\n');
  const run = () => spawnSync(process.execPath, [join(ROOT, 'scripts/verify-audit.mjs'), file], { encoding: 'utf8' });
  assert.equal(run().status, 0, 'intact chain verifies');
  // edit the middle entry
  const edited = mine.slice(); edited[1] = edited[1].replace('second', 'forged');
  wf(file, edited.join('\n') + '\n');
  assert.equal(run().status, 1, 'edited entry is detected');
  // delete the middle entry
  wf(file, [mine[0], mine[2]].join('\n') + '\n');
  assert.equal(run().status, 1, 'deleted entry is detected');
});

test('no wallet address is compiled into the server code', () => {
  const src = readFileSync(join(ROOT, 'src/engine.js'), 'utf8');
  assert.ok(!/0x[a-fA-F0-9]{40}/.test(src), 'no EVM address literals in engine.js');
  assert.ok(!/['"][1-9A-HJ-NP-Za-km-z]{43,44}['"]/.test(src), 'no Solana address literals in engine.js');
});
