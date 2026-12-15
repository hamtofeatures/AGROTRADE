# 🌾 AGROTRADE

Mobile-first agricultural **price** trading platform. Users trade the prices of major
Ugandan commodities — maize, beans, coffee, rice and soybeans — **without any physical
delivery**. Everything is cash-settled in **UGX**; users make or lose money purely on
price movements.

## Run it

```bash
node src/server.js
# open http://localhost:3000
```

No build step and no bundled framework. Node 18+ only. The single dependency
is `pg` (installed automatically from `package-lock.json`; the app runs without
a database too — state then persists to `data/state.json`).

## Countries & currencies — location-verified

At registration the user **chooses a country**; the wallet currency is assigned from it
(`src/countries.js`, 16 countries across East Africa, West Africa, Southern Africa,
US/UK/Eurozone). Verification is layered:

1. **GPS** — the browser's geolocation is checked against per-country bounding boxes.
2. **Timezone** — fallback via the `Intl` timezone (23 zones mapped).
3. **Mismatch handling** — if GPS/timezone clearly contradicts the selected country,
   registration returns `409` with the detected country; the client offers "use detected
   country" or an explicit override (recorded as `locStatus: 'overridden'` and visible to
   the operator in the Watchtower).

The trading ledger stays in UGX (markets are UGX markets). Each user's balance,
deposits, withdrawals and typed amounts are in **their currency**, converted at fixed,
hardcoded FX rates set by the operator (`fxUgx` per country); the UGX equivalent is
always shown. Withdrawal phone numbers are validated against the selected country's
dial code family. `GET /api/config` publishes the country/currency table.

## Price model — every trade is against the house

All market microstructure is **hardcoded in `src/engine.js`** — seed prices, pool seeds,
depth, spreads and strategy parameters. Nothing is configurable at runtime; the code is
the source of truth (on load, hardcoded seeds always overwrite any stored values).

**The house (market-making bots) is the counterparty to every trade.** There is no order
book and no AMM pool: when you buy, the house sells to you at its ask; when you sell, the
house buys from you at its bid.

Prices are determined purely by the buy/sell process through demand & supply rules:

1. **Order flow** — every buy adds positive demand, every sell adds negative demand
   (`netDemandUgx`, per market).
2. **θ (theta), the equilibrium** — `theta = thetaSeed × exp(K × netDemand / depth)`,
   clamped to ±100% of the hardcoded seed. Old demand decays each second, so theta is the
   fair value the flow has "voted" for.
3. **House inventory skew** — the quoted mid converges to the theta the house wants:
   `mid = θ × exp(−skewK × houseInventory/invLimit)`. A house loaded with short inventory
   shades prices up to attract sellers, and vice versa — this is how the price keeps
   working its way back to theta.
4. **Fill price** — `ask = mid × (1 + spread/2 + impactK × notional/depth)` for buys,
   mirrored for sells. Size moves the price; bigger orders consume more depth.

**Bot speed:** the bots run a dedicated **10 ms reaction loop** (`BOT_MS`) and additionally
react **synchronously inside every fill** — re-quoting spread and skew in microseconds of
wall time. They detect market changes and: widen the spread under inventory stress
(`effectiveSpreadBps = spreadBps × (1 + 1.5 × stress)`), mirror inventory to the
Watchtower, and mark the house book to market. The house opens with a hardcoded
**1,000,000,000 UGX** of capital across the three markets.

### Hardcoded seeds (excerpt)

| Market | θ seed | Depth | Base spread | Inventory limit | LP pool seed |
| --- | --- | --- | --- | --- | --- |
| MAIZE/BEANS | 1,200 UGX | 20M | 40 bps | 50M | 25M |
| COFFEE/RICE | 12,000 UGX | 15M | 60 bps | 40M | 25M |
| SOYBEANS/RICE | 4,200 UGX | 15M | 50 bps | 40M | 25M |

Fees (hardcoded): 30 bps to the pair's LP pool + 10 bps to the treasury per trade notional.

## What's implemented

| Area | Details |
| --- | --- |
| Markets | 3 pairs priced in UGX against the house; live prices, 24h change, volume |
| Simple Swap | One-tap UGX ↔ commodity exposure, cash-settled, swap back any time |
| Professional trading | Market orders, pending **limit** orders, **stop-loss / take-profit** (all in UGX), 1x/2x/5x leverage, liquidation at 90% margin loss, live 1-minute candle chart with SMA(10)/SMA(30) |
| Market-making bots | The house quotes both sides, manages inventory by skewing price toward theta, widens spreads under stress; admin can switch them off/on and fund them |
| Shared wallet | One UGX balance for swaps, trading margin, LP stakes and vault entries |
| Crypto deposits | International users (Binance, OKX, any wallet) send **USDT-TRC20 or BTC** to the operator's on-chain address and paste the TxID — the app verifies the transaction on-chain (Trongrid events API for TRON, mempool.space for Bitcoin) and credits the balance **automatically** when the amount covers ≥99% of the declared USD value at the live FX rate. USDT-BEP20 / USDT-ERC20 are accepted with explorer links for **manual** operator review. Duplicate TxIDs are rejected; KYC daily caps still apply; operator addresses are set in Watchtower |
| Crypto withdrawals | Users outside Uganda can withdraw to their **own USDT/BTC wallet address** (address format validated per network, phrase-confirmed like every payout). The operator sends on-chain from Watchtower, pastes the payout TxID (stored with an explorer link), and approves — the **1% network fee** stays in the treasury, the treasury is debited net. Minimum 10 USD; KYC daily caps and the phrase challenge apply. **Binance auto-pay**: with `BINANCE_API_KEY` + `BINANCE_API_SECRET` env vars set, one click submits the payout through the operator's Binance account (HMAC-signed, key never stored in the DB); the withdrawal **still requires operator approval** before the treasury is debited |
| Liquidity provision | Per-pair pools (seeded in code) earn 30 bps of every trade pro-rata |
| Strategy Vaults | 3 **live** strategies trading against the house: Harvest Protection (long maize with −8% protective stop), Range Income (yield while price stays within 3% of reference), Breakout (long/short on 30-tick range breaks). Unit-value model (tvl/units); treasury earns a 10% performance fee on vault profits |
| Price alerts | Fire when a market's UGX price crosses the user's level, delivered in-app **and by SMS** |
| Trading hours | Market opens **Monday 00:00** and closes **Saturday 00:00** (East Africa Time). New trades, swaps, limit fills, bots and vault strategies pause over the weekend; existing positions can still be closed. Admin can force the market open in emergencies |
| Reference prices (oracle) | **Automated**: the app polls real world futures (corn `ZC=F`, coffee `KC=F`, soybeans `ZS=F`, rice `ZR=F` on Yahoo Finance) plus live USD/UGX FX every 2s and re-anchors the references; the operator can still seed manually and toggle auto mode |
| Risk engine | Daily loss cap (−30% of day-start equity blocks new trades), max position 20M UGX, accounts <72h old capped at 2x |
| House protection | The dealer can never blow up: (1) hard inventory cap per market — trades that push house exposure past `invLimitUgx` are rejected while risk-reducing trades always pass; (2) per-market de-risk breaker — house loses 3% of a market's day-start equity → only position-closing trades accepted until the next day; (3) total equity floor — house equity below 80% of initial capital auto-pauses the market until re-funded. All triggers alert the admin (Watchtower notifications + audit log) |
| Market shocks | Occasional sudden price jumps (like real commodity news), fired more often when demand is strongly one-sided or the house is loaded. **Direction is always resolved in the house's favour** — against the crowd's open exposure — up to 2.5% on the quoted mid, never outside the ±15% reference band. **Shock sweep:** on every shock, positions that have lost ≥10% of their margin are force-closed at the shocked price (users notified in-app + SMS, losses book toward the −30% daily cap). Users see a ⚡ badge on the market row; every shock and sweep is written to the audit log |
| KYC tiers | Level 0: 50k/day deposit, 20k/day withdrawal. Level 1 (operator-approved National ID): 5M/day both |
| Practice mode | Full paper trading against live prices (1M UGX funny money) — no house impact, no real risk |
| Referrals | Both referrer and referee get 2,000 UGX from treasury on signup with a code |
| Performance & leaderboard | Per-user PnL/win-rate stats; public top-10 leaderboard |
| SMS notifications | Africa's Talking integration (`AT_USERNAME`/`AT_API_KEY`/`AT_SENDER` env); log-only mode without credentials |
| Audit log | Every admin action recorded (500 entries) and shown in the Watchtower |
| PWA | Installable home-screen app (manifest + service worker + icons) |
| Deployment | Dockerfile included; daily state backups rotated (14 kept) in `data/backups/` |
| Deposits | User submits mobile money transaction ID; operator approves → wallet credited (+SMS) |
| Withdrawals | Operator pays from the **Admin Treasury** then approves; rejection refunds |
| Admin Watchtower | Pause market, fund bots/treasury, approve deposits & withdrawals, monitor theta, spreads, house inventory, house PnL, open notional, LP & vault TVL |

## Architecture

```
src/
  engine.js   Trading engine: house/dealer model, theta demand/supply pricing,
              10ms bot loop, positions, pending orders, alerts, candles, tick loop
  auth.js     Wordlist, phrase generation, per-position scrypt hashing
  api.js      JSON REST API: phrase-challenge auth, markets, trade, swap, pools,
              vaults, deposits, phrase-confirmed withdrawals, alerts, admin
  server.js   Dependency-light HTTP server: static files, security headers,
              /health, API routing
public/
  index.html  Mobile-first shell (register, phrase display, login, bottom nav)
  app.js      SPA: Markets / Trade / Swap / Earn / Wallet / Watchtower views
  styles.css  Dark mobile theme
scripts/
  smoke.mjs   End-to-end smoke test (run with the server up: npm run smoke)
data/
  state.json  Persisted state (auto-created; delete to reset)
```

## API sketch

```
POST /api/auth/register              { username }  -> { phrase } (shown once)
POST /api/auth/challenge             { username }  -> { challengeId, positions }
POST /api/auth/login                 { username, challengeId, words } -> { token }
POST /api/auth/logout
GET  /api/markets                    GET /api/me
POST /api/positions                  { pair, side, notionalUgx, leverage, stopLoss?, takeProfit? }
POST /api/positions/:id/close
POST /api/orders                     { pair, side, type:'limit', triggerPrice, notionalUgx, leverage }
DEL  /api/orders/:id
POST /api/swap                       { pair, direction, amountUgx }
POST /api/deposits                   { amountUgx, network, txId }
POST /api/withdrawals/prepare        { amountUgx, phone } -> { txnId, challengeId, positions }
POST /api/withdrawals/confirm        { txnId, words }    -> phrase-verified payout request
GET  /api/pools                      POST /api/pools/:pair/add | remove
GET  /api/vaults                     POST /api/vaults/:id/join | leave
POST /api/alerts                     { pair, direction, priceUgx }
POST /api/kyc                        { fullName, idNumber, phone? } -> pending review
POST /api/profile                    { phone }  (SMS notifications)
POST /api/paper/order                { pair, side, notionalUgx, leverage }   (practice mode)
POST /api/paper/:id/close
GET  /api/performance                GET /api/leaderboard (public)
GET  /api/admin/watchtower           POST /api/admin/pause | bots | treasury
GET  /api/admin/deposits             POST /api/admin/deposits/:id/review      { approve }
GET  /api/admin/withdrawals          POST /api/admin/withdrawals/:id/review   { approve }
GET  /api/admin/kyc                  POST /api/admin/kyc/:userId/review       { approve }
POST /api/admin/seed                 { prices }  (sets oracle reference prices)
POST /api/admin/autoprices           { enabled, pollMs }  (world price feed on/off + interval)
POST /api/admin/markethours          { force: '' | 'open' | 'closed' }  (override trading schedule)
```

## Notes / roadmap

- This is a simulation-grade matching core: the house, theta pricing and flows are an
  in-memory model. For production, move state to a database and replace the simulated
  flow dynamics with real market data if hedging becomes real. Sessions are bearer
  tokens; phrase words are verified via per-position scrypt hashes with rate limiting
  and challenge expiry.
- Deploying: `docker build -t agrotrade . && docker run -p 80:3000 -e AGRO_ADMIN_PHRASE=... -v $(pwd)/data:/app/data agrotrade`. Put HTTPS in front (e.g. Caddy: `your.domain { reverse_proxy localhost:3000 }`). State is persisted atomically to `data/state.json` with daily backups in `data/backups/`.
- SMS: set `AT_USERNAME`, `AT_API_KEY`, `AT_SENDER` (Africa's Talking) to enable real SMS; without them notifications are logged to state and the Watchtower.
- Automated world prices: every poll, the app converts each futures price to UGX per kg and multiplies it by a **calibration factor** locked on the first successful fetch (`factor = hardcoded seed ÷ world UGX/kg`), so references stay at Ugandan farmgate levels while still tracking world moves. The demand/supply engine keeps driving intraday price action within ±15% of the reference. Env vars: `AGRO_PRICE_POLL_MS` (default `2000`, minimum `2000`) and `AGRO_PRICE_OFFLINE=1` to disable fetching. Failures back off exponentially (2s → 5min) and recover automatically; status, world prices, factors and errors are visible in the Watchtower's **World price feed** card.
- Trading hours: `Mon 00:00 → Sat 00:00` in Africa/Kampala time (UTC+3, no DST). While closed, market orders, limit fills, swaps, market-making bots and vault strategies pause; positions can still be closed for risk management, and the price feed keeps updating so Monday opens at the world price. Set `AGRO_MARKET_FORCE=open|closed` via env, or `POST /api/admin/markethours` to override the schedule (e.g. for maintenance); every override is audited.

## Native wallets, networks and exchange-rate safety

AGROTRADE can run its own USDT wallets (per-user deposit addresses derived from a public key, server-signed withdrawals from a capped hot wallet) on BNB Chain, X Layer, Ethereum, Polygon, Arbitrum, Optimism and Avalanche, and it never converts money at a built-in exchange rate. Everything is off until configured. Setup, limits, the offline sweep tool and the production checklist are in [DEPLOY.md](DEPLOY.md). Run the wallet and chain tests with `npm run test:chain`.
