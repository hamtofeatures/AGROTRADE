// Migration of data/state.json into Postgres against a REAL database. Skipped unless
// TEST_DATABASE_URL is set, e.g.  TEST_DATABASE_URL=postgresql://agro:agro@127.0.0.1/agrotest npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

const URL_ = process.env.TEST_DATABASE_URL;
const skip = !URL_ && 'set TEST_DATABASE_URL to run the Postgres tests';
if (URL_) {
  process.env.DATABASE_URL = URL_;
  process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-mig-')), 'state.json');
}

// Dedicated database: node --test runs files in parallel, and the other Postgres
// tests drop the shared tables — the migration tests must not race them.
let MIGRATE_URL = URL_;
if (URL_) {
  const pg = require('pg');
  const u = new URL(URL_);
  u.pathname = '/postgres';
  const admin = new pg.Pool({ connectionString: u.toString(), ssl: /sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(URL_) ? false : { rejectUnauthorized: false } });
  const name = 'agrotest_migrate';
  await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
  await admin.query(`CREATE DATABASE ${name}`).catch((e) => { if (!/already exists/.test(e.message)) throw e; });
  await admin.end();
  MIGRATE_URL = new URL(URL_); MIGRATE_URL.pathname = `/${name}`; MIGRATE_URL = MIGRATE_URL.toString();
}

// Dynamic import: require() of an ESM module throws ERR_REQUIRE_ESM on Node 18.
const { migrateStateToPostgres } = await import('../scripts/migrate-state-to-postgres.mjs');

const tmpFile = (state) => {
  const p = join(mkdtempSync(join(tmpdir(), 'agro-mig-')), 'state.json');
  writeFileSync(p, JSON.stringify(state));
  return p;
};

const goodState = () => ({
  users: {
    usr_1: { id: 'usr_1', username: 'alice', balance: 125000.5, lockedMargin: 2000, demo: false, phraseHashes: ['h'], salt: 's', createdAt: 1, txs: [{ seq: 1, type: 'deposit', amount: 125000.5, note: 'seed', t: 2 }], positions: [] },
    usr_demo: { id: 'usr_demo', username: 'demo', balance: 1000, demo: true, createdAt: 1, txs: [], positions: [] },
  },
  deposits: [{ id: 'dep_1', userId: 'usr_1', status: 'pending', method: 'crypto', asset: 'USDT-BEP20', amount: 37000, amountUsd: 10, createdAt: 3 }],
  withdrawals: [{ id: 'wd_1', userId: 'usr_1', status: 'pending', method: 'mobile_money', amount: 5000, feeUgx: 100, netUgx: 4900, createdAt: 4 }],
  auditLog: [{ seq: 1, t: 5, action: 'test', actor: 'alice', details: '', prev: '0'.repeat(64), h: 'a'.repeat(64) }],
  auditSeq: 1,
  markets: { 'MAIZE-BEANS': { lastUgxPrice: 100 } },
  txSeq: 2,
});

const log = () => {};

test('migrate-state-to-postgres: refuses the old PIN auth format', { skip }, async () => {
  const old = { users: { usr_old: { id: 'usr_old', username: 'old', balance: 1, pinHash: 'x' } } };
  await assert.rejects(
    () => migrateStateToPostgres({ url: MIGRATE_URL, file: tmpFile(old), log }),
    (e) => e.code === 'OLD_AUTH'
  );
});

test('migrate-state-to-postgres: migrates, backfills, verifies and is idempotent', { skip }, async () => {
  const pg = require('pg');
  const admin = new pg.Pool({ connectionString: MIGRATE_URL, ssl: false });
  await admin.query('DROP VIEW IF EXISTS agrotrade_ledger_by_type, agrotrade_flows_by_status, agrotrade_balance_summary');
  await admin.query('DROP TABLE IF EXISTS agrotrade_audit, agrotrade_ledger, agrotrade_users, agrotrade_deposits, agrotrade_withdrawals, agrotrade_backups, agrotrade_state CASCADE');

  const file = tmpFile(goodState());
  const r = await migrateStateToPostgres({ url: MIGRATE_URL, file, log });
  assert.equal(r.status, 'migrated');
  assert.equal(r.summary.realUsers, 1);
  assert.equal(r.summary.demoUsers, 1);
  assert.equal(r.summary.totalRealBalanceUgx, 125000.5);
  assert.equal(r.summary.deposits, 1);
  assert.equal(r.summary.withdrawals, 1);

  const q = (sql) => admin.query(sql).then((x) => x.rows);
  const row = (await q("SELECT data FROM agrotrade_state WHERE id = 'main'"))[0];
  assert.deepEqual(row.data, goodState());
  assert.equal(Number((await q("SELECT balance_ugx FROM agrotrade_users WHERE id = 'usr_1'"))[0].balance_ugx), 125000.5);
  assert.equal((await q("SELECT * FROM agrotrade_deposits WHERE id = 'dep_1'")).length, 1);
  assert.equal((await q("SELECT * FROM agrotrade_withdrawals WHERE id = 'wd_1'")).length, 1);
  assert.equal((await q("SELECT * FROM agrotrade_audit WHERE action = 'test'")).length, 1);
  assert.equal(Number((await q("SELECT amount_ugx FROM agrotrade_ledger WHERE user_id = 'usr_1'"))[0].amount_ugx), 125000.5);

  const again = await migrateStateToPostgres({ url: MIGRATE_URL, file, log });
  assert.equal(again.status, 'already-migrated');

  await admin.end();
});

test('migrate-state-to-postgres: refuses to clobber a different DB state without --force, backs it up with --force', { skip }, async () => {
  const pg = require('pg');
  const admin = new pg.Pool({ connectionString: MIGRATE_URL, ssl: false });
  const changed = goodState();
  changed.users.usr_1.balance = 999;
  const changedFile = tmpFile(changed);

  await assert.rejects(
    () => migrateStateToPostgres({ url: MIGRATE_URL, file: changedFile, log }),
    (e) => e.code === 'EXISTS'
  );
  const still = (await admin.query("SELECT data FROM agrotrade_state WHERE id = 'main'")).rows[0];
  assert.equal(still.data.users.usr_1.balance, 125000.5, 'the database row must be untouched after a refusal');

  const r = await migrateStateToPostgres({ url: MIGRATE_URL, file: changedFile, force: true, log });
  assert.equal(r.status, 'migrated');
  const backups = (await admin.query("SELECT data FROM agrotrade_backups WHERE day LIKE 'pre-migration-%'")).rows;
  assert.equal(backups.length, 1, 'the previous DB state must be backed up before --force overwrites it');
  assert.equal(backups[0].data.users.usr_1.balance, 125000.5, 'the backup holds the pre-migration state');
  await admin.end();
});
