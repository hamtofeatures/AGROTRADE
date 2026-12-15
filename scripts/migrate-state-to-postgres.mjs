// One-shot migration of the local state file (data/state.json) into Postgres/Neon.
//
//   DATABASE_URL=postgresql://... node scripts/migrate-state-to-postgres.mjs --file data/state.json
//   DATABASE_URL=postgresql://... node scripts/migrate-state-to-postgres.mjs --file data/state.json --force
//
// What it does, in order:
//   1. reads and validates the state file (it refuses the old PIN auth format,
//      which the engine would silently drop and start fresh);
//   2. takes the same advisory lock the engine uses, so it refuses to run while
//      a live AGROTRADE instance could overwrite the row behind it;
//   3. if the database already holds a different state, it refuses unless
//      --force is given, and even then first copies the existing row into
//      agrotrade_backups as a safety copy;
//   4. writes the state into the agrotrade_state row exactly as the engine
//      would save it, inside one transaction;
//   5. backfills the relational tables (append-only audit + ledger, user and
//      money-queue projections) from the migrated state;
//   6. verifies by re-reading the row from the database and comparing it to
//      the file.
//
// The state file is never modified, moved or deleted. Archive it by hand only
// after the app has booted from the database and you verified the accounts.
'use strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);

const sameSsl = (url) => (/sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false });

function summarize(state) {
  const users = Object.values(state.users || {});
  const real = users.filter((u) => !u.demo);
  const balances = real.reduce((a, u) => a + (Number(u.balance) || 0), 0);
  const locked = real.reduce((a, u) => a + (Number(u.lockedMargin) || 0), 0);
  const txs = real.reduce((a, u) => a + ((u.txs && u.txs.length) || 0), 0);
  const positions = real.reduce((a, u) => a + ((u.positions && u.positions.length) || 0), 0);
  return {
    realUsers: real.length,
    demoUsers: users.length - real.length,
    totalRealBalanceUgx: Math.round(balances * 100) / 100,
    totalLockedMarginUgx: Math.round(locked * 100) / 100,
    transactions: txs,
    openPositions: positions,
    deposits: (state.deposits || []).length,
    withdrawals: (state.withdrawals || []).length,
    auditEntries: (state.auditLog || []).length,
    markets: Object.keys(state.markets || {}).length,
  };
}

async function readStateFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw Object.assign(new Error(`cannot read the state file ${path}: ${e.message}`), { code: 'FILE' });
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch (e) {
    throw Object.assign(new Error(`${path} is not valid JSON: ${e.message}`), { code: 'FILE' });
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw Object.assign(new Error(`${path} does not contain a state object`), { code: 'FILE' });
  }
  const users = Object.values(state.users || {});
  if (users.length && users.some((u) => !u.phraseHashes && !u.demo)) {
    throw Object.assign(
      new Error(
        `${path} uses the old PIN auth format — the engine would drop it and start with a fresh state. ` +
        'Migrate the accounts first (deploy the current code against the file, let the wallet/password migration run), then migrate to Postgres.'
      ),
      { code: 'OLD_AUTH' }
    );
  }
  return state;
}

async function migrateStateToPostgres({ url, file, force = false, log = console.log }) {
  if (!url) throw Object.assign(new Error('DATABASE_URL (or NEON_DATABASE_URL) is required'), { code: 'USAGE' });
  const pg = require('pg');
  const { SINGLETON_LOCK_ID } = require('../src/engine.js');
  const dbmodel = require('../src/dbmodel.js');
  const path = resolve(file || process.env.AGROTRADE_STATE || 'data/state.json');
  const state = await readStateFile(path);
  const before = summarize(state);
  log(`State file: ${path}`);
  log(`  ${before.realUsers} real users (UGX ${before.totalRealBalanceUgx}, ${before.totalLockedMarginUgx} locked), ${before.demoUsers} demo users`);
  log(`  ${before.transactions} transactions, ${before.openPositions} open positions, ${before.deposits} deposits, ${before.withdrawals} withdrawals, ${before.auditEntries} audit entries, ${before.markets} markets`);

  const client = new pg.Client({ connectionString: url, ssl: sameSsl(url), connectionTimeoutMillis: 15_000 });
  await client.connect();
  let lockHeld = false;
  let inTx = false;
  try {
    await client.query('CREATE TABLE IF NOT EXISTS agrotrade_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    await client.query('CREATE TABLE IF NOT EXISTS agrotrade_backups (day TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())');

    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [SINGLETON_LOCK_ID]);
    if (!lock.rows[0].ok) {
      throw Object.assign(
        new Error('an AGROTRADE instance is running against this database (it holds the singleton lock) — stop the app, migrate, then start it again'),
        { code: 'LOCKED' }
      );
    }
    lockHeld = true;

    const existing = await client.query("SELECT data FROM agrotrade_state WHERE id = 'main'");
    if (existing.rows.length) {
      const dbState = existing.rows[0].data;
      let identical = false;
      try { require('assert').deepStrictEqual(dbState, JSON.parse(JSON.stringify(state))); identical = true; } catch (_) { /* different */ }
      if (identical) {
        log('The database already holds exactly this state — nothing to migrate.');
        return { status: 'already-migrated', summary: before };
      }
      if (!force) {
        throw Object.assign(
          new Error(
            'the database already holds a different state (users: ' + Object.keys(dbState.users || {}).length +
            '). Refusing to overwrite it. Review it (scripts/restore-db-backup.mjs export) and pass --force to proceed; ' +
            'the current row is copied into agrotrade_backups first.'
          ),
          { code: 'EXISTS' }
        );
      }
      const day = 'pre-migration-' + new Date().toISOString().replace(/[:.]/g, '-');
      await client.query('INSERT INTO agrotrade_backups (day, data) VALUES ($1, $2::jsonb) ON CONFLICT (day) DO NOTHING', [day, JSON.stringify(dbState)]);
      log(`Existing database state copied to agrotrade_backups as "${day}".`);
    }

    inTx = true;
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO agrotrade_state (id, data, updated_at) VALUES ('main', $1::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [JSON.stringify(state)]
    );
    await client.query('COMMIT');
    inTx = false;
    log('State written to agrotrade_state ("main" row).');

    try {
      await dbmodel.ensureSchema(client);
      await dbmodel.backfill(client, state);
      await dbmodel.projectState(client, state);
      log('Relational tables backfilled (audit, ledger, user and money-queue projections).');
    } catch (e) {
      log(`Relational backfill failed (the state row is safe; the engine retries at boot): ${e.message}`);
    }

    const readBack = await client.query("SELECT data FROM agrotrade_state WHERE id = 'main'");
    require('assert').deepStrictEqual(readBack.rows[0].data, JSON.parse(JSON.stringify(state)));
    let rel = { users: null, audit: null, ledger: null };
    try {
      rel = {
        users: Number((await client.query('SELECT COUNT(*)::int AS n FROM agrotrade_users')).rows[0].n),
        audit: Number((await client.query('SELECT COUNT(*)::bigint AS n FROM agrotrade_audit')).rows[0].n),
        ledger: Number((await client.query('SELECT COUNT(*)::bigint AS n FROM agrotrade_ledger')).rows[0].n),
      };
    } catch (_) { /* relational tables optional */ }
    log('Verified: the database row matches the state file exactly.');
    log(`Relational rows: ${rel.users} users, ${rel.audit} audit entries, ${rel.ledger} ledger entries.`);
    return { status: 'migrated', summary: before, relational: rel };
  } catch (e) {
    if (inTx) { try { await client.query('ROLLBACK'); } catch (_) { /* connection gone */ } }
    throw e;
  } finally {
    if (lockHeld) { try { await client.query('SELECT pg_advisory_unlock($1)', [SINGLETON_LOCK_ID]); } catch (_) { /* closing */ } }
    try { await client.end(); } catch (_) { /* already closed */ }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const opts = { url: process.env.DATABASE_URL || process.env.NEON_DATABASE_URL, file: null, force: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--file') opts.file = args[++i];
    else if (args[i] === '--force') opts.force = true;
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log('usage: DATABASE_URL=... node scripts/migrate-state-to-postgres.mjs [--file data/state.json] [--force]');
      process.exit(0);
    } else {
      console.error(`unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }
  try {
    const r = await migrateStateToPostgres(opts);
    console.log('\nMigration complete. Next steps:');
    console.log('  1. Set DATABASE_URL on the host (Render: Environment) and deploy.');
    console.log('  2. Confirm the boot log: "[engine] state loaded from the database — users, balances and market history intact" and "Storage: database (DATABASE_URL)".');
    console.log('  3. Sign in and check the accounts and balances.');
    console.log('  4. Only then archive the original file, e.g.:  mv data/state.json data/state.json.pre-migration');
    console.log('     (keep it until you are satisfied — the database and the file mirror now hold the same state).');
    if (r.status === 'already-migrated') console.log('\nNote: the database already held this exact state; no write was needed.');
    process.exit(0);
  } catch (e) {
    console.error(`\nMIGRATION FAILED${e.code ? ` (${e.code})` : ''}: ${e.message}`);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('migrate-state-to-postgres.mjs');
if (invokedDirectly) main();

export { migrateStateToPostgres, summarize };
