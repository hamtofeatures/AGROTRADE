# 📖 AGROTRADE User Manual — How to Trade

> ⚠️ **READ THIS FIRST — RISK WARNING**
> AGROTRADE is a **price-trading platform, not a savings account**. Prices move fast and
> both directions. **You can lose some or ALL of the money you trade with.** Only trade
> money you can afford to lose. Full details in the [Terms & Conditions](TERMS.md).

---

## 1. What AGROTRADE is

AGROTRADE lets you trade the **prices** of Ugandan commodities — Maize, Beans, Coffee,
Rice and Soybeans — in three markets:

| Market | What the price means |
| --- | --- |
| MAIZE / BEANS | the value of 1 unit of maize, quoted in UGX |
| COFFEE / RICE | the value of 1 unit of coffee, quoted in UGX |
| SOYBEANS / RICE | the value of 1 unit of soybeans, quoted in UGX |

- **No goods are delivered. Ever.** No maize arrives at your house. Everything is
  **cash-settled in UGX** — you profit or lose based purely on whether the price moved
  the way you predicted.
- **You always trade against the house** (our market-making bots). When you buy, the
  house sells to you. When you sell, the house buys from you.

## 2. Getting started (5 steps)

1. **Create an account** — enter a username and **choose your country**. Your wallet
   currency is assigned from your country (Uganda → UGX, Kenya → KES, Tanzania → TZS,
   Rwanda → RWF, and more). AGROTRADE checks your location (phone GPS and your phone's
   timezone) to confirm the country is right. If they disagree with your choice, you
   must pick the detected country or explicitly confirm your choice.
2. **Write the phrase on paper.** It is your password. It is shown **once** and cannot
   be recovered. Every login asks for 3 random words from it — so will every withdrawal.
3. **Deposit** — open the Wallet tab. Deposits are **crypto only**: send USDT to the
   operator's address on **BNB Chain (BEP20)**, **X Layer** or **Solana** and submit the
   transaction hash (TxID). The operator verifies it on the blockchain and credits your
   balance (converted at the live USD rate). See *Depositing with crypto* below.
4. **Read the markets** — the Markets tab shows live prices, 24-hour change, volume,
   and the current spread. Market prices are quoted in UGX; your balance, deposits,
   withdrawals and amounts you type are in **your currency** with a UGX equivalent shown.
5. **Start small.** Your first trades should be small while you learn how prices move.

### Depositing with crypto (Binance, OKX, any wallet)

1. In the Wallet tab pick the asset: **USDT on BNB Chain (BEP20)**, **X Layer** or
   **Solana**.
2. Copy the deposit address shown and send the exact amount from your exchange or
   wallet (on Binance/OKX use **Withdraw → USDT → that network**, network fees apply).
3. Paste the **transaction hash (TxID)** from your exchange's withdrawal history and
   the USD amount you sent.
4. The watcher checks the blockchain automatically — right address, confirmed, enough
   value — and your balance is credited in UGX at the live USD/UGX rate without anyone
   touching it. If you submit before the transfer confirms, the watcher keeps re-checking
   and credits you the moment it appears. Only a genuinely failed check (wrong address,
   no USDT to your address, amount far below what you declared) leaves the deposit for
   the operator's manual review, with an explorer link so you can show the transaction.
5. Each TxID can only be used once, and your account's daily deposit limit still
   applies.

## 3. How prices are set (know this before you trade)

- **Demand and supply move prices.** When many people buy, the price rises. When many
  people sell, it falls. The market constantly seeks its equilibrium, called **theta (θ)**.
- **Every fill has two costs:**
  - the **spread** — a small difference between the buy (ask) and sell (bid) price
    (roughly 0.4%–0.6%+);
  - **impact** — big orders move the price against you. A 2,000,000 UGX order pays more
    than a 20,000 UGX order for the same move.
- **Practical meaning:** after you open a position, the price must move **in your
  favour by roughly the spread + impact** before you break even. Fast in-and-out
  trading usually loses to these costs.

## 4. Placing your first trade (Trade tab)

1. Pick a market (e.g. MAIZE / BEANS).
2. Choose **BUY / Long** if you think the price will **rise**, or **SELL / Short** if
   you think it will **fall**. You can profit either way — and lose either way.
3. Choose **Market** (fills immediately at the current quote) or **Limit**
   (fills only if the price reaches your chosen level).
4. Enter the **amount in UGX** you want to trade.
5. Choose **leverage**: 1x (safest) up to 50x. Higher leverage is wiped out by smaller moves: 10x ≈ 9% move, 20x ≈ 4.5%, 50x ≈ 1.8%.
6. **Strongly recommended:** set a **Stop-loss** (auto-closes you at your maximum
   acceptable loss) and/or **Take-profit** (auto-closes at your target gain).
7. Tap **Place order**. Your fill price is shown in the confirmation.

### Leverage — read carefully

Leverage multiplies both profit AND loss. At 5x, a 10% move against you wipes out
**half** your margin; a ~18-20% move against you triggers **liquidation** (automatic
closure and you lose almost everything in that position). Beginners should stay at 1x.

### Liquidation

If your losses approach your margin (equity falls to ~10% of it), the position is
closed automatically. This protects the market but **the loss is yours**.

## 5. Managing open positions

- The **Trade tab** lists your open positions with live PnL (profit/loss) in UGX.
- **Close position** settles immediately: your margin returns plus/minus the PnL minus
  closing fees.
- **Pending orders** (limits) are listed with a ✕ to cancel any time.
- Stop-loss / take-profit levels are checked continuously by the system.

## 6. Simple Swap (easiest way in)

Not ready for charts? The **Swap tab** is one tap:
- **UGX → Commodity**: your shillings instantly become commodity exposure.
- **Commodity → UGX**: swap it back at the current price any time.
Same price rules, same risks — but no leverage, no charts, no orders to manage.

## 7. Earn tab (for money you are NOT trading)

- **Liquidity pools** — deposit UGX into a market's pool and earn a share of the fees
  other traders pay (30 bps of every trade, shared pro-rata). You can exit any time.
  Note: pools earn from fees, **not** from guaranteed interest.
- **Strategy Vaults (live)** — Harvest Protection, Range Income and Breakout. These are
  now real strategies that trade against the market: Harvest Protection holds maize with
  an automatic protective stop at −8%; Range Income earns while prices stay near their
  reference level; Breakout goes long/short when coffee escapes its recent range. Your
  stake is measured in **units** — its value moves with the strategy's results, up or
  down. The platform charges vaults a small performance fee on profits. Treat APY
  targets as **targets, not promises** — vaults can lose money.

### Practice mode (learn with funny money)

On the Trade tab, tick **🧪 Practice mode**. You get 1,000,000 UGX of practice money and
trade against the same live prices. Nothing real is at stake. Move to real trading when
your win rate looks respectable.

### Protecting you (limits)

- The market keeps **trading hours**: it opens **Monday 00:00** and closes **Saturday
  00:00** (Uganda time). Over the weekend you cannot open new trades or swaps, but you
  can still close positions you already have. Prices rest, then reopen Monday at the
  latest world market levels.
- Just like real commodity markets, prices can **jump suddenly** (⚡ shock badge) when
  big supply or demand pressure builds. A shock can **force-close positions that have
  lost 10% or more of their margin** at the shocked price — you get a notification, and
  the loss counts toward your daily −30% limit. Use lower leverage, set stop-losses, and
  never risk more than you can afford to lose.
- You can lose at most **30% of your day's starting equity** in one day — then trading
  pauses until tomorrow.
- Max position size is 20,000,000 UGX; new accounts are capped at **2x leverage** for
  their first 72 hours.
- Unverified accounts can deposit 50,000 UGX and withdraw 20,000 UGX per day. Verify
  your **National ID or Passport** in Settings to raise this to 5,000,000 UGX/day:
  the verification bots run a **live face check** (they compare your selfie with your
  document and reject anything not captured live). You get **3 free attempts** — after
  that a 5,000 UGX re-verification fee applies.
- House prices can never stray more than **±15% from the reference price** (shown on
  every market row) — you always know what "fair" is.
- Reference prices are **anchored to real world markets automatically**: the app pulls
  live corn, coffee, soybeans and rice futures plus the USD/UGX exchange rate and
  updates its references as world prices move (look for the 🌍 auto badge on market
  rows). The buying and selling of traders still decides where the price sits within
  the band from moment to moment.

## 8. Withdrawing your money

1. Wallet → **Withdraw** — payouts are **crypto only**:
   - Choose the asset (USDT on BNB Chain, X Layer or Solana), enter the amount in USD
     and **your own wallet address** (the address must match the network, e.g. an EVM
     address for BNB Chain / X Layer or a Solana address for USDT-SOL). A 1% network
     fee is deducted; the app shows what you receive. Minimum 10 USD.
2. **Confirm with your phrase** — type the 3 requested words. This proves it's you.
3. The operator pays your USDT on-chain from the Admin Treasury and approves the
   payout. Crypto payouts show a transaction link you can follow on the block
   explorer. Payouts are manual and can take time — plan ahead.

**Address safety:** if you paste a wrong address, the funds cannot be recovered —
blockchain payments are irreversible. Always copy the address from your wallet app,
never type it from memory, and check the first and last characters after pasting.

## 9. Fees (summary)

| Fee | Amount | Who gets it |
| --- | --- | --- |
| Trading/pool fee | 30 bps (0.30%) of each trade | Liquidity pool of that market |
| Treasury fee | 10 bps (0.10%) of each trade | Operator treasury |
| Spread + impact | varies (~0.4%–0.6%+ round trip) | The house |

## 10. Security — protect your phrase

- Your phrase **is** your account. Anyone with it can take your money.
- Write it on paper. Never store it in a photo, chat, or cloud note.
- We will **never** ask for all 12 words at once. Login and withdrawals always ask for
  only 3 random positions.
- **Lost your phrase = lost your account and funds.** There is no reset.

## 11. Golden rules

1. Only trade money you can afford to lose — **total loss is possible**.
2. Start with 1x leverage and small amounts.
3. Always set a stop-loss.
4. Don't chase losses. Prices can keep falling after you're out.
5. Understand spread + impact before trading frequently.
6. Withdraw profits to your crypto wallet instead of leaving them in the market.

---

*Questions or problems? Contact the operator. Trading on AGROTRADE is governed by the
[Terms & Conditions](TERMS.md).*
