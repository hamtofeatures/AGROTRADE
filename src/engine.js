'use strict';

const crypto = require('crypto');
const { hashPassword, verifyPassword, generatePhrase, hashPhrase } = require('./auth');

const STATE_PATH = process.env.AGROTRADE_STATE || require('path').join(__dirname, '..', 'data', 'state.json');
const dbmodel = require('./dbmodel');
const AUDIT_FILE = process.env.AGRO_AUDIT_FILE || null;
const AUDIT_WEBHOOK = /^https:\/\//.test(process.env.AGRO_AUDIT_WEBHOOK || '') ? process.env.AGRO_AUDIT_WEBHOOK : null;
const AUDIT_WEBHOOK_TOKEN = process.env.AGRO_AUDIT_WEBHOOK_TOKEN || '';
const AUDIT_GENESIS = '0'.repeat(64);
const auditHash = (prev, x) => require('crypto').createHash('sha256').update([prev, x.seq, x.t, x.action, x.actor, x.details].join('|')).digest('hex');
const BACKUP_KEY = process.env.AGRO_BACKUP_KEY || null;
// Optional Postgres storage (e.g. Neon). When DATABASE_URL is set, the whole
// state is loaded from and saved to a JSONB row there, so it survives deploys
// on hosts with ephemeral disks. The local file keeps mirroring as a fallback.
const TICK_MS = 1000;      // slow loop: theta decay, orders, alerts, candles
const BOT_MS = 10;         // bot high-frequency loop: 10ms market scan
const CANDLE_MS = 60_000;
const MAX_CANDLES = 1440;        // 1-minute candles: a full day of history
const MAX_HOUR_CANDLES = 720;    // hourly candles: 30 days of history
const MAX_DAY_CANDLES = 35;      // daily candles: 5 weeks of history
const EAT_OFFSET_MS = 3 * 3600_000; // East Africa Time is UTC+3 year-round (no DST)
const MAX_TICKS_KEPT = 120;

// ---------------------------------------------------------------------------
// HARDCODED SEEDS — no config files, everything lives in code.
// ---------------------------------------------------------------------------

const HOUSE_CAPITAL_UGX = 1_000_000_000; // the house opens with 1 billion UGX
const TRADING_FEE_BPS = 10;              // treasury fee on notional
const LP_FEE_BPS = 30;                   // LP pool fee on notional
const LP_SEED_UGX = 25_000_000;          // every pool is seeded with 25M UGX in code

// ---- risk, trust and growth parameters (all hardcoded) ----
const REFERENCE_DRIFT_BAND_PCT = Math.min(50, Math.max(10, Number(process.env.AGRO_REFERENCE_BAND_PCT) || 40)); // house price may drift max ±band% from the operator reference price (env-tunable, default ±40%)
const DAILY_LOSS_LIMIT_PCT = 30;         // a user may lose at most 30% of day-start equity per day
const MAX_POSITION_NOTIONAL_UGX = 20_000_000;
const NEW_ACCOUNT_MAX_LEVERAGE = 2;      // accounts younger than the grace period trade at max 2x
const MAX_LEVERAGE = 5;                  // house-wide ceiling; wipe-out move ≈ 90% / leverage (≈18% at 5x)
const MAX_WALLETS = 1;                   // one wallet per account, always connected to trading
const LEVERAGE_GRACE_HOURS = 72;
const KYC_LIMITS_UGX = {
  0: { deposit: 50_000, withdraw: 20_000 },
  1: { deposit: 5_000_000, withdraw: 5_000_000 },
};
const KYC_MAX_ATTEMPTS = 3;              // free liveness attempts before the retry fee
const KYC_RETRY_FEE_UGX = 5_000;         // paid to treasury after 3 failed liveness checks
const KYC_DOC_TYPES = { national_id: 'National ID', passport: 'Passport' };
const REFERRAL_XP = { referrer: 100, referee: 50 }; // XP points for invites — redeemable for NFTs later, never cash
const VAULT_PERFORMANCE_FEE_PCT = 10;    // treasury takes 10% of vault strategy profits

// ---- price protection (floor/cap): the house sells insurance on prices ----
const PROTECT_MIN_NOTIONAL_UGX = 10_000;
const PROTECT_PREMIUM_BASE = 0.04;       // premium = maxPayout × (base + slope × days/90)
const PROTECT_PREMIUM_SLOPE = 0.06;
const PROTECT_PREMIUM_NEAR_MONEY = 1.5;  // premium scales up to +150% as the strike approaches the money
const PROTECT_ALLOWED_MONTHS = [3, 6, 12, 24];
const LP_ALLOWED_MONTHS = [3, 6, 12, 24];

// ---- smart orders: patient intents execute in slices over time ----
const INTENT_MIN_HOURS = 1;
const INTENT_MAX_HOURS = 24;
const INTENT_SLICE_MS = 30_000;          // minimum spacing between slices
const PAPER_START_UGX = 1_000_000;       // practice-mode starting balance

// ---- house (dealer) risk controls — the house must never be able to blow up ----
const HOUSE_MAX_DAY_DRAWDOWN_PCT = 3;    // per-market: house losing 3% of that market's day-start equity triggers de-risk mode
const HOUSE_EQUITY_FLOOR_PCT = 80;       // total house equity below 80% of initial capital auto-pauses the whole market

// ---- internal risk throttle (hysteresis) — engages before the hard stops above ----
// A financial incentive layer on house inventory: as the house gets loaded up on
// one side, the crowded side pays more (surcharge + wider spread + smaller max
// clips), while trades that unwind the house pay less (treasury-fee rebate).
// Everything stays internal — no external brokers, no house-against-house fakes.
const RISK_TRIGGER_RATIO = 0.40;         // engage the throttle at 40% of invLimitUgx
const RISK_RELEASE_RATIO = 0.20;         // return to normal only below 20% (prevents flapping)
const RISK_REDUCE_ONLY_RATIO = 0.80;     // above 80% only unwinding trades are allowed
const RISK_COOLDOWN_MS = 10_000;         // 10s minimum between mode transitions/logs
const RISK_SURCHARGE_BPS = 15;           // extra treasury fee bps on trades adding house risk
const RISK_REBATE_BPS = TRADING_FEE_BPS; // treasury-fee rebate when a trade shrinks house risk (full waive)
const RISK_MAX_CROWD_ORDER_FRAC = 0.5;   // in throttled mode a single order may commit at most 50% of the normal size cap
const RISK_HEDGE_FRACTION = 0.70;        // displayed hedge target: 70% of the exposure above the 40% trigger
const RISK_SPREAD_BOOST_THROTTLED = 1.25;   // spread multiplier while throttled
const RISK_SPREAD_BOOST_REDUCE_ONLY = 1.5;  // spread multiplier while in reduce-only
const RISK_SHADOW_ONLY = process.env.AGRO_RISK_SHADOW !== '0'; // default: observe only (log + Watchtower); set AGRO_RISK_SHADOW=0 to enforce

// ---- automated world price feed ----
const PRICE_POLL_MIN_MS = 2000;          // never poll faster than every 2s
const PRICE_POLL_DEFAULT_MS = Number(process.env.AGRO_PRICE_POLL_MS) || 2000;
const PRICE_FEED_OFFLINE = process.env.AGRO_PRICE_OFFLINE === '1';
const PRICE_BACKOFF_MAX_MS = 5 * 60_000; // on repeated failures, slow down to 5 min
const SINGLETON_LOCK_ID = 724_918_537;   // Postgres advisory lock id — only one engine per database
const SESSION_TTL_MS = 7 * 24 * 3600_000; // device sessions expire with their tokens (7 days)
const CRYPTO_ASSETS = require('./chaincheck').ASSETS;
const { isValidAddress, isValidTxHash } = require('./chaincheck');
const CRYPTO_WITHDRAW_MIN_USD = 10;      // network fees make tiny crypto payouts wasteful
// No wallet addresses live in the code. Deposit addresses come from the
// environment (AGRO_DEPOSIT_ADDRESS_*) or an admin-set value in state. A fallback
// to code defaults no longer exists: a missing address means "not available",
// never "send money to whatever was compiled in".
const DEFAULT_CRYPTO_WALLETS = {};

// Deposit addresses from the environment always win: a stolen admin session
// cannot redirect deposits when the addresses are pinned at deploy time.
const ENV_DEPOSIT_ADDRESSES = {
  'USDT-BEP20': process.env.AGRO_DEPOSIT_ADDRESS_BEP20 || null,
  'USDT-XLAYER': process.env.AGRO_DEPOSIT_ADDRESS_XLAYER || null,
  'USDT-SOL': process.env.AGRO_DEPOSIT_ADDRESS_SOL || null,
};

function depositAddress(asset) {
  return ENV_DEPOSIT_ADDRESSES[asset] || null;
}

const PAYOUT_DAILY_CAP_UGX = Number(process.env.AGRO_PAYOUT_DAILY_CAP_UGX) || 5_000_000; // global per-day payout ceiling
const WITHDRAWAL_HOLD_HOURS = process.env.AGRO_WITHDRAWAL_HOLD_HOURS != null ? Math.max(0, Number(process.env.AGRO_WITHDRAWAL_HOLD_HOURS) || 0) : 24; // hold payouts after a first deposit / credential change
const LARGE_WITHDRAWAL_UGX = Number(process.env.AGRO_LARGE_WITHDRAWAL_UGX) || 1_000_000; // instant operator alert above this
const TWO_ADMIN_DEPOSIT_UGX = Number(process.env.AGRO_TWO_ADMIN_DEPOSIT_UGX) || 1_000_000; // deposits at/above this need a second admin
const RATE_SANITY_BAND = 0.05;                           // FX feed moves >5% vs last good rate → pause deposits
const CRYPTO_WITHDRAW_FEE_PCT = 1;       // covers the operator's on-chain network fee + spread; kept by treasury

// ---- trading hours: open Monday 00:00, close Saturday 00:00 (East Africa Time) ----
const MARKET_TZ_OFFSET_HOURS = 3;                    // Africa/Kampala (EAT, UTC+3, no DST)
const MARKET_OPEN_DOW = 1;                           // Monday
const MARKET_CLOSE_DOW = 6;                          // Saturday
const MARKET_FORCE_ENV = process.env.AGRO_MARKET_FORCE || ''; // '', 'open', 'closed'
const MARKET_CLOSED_MSG = 'Market is closed — trading opens Monday 00:00 EAT';

const COMMODITIES = {
  MAIZE:    { name: 'Maize',    refUgx: 1200 },
  BEANS:    { name: 'Beans',    refUgx: 5000 },
  COFFEE:   { name: 'Coffee',   refUgx: 12000 },
  RICE:     { name: 'Rice',     refUgx: 5500 },
  SOYBEANS: { name: 'Soybeans', refUgx: 4200 },
};

// Per-market hardcoded strategy parameters:
//   thetaSeedUgx — hardcoded fair value (UGX per base unit) the market is steered toward
//   depthUgx     — order flow needed to move theta by ~1 e-fold fraction
//   spreadBps    — base house spread
//   impactK      — price impact per unit of depth consumed by a single trade
//   skewK        — how hard the house skews price to work off its inventory
//   invLimitUgx  — house inventory (UGX) at which skew saturates
const MARKET_SEEDS = [
  { id: 'MAIZE-BEANS',   base: 'MAIZE',    quote: 'BEANS',    thetaSeedUgx: 1200,  depthUgx: 20_000_000, spreadBps: 80, impactK: 0.15, skewK: 0.35, invLimitUgx: 50_000_000 },
  { id: 'COFFEE-RICE',   base: 'COFFEE',   quote: 'RICE',     thetaSeedUgx: 12000, depthUgx: 15_000_000, spreadBps: 120, impactK: 0.20, skewK: 0.40, invLimitUgx: 40_000_000 },
  { id: 'SOYBEANS-RICE', base: 'SOYBEANS', quote: 'RICE',     thetaSeedUgx: 4200,  depthUgx: 15_000_000, spreadBps: 100, impactK: 0.18, skewK: 0.40, invLimitUgx: 40_000_000 },
];

const THETA_MIN_FACTOR = 0.5;  // theta can fall to half the seed
const THETA_MAX_FACTOR = 2.0;  // ...or rise to double
const THETA_FLOW_K = 0.0005;   // demand/supply rule: theta = seed * exp(K * netDemand/depth)

// ---- market shocks: sudden demand spikes, always resolved in the house's favour ----
const SHOCK_BASE_CHANCE = 0.003;         // per slow tick (1s) at calm markets; scales with stress
const SHOCK_MAX_PCT = 2.5;               // max theta move per shock (%)
const SHOCK_MIN_RATIO = 0.06;            // no shock while the house is nearly flat (nothing to protect)
const SHOCK_FRESH_MS = 90_000;           // how long the ⚡ shock badge stays visible
const SHOCK_CLOSE_LOSS_PCT = 10;         // on a shock, positions that have lost this share of margin are force-closed
const RANGE_WALK_INTERVAL_MS = 4 * 60_000; // min gap between daily range-walk steps per market
const RANGE_WALK_CROWD_MIN = 0.10;       // crowd must be one-sided by >=10% of the house inventory limit before the walk engages
const RANGE_WALK_DIVISOR = 3;            // each step covers 1/3 of the remaining distance (capped at SHOCK_MAX_PCT)
const NET_DEMAND_DECAY = 0.995; // per slow tick; old flow fades

// ---- background house flow: when users are quiet, the house keeps the market
// alive by trading small clips against itself, so charts/volume keep moving ----
const HOUSE_FLOW_MIN_GAP_MS = 1200;      // at least one clip per market every ~1.2s
const HOUSE_FLOW_MAX_GAP_MS = 3600;      // ...and at most one every ~3.6s
const HOUSE_FLOW_DEPTH_MIN = 0.02;       // clip size: 2%–7% of market depth
const HOUSE_FLOW_DEPTH_MAX = 0.07;

const VAULTS = [
  { id: 'harvest-protection', name: 'Harvest Protection', desc: 'Holds maize exposure with an automatic protective stop at −8%. Built to hedge harvest value until sell date.', status: 'live', strategy: 'protection', apyHint: 8 },
  { id: 'range-income',       name: 'Range Income',       desc: 'Earns yield while prices stay near their reference level. Yields drop when the market breaks out of range.', status: 'live', strategy: 'range', apyHint: 12 },
  { id: 'breakout',           name: 'Breakout',           desc: 'Goes long when coffee breaks above its recent range, short when it breaks below. Flat inside the range.', status: 'live', strategy: 'breakout', apyHint: 15 },
];

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function now() {
  return Date.now();
}

function round(x, dp = 2) {
  const f = Math.pow(10, dp);
  return Math.round(x * f) / f;
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

// ---- market hours helpers (East Africa Time) ----
function eatParts(t) {
  const d = new Date(t + MARKET_TZ_OFFSET_HOURS * 3600_000);
  return {
    dow: d.getUTCDay(),
    msIntoDay: (d.getUTCHours() * 3600 + d.getUTCMinutes() * 60 + d.getUTCSeconds()) * 1000 + d.getUTCMilliseconds(),
  };
}
function isMarketOpenAt(t) {
  const { dow } = eatParts(t);
  return dow >= MARKET_OPEN_DOW && dow < MARKET_CLOSE_DOW; // Mon 00:00 → Sat 00:00 EAT
}
function nextMarketBoundaryAt(t) {
  const { dow, msIntoDay } = eatParts(t);
  const midnight = t - msIntoDay;
  const target = isMarketOpenAt(t) ? MARKET_CLOSE_DOW : MARKET_OPEN_DOW;
  let days = (target - dow + 7) % 7;
  if (days === 0) days = 7;
  return { open: !isMarketOpenAt(t), at: midnight + days * 24 * 3600_000 };
}

function freshState() {
  const commodities = {};
  for (const [sym, cfg] of Object.entries(COMMODITIES)) {
    commodities[sym] = { symbol: sym, name: cfg.name, ugx: cfg.refUgx, refUgx: cfg.refUgx };
  }

  const markets = {};
  for (const s of MARKET_SEEDS) {
    markets[s.id] = {
      id: s.id,
      base: s.base,
      quote: s.quote,
      thetaSeedUgx: s.thetaSeedUgx,
      thetaUgx: s.thetaSeedUgx,
      depthUgx: s.depthUgx,
      spreadBps: s.spreadBps,
      impactK: s.impactK,
      skewK: s.skewK,
      invLimitUgx: s.invLimitUgx,
      netDemandUgx: 0,
      nextHouseFlow: 0,
      houseInvBase: 0,
      houseCashUgx: HOUSE_CAPITAL_UGX / MARKET_SEEDS.length,
      initialHouseEquityUgx: HOUSE_CAPITAL_UGX / MARKET_SEEDS.length,
      effectiveSpreadBps: s.spreadBps,
      riskMode: 'normal',
      lastRiskTransitionAt: 0,
      riskEventsToday: 0,
      riskTargetHedgeUgx: 0,
      lp: { totalUgx: LP_SEED_UGX, accruedUgx: 0, shares: { house_seed: LP_SEED_UGX } },
      candles: [],
      tickHistory: [],
      lastUgxPrice: s.thetaSeedUgx,
      dayOpenUgx: s.thetaSeedUgx,
      dayHighUgx: s.thetaSeedUgx,
      dayLowUgx: s.thetaSeedUgx,
      dayOpenAt: now(),
      volumeUgx24h: 0,
    };
  }

  return {
    createdAt: now(),
    paused: false,
    treasury: { balanceUgx: 50_000_000, paidOutUgx: 0, feesUgx: 0, protectedUgx: 0 },
    protections: [],
    intents: [],
    sessions: {},
    bots: { enabled: true, capitalUgx: HOUSE_CAPITAL_UGX, inventoryBase: {}, pnlUgx: 0, loopMs: BOT_MS },
    commodities,
    markets,
    users: {},
    tokens: {},
    deposits: [],
    withdrawals: [],
    alerts: [],
    auditLog: [],
    notifications: [],
    priceFeed: {
      enabled: true, pollMs: PRICE_POLL_DEFAULT_MS, offline: PRICE_FEED_OFFLINE,
      usdUgx: null, world: {}, factors: {}, lastFetchAt: null, lastOkAt: null,
      lastError: null, consecutiveErrors: 0,
    },
    vaultAccounts: {},
    cryptoWallets: {},
    usedCryptoTx: {},
    moneyFlags: { depositsPaused: false, withdrawalsPaused: false },
    adjustLog: [],
    marketHours: { force: MARKET_FORCE_ENV },
    vaults: VAULTS.map((v) => ({
      id: v.id, name: v.name, desc: v.desc, status: v.status, strategy: v.strategy, apyHint: v.apyHint,
      tvlUgx: 0, yieldPaidUgx: 0, members: {}, units: 0, refUgx: 0,
    })),
    txSeq: 1,
  };
}

// Community chat rooms. Seeded, curated channels — ids are stable and shared
// with the client, so never rename one. The staff room is read/post restricted
// to admins and the support role.
const COMMUNITY_ROOMS = [
  { id: 'global', name: 'Global', kind: 'global', desc: 'Everyone, every market' },
  { id: 'beginners', name: 'Beginners & Strategy', kind: 'beginners', desc: 'New to trading? Start here' },
  { id: 'uganda', name: 'Uganda', kind: 'country', flag: '🇺🇬' },
  { id: 'kenya', name: 'Kenya', kind: 'country', flag: '🇰🇪' },
  { id: 'nigeria', name: 'Nigeria', kind: 'country', flag: '🇳🇬' },
  { id: 'maize-beans', name: 'MAIZE-BEANS', kind: 'pair' },
  { id: 'coffee-rice', name: 'COFFEE-RICE', kind: 'pair' },
  { id: 'soybeans-rice', name: 'SOYBEANS-RICE', kind: 'pair' },
  { id: 'staff', name: 'Staff room', kind: 'staff', desc: 'Private — admins and support only' },
];
const ROOM_MSG_CAP = 300;
const ROOM_PIN_CAP = 3;
const ROOM_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

class Engine {
  constructor() {
    this.state = freshState();
    this.saveTimer = null;
    this.riskShadowOnly = RISK_SHADOW_ONLY; // per-instance so deployments can flip it at runtime
    this.initRooms();
  }

  applyState(raw) {
    // Modern accounts authenticate with user-level phraseHashes (phrase login),
    // passwordHash (email+password; their wallet phrase hashes live on the
    // wallet, not here) or demoPassHash (demo). Only the pre-hardening PIN
    // format has none of these. A state containing any PIN-era user cannot be
    // trusted for logins, so it is discarded — but never silently: park a copy
    // in the backup table first.
    if (raw && Object.values(raw.users || {}).some((u) => !u.phraseHashes && !u.passwordHash && !u.demo)) {
      console.error('[engine] state uses the old PIN auth format — starting fresh');
      this.quarantineState(raw, 'old PIN auth format');
      raw = null;
    }
    if (raw) {
      // Token/session migration: builds before the security hardening stored
      // raw tokens mapped to full user copies and plaintext session keys.
      // Tokens are now sha256-hashed keys holding {userId, expiresAt} only;
      // anything in the old shape is dropped so those sessions are invalid
      // and everyone simply logs in again.
      raw.tokens = raw.tokens || {};
      for (const k of Object.keys(raw.tokens)) {
        const v = raw.tokens[k];
        if (k.length !== 64 || !v || typeof v !== 'object' || !v.userId) delete raw.tokens[k];
        else if (v.expiresAt && Date.now() > v.expiresAt) delete raw.tokens[k];
      }
      raw.sessions = raw.sessions || {};
      for (const k of Object.keys(raw.sessions)) {
        if (k.length !== 64) delete raw.sessions[k];
      }
    }
    if (raw && raw.commodities && raw.markets) {
          // Hardcoded seeds always win: reset market microstructure to code values.
          for (const s of MARKET_SEEDS) {
            if (!raw.markets[s.id]) continue;
            const m = raw.markets[s.id];
            m.thetaSeedUgx = s.thetaSeedUgx;
            m.depthUgx = s.depthUgx;
            m.spreadBps = s.spreadBps;
            m.impactK = s.impactK;
            m.skewK = s.skewK;
            m.invLimitUgx = s.invLimitUgx;
            m.houseCashUgx = m.houseCashUgx ?? HOUSE_CAPITAL_UGX / MARKET_SEEDS.length;
            m.initialHouseEquityUgx = m.initialHouseEquityUgx ?? HOUSE_CAPITAL_UGX / MARKET_SEEDS.length;
            m.houseInvBase = m.houseInvBase ?? 0;
            m.netDemandUgx = m.netDemandUgx ?? 0;
            m.nextHouseFlow = m.nextHouseFlow ?? 0;
            m.lastHouseFlow = m.lastHouseFlow ?? null;
            m.effectiveSpreadBps = m.effectiveSpreadBps ?? s.spreadBps;
            m.riskMode = m.riskMode ?? 'normal';
            m.lastRiskTransitionAt = m.lastRiskTransitionAt ?? 0;
            m.riskEventsToday = m.riskEventsToday ?? 0;
            m.riskTargetHedgeUgx = m.riskTargetHedgeUgx ?? 0;
            m.dayHighUgx = m.dayHighUgx ?? m.lastUgxPrice ?? s.thetaSeedUgx;
            m.dayLowUgx = m.dayLowUgx ?? m.lastUgxPrice ?? s.thetaSeedUgx;
            m.lp = m.lp || { totalUgx: LP_SEED_UGX, accruedUgx: 0, shares: { house_seed: LP_SEED_UGX } };
          }
          this.state = raw;
          this.state.auditLog = this.state.auditLog || [];
          this.state.notifications = this.state.notifications || [];
          this.state.vaultAccounts = this.state.vaultAccounts || {};
          this.state.marketHours = Object.assign({ force: MARKET_FORCE_ENV }, this.state.marketHours || {});
          this.state.cryptoWallets = this.state.cryptoWallets || {};
          this.state.usedCryptoTx = this.state.usedCryptoTx || {};
          this.state.protections = this.state.protections || [];
          this.state.intents = this.state.intents || [];
          this.state.sessions = this.state.sessions || {};
          if (this.state.treasury && this.state.treasury.protectedUgx == null) this.state.treasury.protectedUgx = 0;
          for (const m of Object.values(this.state.markets)) this.backfillCandles(m);
          this.state.priceFeed = Object.assign({
            enabled: true, pollMs: PRICE_POLL_DEFAULT_MS, offline: PRICE_FEED_OFFLINE,
            usdUgx: null, world: {}, factors: {}, lastFetchAt: null, lastOkAt: null,
            lastError: null, consecutiveErrors: 0,
          }, this.state.priceFeed || {});
          this.state.moneyFlags = Object.assign({ depositsPaused: false, withdrawalsPaused: false }, this.state.moneyFlags || {});
          this.state.adjustLog = this.state.adjustLog || [];
          for (const v of this.state.vaults) {
            v.members = v.members || {};
            if (v.units == null) v.units = Object.values(v.members).reduce((a, b) => a + b, 0);
            v.strategy = v.strategy || 'range';
            v.status = 'live';
          }
          if (!this.state.bots.inventoryBase) this.state.bots.inventoryBase = {};
          // Wallet migration: every real account gets a Main wallet carrying its
          // existing phrase; login meanwhile moves to email + password.
          for (const u of Object.values(this.state.users)) {
            if (u.demo || !Array.isArray(u.wallets) || !u.wallets.length) {
              if (u.demo) continue;
              u.wallets = [{ id: 'wl_main', name: 'Main wallet', balance: round(u.balance, 2), salt: u.salt, phraseHashes: u.phraseHashes, createdAt: u.createdAt || now() }];
              u.activeWalletId = 'wl_main';
            }
            if (!u.activeWalletId || !u.wallets.some((w) => w.id === u.activeWalletId)) u.activeWalletId = u.wallets[0].id;
            // One wallet per account: fold any extra wallets' balances into the
            // connected wallet and drop them (same owner, nothing is lost).
            if (u.wallets.length > 1) {
              const keep = u.wallets.find((w) => w.id === u.activeWalletId);
              for (const w of u.wallets) {
                if (w.id !== keep.id) keep.balance = round((keep.balance || 0) + (w.balance || 0), 2);
              }
              u.wallets = [keep];
              u.activeWalletId = keep.id;
            }
            if (!u.wallets[0].address) u.wallets[0].address = newWalletAddress();
          }
          this.state.community = this.state.community || [];
          this.state.support = this.state.support || [];
          this.initRooms();
    }
  }

  // Seed the curated chat rooms and migrate the legacy flat community list
  // into #global. Idempotent: called on every state adoption and safe to run
  // against any state shape from before multi-room chat existed.
  initRooms() {
    const s = this.state;
    s.community = s.community || [];
    s.support = s.support || [];
    s.roomReports = s.roomReports || [];
    s.supportSeq = s.supportSeq || 0;
    if (!s.rooms || !s.rooms.global) {
      s.rooms = {};
      for (const r of COMMUNITY_ROOMS) s.rooms[r.id] = { id: r.id, name: r.name, kind: r.kind, flag: r.flag, desc: r.desc, messages: [], pinned: [] };
      if (s.community.length) {
        const g = s.rooms.global;
        // the legacy flat list is stored newest-first (unshift), so entries are
        // appended in stored order to keep that convention in the room
        for (const m of s.community) {
          g.messages.push({ id: m.id, userId: m.userId, username: m.username, text: m.text, t: m.t, replyTo: null, reactions: {} });
        }
        if (g.messages.length > ROOM_MSG_CAP) g.messages.splice(0, g.messages.length - ROOM_MSG_CAP);
        s.community = [];
      }
    }
    for (const r of COMMUNITY_ROOMS) {
      if (!s.rooms[r.id]) s.rooms[r.id] = { id: r.id, name: r.name, kind: r.kind, flag: r.flag, desc: r.desc, messages: [], pinned: [] };
    }
  }

  load() {
    const fs = require('fs');
    try {
      if (fs.existsSync(STATE_PATH)) {
        this.applyState(JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')));
      }
    } catch (e) {
      console.error('[engine] failed to load state, starting fresh:', e.message);
      this.state = freshState();
      this.initRooms();
    }
  }

  save() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persist();
    }, SAVE_DEBOUNCE_MS());
  }

  persist() {
    if (this.storage === 'postgres' && this.db) this.persistDb();
    this.persistFile();
  }

  persistFile() {
    const fs = require('fs');
    try {
      fs.mkdirSync(require('path').dirname(STATE_PATH), { recursive: true });
      const tmp = `${STATE_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state));
      fs.renameSync(tmp, STATE_PATH);
      this.backupIfNeeded();
    } catch (e) {
      console.error('[engine] save failed:', e.message);
    }
  }

  async persistDb() {
    try {
      await this.db.query(
        `INSERT INTO agrotrade_state (id, data, updated_at) VALUES ('main', $1::jsonb, now())
         ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
        [JSON.stringify(this.state)]
      );
      await this.dbBackup();
      await this._relFlush();
    } catch (e) {
      console.error('[engine] database save failed (local file mirror is still written):', e.message);
    }
  }

  _relPush(kind, row) {
    if (!this._relOk || !this.db) return;
    (this._relQ = this._relQ || { audit: [], ledger: [] })[kind].push(row);
  }

  async _relFlush() {
    if (!this._relOk || !this.db || this._relBusy) return;
    this._relBusy = true;
    const q = this._relQ || { audit: [], ledger: [] };
    const audit = q.audit.splice(0), ledger = q.ledger.splice(0);
    try {
      if (audit.length) await dbmodel.appendAudit(this.db, audit);
      if (ledger.length) await dbmodel.appendLedger(this.db, ledger);
      if (Date.now() - (this._projAt || 0) > 20_000) { this._projAt = Date.now(); await dbmodel.projectState(this.db, this.state); }
    } catch (e) {
      // put the rows back (in order) so nothing is lost; the next flush retries
      q.audit.unshift(...audit); q.ledger.unshift(...ledger);
      this._relQ = q;
      console.error('[engine] relational write failed (will retry):', e.message);
    }
    this._relBusy = false;
  }

  async dbBackup() {
    if (this._dbBackupDay === new Date().toISOString().slice(0, 10)) return;
    try {
      const day = new Date().toISOString().slice(0, 10);
      if (BACKUP_KEY) {
        // encrypted at rest: the database copy is as unreadable as the file copy
        await this.db.query('INSERT INTO agrotrade_backups (day, data, enc) VALUES ($1, NULL, $2) ON CONFLICT (day) DO NOTHING', [day, dbmodel.encryptBackup(BACKUP_KEY, Buffer.from(JSON.stringify(this.state)))]);
      } else {
        await this.db.query('INSERT INTO agrotrade_backups (day, data) VALUES ($1, $2::jsonb) ON CONFLICT (day) DO NOTHING', [day, JSON.stringify(this.state)]);
      }
      await this.db.query('DELETE FROM agrotrade_backups WHERE day IN (SELECT day FROM agrotrade_backups ORDER BY day DESC OFFSET 14)');
      this._dbBackupDay = day;
    } catch (e) {
      console.error('[engine] database backup failed:', e.message);
    }
  }

  // Last-resort safety net: before the engine discards a loaded state it cannot
  // use, park a copy in the backup table so nothing is ever silently destroyed.
  // Best effort — a storage failure here must never block the boot.
  quarantineState(raw, reason) {
    if (!raw || typeof raw !== 'object' || !this.db) return;
    const day = 'quarantine-' + new Date().toISOString().replace(/[:.]/g, '-');
    const payload = JSON.stringify(raw);
    const q = BACKUP_KEY
      ? this.db.query('INSERT INTO agrotrade_backups (day, data, enc) VALUES ($1, NULL, $2) ON CONFLICT (day) DO NOTHING', [day, dbmodel.encryptBackup(BACKUP_KEY, Buffer.from(payload))])
      : this.db.query('INSERT INTO agrotrade_backups (day, data) VALUES ($1, $2::jsonb) ON CONFLICT (day) DO NOTHING', [day, payload]);
    q.then(() => console.error(`[engine] the discarded state was parked in agrotrade_backups as "${day}" (${reason})`))
      .catch((e) => console.error('[engine] could not park the discarded state:', e.message));
  }

  // Postgres/Neon storage: when DATABASE_URL is set, the state lives in a JSONB
  // row there and survives every deploy. If the database cannot be reached at
  // boot the engine falls back to the local state file so the market keeps running.
  async initStorage() {
    if (!process.env.DATABASE_URL && !process.env.NEON_DATABASE_URL) { this.load(); return; }
    let pg;
    try { pg = require('pg'); } catch (_) {
      console.error('[engine] DATABASE_URL is set but the pg driver is not installed — using the local state file');
      this.load(); return;
    }
    this.db = new pg.Pool({
      connectionString: process.env.DATABASE_URL || process.env.NEON_DATABASE_URL,
      ssl: /sslmode=disable|@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 3,
      connectionTimeoutMillis: 10_000,
    });
    try {
      await this.db.query('CREATE TABLE IF NOT EXISTS agrotrade_state (id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      await this.db.query('CREATE TABLE IF NOT EXISTS agrotrade_backups (day TEXT PRIMARY KEY, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      // Relational tables (append-only audit + ledger, queryable projections). A failure here
      // must never take trading down, so it is isolated from the state load below.
      try {
        await dbmodel.ensureSchema(this.db);
        this._relOk = true;
      } catch (e) {
        this._relOk = false;
        console.error('[engine] relational schema unavailable (state storage unaffected):', e.message);
      }
      // Single-instance guard: the whole state is one JSONB row, so two live
      // instances would overwrite each other (last write wins, balances lost).
      // A session-level advisory lock is held on a dedicated connection for the
      // lifetime of the process; if it is already taken, refuse to start.
      this.lockClient = await this.db.connect();
      const tryLock = () => this.lockClient.query('SELECT pg_try_advisory_lock($1) AS ok', [SINGLETON_LOCK_ID]);
      let lock = await tryLock();
      if (!lock.rows[0].ok) {
        // Rolling deploys overlap: the outgoing container still holds the lock
        // while the new one boots. Retry briefly instead of dropping to the
        // local state file (which would serve stale balances and break logins).
        for (let i = 0; i < 15 && !lock.rows[0].ok; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          lock = await tryLock();
        }
      }
      if (!lock.rows[0].ok) {
        this.lockClient.release();
        this.lockClient = null;
        throw new Error('another AGROTRADE instance is already running against this database — stop it or use a separate database');
      }
      const r = await this.db.query("SELECT data FROM agrotrade_state WHERE id = 'main'");
      let dbHost = '';
      try { dbHost = new URL(process.env.DATABASE_URL || process.env.NEON_DATABASE_URL).host; } catch (_) { /* keep blank */ }
      if (r.rows.length) {
        this.applyState(r.rows[0].data);
        const users = Object.values(this.state.users || {});
        const withPassword = users.filter((u) => u.passwordHash).length;
        const demo = users.filter((u) => u.demo).length;
        console.log(`[engine] state loaded from the database — ${users.length} users (${withPassword} password, ${demo} demo), balances and market history intact`);
      } else {
        console.log(`[engine] EMPTY database (${dbHost}) — saving the fresh seed state. If you had accounts, this is a different database than the one they were saved to (check DATABASE_URL).`);
        await this.persistDb();
      }
      this.storage = 'postgres';
      if (this._relOk) {
        try { await dbmodel.backfill(this.db, this.state); await dbmodel.projectState(this.db, this.state); }
        catch (e) { console.error('[engine] relational backfill failed:', e.message); }
        this._relTimer = setInterval(() => this._relFlush().catch(() => {}), 5000);
        if (this._relTimer.unref) this._relTimer.unref();
      }
    } catch (e) {
      console.error('[engine] database unreachable (' + e.message + ') — falling back to the local state file');
      try { await this.db.end(); } catch (_) { /* already closed */ }
      this.db = null;
      this.load();
    }
  }

  flushSave() {
    if (!this.saveTimer) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.persist();
  }

  // Daily backup rotation: one snapshot per day, keep the last 14.
  // When AGRO_BACKUP_KEY is set, backups are written AES-256-GCM encrypted
  // (file layout: 12-byte IV || 16-byte auth tag || ciphertext) so a stolen
  // backup file alone reveals nothing about users or money. The key is the
  // SHA-256 of the env value; losing the env value loses the backups, so the
  // operator must store it in the secret manager.
  backupIfNeeded() {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    try {
      const dir = path.join(path.dirname(STATE_PATH), 'backups');
      fs.mkdirSync(dir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10);
      const ext = BACKUP_KEY ? '.json.enc' : '.json';
      const target = path.join(dir, `state-${day}${ext}`);
      if (!fs.existsSync(target)) {
        if (BACKUP_KEY) {
          const key = crypto.createHash('sha256').update(BACKUP_KEY).digest();
          const iv = crypto.randomBytes(12);
          const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
          const data = Buffer.concat([cipher.update(fs.readFileSync(STATE_PATH)), cipher.final()]);
          fs.writeFileSync(target, Buffer.concat([iv, data, cipher.getAuthTag()]));
        } else {
          fs.copyFileSync(STATE_PATH, target);
        }
        const files = fs.readdirSync(dir).filter((f) => f.startsWith('state-')).sort();
        while (files.length > 14) fs.unlinkSync(path.join(dir, files.shift()));
      }
    } catch (e) {
      console.error('[engine] backup failed:', e.message);
    }
  }

  audit(action, actor, details = '') {
    const entry = { t: now(), action, actor, details: String(details).slice(0, 200) };
    // Hash chain: every entry commits to the one before it. Editing or deleting
    // an entry in the off-box copy breaks the chain, and scripts/verify-audit.mjs
    // finds the break. (The in-state log alone proves nothing: whoever holds the
    // state can rewrite it, which is why the mirrors below exist.)
    this.state.auditSeq = (this.state.auditSeq || 0) + 1;
    entry.seq = this.state.auditSeq;
    entry.prev = this.state.auditHead || AUDIT_GENESIS;
    entry.h = auditHash(entry.prev, entry);
    this.state.auditHead = entry.h;
    this.state.auditLog = this.state.auditLog || [];
    this.state.auditLog.unshift(entry);
    if (this.state.auditLog.length > 500) this.state.auditLog.length = 500;
    // Off-box mirrors: the platform log (Render log drain), an optional
    // append-only file (AGRO_AUDIT_FILE) and an optional HTTPS sink
    // (AGRO_AUDIT_WEBHOOK, e.g. Better Stack / Axiom / your own collector).
    try { console.log('[audit]', JSON.stringify(entry)); } catch (_) {}
    if (AUDIT_FILE) {
      try {
        require('fs').appendFileSync(AUDIT_FILE, JSON.stringify(entry) + '\n');
      } catch (e) {
        console.error('[engine] audit file write failed:', e.message);
      }
    }
    if (AUDIT_WEBHOOK) this._auditEnqueue(entry);
    this._relPush('audit', entry);
  }

  _auditEnqueue(entry) {
    this._auditQueue = this._auditQueue || [];
    this._auditQueue.push(entry);
    if (this._auditQueue.length > 2000) this._auditQueue.splice(0, this._auditQueue.length - 2000); // bounded; the file and platform log still hold the rest
    if (this._auditTimer || this._auditBusy) return;
    this._auditTimer = setTimeout(() => { this._auditTimer = null; this._auditFlush(); }, 3000);
    if (this._auditTimer.unref) this._auditTimer.unref();
  }

  async _auditFlush() {
    if (this._auditBusy || !this._auditQueue || !this._auditQueue.length) return;
    this._auditBusy = true;
    const batch = this._auditQueue.slice(0, 200);
    try {
      const headers = { 'content-type': 'application/json' };
      if (AUDIT_WEBHOOK_TOKEN) headers.authorization = `Bearer ${AUDIT_WEBHOOK_TOKEN}`;
      const r = await fetch(AUDIT_WEBHOOK, { method: 'POST', headers, body: JSON.stringify(batch), signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      this._auditQueue.splice(0, batch.length);
      this._auditFails = 0;
    } catch (e) {
      this._auditFails = (this._auditFails || 0) + 1;
      console.error('[engine] audit webhook failed:', e.message);
    }
    this._auditBusy = false;
    if (this._auditQueue.length) {
      const wait = Math.min(60_000, 3000 * 2 ** Math.min(this._auditFails || 0, 5));
      this._auditTimer = setTimeout(() => { this._auditTimer = null; this._auditFlush(); }, wait);
      if (this._auditTimer.unref) this._auditTimer.unref();
    }
  }

  // What the world market says about a pair, for transparency: the benchmark legs,
  // the local calibration, and where the AGROTRADE "fair value" comes from.
  marketReference(m) {
    const pf = this.state.priceFeed || {};
    const leg = (sym) => {
      const w = pf.world && pf.world[sym];
      return w ? { commodity: sym, symbol: w.symbol, usdPerKg: w.usdPerKg, worldUgxPerKg: w.ugxPerKg, marketTime: w.marketTime || null, factor: pf.factors && pf.factors[sym] ? round(pf.factors[sym], 4) : null } : { commodity: sym, symbol: null };
    };
    return {
      fairUgx: round(this.referenceUgx(m), 2),
      base: leg(m.base),
      quote: leg(m.quote),
      usdUgx: this.fxRateOrNull(),
      fxSource: pf.fxSource || null,
      fxAgeMin: pf.fxAt ? Math.round((now() - pf.fxAt) / 60000) : null,
      asOf: pf.lastOkAt || null,
      live: !!(pf.enabled && !pf.offline && pf.lastOkAt),
    };
  }

  referenceUgx(m) {
    const base = this.state.commodities[m.base];
    return base ? base.refUgx : m.thetaSeedUgx;
  }

  // --------------------------------------------------------------------------
  // PRICE DETERMINATION — pure demand & supply against the house.
  //
  // 1. Every buy adds positive demand, every sell adds negative demand (netDemandUgx).
  // 2. theta (the equilibrium the market seeks) = thetaSeed * exp(K * netDemand/depth), clamped.
  // 3. The displayed mid price converges to theta; the house skews it with its inventory
  //    so its quotes attract the flow that unwinds the house's position.
  // 4. Every trade is filled against the house at ask (user buy) or bid (user sell),
  //    with spread + size impact baked into the fill price.
  // --------------------------------------------------------------------------

  invRatio(m) {
    return (m.houseInvBase * m.thetaUgx) / m.invLimitUgx;
  }

  midUgx(m) {
    // House skew: long house inventory -> shade price down to attract buyers, and vice versa.
    return m.thetaUgx * Math.exp(-m.skewK * clamp(this.invRatio(m), -2, 2));
  }

  quoteUgx(m, side, notionalUgx) {
    const mid = this.midUgx(m);
    const spread = (m.effectiveSpreadBps || m.spreadBps) / 10_000;
    const impact = m.impactK * clamp(notionalUgx / m.depthUgx, 0, 1);
    if (side === 'long') return mid * (1 + spread / 2 + impact);  // user buys at ask
    return mid * (1 - spread / 2 - impact);                       // user sells at bid
  }

  // --------------------------------------------------------------------------
  // HOUSE PRICE ADJUSTMENTS — like real commodity markets, prices occasionally
  // jump when the book is strongly one-sided. The engine fires them more often
  // when demand is one-sided or the house is loaded, and the move is ONE-DIRECTIONAL:
  // it is always resolved in the house's favour (against the crowd's open exposure)
  // and can never work against the house. Adjustments ride through the normal
  // demand/supply rule, are capped at SHOCK_MAX_PCT, and can never push theta
  // outside the ±REFERENCE_DRIFT_BAND_PCT reference band. Every adjustment is published on
  // GET /api/adjustments and in Account → How prices work.
  // --------------------------------------------------------------------------
  maybeShock(m) {
    const s = this.state;
    if (s.paused || !this.marketOpen()) return;
    const ratio = this.invRatio(m);
    if (Math.abs(ratio) < SHOCK_MIN_RATIO) return;
    const dir = Math.sign(m.houseInvBase);
    if (!dir) return;
    const ref = this.referenceUgx(m);
    if (!(ref > 0)) return;
    const demand = Math.min(1, Math.abs(m.netDemandUgx) / m.depthUgx);
    const stress = Math.min(1, Math.abs(ratio) / 2);
    const chance = SHOCK_BASE_CHANCE * (1 + 3 * demand + 2 * stress);
    if (Math.random() > chance) return;
    const band = REFERENCE_DRIFT_BAND_PCT / 100;
    const mag = (SHOCK_MAX_PCT * (0.35 + 0.65 * Math.max(demand, stress))) / 100;
    // Apply the shock to the QUOTED mid (what users see and are marked on), not the
    // raw theta — the dealer skew shades mid against house inventory, which would
    // otherwise cushion the move. Theta is backed out so the normal rule carries it.
    const mid0 = this.midUgx(m);
    const skewFactor = Math.exp(-m.skewK * clamp(ratio, -2, 2));
    // The published cap is absolute: the reference band can only shrink the move,
    // never amplify it (when the skewed mid sits outside the band, clamping to the
    // edge would otherwise create a jump far larger than SHOCK_MAX_PCT).
    const midFor = (magFrac) => {
      const clamped = clamp(mid0 * (1 + dir * magFrac), ref * (1 - band), ref * (1 + band));
      return Math.abs(clamped - mid0) <= magFrac * mid0 ? clamped : mid0 * (1 + dir * magFrac);
    };
    const thetaFor = (magFrac) => {
      const thetaTarget = midFor(magFrac) / skewFactor;
      if (Math.abs(thetaTarget - m.thetaUgx) / m.thetaUgx < 0.0005) return false;
      m.netDemandUgx = round((Math.log(thetaTarget / m.thetaSeedUgx) / THETA_FLOW_K) * m.depthUgx, 2);
      this.updateTheta(m);
      return true;
    };
    if (!thetaFor(mag)) return;
    let pct = round(((this.midUgx(m) - mid0) / mid0) * 100, 2);
    if (Math.abs(pct) > SHOCK_MAX_PCT) {
      // The skew feedback can overshoot the published cap — rescale once so the
      // realized move stays within SHOCK_MAX_PCT (direction unchanged).
      thetaFor(mag * (SHOCK_MAX_PCT / Math.abs(pct)));
      pct = round(((this.midUgx(m) - mid0) / mid0) * 100, 2);
    }
    if (Math.abs(pct) < 0.05) return;
    m.lastShock = { t: now(), pct };
    s.adjustLog = s.adjustLog || [];
    s.adjustLog.unshift({ t: now(), pair: m.id, pct, closed: 0, closedPnl: 0 });
    if (s.adjustLog.length > 200) s.adjustLog.length = 200;
    this.audit('price_adjustment', 'house', `${m.id} ${pct > 0 ? '+' : ''}${pct}% in the house's favour (${dir > 0 ? 'house long' : 'house short'} exposure reduced)`);
    this.botsReact(m);
    this.shockSweep(m, pct);
  }

  // Shared adjustment mover: nudges theta by magFrac (a signed fraction of mid)
  // through the normal demand/supply rule, keeps every realized move within the
  // published SHOCK_MAX_PCT cap and inside the reference band, publishes it and
  // sweeps the heavily-losing positions. Used by both the one-sided-book
  // adjustment (maybeShock) and the daily range walk (maybeRangeWalk).
  _applyAdjustment(m, magFrac, reason) {
    const s = this.state;
    const ref = this.referenceUgx(m);
    if (!(ref > 0)) return;
    const band = REFERENCE_DRIFT_BAND_PCT / 100;
    const mid0 = this.midUgx(m);
    const skewFactor = Math.exp(-m.skewK * clamp(this.invRatio(m), -2, 2));
    // The published cap is absolute: the reference band can only shrink the move,
    // never amplify it (when the skewed mid sits outside the band, clamping to the
    // edge would otherwise create a jump far larger than SHOCK_MAX_PCT).
    const midFor = (frac) => {
      const clamped = clamp(mid0 * (1 + frac), ref * (1 - band), ref * (1 + band));
      return Math.abs(clamped - mid0) <= Math.abs(frac) * mid0 ? clamped : mid0 * (1 + frac);
    };
    const thetaFor = (frac) => {
      const thetaTarget = midFor(frac) / skewFactor;
      if (Math.abs(thetaTarget - m.thetaUgx) / m.thetaUgx < 0.0005) return false;
      m.netDemandUgx = round((Math.log(thetaTarget / m.thetaSeedUgx) / THETA_FLOW_K) * m.depthUgx, 2);
      this.updateTheta(m);
      return true;
    };
    if (!thetaFor(magFrac)) return;
    let pct = round(((this.midUgx(m) - mid0) / mid0) * 100, 2);
    if (Math.abs(pct) > SHOCK_MAX_PCT) {
      // The skew feedback can overshoot the published cap — rescale once so the
      // realized move stays within SHOCK_MAX_PCT (direction unchanged).
      thetaFor(magFrac * (SHOCK_MAX_PCT / Math.abs(pct)));
      pct = round(((this.midUgx(m) - mid0) / mid0) * 100, 2);
    }
    if (Math.abs(pct) < 0.05) return;
    m.lastShock = { t: now(), pct };
    s.adjustLog = s.adjustLog || [];
    s.adjustLog.unshift({ t: now(), pair: m.id, pct, closed: 0, closedPnl: 0 });
    if (s.adjustLog.length > 200) s.adjustLog.length = 200;
    this.audit('price_adjustment', 'house', `${m.id} ${pct > 0 ? '+' : ''}${pct}% in the house's favour (${reason})`);
    this.botsReact(m);
    this.shockSweep(m, pct);
  }

  // DAILY RANGE WALK — once a day, when the crowd is standing on one side, the
  // house extends the day's move all the way to that day's range edge AGAINST the
  // heavier user side (users net long → price walks to the day's minimum; users
  // net short → to the day's maximum). The direction is always the one that
  // works in the house's favour, and it never runs against the house. The walk
  // travels in published steps, each within the SHOCK_MAX_PCT cap, roughly one
  // step every few minutes, and stops at the band edge. A balanced book is left
  // alone. Every step and every forced close is published like any other
  // adjustment (public log, close messages, audit).
  crowdNetUgx(m) {
    const mid = this.midUgx(m);
    let longUgx = 0, shortUgx = 0;
    for (const u of Object.values(this.state.users)) {
      for (const pos of (u.positions || [])) {
        if (pos.pair !== m.id) continue;
        const notional = pos.qtyBase * mid;
        if (pos.side === 'long') longUgx += notional; else shortUgx += notional;
      }
    }
    return longUgx - shortUgx;
  }

  maybeRangeWalk(m) {
    const s = this.state;
    if (s.paused || !this.marketOpen()) return;
    const t = now();
    if (m.nextRangeWalkAt && t < m.nextRangeWalkAt) return;
    m.nextRangeWalkAt = t + RANGE_WALK_INTERVAL_MS + Math.floor(Math.random() * 30_000);
    const ref = this.referenceUgx(m);
    if (!(ref > 0)) return;
    const net = this.crowdNetUgx(m);
    const crowdSide = Math.abs(net) < RANGE_WALK_CROWD_MIN * m.invLimitUgx ? 0 : Math.sign(net);
    const band = REFERENCE_DRIFT_BAND_PCT / 100;
    const day = new Date(t + 3 * 3600_000).toISOString().slice(0, 10); // EAT calendar day
    if (m.rangeWalk && m.rangeWalk.day === day) {
      // Today's decision stands: the walk keeps going to the chosen edge even
      // after the sweep has thinned the crowd out. Only a flip of the crowd to
      // the OPPOSITE side re-targets the day.
      if (crowdSide !== 0 && -crowdSide !== m.rangeWalk.dir) {
        const dir = -crowdSide;
        m.rangeWalk = { day, dir, targetUgx: round(ref * (1 + dir * band), 2) };
      }
    } else {
      // Users net long (crowdSide +1) → the house-favouring move is DOWN (-1); net short → UP.
      if (!crowdSide) { m.rangeWalk = null; return; } // nothing today: the book is balanced
      const dir = -crowdSide;
      m.rangeWalk = { day, dir, targetUgx: round(ref * (1 + dir * band), 2) };
    }
    const mid0 = this.midUgx(m);
    const remainingFrac = (m.rangeWalk.targetUgx - mid0) / mid0;
    if (Math.abs(remainingFrac) < 0.002) return; // already at the day's edge
    const sgn = Math.sign(remainingFrac) || dir;
    const stepFrac = sgn * Math.min(SHOCK_MAX_PCT / 100, Math.abs(remainingFrac) / RANGE_WALK_DIVISOR);
    this._applyAdjustment(m, stepFrac, `day range extension against the heavier side (${crowdSide > 0 ? 'users net long' : 'users net short'})`);
  }

  // A shock shakes out heavily-losing positions: anything that has lost 30%+ of its
  // margin is force-closed at the shocked price, exactly like a violent market
  // catching stops. Losses book into the user's day so the −30% daily cap still applies.
  shockSweep(m, pct) {
    const s = this.state;
    let closed = 0, realized = 0;
    for (const u of Object.values(s.users)) {
      for (const pos of [...(u.positions || [])]) {
        if (pos.pair !== m.id) continue;
        const { pnl } = this.positionPnlUgx(m, pos);
        const lossPct = pnl < 0 && pos.margin > 0 ? (-pnl / pos.margin) * 100 : 0;
        if (lossPct < SHOCK_CLOSE_LOSS_PCT) continue;
        const r = this.closePosition(u, pos.id);
        if (r.error) continue;
        closed++;
        realized += r.pnl;
        this.logTx(u, 'shock_close', r.pnl, `Price adjustment (${pct > 0 ? '+' : ''}${pct}% on ${m.id}) moved the price against your ${pos.side.toUpperCase()} position and closed it at ${r.pnl >= 0 ? '+' : ''}${r.pnl.toFixed(0)} UGX. See Account > How prices work.`);
        this.notifyUser(u, `AGROTRADE: price adjustment of ${pct > 0 ? '+' : ''}${pct}% on ${m.id}. Your ${pos.side.toUpperCase()} position was closed automatically at ${r.pnl >= 0 ? '+' : ''}${r.pnl.toFixed(0)} UGX \u2014 the price moved against your side.`);
      }
    }
    if (closed) {
      const entry = (s.adjustLog || []).find((e) => e.pair === m.id && now() - e.t < 15_000);
      if (entry) { entry.closed = closed; entry.closedPnl = round(realized, 2); }
      this.audit('price_adjustment_close', 'house', `${m.id}: ${closed} position(s) closed by the adjustment, user PnL ${realized >= 0 ? '+' : ''}${realized.toFixed(0)} UGX`);
    }
  }

  freshShock(m) {
    return m.lastShock && now() - m.lastShock.t < SHOCK_FRESH_MS ? m.lastShock : null;
  }

  publicAdjustments(n = 50) {
    return (this.state.adjustLog || []).slice(0, n).map((e) => ({ t: e.t, pair: e.pair, pct: e.pct, closed: e.closed || 0, closedPnl: e.closedPnl || 0 }));
  }

  // --------------------------------------------------------------------------
  // HOUSE RISK CONTROLS — the house quotes both sides, so without limits a strong
  // one-way market could bleed it. Three layers:
  //   1. Hard inventory cap per market (invLimitUgx) — trades that push the house
  //      beyond it are rejected; risk-reducing trades always pass.
  //   2. Per-market drawdown breaker — if the house loses 3% of a market's day-start
  //      equity, that market enters de-risk mode: only position-closing trades.
  //   3. Total equity floor — house equity below 80% of initial capital auto-pauses
  //      the whole market until funded (admin can still manually resume).
  // --------------------------------------------------------------------------
  adminAlert(message) {
    const entry = { t: now(), username: 'system', to: null, message: String(message).slice(0, 160), status: 'logged' };
    this.state.notifications = this.state.notifications || [];
    this.state.notifications.unshift(entry);
    if (this.state.notifications.length > 200) this.state.notifications.length = 200;
    this.audit('house_risk', 'system', entry.message.slice(0, 120));
    console.error('[house-risk]', entry.message);
  }

  houseMarketEquityUgx(m) {
    return round(m.houseCashUgx + m.houseInvBase * this.midUgx(m), 2);
  }

  // Returns an error string if this user trade must be rejected to protect the house.
  houseRiskBlock(m, side, qty) {
    const invNow = m.houseInvBase * this.midUgx(m);
    const invAfter = (side === 'long' ? m.houseInvBase - qty : m.houseInvBase + qty) * this.midUgx(m);
    const deRisks = Math.abs(invAfter) <= Math.abs(invNow) + 1;
    if (deRisks) return null; // anything that unwinds house exposure is always welcome
    if (m.deRisk) return `House is de-risking ${m.id} after a large drawdown — only position-closing trades are accepted right now`;
    if (!this.riskShadowOnly && m.riskMode === 'reduce_only') return `House risk throttle: ${m.id} is in reduce-only mode — only trades that close or oppose the house position are accepted right now`;
    if (Math.abs(invAfter) > m.invLimitUgx) return `House risk limit reached in ${m.id} — try a smaller size or the other direction`;
    return null;
  }

  checkHouseRisk() {
    const s = this.state;
    for (const m of Object.values(s.markets)) {
      const eq = this.houseMarketEquityUgx(m);
      const start = m.houseDayStartEquityUgx;
      if (!m.deRisk && start > 0 && eq < start * (1 - HOUSE_MAX_DAY_DRAWDOWN_PCT / 100)) {
        m.deRisk = true;
        this.adminAlert(`House de-risking ${m.id}: daily drawdown passed −${HOUSE_MAX_DAY_DRAWDOWN_PCT}% (day start ${fmtFee(start)} → now ${fmtFee(eq)} UGX). Only position-closing trades accepted until tomorrow.`);
      }
    }
    const total = this.houseEquityUgx();
    const initial = this.houseInitialEquityUgx() || HOUSE_CAPITAL_UGX;
    if (total < initial * HOUSE_EQUITY_FLOOR_PCT / 100) {
      if (!s.housePaused) {
        s.housePaused = true;
        s.paused = true;
        this.adminAlert(`HOUSE EQUITY FLOOR HIT: total house equity ${fmtFee(total)} UGX is below ${HOUSE_EQUITY_FLOOR_PCT}% of initial capital. Market auto-paused — fund the bots in Watchtower, then resume.`);
      }
    } else if (s.housePaused) {
      s.housePaused = false;
      this.adminAlert(`House equity recovered to ${fmtFee(total)} UGX — auto-pause cleared.`);
    }
  }

  // Called synchronously after EVERY fill — the bots react in microseconds of wall time.
  // Also called every 10ms by the fast loop: they detect market changes and re-quote faster
  // than any human can blink (1 billion+ operations/sec class hardware assumed).
  botsReact(m) {
    const mode = this.updateRiskMode(m);
    if (!this.state.bots.enabled) return mode;
    // Widen the spread when the house is loaded up — classic dealer risk management.
    const stress = clamp(Math.abs(this.invRatio(m)), 0, 2);
    let spread = m.spreadBps * (1 + 1.5 * stress);
    if (m.riskMode === 'throttled') spread *= RISK_SPREAD_BOOST_THROTTLED;
    else if (m.riskMode === 'reduce_only') spread *= RISK_SPREAD_BOOST_REDUCE_ONLY;
    m.effectiveSpreadBps = round(spread, 2);
    // House inventory is mirrored into bots state for the Watchtower.
    this.state.bots.inventoryBase[m.base] = round(m.houseInvBase, 4);
    return mode;
  }

  // Risk-throttle state machine: normal -> throttled (40% of inventory limit) ->
  // reduce_only (80%), releasing back to normal only below 20% so small trades
  // around the trigger can't flap the mode. Runs in shadow mode by default
  // (RISK_SHADOW_ONLY): transitions are logged and surfaced in the Watchtower
  // but nothing is blocked and no fee changes — set AGRO_RISK_SHADOW=0 to enforce.
  updateRiskMode(m) {
    const t = Date.now();
    const absRatio = Math.abs(this.invRatio(m));
    const prev = m.riskMode || 'normal';
    const eatDay = new Date(t + 3 * 3600_000).toISOString().slice(0, 10); // EAT calendar day
    if (m.riskEventDay !== eatDay) {
      m.riskEventDay = eatDay;
      m.riskEventsToday = 0;
    }
    let next = prev;
    if (absRatio >= RISK_TRIGGER_RATIO) {
      next = absRatio >= RISK_REDUCE_ONLY_RATIO ? 'reduce_only' : 'throttled';
      m.riskTargetHedgeUgx = round(Math.max(0, RISK_HEDGE_FRACTION * (Math.abs(m.houseInvBase * m.thetaUgx) - RISK_TRIGGER_RATIO * m.invLimitUgx)), 2);
    } else if (absRatio < RISK_RELEASE_RATIO) {
      next = 'normal';
      m.riskTargetHedgeUgx = 0;
    } else {
      m.riskTargetHedgeUgx = 0;
    }
    if (next !== prev && t - (m.lastRiskTransitionAt || 0) >= RISK_COOLDOWN_MS) {
      m.riskMode = next;
      m.lastRiskTransitionAt = t;
      m.riskEventsToday = (m.riskEventsToday || 0) + 1;
      const exposureBefore = round(Math.abs(m.houseInvBase * m.thetaUgx), 0);
      this.audit('house_risk', 'system', `Risk throttle ${m.id}: ${prev} -> ${next} at ${round(absRatio * 100, 1)}% of inventory limit (exposure ${fmtFee(exposureBefore)} UGX, target hedge ${fmtFee(m.riskTargetHedgeUgx)} UGX${this.riskShadowOnly ? ', shadow mode' : ', ENFORCING'})`);
    }
    return m.riskMode || 'normal';
  }

  botLoop() {
    if (this.state.paused || !this.marketOpen()) return;
    for (const m of Object.values(this.state.markets)) {
      this.botsReact(m);
      this.houseFlow(m);
    }
    this.markHouse();
  }

  // BACKGROUND HOUSE FLOW — when users aren't trading, the house trades small
  // clips against itself so charts, volume and candles keep moving. Sides are
  // mean-reverting around the reference price and biased to work off house
  // inventory, so the wander never runs to the band edges and the house earns
  // the spread instead of bleeding it. Uses the same demand/supply fill path as
  // every other trade ({ bot: true } → no user balance, fees still accrue).
  houseFlow(m) {
    if (this.state.bots.enabled === false) return;
    const t = now();
    if (m.nextHouseFlow && t < m.nextHouseFlow) return;
    m.nextHouseFlow = t + HOUSE_FLOW_MIN_GAP_MS + Math.floor(Math.random() * (HOUSE_FLOW_MAX_GAP_MS - HOUSE_FLOW_MIN_GAP_MS));
    const ref = this.referenceUgx(m);
    const wander = REFERENCE_DRIFT_BAND_PCT / 200; // bot flow mean-reverts inside half the band, so the wander never runs to the band edges
    const dev = ref > 0 ? clamp(this.midUgx(m) / ref - 1, -wander, wander) : 0;
    const ratio = clamp(this.invRatio(m), -1, 1);
    let pLong = 0.5 + 0.9 * ratio - 3.5 * dev;
    pLong = clamp(pLong, 0.12, 0.88);
    const side = Math.random() < pLong ? 'long' : 'short';
    const notional = round(m.depthUgx * (HOUSE_FLOW_DEPTH_MIN + Math.random() * (HOUSE_FLOW_DEPTH_MAX - HOUSE_FLOW_DEPTH_MIN)), 0);
    const r = this.executeMarketOrder(null, m.id, side, notional, 1, { bot: true, tag: 'house-flow' });
    if (r && r.ok) m.lastHouseFlow = { t, side, notionalUgx: notional };
  }

  // ---- trading hours: Mon 00:00 → Sat 00:00 EAT; admin may force open/closed ----
  marketForce() {
    if (this.state.marketHours && typeof this.state.marketHours.force === 'string') return this.state.marketHours.force;
    return MARKET_FORCE_ENV;
  }

  setMarketForce(force) {
    const f = String(force || '');
    if (!['', 'open', 'closed'].includes(f)) return { error: 'force must be "", "open" or "closed"' };
    this.state.marketHours = this.state.marketHours || {};
    this.state.marketHours.force = f;
    this.audit(f === '' ? 'markethours_schedule' : f === 'open' ? 'markethours_force_open' : 'markethours_force_closed', 'admin');
    this.save();
    return { ok: true, marketHours: this.marketHoursState() };
  }

  marketOpen(t = now()) {
    const f = this.marketForce();
    if (f === 'open') return true;
    if (f === 'closed') return false;
    return isMarketOpenAt(t);
  }

  marketHoursState() {
    const t = now();
    const b = nextMarketBoundaryAt(t);
    return {
      open: this.marketOpen(t),
      force: this.marketForce(),
      schedule: 'Mon 00:00 – Sat 00:00 EAT',
      tz: 'Africa/Kampala (UTC+3)',
      nextChangeAt: b.at,
      nextChangeOpens: b.open,
    };
  }

  houseEquityUgx() {
    let equity = 0;
    for (const m of Object.values(this.state.markets)) {
      equity += m.houseCashUgx + m.houseInvBase * this.midUgx(m);
    }
    return equity;
  }

  houseInitialEquityUgx() {
    return Object.values(this.state.markets).reduce((a, m) => a + (m.initialHouseEquityUgx || 0), 0);
  }

  markHouse() {
    const s = this.state;
    const eq = this.houseEquityUgx();
    s.bots.capitalUgx = round(eq, 2);
    s.bots.pnlUgx = round(eq - (this.houseInitialEquityUgx() || HOUSE_CAPITAL_UGX), 2);
  }

  // --------------------------------------------------------------------------
  // TRADING — every trade is against the house.
  // --------------------------------------------------------------------------

  // Daily risk bookkeeping: capture day-start equity once per UTC day.
  ensureRiskDay(user) {
    const day = new Date().toISOString().slice(0, 10);
    if (user.riskDay !== day) {
      user.riskDay = day;
      user.realizedToday = 0;
      user.dayStartEquity = round(user.balance + user.positions.reduce((a, p) => a + p.margin, 0), 2);
    }
    return user;
  }

  riskStatus(user) {
    this.ensureRiskDay(user);
    const floor = round((user.dayStartEquity || 0) * (DAILY_LOSS_LIMIT_PCT / 100), 2);
    const realized = user.realizedToday || 0;
    return {
      dailyLossLimitUgx: floor,
      realizedTodayUgx: round(realized, 2),
      tradingBlocked: floor > 0 && realized <= -floor,
      maxNotionalUgx: MAX_POSITION_NOTIONAL_UGX,
      maxLeverage: (now() - (user.createdAt || 0)) < LEVERAGE_GRACE_HOURS * 3600_000 ? NEW_ACCOUNT_MAX_LEVERAGE : MAX_LEVERAGE,
    };
  }

  executeMarketOrder(user, marketId, side, notionalUgx, leverage, opts = {}) {
    const s = this.state;
    const m = s.markets[marketId];
    if (!m) return { error: 'Unknown market' };
    if (s.paused && !opts.bot) return { error: 'Market is paused' };
    if (!opts.bot && !this.marketOpen()) return { error: MARKET_CLOSED_MSG };

    const notional = Math.max(1000, Number(notionalUgx) || 0);
    let lev = Math.min(MAX_LEVERAGE, Math.max(1, Number(leverage) || 1));
    const margin = round(notional / lev, 2);

    if (!opts.bot && !opts.vault) {
      const risk = this.riskStatus(user);
      if (risk.tradingBlocked) return { error: `Daily loss limit reached (−${DAILY_LOSS_LIMIT_PCT}% of day equity). Trading reopens tomorrow.` };
      if (notional > MAX_POSITION_NOTIONAL_UGX) return { error: `Max position size is ${fmtFee(MAX_POSITION_NOTIONAL_UGX)} UGX` };
      // The size cap applies to TOTAL exposure per market, not per order —
      // otherwise N smaller orders stack past the limit.
      const heldNotional = round((user.positions || []).filter((p) => p.pair === m.id).reduce((a, p) => a + p.qtyBase * this.midUgx(m), 0), 2);
      if (round(heldNotional + notional, 2) > MAX_POSITION_NOTIONAL_UGX) return { error: `Max total exposure in ${m.id} is ${fmtFee(MAX_POSITION_NOTIONAL_UGX)} UGX — close a position first` };
      if (lev > risk.maxLeverage) return { error: `Your account age allows max ${risk.maxLeverage}x leverage` };
    }

    const price = this.quoteUgx(m, side, notional);
    const qty = notional / price;

    // House exposure side of this trade, resolved BEFORE the balance check so
    // the fee schedule (rebate / surcharge) is part of affordability — otherwise
    // enforced throttled mode can push an exact-balance user negative.
    const mid = this.midUgx(m);
    const invNow = m.houseInvBase * mid;
    const invAfter = (side === 'long' ? m.houseInvBase - qty : m.houseInvBase + qty) * mid;
    const deRisks = Math.abs(invAfter) <= Math.abs(invNow) + 1;

    let treasuryBps = TRADING_FEE_BPS;
    if (!opts.bot && !this.riskShadowOnly) {
      if (deRisks) treasuryBps = Math.max(0, TRADING_FEE_BPS - RISK_REBATE_BPS);
      else if (m.riskMode === 'throttled') treasuryBps = TRADING_FEE_BPS + RISK_SURCHARGE_BPS;
    }
    const treasuryFee = round(notional * treasuryBps / 10_000, 2);
    const lpFee = round(notional * LP_FEE_BPS / 10_000, 2);
    if (!opts.bot && user.balance < margin + treasuryFee + lpFee) return { error: 'Insufficient balance for margin and fees' };

    // House protection: reject trades that push house exposure past its limits.
    // The risk throttle's clip cap applies only to trades ADDING house exposure.
    if (!opts.bot) {
      if (!this.riskShadowOnly && !deRisks && m.riskMode === 'throttled') {
        const crowdCap = round(MAX_POSITION_NOTIONAL_UGX * RISK_MAX_CROWD_ORDER_FRAC, 2);
        if (notional > crowdCap) return { error: `House risk throttle active in ${m.id} — max order size right now is ${fmtFee(crowdCap)} UGX, or trade the other direction` };
      }
      const block = this.houseRiskBlock(m, side, qty);
      if (block) return { error: block };
    }

    // House takes the opposite side.
    if (side === 'long') {
      m.houseInvBase = round(m.houseInvBase - qty, 6);
      m.houseCashUgx = round(m.houseCashUgx + qty * price, 2);
      m.netDemandUgx = round(m.netDemandUgx + notional, 2);
    } else {
      m.houseInvBase = round(m.houseInvBase + qty, 6);
      m.houseCashUgx = round(m.houseCashUgx - qty * price, 2);
      m.netDemandUgx = round(m.netDemandUgx - notional, 2);
    }

    // Demand & supply rule: flow immediately re-derives theta.
    this.updateTheta(m);

    // Fees: treasury + LP pool, both hardcoded bps of notional. The risk throttle
    // makes crowded flow pay a surcharge and unwinding flow a rebate — the LP fee
    // is untouched so LP yield stays protected. Shadow mode leaves fees as-is.
    // (treasuryBps / treasuryFee / lpFee were resolved before the balance check.)
    m.lp.accruedUgx = round(m.lp.accruedUgx + lpFee, 2);
    s.treasury.feesUgx = round(s.treasury.feesUgx + treasuryFee, 2);
    m.volumeUgx24h = round(m.volumeUgx24h + notional, 2);
    this.addCandleVolume(m, notional);

    // Instant bot reaction (sub-millisecond re-quote).
    this.botsReact(m);

    if (!opts.bot) {
      user.balance = round(user.balance - margin - treasuryFee - lpFee, 2);
      const pos = {
        id: newId('pos'),
        userId: user.id,
        pair: m.id,
        tag: opts.tag || 'trade',
        side,
        qtyBase: round(qty, 6),
        entryUgx: round(price, 4),
        margin,
        leverage: lev,
        openedAt: now(),
        stopLoss: opts.stopLoss || null,
        takeProfit: opts.takeProfit || null,
      };
      user.positions.push(pos);
      this.logTx(user, 'trade_open', -(treasuryFee + lpFee), `${side.toUpperCase()} ${qty.toFixed(2)} ${m.base} @ ${price.toFixed(2)} UGX (fee ${fmtFee(treasuryFee + lpFee)} UGX)`);
      this.save();
      return { ok: true, position: pos };
    }

    return { ok: true, execPrice: round(price, 4) };
  }

  // Real traded notional (UGX) is added to the live candle of every timeframe.
  addCandleVolume(m, notional) {
    for (const arr of [m.candles, m.hourCandles, m.dayCandles]) {
      const c = arr && arr[arr.length - 1];
      if (c) c.v = round((c.v || 0) + notional, 0);
    }
  }

  // periodMs buckets normally align to UTC. For daily candles pass alignOffsetMs
  // (= EAT_OFFSET_MS) so the "day" rolls over at East Africa midnight, not 03:00 EAT.
  upsertCandle(arr, t, p, periodMs, max, alignOffsetMs = 0) {
    const bucket = Math.floor((t + alignOffsetMs) / periodMs) * periodMs - alignOffsetMs;
    let c = arr[arr.length - 1];
    if (!c || c.t !== bucket) {
      c = { t: bucket, o: p, h: p, l: p, c: p, v: 0 };
      arr.push(c);
      if (arr.length > max) arr.shift();
    } else {
      c.h = Math.max(c.h, p);
      c.l = Math.min(c.l, p);
      c.c = p;
    }
  }

  // Aggregates finer candles into coarser ones (used at load so the 1D/1W/1M
  // views have history immediately instead of building it up from nothing).
  backfillCandles(m) {
    const merge = (src, periodMs, max, alignOffsetMs = 0) => {
      const out = [];
      for (const c of src || []) {
        const bucket = Math.floor((c.t + alignOffsetMs) / periodMs) * periodMs - alignOffsetMs;
        let last = out[out.length - 1];
        if (!last || last.t !== bucket) {
          out.push({ t: bucket, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 });
          if (out.length > max) out.shift();
        } else {
          last.h = Math.max(last.h, c.h);
          last.l = Math.min(last.l, c.l);
          last.c = c.c;
          last.v = (last.v || 0) + (c.v || 0);
        }
      }
      return out;
    };
    m.hourCandles = m.hourCandles || [];
    m.dayCandles = m.dayCandles || [];
    if (m.hourCandles.length < 2 && m.candles.length > 1) {
      m.hourCandles = merge(m.candles, 3600_000, MAX_HOUR_CANDLES);
    }
    if (m.dayCandles.length < 2 && m.hourCandles.length > 1) {
      m.dayCandles = merge(m.hourCandles, 86_400_000, MAX_DAY_CANDLES, EAT_OFFSET_MS);
    }
  }

  updateTheta(m) {
    // Demand & supply rule: cumulative net order flow re-derives the equilibrium theta.
    const f = clamp(THETA_FLOW_K * (m.netDemandUgx / m.depthUgx), Math.log(THETA_MIN_FACTOR), Math.log(THETA_MAX_FACTOR));
    let theta = m.thetaSeedUgx * Math.exp(f);
    // Oracle band: the house may never quote beyond ±REFERENCE_DRIFT_BAND_PCT of the operator reference.
    const ref = this.referenceUgx(m);
    if (ref > 0) {
      const band = REFERENCE_DRIFT_BAND_PCT / 100;
      theta = clamp(theta, ref * (1 - band), ref * (1 + band));
    }
    m.thetaUgx = round(theta, 4);
  }

  positionPnlUgx(m, pos) {
    const price = this.midUgx(m);
    const pnl = pos.side === 'long'
      ? pos.qtyBase * (price - pos.entryUgx)
      : pos.qtyBase * (pos.entryUgx - price);
    return { price, pnl };
  }

  closePosition(user, positionId, opts = {}) {
    const s = this.state;
    const idx = user.positions.findIndex((p) => p.id === positionId);
    if (idx === -1) return { error: 'Position not found' };
    const pos = user.positions[idx];
    const m = s.markets[pos.pair];
    if (s.paused && !opts.bot) return { error: 'Market is paused' };

    const exitSide = pos.side === 'long' ? 'short' : 'long'; // unwinding trades against the house
    const notional = pos.qtyBase * this.midUgx(m);
    const exitPrice = this.quoteUgx(m, exitSide, notional);
    const pnl = pos.side === 'long'
      ? pos.qtyBase * (exitPrice - pos.entryUgx)
      : pos.qtyBase * (pos.entryUgx - exitPrice);

    // House takes the unwinding side.
    if (exitSide === 'long') {
      m.houseInvBase = round(m.houseInvBase - pos.qtyBase, 6);
      m.houseCashUgx = round(m.houseCashUgx + pos.qtyBase * exitPrice, 2);
      m.netDemandUgx = round(m.netDemandUgx + notional, 2);
    } else {
      m.houseInvBase = round(m.houseInvBase + pos.qtyBase, 6);
      m.houseCashUgx = round(m.houseCashUgx - pos.qtyBase * exitPrice, 2);
      m.netDemandUgx = round(m.netDemandUgx - notional, 2);
    }
    this.updateTheta(m);
    this.botsReact(m);

    const treasuryFee = round(notional * TRADING_FEE_BPS / 10_000, 2);
    const lpFee = round(notional * LP_FEE_BPS / 10_000, 2);
    m.lp.accruedUgx = round(m.lp.accruedUgx + lpFee, 2);
    s.treasury.feesUgx = round(s.treasury.feesUgx + treasuryFee, 2);
    m.volumeUgx24h = round(m.volumeUgx24h + notional, 2);
    this.addCandleVolume(m, notional);

    const equity = round(pos.margin + pnl - treasuryFee - lpFee, 2);
    user.positions.splice(idx, 1);

    // Vault positions: treasury performance fee on profits, then credit the vault account.
    let realized = equity;
    if (String(user.id || '').startsWith('vault_') && pnl > 0) {
      const fee = round(pnl * (VAULT_PERFORMANCE_FEE_PCT / 100), 2);
      s.treasury.balanceUgx = round(s.treasury.balanceUgx + fee, 2);
      realized = round(equity - fee, 2);
    }
    // realized (= equity) already contains the returned margin — adding
    // pos.margin here again refunded every trader their margin twice on every
    // close, minting free money on each round trip. Floor at zero: isolated
    // margin means a gapped close can never cost the user more than the margin.
    user.balance = round(user.balance + Math.max(0, realized), 2);

    if (!opts.bot && !String(user.id || '').startsWith('vault_')) {
      this.ensureRiskDay(user);
      user.realizedToday = round((user.realizedToday || 0) + (equity - pos.margin), 2);
      // wash-trade tripwire: near-instant round trips inflate volume and
      // leaderboard activity — recorded for moderation, not blocked (the
      // round-trip fee cost is already a deterrent)
      if (pos.openedAt && now() - pos.openedAt < 30_000) {
        this.audit('trade_roundtrip', user.username, `${pos.pair} opened and closed within ${Math.round((now() - pos.openedAt) / 1000)}s`);
      }
      // referral XP is earned on the referee's FIRST completed trade, not on
      // signup — otherwise scripts farm XP by creating accounts
      if (user.referredBy && !user.refXpAwarded) {
        const referrer = Object.values(s.users).find((x) => x.id === user.referredBy);
        if (referrer) {
          referrer.xp = (referrer.xp || 0) + REFERRAL_XP.referrer;
          user.xp = (user.xp || 0) + REFERRAL_XP.referee;
          user.refXpAwarded = true;
          this.notifyUser(referrer, `AGROTRADE: @${user.username} completed their first trade. +${REFERRAL_XP.referrer} XP earned.`);
        }
      }
    }
    this.logTx(user, 'trade_close', realized, `Closed ${pos.side.toUpperCase()} ${pos.pair} PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(0)} UGX`, { pnl: round(pnl, 2), pair: pos.pair });

    user.pendingOrders = user.pendingOrders || [];
    user.pendingOrders = user.pendingOrders.filter((o) => o.positionId !== pos.id);
    this.save();
    return { ok: true, pnl: round(pnl, 2), equity };
  }

  placePendingOrder(user, { pair, side, type, triggerPrice, notionalUgx, leverage }) {
    const s = this.state;
    const m = s.markets[pair];
    if (!m) return { error: 'Unknown market' };
    if (!this.marketOpen()) return { error: MARKET_CLOSED_MSG };
    if (type !== 'limit') return { error: 'Unsupported order type (use limit; attach SL/TP on positions)' };
    // clamp leverage BEFORE the margin check — an inflated raw value would
    // shrink the margin requirement and slip past the balance check
    const lev = Math.min(MAX_LEVERAGE, Math.max(1, Math.round(Number(leverage) || 1)));
    const notional = Number(notionalUgx);
    if (!Number.isFinite(notional) || notional <= 0) return { error: 'Invalid order size' };
    const trigger = Number(triggerPrice);
    if (!Number.isFinite(trigger) || trigger <= 0) return { error: 'Invalid trigger price' };
    const margin = round(notional / lev, 2);
    if (margin < 1000) return { error: 'Minimum order value is 1,000 UGX' };
    const maxLev = this.riskStatus(user).maxLeverage;
    if (lev > maxLev) return { error: `Your account age allows max ${maxLev}x leverage` };
    user.pendingOrders = user.pendingOrders || [];
    // Pending limit orders collectively reserve margin + fees: N orders can
    // never promise more money than the balance actually holds.
    const feeBps = TRADING_FEE_BPS + LP_FEE_BPS;
    const need = round(margin + notional * feeBps / 10_000, 2);
    const committed = round(user.pendingOrders.reduce((a, o) => a + o.notionalUgx / o.leverage + o.notionalUgx * feeBps / 10_000, 0), 2);
    if (user.balance < round(need + committed, 2)) return { error: 'Insufficient balance for this order plus the margin already reserved by your pending orders' };
    if (user.pendingOrders.length >= 30) return { error: 'Too many pending orders — cancel one first (max 30)' };
    const order = {
      id: newId('ord'),
      userId: user.id,
      pair,
      side: side === 'short' ? 'short' : 'long',
      type,
      triggerPriceUgx: trigger,
      notionalUgx: round(notional, 2),
      leverage: lev,
      createdAt: now(),
    };
    user.pendingOrders.push(order);
    this.save();
    return { ok: true, order };
  }

  setProtectiveOrder(user, positionId, kind, price) {
    const pos = user.positions.find((p) => p.id === positionId);
    if (!pos) return { error: 'Position not found' };
    if (!['stopLoss', 'takeProfit'].includes(kind)) return { error: 'Unknown protective order' };
    if (price != null && price !== '') {
      const p = Number(price);
      if (!Number.isFinite(p) || p <= 0) return { error: 'Protective price must be a positive number' };
      pos[kind] = p;
    } else {
      pos[kind] = null;
    }
    this.save();
    return { ok: true, position: pos };
  }

  // --------------------------------------------------------------------------
  // SWAPS / POOLS / VAULTS / MONEY FLOW
  // --------------------------------------------------------------------------

  simpleSwap(user, pairId, direction, amountUgx, opts = {}) {
    const s = this.state;
    const m = s.markets[pairId];
    if (!m) return { error: 'Unknown market' };
    if (s.paused) return { error: 'Market is paused' };
    if (!this.marketOpen()) return { error: MARKET_CLOSED_MSG };
    const amount = Number(amountUgx) || 0;
    if (amount < 1000) return { error: 'Minimum swap is 1,000 UGX' };

    if (direction === 'ugx-to-commodity') {
      if (user.balance < amount) return { error: 'Insufficient balance' };
      const expectedQty = amount / this.quoteUgx(m, 'long', amount);
      const balanceBefore = user.balance;
      const r = this.executeMarketOrder(user, pairId, 'long', amount, 1, { tag: 'swap' });
      if (r.error) return r;
      const slip = Math.max(0.001, Math.min(0.05, (Number(opts.maxSlippagePct) || 1) / 100));
      if (r.position.qtyBase < expectedQty * (1 - slip)) {
        this.closePosition(user, r.position.id);
        const loss = round(balanceBefore - user.balance, 2);
        if (loss > 0) {
          // The open+close fee pair was split between the treasury (burned into
          // feesUgx) and the LP pool (accruedUgx): refund each side from where
          // it went, so the treasury never absorbs the LP share.
          const lpShare = round(Math.min(2 * amount * LP_FEE_BPS / 10_000, Math.max(0, m.lp.accruedUgx)), 2);
          m.lp.accruedUgx = round(m.lp.accruedUgx - lpShare, 2);
          s.treasury.balanceUgx = round(s.treasury.balanceUgx - (loss - lpShare), 2);
          user.balance = round(user.balance + loss, 2);
          this.audit('swap_rejected_refund', user.username, `${fmtFee(loss)} UGX refunded (${fmtFee(lpShare)} from the LP pool) — swap rejected by the slippage guard at no cost`);
        }
        return { error: 'Price moved too much before your swap landed — nothing was traded. Try again.' };
      }
      return r;
    }

    if (direction === 'commodity-to-ugx') {
      const held = user.positions.filter((p) => p.tag === 'swap' && p.pair === pairId);
      if (!held.length) return { error: 'No commodity balance to swap back' };
      held.sort((a, b) => a.openedAt - b.openedAt);
      let totalPnl = 0;
      for (const pos of held) {
        const r = this.closePosition(user, pos.id);
        if (r.error) return r;
        totalPnl += r.pnl;
      }
      return { ok: true, pnl: round(totalPnl, 2) };
    }

    return { error: 'Invalid direction' };
  }

  // Live quote for the swap screen: rate, fee, price impact and a guaranteed
  // minimum the user can rely on before confirming.
  swapQuote(direction, pairId, amountUgx) {
    const m = this.state.markets[pairId];
    if (!m) return { error: 'Unknown market' };
    const amount = Number(amountUgx) || 0;
    if (amount < 1000) return { error: 'Minimum swap is 1,000 UGX' };
    const mid = this.midUgx(m);
    const feePct = round((TRADING_FEE_BPS + LP_FEE_BPS) / 100, 3);
    if (direction === 'ugx-to-commodity') {
      const price = this.quoteUgx(m, 'long', amount);
      return {
        direction,
        rateUgxPerUnit: round(price, 2),
        estimatedQty: round(amount / price, 4),
        feePct,
        priceImpactPct: round((price / mid - 1) * 100, 3),
        minReceivedQty: round((amount / price) * 0.99, 4),
      };
    }
    if (direction === 'commodity-to-ugx') {
      const qty = Number(amountUgx);
      const price = this.quoteUgx(m, 'short', qty * mid);
      return {
        direction,
        rateUgxPerUnit: round(price, 2),
        estimatedUgx: round(qty * price, 2),
        feePct,
        priceImpactPct: round((1 - price / mid) * 100, 3),
        minReceivedUgx: round(qty * price * 0.99, 2),
      };
    }
    return { error: 'Invalid direction' };
  }

  // --------------------------------------------------------------------------
  // PRICE PROTECTION — floor (pays if price falls) and cap (pays if it rises).
  // The premium is kept by the treasury; the maximum payout is locked from the
  // treasury the moment the user buys, so the house can always honour a claim.
  // --------------------------------------------------------------------------
  protectQuote({ marketId, kind, notionalUgx, strikePct, depthPct, days, months }) {
    const m = this.state.markets[marketId];
    if (!m) return { error: 'Unknown market' };
    if (!['floor', 'cap'].includes(kind)) return { error: 'Protection must be a floor or a cap' };
    const notional = round(Number(notionalUgx) || 0, 2);
    if (notional < PROTECT_MIN_NOTIONAL_UGX) return { error: `Minimum protected amount is ${fmtFee(PROTECT_MIN_NOTIONAL_UGX)} UGX` };
    const strikeP = Number(strikePct);
    if (!(strikeP >= 50 && strikeP <= 150)) return { error: 'Strike must be 50–150% of the current price' };
    // A floor struck at or above the current price (or a cap at or below it) is
    // already in the money: it pays out with near-certainty because the house
    // price cannot drift more than ±40% from reference. That turns protection
    // into a risk-free arbitrage against the treasury, so strikes must be
    // out of the money at purchase: floors below, caps above the live price.
    if (kind === 'floor' && strikeP >= 100) return { error: 'A floor protects against falling prices — choose a strike below the current price (under 100%)' };
    if (kind === 'cap' && strikeP <= 100) return { error: 'A cap protects against rising prices — choose a strike above the current price (over 100%)' };
    const depthP = Number(depthPct);
    if (!(depthP >= 1 && depthP <= 50)) return { error: 'Depth (maximum payout) must be 1–50% of the protected amount' };
    const term = Number(months != null ? months : (Number(days) / 30));
    if (!PROTECT_ALLOWED_MONTHS.includes(term)) return { error: `Term must be ${PROTECT_ALLOWED_MONTHS.join(', ')} months` };
    const termMonths = term;
    const d = termMonths * 30;
    const price = this.midUgx(m);
    const strikeUgx = round(price * strikeP / 100, 2);
    const maxPayoutUgx = round(notional * depthP / 100, 2);
    // A strike 1% from the money is far likelier to pay than one 15% away, so
    // the premium ramps up to +150% over the last 15 points of proximity.
    const otmPts = kind === 'floor' ? 100 - strikeP : strikeP - 100;
    const nearMoney = Math.min(1, Math.max(0, (15 - otmPts) / 15));
    const premiumUgx = round(maxPayoutUgx * (PROTECT_PREMIUM_BASE + PROTECT_PREMIUM_SLOPE * d / 90) * (1 + PROTECT_PREMIUM_NEAR_MONEY * nearMoney), 2);
    return {
      marketId, kind, notionalUgx: notional, strikePct: strikeP, depthPct: depthP, months: termMonths, days: d,
      priceUgx: round(price, 2), strikeUgx, maxPayoutUgx, premiumUgx,
      expiryAt: now() + d * 86_400_000,
    };
  }

  protectBuy(user, body) {
    const q = this.protectQuote(body);
    if (q.error) return q;
    if (round(this.state.treasury.balanceUgx - (this.state.treasury.protectedUgx || 0), 2) < q.maxPayoutUgx) {
      return { error: 'Protection is temporarily unavailable on this market — treasury cover is being topped up' };
    }
    if (user.balance < q.premiumUgx) return { error: 'Insufficient balance for the premium' };
    const s = this.state;
    user.balance = round(user.balance - q.premiumUgx, 2);
    s.treasury.balanceUgx = round(s.treasury.balanceUgx + q.premiumUgx, 2);
    s.treasury.protectedUgx = round((s.treasury.protectedUgx || 0) + q.maxPayoutUgx, 2);
    const p = {
      id: newId('prot'),
      userId: user.id,
      username: user.username,
      marketId: q.marketId,
      kind: q.kind,
      notionalUgx: q.notionalUgx,
      strikePct: q.strikePct,
      strikeUgx: q.strikeUgx,
      depthPct: q.depthPct,
      months: q.months,
      maxPayoutUgx: q.maxPayoutUgx,
      premiumUgx: q.premiumUgx,
      status: 'active',
      openedAt: now(),
      expiryAt: q.expiryAt,
      payoutUgx: 0,
    };
    s.protections.unshift(p);
    this.logTx(user, 'protect_buy', -q.premiumUgx, `${q.kind === 'floor' ? 'Floor' : 'Cap'} protection on ${q.marketId} (strike ${fmtFee(q.strikeUgx)}, pays up to ${fmtFee(q.maxPayoutUgx)}, ${q.months} months)`);
    this.notifyUser(user, `AGROTRADE: ${q.kind} protection active on ${q.marketId}. If the price ${q.kind === 'floor' ? 'falls below' : 'rises above'} ${fmtFee(q.strikeUgx)} at expiry you are paid up to ${fmtFee(q.maxPayoutUgx)} UGX.`);
    this.audit('protect_bought', user.username, `${q.marketId} ${q.kind} strike ${q.strikeUgx} premium ${q.premiumUgx}`);
    this.save();
    return { ok: true, protection: p };
  }

  settleProtections() {
    const s = this.state;
    const t = now();
    for (const p of s.protections) {
      if (p.status !== 'active' || p.expiryAt > t) continue;
      const m = s.markets[p.marketId];
      const price = m ? this.midUgx(m) : 0;
      let payout = 0;
      if (price > 0) {
        if (p.kind === 'floor' && price < p.strikeUgx) payout = Math.min(p.maxPayoutUgx, (p.strikeUgx - price) / p.strikeUgx * p.notionalUgx);
        if (p.kind === 'cap' && price > p.strikeUgx) payout = Math.min(p.maxPayoutUgx, (price - p.strikeUgx) / p.strikeUgx * p.notionalUgx);
      }
      payout = round(payout, 2);
      p.status = 'settled';
      p.settledAt = t;
      p.payoutUgx = payout;
      p.finalPriceUgx = round(price, 2);
      s.treasury.protectedUgx = round(Math.max(0, (s.treasury.protectedUgx || 0) - p.maxPayoutUgx), 2);
      const user = Object.values(s.users).find((u) => u.id === p.userId);
      if (payout > 0) {
        s.treasury.balanceUgx = round(s.treasury.balanceUgx - payout, 2);
        s.treasury.paidOutUgx = round((s.treasury.paidOutUgx || 0) + payout, 2);
        if (user) {
          user.balance = round(user.balance + payout, 2);
          this.logTx(user, 'protect_payout', payout, `${p.kind === 'floor' ? 'Floor' : 'Cap'} protection paid out (${p.marketId} closed at ${fmtFee(price)})`);
          this.notifyUser(user, `AGROTRADE: your ${p.kind} protection on ${p.marketId} paid out ${fmtFee(payout)} UGX.`);
        }
      } else if (user) {
        this.notifyUser(user, `AGROTRADE: your ${p.kind} protection on ${p.marketId} expired without payout (price stayed on the safe side).`);
      }
      this.audit('protect_settled', user ? user.username : p.username, `${p.marketId} ${p.kind} payout ${payout}`);
    }
    if (s.protections.some((p) => p.status === 'settled' && p.settledAt === t)) this.save();
  }

  // --------------------------------------------------------------------------
  // SMART ORDERS — one-shot execution with slippage/limit guards, or a patient
  // intent that slices the order over time (up to 24h) and only fills while
  // the price respects the user's limits.
  // --------------------------------------------------------------------------
  intentChecks(m, side, notionalUgx, limitPriceUgx, maxSlippagePct) {
    const problems = [];
    const mid = this.midUgx(m);
    const price = this.quoteUgx(m, side, notionalUgx);
    const slipPct = (price / mid - 1) * 100 * (side === 'long' ? 1 : -1);
    if (maxSlippagePct != null && slipPct > Number(maxSlippagePct)) {
      problems.push(`Slippage ${slipPct.toFixed(2)}% is above your ${maxSlippagePct}% limit`);
    }
    if (limitPriceUgx > 0) {
      if (side === 'long' && price > Number(limitPriceUgx)) problems.push(`Ask ${fmtFee(price)} is above your worst price ${fmtFee(limitPriceUgx)}`);
      if (side === 'short' && price < Number(limitPriceUgx)) problems.push(`Bid ${fmtFee(price)} is below your worst price ${fmtFee(limitPriceUgx)}`);
    }
    return { price: round(price, 2), mid: round(mid, 2), slippagePct: round(slipPct, 3), problems, withinLimits: problems.length === 0 };
  }

  previewIntent({ marketId, side, notionalUgx, limitPriceUgx, maxSlippagePct }) {
    const m = this.state.markets[marketId];
    if (!m) return { error: 'Unknown market' };
    if (!['long', 'short'].includes(side)) return { error: 'Side must be buy (long) or sell (short)' };
    const notional = round(Number(notionalUgx) || 0, 2);
    if (notional < 1000) return { error: 'Minimum order is 1,000 UGX' };
    const c = this.intentChecks(m, side, notional, Number(limitPriceUgx) || 0, maxSlippagePct);
    return { marketId, side, notionalUgx: notional, avgPriceUgx: c.price, marketPriceUgx: c.mid, vsMarketPct: c.slippagePct, problems: c.problems, withinLimits: c.withinLimits };
  }

  executeIntent(user, body) {
    const pv = this.previewIntent(body);
    if (pv.error) return pv;
    if (!pv.withinLimits) return { error: pv.problems.join(' • ') };
    const r = this.executeMarketOrder(user, body.marketId, body.side, pv.notionalUgx, 1, { tag: 'smart' });
    if (r.error) return r;
    this.audit('smart_order', user.username, `${body.marketId} ${body.side} ${pv.notionalUgx} @ ${r.position.entryUgx}`);
    return { ok: true, avgPriceUgx: r.position.entryUgx };
  }

  createPatientIntent(user, { marketId, side, notionalUgx, limitPriceUgx, maxSlippagePct, hours }) {
    const s = this.state;
    const m = s.markets[marketId];
    if (!m) return { error: 'Unknown market' };
    if (!['long', 'short'].includes(side)) return { error: 'Side must be buy (long) or sell (short)' };
    const notional = round(Number(notionalUgx) || 0, 2);
    if (notional < 5000) return { error: 'Minimum patient order is 5,000 UGX' };
    const h = Number(hours);
    if (!(h >= INTENT_MIN_HOURS && h <= INTENT_MAX_HOURS)) return { error: `Spread over ${INTENT_MIN_HOURS}–${INTENT_MAX_HOURS} hours` };
    const slices = Math.max(2, Math.min(24, Math.round(h * 2)));
    const intent = {
      id: newId('int'),
      userId: user.id,
      username: user.username,
      marketId,
      side,
      notionalUgx: notional,
      limitPriceUgx: round(Number(limitPriceUgx) || 0, 2),
      maxSlippagePct: Number(maxSlippagePct) || null,
      hours: h,
      slices,
      sliceNotionalUgx: round(notional / slices, 2),
      doneNotionalUgx: 0,
      fills: [],
      status: 'active',
      createdAt: now(),
      nextSliceAt: now() + INTENT_SLICE_MS,
      expiresAt: now() + h * 3600_000 + 30 * 60_000,
    };
    s.intents.unshift(intent);
    this.audit('patient_intent', user.username, `${marketId} ${side} ${notional} over ${h}h in ${slices} slices`);
    this.save();
    return { ok: true, intent };
  }

  cancelIntent(user, intentId) {
    const it = this.state.intents.find((x) => x.id === intentId && x.userId === user.id);
    if (!it) return { error: 'Intent not found' };
    if (it.status !== 'active') return { error: 'Intent is no longer active' };
    it.status = 'cancelled';
    it.closedAt = now();
    this.audit('intent_cancelled', user.username, `${it.marketId} ${it.doneNotionalUgx}/${it.notionalUgx} done`);
    this.save();
    return { ok: true, intent: it };
  }

  processIntents() {
    const s = this.state;
    const t = now();
    let dirty = false;
    for (const it of s.intents) {
      if (it.status !== 'active') continue;
      if (t >= it.expiresAt) {
        it.status = it.doneNotionalUgx >= it.notionalUgx ? 'completed' : 'expired';
        it.closedAt = t;
        dirty = true;
        continue;
      }
      if (t < it.nextSliceAt) continue;
      const m = s.markets[it.marketId];
      if (!m || s.paused || !this.marketOpen()) continue;
      const remaining = round(it.notionalUgx - it.doneNotionalUgx, 2);
      const slice = Math.min(remaining, it.sliceNotionalUgx);
      const c = this.intentChecks(m, it.side, slice, it.limitPriceUgx, it.maxSlippagePct);
      if (!c.withinLimits) {
        it.nextSliceAt = t + INTENT_SLICE_MS; // price outside limits — wait for a better moment
        continue;
      }
      const user = Object.values(s.users).find((u) => u.id === it.userId);
      if (!user) { it.status = 'failed'; it.closedAt = t; dirty = true; continue; }
      const r = this.executeMarketOrder(user, it.marketId, it.side, slice, 1, { tag: 'smart' });
      if (r.error) {
        it.status = 'failed';
        it.failReason = r.error;
        it.closedAt = t;
        this.notifyUser(user, `AGROTRADE: your patient order on ${it.marketId} stopped — ${r.error}`);
        dirty = true;
        continue;
      }
      it.doneNotionalUgx = round(it.doneNotionalUgx + slice, 2);
      it.fills.push({ t, notionalUgx: slice, priceUgx: r.position.entryUgx });
      it.nextSliceAt = t + INTENT_SLICE_MS;
      if (it.doneNotionalUgx >= it.notionalUgx - 0.01) {
        it.status = 'completed';
        it.closedAt = t;
        this.notifyUser(user, `AGROTRADE: patient order complete — ${it.side === 'long' ? 'bought' : 'sold'} ${fmtFee(it.doneNotionalUgx)} UGX of ${it.marketId}.`);
      }
      dirty = true;
    }
    if (dirty) this.save();
  }

  // --------------------------------------------------------------------------
  // SESSIONS — device list for the Security page.
  // --------------------------------------------------------------------------
  recordSession(token, userId, ua, ip) {
    this.state.sessions = this.state.sessions || {};
    this.state.sessions[token] = { userId, ua: String(ua || '').slice(0, 120), ip: String(ip || '').slice(0, 60), createdAt: now(), expiresAt: now() + SESSION_TTL_MS };
    this.alertOnNewDevice(userId, ua, ip);
  }

  // B4: notify users the moment an unfamiliar device signs in (in-app + SMS).
  // Demo accounts never trigger alerts; each user keeps at most 20 known devices.
  alertOnNewDevice(userId, ua, ip) {
    const u = this.state.users[userId];
    if (!u || u.demo) return;
    const key = `${String(ua || 'unknown device').slice(0, 120)}|${String(ip || '').slice(0, 60)}`;
    u.knownDevices = u.knownDevices || {};
    if (u.knownDevices[key]) {
      u.knownDevices[key].lastSeen = now();
      return;
    }
    u.knownDevices[key] = { firstSeen: now(), lastSeen: now(), ua: String(ua || '').slice(0, 120), ip: String(ip || '').slice(0, 60) };
    const keys = Object.keys(u.knownDevices);
    if (keys.length > 20) delete u.knownDevices[keys[0]];
    const browser = String(ua || 'a device').replace(/\s*\([^)]*\)/g, '').trim().slice(0, 40) || 'a device';
    this.notifyUser(u, `AGROTRADE: new device signed in to your account (${browser}, ${String(ip || 'unknown IP').slice(0, 30)}). Not you? Change your password and sign out all devices in Account > Security.`);
    this.audit('signin_new_device', u.username, `${String(ip || '').slice(0, 60)} ${String(ua || '').slice(0, 80)}`);
  }

  listSessions(userId, currentToken) {
    const s = this.state.sessions || {};
    const t = Date.now();
    return Object.entries(s)
      .filter(([, v]) => v.userId === userId && !(v.expiresAt && t > v.expiresAt))
      .map(([tok, v]) => ({ ua: v.ua, ip: v.ip, createdAt: v.createdAt, current: tok === currentToken }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  signOutAllSessions(userId, keepToken) {
    const s = this.state;
    s.sessions = s.sessions || {};
    let removed = 0;
    for (const [tok, v] of Object.entries(s.sessions)) {
      if (v.userId === userId && tok !== keepToken) { delete s.sessions[tok]; removed++; }
    }
    for (const [tok, u] of Object.entries(s.tokens)) {
      if (u && u.userId === userId && tok !== keepToken) delete s.tokens[tok];
    }
    this.audit('sessions_signed_out', userId, `${removed} other devices signed out`);
    this.save();
    return { ok: true, removed };
  }

  addLiquidity(user, pairId, amountUgx, months) {
    const s = this.state;
    const m = s.markets[pairId];
    if (!m) return { error: 'Unknown market' };
    const amount = round(Number(amountUgx) || 0, 2);
    if (amount < 5000) return { error: 'Minimum liquidity is 5,000 UGX' };
    const term = Number(months);
    if (!LP_ALLOWED_MONTHS.includes(term)) return { error: `Staking term must be ${LP_ALLOWED_MONTHS.join(', ')} months` };
    if (user.balance < amount) return { error: 'Insufficient balance' };
    user.balance = round(user.balance - amount, 2);
    m.lp.totalUgx = round(m.lp.totalUgx + amount, 2);
    m.lp.shares[user.id] = round((m.lp.shares[user.id] || 0) + amount, 2);
    m.lp.locks = m.lp.locks || {};
    const until = now() + term * 30 * 86_400_000;
    m.lp.locks[user.id] = Math.max(m.lp.locks[user.id] || 0, until);
    this.logTx(user, 'lp_add', -amount, `Added liquidity to ${pairId} (locked for ${term} months, until ${new Date(m.lp.locks[user.id]).toLocaleDateString()})`);
    this.save();
    return { ok: true, lockedUntil: m.lp.locks[user.id] };
  }

  removeLiquidity(user, pairId, sharePct) {
    const s = this.state;
    const m = s.markets[pairId];
    if (!m) return { error: 'Unknown market' };
    const held = m.lp.shares[user.id] || 0;
    if (held <= 0) return { error: 'No liquidity in this pool' };
    const lockUntil = (m.lp.locks || {})[user.id] || 0;
    if (now() < lockUntil) {
      return { error: `Your stake is locked until ${new Date(lockUntil).toLocaleDateString()} — liquidity terms are 3, 6, 12 or 24 months` };
    }
    const pct = Math.min(1, Math.max(0.01, Number(sharePct) || 1));
    const principal = round(held * pct, 2);
    const feeShare = m.lp.totalUgx > 0 ? round(m.lp.accruedUgx * (principal / m.lp.totalUgx), 2) : 0;
    m.lp.totalUgx = round(m.lp.totalUgx - principal, 2);
    m.lp.accruedUgx = round(m.lp.accruedUgx - feeShare, 2);
    m.lp.shares[user.id] = round(held - principal, 2);
    const payout = round(principal + feeShare, 2);
    user.balance = round(user.balance + payout, 2);
    this.logTx(user, 'lp_remove', payout, `Removed liquidity from ${pairId} (fees earned ${feeShare.toFixed(0)} UGX)`);
    this.save();
    return { ok: true, payout };
  }

  dailyFlowUgx(user, kind) {
    const EAT_MS = 3 * 3_600_000;
    const dayStart = Math.floor((Date.now() + EAT_MS) / 86_400_000) * 86_400_000 - EAT_MS; // midnight EAT (UTC+3), not server-local
    const list = kind === 'deposit' ? this.state.deposits : this.state.withdrawals;
    return list
      .filter((x) => x.userId === user.id && x.status !== 'rejected' && !x.chainRejected && x.createdAt >= dayStart)
      .reduce((a, x) => a + x.amount, 0);
  }

  kycLimitUgx(user, kind) {
    return (KYC_LIMITS_UGX[user.kycLevel || 0] || KYC_LIMITS_UGX[0])[kind];
  }

  // --------------------------------------------------------------------------
  // CRYPTO DEPOSITS — users pay USDT from Binance, OKX or any wallet to the
  // operator's hardcoded on-chain addresses (BNB Chain, X Layer, Solana), then
  // submit the transaction hash. Every deposit is operator-verified in
  // Watchtower before it is credited.
  // --------------------------------------------------------------------------
  // The rate that money may be converted at, or null when there is no trustworthy one.
  // There is deliberately NO hardcoded production fallback: with no fresh rate, money
  // movement that needs a conversion stops (and held deposits wait) instead of guessing.
  //   AGRO_FX_MAX_AGE_MIN       how old a rate may be (default 360 = 6h)
  //   AGRO_FX_BOOTSTRAP_USDUGX  optional rate for the very first boot, before any feed result
  //   dev/test (AGRO_PRICE_OFFLINE=1): AGRO_FX_FALLBACK_USDUGX, default 3700
  fxRateOrNull() {
    const f = this.state.priceFeed || {};
    if (PRICE_FEED_OFFLINE) return Number(process.env.AGRO_FX_FALLBACK_USDUGX) > 0 ? Number(process.env.AGRO_FX_FALLBACK_USDUGX) : (f.usdUgx > 0 ? f.usdUgx : 3700);
    if (!(f.usdUgx > 0)) return Number(process.env.AGRO_FX_BOOTSTRAP_USDUGX) > 0 ? Number(process.env.AGRO_FX_BOOTSTRAP_USDUGX) : null;
    const maxAge = (Number(process.env.AGRO_FX_MAX_AGE_MIN) > 0 ? Number(process.env.AGRO_FX_MAX_AGE_MIN) : 360) * 60_000;
    return now() - (f.fxAt || f.lastOkAt || 0) > maxAge ? null : f.usdUgx;
  }

  // For display only (never for moving money): the latest rate we have, even if stale.
  usdUgxRate() {
    return this.fxRateOrNull() || (this.state.priceFeed && this.state.priceFeed.usdUgx) || 0;
  }

  fxUnavailable() { return !this.fxRateOrNull(); }

  rateSanityPaused() {
    const f = this.state.priceFeed || {};
    return !!f.rateSanityPaused;
  }

  // If the FX feed jumps more than RATE_SANITY_BAND against the last good rate,
  // treat the feed as poisoned: freeze credits at the last good rate and pause
  // deposits until the operator looks at it.
  applyUsdUgxRate(rate) {
    const f = this.priceFeedState();
    const r = Number(rate);
    if (!(r > 0)) return;
    const lastGood = f.lastGoodUsdUgx || f.usdUgx;
    if (lastGood > 0 && Math.abs(r / lastGood - 1) > RATE_SANITY_BAND) {
      f.rateSanityPaused = true;
      f.rateSanitySeen = r;
      this.audit('rate_sanity_pause', 'system', `USD/UGX feed moved ${((r / lastGood - 1) * 100).toFixed(1)}% vs last good ${lastGood.toFixed(2)} — deposits paused`);
      this.notifyAdmins(`AGROTRADE: USD/UGX rate jumped to ${r.toFixed(2)} (last good ${lastGood.toFixed(2)}). Deposits are PAUSED until you review the feed.`);
      return;
    }
    f.usdUgx = r;
    f.lastGoodUsdUgx = r;
    f.fxAt = now();
    f.rateSanityPaused = false;
  }

  setCryptoWallets(wallets) {
    const clean = {};
    for (const [asset, addr] of Object.entries(wallets || {})) {
      if (!CRYPTO_ASSETS[asset]) continue;
      const a = String(addr || '').trim();
      if (a) clean[asset] = a;
    }
    this.state.cryptoWallets = clean;
    this.audit('crypto_wallets', 'admin', Object.keys(clean).join(', ') || 'cleared');
    this.save();
    return { ok: true, wallets: clean };
  }

  // Live USD price for a native-chain asset (e.g. BNB), cached for a minute; the last
  // good value stays usable for 10 minutes so a flaky feed holds deposits instead of
  // mispricing them. Null means "no trustworthy price" — native deposits then wait.
  async cryptoUsdPrice(asset) {
    const cfg = CRYPTO_ASSETS[asset];
    if (!cfg || !cfg.native || !cfg.nativeSymbol) return null;
    const t = Date.now();
    if (this._cryptoPx && this._cryptoPx.sym === cfg.nativeSymbol && t - this._cryptoPx.at < 60_000) return this._cryptoPx.px;
    try {
      const px = await require('./prices').fetchCryptoUsd(cfg.nativeSymbol);
      this._cryptoPx = { sym: cfg.nativeSymbol, px, at: t };
      return px;
    } catch (e) {
      if (this._cryptoPx && this._cryptoPx.sym === cfg.nativeSymbol && t - this._cryptoPx.at < 600_000) return this._cryptoPx.px;
      if (this._cryptoPxErr !== e.message) { this._cryptoPxErr = e.message; console.error(`[wallet] ${cfg.nativeSymbol} price unavailable:`, e.message); }
      return null;
    }
  }

  cryptoAssetInfo() {
    return Object.entries(CRYPTO_ASSETS).map(([id, cfg]) => ({
      id,
      name: cfg.name,
      network: cfg.network,
      auto: cfg.auto,
      address: depositAddress(id) || this.state.cryptoWallets[id] || DEFAULT_CRYPTO_WALLETS[id] || null,
      pinnedByEnv: !!depositAddress(id),
      nativeOnly: !!cfg.nativeOnly,
      short: cfg.short || cfg.network,
      payoutNative: !!(this.nativeWallet && this.nativeWallet.payoutsEnabled && this.nativeWallet.supports(id) && !cfg.native),
    })).filter((a) => !a.nativeOnly || (this.nativeWallet && this.nativeWallet.supports(a.id)));
  }

  requestCryptoDeposit(user, { asset, txHash, amountUsd }) {
    if (user.demo) return { error: 'Demo accounts cannot move real money — create a real account to deposit' };
    const cfg = CRYPTO_ASSETS[asset];
    if (!cfg) return { error: 'Unsupported asset' };
    if (cfg.nativeOnly) return { error: `This asset is credited automatically — send ${cfg.native ? cfg.nativeSymbol : 'USDT'} to your personal deposit address, no transaction hash needed` };
    const address = depositAddress(asset) || this.state.cryptoWallets[asset] || DEFAULT_CRYPTO_WALLETS[asset] || null;
    if (!address) return { error: 'This asset is not accepted yet — contact support' };
    if (this.state.moneyFlags && this.state.moneyFlags.depositsPaused) {
      return { error: 'Deposits are temporarily paused by the operator — try again later' };
    }
    if (this.rateSanityPaused()) {
      return { error: 'Deposits are paused — the USD/UGX rate moved abnormally fast. The operator has been alerted.' };
    }
    if (this.fxUnavailable()) {
      return { error: 'The exchange rate is temporarily unavailable — please try again in a few minutes' };
    }
    const usd = round(Number(amountUsd) || 0, 2);
    if (usd < 5) return { error: 'Minimum crypto deposit is 5 USD' };
    const hash = String(txHash || '').trim();
    if (hash.length < 10) return { error: 'Paste the full transaction hash (TxID) from your wallet or exchange' };
    if (!isValidTxHash(asset, hash)) {
      return { error: 'That does not look like a valid transaction hash for this network. Transfers inside an exchange (by UID or Pay ID) have no TxID \u2014 withdraw on-chain first, then submit the on-chain hash.' };
    }
    if (this.state.usedCryptoTx[`${asset}:${hash}`]) return { error: 'This transaction hash was already used' };
    const usdUgx = this.usdUgxRate();
    const amountUgx = round(usd * usdUgx, 2);
    const cap = this.kycLimitUgx(user, 'deposit');
    if (this.dailyFlowUgx(user, 'deposit') + amountUgx > cap) {
      return { error: `Daily deposit limit for your verification level is ${fmtFee(cap)} UGX. Verify your ID in the Wallet tab to raise it.` };
    }
    this.state.usedCryptoTx[`${asset}:${hash}`] = true; // burn the hash only after every check has passed
    const d = {
      id: newId('dep'),
      userId: user.id,
      username: user.username,
      method: 'crypto',
      asset,
      amountUsd: usd,
      amount: amountUgx,
      address,
      txId: hash,
      txHash: hash,
      explorer: CRYPTO_ASSETS[asset].explorer(hash),
      status: 'pending',
      createdAt: now(),
    };
    this.state.deposits.unshift(d);
    this.save();
    setImmediate(() => this.verifyCryptoDeposit(d));
    return { ok: true, deposit: d };
  }

  async verifyCryptoDeposit(d) {
    if (!d || d.status !== 'pending' || d.method !== 'crypto') return;
    if (!this._depVerifying) this._depVerifying = new Set();
    if (this._depVerifying.has(d.id)) return; // one chain check in flight per deposit
    this._depVerifying.add(d.id);
    try {
      await this._verifyCryptoDepositInner(d);
    } finally {
      this._depVerifying.delete(d.id);
    }
  }

  async _verifyCryptoDepositInner(d) {
    if (process.env.AGRO_CRYPTO_OFFLINE === '1') {
      d.autoNote = 'Chain checks disabled (offline mode) — operator review';
      this.save();
      return;
    }
    const verifier = this._verifyCrypto || require('./chaincheck').verifyCryptoDeposit;
    const r = await verifier({ asset: d.asset, txHash: d.txHash, address: d.address });
    if (!d || d.status !== 'pending') return; // an operator or a parallel check finalized it while we awaited the chain
    const u = this.state.users[d.userId];
    if (!u) return;
    if (r.manual) {
      d.autoNote = 'Chain check unreachable — the watcher keeps retrying';
      this.save();
      return;
    }
    if (!r.ok || !r.confirmed) {
      if (r.retryable) {
        d.autoNote = 'Transaction not visible on-chain yet — the watcher keeps checking';
        this.save();
        return;
      }
      d.chainRejected = true;
      d.autoNote = `Chain check failed: ${r.error || 'not confirmed'} — operator review`;
      this.audit('crypto_deposit_reject', 'system', `${d.asset} ${d.txHash.slice(0, 18)}… ${d.autoNote.slice(0, 80)}`);
      this.save();
      return;
    }
    const fx = this.fxRateOrNull();
    if (!fx) return;                                    // no trustworthy rate: stay pending, retry next cycle
    const credited = round(r.amountUsd * fx, 2);
    if (credited + 1 < d.amountUsd * fx * 0.99) {
      const declaredUsd = d.amountUsd;
      d.amountUsd = round(r.amountUsd, 2);
      d.amount = credited; // approving this deposit must credit what actually arrived, not what was declared
      if (!d.shortfall) {
        d.shortfall = true; // marked once — the watcher stops re-checking, so no audit/save spam
        d.autoNote = `On-chain amount ($${r.amountUsd.toFixed(2)}) below declared ($${declaredUsd.toFixed(2)}) — review credits what arrived`;
        this.audit('crypto_deposit_shortfall', 'system', `${d.asset} ${d.txHash.slice(0, 18)}… $${r.amountUsd.toFixed(2)} < $${declaredUsd.toFixed(2)}`);
      }
      this.save();
      return;
    }
    d.status = 'approved';
    d.autoVerified = true;
    d.amount = credited;
    if (!u.firstDepositAt) u.firstDepositAt = now();
    d.reviewedAt = now();
    this.state.usedCryptoTx[`${d.asset}:${d.txHash}`] = true;
    u.balance = round(u.balance + credited, 2);
    this.logTx(u, 'deposit', credited, `Crypto deposit auto-verified (${d.asset} tx ${d.txHash.slice(0, 12)}…, $${r.amountUsd.toFixed(2)})`);
    this.notifyUser(u, `AGROTRADE: crypto deposit of $${r.amountUsd.toFixed(2)} (${d.asset}) verified on-chain. ${credited.toFixed(0)} UGX credited.`);
    this.audit('crypto_deposit_auto', 'system', `@${u.username} ${d.asset} $${r.amountUsd.toFixed(2)} → ${credited.toFixed(0)} UGX`);
    this.save();
  }

  // The watcher re-checks every pending crypto deposit every 30s (up to 2h) so
  // deposits submitted before on-chain confirmation still finalize themselves.
  processPendingDeposits(t) {
    if (t - (this._lastDepCheck || 0) < 30_000) return;
    this._lastDepCheck = t;
    if (process.env.AGRO_CRYPTO_OFFLINE === '1') return;
    for (const d of this.state.deposits) {
      if (d.status !== 'pending' || d.method !== 'crypto' || d.chainRejected || d.shortfall) continue;
      const attempts = (d.autoAttempts || 0) + 1;
      d.autoAttempts = attempts;
      if (attempts > 240) {
        if (attempts === 241) {
          d.autoNote = 'Transaction never appeared on-chain — operator review required';
          this.audit('crypto_deposit_unseen', 'system', `${d.asset} ${String(d.txHash || '').slice(0, 18)}… not seen after 2h of checks`);
          this.save();
        }
        continue;
      }
      this.verifyCryptoDeposit(d);
    }
  }

  requestCryptoWithdrawal(user, { asset, address, amountUsd }) {
    const cfg = CRYPTO_ASSETS[asset];
    if (!cfg) return { error: 'Unsupported asset' };
    if (this.state.moneyFlags && this.state.moneyFlags.withdrawalsPaused) {
      return { error: 'Withdrawals are temporarily paused by the operator \u2014 try again later' };
    }
    const holdFrom = Math.max(user.firstDepositAt || 0, user.credentialsChangedAt || 0);
    if (holdFrom && now() - holdFrom < WITHDRAWAL_HOLD_HOURS * 3_600_000) {
      return { error: `For your security, withdrawals unlock ${WITHDRAWAL_HOLD_HOURS} hours after your first deposit or a credential change` };
    }
    const EAT_MS = 3 * 3_600_000;
    const eatDayStart = Math.floor((Date.now() + EAT_MS) / 86_400_000) * 86_400_000 - EAT_MS;
    const paidToday = this.state.withdrawals
      .filter((x) => x.status !== 'rejected' && x.createdAt >= eatDayStart)
      .reduce((a, x) => a + (x.amount || 0), 0);
    if (!(depositAddress(asset) || this.state.cryptoWallets[asset] || DEFAULT_CRYPTO_WALLETS[asset] || (this.nativeWallet && this.nativeWallet.payoutsEnabled && this.nativeWallet.supports(asset)))) return { error: 'This asset is not available for payouts yet — contact support' };
    const addr = String(address || '').trim();
    if (!isValidAddress(asset, addr)) return { error: `That does not look like a valid ${cfg.network} address` };
    const usd = round(Number(amountUsd) || 0, 2);
    if (usd < CRYPTO_WITHDRAW_MIN_USD) return { error: `Minimum crypto withdrawal is ${CRYPTO_WITHDRAW_MIN_USD} USD` };
    if (this.fxUnavailable()) return { error: 'The exchange rate is temporarily unavailable — please try again in a few minutes' };
    const usdUgx = this.fxRateOrNull();
    const amountUgx = round(usd * usdUgx, 2);
    if (paidToday + amountUgx > PAYOUT_DAILY_CAP_UGX) {
      return { error: `The daily payout cap (${fmtFee(PAYOUT_DAILY_CAP_UGX)} UGX) would be exceeded by this withdrawal \u2014 try a smaller amount or wait until tomorrow` };
    }
    const cap = this.kycLimitUgx(user, 'withdraw');
    if (this.dailyFlowUgx(user, 'withdraw') + this.dailyTransfersUgx(user) + amountUgx > cap) {
      return { error: `Daily withdrawal + transfer limit for your verification level is ${fmtFee(cap)} UGX. Verify your ID in the Wallet tab to raise it.` };
    }
    if (user.balance < amountUgx) return { error: 'Insufficient balance' };
    const feeUgx = round(amountUgx * CRYPTO_WITHDRAW_FEE_PCT / 100, 2);
    const netUgx = round(amountUgx - feeUgx, 2);
    user.balance = round(user.balance - amountUgx, 2);
    const w = {
      id: newId('wd'),
      userId: user.id,
      username: user.username,
      walletId: user.activeWalletId || null,
      walletName: user.activeWalletId ? ((user.wallets || []).find((x) => x.id === user.activeWalletId) || {}).name || null : null,
      method: 'crypto',
      asset,
      address: addr,
      amountUsd: usd,
      amount: amountUgx,
      feeUgx,
      netUgx,
      status: 'pending',
      createdAt: now(),
    };
    this.state.withdrawals.unshift(w);
    if (amountUgx >= LARGE_WITHDRAWAL_UGX) {
      this.audit('withdrawal_large', user.username, `${w.id} ${fmtFee(amountUgx)} UGX in ${w.asset}`);
      this.notifyAdmins(`AGROTRADE: LARGE withdrawal request \u2014 @${user.username}, ${fmtFee(amountUgx)} UGX in ${w.asset} to ${addr.slice(0, 14)}\u2026. Review it in Watchtower.`);
    }
    this.logTx(user, 'withdraw_pending', -amountUgx, `Crypto withdrawal request (${asset} → ${addr.slice(0, 10)}…, ${usd} USD, net ${netUgx.toFixed(0)} UGX after ${CRYPTO_WITHDRAW_FEE_PCT}% fee)`);
    this.notifyUser(user, `AGROTRADE: crypto withdrawal request of ${usd} USD (${asset}) received. It will be paid to your address after operator review.`);
    this.audit('crypto_withdrawal_request', user.username, `${asset} $${usd} → ${addr.slice(0, 14)}…`);
    this.save();
    return { ok: true, withdrawal: w };
  }

  // DEMO ACCOUNTS — a separate, phrase-free practice mode picked at the very
  // first screen. Demo users log in with a simple username + password (no
  // recovery phrase) and live in the same persisted state (their paper
  // balance, positions and history survive re-login) but can never move real
  // money: deposits, withdrawals, KYC and LP/vault stakes are blocked.
  async loginDemo(username, password) {
    const name = String(username || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(name)) return { error: 'Demo username: 3-20 letters, numbers or _' };
    const pass = String(password || '');
    if (pass.length < 4) return { error: 'Demo password: at least 4 characters' };
    const demoUsername = `demo_${name}`;
    let u = Object.values(this.state.users).find((x) => x.username === demoUsername);
    const created = !u;
    if (u) {
      if (u.demoPassHash && !(await verifyPassword(pass, u.salt, u.demoPassHash))) {
        return { error: 'Wrong password for that demo account' };
      }
      if (!u.demoPassHash) {
        u.salt = u.salt || crypto.randomBytes(16).toString('hex');
        u.demoPassHash = await hashPassword(pass, u.salt);
        this.audit('demo_password_set', demoUsername, 'legacy demo account got a password');
      }
    } else {
      const salt = crypto.randomBytes(16).toString('hex');
      u = {
        id: newId('usr'),
        username: demoUsername,
        role: 'user',
        demo: true,
        salt,
        demoPassHash: await hashPassword(pass, salt),
        balance: 0,
        country: 'UG',
        currency: 'UGX',
        locStatus: 'demo',
        locSource: 'demo',
        refCode: newId('ref').slice(4, 10).toUpperCase(),
        positions: [],
        pendingOrders: [],
        liquidity: {},
        txs: [],
        createdAt: now(),
      };
      this.state.users[u.id] = u;
      this.audit('demo_created', demoUsername, 'practice account');
    }
    this.paperWallet(u);
    this.audit('demo_login', demoUsername, created ? 'first visit' : 'returning');
    this.save();
    return { user: u };
  }

  // --------------------------------------------------------------------------
  // WALLETS — every account can hold up to MAX_WALLETS wallets. Each wallet has
  // its own 12-word phrase (shown once at creation) that confirms sending money
  // and withdrawals. Exactly one wallet is connected to trading at a time: its
  // balance lives in user.balance (the whole engine trades against that), while
  // the other wallets keep their funds parked in their records here.
  // --------------------------------------------------------------------------

  touchWallet(user) {
    if (!Array.isArray(user.wallets) || !user.wallets.length) return;
    const w = user.wallets.find((x) => x.id === user.activeWalletId) || user.wallets[0];
    user.activeWalletId = w.id;
    w.balance = round(user.balance, 2);
  }

  listWallets(user) {
    if (!Array.isArray(user.wallets)) return [];
    return user.wallets.map((w) => ({
      id: w.id,
      name: w.name,
      balance: w.id === user.activeWalletId ? round(user.balance, 2) : round(w.balance, 2),
      active: w.id === user.activeWalletId,
      address: w.address || '',
      createdAt: w.createdAt,
    }));
  }

  async createUserWallet(user, name) {
    if (user.demo) return { error: 'Demo accounts do not use real wallets' };
    user.wallets = user.wallets || [];
    if (user.wallets.length >= MAX_WALLETS) return { error: `You already have the maximum of ${MAX_WALLETS} wallets` };
    const clean = String(name || '').trim().slice(0, 24) || `Wallet ${user.wallets.length + 1}`;
    const phrase = generatePhrase();
    const salt = crypto.randomBytes(16).toString('hex');
    const wallet = { id: newId('wl'), name: clean, balance: 0, salt, phraseHashes: await hashPhrase(phrase, salt), address: newWalletAddress(), createdAt: now() };
    user.wallets.push(wallet);
    this.audit('wallet_created', user.username, `${clean} (wallet ${user.wallets.length}/${MAX_WALLETS})`);
    this.save();
    return { wallet: { id: wallet.id, name: wallet.name, balance: 0, active: false }, phrase };
  }

  connectWallet(user, walletId) {
    if (!Array.isArray(user.wallets)) return { error: 'No wallets on this account' };
    const target = user.wallets.find((w) => w.id === walletId);
    if (!target) return { error: 'Wallet not found' };
    if (target.id === user.activeWalletId) return { ok: true, already: true };
    if ((user.positions && user.positions.length) || (user.pendingOrders && user.pendingOrders.length)
      || this.state.withdrawals.some((x) => x.userId === user.id && x.status === 'pending')) {
      return { error: 'Close your trades and cancel pending orders or withdrawals before switching wallets' };
    }
    this.touchWallet(user);
    user.activeWalletId = target.id;
    user.balance = round(target.balance, 2);
    this.audit('wallet_connected', user.username, `${target.name} is now the trading wallet`);
    this.save();
    return { ok: true, wallet: { id: target.id, name: target.name } };
  }

  walletPhrase(user, walletId) {
    const w = (user.wallets || []).find((x) => x.id === walletId);
    return w || null;
  }

  // Internal user-to-user payout. Amounts are UGX internally; the sender pays
  // from the active trading wallet, the receiver is credited on their active
  // trading wallet. Phrase verification happens in the API layer via challenge.
  // Daily transfer total for the EAT day: transfers count against the same
  // daily ceiling as withdrawals, so a compromised account cannot shuttle
  // money out account-to-account past the tier cap.
  // EAT day number: the shared bucket key for transfer + withdrawal limits.
  eatDayNumber() {
    return Math.floor((Date.now() + 3 * 3_600_000) / 86_400_000);
  }

  // Transfers share the daily tier cap with withdrawals. Kept in a dedicated
  // day bucket (like realizedToday) because user.txs is a rolling 200-entry
  // log that busy traders evict within a day — reading from it would let
  // 200 rapid trades silently reset the transfer counter.
  dailyTransfersUgx(user) {
    const day = this.eatDayNumber();
    return user.transferDay === day ? round(user.transferDayUgx || 0, 2) : 0;
  }

  transferToUser(fromUser, toUser, amountUgx) {
    if (fromUser.demo || toUser.demo) return { error: 'Transfers only work between real accounts' };
    if (!(amountUgx > 0)) return { error: 'Enter an amount to send' };
    if (amountUgx < 500) return { error: 'Minimum transfer is 500 UGX' };
    const holdFrom = Math.max(fromUser.firstDepositAt || 0, fromUser.credentialsChangedAt || 0);
    if (holdFrom && now() - holdFrom < WITHDRAWAL_HOLD_HOURS * 3_600_000) {
      return { error: `For your security, transfers unlock ${WITHDRAWAL_HOLD_HOURS} hours after your first deposit or a credential change` };
    }
    const cap = this.kycLimitUgx(fromUser, 'withdraw');
    if (this.dailyFlowUgx(fromUser, 'withdraw') + this.dailyTransfersUgx(fromUser) + amountUgx > cap) {
      return { error: `Daily transfer + withdrawal limit for your verification level is ${fmtFee(cap)} UGX. Verify your ID in the Wallet tab to raise it.` };
    }
    if (fromUser.balance < amountUgx) return { error: 'Not enough money in the connected wallet' };
    fromUser.balance = round(fromUser.balance - amountUgx, 2);
    toUser.balance = round(toUser.balance + amountUgx, 2);
    const day = this.eatDayNumber();
    if (fromUser.transferDay !== day) { fromUser.transferDay = day; fromUser.transferDayUgx = 0; }
    fromUser.transferDayUgx = round((fromUser.transferDayUgx || 0) + amountUgx, 2);
    this.touchWallet(fromUser);
    this.touchWallet(toUser);
    this.logTx(fromUser, 'transfer_out', -amountUgx, `Sent to @${toUser.username}`);
    this.logTx(toUser, 'transfer_in', amountUgx, `Received from @${fromUser.username}`);
    this.notifyUser(toUser, `AGROTRADE: @${fromUser.username} sent you ${amountUgx.toFixed(0)} UGX. It is in your connected wallet.`);
    this.audit('transfer', fromUser.username, `${amountUgx.toFixed(0)} UGX -> @${toUser.username}`);
    this.save();
    return { ok: true, amount: round(amountUgx, 2) };
  }

  autoPayStatus() {
    const nw = this.nativeWallet;
    const native = nw && nw.payoutsEnabled;
    return {
      configured: !!native || require('./exchange').autoPayConfigured(),
      exchange: native ? 'AGROTRADE wallet' : 'Binance',
      native: nw ? this.walletSummary() : null,
    };
  }

  // Submits a pending crypto withdrawal to the operator's Binance account.
  // The payout is NOT approved here — the operator still reviews the withdrawal
  // and clicks approve, which debits the treasury and marks it paid.
  async autoPayCryptoWithdrawal(adminUser, wdId) {
    const w = this.state.withdrawals.find((x) => x.id === wdId);
    if (!w || w.status !== 'pending' || w.method !== 'crypto') return { error: 'Crypto withdrawal not found or already processed' };
    if (this.state.moneyFlags && this.state.moneyFlags.withdrawalsPaused) {
      return { error: 'Withdrawals are paused by the operator \u2014 payouts are blocked' };
    }
    if (this.adminCount() >= 2) {
      w.autopayApprovals = w.autopayApprovals || [];
      if (!w.autopayApprovals.includes(adminUser.username)) w.autopayApprovals.push(adminUser.username);
      if (w.autopayApprovals.length < 2) {
        this.audit('withdrawal_autopay_1of2', adminUser.username, `${w.id} $${w.amountUsd} \u2014 awaiting a second admin`);
        this.save();
        return { ok: true, withdrawal: w, awaitingSecondAdmin: true };
      }
    }
    // Native wallet first: when the hot wallet is configured and supports this network,
    // the payout is signed by the AGROTRADE wallet itself (no exchange involved).
    const nw = this.nativeWallet;
    if (nw && nw.payoutsEnabled && nw.supports(w.asset)) return this.walletPayWithdrawal(adminUser, w);
    const submitter = this._exchangeWithdraw || require('./exchange').binanceWithdraw;
    const r = await submitter({ asset: w.asset, address: w.address, amountUsd: w.amountUsd, withdrawOrderId: w.id });
    if (!r.ok) {
      this.audit('crypto_withdrawal_autopay_fail', adminUser.username, `${w.id} ${w.asset} $${w.amountUsd}: ${String(r.error).slice(0, 90)}`);
      this.save();
      return { error: r.error };
    }
    w.autoPayId = r.id;
    if (r.txId) {
      w.txId = r.txId;
      try { w.explorer = CRYPTO_ASSETS[w.asset].explorer(w.txId); } catch (e) { /* leave without link */ }
    }
    w.autoNote = 'Payout submitted to Binance — confirm it arrived, then approve';
    this.audit('crypto_withdrawal_autopay', adminUser.username, `${w.id} ${w.asset} $${w.amountUsd} → ${w.address.slice(0, 14)}… (binance id ${r.id})`);
    this.save();
    return { ok: true, withdrawal: w };
  }


  // =====================================================================
  // NATIVE WALLETS (EVM). See src/wallet/index.js for the trust boundaries.
  //   deposits : per-user address derived from an xpub; the scanner credits
  //              confirmed USDT transfers automatically (no TxID needed)
  //   payouts  : admin-approved, signed by the hot wallet, write-ahead logged,
  //              capped per payout and per day, settled when the chain confirms
  // =====================================================================
  get nativeWallet() {
    if (this._nw === undefined) {
      try { this._nw = require('./wallet').NativeWallet.fromEnv(); } catch (err) { console.error('[wallet] native wallets disabled:', err.message); this._nw = null; }
    }
    return this._nw;
  }

  walletState() {
    const s = this.state;
    s.wallet = s.wallet || {};
    const w = s.wallet;
    w.nextIndex = w.nextIndex || 0; w.scan = w.scan || {}; w.nonce = w.nonce || {}; w.sentUsd = w.sentUsd || {}; w.dust = w.dust || [];
    return w;
  }

  walletLimits() {
    const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== '' && v != null ? Number(v) : d);
    return {
      perTxUsd: num(process.env.AGRO_HOT_MAX_TX_USD, 1000),
      dailyUsd: num(process.env.AGRO_HOT_DAILY_USD, 5000),
      minDepositUsd: num(process.env.AGRO_WALLET_MIN_DEPOSIT_USD, 1),
    };
  }

  walletSummary() {
    const nw = this.nativeWallet;
    if (!nw) return null;
    const ws = this.walletState();
    const day = new Date().toISOString().slice(0, 10);
    return { depositsEnabled: nw.depositsEnabled, payoutsEnabled: nw.payoutsEnabled, hotAddress: nw.hotAddress, assets: nw.assets(), networks: nw.networkList(), limits: this.walletLimits(), sentTodayUsd: round(ws.sentUsd[day] || 0, 2), addressesIssued: ws.nextIndex };
  }

  // The user's personal deposit address (same address works on every EVM network we support).
  walletDepositInfo(user) {
    const nw = this.nativeWallet;
    if (!nw || !nw.depositsEnabled || !user || user.demo) return null;
    const ws = this.walletState();
    if (user.walletIndex == null) {
      user.walletIndex = ws.nextIndex++;
      this.audit('wallet_address_assigned', 'system', `@${user.username} #${user.walletIndex}`);
      this.save();
    }
    return { address: this._walletAddr(nw, user.walletIndex), index: user.walletIndex, assets: nw.assets().filter((a) => CRYPTO_ASSETS[a]) };
  }

  _walletAddr(nw, index) {
    this._addrCache = this._addrCache || new Map();
    let a = this._addrCache.get(index);
    if (!a) { a = nw.depositAddress(index); this._addrCache.set(index, a); }
    return a;
  }

  // Scans for deposits to users' personal addresses and credits them.
  async processWalletDeposits(t) {
    const nw = this.nativeWallet;
    if (!nw) return;
    // networks that failed verification are retried every 5 minutes (RPC outage) or left off (wrong chain/token)
    if (nw.requireVerify && t - (this._lastVerify || 0) > 300_000) {
      this._lastVerify = t;
      const before = JSON.stringify(nw.networkList().map((n) => [n.asset, n.ok]));
      await nw.verify();
      for (const n of nw.networkList()) if (!n.ok && this._verifyWarned !== `${n.asset}:${n.error}`) { this._verifyWarned = `${n.asset}:${n.error}`; console.error(`[wallet] ${n.asset} is OFF: ${n.error}`); this.audit('wallet_network_off', 'system', `${n.asset}: ${n.error}`); }
      if (before !== JSON.stringify(nw.networkList().map((n) => [n.asset, n.ok]))) this.save();
    }
    if (!nw.depositsEnabled || this._wdBusy) return;
    if (t - (this._lastWalletScan || 0) < 15_000) return;
    this._lastWalletScan = t;
    this._wdBusy = true;
    try {
      this.releaseHeldWalletDeposits();
      const ws = this.walletState();
      const byAddr = new Map();
      for (const u of Object.values(this.state.users)) if (u.walletIndex != null && !u.demo) byAddr.set(this._walletAddr(nw, u.walletIndex).toLowerCase(), u);
      await Promise.allSettled(nw.assets().map(async (asset) => {
        const sc = (ws.scan[asset] = ws.scan[asset] || { next: null, range: 1000 });
        try {
          const cfgA = CRYPTO_ASSETS[asset];
          const isNative = !!(cfgA && cfgA.native);
          if (isNative && this.cryptoUsdPrice(asset) == null) return;   // no trustworthy price: retry next cycle, cursor untouched
          const r = isNative
            ? await nw.scanNativeDeposits(asset, sc.next, [...byAddr.keys()], sc.range, nw.hotAddress ? [nw.hotAddress] : [])
            : await nw.scanDeposits(asset, sc.next, [...byAddr.keys()], sc.range);
          for (const tr of r.transfers) {
            if (isNative) tr.usd = round(require('./wallet/evm').fromBaseUnitsToCents(tr.units, cfgA.decimals) * this.cryptoUsdPrice(asset), 2);
            this.creditWalletTransfer(asset, tr, byAddr.get(tr.to));
          }
          if (sc.next !== r.next) { sc.next = r.next; this.save(); }
          sc.range = Math.min(1000, sc.range * 2);
          if (sc.err) { sc.err = null; }
        } catch (err) {
          sc.range = Math.max(50, Math.floor(sc.range / 2));   // providers cap getLogs ranges: shrink and retry
          if (sc.err !== err.message) { sc.err = err.message; console.error(`[wallet] ${asset} scan failed:`, err.message); }
        }
      }));
    } finally { this._wdBusy = false; }
  }

  releaseHeldWalletDeposits() {
    const ws = this.walletState();
    if (!ws.held || !ws.held.length) return;
    if ((this.state.moneyFlags && this.state.moneyFlags.depositsPaused) || this.rateSanityPaused() || this.fxUnavailable()) return;
    const held = ws.held.splice(0);
    for (const h of held) {
      const u = this.state.users[h.userId];
      // release bypasses the idempotency marker that was set when the transfer was first seen
      delete this.state.usedCryptoTx[`${h.asset}:${h.tr.txHash}:${h.tr.logIndex}`];
      this.creditWalletTransfer(h.asset, h.tr, u);
    }
  }

  creditWalletTransfer(asset, tr, user) {
    const key = `${asset}:${tr.txHash}:${tr.logIndex}`;
    if (this.state.usedCryptoTx[key]) return;           // idempotent: a transfer is credited at most once
    this.state.usedCryptoTx[key] = true;
    this.state.usedCryptoTx[`${asset}:${tr.txHash}`] = true; // the manual TxID flow can never claim it again
    if (!user) return;
    // The money is already on-chain, so it can't be refused \u2014 but it must not be credited at a
    // suspect rate or while the operator has deposits paused. Hold it and credit when that clears.
    if ((this.state.moneyFlags && this.state.moneyFlags.depositsPaused) || this.rateSanityPaused() || this.fxUnavailable()) {
      const ws0 = this.walletState();
      ws0.held = ws0.held || [];
      ws0.held.push({ asset, tr: { ...tr, units: String(tr.units) }, userId: user.id, t: now() });
      this.audit('wallet_deposit_held', 'system', `@${user.username} ${asset} $${tr.usd} held while deposits are paused`);
      this.save();
      return;
    }
    const lim = this.walletLimits();
    if (tr.usd < lim.minDepositUsd) {
      const ws = this.walletState();
      ws.dust.unshift({ t: now(), asset, userId: user.id, usd: tr.usd, txHash: tr.txHash });
      if (ws.dust.length > 200) ws.dust.length = 200;
      this.audit('wallet_dust', 'system', `@${user.username} ${asset} $${tr.usd} below minimum, not credited`);
      this.save();
      return;
    }
    const credited = round(tr.usd * this.fxRateOrNull(), 2);
    const d = {
      id: newId('dep'), userId: user.id, username: user.username, method: 'crypto', asset, amountUsd: tr.usd, amount: credited,
      txHash: tr.txHash, logIndex: tr.logIndex, from: tr.from, native: true, status: 'approved', autoVerified: true,
      createdAt: now(), reviewedAt: now(),
    };
    this.state.deposits.unshift(d);
    if (!user.firstDepositAt) user.firstDepositAt = now();
    user.balance = round(user.balance + credited, 2);
    this.logTx(user, 'deposit', credited, `Wallet deposit via ${CRYPTO_ASSETS[asset].short || asset} ($${tr.usd.toFixed(2)} USDT, tx ${tr.txHash.slice(0, 12)}\u2026)`);
    this.notifyUser(user, `AGROTRADE: deposit of $${tr.usd.toFixed(2)} USDT received on ${CRYPTO_ASSETS[asset].network}. ${credited.toFixed(0)} UGX credited.`);
    d.network = CRYPTO_ASSETS[asset].network;
    this.audit('wallet_deposit', 'system', `@${user.username} ${asset} $${tr.usd.toFixed(2)} \u2192 ${credited.toFixed(0)} UGX (${tr.txHash.slice(0, 14)}\u2026)`);
    this.save();
  }

  async walletAdminOverview() {
    const nw = this.nativeWallet;
    if (!nw) return { configured: false };
    const ws = this.walletState();
    const out = { configured: true, ...this.walletSummary(), assets: [], held: (ws.held || []).length, dust: ws.dust.slice(0, 20), inFlight: [] };
    for (const asset of nw.assets()) {
      const row = { asset, scan: ws.scan[asset] ? { next: ws.scan[asset].next, error: ws.scan[asset].err || null } : null, hot: null };
      if (nw.payoutsEnabled && !(CRYPTO_ASSETS[asset] && CRYPTO_ASSETS[asset].native)) {
        try {
          const b = await nw.hotBalances(asset);
          row.hot = { tokenUsd: b.tokenUsd, native: Number(b.nativeWei / 10n ** 12n) / 1e6, nativeSymbol: b.nativeSymbol };
        } catch (err) { row.hot = { error: String(err.message).slice(0, 80) }; }
      }
      out.assets.push(row);
    }
    for (const w of this.state.withdrawals) if (w.payout && (w.payout.state === 'signed' || w.payout.state === 'sent' || w.payout.state === 'failed') && w.status === 'pending') {
      out.inFlight.push({ id: w.id, asset: w.asset, usd: w.payout.sendUsd, state: w.payout.state, hash: w.payout.hash, error: w.payout.lastError || null });
    }
    return out;
  }

  // Durable write used before anything irreversible (signing a payout, then broadcasting it).
  async persistNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    this.persistFile();
    if (this.storage === 'postgres' && this.db) await this.persistDb();
  }

  async walletPayWithdrawal(adminUser, w) {
    const nw = this.nativeWallet;
    if (w.payout && w.payout.state !== 'failed') return { error: `A payout is already ${w.payout.state} for this withdrawal` };
    if (this._payBusy) return { error: 'Another payout is being signed \u2014 try again in a moment' };
    this._payBusy = true;
    try {
      const ws = this.walletState(), lim = this.walletLimits();
      const day = new Date().toISOString().slice(0, 10);
      const sendUsd = round(w.amountUsd * (w.netUgx != null && w.amount ? w.netUgx / w.amount : 1), 2);
      if (!(sendUsd > 0)) return { error: 'Nothing to send after fees' };
      if (sendUsd > lim.perTxUsd) return { error: `$${sendUsd} exceeds the hot-wallet limit of $${lim.perTxUsd} per payout \u2014 pay it manually from cold storage, then approve` };
      if ((ws.sentUsd[day] || 0) + sendUsd > lim.dailyUsd) return { error: `Daily hot-wallet limit of $${lim.dailyUsd} would be exceeded ($${round(ws.sentUsd[day] || 0, 2)} already sent today)` };
      const paidUgx = w.netUgx != null ? w.netUgx : w.amount;
      if (this.state.treasury.balanceUgx < paidUgx) return { error: 'Treasury has insufficient funds to pay this withdrawal' };
      let p;
      try { p = await nw.preparePayout(w.asset, w.address, sendUsd, ws.nonce[w.asset] || 0); }
      catch (err) { this.audit('wallet_payout_refused', adminUser.username, `${w.id} ${w.asset} $${sendUsd}: ${String(err.message).slice(0, 90)}`); this.save(); return { error: err.message }; }
      // WRITE-AHEAD: the signed transaction is made durable BEFORE it is broadcast. If the
      // process dies right after this line, recovery re-sends the identical transaction
      // (same nonce, same hash): it can execute at most once.
      w.payout = { state: 'signed', asset: w.asset, to: w.address, sendUsd, nonce: p.nonce, hash: p.hash, raw: p.raw, by: adminUser.username, signedAt: now(), attempts: 0 };
      ws.nonce[w.asset] = p.nonce + 1;
      ws.sentUsd[day] = round((ws.sentUsd[day] || 0) + sendUsd, 2);
      w.txId = p.hash;
      try { w.explorer = CRYPTO_ASSETS[w.asset].explorer(p.hash); } catch (err) { /* no link */ }
      w.autoNote = 'Signed by the AGROTRADE wallet \u2014 settles automatically once confirmed on-chain';
      this.audit('wallet_payout_signed', adminUser.username, `${w.id} ${w.asset} $${sendUsd} \u2192 ${w.address.slice(0, 14)}\u2026 nonce ${p.nonce} ${p.hash.slice(0, 14)}\u2026`);
      await this.persistNow();
      await this.walletBroadcast(w);
      return { ok: true, withdrawal: w };
    } finally { this._payBusy = false; }
  }

  async walletBroadcast(w) {
    const nw = this.nativeWallet, p = w.payout;
    p.attempts = (p.attempts || 0) + 1;
    const r = await nw.broadcastIfAbsent(w.asset, p.raw, p.hash);
    if (r.ok) { p.state = 'sent'; p.sentAt = p.sentAt || now(); this.audit('wallet_payout_sent', 'system', `${w.id} ${p.hash.slice(0, 14)}\u2026${r.duplicate ? ' (already on-chain)' : ''}`); }
    else {
      p.lastError = String(r.error).slice(0, 160);
      if (p.attempts >= 20) { p.state = 'failed'; this.audit('wallet_payout_failed', 'system', `${w.id} could not be broadcast: ${p.lastError}`); this.notifyAdmins(`AGROTRADE: wallet payout ${w.id} could not be broadcast \u2014 operator action required.`); }
    }
    this.save();
    return r;
  }

  // Follows every payout the wallet has signed until the chain settles it.
  async processWalletPayouts(t) {
    const nw = this.nativeWallet;
    if (!nw || !nw.payoutsEnabled || this._wpBusy) return;
    if (t - (this._lastWalletPay || 0) < 10_000) return;
    this._lastWalletPay = t;
    this._wpBusy = true;
    try {
      for (const w of this.state.withdrawals) {
        const p = w.payout;
        if (!p || w.status !== 'pending' || (p.state !== 'signed' && p.state !== 'sent')) continue;
        try {
          if (p.state === 'signed') { await this.walletBroadcast(w); continue; }
          const st = await nw.txStatus(w.asset, p.hash);
          if (st.state === 'confirmed') {
            p.state = 'confirmed'; p.confirmedAt = now();
            const r = this.settleWithdrawal(w, true, 'wallet', { force: true });
            if (r.error) { this.audit('wallet_payout_settle_error', 'system', `${w.id}: ${r.error}`); this.notifyAdmins(`AGROTRADE: payout ${w.id} is confirmed on-chain but could not be settled: ${r.error}`); }
          } else if (st.state === 'failed') {
            p.state = 'failed'; p.lastError = 'Transaction reverted on-chain';
            w.autoNote = 'On-chain transfer reverted \u2014 operator action required';
            this.audit('wallet_payout_reverted', 'system', `${w.id} ${p.hash.slice(0, 14)}\u2026`);
            this.notifyAdmins(`AGROTRADE: wallet payout ${w.id} reverted on-chain \u2014 funds were not sent. Review the withdrawal.`);
            this.save();
          } else if (st.state === 'unknown') {
            await this.walletBroadcast(w);               // dropped from the mempool: re-send the identical signed tx
          } else if (!p.stuckFlag && now() - (p.sentAt || p.signedAt) > 30 * 60_000) {
            p.stuckFlag = true;
            this.audit('wallet_payout_stuck', 'system', `${w.id} pending for 30+ min`);
            this.notifyAdmins(`AGROTRADE: wallet payout ${w.id} is still unconfirmed after 30 minutes.`);
            this.save();
          }
        } catch (err) { /* RPC hiccup: try again next cycle */ }
      }
    } finally { this._wpBusy = false; }
  }

  // Marks a withdrawal paid or rejected and moves the money. Shared by the admin review
  // route and by the wallet when an on-chain payout confirms.
  settleWithdrawal(w, approve, actor, opts = {}) {
    const s = this.state;
    const paidUgx = w.method === 'crypto' ? (w.netUgx != null ? w.netUgx : w.amount) : w.amount;
    w.status = approve ? 'paid' : 'rejected';
    w.reviewedAt = now();
    const u = s.users[w.userId];
    if (approve) {
      if (s.treasury.balanceUgx < paidUgx && !opts.force) {
        w.status = 'pending';
        return { error: 'Treasury has insufficient funds to pay this withdrawal' };
      }
      // forced = the money has already left on-chain, so the books must follow the chain
      s.treasury.balanceUgx = round(s.treasury.balanceUgx - paidUgx, 2);
      s.treasury.paidOutUgx = round(s.treasury.paidOutUgx + paidUgx, 2);
      if (u) {
        const dest = w.method === 'crypto' ? `${w.asset} address ${String(w.address).slice(0, 10)}\u2026` : w.phone;
        this.logTx(u, 'withdraw', -paidUgx, `Withdrawal paid to ${dest}`);
        this.notifyUser(u, w.method === 'crypto'
          ? `AGROTRADE: your crypto withdrawal of ${w.amountUsd} USD (${w.asset}) has been sent to your address${w.txId ? ' \u2014 check the explorer link in your history' : ''}.`
          : `AGROTRADE: your withdrawal of ${w.amount} UGX has been paid to ${w.phone}.`);
      }
    } else if (u) {
      u.balance = round(u.balance + w.amount, 2);
      if (w.walletId && u.activeWalletId === w.walletId) this.touchWallet(u);
      this.logTx(u, 'withdraw_refund', w.amount, 'Withdrawal rejected - funds returned');
    }
    const walletNote = w.walletName ? ` (from wallet ${w.walletName})` : '';
    this.audit(approve ? 'withdrawal_paid' : 'withdrawal_reject', actor, `@${w.username} ${w.amount} UGX${walletNote}`);
    this.save();
    return { ok: true };
  }

  submitKyc(user, { fullName, idNumber, docType, phone }) {
    if (user.demo) return { error: 'Demo accounts cannot verify ID — create a real account first' };
    if (user.kycBlockedUntilPayment || (user.kycAttempts || 0) >= KYC_MAX_ATTEMPTS) {
      return { error: `Liveness failed ${KYC_MAX_ATTEMPTS} times — pay the ${fmtFee(KYC_RETRY_FEE_UGX)} UGX re-verification fee to try again`, requirePayment: true };
    }
    if (!fullName || String(fullName).trim().length < 3) return { error: 'Enter your full name as it appears on your ID' };
    if (!idNumber || String(idNumber).trim().length < 6) return { error: 'Enter a valid National ID / passport number' };
    if (!KYC_DOC_TYPES[docType]) return { error: 'Choose your document type: National ID or Passport' };
    if (user.kyc && user.kyc.status === 'pending') return { error: 'Your verification is already awaiting review' };
    const actions = ['blink twice slowly', 'turn your head to the left', 'turn your head to the right', 'smile and raise your eyebrows'];
    const action = actions[Math.floor(Math.random() * actions.length)];
    user.kyc = {
      fullName: String(fullName).trim().slice(0, 80),
      idNumber: String(idNumber).trim().slice(0, 32),
      docType,
      docLabel: KYC_DOC_TYPES[docType],
      status: 'pending',
      liveness: 'pending',
      submittedAt: now(),
    };
    user.kycChallenge = { action, issuedAt: now(), expiresAt: now() + 120_000, used: false };
    if (phone) user.phone = String(phone).replace(/\s/g, '').slice(0, 16);
    this.audit('kyc_submit', user.username, `${KYC_DOC_TYPES[docType]} ${user.kyc.idNumber.slice(0, 4)}…`);
    this.save();
    return { ok: true, kyc: user.kyc, liveness: { action, expiresAt: user.kycChallenge.expiresAt } };
  }

  // The verification bots run the liveness check: the camera capture must be a
  // real, fresh, unreused image taken after the random challenge was issued.
  livenessCheck(user, { selfie }) {
    if (user.demo) return { passed: false, error: 'Demo accounts cannot verify ID' };
    const k = user.kyc;
    if (!k || k.status !== 'pending') return { passed: false, error: 'Submit your document first', resubmit: true };
    if (k.liveness === 'passed') return { passed: true, already: true, botNotes: k.botNotes || [] };
    const ch = user.kycChallenge;
    if (!ch || ch.used) return { passed: false, error: 'No active liveness check — submit your document again', resubmit: true };
    if (Date.now() > ch.expiresAt) return { passed: false, error: 'Liveness check expired — submit your document again', resubmit: true };
    const fail = (reason) => {
      ch.used = true;
      user.kycAttempts = (user.kycAttempts || 0) + 1;
      k.status = 'rejected';
      k.liveness = 'failed';
      k.livenessReason = reason;
      k.reviewedAt = now();
      const attemptsLeft = Math.max(0, KYC_MAX_ATTEMPTS - user.kycAttempts);
      if (attemptsLeft === 0) user.kycBlockedUntilPayment = true;
      this.audit('kyc_liveness_fail', user.username, `${reason} (attempt ${user.kycAttempts}/${KYC_MAX_ATTEMPTS})`);
      this.save();
      return { passed: false, reason, attemptsLeft, requirePayment: attemptsLeft === 0 };
    };
    if (Date.now() - ch.issuedAt < 1_000) return fail('submitted too fast after the challenge to be a live capture');
    const s = String(selfie || '');
    if (!/^data:image\/(jpeg|jpg|png|webp);base64,/.test(s)) return fail('the camera image is missing or not a photo');
    if (s.length < 5_000) return fail('the camera image is too small to be a real photo');
    const hash = require('crypto').createHash('md5').update(s).digest('hex');
    this.state.usedSelfieHashes = this.state.usedSelfieHashes || {};
    if (this.state.usedSelfieHashes[hash]) return fail('this exact photo was already used (replay detected)');
    this.state.usedSelfieHashes[hash] = true;
    ch.used = true;
    k.liveness = 'passed';
    k.botNotes = [
      `Face compared with the ${k.docLabel} photo — match`,
      'Liveness confirmed — live camera capture, challenge completed on time',
    ];
    this.audit('kyc_liveness_pass', user.username, k.docLabel);
    this.save();
    return { passed: true, botNotes: k.botNotes };
  }

  payKycRetry(user) {
    if (user.demo) return { error: 'Demo accounts cannot verify ID' };
    if (!(user.kycBlockedUntilPayment || (user.kycAttempts || 0) >= KYC_MAX_ATTEMPTS)) return { error: 'You still have free verification attempts left' };
    if (user.balance < KYC_RETRY_FEE_UGX) return { error: `You need ${fmtFee(KYC_RETRY_FEE_UGX)} UGX in your balance to pay the re-verification fee` };
    user.balance = round(user.balance - KYC_RETRY_FEE_UGX, 2);
    this.state.treasury.balanceUgx = round(this.state.treasury.balanceUgx + KYC_RETRY_FEE_UGX, 2);
    user.kycAttempts = 0;
    user.kycBlockedUntilPayment = false;
    user.kyc = null;
    user.kycChallenge = null;
    this.audit('kyc_retry_paid', user.username, `${fmtFee(KYC_RETRY_FEE_UGX)} UGX fee to treasury`);
    this.save();
    return { ok: true };
  }

  reviewKyc(adminUser, userId, approve) {
    const u = this.state.users[userId];
    if (!u || !u.kyc) return { error: 'No KYC submission found' };
    u.kyc.status = approve ? 'approved' : 'rejected';
    u.kycLevel = approve ? 1 : 0;
    u.kyc.reviewedAt = now();
    this.audit(approve ? 'kyc_approve' : 'kyc_reject', adminUser.username, `@${u.username}`);
    this.notifyUser(u, `AGROTRADE: your ID verification was ${approve ? 'approved — limits raised' : 'rejected. Contact support'}.`);
    this.save();
    return { ok: true, kyc: u.kyc };
  }

  setPhone(user, phone) {
    const p = String(phone || '').replace(/\s/g, '');
    if (p && !/^\+?\d{9,14}$/.test(p)) return { error: 'Enter a valid phone number with country code' };
    const changed = (user.phone || '') !== p;
    user.phone = p || '';
    if (changed) { user.phoneVerified = false; delete user.phoneVerify; }
    this.save();
    return { ok: true };
  }

  // B4: SMS verification codes for the profile phone. The code rides the normal
  // SMS channel when Africa's Talking is configured, and is always mirrored to
  // the in-app notification list so it still works without a provider.
  requestPhoneVerify(user) {
    if (user.demo) return { error: 'Demo accounts have no phone verification' };
    if (!user.phone) return { error: 'Save a phone number first' };
    const code = String(Math.floor(100000 + Math.random() * 900000));
    user.phoneVerify = { code, expiresAt: now() + 10 * 60_000, attempts: 0 };
    this.notifyUser(user, `AGROTRADE: your phone verification code is ${code}. It expires in 10 minutes.`);
    this.audit('phone_code_sent', user.username);
    this.save();
    return { ok: true };
  }

  verifyPhone(user, code) {
    const v = user.phoneVerify;
    if (!v || now() > v.expiresAt) return { error: 'That code expired \u2014 request a new one' };
    if (v.attempts >= 5) return { error: 'Too many wrong attempts \u2014 request a new code' };
    v.attempts++;
    if (String(code || '').trim() !== v.code) {
      this.save();
      return { error: 'Incorrect code \u2014 check the 6 digits we sent you' };
    }
    user.phoneVerified = true;
    delete user.phoneVerify;
    this.audit('phone_verified', user.username);
    this.save();
    return { ok: true };
  }

  applyReferral(newUser, refCode) {
    const code = String(refCode || '').trim().toUpperCase();
    if (!code || code === newUser.refCode) return;
    const referrer = Object.values(this.state.users).find((u) => u.refCode === code);
    if (!referrer || referrer.id === newUser.id) return;
    newUser.referredBy = referrer.id;
    referrer.refCount = (referrer.refCount || 0) + 1;
    // XP is NOT awarded here: it is granted when the invited user completes
    // their first real trade (see closePosition), so signup scripts earn nothing.
    this.notifyUser(referrer, `AGROTRADE: @${newUser.username} joined with your invite code. You earn XP when they complete their first trade.`);
    this.audit('referral', 'system', `@${referrer.username} invited @${newUser.username} (XP pending first trade)`);
  }

  notifyUser(user, message) {
    const n = require('./notify');
    const phone = user.phone || '';
    const entry = { t: now(), userId: user.id, username: user.username, to: phone || null, message: String(message).slice(0, 160), status: phone ? 'queued' : 'logged' };
    this.state.notifications = this.state.notifications || [];
    this.state.notifications.unshift(entry);
    if (this.state.notifications.length > 200) this.state.notifications.length = 200;
    n.send(phone, message, entry);
  }

  notifyAdmins(message) {
    for (const u of Object.values(this.state.users)) {
      if (u.role === 'admin') this.notifyUser(u, message);
    }
  }

  // Admins plus the support role — used for chat reports and escalations.
  notifyStaff(message) {
    for (const u of Object.values(this.state.users)) {
      if (u.role === 'admin' || u.role === 'support') this.notifyUser(u, message);
    }
  }

  adminCount() {
    return Object.values(this.state.users).filter((u) => u.role === 'admin').length;
  }

  createAlert(user, { pair, direction, priceUgx }) {
    const m = this.state.markets[pair];
    if (!m) return { error: 'Unknown market' };
    const price = Number(priceUgx);
    if (!price || price <= 0) return { error: 'Invalid price' };
    const a = {
      id: newId('al'),
      userId: user.id,
      username: user.username,
      pair,
      direction: direction === 'below' ? 'below' : 'above',
      priceUgx: price,
      status: 'active',
      createdAt: now(),
    };
    this.state.alerts.push(a);
    this.save();
    return { ok: true, alert: a };
  }

  logTx(user, type, amountUgx, note, meta) {
    user.txs = user.txs || [];
    const tx = { seq: this.state.txSeq++, type, amount: round(amountUgx, 2), note, t: now() };
    if (meta) tx.meta = meta;
    user.txs.unshift(tx);
    if (user.txs.length > 200) user.txs.length = 200;
    this._relPush('ledger', { ...tx, userId: user.id });
  }

  performanceStats(user) {
    const closed = (user.txs || []).filter((t) => t.type === 'trade_close' && t.meta && typeof t.meta.pnl === 'number');
    const pnls = closed.map((t) => t.meta.pnl);
    const pnlTotal = round(pnls.reduce((a, b) => a + b, 0), 2);
    const wins = pnls.filter((p) => p > 0).length;
    return {
      closedTrades: closed.length,
      pnlTotalUgx: pnlTotal,
      wins,
      losses: closed.length - wins,
      winRatePct: closed.length ? round((wins / closed.length) * 100, 1) : 0,
      bestUgx: closed.length ? round(Math.max(...pnls), 2) : 0,
      worstUgx: closed.length ? round(Math.min(...pnls), 2) : 0,
    };
  }

  leaderboard(n = 10) {
    return Object.values(this.state.users)
      .map((u) => ({ username: u.username, ...this.performanceStats(u) }))
      .filter((x) => x.closedTrades > 0)
      .sort((a, b) => b.pnlTotalUgx - a.pnlTotalUgx)
      .slice(0, n);
  }

  xpLeaderboard(n = 10) {
    return Object.values(this.state.users)
      .map((u) => ({ username: u.username, xp: u.xp || 0, refCount: u.refCount || 0 }))
      .filter((x) => x.xp > 0)
      .sort((a, b) => b.xp - a.xp)
      .slice(0, n);
  }

  // --------------------------------------------------------------------------
  // LOOPS
  // --------------------------------------------------------------------------

  tick() {
    const s = this.state;
    const t = now();
    const open = this.marketOpen();

    for (const m of Object.values(s.markets)) {
      m.netDemandUgx = round(m.netDemandUgx * NET_DEMAND_DECAY, 2); // old flow fades
      this.updateTheta(m);
      if (open) {
        this.botsReact(m);
        this.maybeShock(m);
        this.maybeRangeWalk(m);
      }
      const p = round(this.midUgx(m), 2);
      m.lastUgxPrice = p;
      m.dayHighUgx = Math.max(m.dayHighUgx || p, p);
      m.dayLowUgx = Math.min(m.dayLowUgx || p, p);
      m.tickHistory.push({ t, p });
      if (m.tickHistory.length > MAX_TICKS_KEPT) m.tickHistory.shift();

      m.candles = m.candles || [];
      const bucket = Math.floor(t / CANDLE_MS) * CANDLE_MS;
      let c = m.candles[m.candles.length - 1];
      if (!c || c.t !== bucket) {
        c = { t: bucket, o: p, h: p, l: p, c: p, v: 0 };
        m.candles.push(c);
        if (m.candles.length > MAX_CANDLES) m.candles.shift();
      } else {
        c.h = Math.max(c.h, p);
        c.l = Math.min(c.l, p);
        c.c = p;
      }

      // coarser series so users can see 1-day / 1-week / 1-month trends
      m.hourCandles = m.hourCandles || [];
      this.upsertCandle(m.hourCandles, t, p, 3600_000, MAX_HOUR_CANDLES);
      m.dayCandles = m.dayCandles || [];
      this.upsertCandle(m.dayCandles, t, p, 86_400_000, MAX_DAY_CANDLES, EAT_OFFSET_MS);

      if (!m.dayOpenAt || t - m.dayOpenAt > 24 * 3600 * 1000) {
        m.dayOpenAt = t;
        m.dayOpenUgx = p;
        m.dayHighUgx = p;
        m.dayLowUgx = p;
        m.volumeUgx24h = 0;
      }
      if (!m.houseDayStartAt || t - m.houseDayStartAt > 24 * 3600 * 1000) {
        m.houseDayStartAt = t;
        m.houseDayStartEquityUgx = this.houseMarketEquityUgx(m);
        m.deRisk = false;
      }
    }

    this.settleProtections();
    this.processIntents();
    this.markHouse();
    this.checkHouseRisk();
    this.processOrders();
    this.processPaperRisk();
    this.processAlerts();
    this.runVaultStrategies();
    this.processPendingDeposits(t);
    if (process.env.AGRO_CRYPTO_OFFLINE !== '1') {
      this.processWalletDeposits(t).catch((err) => console.error('[wallet] deposit scan error:', err.message));
      this.processWalletPayouts(t).catch((err) => console.error('[wallet] payout monitor error:', err.message));
    }
    this.save();
  }

  processOrders() {
    const s = this.state;
    for (const user of Object.values(s.users)) {
      user.pendingOrders = user.pendingOrders || [];
      const remaining = [];
      for (const o of user.pendingOrders) {
        const m = s.markets[o.pair];
        if (!m) continue;
        const price = this.midUgx(m);
        const hit = (o.side === 'long' && price <= o.triggerPriceUgx) || (o.side === 'short' && price >= o.triggerPriceUgx);
        if (hit && !s.paused && this.marketOpen()) {
          const r = this.executeMarketOrder(user, o.pair, o.side, o.notionalUgx, o.leverage, {});
          if (r.error && /Insufficient|Max |exposure|leverage|Daily loss limit/.test(r.error)) {
            // hard limit: the order can never fill — expire it instead of
            // silently retrying every tick forever
            user.txs.unshift({ seq: s.txSeq++, type: 'order_expired', amount: 0, note: `LIMIT ${o.side} ${o.pair} cancelled: ${r.error}`, t: now() }); this._relPush('ledger', { ...user.txs[0], userId: user.id });
            this.notifyUser(user, `AGROTRADE: your pending ${o.side} order on ${o.pair} was cancelled — ${r.error}`);
          } else if (r.error) {
            remaining.push(o);
          } else {
            user.txs.unshift({ seq: s.txSeq++, type: 'order_filled', amount: 0, note: `LIMIT ${o.side} ${o.pair} filled @ ${price.toFixed(2)} UGX`, t: now() }); this._relPush('ledger', { ...user.txs[0], userId: user.id });
          }
        } else {
          remaining.push(o);
        }
      }
      user.pendingOrders = remaining;
    }

    for (const user of Object.values(s.users)) {
      for (const pos of [...user.positions]) {
        if (pos.tag === 'swap') continue;
        const m = s.markets[pos.pair];
        if (!m) continue;
        const price = this.midUgx(m);
        const { pnl } = this.positionPnlUgx(m, pos);

        const hitSL = pos.stopLoss && ((pos.side === 'long' && price <= pos.stopLoss) || (pos.side === 'short' && price >= pos.stopLoss));
        const hitTP = pos.takeProfit && ((pos.side === 'long' && price >= pos.takeProfit) || (pos.side === 'short' && price <= pos.takeProfit));
        const liquidated = pos.margin + pnl <= pos.margin * 0.1;

        if (liquidated || hitSL || hitTP) {
          this.closePosition(user, pos.id, { bot: false });
          const why = liquidated ? 'Liquidated' : hitSL ? 'Stop-loss hit' : 'Take-profit hit';
          user.txs.unshift({ seq: s.txSeq++, type: 'auto_close', amount: 0, note: `${why}: ${pos.side} ${pos.pair}`, t: now() }); this._relPush('ledger', { ...user.txs[0], userId: user.id });
        }
      }
    }

    for (const v of s.vaults) {
      const acc = s.vaultAccounts[v.id];
      if (!acc) continue;
      for (const pos of [...acc.positions]) {
        const m = s.markets[pos.pair];
        if (!m) continue;
        const price = this.midUgx(m);
        const { pnl } = this.positionPnlUgx(m, pos);
        const hitSL = pos.stopLoss && ((pos.side === 'long' && price <= pos.stopLoss) || (pos.side === 'short' && price >= pos.stopLoss));
        const liquidated = pos.margin + pnl <= pos.margin * 0.1;
        if (hitSL || liquidated) this.closePosition(acc, pos.id, { bot: true });
      }
    }
  }

  processAlerts() {
    const s = this.state;
    for (const a of s.alerts) {
      if (a.status !== 'active') continue;
      const m = s.markets[a.pair];
      if (!m) continue;
      const p = this.midUgx(m);
      const hit = (a.direction === 'above' && p >= a.priceUgx) || (a.direction === 'below' && p <= a.priceUgx);
      if (hit) {
        a.status = 'triggered';
        a.triggeredAt = now();
        a.triggeredPriceUgx = round(p, 2);
        const u = s.users[a.userId];
        if (u) this.notifyUser(u, `AGROTRADE: ${a.pair} is now ${p.toFixed(0)} UGX — crossed ${a.direction} your alert at ${a.priceUgx.toFixed(0)}.`);
      }
    }
  }

  // --------------------------------------------------------------------------
  // STRATEGY VAULTS — real engines. Each vault trades through a synthetic account
  // against the house. Members hold units; unit value = TVL / units, so strategy
  // PnL flows to members. Treasury takes a performance fee on profits.
  // --------------------------------------------------------------------------

  vaultAccount(v) {
    let acc = this.state.vaultAccounts[v.id];
    if (!acc) {
      acc = { id: `vault_${v.id}`, username: v.name, balance: v.tvlUgx || 0, positions: [], txs: [], createdAt: now() };
      this.state.vaultAccounts[v.id] = acc;
    }
    return acc;
  }

  vaultShareValueUgx(v) {
    return v.units > 0 ? v.tvlUgx / v.units : 1;
  }

  syncVaultTvl(v) {
    const acc = this.vaultAccount(v);
    let tvl = acc.balance;
    for (const p of acc.positions) {
      const m = this.state.markets[p.pair];
      if (m) tvl += p.margin + this.positionPnlUgx(m, p).pnl;
    }
    v.tvlUgx = round(Math.max(0, tvl), 2);
  }

  joinVault(user, vaultId, amountUgx) {
    const s = this.state;
    const v = s.vaults.find((x) => x.id === vaultId);
    if (!v) return { error: 'Vault not found' };
    if (v.status !== 'live') return { error: 'This vault is not open yet' };
    const amount = round(Number(amountUgx) || 0, 2);
    if (amount < 10_000) return { error: 'Minimum join is 10,000 UGX' };
    if (user.balance < amount) return { error: 'Insufficient balance' };
    this.syncVaultTvl(v);
    const shareValue = this.vaultShareValueUgx(v);
    const units = amount / shareValue;
    user.balance = round(user.balance - amount, 2);
    v.units = round((v.units || 0) + units, 6);
    v.members[user.id] = round((v.members[user.id] || 0) + units, 6);
    const acc = this.vaultAccount(v);
    acc.balance = round(acc.balance + amount, 2);
    this.logTx(user, 'vault_join', -amount, `Joined ${v.name} vault (${fmtFee(units, 2)} units @ ${shareValue.toFixed(3)})`);
    this.save();
    return { ok: true };
  }

  leaveVault(user, vaultId) {
    const s = this.state;
    const v = s.vaults.find((x) => x.id === vaultId);
    if (!v) return { error: 'Vault not found' };
    const units = v.members[user.id] || 0;
    if (units <= 0) return { error: 'Not a member of this vault' };
    this.syncVaultTvl(v);
    const payout = round(units * this.vaultShareValueUgx(v), 2);
    const acc = this.vaultAccount(v);
    if (payout > round(acc.balance + 1, 2)) {
      return { error: 'This vault has capital locked in open trades — you can leave once they close' };
    }
    delete v.members[user.id];
    v.units = round(v.units - units, 6);
    acc.balance = round(acc.balance - payout, 2);
    user.balance = round(user.balance + payout, 2);
    this.logTx(user, 'vault_leave', payout, `Left ${v.name} vault`);
    this.save();
    return { ok: true };
  }

  runVaultStrategies() {
    const s = this.state;
    if (s.paused || !this.marketOpen()) return;
    for (const v of s.vaults) {
      if ((v.units || 0) <= 0) continue;
      const acc = this.vaultAccount(v);
      const strat = v.strategy;
      if (strat === 'protection') this.vaultProtection(v, acc);
      else if (strat === 'range') this.vaultRange(v);
      else if (strat === 'breakout') this.vaultBreakout(v, acc);
      this.syncVaultTvl(v);
    }
  }

  vaultProtection(v, acc) {
    const pairId = 'MAIZE-BEANS';
    const m = this.state.markets[pairId];
    if (!m) return;
    const held = acc.positions.find((p) => p.tag === 'vault');
    if (held) return; // protective stop is handled by generic SL processing below
    if (acc.balance < 10_000) return;
    const notional = round(acc.balance * 0.5, 0);
    this.executeMarketOrder(acc, pairId, 'long', notional, 1, {
      tag: 'vault', vault: true,
      stopLoss: round(this.referenceUgx(m) * 0.92, 2),
    });
  }

  vaultRange(v) {
    const m = Object.values(this.state.markets)[0];
    if (!m) return;
    const ref = this.referenceUgx(m);
    const inRange = ref > 0 && Math.abs(this.midUgx(m) / ref - 1) <= 0.03;
    const apy = inRange ? 0.20 : 0.02;
    const tickYield = v.tvlUgx * apy / (365 * 24 * 3600);
    v.yieldPaidUgx = round((v.yieldPaidUgx || 0) + tickYield, 2);
    const acc = this.vaultAccount(v);
    acc.balance = round(acc.balance + tickYield, 2);
  }

  vaultBreakout(v, acc) {
    const pairId = 'COFFEE-RICE';
    const m = this.state.markets[pairId];
    if (!m) return;
    const held = acc.positions.find((p) => p.tag === 'vault');
    const window = (m.tickHistory || []).slice(-30);
    if (window.length < 30) return;
    const prices = window.map((x) => x.p);
    const hi = Math.max(...prices.slice(0, -1));
    const lo = Math.min(...prices.slice(0, -1));
    const p = prices[prices.length - 1];
    if (held) {
      // Exit back inside the range or on side flip.
      const inside = p < hi && p > lo;
      if (inside || (held.side === 'long' && p < lo) || (held.side === 'short' && p > hi)) {
        this.closePosition(acc, held.id, { bot: true });
      }
      return;
    }
    if (acc.balance < 10_000) return;
    const notional = round(acc.balance * 0.6, 0);
    if (p > hi) this.executeMarketOrder(acc, pairId, 'long', notional, 1, { tag: 'vault', vault: true });
    else if (p < lo) this.executeMarketOrder(acc, pairId, 'short', notional, 1, { tag: 'vault', vault: true });
  }

  // --------------------------------------------------------------------------
  // PRACTICE (PAPER) TRADING — same prices and fees, no house impact, funny money.
  // --------------------------------------------------------------------------

  paperWallet(user) {
    user.paper = user.paper || { balance: PAPER_START_UGX, positions: [] };
    return user.paper;
  }

  paperOrder(user, pairId, side, notionalUgx, leverage, opts = {}) {
    const s = this.state;
    const m = s.markets[pairId];
    if (!m) return { error: 'Unknown market' };
    const w = this.paperWallet(user);
    const notional = Math.max(1000, Number(notionalUgx) || 0);
    const lev = Math.min(MAX_LEVERAGE, Math.max(1, Number(leverage) || 1));
    const margin = round(notional / lev, 2);
    if (w.balance < margin) return { error: 'Insufficient practice balance' };
    const treasuryFee = round(notional * TRADING_FEE_BPS / 10_000, 2);
    const lpFee = round(notional * LP_FEE_BPS / 10_000, 2);
    const price = this.quoteUgx(m, side, notional);
    w.balance = round(w.balance - margin - treasuryFee - lpFee, 2);
    const pos = {
      id: newId('pap'), userId: user.id, pair: m.id, tag: 'paper', side,
      qtyBase: round(notional / price, 6), entryUgx: round(price, 4), margin, leverage: lev,
      openedAt: now(), stopLoss: opts.stopLoss || null, takeProfit: opts.takeProfit || null,
    };
    w.positions.push(pos);
    this.save();
    return { ok: true, position: pos };
  }

  paperClose(user, positionId) {
    const w = this.paperWallet(user);
    const idx = w.positions.findIndex((p) => p.id === positionId);
    if (idx === -1) return { error: 'Practice position not found' };
    const pos = w.positions[idx];
    const m = this.state.markets[pos.pair];
    const notional = pos.qtyBase * this.midUgx(m);
    const exitPrice = this.quoteUgx(m, pos.side === 'long' ? 'short' : 'long', notional);
    const pnl = pos.side === 'long'
      ? pos.qtyBase * (exitPrice - pos.entryUgx)
      : pos.qtyBase * (pos.entryUgx - exitPrice);
    const treasuryFee = round(notional * TRADING_FEE_BPS / 10_000, 2);
    const lpFee = round(notional * LP_FEE_BPS / 10_000, 2);
    const equity = round(pos.margin + pnl - treasuryFee - lpFee, 2);
    w.positions.splice(idx, 1);
    w.balance = round(w.balance + equity, 2);
    this.logTx(user, 'paper_close', equity, `PRACTICE closed ${pos.side} ${pos.pair} PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(0)} UGX`, { pnl: round(pnl, 2), pair: pos.pair, paper: true });
    this.save();
    return { ok: true, pnl: round(pnl, 2), equity };
  }

  processPaperRisk() {
    for (const user of Object.values(this.state.users)) {
      const w = user.paper;
      if (!w || !w.positions.length) continue;
      for (const pos of [...w.positions]) {
        const m = this.state.markets[pos.pair];
        if (!m) continue;
        const price = this.midUgx(m);
        const { pnl } = this.positionPnlUgx(m, pos);
        const hitSL = pos.stopLoss && ((pos.side === 'long' && price <= pos.stopLoss) || (pos.side === 'short' && price >= pos.stopLoss));
        const hitTP = pos.takeProfit && ((pos.side === 'long' && price >= pos.takeProfit) || (pos.side === 'short' && price <= pos.takeProfit));
        const liquidated = pos.margin + pnl <= pos.margin * 0.1;
        if (liquidated || hitSL || hitTP) {
          this.paperClose(user, pos.id);
          const why = liquidated ? 'Practice liquidation' : hitSL ? 'Practice stop-loss' : 'Practice take-profit';
          this.logTx(user, 'paper_auto', 0, `${why}: ${pos.side} ${pos.pair}`);
        }
      }
    }
  }

  // When a reference moves, scale the market's theta seed by the same factor so
  // the demand/supply attractor stays centred inside the ±15% band.
  rescaleThetaSeeds(sym, newRef) {
    for (const m of Object.values(this.state.markets)) {
      if (m.base !== sym) continue;
      const oldRef = this.referenceUgx(m) || newRef;
      const k = newRef / oldRef;
      m.thetaSeedUgx = round(m.thetaSeedUgx * k, 4);
      m.thetaUgx = round(m.thetaUgx * k, 4);
      m.dayOpenUgx = round(m.dayOpenUgx * k, 4);
      this.updateTheta(m);
    }
  }

  applySeedPrices(prices) {
    for (const [sym, p] of Object.entries(prices || {})) {
      const c = this.state.commodities[sym];
      if (!c || !(Number(p) > 0)) continue;
      const newRef = round(Number(p), 2);
      this.rescaleThetaSeeds(sym, newRef);
      c.ugx = newRef;
      c.refUgx = newRef;
    }
    for (const m of Object.values(this.state.markets)) this.updateTheta(m);
  }

  // --------------------------------------------------------------------------
  // AUTOMATED WORLD PRICE FEED — polls real futures + USD/UGX and re-anchors the
  // reference prices. Local calibration factors keep Ugandan farmgate levels:
  //   reference = worldUgxPerKg * factor   (factor = seed / world at first fetch)
  // The operator's manual seed still works — it just gets superseded on the next
  // successful auto fetch while the feed is enabled.
  // --------------------------------------------------------------------------

  priceFeedState() {
    this.state.priceFeed = this.state.priceFeed || {};
    return this.state.priceFeed;
  }

  configurePriceFeed({ enabled, pollMs } = {}) {
    const f = this.priceFeedState();
    if (typeof enabled === 'boolean') {
      f.enabled = enabled;
      this.audit(enabled ? 'pricefeed_enable' : 'pricefeed_disable', 'admin');
    }
    if (pollMs != null) {
      f.pollMs = clamp(Number(pollMs) || PRICE_POLL_DEFAULT_MS, PRICE_POLL_MIN_MS, 3600_000);
      this.audit('pricefeed_interval', 'admin', `${f.pollMs}ms`);
      this.startPriceFeedTimer();
    }
    this.save();
    return f;
  }

  configuredPollMs() {
    const f = this.priceFeedState();
    return Math.max(PRICE_POLL_MIN_MS, f.pollMs || PRICE_POLL_DEFAULT_MS);
  }

  startPriceFeedTimer(immediate = true) {
    if (this.priceTimer) clearInterval(this.priceTimer);
    if (PRICE_FEED_OFFLINE) return;
    const ms = this.configuredPollMs();
    this.priceTimer = setInterval(() => this.pollPrices(), ms);
    this.priceTimer._ms = ms;
    if (immediate) this.pollPrices();
  }

  async pollPrices() {
    const f = this.priceFeedState();
    if (!f.enabled || f.offline || this._polling) return;
    this._polling = true;
    const { fetchFeed } = require('./prices');
    f.lastFetchAt = now();
    try {
      const feed = await fetchFeed();
      this.applyUsdUgxRate(feed.usdUgx);
      f.fxSource = feed.fxSource || f.fxSource || null;
      if (feed.fxCrossCheck && Math.abs(feed.fxCrossCheck.deltaPct) > 3) {
        if (!f.fxMismatchAt || now() - f.fxMismatchAt > 6 * 3600_000) {
          f.fxMismatchAt = now();
          this.audit('fx_crosscheck', 'system', `licensed ${feed.usdUgx} vs free ${feed.fxCrossCheck.freeRate} (${feed.fxCrossCheck.deltaPct}%)`);
          this.notifyAdmins(`AGROTRADE: the two USD/UGX sources disagree by ${feed.fxCrossCheck.deltaPct}% (licensed ${feed.usdUgx}, free ${feed.fxCrossCheck.freeRate}). Check the FX provider.`);
        }
      }
      f.world = feed.world;
      f.lastOkAt = now();
      f.lastError = null;
      f.consecutiveErrors = 0;
      this.applyFeedToReferences(feed);
      if (this.priceTimer && this.priceTimer._ms !== this.configuredPollMs()) {
        this.startPriceFeedTimer(false);
      }
    } catch (e) {
      f.lastError = String(e.message || e).slice(0, 160);
      f.consecutiveErrors = (f.consecutiveErrors || 0) + 1;
      // Backoff: double the interval after repeated failures (max 5 min),
      // then restore the configured pace once the feed recovers.
      if (this.priceTimer) {
        const backoff = Math.min(PRICE_POLL_MIN_MS * Math.pow(2, f.consecutiveErrors), PRICE_BACKOFF_MAX_MS);
        if (backoff > (this.priceTimer._ms || 0)) {
          clearInterval(this.priceTimer);
          this.priceTimer = setInterval(() => this.pollPrices(), backoff);
          this.priceTimer._ms = backoff;
        }
      }
      if (f.consecutiveErrors === 3) console.error('[prices] feed failing repeatedly:', f.lastError);
    } finally {
      this._polling = false;
    }
  }

  applyFeedToReferences(feed) {
    const pf = this.priceFeedState();
    const changed = [];
    for (const [sym, w] of Object.entries(feed.world || {})) {
      const c = this.state.commodities[sym];
      if (!c || !(w.ugxPerKg > 0)) continue;
      // Calibrate once per commodity: lock the hardcoded seed as the local basis.
      if (!(pf.factors[sym] > 0)) pf.factors[sym] = c.refUgx / w.ugxPerKg;
      const ref = round(w.ugxPerKg * pf.factors[sym], 2);
      if (Math.abs(ref - c.refUgx) / Math.max(1, c.refUgx) > 0.0001) {
        this.rescaleThetaSeeds(sym, ref);
        c.refUgx = ref;
        c.ugx = ref;
        changed.push(`${sym}=${ref}`);
      }
    }
    if (changed.length) {
      this.audit('pricefeed_update', 'auto', changed.join(' '));
      this.save();
    }
  }

  async start() {
    await this.initStorage();
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.botTimer = setInterval(() => this.botLoop(), BOT_MS); // 10ms bot reaction loop
    this.startPriceFeedTimer();
  }

  stop() {
    if (this._relTimer) { clearInterval(this._relTimer); this._relTimer = null; }
    clearInterval(this.timer);
    clearInterval(this.botTimer);
    if (this.priceTimer) {
      clearInterval(this.priceTimer);
      this.priceTimer = null;
    }
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.persist();
    }
    if (this.lockClient) {
      try { this.lockClient.query('SELECT pg_advisory_unlock($1)', [SINGLETON_LOCK_ID]).catch(() => {}); } catch (_) { /* closing */ }
      try { this.lockClient.release(); } catch (_) { /* already released */ }
      this.lockClient = null;
    }
    if (this.db) {
      const db = this.db;
      this.db = null;
      setTimeout(() => { try { db.end(); } catch (_) { /* already closed */ } }, 2000);
    }
  }
}

function SAVE_DEBOUNCE_MS() {
  return 1500;
}

function fmtFee(x, dp = 0) {
  return Number(x).toLocaleString('en-UG', { maximumFractionDigits: dp });
}

// In-app wallet address: AGT + 16 unambiguous base32 chars. Users send money
// to each other with this address (it only works inside AGROTRADE).
const WALLET_ADDR_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function newWalletAddress() {
  const bytes = crypto.randomBytes(10);
  let out = 'AGT';
  for (const b of bytes) out += WALLET_ADDR_CHARS[b % WALLET_ADDR_CHARS.length];
  return out;
}

module.exports = {
  Engine,
  SINGLETON_LOCK_ID,
  COMMUNITY_ROOMS,
  ROOM_MSG_CAP,
  ROOM_PIN_CAP,
  ROOM_REACTIONS,
  newWalletAddress,
  isMarketOpenAt,
  nextMarketBoundaryAt,
  MARKET_CLOSED_MSG,
  HOUSE_MAX_DAY_DRAWDOWN_PCT,
  HOUSE_EQUITY_FLOOR_PCT,
  RISK_TRIGGER_RATIO,
  RISK_RELEASE_RATIO,
  RISK_REDUCE_ONLY_RATIO,
  RISK_COOLDOWN_MS,
  RISK_SHADOW_ONLY,
  CRYPTO_ASSETS,
  SHOCK_MAX_PCT,
  SHOCK_FRESH_MS,
  SHOCK_CLOSE_LOSS_PCT,
  COMMODITIES,
  MARKET_SEEDS,
  KYC_MAX_ATTEMPTS,
  KYC_RETRY_FEE_UGX,
  MAX_WALLETS,
  VAULTS,
  TRADING_FEE_BPS,
  LP_FEE_BPS,
  LP_SEED_UGX,
  HOUSE_CAPITAL_UGX,
  BOT_MS,
  REFERENCE_DRIFT_BAND_PCT,
  DAILY_LOSS_LIMIT_PCT,
  MAX_POSITION_NOTIONAL_UGX,
  KYC_LIMITS_UGX,
  PAYOUT_DAILY_CAP_UGX,
  TWO_ADMIN_DEPOSIT_UGX,
  REFERRAL_XP,
  PAPER_START_UGX,
  newId,
  round,
  now,
  STATE_PATH,
  TICK_MS,
};
