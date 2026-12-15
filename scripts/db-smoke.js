// Database storage smoke test. Runs the engine against an in-memory mock of the
// 'pg' Pool (same SQL surface the engine uses) and verifies the full lifecycle:
// empty DB -> seed -> save -> second engine loads the same state, plus the
// daily backup rotation. Run: node scripts/db-smoke.js
'use strict';

const Module = require('module');
const origRequire = Module.prototype.require;

const tables = { state: null, backups: {} };
let queries = 0;

class MockPool {
  constructor(opts) {
    if (!opts || !opts.connectionString) throw new Error('connectionString required');
    this.opts = opts;
    this.ended = false;
  }
  async query(sql, params) {
    if (this.ended) throw new Error('pool ended');
    queries += 1;
    sql = sql.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('CREATE TABLE')) return { rows: [] };
    if (sql.startsWith("SELECT data FROM agrotrade_state")) {
      return { rows: tables.state ? [{ data: tables.state }] : [] };
    }
    if (sql.startsWith('INSERT INTO agrotrade_state')) {
      tables.state = JSON.parse(params[0]);
      return { rows: [] };
    }
    if (sql.startsWith('INSERT INTO agrotrade_backups')) {
      if (!tables.backups[params[0]]) tables.backups[params[0]] = JSON.parse(params[1]);
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM agrotrade_backups')) return { rows: [] };
    if (sql.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ ok: true }] };
    if (sql.startsWith('SELECT pg_advisory_unlock')) return { rows: [{ ok: true }] };
    throw new Error('mock pool: unexpected sql: ' + sql.slice(0, 80));
  }
  async end() { this.ended = true; }
  async connect() {
    return { query: (sql, params) => this.query(sql, params), release: () => {} };
  }
}

Module.prototype.require = function (id) {
  if (id === 'pg') return { Pool: MockPool };
  return origRequire.apply(this, arguments);
};

process.env.DATABASE_URL = 'postgres://mock:mock@mock.invalid/neondb';
const { Engine } = require('../src/engine.js');

(async () => {
  const e1 = new Engine();
  await e1.start();
  if (e1.storage !== 'postgres') throw new Error('storage mode should be postgres, got ' + e1.storage);
  e1.state.users['usr_test1'] = { id: 'usr_test1', username: 'dbtrader', phraseHashes: ['x'], balance: 123456.78, positions: [], txs: [], createdAt: 1 };
  e1.state.dbSmokeMarker = 'round-trip-123';
  e1.save();
  await new Promise((r) => setTimeout(r, 1800)); // wait out the save debounce
  if (!tables.state || !tables.state.users['usr_test1']) throw new Error('state was not persisted to the database');
  if (tables.state.dbSmokeMarker !== 'round-trip-123') throw new Error('state not persisted to the database');
  await e1.stop();

  const e2 = new Engine();
  await e2.start();
  if (!e2.state.users['usr_test1'] || e2.state.users['usr_test1'].balance !== 123456.78) throw new Error('user did not survive the restart from the database');
  if (e2.state.dbSmokeMarker !== 'round-trip-123') throw new Error('state did not survive the restart from the database');
  if (!e2.state.markets['MAIZE-BEANS'].thetaSeedUgx) throw new Error('hardcoded seeds must be re-applied on DB load');
  await e2.stop();

  const days = Object.keys(tables.backups);
  if (days.length !== 1) throw new Error('expected exactly one daily backup, got ' + days.length);
  if (queries < 4) throw new Error('too few queries — persistence path not exercised');

  console.log(`DB SMOKE PASSED — state round-trips through the database (${queries} queries, ${days.length} daily backup)`);
  process.exit(0);
})().catch((e) => { console.error('DB SMOKE FAILED:', e.message); process.exit(1); });
