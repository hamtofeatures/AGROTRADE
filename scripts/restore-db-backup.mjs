// List, export or restore the daily state backups stored in Postgres.
//   DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs list
//   DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs export 2026-12-09 restored-state.json
//   DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs restore 2026-12-09
//
// list / export never write to the live database. restore replaces the live
// agrotrade_state row with the chosen backup: stop the AGROTRADE service first
// (the command refuses to run while the app holds the singleton lock), and the
// current row is always copied into agrotrade_backups as "pre-restore-...".
'use strict';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const pg = require('pg');
const { decryptBackup } = require('../src/dbmodel.js');

const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(2); }
const [cmd, day, out] = process.argv.slice(2);
const ssl = /sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false };

function summarize(state) {
  const users = Object.values(state.users || {});
  const real = users.filter((u) => !u.demo);
  return {
    users: users.length,
    password: users.filter((u) => u.passwordHash).length,
    phrase: users.filter((u) => u.phraseHashes).length,
    demo: users.filter((u) => u.demo).length,
    realBalanceUgx: Math.round(real.reduce((a, u) => a + (Number(u.balance) || 0), 0) * 100) / 100,
    markets: Object.keys(state.markets || {}).length,
    auditEntries: (state.auditLog || []).length,
  };
}

const pool = new pg.Pool({ connectionString: url, ssl, max: 1 });
try {
  if (cmd === 'list') {
    const r = await pool.query('SELECT day, created_at, enc IS NOT NULL AS encrypted FROM agrotrade_backups ORDER BY day DESC');
    for (const row of r.rows) console.log(`${row.day}  ${row.encrypted ? 'encrypted' : 'PLAINTEXT'}  ${row.created_at.toISOString()}`);
  } else if (cmd === 'export' && day && out) {
    const r = await pool.query('SELECT data, enc FROM agrotrade_backups WHERE day = $1', [day]);
    if (!r.rows.length) { console.error(`no backup for ${day}`); process.exit(1); }
    let text;
    if (r.rows[0].enc) {
      if (!process.env.AGRO_BACKUP_KEY) { console.error('AGRO_BACKUP_KEY is required to decrypt this backup'); process.exit(2); }
      text = decryptBackup(process.env.AGRO_BACKUP_KEY, r.rows[0].enc).toString();
    } else text = JSON.stringify(r.rows[0].data);
    JSON.parse(text); // must be valid JSON
    writeFileSync(out, text, { mode: 0o600 });
    console.log(`wrote ${out} (${text.length} bytes, mode 0600)`);
  } else if (cmd === 'restore' && day) {
    const { SINGLETON_LOCK_ID } = require('../src/engine.js');
    const client = await pool.connect();
    let lockHeld = false;
    try {
      const lock = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [SINGLETON_LOCK_ID]);
      if (!lock.rows[0].ok) {
        throw new Error('an AGROTRADE instance is running against this database (it holds the singleton lock) — stop the service on Render, restore, then start it again');
      }
      lockHeld = true;

      const r = await client.query('SELECT data, enc FROM agrotrade_backups WHERE day = $1', [day]);
      if (!r.rows.length) { console.error(`no backup for ${day}`); process.exit(1); }
      let text;
      if (r.rows[0].enc) {
        if (!process.env.AGRO_BACKUP_KEY) { console.error('AGRO_BACKUP_KEY is required to decrypt this backup'); process.exit(2); }
        text = decryptBackup(process.env.AGRO_BACKUP_KEY, r.rows[0].enc).toString();
      } else text = JSON.stringify(r.rows[0].data);
      const state = JSON.parse(text);
      if (!state || typeof state !== 'object' || !state.users) throw new Error('the backup does not look like AGROTRADE state (no users object)');
      console.log('Backup to restore:', JSON.stringify(summarize(state)));

      const current = await client.query("SELECT data FROM agrotrade_state WHERE id = 'main'");
      if (current.rows.length) {
        const parkDay = 'pre-restore-' + new Date().toISOString().replace(/[:.]/g, '-');
        const enc = process.env.AGRO_BACKUP_KEY;
        if (enc) {
          const { encryptBackup } = require('../src/dbmodel.js');
          await client.query('INSERT INTO agrotrade_backups (day, data, enc) VALUES ($1, NULL, $2) ON CONFLICT (day) DO NOTHING', [parkDay, encryptBackup(enc, Buffer.from(JSON.stringify(current.rows[0].data)))]);
        } else {
          await client.query('INSERT INTO agrotrade_backups (day, data) VALUES ($1, $2::jsonb) ON CONFLICT (day) DO NOTHING', [parkDay, JSON.stringify(current.rows[0].data)]);
        }
        console.log(`Current database state copied to agrotrade_backups as "${parkDay}".`);
      }

      await client.query(
        `INSERT INTO agrotrade_state (id, data, updated_at) VALUES ('main', $1::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [text]
      );

      const readBack = await client.query("SELECT data FROM agrotrade_state WHERE id = 'main'");
      require('assert').deepStrictEqual(readBack.rows[0].data, JSON.parse(text));
      console.log('Verified: the database row now matches the backup exactly.');
      console.log('Start the AGROTRADE service again — the boot log should show the restored user counts.');
    } finally {
      if (lockHeld) { try { await client.query('SELECT pg_advisory_unlock($1)', [SINGLETON_LOCK_ID]); } catch (_) { /* closing */ } }
      client.release();
    }
  } else {
    console.error('usage: list | export <YYYY-MM-DD> <out.json> | restore <YYYY-MM-DD>');
    process.exit(2);
  }
} catch (e) {
  console.error('restore-db-backup failed:', e.message);
  process.exit(1);
} finally { await pool.end(); }
