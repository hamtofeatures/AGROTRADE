// List or decrypt the daily state backups stored in Postgres.
//   DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs list
//   DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs export 2026-12-09 restored-state.json
// It never writes to the live database. To roll back, stop the app, review the exported file,
// then load it yourself:  UPDATE agrotrade_state SET data = '<file contents>'::jsonb WHERE id = 'main';
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const pg = require('pg');
const { decryptBackup } = require('../src/dbmodel.js');

const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
if (!url) { console.error('DATABASE_URL is required'); process.exit(2); }
const [cmd, day, out] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: url, ssl: /sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false }, max: 1 });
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
  } else { console.error('usage: list | export <YYYY-MM-DD> <out.json>'); process.exit(2); }
} finally { await pool.end(); }
