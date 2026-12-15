# Deploying AGROTRADE without losing user data

## Where the data lives

All users, balances, positions, history, pools and vaults are stored in one JSON file:

- default: `data/state.json` (created automatically, written atomically)
- a daily snapshot is rotated in `data/backups/` (the last 14 days are kept)

`data/` is in `.gitignore`, so pushing to GitHub **never** touches or deletes the server's data. If your user data disappears after a deploy, the cause is the hosting platform, not the code:

- Free tiers (Render free instance, Heroku basic dynos, most container platforms) use an **ephemeral disk**: every new deploy starts from a clean file system, so `data/state.json` is wiped.

## Option A (recommended): store the data in Neon Postgres

The engine can keep its entire state (users, balances, positions, history, market data) in a Postgres database instead of the server's disk — a Neon free-tier database is enough and survives every deploy with no upgrade needed.

1. In Neon, copy the **pooled connection string** (the one containing `-pooler`).
2. In Render: your service → **Environment** → add:

   ```
   DATABASE_URL=postgresql://neondb_owner:YOUR-PASSWORD@ep-xxxx-pooler...neon.tech/neondb?sslmode=require
   ```

   (The value is the whole connection string — no quotes.)

3. Save — Render redeploys. On boot the app creates two tables (`agrotrade_state`, `agrotrade_backups`) and loads the state from the database. The log shows `Storage: database (DATABASE_URL)`.

Notes:

- The local `data/state.json` keeps mirroring every save as a fallback; if the database is ever unreachable at boot, the app runs from the file instead of going down.
- One snapshot per day is written to the `agrotrade_backups` table (the last 14 days are kept), in addition to the local daily backups.
- The keep-alive variable below is still recommended: it stops the host from sleeping the service, which would pause the bots between user visits.

### Migrating an existing `data/state.json` into Neon

If the app already ran with the local file and has real accounts, migrate that state into Postgres **before** switching the host over to `DATABASE_URL`:

```bash
# with the app stopped (the script refuses while a live instance holds the lock)
DATABASE_URL=postgresql://neondb_owner:...@ep-xxxx-pooler...neon.tech/neondb?sslmode=require \
  node scripts/migrate-state-to-postgres.mjs --file data/state.json
```

The script is careful and idempotent:

- it validates the file first and refuses the old PIN auth format (which the engine would silently drop);
- it refuses to run while an AGROTRADE instance is live against that database;
- if the database already holds a different state it refuses; `--force` proceeds but copies the existing row into `agrotrade_backups` first;
- it writes the state into the `agrotrade_state` row exactly as the engine saves it, backfills the relational tables, then re-reads the row and verifies it matches the file byte-for-value;
- it never modifies, moves or deletes `data/state.json`.

Then:

1. Set `DATABASE_URL` on the host (step 2 above) and deploy.
2. Confirm the boot log shows `[engine] state loaded from the database — users, balances and market history intact` and `Storage: database (DATABASE_URL)`.
3. Sign in and verify the accounts, balances and history.
4. Only after that, archive the original file (keep it as a belt-and-braces copy):

   ```bash
   mv data/state.json data/state.json.pre-migration
   ```

   The database is now the primary store; the engine still mirrors every save to the file path while it exists.

## Option B: put the state file on a persistent volume

The server reads the state file path from the `AGROTRADE_STATE` environment variable (a full file path). Point it at any directory that lives on a persistent disk and the data survives every deploy — the app creates the directory automatically if it is missing.

### Render

1. Upgrade the service to a paid instance type (persistent disks are not available on the free tier).
2. Service **Settings → Disks → Add disk**, mount path `/var/data/agrotrade`.
3. Add the environment variable:

   ```
   AGROTRADE_STATE=/var/data/agrotrade/state.json
   ```

4. Redeploy once — from then on every deploy keeps all users, balances and history.

### VPS / Docker

Mount a volume over the data directory and keep the default path:

```bash
docker run -v /srv/agrotrade-data:/app/data -p 3000:3000 agrotrade
```

or simply run on the host (no container) — the file then lives at `<repo>/data/state.json` and survives deploys made with `git pull`.

### Fly.io / Railway / others

Mount a persistent volume (e.g. at `/app/data` or `/var/data/agrotrade`) and set `AGROTRADE_STATE` to the state file path inside that volume, exactly as for Render.

## Restoring from a backup

1. Stop the server.
2. Copy the backup over the state file:

   ```bash
   cp data/backups/state-2025-01-31.json data/state.json
   ```

3. Start the server again.

## What resets and what never resets

On every boot the app re-applies the hardcoded market seeds (pair microstructure: theta, depth, spread, impact) from the code — that is by design and does not lose anything. User accounts, balances, positions, deposits, withdrawals, KYC records, vaults and history are read from the state file and are preserved as long as the file itself is on persistent storage.

## Production environment checklist

Set these in Render → Environment. The server prints a `[config]` warning at boot for anything missing.

| Variable | Purpose |
|---|---|
| `AGRO_DEPOSIT_ADDRESS_BEP20`, `AGRO_DEPOSIT_ADDRESS_XLAYER`, `AGRO_DEPOSIT_ADDRESS_SOL` | Deposit wallets. **No address is compiled into the code**: if one is missing, deposits and payouts for that asset show as unavailable. |
| `AGRO_BACKUP_KEY` | Encrypts daily state backups (AES-256-GCM). Keep a copy somewhere off the server, or the backups cannot be restored. |
| `AGRO_AUDIT_WEBHOOK` (+ optional `AGRO_AUDIT_WEBHOOK_TOKEN`) | HTTPS endpoint that receives every audit entry (Better Stack, Axiom, Papertrail HTTP, or your own collector). Without it, set up a Render log drain so the `[audit]` log lines leave the box. |
| `AGRO_AUDIT_FILE` | Optional append-only local copy (only useful on a persistent disk). |
| `TRUST_PROXY=1` | Required behind Render so client IPs and rate limits are correct. |
| `AGRO_ADMIN_IPS`, `AGRO_ADMIN_TOTP_SECRET`, `AGRO_ADMIN_PHRASE` | Admin hardening. |

### Verifying the audit trail

Every audit entry carries a sequence number and a SHA-256 hash that commits to the entry before it. Export the off-box copy (webhook store, log-drain export or `AGRO_AUDIT_FILE`) and run:

```
node scripts/verify-audit.mjs path/to/export.jsonl
```

It exits non-zero and names the entry if anything was edited, deleted, or if the state was restored from an older copy (a fork). An attacker who rewrites the in-app log cannot fix the off-box copy.

## Database tables (when `DATABASE_URL` is set)

Besides the `agrotrade_state` snapshot, the server keeps real tables you can query, report on and back up independently:

| Table / view | What it is |
|---|---|
| `agrotrade_audit` | Append-only, hash-chained audit trail. The database itself rejects `UPDATE`, `DELETE` and `TRUNCATE` on it. |
| `agrotrade_ledger` | Every money movement (deposit, trade open/close, transfer, withdrawal, ...), kept forever. The app only keeps the last 200 per user in memory. Also append-only. |
| `agrotrade_users` | Accounts: balance, locked margin, KYC level, country. No phrases, hashes, tokens or sessions are ever copied here. |
| `agrotrade_deposits`, `agrotrade_withdrawals` | The money queues with their status. |
| `agrotrade_ledger_by_type`, `agrotrade_flows_by_status`, `agrotrade_balance_summary` | Reporting views for reconciliation. |

If these tables ever fail to write, trading continues and the writes are retried; the snapshot is unaffected.

**Hardening tip:** the append-only triggers stop the application from rewriting history, but a database *owner* can still drop a trigger. In Neon, create a second role for day-to-day inspection and keep the owner credentials out of the app environment if you can.

### Encrypted backups and restore

With `AGRO_BACKUP_KEY` set, the daily backup in `agrotrade_backups` is AES-256-GCM encrypted (column `enc`, no readable copy). Without the key it cannot be restored, so store the key somewhere other than Render.

```
DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs list
DATABASE_URL=... AGRO_BACKUP_KEY=... node scripts/restore-db-backup.mjs export 2026-12-09 restored.json
```

The tool only writes a file (mode 0600); it never touches the live database. To roll back: stop the app, check the file, then `UPDATE agrotrade_state SET data = '<contents>'::jsonb WHERE id = 'main';`.

### Verifying the audit trail straight from the database

```
DATABASE_URL=... node scripts/verify-audit.mjs --db
```

## Native wallets (USDT on many networks)

AGROTRADE can run its own wallets instead of Binance. Every user gets **one personal address that works on every EVM network you switch on**, and the app always shows which network a deposit arrived on. Read this whole section before enabling it: **once the hot wallet key is on the server, a server breach can lose whatever float is in it.**

### How the money is separated

| Piece | Where it lives | Can the server spend it? |
|---|---|---|
| **Master seed** (24 words) | Paper, offline, 2 copies | No: it never touches the server |
| **`AGRO_EVM_XPUB`** (public key) | Server env | **No.** It can only compute each user's deposit address and watch it |
| **User deposit addresses** | Derived per user from the xpub | No. You sweep them to cold storage with the offline tool |
| **`AGRO_HOT_EVM_KEY`** (hot wallet) | Server env | **Yes, only this wallet.** Keep a small float: a day or two of withdrawals |
| **Cold wallet** | Hardware wallet / offline | No |

The server refuses to start if `AGRO_EVM_XPUB` is an `xprv` (a key that can spend).

### Setup (about 15 minutes)

1. On a **trusted, offline computer**: `node scripts/wallet-tool.mjs new`. It prints the 24-word seed, the xpub and a hot key. Write the seed on paper. Never paste it into the server, a chat or a cloud note.
2. On Render set `AGRO_EVM_XPUB` and `AGRO_HOT_EVM_KEY` (plus `AGRO_BACKUP_KEY`, see above). Redeploy; the log shows `[wallet] native wallets: deposits ON, payouts ON from hot wallet 0x...`.
3. Verify with the tool: `node scripts/wallet-tool.mjs check <xpub> 0` must print the same address the app shows the first user.
4. Fund the hot wallet with a **small** amount of USDT and a little gas: **BNB** for BNB Chain and **OKB** for X Layer. The Admin wallet panel shows both balances.
5. **Test with $5 on each network before announcing it.**

**Native-token deposits (BNB).** BNB sent to a user's personal deposit address is
detected automatically (block scan, operator top-ups excluded), shown as a deposit,
converted at the live BNB/USD rate (Binance public ticker, cached; deposits are held
while the feed is down) and credited in UGX, so it is tradable immediately. BNB is
deposit-only: payouts stay in USDT. Retrieve stray BNB with the offline tool:
`node scripts/wallet-tool.mjs find <xpub> <address>` then
`echo "<seed>" | node scripts/wallet-tool.mjs sweep --native --asset USDT-BEP20 --from <index> --count 1 --to <cold> --execute`.

### Networks

Switch networks on with `AGRO_WALLET_NETWORKS` (comma separated; default `BEP20,XLAYER`):

| Name | Network | Token (6 decimals unless noted) | Gas coin for payouts | Default confirmations |
|---|---|---|---|---|
| `BEP20` | BNB Chain | USDT (18 decimals) | BNB | 15 |
| `XLAYER` | X Layer | USDT | OKB | 20 |
| `ERC20` | Ethereum | USDT | ETH | 12 |
| `POLYGON` | Polygon PoS | USDT | POL | 64 |
| `ARBITRUM` | Arbitrum One | USDT | ETH | 30 |
| `OPTIMISM` | Optimism | USDT | ETH | 30 |
| `AVALANCHE` | Avalanche C-Chain | USDT | AVAX | 20 |

Per network you can override `AGRO_<NAME>_RPC`, `AGRO_<NAME>_CONFIRMATIONS` and `AGRO_<NAME>_PAY_TOKEN` (e.g. `AGRO_POLYGON_RPC`). The default RPCs are free public nodes: for production use a dedicated provider (Alchemy, Infura, QuickNode) for the networks you enable.

**Every network is verified on-chain at startup and every 5 minutes until it passes**: the RPC must report the right chain id, and the token must have the right decimals and a USD-style symbol. If not, that network stays **off**, the reason shows in the Admin wallet panel and the Watchtower health list, and nothing is routed through it. Check each contract address in the table above against the issuer's official list before you switch a network on, and start with one or two.

Each enabled network needs its own gas coin in the hot wallet (see the table) if you pay withdrawals on it. Deposits need nothing. Sweeping is per network (`--asset USDT-POLYGON` etc.).

### What users and admins see

* Each user gets one personal address, the same on every enabled network. The deposit screen lists the accepted networks as labelled chips; deposits are credited automatically once the network's confirmations are reached (no TxID needed), and history, notifications and the admin view name the network. USDT only.
* Under `AGRO_WALLET_MIN_DEPOSIT_USD` (default 1) a deposit is listed as dust and not credited. While deposits are paused, or the FX rate looks wrong, deposits are held and credited when that clears: they are never lost.
* A withdrawal is paid from **Admin ▸ Withdrawals ▸ Pay via AGROTRADE wallet**. With two or more admins, a second admin must approve first. The server signs, stores the signed transaction **before** broadcasting (so a crash can never double-pay), sends it, and settles the withdrawal automatically once the network confirms it. A payout that reverts or sticks raises an admin alert.

### Limits (all adjustable)

| Variable | Default | Meaning |
|---|---|---|
| `AGRO_HOT_MAX_TX_USD` | 1000 | Largest single payout from the hot wallet. Bigger ones are paid by hand from cold storage |
| `AGRO_HOT_DAILY_USD` | 5000 | Total the hot wallet may send per day |
| `AGRO_BSC_CONFIRMATIONS`, `AGRO_XLAYER_CONFIRMATIONS` | 15, 20 | Blocks before a deposit or payout counts |
| `AGRO_XLAYER_PAY_TOKEN` | USDT | Token contract paid out on X Layer (switch to USDT0 here if you hold that instead) |

### Sweeping deposits to cold storage (do this regularly)

Deposits stay on the users' addresses until you sweep them. On the offline machine (it needs only an RPC connection):

```
echo "<your 24 words>" | node scripts/wallet-tool.mjs sweep --asset USDT-BEP20 --to <cold address> --count 500
echo "<your 24 words>" | node scripts/wallet-tool.mjs sweep --asset USDT-BEP20 --to <cold address> --count 500 --gas-key <key with a little BNB> --execute
```

The first command is a dry run. Each address with at least $5 gets a small gas top-up from `--gas-key` and is swept. Move part of the cold balance back to the hot wallet when its float runs low.

### Not covered yet

* **Solana (USDT-SOL)** and **Tron (TRC20)** are not EVM networks and need their own wallet code. Solana still uses the pinned-address + TxID flow and Binance payouts; native Solana wallets are the next step, Tron after that.
* The hot wallet pays on the networks above only. Moving value *between* networks needs a bridge, which is not included.
* Test on a testnet or with small amounts first. The code is verified against a local EVM chain and against `ethers`, but the public RPC nodes and real USDT contracts are the final check.

## Exchange rate (USD/UGX) — no built-in rate

Every conversion of real money (crypto deposits, withdrawals, wallet deposit credits) uses the USD/UGX rate from the price feed. **There is no hardcoded rate any more.** If there is no fresh rate, those actions stop with a clear message ("exchange rate temporarily unavailable"), wallet deposits are *held* (never lost, never credited at a guess) and the Watchtower health list says so. A rate older than 6 hours (`AGRO_FX_MAX_AGE_MIN`) counts as unavailable.

| Variable | Purpose |
|---|---|
| `AGRO_FX_PROVIDER` | `openexchangerates`, `exchangerate-api` or `custom`. Without it the free open.er-api.com feed is the only source |
| `AGRO_FX_API_KEY` | Key for the licensed provider |
| `AGRO_FX_URL`, `AGRO_FX_PATH`, `AGRO_FX_HEADER` | For `custom`: an https URL, the JSON path to the rate (default `rates.UGX`), optional `Name: value` header |
| `AGRO_FX_FREE_FALLBACK` | `0` = never use the free feed (default: it is a fallback and a cross-check) |
| `AGRO_FX_MIN`, `AGRO_FX_MAX` | Plausible range; rates outside it are rejected (default 1500–8000) |
| `AGRO_FX_BOOTSTRAP_USDUGX` | Optional rate for the very first boot only, before the first feed result |
| `AGRO_FX_MAX_AGE_MIN` | How old a rate may be before money movement stops (default 360) |

With a licensed provider set, the free feed is still fetched as a cross-check: if the two disagree by more than 3% the admins are notified. A rate that jumps more than the sanity band still pauses deposits, as before.

Users now see a **World reference** card on the Trade screen: the world futures benchmark, the USD/UGX rate and its source, the local calibration, AGROTRADE's fair value and how far the quote is from it.

`AGRO_PRICE_OFFLINE=1` (development and tests only) uses `AGRO_FX_FALLBACK_USDUGX` (default 3700). Never set it in production.
