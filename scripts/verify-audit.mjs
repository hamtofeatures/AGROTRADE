// Verify the audit hash chain of an exported log.
// Usage: node scripts/verify-audit.mjs [path]      (default: $AGRO_AUDIT_FILE)
//        node scripts/verify-audit.mjs --db         (reads agrotrade_audit via DATABASE_URL)
// Accepts JSON-lines, or a platform log export where lines contain "[audit] {...}".
// Exit code 0 = chain intact, 1 = tampering / missing entries / fork detected.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const entries = [];
if (process.argv[2] === '--db') {
  const url = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
  if (!url) { console.error('DATABASE_URL is required for --db'); process.exit(2); }
  const pg = createRequire(import.meta.url)('pg');
  const pool = new pg.Pool({ connectionString: url, ssl: /sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(url) ? false : { rejectUnauthorized: false }, max: 1 });
  const r = await pool.query("SELECT seq::int AS seq, (extract(epoch FROM at) * 1000)::bigint::float8 AS t, action, actor, details, prev, h FROM agrotrade_audit ORDER BY seq");
  await pool.end();
  entries.push(...r.rows);
} else {
  const path = process.argv[2] || process.env.AGRO_AUDIT_FILE;
  if (!path) { console.error('usage: node scripts/verify-audit.mjs <audit-file> | --db'); process.exit(2); }
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const i = line.indexOf('{');
    if (i < 0) continue;
    try { const e = JSON.parse(line.slice(i)); if (e && e.h && e.seq) entries.push(e); } catch (_) { /* not an audit line */ }
  }
}
if (!entries.length) { console.error('no chained audit entries found'); process.exit(2); }
entries.sort((a, b) => a.seq - b.seq);

const hash = (prev, x) => createHash('sha256').update([prev, x.seq, x.t, x.action, x.actor, x.details].join('|')).digest('hex');
const problems = [];
let prev = null, prevSeq = null;
for (const e of entries) {
  if (hash(e.prev, e) !== e.h) problems.push(`seq ${e.seq}: contents do not match their hash (entry was edited)`);
  if (prev !== null) {
    if (e.seq === prevSeq) problems.push(`seq ${e.seq}: duplicate sequence number (fork: state was restored from an older copy?)`);
    else if (e.seq !== prevSeq + 1) problems.push(`seq ${prevSeq + 1}..${e.seq - 1}: ${e.seq - prevSeq - 1} entr${e.seq - prevSeq - 1 === 1 ? 'y' : 'ies'} missing (deleted?)`);
    else if (e.prev !== prev) problems.push(`seq ${e.seq}: does not follow the previous entry (chain broken)`);
  }
  prev = e.h; prevSeq = e.seq;
}
console.log(`${entries.length} entries, seq ${entries[0].seq}..${entries[entries.length - 1].seq}`);
if (problems.length) { console.error('AUDIT CHAIN PROBLEMS:\n - ' + problems.join('\n - ')); process.exit(1); }
console.log('audit chain intact');
