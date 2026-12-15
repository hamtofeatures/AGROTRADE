// Relational model against a REAL Postgres. Skipped unless TEST_DATABASE_URL is set, e.g.
//   TEST_DATABASE_URL=postgresql://agro:agro@127.0.0.1/agrotest npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

const URL_ = process.env.TEST_DATABASE_URL;
const skip = !URL_ && 'set TEST_DATABASE_URL to run the Postgres tests';
if (URL_) {
  process.env.DATABASE_URL = URL_;
  process.env.AGRO_BACKUP_KEY = 'db-test-backup-key';
  process.env.AGRO_PRICE_OFFLINE = '1';
  process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-db-')), 'state.json');
}
const require = createRequire(import.meta.url);

test('relational tables: append-only audit + ledger, projections, encrypted DB backups', { skip }, async () => {
  const pg = require('pg');
  const admin = new pg.Pool({ connectionString: URL_, ssl: false });
  await admin.query('DROP VIEW IF EXISTS agrotrade_ledger_by_type, agrotrade_flows_by_status, agrotrade_balance_summary');
  await admin.query('DROP TABLE IF EXISTS agrotrade_audit, agrotrade_ledger, agrotrade_users, agrotrade_deposits, agrotrade_withdrawals, agrotrade_backups, agrotrade_state CASCADE');

  const { Engine } = require('../src/engine.js');
  const dbmodel = require('../src/dbmodel.js');
  const eng = new Engine();
  const quiet = console.log; console.log = () => {};
  await eng.initStorage();
  console.log = quiet;
  assert.equal(eng.storage, 'postgres');
  assert.equal(eng._relOk, true, 'relational schema is available');

  // a user with money, a ledger entry, an audit entry, a pending deposit
  const u = { id: 'usr_test1', username: 'alice', role: 'user', balance: 125000.5, lockedMargin: 2000, kycLevel: 1, country: 'UG', currency: 'UGX', createdAt: Date.now(), txs: [],
    phraseHashes: ['SECRET-HASH-MUST-NOT-LEAK'], salt: 'SECRET-SALT' };
  eng.state.users[u.id] = u;
  eng.state.deposits.unshift({ id: 'dep_1', userId: u.id, username: 'alice', method: 'crypto', asset: 'USDT-BEP20', amountUsd: 10, amount: 37000, txHash: '0xabc', status: 'pending', createdAt: Date.now() });
  eng.logTx(u, 'deposit', 37000, 'test deposit', { id: 'dep_1' });
  eng.audit('test_action', 'alice', 'hello');
  eng._projAt = 0;
  await eng._relFlush();

  const q = (sql, args) => admin.query(sql, args).then((r) => r.rows);
  assert.equal((await q('SELECT * FROM agrotrade_audit WHERE action = $1', ['test_action'])).length, 1);
  const led = await q('SELECT * FROM agrotrade_ledger WHERE user_id = $1', [u.id]);
  assert.equal(led.length, 1); assert.equal(Number(led[0].amount_ugx), 37000);
  const urow = (await q('SELECT * FROM agrotrade_users WHERE id = $1', [u.id]))[0];
  assert.equal(Number(urow.balance_ugx), 125000.5);
  assert.ok(!JSON.stringify(urow).includes('SECRET'), 'credentials are never projected');
  assert.equal((await q('SELECT * FROM agrotrade_deposits WHERE id = $1', ['dep_1']))[0].status, 'pending');
  assert.equal(Number((await q('SELECT user_balances_ugx FROM agrotrade_balance_summary'))[0].user_balances_ugx), 125000.5);

  // idempotent: replaying the same rows changes nothing
  await dbmodel.appendLedger(eng.db, [{ ...eng.state.users[u.id].txs[0], userId: u.id }]);
  assert.equal((await q('SELECT count(*)::int AS n FROM agrotrade_ledger'))[0].n, 1);

  // the chain stored in the database verifies with the standalone tool
  const { spawnSync } = await import('node:child_process');
  const v = spawnSync(process.execPath, [join(dirname(new URL(import.meta.url).pathname), 'verify-audit.mjs'), '--db'], { encoding: 'utf8', env: process.env });
  assert.equal(v.status, 0, v.stderr || v.stdout);

  // append-only: the application database user cannot rewrite history
  for (const sql of ["UPDATE agrotrade_audit SET actor = 'mallory'", 'DELETE FROM agrotrade_audit', 'TRUNCATE agrotrade_audit',
    'UPDATE agrotrade_ledger SET amount_ugx = 1', 'DELETE FROM agrotrade_ledger', 'TRUNCATE agrotrade_ledger']) {
    await assert.rejects(() => admin.query(sql), /append-only/, sql);
  }

  // state backup in the database is encrypted, and restorable with the key
  await admin.query('DELETE FROM agrotrade_backups'); // today's boot snapshot already exists; force a fresh one
  eng._dbBackupDay = null;
  await eng.persistDb();
  const b = (await q('SELECT * FROM agrotrade_backups'))[0];
  assert.equal(b.data, null, 'no readable copy of the state');
  assert.ok(Buffer.isBuffer(b.enc) && !b.enc.toString('latin1').includes('alice'), 'ciphertext does not contain user names');
  const restored = JSON.parse(dbmodel.decryptBackup('db-test-backup-key', b.enc).toString());
  assert.equal(restored.users[u.id].username, 'alice');
  assert.throws(() => dbmodel.decryptBackup('wrong-key', b.enc), 'wrong key fails (GCM tag)');

  // restart: state reloads from the database and the backfill does not duplicate rows
  eng.stop();
  await new Promise((r) => setTimeout(r, 200));
  const eng2 = new Engine();
  console.log = () => {};
  await eng2.initStorage();
  console.log = quiet;
  assert.equal(eng2.storage, 'postgres', 'second engine connected to the database (lock was released)');
  assert.equal(eng2.state.users[u.id].username, 'alice');
  assert.equal((await q('SELECT count(*)::int AS n FROM agrotrade_audit WHERE action = $1', ['test_action']))[0].n, 1);
  eng2.stop();
  await new Promise((r) => setTimeout(r, 200));
  await admin.end();
});
