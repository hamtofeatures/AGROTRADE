// Relational model for AGROTRADE (Postgres).
//
// The engine still keeps the live market state in memory and snapshots it to the
// agrotrade_state row. These tables sit beside that snapshot and add what a
// single JSON blob cannot give:
//   agrotrade_audit      append-only, hash-chained audit trail (DB refuses UPDATE/DELETE/TRUNCATE)
//   agrotrade_ledger     append-only record of every money movement, never truncated
//   agrotrade_users      queryable projection of accounts (no credentials, no tokens)
//   agrotrade_deposits / agrotrade_withdrawals   queryable projections of the money queues
//   views for reconciliation and reporting
// Everything here is best-effort and must never stop trading: callers wrap it in try/catch.
'use strict';
const crypto = require('crypto');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS agrotrade_audit (
     seq     BIGINT PRIMARY KEY,
     at      TIMESTAMPTZ NOT NULL,
     action  TEXT NOT NULL,
     actor   TEXT NOT NULL,
     details TEXT NOT NULL DEFAULT '',
     prev    CHAR(64) NOT NULL,
     h       CHAR(64) NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS agrotrade_ledger (
     seq        BIGINT PRIMARY KEY,
     user_id    TEXT NOT NULL,
     type       TEXT NOT NULL,
     amount_ugx NUMERIC(24,2) NOT NULL,
     note       TEXT,
     meta       JSONB,
     at         TIMESTAMPTZ NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS agrotrade_ledger_user_idx ON agrotrade_ledger (user_id, seq DESC)',
  'CREATE INDEX IF NOT EXISTS agrotrade_ledger_type_idx ON agrotrade_ledger (type, at)',
  `CREATE TABLE IF NOT EXISTS agrotrade_users (
     id                TEXT PRIMARY KEY,
     username          TEXT NOT NULL,
     role              TEXT NOT NULL DEFAULT 'user',
     balance_ugx       NUMERIC(24,2) NOT NULL DEFAULT 0,
     locked_margin_ugx NUMERIC(24,2) NOT NULL DEFAULT 0,
     kyc_level         INT NOT NULL DEFAULT 0,
     country           TEXT,
     currency          TEXT,
     demo              BOOLEAN NOT NULL DEFAULT false,
     created_at        TIMESTAMPTZ,
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS agrotrade_deposits (
     id         TEXT PRIMARY KEY,
     user_id    TEXT NOT NULL,
     status     TEXT NOT NULL,
     method     TEXT,
     asset      TEXT,
     amount_ugx NUMERIC(24,2),
     amount_usd NUMERIC(24,6),
     tx_hash    TEXT,
     created_at TIMESTAMPTZ,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     data       JSONB NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS agrotrade_withdrawals (
     id         TEXT PRIMARY KEY,
     user_id    TEXT NOT NULL,
     status     TEXT NOT NULL,
     method     TEXT,
     asset      TEXT,
     amount_ugx NUMERIC(24,2),
     fee_ugx    NUMERIC(24,2),
     net_ugx    NUMERIC(24,2),
     address    TEXT,
     created_at TIMESTAMPTZ,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     data       JSONB NOT NULL
   )`,
  'CREATE INDEX IF NOT EXISTS agrotrade_deposits_user_idx ON agrotrade_deposits (user_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS agrotrade_withdrawals_user_idx ON agrotrade_withdrawals (user_id, created_at DESC)',
  // backups may now be stored encrypted (enc) instead of readable JSON (data)
  'ALTER TABLE agrotrade_backups ADD COLUMN IF NOT EXISTS enc BYTEA',
  'ALTER TABLE agrotrade_backups ALTER COLUMN data DROP NOT NULL',
  `CREATE OR REPLACE FUNCTION agrotrade_append_only() RETURNS trigger AS $$
   BEGIN RAISE EXCEPTION 'agrotrade: % is append-only', TG_TABLE_NAME; END $$ LANGUAGE plpgsql`,
  `DO $$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'agrotrade_audit_immutable_row') THEN
       CREATE TRIGGER agrotrade_audit_immutable_row BEFORE UPDATE OR DELETE ON agrotrade_audit FOR EACH ROW EXECUTE FUNCTION agrotrade_append_only();
       CREATE TRIGGER agrotrade_audit_immutable_trunc BEFORE TRUNCATE ON agrotrade_audit FOR EACH STATEMENT EXECUTE FUNCTION agrotrade_append_only();
     END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'agrotrade_ledger_immutable_row') THEN
       CREATE TRIGGER agrotrade_ledger_immutable_row BEFORE UPDATE OR DELETE ON agrotrade_ledger FOR EACH ROW EXECUTE FUNCTION agrotrade_append_only();
       CREATE TRIGGER agrotrade_ledger_immutable_trunc BEFORE TRUNCATE ON agrotrade_ledger FOR EACH STATEMENT EXECUTE FUNCTION agrotrade_append_only();
     END IF;
   END $$`,
  // Reporting views (used by reconciliation reports)
  `CREATE OR REPLACE VIEW agrotrade_ledger_by_type AS
     SELECT type, COUNT(*) AS entries, COALESCE(SUM(amount_ugx),0) AS total_ugx, MIN(at) AS first_at, MAX(at) AS last_at
     FROM agrotrade_ledger GROUP BY type`,
  `CREATE OR REPLACE VIEW agrotrade_flows_by_status AS
     SELECT 'deposit' AS kind, status, COUNT(*) AS n, COALESCE(SUM(amount_ugx),0) AS total_ugx FROM agrotrade_deposits GROUP BY status
     UNION ALL
     SELECT 'withdrawal', status, COUNT(*), COALESCE(SUM(amount_ugx),0) FROM agrotrade_withdrawals GROUP BY status`,
  `CREATE OR REPLACE VIEW agrotrade_balance_summary AS
     SELECT COUNT(*) FILTER (WHERE role = 'user' AND NOT demo) AS real_users,
            COALESCE(SUM(balance_ugx) FILTER (WHERE role = 'user' AND NOT demo), 0) AS user_balances_ugx,
            COALESCE(SUM(locked_margin_ugx) FILTER (WHERE role = 'user' AND NOT demo), 0) AS user_locked_margin_ugx
     FROM agrotrade_users`,
];

async function ensureSchema(db) {
  for (const sql of SCHEMA) await db.query(sql);
}

const num = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0);
const ts = (ms) => (Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : Date.now());

async function appendAudit(db, entries) {
  const e = entries.filter((x) => x && Number.isFinite(x.seq) && x.h);
  if (!e.length) return;
  await db.query(
    `INSERT INTO agrotrade_audit (seq, at, action, actor, details, prev, h)
     SELECT a, to_timestamp(b / 1000.0), c, d, e, f, g
     FROM unnest($1::bigint[], $2::double precision[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS t(a, b, c, d, e, f, g)
     ON CONFLICT (seq) DO NOTHING`,
    [e.map((x) => x.seq), e.map((x) => ts(x.t)), e.map((x) => String(x.action)), e.map((x) => String(x.actor)), e.map((x) => String(x.details || '')), e.map((x) => x.prev), e.map((x) => x.h)]
  );
}

async function appendLedger(db, rows) {
  const r = rows.filter((x) => x && Number.isFinite(x.seq));
  if (!r.length) return;
  await db.query(
    `INSERT INTO agrotrade_ledger (seq, user_id, type, amount_ugx, note, meta, at)
     SELECT a, b, c, d, e, f::jsonb, to_timestamp(g / 1000.0)
     FROM unnest($1::bigint[], $2::text[], $3::text[], $4::numeric[], $5::text[], $6::text[], $7::double precision[]) AS t(a, b, c, d, e, f, g)
     ON CONFLICT (seq) DO NOTHING`,
    [r.map((x) => x.seq), r.map((x) => String(x.userId)), r.map((x) => String(x.type)), r.map((x) => num(x.amount)), r.map((x) => (x.note == null ? null : String(x.note))), r.map((x) => (x.meta ? JSON.stringify(x.meta) : null)), r.map((x) => ts(x.t))]
  );
}

// Upsert the queryable projections. Credentials, tokens and session data are never copied.
async function projectState(db, state) {
  const users = Object.values(state.users || {});
  if (users.length) {
    await db.query(
      `INSERT INTO agrotrade_users (id, username, role, balance_ugx, locked_margin_ugx, kyc_level, country, currency, demo, created_at, updated_at)
       SELECT a, b, c, d, e, f, g, h, i, to_timestamp(j / 1000.0), now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[], $5::numeric[], $6::int[], $7::text[], $8::text[], $9::boolean[], $10::double precision[]) AS t(a, b, c, d, e, f, g, h, i, j)
       ON CONFLICT (id) DO UPDATE SET username = EXCLUDED.username, role = EXCLUDED.role, balance_ugx = EXCLUDED.balance_ugx,
         locked_margin_ugx = EXCLUDED.locked_margin_ugx, kyc_level = EXCLUDED.kyc_level, country = EXCLUDED.country,
         currency = EXCLUDED.currency, demo = EXCLUDED.demo, updated_at = now()`,
      [users.map((u) => u.id), users.map((u) => u.username || ''), users.map((u) => u.role || 'user'), users.map((u) => num(u.balance)), users.map((u) => num(u.lockedMargin)),
        users.map((u) => num(u.kycLevel)), users.map((u) => u.country || null), users.map((u) => u.currency || null), users.map((u) => !!u.demo), users.map((u) => ts(u.createdAt))]
    );
  }
  const flows = [['agrotrade_deposits', state.deposits || [], false], ['agrotrade_withdrawals', state.withdrawals || [], true]];
  for (const [table, list, isW] of flows) {
    if (!list.length) continue;
    const cols = isW
      ? '(id, user_id, status, method, asset, amount_ugx, fee_ugx, net_ugx, address, created_at, updated_at, data)'
      : '(id, user_id, status, method, asset, amount_ugx, amount_usd, tx_hash, created_at, updated_at, data)';
    const sel = isW
      ? 'a, b, c, d, e, f::numeric, g::numeric, h::numeric, i, to_timestamp(j / 1000.0), now(), k::jsonb'
      : 'a, b, c, d, e, f::numeric, g::numeric, h, to_timestamp(j / 1000.0), now(), k::jsonb';
    const types = isW
      ? '$1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[], $10::double precision[], $11::text[]'
      : '$1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::text[], $9::text[], $10::double precision[], $11::text[]';
    const set = isW
      ? 'status = EXCLUDED.status, amount_ugx = EXCLUDED.amount_ugx, fee_ugx = EXCLUDED.fee_ugx, net_ugx = EXCLUDED.net_ugx, data = EXCLUDED.data, updated_at = now()'
      : 'status = EXCLUDED.status, amount_ugx = EXCLUDED.amount_ugx, amount_usd = EXCLUDED.amount_usd, tx_hash = EXCLUDED.tx_hash, data = EXCLUDED.data, updated_at = now()';
    const args = isW
      ? [list.map((x) => x.id), list.map((x) => String(x.userId)), list.map((x) => x.status || 'pending'), list.map((x) => x.method || null), list.map((x) => x.asset || null),
          list.map((x) => num(x.amount)), list.map((x) => num(x.feeUgx)), list.map((x) => num(x.netUgx)), list.map((x) => x.address || null), list.map((x) => ts(x.createdAt)), list.map((x) => JSON.stringify(x))]
      : [list.map((x) => x.id), list.map((x) => String(x.userId)), list.map((x) => x.status || 'pending'), list.map((x) => x.method || null), list.map((x) => x.asset || null),
          list.map((x) => num(x.amount)), list.map((x) => num(x.amountUsd)), list.map((x) => x.txHash || x.txId || null), list.map((x) => null), list.map((x) => ts(x.createdAt)), list.map((x) => JSON.stringify(x))];
    await db.query(
      `INSERT INTO ${table} ${cols} SELECT ${sel} FROM unnest(${types}) AS t(a, b, c, d, e, f, g, h, i, j, k) ON CONFLICT (id) DO UPDATE SET ${set}`,
      args
    );
  }
}

// Boot-time catch-up: anything the in-memory state still holds that the tables do not.
async function backfill(db, state) {
  await appendAudit(db, (state.auditLog || []).slice().reverse());
  const rows = [];
  for (const u of Object.values(state.users || {})) for (const t of u.txs || []) if (Number.isFinite(t.seq)) rows.push({ ...t, userId: u.id });
  for (let i = 0; i < rows.length; i += 500) await appendLedger(db, rows.slice(i, i + 500));
}

// AES-256-GCM, key = SHA-256(AGRO_BACKUP_KEY). Layout: 12-byte IV || ciphertext || 16-byte tag
// (same as the file backups).
function encryptBackup(key, plaintext) {
  const k = crypto.createHash('sha256').update(key).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const body = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]);
}
function decryptBackup(key, buf) {
  const k = crypto.createHash('sha256').update(key).digest();
  const d = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]);
}

module.exports = { ensureSchema, appendAudit, appendLedger, projectState, backfill, encryptBackup, decryptBackup };
