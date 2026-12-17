'use strict';

const crypto = require('crypto');
const { newId, round, now, newWalletAddress, COMMUNITY_ROOMS, ROOM_MSG_CAP, ROOM_PIN_CAP, ROOM_REACTIONS, REFERENCE_DRIFT_BAND_PCT, KYC_LIMITS_UGX, KYC_MAX_ATTEMPTS, KYC_RETRY_FEE_UGX, MAX_WALLETS, REFERRAL_XP, PAPER_START_UGX, HOUSE_EQUITY_FLOOR_PCT, PAYOUT_DAILY_CAP_UGX, TWO_ADMIN_DEPOSIT_UGX, SHOCK_MAX_PCT, SHOCK_CLOSE_LOSS_PCT, RISK_COOLDOWN_MS } = require('./engine');
const { generatePhrase, hashPhrase, verifyWord, hashPassword, verifyPassword, PHRASE_LENGTH, SAMPLE_SIZE, verifyTotp, passwordProblem } = require('./auth');
const countries = require('./countries');
const { isValidAddress, ASSETS } = require('./chaincheck');

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_ATTEMPTS_PER_CHALLENGE = 5;
const RATE_LIMIT_CHALLENGES_PER_HOUR = 30;
const WITHDRAWAL_INTENT_TTL_MS = 10 * 60_000;
const TOKEN_TTL_MS = 7 * 24 * 3600_000;      // sessions live 7 days, then re-login
const ADMIN_TTL_MS = 15 * 60_000;            // admin sessions live 15 minutes
const LOCKOUT_THRESHOLD = 5;                 // failed logins before backoff kicks in
const LOCKOUT_BASE_MS = 60_000;              // 1 min, doubling per extra failure
const LOCKOUT_MAX_MS = 15 * 60_000;          // capped at 15 min

// Tokens are never stored in plaintext: only sha256(token) hits the state file
// or the database, so a leaked backup does not contain live sessions.
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

// Staff = admins plus the dedicated support role. Staff can read every support
// ticket, moderate chat rooms and enter the staff room; nothing else changes.
function isStaff(u) {
  return !!u && (u.role === 'admin' || u.role === 'support');
}

const SUP_CATEGORIES = ['Deposit', 'Withdrawal', 'Account', 'Trading', 'KYC', 'Other'];
const SUP_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const SUP_STATUSES = ['open', 'in_progress', 'resolved', 'closed'];

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    balance: u.balance,
    lockedMargin: (u.positions || []).reduce((s, p) => s + p.margin, 0),
    positions: u.positions || [],
    pendingOrders: u.pendingOrders || [],
    liquidity: u.liquidity || {},
    vaultYieldAccrued: u.vaultYieldAccrued || 0,
    country: u.country || 'UG',
    currency: u.currency || 'UGX',
    locStatus: u.locStatus || 'unknown',
    locSource: u.locSource || 'none',
    phone: u.phone || '',
    phoneVerified: !!u.phoneVerified,
    kycLevel: u.kycLevel || 0,
    kycStatus: u.kyc ? u.kyc.status : 'none',
    refCode: u.refCode || '',
    xp: u.xp || 0,
    refCount: u.refCount || 0,
    email: u.email || '',
    wallets: (u.wallets || []).map((w) => ({ id: w.id, name: w.name, balance: w.id === u.activeWalletId ? u.balance : w.balance, active: w.id === u.activeWalletId, address: w.address || '' })),
    activeWalletId: u.activeWalletId || null,
    demo: !!u.demo,
    paper: { balance: u.paper ? u.paper.balance : 0, positions: u.paper ? u.paper.positions : [] },
    txs: (u.txs || []).slice(0, 50),
    createdAt: u.createdAt,
  };
}

class Api {
  constructor(engine) {
    this.engine = engine;
    this.challenges = new Map();
    this.intents = new Map();
    this.rate = new Map();
    this.locks = new Map();
    setInterval(() => this.sweep(), 60_000).unref();
  }

  s() {
    return this.engine.state;
  }

  sweep() {
    const t = Date.now();
    for (const [id, c] of this.challenges) if (t > c.expiresAt) this.challenges.delete(id);
    for (const [id, w] of this.intents) if (t > w.expiresAt) this.intents.delete(id);
    for (const [k, e] of this.rate) if (t > e.resetAt) this.rate.delete(k);
    for (const [k, l] of this.locks) if (t > l.lockedUntil && l.fails < LOCKOUT_THRESHOLD) this.locks.delete(k);
    const s = this.s();
    if (s.authLocks) {
      for (const k of Object.keys(s.authLocks)) {
        if (!s.authLocks[k] || t > (s.authLocks[k].lockedUntil || 0)) delete s.authLocks[k];
      }
    }
    let dropped = 0;
    for (const [k, v] of Object.entries(s.tokens || {})) {
      if (!v || !v.userId || (v.expiresAt && t > v.expiresAt)) { delete s.tokens[k]; dropped++; }
    }
    for (const [k, v] of Object.entries(s.sessions || {})) {
      if (!v || !v.userId || (v.expiresAt && t > v.expiresAt)) { delete s.sessions[k]; dropped++; }
    }
    if (dropped) this.engine.save();
  }

  // Only the Authorization header is accepted — tokens in URLs leak into
  // server logs, proxy logs and browser history.
  userFromToken(req) {
    const auth = req.headers.authorization || '';
    if (!auth.startsWith('Bearer ')) return null;
    const token = auth.slice(7).trim();
    if (!token) return null;
    const s = this.s();
    const rec = s.tokens[hashToken(token)];
    if (!rec || !rec.userId) return null;
    if (rec.expiresAt && Date.now() > rec.expiresAt) {
      delete s.tokens[hashToken(token)];
      return null;
    }
    // The token holds a reference, never a copy: the live user record is
    // resolved from users on every request so balances can never go stale.
    const user = s.users[rec.userId] || null;
    // Admin tokens are bound to the DEVICE they were issued for: if the
    // user-agent changes mid-session the token is revoked immediately and the
    // admin must re-authenticate (phrase + TOTP). The IP is deliberately NOT
    // compared: carrier and proxy IPs rotate between requests, which used to
    // log the admin out on every refresh.
    if (user && user.role === 'admin') {
      const sess = (s.sessions || {})[hashToken(token)];
      const ua = String(req.headers['user-agent'] || '').slice(0, 120);
      if (sess && sess.ua !== ua) {
        delete s.tokens[hashToken(token)];
        delete s.sessions[hashToken(token)];
        try {
          this.engine.audit('admin_session_env_changed', user.username, 'device changed — token revoked');
          this.engine.save();
        } catch (_) { /* revocation itself must not fail the request */ }
        return null;
      }
    }
    return user;
  }

  // Only trust X-Forwarded-For when TRUST_PROXY=1 (i.e. we sit behind our own
  // reverse proxy). Otherwise any client could spoof the header and reset its
  // rate limits. With the flag on, use the LAST hop — the one added by our
  // proxy — not the client-controlled first entry.
  ip(req) {
    if (process.env.TRUST_PROXY === '1') {
      const hops = String(req.headers['x-forwarded-for'] || '').split(',').map((h) => h.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1];
    }
    return req.socket.remoteAddress || 'unknown';
  }

  // Per-account lockout with exponential backoff, independent of the per-IP
  // limits: 5 failures locks the handle for 1 min, then 2, 4, … up to 15 min.
  // Keyed by handle AND IP so an attacker cannot lock a victim out of their
  // account by spamming failures from their own connection.
  lockKey(handle, ip) {
    return `acct:${String(handle || '').toLowerCase().trim()}:${String(ip || 'unknown')}`;
  }

  lockedUntil(handle, ip) {
    const key = this.lockKey(handle, ip);
    // In-memory first; fall back to the persisted copy so a redeploy or crash
    // cannot wipe an attacker's lockout (or a victim's protection).
    const l = this.locks.get(key) || (this.s().authLocks || {})[key];
    if (!l) return 0;
    return l.lockedUntil > Date.now() ? l.lockedUntil : 0;
  }

  recordAuthFailure(handle, ip) {
    const key = this.lockKey(handle, ip);
    const l = this.locks.get(key) || { fails: 0, lockedUntil: 0 };
    l.fails++;
    if (l.fails >= LOCKOUT_THRESHOLD) {
      l.lockedUntil = Date.now() + Math.min(LOCKOUT_MAX_MS, LOCKOUT_BASE_MS * 2 ** (l.fails - LOCKOUT_THRESHOLD));
      try {
        this.engine.audit('login_locked', String(handle || '').slice(0, 64), `${ip} (${l.fails} failures, ${Math.round((l.lockedUntil - Date.now()) / 60_000)} min)`);
      } catch (_) { /* audit must never block the auth path */ }
      try {
        const s = this.s();
        s.authLocks = s.authLocks || {};
        s.authLocks[key] = { fails: l.fails, lockedUntil: l.lockedUntil };
        this.engine.save();
      } catch (_) { /* persistence is best-effort; the in-memory lock still applies */ }
    }
    this.locks.set(key, l);
  }

  recordAuthSuccess(handle, ip) {
    const key = this.lockKey(handle, ip);
    this.locks.delete(key);
    const s = this.s();
    if (s.authLocks && s.authLocks[key]) {
      delete s.authLocks[key];
      try { this.engine.save(); } catch (_) { /* best-effort */ }
    }
  }

  rateLimit(key, max, windowMs) {
    const t = Date.now();
    let e = this.rate.get(key);
    if (!e || t > e.resetAt) {
      e = { count: 0, resetAt: t + windowMs };
      this.rate.set(key, e);
    }
    e.count++;
    return e.count <= max;
  }

  // ----------------------------------------------------------------------
  // Phrase challenges: pick SAMPLE_SIZE random positions from the 12-word
  // phrase; the user must type exactly those words. Used for login AND for
  // confirming money movements (withdrawals).
  // ----------------------------------------------------------------------

  createChallenge(userId, kind, meta = {}) {
    const positions = [];
    while (positions.length < SAMPLE_SIZE) {
      const p = 1 + crypto.randomInt(PHRASE_LENGTH);
      if (!positions.includes(p)) positions.push(p);
    }
    const id = crypto.randomBytes(16).toString('hex');
    this.challenges.set(id, { userId, kind, positions, meta, attempts: 0, expiresAt: Date.now() + CHALLENGE_TTL_MS });
    return { challengeId: id, positions };
  }

  // Never reveals WHICH word failed; constant generic error on mismatch.
  async verifyChallenge(challengeId, words, expectKind) {
    const c = this.challenges.get(String(challengeId || ''));
    if (!c) return { error: 'Invalid or expired challenge — start again' };
    if (Date.now() > c.expiresAt) {
      this.challenges.delete(challengeId);
      return { error: 'Challenge expired — start again' };
    }
    if (c.attempts >= MAX_ATTEMPTS_PER_CHALLENGE) {
      this.challenges.delete(challengeId);
      return { error: 'Too many failed attempts — start again' };
    }
    c.attempts++;
    if (expectKind && c.kind !== expectKind) return { error: 'Invalid challenge for this action' };
    if (!Array.isArray(words) || words.length !== c.positions.length) {
      return { error: `Provide exactly ${c.positions.length} words` };
    }

    const user = c.userId ? this.s().users[c.userId] : null;
    let salt = user && user.salt;
    let hashes = user && user.phraseHashes;
    if (user && c.meta && c.meta.walletId) {
      const w = (user.wallets || []).find((x) => x.id === c.meta.walletId);
      if (!w || !Array.isArray(w.phraseHashes)) {
        return { error: 'Incorrect words — check your phrase and try again' };
      }
      salt = w.salt;
      hashes = w.phraseHashes;
    }
    if (!user || !Array.isArray(hashes)) {
      return { error: 'Incorrect words — check your phrase and try again' };
    }
    for (let i = 0; i < c.positions.length; i++) {
      const pos = c.positions[i] - 1;
      if (!(await verifyWord(words[i], salt, pos, hashes[pos]))) {
        return { error: 'Incorrect words — check your phrase and try again' };
      }
    }
    this.challenges.delete(challengeId);
    return { ok: true, challenge: c, user };
  }

  issueToken(user, req) {
    const token = crypto.randomBytes(32).toString('hex');
    const s = this.s();
    const ttl = user.role === 'admin' ? ADMIN_TTL_MS : TOKEN_TTL_MS;
    s.tokens[hashToken(token)] = { userId: user.id, createdAt: now(), expiresAt: Date.now() + ttl };
    if (req) this.engine.recordSession(hashToken(token), user.id, req.headers['user-agent'], this.ip(req));
    this.engine.save();
    return token;
  }

  adminTotpSecret() {
    return process.env.AGRO_ADMIN_TOTP_SECRET || null;
  }

  // When AGRO_ADMIN_TOTP_SECRET is set, admins must present a 6-digit
  // authenticator code to log in and again for any sensitive action.
  checkAdminTotp(user, code) {
    const secret = this.adminTotpSecret();
    if (!secret || !user || user.role !== 'admin') return null;
    if (verifyTotp(secret, code)) return null;
    return 'Enter a valid authenticator code (admin second factor)';
  }

  adminIpAllowed(req) {
    const allow = String(process.env.AGRO_ADMIN_IPS || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!allow.length) return true;
    return allow.includes(this.ip(req));
  }

  // ----------------------------------------------------------------------
  // Routing
  // ----------------------------------------------------------------------

  async handle(req, res, body) {
    const path = req.url.pathname.replace(/\/+$/, '') || '/';
    try {
      return await this.route(req, req.method, path, body || {});
    } catch (e) {
      console.error('[api]', e);
      return { status: 500, json: { error: 'Internal error' } };
    }
  }

  async route(req, method, path, body) {
    const s = this.s();
    const seg = path.split('/').filter(Boolean);

    if (seg[0] !== 'api') return null;

    // ----- auth: registration issues the phrase exactly once -----
    // ----- public availability check: tells a new user while typing that the username or email is already registered -----
    if (method === 'GET' && path === '/api/auth/availability') {
      if (!this.rateLimit(`avail:${this.ip(req)}`, 60, 60_000)) {
        return { status: 429, json: { error: 'Too many checks — slow down' } };
      }
      const out = {};
      const username = String(req.url.searchParams.get('username') || '').trim().toLowerCase();
      if (username) {
        if (!/^[a-z0-9_]{3,20}$/.test(username)) out.username = { ok: false, reason: 'Use 3-20 letters, numbers or _' };
        else if (Object.values(s.users).some((u) => u.username === username)) out.username = { ok: false, reason: 'Already registered — pick another username' };
        else out.username = { ok: true, reason: 'Username is available' };
      }
      const email = String(req.url.searchParams.get('email') || '').trim().toLowerCase();
      if (email) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) out.email = { ok: false, reason: 'Enter a valid email address' };
        else if (Object.values(s.users).some((u) => u.email === email)) out.email = { ok: false, reason: 'Already registered — log in instead' };
        else out.email = { ok: true, reason: 'Email is available' };
      }
      return this.ok(out);
    }

    if (method === 'POST' && path === '/api/auth/register') {
      if (!this.rateLimit(`reg:${this.ip(req)}`, 30, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts — try again later' } };
      }
      const username = String(body.username || '').trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return this.bad('Username: 3-20 letters, numbers or _');
      if (Object.values(s.users).some((u) => u.username === username)) return this.bad('Username taken');
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return this.bad('Enter a valid email address');
      if (Object.values(s.users).some((u) => u.email === email)) return this.bad('That email already has an account — log in instead');
      const password = String(body.password || '');
      const pwProblem = await passwordProblem(password, { username });
      if (pwProblem) return this.bad(pwProblem);
      const loc = countries.resolveLocation(String(body.country || countries.DEFAULT_COUNTRY), {
        lat: body.lat,
        lon: body.lon,
        tz: String(body.tz || '').slice(0, 64),
      });
      if (!loc) return this.bad('Unsupported country — pick one from the list');
      if (loc.status === 'mismatch' && !body.override) {
        const det = countries.getCountry(loc.detected);
        return {
          status: 409,
          json: {
            error: `Your location looks like ${det.name} (${det.currency}), not ${loc.selected.name}. Choose ${det.name}, or confirm you still want ${loc.selected.currency}.`,
            detectedCode: det.code,
            detectedName: det.name,
          },
        };
      }
      const passSalt = crypto.randomBytes(16).toString('hex');
      const phrase = generatePhrase();
      const wSalt = crypto.randomBytes(16).toString('hex');
      const wallet = { id: 'wl_main', name: 'Main wallet', balance: 0, salt: wSalt, phraseHashes: await hashPhrase(phrase, wSalt), address: newWalletAddress(), createdAt: now() };
      const user = {
        id: newId('usr'),
        username,
        email,
        role: 'user',
        passwordSalt: passSalt,
        passwordHash: await hashPassword(password, passSalt),
        wallets: [wallet],
        activeWalletId: wallet.id,
        balance: 0,
        country: loc.selected.code,
        currency: loc.selected.currency,
        locStatus: loc.status === 'mismatch' ? 'overridden' : loc.status,
        locSource: loc.source,
        refCode: newId('ref').slice(4, 10).toUpperCase(),
        positions: [],
        pendingOrders: [],
        liquidity: {},
        txs: [],
        createdAt: now(),
      };
      this.engine.applyReferral(user, body.refCode);
      s.users[user.id] = user;
      this.engine.audit('register', user.username, user.country);
      this.engine.save();
      return this.ok({
        username,
        email,
        phrase,
        walletId: wallet.id,
        walletName: wallet.name,
        refCode: user.refCode,
        country: user.country,
        currency: user.currency,
        symbol: loc.selected.symbol,
        fxUgx: loc.selected.fxUgx,
        locStatus: user.locStatus,
        locSource: user.locSource,
        note: 'Write these 12 words down. They secure your Main wallet and are shown only once — sending money and withdrawals will ask for a few of them.',
      });
    }

    // ----- public config: supported countries and their currencies -----
    if (method === 'GET' && path === '/api/config') {
      return this.ok({
        countries: countries.publicCountries(),
        defaultCode: countries.DEFAULT_COUNTRY,
        timezones: countries.tzMap(),
        referenceBandPct: REFERENCE_DRIFT_BAND_PCT,
        kycLimitsUgx: KYC_LIMITS_UGX,
        referralXp: REFERRAL_XP,
        paperStartUgx: PAPER_START_UGX,
        autoPrices: {
          enabled: !!s.priceFeed.enabled,
          offline: !!s.priceFeed.offline,
          pollMs: s.priceFeed.pollMs || 2000,
          lastOkAt: s.priceFeed.lastOkAt || null,
        },
        marketHours: this.engine.marketHoursState(),
      });
    }

    // ----- public log of house price adjustments (transparency) -----
    if (method === 'GET' && path === '/api/adjustments') {
      return this.ok({ adjustments: this.engine.publicAdjustments(50), maxPct: SHOCK_MAX_PCT, closeLossPct: SHOCK_CLOSE_LOSS_PCT });
    }

    // ----- public leaderboards: trading PnL and referral XP -----
    if (method === 'GET' && path === '/api/leaderboard') {
      return this.ok({ leaders: this.engine.leaderboard(10) });
    }
    if (method === 'GET' && path === '/api/referral/leaderboard') {
      return this.ok({ leaders: this.engine.xpLeaderboard(10), referralXp: REFERRAL_XP });
    }

    // ----- auth: step 1 of login — request which words to provide -----
    if (method === 'POST' && path === '/api/auth/challenge') {
      if (!this.rateLimit(`chal:${this.ip(req)}`, RATE_LIMIT_CHALLENGES_PER_HOUR, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts — try again later' } };
      }
      const username = String(body.username || '').trim().toLowerCase();
      const lockMs = this.lockedUntil(username, this.ip(req)) - Date.now();
      if (lockMs > 0) {
        return this.bad(`Too many failed logins for this account — try again in ${Math.ceil(lockMs / 60_000)} minute(s)`, 429);
      }
      const user = Object.values(s.users).find((u) => u.username === username);
      if (!user) {
        const c = this.createChallenge(null, 'login');
        return this.ok({ challengeId: c.challengeId, positions: c.positions, ttl: CHALLENGE_TTL_MS });
      }
      if (user.demo) return this.bad('That is a demo nickname — use the demo button on the login screen');
      if (user.role !== 'admin' && user.passwordHash) return this.bad('This account logs in with its email and password — use the login form');
      const c = this.createChallenge(user.id, 'login');
      return this.ok({ challengeId: c.challengeId, positions: c.positions, ttl: CHALLENGE_TTL_MS });
    }

    // ----- auth: forgot password — step 1: email/nickname + phrase challenge -----
    if (method === 'POST' && path === '/api/auth/forgot-password') {
      if (!this.rateLimit(`forgot:${this.ip(req)}`, 10, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts \u2014 try again later' } };
      }
      const handle = String(body.username || body.email || '').trim().toLowerCase();
      const lockMs = this.lockedUntil(handle, this.ip(req)) - Date.now();
      if (lockMs > 0) {
        return this.bad(`Too many failed logins for this account \u2014 try again in ${Math.ceil(lockMs / 60_000)} minute(s)`, 429);
      }
      const byEmail = handle.includes('@');
      const user = Object.values(s.users).find((u) => (byEmail ? u.email === handle : u.username === handle));
      if (!user) {
        const c = this.createChallenge(null, 'password-reset');
        return this.ok({ challengeId: c.challengeId, positions: c.positions, ttl: CHALLENGE_TTL_MS });
      }
      if (user.demo) return this.bad('That is a demo nickname \u2014 use the demo button on the login screen');
      // Phrase material lives on the Main wallet for modern accounts and on the
      // user record for legacy phrase-only accounts. Resolve in that order.
      const wallets = Array.isArray(user.wallets) ? user.wallets : [];
      const w = wallets.find((x) => x.id === user.activeWalletId) || wallets.find((x) => x.id === 'wl_main') || wallets[0] || null;
      const meta = w && Array.isArray(w.phraseHashes) ? { walletId: w.id } : {};
      if (!meta.walletId && !Array.isArray(user.phraseHashes)) {
        // No recovery material at all: answer like an unknown account so the
        // endpoint never reveals whether the handle exists.
        const c = this.createChallenge(null, 'password-reset');
        return this.ok({ challengeId: c.challengeId, positions: c.positions, ttl: CHALLENGE_TTL_MS });
      }
      const c = this.createChallenge(user.id, 'password-reset', meta);
      return this.ok({ challengeId: c.challengeId, positions: c.positions, ttl: CHALLENGE_TTL_MS });
    }

    // ----- auth: forgot password — step 2: verify phrase words, set a new password -----
    if (method === 'POST' && path === '/api/auth/reset-password') {
      if (!this.rateLimit(`reset:${this.ip(req)}`, 20, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts \u2014 try again later' } };
      }
      const handle = String(body.username || '').trim().toLowerCase();
      const r = await this.verifyChallenge(body.challengeId, body.words, 'password-reset');
      if (r.error || !r.user || (r.user.username !== handle && r.user.email !== handle)) {
        this.recordAuthFailure(handle, this.ip(req));
        return this.bad(r.error || 'Incorrect words \u2014 check your phrase and try again', 401);
      }
      const me = r.user;
      const problem = await passwordProblem(String(body.newPassword || ''), { username: me.username });
      if (problem) return this.bad(problem);
      if (body.newPassword !== body.confirmPassword) return this.bad('The two new passwords do not match');
      me.passwordSalt = crypto.randomBytes(16).toString('hex');
      me.passwordHash = await hashPassword(String(body.newPassword), me.passwordSalt);
      me.credentialsChangedAt = now(); // arms the 24h withdrawal hold
      this.engine.signOutAllSessions(me.id, null);
      this.engine.audit('password_reset_via_phrase', me.username, this.ip(req));
      this.engine.notifyUser(me, 'AGROTRADE: your password was reset using your recovery phrase and all devices were signed out. Not you? Contact support immediately.');
      this.recordAuthSuccess(handle, this.ip(req));
      this.engine.save();
      return this.ok({ ok: true });
    }

    // ----- auth: step 2 of login — email + password (new accounts) -----
    if (method === 'POST' && path === '/api/auth/login' && body.email) {
      if (!this.rateLimit(`login:${this.ip(req)}`, 60, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts — try again later' } };
      }
      const handle = String(body.email || '').trim().toLowerCase();
      const byEmail = handle.includes('@');
      const lockMs = this.lockedUntil(handle, this.ip(req)) - Date.now();
      if (lockMs > 0) {
        return this.bad(`Too many failed logins for this account — try again in ${Math.ceil(lockMs / 60_000)} minute(s)`, 429);
      }
      const user = Object.values(s.users).find((u) => !u.demo && (byEmail ? u.email === handle : u.username === handle));
      if (user && user.suspended) return this.bad('Account suspended — contact support', 403);
      if (!user || !user.passwordHash || !(await verifyPassword(String(body.password || ''), user.passwordSalt, user.passwordHash))) {
        this.recordAuthFailure(handle, this.ip(req));
        return this.bad('Wrong email or password', 401);
      }
      const totpErr = this.checkAdminTotp(user, body.totp);
      if (totpErr) return this.bad(totpErr, 401);
      this.recordAuthSuccess(handle, this.ip(req));
      const token = this.issueToken(user, req);
      return this.ok({ token, user: publicUser(user) });
    }

    // ----- auth: step 2 of login — verify sampled words (phrase accounts) -----
    if (method === 'POST' && path === '/api/auth/login') {
      const username = String(body.username || '').trim().toLowerCase();
      const r = await this.verifyChallenge(body.challengeId, body.words, 'login');
      if (r.error) {
        this.recordAuthFailure(username, this.ip(req));
        return this.bad(r.error, 401);
      }
      if (!r.user || r.user.username !== username) {
        this.recordAuthFailure(username, this.ip(req));
        return this.bad('Incorrect words — check your phrase and try again', 401);
      }
      if (r.user.suspended) return this.bad('Account suspended — contact support', 403);
      const totpErr = this.checkAdminTotp(r.user, body.totp);
      if (totpErr) return this.bad(totpErr, 401);
      this.recordAuthSuccess(username, this.ip(req));
      const token = this.issueToken(r.user, req);
      return this.ok({ token, user: publicUser(r.user) });
    }

    // ----- auth: demo (practice) accounts — phrase-free, real-money-blocked -----
    if (method === 'POST' && path === '/api/auth/demo') {
      if (!this.rateLimit(`demo:${this.ip(req)}`, 20, 3600_000)) {
        return { status: 429, json: { error: 'Too many demo attempts — try again later' } };
      }
      const r = await this.engine.loginDemo(body.username, body.password);
      if (r.error) {
        this.recordAuthFailure(`demo_${String(body.username || '').trim().toLowerCase()}`, this.ip(req));
        return this.bad(r.error);
      }
      const token = this.issueToken(r.user, req);
      return this.ok({ token, user: publicUser(r.user) });
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      delete s.tokens[hashToken(auth)];
      this.engine.save();
      return this.ok({ ok: true });
    }

    const me = this.requireUser(req);

    // The admin account exists to oversee the platform, not to trade. Block
    // every trading and money-movement route for admin accounts outright.
    if (me && me.role === 'admin' && method !== 'GET') {
      const tradePath = path === '/api/paper/order' || path === '/api/positions' || path === '/api/orders'
        || path === '/api/swap' || path === '/api/swap/quote' || path === '/api/protect/quote' || path === '/api/protect/buy'
        || path === '/api/intents/preview' || path === '/api/intents/execute' || path === '/api/intents'
        || path === '/api/deposits' || path === '/api/withdrawals/prepare' || path === '/api/withdrawals/confirm'
        || path === '/api/transfer' || path === '/api/alerts' || path === '/api/community'
        || (seg[1] === 'paper' && seg[3] === 'close')
        || (seg[1] === 'positions' && (seg[3] === 'close' || seg[3] === 'protect'))
        || (seg[1] === 'pools' && (seg[3] === 'add' || seg[3] === 'remove'))
        || (seg[1] === 'vaults' && (seg[3] === 'join' || seg[3] === 'leave'))
        || (seg[1] === 'intents' && seg[3] === 'cancel');
      if (tradePath) return this.bad('The admin account is oversight-only: trading and money movement are disabled. Use a personal account to trade.', 403);
    }

    // Suspended accounts keep read access but can move nothing.
    if (me && me.suspended && method !== 'GET' && !path.startsWith('/api/admin')) {
      return this.bad('Account suspended — contact support', 403);
    }

    // Demo accounts live on paper money: every real-money or real-trade route
    // is blocked outright so a future regression can never let a practice
    // account touch the treasury, the pools or the vaults.
    if (me && me.demo && method !== 'GET' && !path.startsWith('/api/admin')) {
      const moneyPath = path === '/api/positions' || path === '/api/orders' || path === '/api/swap' || path === '/api/swap/quote'
        || path === '/api/protect/quote' || path === '/api/protect/buy'
        || path === '/api/intents' || path === '/api/intents/preview' || path === '/api/intents/execute'
        || path === '/api/deposits' || path === '/api/withdrawals/prepare' || path === '/api/withdrawals/confirm'
        || path === '/api/transfer' || path === '/api/alerts'
        || (seg[1] === 'positions' && (seg[3] === 'close' || seg[3] === 'protect'))
        || (seg[1] === 'pools' && (seg[3] === 'add' || seg[3] === 'remove'))
        || (seg[1] === 'vaults' && (seg[3] === 'join' || seg[3] === 'leave'))
        || (seg[1] === 'intents' && seg[3] === 'cancel');
      if (moneyPath) return this.bad('Practice accounts use demo money only — create a real account to trade', 403);
    }

    // ----- markets (public) -----
    if (method === 'GET' && path === '/api/markets') {
      // per-IP throttle: the SSE stream is the intended live feed, polling
      // this endpoint in a tight loop is signal-scraping
      if (!this.rateLimit(`mkt:${this.ip(req)}`, 120, 60_000)) {
        return { status: 429, json: { error: 'Too many price requests — use /api/stream' } };
      }
      const markets = Object.values(s.markets).map((m) => {
        const price = this.engine.midUgx(m);
        const change24h = m.dayOpenUgx ? ((price - m.dayOpenUgx) / m.dayOpenUgx) * 100 : 0;
        const halfSpread = ((m.effectiveSpreadBps || m.spreadBps) / 10_000) / 2;
        return {
          id: m.id,
          base: m.base,
          quote: m.quote,
          priceUgx: round(price, 2),
          thetaUgx: round(m.thetaUgx, 2),
          referenceUgx: round(this.engine.referenceUgx(m), 2),
          referenceBandPct: REFERENCE_DRIFT_BAND_PCT,
          spreadBps: m.effectiveSpreadBps,
          bidUgx: round(price * (1 - halfSpread), 2),
          askUgx: round(price * (1 + halfSpread), 2),
          dayHighUgx: round(m.dayHighUgx ?? price, 2),
          dayLowUgx: round(m.dayLowUgx ?? price, 2),
          depthUgx: m.depthUgx,
          impactK: m.impactK,
          houseInventoryUgx: round(m.houseInvBase * m.thetaUgx, 0),
          change24h: round(change24h, 2),
          shock: this.engine.freshShock(m),
          ref: this.engine.marketReference(m),
          volume24h: round(m.volumeUgx24h, 0),
          lpTotalUgx: m.lp.totalUgx,
          sparkline: m.tickHistory.slice(-60).map((p) => p.p),
          candles: m.candles,
          hourCandles: m.hourCandles || [],
          dayCandles: m.dayCandles || [],
        };
      });
      return this.ok({
        paused: s.paused,
        marketHours: this.engine.marketHoursState(),
        commodities: Object.values(s.commodities).map((c) => ({ symbol: c.symbol, name: c.name, ugx: round(c.ugx, 2) })),
        markets,
      });
    }

    // ----- me -----
    if (method === 'GET' && path === '/api/me') {
      if (!me) return this.bad('Unauthorized', 401);
      const mine = (s.notifications || []).filter((n) => (n.userId && n.userId === me.id) || (!n.userId && n.username === me.username));
      const lastRead = me.lastReadNotifAt || 0;
      return this.ok({
        user: publicUser(me),
        alerts: s.alerts.filter((a) => a.userId === me.id),
        risk: this.engine.riskStatus(me),
        performance: this.engine.performanceStats(me),
        unreadNotifications: mine.filter((n) => n.t > lastRead).length,
      });
    }

    if (method === 'GET' && path === '/api/performance' && me) {
      return this.ok({ performance: this.engine.performanceStats(me) });
    }

    // ----- profile: phone for SMS notifications -----
    if (method === 'POST' && path === '/api/profile' && me) {
      const r = this.engine.setPhone(me, body.phone);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    // ----- B4: verify the profile phone with a 6-digit SMS code -----
    if (method === 'POST' && path === '/api/profile/phone/verify-request' && me) {
      if (!this.rateLimit(`phv:${me.id}`, 5, 3600_000)) return { status: 429, json: { error: 'Too many code requests \u2014 try again later' } };
      const r = this.engine.requestPhoneVerify(me);
      return r.error ? this.bad(r.error) : this.ok({ sent: true });
    }
    if (method === 'POST' && path === '/api/profile/phone/verify' && me) {
      if (!this.rateLimit(`phc:${me.id}`, 10, 3600_000)) return { status: 429, json: { error: 'Too many attempts \u2014 try again later' } };
      const r = this.engine.verifyPhone(me, body.code);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    // ----- B4: change password (signs out other devices, arms the 24h withdrawal hold) -----
    if (method === 'POST' && path === '/api/auth/password' && me) {
      if (!this.rateLimit(`pw:${me.id}`, 10, 3600_000)) return { status: 429, json: { error: 'Too many attempts \u2014 try again later' } };
      if (me.demo) return this.bad('Demo accounts have no password \u2014 they live in practice mode');
      const currentOk = await verifyPassword(String(body.currentPassword || ''), me.passwordSalt, me.passwordHash);
      if (!currentOk) {
        this.engine.audit('password_change_failed', me.username, this.ip(req));
        return this.bad('Your current password is incorrect');
      }
      const problem = await passwordProblem(String(body.newPassword || ''), { username: me.username });
      if (problem) return this.bad(problem);
      if (body.newPassword !== body.confirmPassword) return this.bad('The two new passwords do not match');
      me.passwordSalt = crypto.randomBytes(16).toString('hex');
      me.passwordHash = await hashPassword(String(body.newPassword), me.passwordSalt);
      me.credentialsChangedAt = now(); // arms the 24h withdrawal hold
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      this.engine.signOutAllSessions(me.id, hashToken(auth));
      this.engine.audit('password_changed', me.username, this.ip(req));
      this.engine.notifyUser(me, 'AGROTRADE: your password was changed and other devices were signed out. Not you? Contact support immediately.');
      this.engine.save();
      return this.ok({ user: publicUser(me), signedOutOthers: true });
    }

    // ----- KYC: submit ID for higher limits, admin approves -----
    if (method === 'POST' && path === '/api/kyc' && me) {
      const r = this.engine.submitKyc(me, body);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), liveness: r.liveness || null });
    }
    if (method === 'POST' && path === '/api/kyc/liveness' && me) {
      const r = this.engine.livenessCheck(me, body);
      return this.ok({ liveness: r, user: publicUser(me) });
    }
    if (method === 'POST' && path === '/api/kyc/pay-retry' && me) {
      const r = this.engine.payKycRetry(me);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }
    if (method === 'GET' && path === '/api/kyc' && me) {
      const ch = me.kycChallenge;
      const active = ch && !ch.used && Date.now() < ch.expiresAt ? { action: ch.action, expiresAt: ch.expiresAt } : null;
      return this.ok({
        kyc: me.kyc || null,
        kycLevel: me.kycLevel || 0,
        limitsUgx: KYC_LIMITS_UGX[me.kycLevel || 0],
        attempts: me.kycAttempts || 0,
        maxAttempts: KYC_MAX_ATTEMPTS,
        requirePayment: !!(me.kycBlockedUntilPayment || (me.kycAttempts || 0) >= KYC_MAX_ATTEMPTS),
        retryFeeUgx: KYC_RETRY_FEE_UGX,
        challenge: active,
      });
    }

    // ----- wallets: up to 2 per account, one connected to trading -----
    if (method === 'GET' && path === '/api/mywallets' && me) {
      return this.ok({ wallets: this.engine.listWallets(me), activeWalletId: me.activeWalletId || null, maxWallets: MAX_WALLETS });
    }
    if (method === 'POST' && path === '/api/mywallets' && me) {
      const r = await this.engine.createUserWallet(me, body.name);
      if (r.error) return this.bad(r.error);
      return this.ok({
        wallet: r.wallet,
        phrase: r.phrase,
        note: 'Write these 12 words down. They secure this wallet and are shown only once — sending money and withdrawals from it will ask for a few of them.',
      });
    }
    if (method === 'POST' && seg[1] === 'mywallets' && seg[3] === 'connect' && me) {
      const r = this.engine.connectWallet(me, seg[2]);
      if (r.error) return this.bad(r.error);
      return this.ok({ ...r, user: publicUser(me) });
    }
    if (method === 'POST' && seg[1] === 'mywallets' && seg[3] === 'challenge' && me) {
      const w = (me.wallets || []).find((x) => x.id === seg[2]);
      if (!w) return this.bad('Wallet not found');
      if (!this.rateLimit(`chal:${this.ip(req)}`, RATE_LIMIT_CHALLENGES_PER_HOUR, 3600_000)) {
        return { status: 429, json: { error: 'Too many attempts — try again later' } };
      }
      const c = this.createChallenge(me.id, 'transfer', { walletId: w.id });
      return this.ok({ challengeId: c.challengeId, positions: c.positions, walletName: w.name, ttl: CHALLENGE_TTL_MS });
    }

    // ----- send money to another user (phrase-confirmed) -----
    if (method === 'POST' && path === '/api/transfer' && me) {
      if (!this.rateLimit(`transfer:${me.id}`, 10, 3600_000)) {
        return this.bad('Too many transfers — try again later', 429);
      }
      const r = await this.verifyChallenge(body.challengeId, body.words, 'transfer');
      if (r.error) return this.bad(r.error, 401);
      if (!r.user || r.user.id !== me.id) return this.bad('Challenge does not match the logged-in account');
      // The phrase must be the one of the wallet the money leaves from: a
      // challenge issued for a secondary wallet cannot authorise a transfer
      // from the currently connected one.
      if (!r.challenge || !r.challenge.meta || r.challenge.meta.walletId !== me.activeWalletId) {
        return this.bad('Confirm the transfer with the phrase of your currently connected wallet', 401);
      }
      const raw = String(body.to || '').trim();
      const handle = raw.toLowerCase().replace(/^@/, '');
      const addr = raw.toUpperCase();
      const to = Object.values(s.users).find((u) => u.username === handle || (u.email && u.email === handle))
        || Object.values(s.users).find((u) => (u.wallets || []).some((w) => (w.address || '').toUpperCase() === addr));
      if (!to || to.demo) return this.bad('No AGROTRADE wallet found for that username, email or address');
      if (to.id === me.id) return this.bad('You cannot send money to yourself');
      const t = this.engine.transferToUser(me, to, Number(body.amountUgx));
      if (t.error) return this.bad(t.error);
      return this.ok({ ...t, user: publicUser(me) });
    }

    // ----- community chat rooms -----
    // Seeded rooms in engine.state.rooms; the staff room is staff-only.
    // Message shape: { id, userId, username, text, t, replyTo, reactions }.
    const roomAccess = (u, room) => {
      if (!room) return false;
      if (room.kind === 'staff') return isStaff(u);
      return true;
    };
    const roomSummary = (u) => COMMUNITY_ROOMS
      .filter((r) => roomAccess(u, s.rooms[r.id]))
      .map((r) => {
        const room = s.rooms[r.id];
        return {
          id: r.id, name: r.name, kind: r.kind, flag: r.flag || null, desc: r.desc || null,
          messages: room.messages.length,
          pinned: (room.pinned || []).length,
          lastAt: room.messages.length ? room.messages[0].t : null,
        };
      });
    const publicMsg = (m) => ({ id: m.id, userId: m.userId, username: m.username, text: m.text, t: m.t, replyTo: m.replyTo || null, reactions: m.reactions || {} });

    if (method === 'GET' && path === '/api/rooms' && me) {
      this.engine.initRooms();
      return this.ok({ rooms: roomSummary(me), staff: isStaff(me), canPost: !me.demo, reactions: ROOM_REACTIONS });
    }
    if (method === 'GET' && seg[1] === 'rooms' && seg[2] && seg[2] !== 'reports' && !seg[3] && me) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (!roomAccess(me, room)) return this.bad('This room is private', 403);
      const def = COMMUNITY_ROOMS.find((r) => r.id === room.id) || room;
      const pinned = (room.pinned || []).map((pid) => room.messages.find((m) => m.id === pid)).filter(Boolean).map(publicMsg);
      return this.ok({
        room: { id: room.id, name: def.name, kind: def.kind, flag: def.flag || null, desc: def.desc || null },
        messages: room.messages.slice(0, 100).map(publicMsg),
        pinned,
        canPost: !me.demo,
        canModerate: isStaff(me),
      });
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg[3] === 'messages' && !seg[4] && me) {
      if (me.demo) return this.bad('Demo accounts cannot post in the community');
      if (!this.rateLimit(`chat:${me.id}`, 10, 60_000)) {
        return this.bad('Slow down — wait a moment before posting again', 429);
      }
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (!roomAccess(me, room)) return this.bad('This room is private', 403);
      const text = String(body.text || '').trim().slice(0, 500);
      if (!text) return this.bad('Write a message first');
      let replyTo = null;
      if (body.replyTo) {
        const src = room.messages.find((m) => m.id === String(body.replyTo));
        if (!src) return this.bad('The message you replied to is no longer in the room');
        replyTo = { id: src.id, username: src.username, text: String(src.text).slice(0, 90) };
      }
      const msg = { id: newId('msg'), userId: me.id, username: me.username, text, t: now(), replyTo, reactions: {} };
      room.messages.unshift(msg);
      if (room.messages.length > ROOM_MSG_CAP) room.messages.length = ROOM_MSG_CAP;
      this.engine.save();
      return this.ok({ message: publicMsg(msg) });
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg[5] === 'react' && me) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (!roomAccess(me, room)) return this.bad('This room is private', 403);
      const msg = room.messages.find((m) => m.id === seg[4]);
      if (!msg) return this.bad('Message not found');
      const emoji = String(body.emoji || '');
      if (!ROOM_REACTIONS.includes(emoji)) return this.bad('Unknown reaction');
      msg.reactions = msg.reactions || {};
      const list = msg.reactions[emoji] || [];
      const i = list.indexOf(me.username);
      if (i >= 0) list.splice(i, 1); else list.push(me.username);
      if (list.length) msg.reactions[emoji] = list; else delete msg.reactions[emoji];
      this.engine.save();
      return this.ok({ reactions: msg.reactions });
    }
    if (method === 'DELETE' && seg[1] === 'rooms' && seg[3] === 'messages' && seg[4] && me && isStaff(me)) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (room) room.messages = room.messages.filter((m) => m.id !== seg[4]);
      this.engine.save();
      return this.ok({ ok: true });
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg[5] === 'report' && me) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (!roomAccess(me, room)) return this.bad('This room is private', 403);
      const msg = room.messages.find((m) => m.id === seg[4]);
      if (!msg) return this.bad('Message not found');
      const reason = String(body.reason || '').trim().slice(0, 200) || 'no reason given';
      s.roomReports = s.roomReports || [];
      s.roomReports.unshift({ id: newId('rep'), roomId: room.id, messageId: msg.id, username: msg.username, text: String(msg.text).slice(0, 200), reportedBy: me.username, reason, t: now(), handled: false });
      if (s.roomReports.length > 200) s.roomReports.length = 200;
      this.engine.audit('chat_reported', me.username, `${msg.username} in ${room.id}: ${reason.slice(0, 80)}`);
      this.engine.notifyStaff(`AGROTRADE: ${me.username} reported a message by ${msg.username} in ${room.name} — review it in the staff room.`);
      this.engine.save();
      return this.ok({ ok: true });
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg[3] === 'pin' && me && isStaff(me)) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (!room) return this.bad('Room not found');
      if (body.messageId) {
        const msg = room.messages.find((m) => m.id === String(body.messageId));
        if (!msg) return this.bad('Message not found');
        room.pinned = room.pinned || [];
        if (!room.pinned.includes(msg.id)) {
          room.pinned.unshift(msg.id);
          if (room.pinned.length > ROOM_PIN_CAP) room.pinned.length = ROOM_PIN_CAP;
        }
      } else {
        room.pinned = [];
      }
      this.engine.save();
      return this.ok({ pinned: room.pinned });
    }
    if (method === 'DELETE' && seg[1] === 'rooms' && seg[3] === 'pin' && seg[4] && me && isStaff(me)) {
      this.engine.initRooms();
      const room = s.rooms[seg[2]];
      if (room) room.pinned = (room.pinned || []).filter((pid) => pid !== seg[4]);
      this.engine.save();
      return this.ok({ pinned: room.pinned || [] });
    }
    if (method === 'GET' && path === '/api/rooms/reports' && me && isStaff(me)) {
      this.engine.initRooms();
      return this.ok({ reports: s.roomReports || [] });
    }
    if (method === 'POST' && seg[1] === 'rooms' && seg[2] === 'reports' && seg[3] && seg[4] === 'handle' && me && isStaff(me)) {
      const rep = (s.roomReports || []).find((r) => r.id === seg[3]);
      if (!rep) return this.bad('Report not found');
      rep.handled = true;
      rep.handledBy = me.username;
      this.engine.audit('chat_report_handled', me.username, rep.id);
      this.engine.save();
      return this.ok({ report: rep });
    }

    // ----- legacy flat community endpoints (kept for cached clients) -----
    if (method === 'GET' && path === '/api/community' && me) {
      this.engine.initRooms();
      const g = s.rooms.global;
      return this.ok({ messages: g.messages.slice(0, 100).map((m) => ({ id: m.id, userId: m.userId, username: m.username, text: m.text, t: m.t })) });
    }
    if (method === 'POST' && path === '/api/community' && me) {
      if (me.demo) return this.bad('Demo accounts cannot post in the community');
      if (!this.rateLimit(`chat:${me.id}`, 10, 60_000)) {
        return this.bad('Slow down — wait a moment before posting again', 429);
      }
      this.engine.initRooms();
      const text = String(body.text || '').trim().slice(0, 500);
      if (!text) return this.bad('Write a message first');
      const g = s.rooms.global;
      g.messages.unshift({ id: newId('msg'), userId: me.id, username: me.username, text, t: now(), replyTo: null, reactions: {} });
      if (g.messages.length > ROOM_MSG_CAP) g.messages.length = ROOM_MSG_CAP;
      this.engine.save();
      return this.ok({ ok: true });
    }
    if (method === 'DELETE' && seg[1] === 'community' && seg[2] && me && isStaff(me)) {
      this.engine.initRooms();
      const g = s.rooms.global;
      g.messages = g.messages.filter((m) => m.id !== seg[2]);
      this.engine.save();
      return this.ok({ ok: true });
    }

    // ----- in-app support requests -----
    // Tickets carry a number, category, priority, assigned staff member and a
    // status workflow: open -> in_progress -> resolved -> closed. The support
    // role and admins share the staff view; users only ever see their own.
    if (method === 'POST' && path === '/api/support' && me) {
      const subject = String(body.subject || '').trim().slice(0, 120);
      const text = String(body.text || '').trim().slice(0, 1000);
      if (!subject) return this.bad('Give your request a short subject');
      const category = SUP_CATEGORIES.includes(body.category) ? body.category : 'Other';
      s.support = s.support || [];
      const open = s.support.filter((t) => t.userId === me.id && t.status === 'open');
      if (open.length >= 3) return this.bad('You already have 3 open requests — wait for an answer before opening another');
      s.supportSeq = (s.supportSeq || 0) + 1;
      const ticket = { id: newId('sup'), number: s.supportSeq, userId: me.id, username: me.username, subject, category, priority: 'normal', status: 'open', assignedTo: null, messages: [{ by: 'user', text: text || subject, t: now() }], createdAt: now(), closedAt: null };
      s.support.unshift(ticket);
      if (s.support.length > 1000) s.support.length = 1000;
      this.engine.audit('support_created', me.username, `#${ticket.number} ${subject.slice(0, 80)}`);
      this.engine.save();
      return this.ok({ ticket });
    }
    if (method === 'GET' && path === '/api/support' && me) {
      const tickets = isStaff(me) ? (s.support || []) : (s.support || []).filter((t) => t.userId === me.id);
      return this.ok({ tickets, isAdmin: isStaff(me), staff: isStaff(me), categories: SUP_CATEGORIES, priorities: SUP_PRIORITIES, statuses: SUP_STATUSES });
    }
    if (method === 'POST' && seg[1] === 'support' && seg[3] === 'close' && me) {
      const t = (s.support || []).find((x) => x.id === seg[2]);
      if (!t) return this.bad('Support request not found');
      if (!isStaff(me)) return this.bad('Only the platform team can close a support request');
      t.status = 'closed';
      t.closedAt = now();
      this.engine.audit('support_closed', me.username, `#${t.number} ${t.subject.slice(0, 80)}`);
      this.engine.notifyUser({ id: t.userId, username: t.username }, `AGROTRADE: support request #${t.number} "${t.subject.slice(0, 40)}" was closed. Open a new one if you still need help.`);
      this.engine.save();
      return this.ok({ ticket: t });
    }
    if (method === 'POST' && seg[1] === 'support' && seg[3] === 'status' && me) {
      const t = (s.support || []).find((x) => x.id === seg[2]);
      if (!t) return this.bad('Support request not found');
      if (!isStaff(me)) return this.bad('Only the platform team can change a request status');
      const status = String(body.status || '');
      if (!SUP_STATUSES.includes(status)) return this.bad('Unknown status');
      t.status = status;
      if (status === 'closed') t.closedAt = now(); else t.closedAt = null;
      if ((status === 'resolved' || status === 'closed') && !t.resolvedAt) t.resolvedAt = now();
      this.engine.audit('support_status', me.username, `#${t.number} -> ${status}`);
      if (status === 'resolved') this.engine.notifyUser({ id: t.userId, username: t.username }, `AGROTRADE: support request #${t.number} "${t.subject.slice(0, 40)}" was marked resolved. Reply there if it is not, or open a new request.`);
      this.engine.save();
      return this.ok({ ticket: t });
    }
    if (method === 'POST' && seg[1] === 'support' && seg[3] === 'assign' && me) {
      const t = (s.support || []).find((x) => x.id === seg[2]);
      if (!t) return this.bad('Support request not found');
      if (!isStaff(me)) return this.bad('Only the platform team can take a request');
      t.assignedTo = body.unassign ? null : me.username;
      this.engine.audit('support_assigned', me.username, `#${t.number} -> ${t.assignedTo || 'nobody'}`);
      this.engine.save();
      return this.ok({ ticket: t });
    }
    if (method === 'POST' && seg[1] === 'support' && seg[3] === 'priority' && me) {
      const t = (s.support || []).find((x) => x.id === seg[2]);
      if (!t) return this.bad('Support request not found');
      if (!isStaff(me)) return this.bad('Only the platform team can change a request priority');
      const priority = String(body.priority || '');
      if (!SUP_PRIORITIES.includes(priority)) return this.bad('Unknown priority');
      t.priority = priority;
      this.engine.audit('support_priority', me.username, `#${t.number} -> ${priority}`);
      this.engine.save();
      return this.ok({ ticket: t });
    }
    if (method === 'POST' && seg[1] === 'support' && seg[2] && me) {
      const t = (s.support || []).find((x) => x.id === seg[2] && (x.userId === me.id || isStaff(me)));
      if (!t) return this.bad('Support request not found');
      if (t.status === 'closed') return this.bad('This request is closed — open a new one if you still need help');
      const text = String(body.text || '').trim().slice(0, 1000);
      if (!text) return this.bad('Write a message');
      const byStaff = isStaff(me) && t.userId !== me.id;
      t.messages.push({ by: byStaff ? 'admin' : 'user', text, t: now() });
      if (t.messages.length > 50) t.messages.length = 50;
      if (!byStaff && (t.status === 'resolved')) {
        t.status = 'open';
        this.engine.audit('support_reopened', me.username, `#${t.number}`);
      }
      if (byStaff && !t.assignedTo) t.assignedTo = me.username;
      this.engine.save();
      return this.ok({ ticket: t });
    }

    // ----- practice (paper) trading — demo accounts only -----
    if (method === 'POST' && path === '/api/paper/order' && me) {
      if (!me.demo) return this.bad('Practice mode is only available on demo accounts');
      const r = this.engine.paperOrder(me, body.pair, body.side === 'short' ? 'short' : 'long', body.notionalUgx, body.leverage, {
        stopLoss: body.stopLoss || null,
        takeProfit: body.takeProfit || null,
      });
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), position: r.position });
    }
    if (method === 'POST' && seg[1] === 'paper' && seg[3] === 'close' && me) {
      if (!me.demo) return this.bad('Practice mode is only available on demo accounts');
      const r = this.engine.paperClose(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    // ----- trading -----
    // per-user throttle on every trade/order/swap/intent action: blocks bot
    // loops that hammer fills to swing inventory skew or inflate volume
    if (me && method === 'POST' && (path === '/api/positions' || path === '/api/orders' || path === '/api/swap'
      || (seg[1] === 'positions' && (seg[3] === 'close' || seg[3] === 'protect'))
      || path === '/api/intents/execute' || (seg[1] === 'intents' && seg[3] === 'cancel'))) {
      if (!this.rateLimit(`trade:${me.id}`, 30, 60_000)) {
        return this.bad('Too many trade actions — slow down', 429);
      }
    }
    if (method === 'POST' && path === '/api/positions' && me) {
      const r = this.engine.executeMarketOrder(me, body.pair, body.side === 'short' ? 'short' : 'long', body.notionalUgx, body.leverage, {
        stopLoss: body.stopLoss || null,
        takeProfit: body.takeProfit || null,
      });
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), position: r.position });
    }

    if (method === 'POST' && seg[1] === 'positions' && seg[3] === 'close' && me) {
      const r = this.engine.closePosition(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    if (method === 'POST' && seg[1] === 'positions' && seg[3] === 'protect' && me) {
      const r = this.engine.setProtectiveOrder(me, seg[2], body.kind, body.price);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && path === '/api/orders' && me) {
      const r = this.engine.placePendingOrder(me, body);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), order: r.order });
    }

    if (method === 'DELETE' && seg[1] === 'orders' && seg[2] && me) {
      me.pendingOrders = (me.pendingOrders || []).filter((o) => o.id !== seg[2]);
      this.engine.save();
      return this.ok({ user: publicUser(me) });
    }

    // ----- swap -----
    if (method === 'POST' && path === '/api/swap' && me) {
      const r = this.engine.simpleSwap(me, body.pair, body.direction, body.amountUgx, { maxSlippagePct: body.maxSlippagePct });
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }
    if (method === 'POST' && path === '/api/swap/quote' && me) {
      const q = this.engine.swapQuote(body.direction, body.pair, body.amountUgx);
      return q.error ? this.bad(q.error) : this.ok(q);
    }

    // ----- price protection (floor/cap) -----
    if (method === 'POST' && path === '/api/protect/quote' && me) {
      const q = this.engine.protectQuote(body);
      return q.error ? this.bad(q.error) : this.ok(q);
    }
    if (method === 'POST' && path === '/api/protect/buy' && me) {
      if (!this.rateLimit(`protect:${me.id}`, 10, 60_000)) {
        return this.bad('Too many protection purchases — slow down', 429);
      }
      const r = this.engine.protectBuy(me, body);
      return r.error ? this.bad(r.error) : this.ok({ protection: r.protection, user: publicUser(me) });
    }
    if (method === 'GET' && path === '/api/protect' && me) {
      return this.ok({ protections: s.protections.filter((p) => p.userId === me.id) });
    }

    // ----- smart orders (immediate + patient) -----
    if (method === 'POST' && path === '/api/intents/preview' && me) {
      const r = this.engine.previewIntent(body);
      return r.error ? this.bad(r.error) : this.ok(r);
    }
    if (method === 'POST' && path === '/api/intents/execute' && me) {
      const r = this.engine.executeIntent(me, body);
      return r.error ? this.bad(r.error) : this.ok({ result: r, user: publicUser(me) });
    }
    if (method === 'POST' && path === '/api/intents' && me) {
      const r = this.engine.createPatientIntent(me, body);
      return r.error ? this.bad(r.error) : this.ok({ intent: r.intent });
    }
    if (method === 'GET' && path === '/api/intents' && me) {
      return this.ok({ intents: s.intents.filter((x) => x.userId === me.id) });
    }
    if (method === 'POST' && seg[1] === 'intents' && seg[2] && seg[3] === 'cancel' && me) {
      const r = this.engine.cancelIntent(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ intent: r.intent });
    }

    // ----- security: sessions -----
    if (method === 'GET' && path === '/api/auth/sessions' && me) {
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      return this.ok({ sessions: this.engine.listSessions(me.id, hashToken(auth)) });
    }
    if (method === 'POST' && path === '/api/auth/sessions/signout-all' && me) {
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      return this.ok(this.engine.signOutAllSessions(me.id, hashToken(auth)));
    }

    // ----- notification inbox (in-app + SMS log) -----
    if (method === 'GET' && path === '/api/notifications' && me) {
      const mine = (s.notifications || []).filter((n) => (n.userId && n.userId === me.id) || (!n.userId && n.username === me.username));
      const lastRead = me.lastReadNotifAt || 0;
      return this.ok({
        notifications: mine.slice(0, 50),
        unread: mine.filter((n) => n.t > lastRead).length,
      });
    }
    if (method === 'POST' && path === '/api/notifications/read' && me) {
      me.lastReadNotifAt = now();
      this.engine.save();
      return this.ok({ ok: true });
    }

    // ----- deposits -----
    if (method === 'POST' && path === '/api/deposits' && me) {
      if (!this.rateLimit(`dep:${me.id}`, 10, 3600_000)) {
        return { status: 429, json: { error: 'Too many deposit submissions \u2014 wait a bit before trying again' } };
      }
      const r = this.engine.requestCryptoDeposit(me, body);
      return r.error ? this.bad(r.error) : this.ok({ deposit: r.deposit });
    }

    if (method === 'GET' && path === '/api/deposits' && me) {
      return this.ok({ deposits: s.deposits.filter((d) => d.userId === me.id) });
    }

    // ----- crypto deposit addresses (for international wallets/exchanges) -----
    if (method === 'GET' && path === '/api/wallets' && me) {
      const native = this.engine.walletDepositInfo(me);
      const cfgs = require('./wallet').defaultChains();
      const assets = this.engine.cryptoAssetInfo().map((a) => (native && native.assets.includes(a.id)
        ? { ...a, address: native.address, pinnedByEnv: true, native: true, confirmations: (this.engine.nativeWallet.chains[a.id] || cfgs[a.id] || {}).confirmations }
        : a)).filter((a) => a.address || a.payoutNative);
      return this.ok({
        assets,
        native: native ? { address: native.address, assets: native.assets } : null,
        usdUgx: this.engine.usdUgxRate(),
        depositLimitUgx: this.engine.kycLimitUgx(me, 'deposit'),
        depositUsedUgx: round(this.engine.dailyFlowUgx(me, 'deposit'), 2),
      });
    }

    // ----- withdrawals: prepare issues a phrase challenge, confirm executes -----
    if (method === 'POST' && path === '/api/withdrawals/prepare' && me) {
      if (!this.rateLimit(`wd:${me.id}`, 10, 3600_000)) {
        return { status: 429, json: { error: 'Too many withdrawal attempts — try again later' } };
      }
      if (body.method === 'crypto') {
        const asset = String(body.asset || '');
        const configured = this.engine.cryptoAssetInfo().find((a) => a.id === asset && (a.payoutNative || (a.address && !a.nativeOnly)));
        if (!configured) return this.bad('This asset is not available for payouts yet — contact support');
        const address = String(body.address || '').trim();
        if (!isValidAddress(asset, address)) return this.bad('That does not look like a valid wallet address for this network');
        const amountUsd = round(Number(body.amountUsd) || 0, 2);
        if (!(amountUsd >= 10)) return this.bad('Minimum crypto withdrawal is 10 USD');
        const fxNow = this.engine.fxRateOrNull();
        if (!fxNow) return this.bad('The exchange rate is temporarily unavailable \u2014 please try again in a few minutes');
        const amountUgx = round(amountUsd * fxNow, 2);
        if (me.balance < amountUgx) return this.bad('Insufficient balance');
        const txnId = newId('txn');
        const c = this.createChallenge(me.id, 'withdrawal', { txnId, amount: amountUgx, crypto: true, walletId: me.activeWalletId });
        this.intents.set(txnId, { userId: me.id, method: 'crypto', asset, address, amountUsd, amount: amountUgx, challengeId: c.challengeId, expiresAt: Date.now() + WITHDRAWAL_INTENT_TTL_MS });
        return this.ok({ txnId, challengeId: c.challengeId, positions: c.positions, ttl: WITHDRAWAL_INTENT_TTL_MS });
      }
      return this.bad('Crypto withdrawals only — choose an asset and wallet address');
    }

    if (method === 'POST' && path === '/api/withdrawals/confirm' && me) {
      const intent = this.intents.get(String(body.txnId || ''));
      if (!intent || intent.userId !== me.id) return this.bad('No pending withdrawal found — start again');
      if (Date.now() > intent.expiresAt) {
        this.intents.delete(body.txnId);
        return this.bad('Confirmation window expired — start again');
      }
      const r = await this.verifyChallenge(intent.challengeId, body.words, 'withdrawal');
      if (r.error) return this.bad(r.error, 401);
      this.intents.delete(body.txnId);
      const w = this.engine.requestCryptoWithdrawal(me, { asset: intent.asset, address: intent.address, amountUsd: intent.amountUsd });
      if (w.error) return this.bad(w.error);
      return this.ok({ user: publicUser(me), withdrawal: w.withdrawal });
    }

    if (method === 'GET' && path === '/api/withdrawals' && me) {
      // users see the payout state only: never the admin who approved it, the nonce, or the raw transaction
      return this.ok({ withdrawals: s.withdrawals.filter((w) => w.userId === me.id).map((w) => {
        if (!w.payout) return w;
        const { payout, autopayApprovals, ...rest } = w;
        return { ...rest, payout: { state: payout.state } };
      }) });
    }

    // ----- liquidity -----
    if (method === 'GET' && path === '/api/pools' && me) {
      const pools = Object.values(s.markets).map((m) => {
        const held = m.lp.shares[me.id] || 0;
        const share = m.lp.totalUgx > 0 ? held / m.lp.totalUgx : 0;
        return {
          pair: m.id,
          totalUgx: m.lp.totalUgx,
          accruedUgx: round(m.lp.accruedUgx, 0),
          mySharesUgx: held,
          myValueUgx: round(held + m.lp.accruedUgx * share, 2),
          myLockedUntil: (m.lp.locks || {})[me.id] || 0,
        };
      });
      return this.ok({ pools });
    }

    if (method === 'POST' && seg[1] === 'pools' && seg[3] === 'add' && me) {
      const r = this.engine.addLiquidity(me, seg[2], body.amountUgx, body.months);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && seg[1] === 'pools' && seg[3] === 'remove' && me) {
      const r = this.engine.removeLiquidity(me, seg[2], body.sharePct);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    // ----- vaults -----
    if (method === 'GET' && path === '/api/vaults' && me) {
      const vaults = s.vaults.map((v) => {
        const shareValue = this.engine.vaultShareValueUgx(v);
        const myUnits = v.members[me.id] || 0;
        return {
          id: v.id, name: v.name, desc: v.desc, status: v.status, strategy: v.strategy, apyHint: v.apyHint,
          tvlUgx: round(v.tvlUgx, 0),
          shareValueUgx: round(shareValue, 4),
          myUnits: round(myUnits, 4),
          myStakeUgx: round(myUnits * shareValue, 2),
        };
      });
      return this.ok({ vaults });
    }

    if (method === 'POST' && seg[1] === 'vaults' && seg[3] === 'join' && me) {
      const r = this.engine.joinVault(me, seg[2], body.amountUgx);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && seg[1] === 'vaults' && seg[3] === 'leave' && me) {
      const r = this.engine.leaveVault(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    // ----- alerts -----
    if (method === 'POST' && path === '/api/alerts' && me) {
      const r = this.engine.createAlert(me, body);
      return r.error ? this.bad(r.error) : this.ok({ alert: r.alert });
    }

    if (method === 'DELETE' && seg[1] === 'alerts' && seg[2] && me) {
      s.alerts = s.alerts.filter((a) => !(a.id === seg[2] && a.userId === me.id));
      this.engine.save();
      return this.ok({ ok: true });
    }

    // ----- admin -----
    if (seg[1] === 'admin') {
      const admin = this.userFromToken(req);
      if (!admin || admin.role !== 'admin') return this.bad('Admin only', 403);
      if (!this.adminIpAllowed(req)) return this.bad('Admin routes are restricted to operator IP addresses', 403);

      if (method === 'GET' && path === '/api/admin/wallet') {
        return this.ok(await this.engine.walletAdminOverview());
      }
      if (method === 'GET' && path === '/api/admin/watchtower') {
        const users = Object.values(s.users).filter((u) => u.role !== 'admin');
        const openNotional = users.reduce((sum, u) => sum + u.positions.reduce((ps, p) => {
          const m = s.markets[p.pair];
          if (!m) return ps;
          return ps + p.qtyBase * this.engine.midUgx(m);
        }, 0), 0);
        const paidToday = round(s.withdrawals.filter((w) => w.status !== 'rejected').reduce((a, w) => a + (w.amount || 0), 0), 2);
        const pendingDeposits = s.deposits.filter((d) => d.status === 'pending').length;
        const pendingWithdrawals = s.withdrawals.filter((w) => w.status === 'pending').length;
        const eatDayStart = Math.floor((Date.now() + 3 * 3600_000) / 86_400_000) * 86_400_000 - 3 * 3600_000;
        const tradesToday = users.reduce((a, u) => a + (u.txs || []).filter((t) => t.t >= eatDayStart && (t.type === 'trade_open' || t.type === 'trade_close' || t.type === 'shock_close')).length, 0);
        const txsToday = users.reduce((a, u) => a + (u.txs || []).filter((t) => t.t >= eatDayStart).length, 0);
        const newUsersToday = users.filter((u) => (u.createdAt || 0) >= eatDayStart).length;
        const health = [];
        if (!this.adminTotpSecret()) health.push({ level: 'warn', msg: 'Admin 2FA is OFF - set AGRO_ADMIN_TOTP_SECRET so the words alone cannot break in' });
        if (this.engine.adminCount() < 2) health.push({ level: 'warn', msg: 'Only one admin account - two-admin approvals stay inactive until a second admin exists' });
        if (s.priceFeed.offline) health.push({ level: 'warn', msg: 'World price feed is in offline mode - prices drift around the last reference' });
        else if ((s.priceFeed.consecutiveErrors || 0) > 0) health.push({ level: 'warn', msg: `World price feed: ${s.priceFeed.consecutiveErrors} consecutive fetch error(s) - last: ${s.priceFeed.lastError || 'unknown'}` });
        const nwv = this.engine.nativeWallet;
        if (nwv) for (const n of nwv.networkList()) if (!n.ok) health.push({ level: 'warn', msg: `Wallet network ${n.label} is OFF: ${n.error || 'not verified yet'}` });
        if (this.engine.fxUnavailable()) health.push({ level: 'warn', msg: 'No fresh USD/UGX rate - conversions, crypto deposits and withdrawals are blocked and wallet deposits are held until the FX feed recovers' });
        if (s.priceFeed.rateSanityPaused) health.push({ level: 'warn', msg: 'FX sanity pause active - deposits are frozen at the last good USD/UGX rate' });
        if (s.housePaused) health.push({ level: 'warn', msg: 'House equity floor tripped - trading is paused to protect the house' });
        for (const m of Object.values(s.markets)) {
          if (m.deRisk) health.push({ level: 'warn', msg: `${m.id} is DE-RISKING after a drawdown - only position-closing trades accepted` });
          else if (m.riskMode === 'reduce_only') health.push({ level: 'warn', msg: `${m.id} is in REDUCE-ONLY risk mode (inventory past 80% of limit) - only unwinding trades accepted` });
          else if (m.riskMode === 'throttled') health.push({ level: 'info', msg: `${m.id} is THROTTLED (inventory past 40% of limit) - crowded side pays a surcharge and smaller clips` });
        }
        if (pendingDeposits > 0) health.push({ level: 'info', msg: `${pendingDeposits} deposit(s) awaiting review` });
        if (pendingWithdrawals > 0) health.push({ level: 'info', msg: `${pendingWithdrawals} withdrawal(s) awaiting payout` });
        const capPct = PAYOUT_DAILY_CAP_UGX > 0 ? Math.round((paidToday / PAYOUT_DAILY_CAP_UGX) * 100) : 0;
        if (capPct >= 80) health.push({ level: 'warn', msg: `Daily payout cap ${capPct}% used today` });
        if (!health.length) health.push({ level: 'ok', msg: 'All systems normal' });
        return this.ok({
          health,
          totals: { tradesToday, txsToday, newUsersToday, sessionsActive: Object.values(s.sessions || {}).filter((x) => x.expiresAt > Date.now()).length },
          rateSanityPaused: !!s.priceFeed.rateSanityPaused,
          paused: s.paused,
          moneyFlags: Object.assign({ depositsPaused: false, withdrawalsPaused: false }, s.moneyFlags || {}),
          payoutCapUgx: PAYOUT_DAILY_CAP_UGX,
          paidTodayUgx: paidToday,
          totpRequired: !!this.adminTotpSecret(),
          adminCount: this.engine.adminCount(),
          auditSinkConfigured: !!(String(process.env.AGRO_AUDIT_WEBHOOK || '').trim() || String(process.env.AGRO_AUDIT_FILE || '').trim()),
          adminIpsConfigured: !!String(process.env.AGRO_ADMIN_IPS || '').trim(),
          adminAlerts: (s.notifications || []).filter((n) => !n.userId).slice(-20).reverse(),
          treasury: s.treasury,
          autopay: this.engine.autoPayStatus(),
          bots: { ...s.bots, capitalUgx: this.engine.houseEquityUgx() },
          stats: {
            users: users.length,
            totalBalancesUgx: round(users.reduce((a, u) => a + u.balance, 0), 0),
            openPositions: users.reduce((a, u) => a + u.positions.length, 0),
            openNotionalUgx: round(openNotional, 0),
            pendingDeposits,
            pendingWithdrawals,
            lpTotalUgx: round(Object.values(s.markets).reduce((a, m) => a + m.lp.totalUgx, 0), 0),
            vaultTvlUgx: round(s.vaults.reduce((a, v) => a + v.tvlUgx, 0), 0),
          },
          markets: Object.values(s.markets).map((m) => {
            const eq = this.engine.houseMarketEquityUgx(m);
            const dayStart = m.houseDayStartEquityUgx || eq;
            return {
              id: m.id,
              priceUgx: round(this.engine.midUgx(m), 2),
              thetaUgx: round(m.thetaUgx, 2),
              spreadBps: m.effectiveSpreadBps,
              houseInventoryUgx: round(m.houseInvBase * m.thetaUgx, 0),
              invUsagePct: round(Math.abs(this.engine.invRatio(m)) * 100, 1),
              invLimitUgx: m.invLimitUgx,
              houseDayDrawdownPct: dayStart > 0 ? round(((dayStart - eq) / dayStart) * 100, 2) : 0,
              deRisk: !!m.deRisk,
              riskMode: m.riskMode || 'normal',
              riskTargetHedgeUgx: round(m.riskTargetHedgeUgx || 0, 0),
              riskCooldownRemainingSec: Math.max(0, Math.ceil(((m.lastRiskTransitionAt || 0) + RISK_COOLDOWN_MS - Date.now()) / 1000)),
              riskEventsToday: m.riskEventsToday || 0,
              netDemandUgx: round(m.netDemandUgx, 0),
              volume24h: round(m.volumeUgx24h, 0),
              lastHouseFlow: m.lastHouseFlow ? { side: m.lastHouseFlow.side, notionalUgx: round(m.lastHouseFlow.notionalUgx, 0), agoSec: Math.max(0, Math.round((Date.now() - m.lastHouseFlow.t) / 1000)) } : null,
              lpUgx: round(m.lp.totalUgx, 0),
            };
          }),
          houseRisk: {
            equityUgx: round(this.engine.houseEquityUgx(), 0),
            initialUgx: round(this.engine.houseInitialEquityUgx() || 0, 0),
            floorPct: HOUSE_EQUITY_FLOOR_PCT,
            floorTripped: !!s.housePaused,
          },
          recentUsers: users.slice(-20).reverse().map((u) => ({ username: u.username, balance: u.balance, currency: u.currency || 'UGX', country: u.country || 'UG', locStatus: u.locStatus || 'unknown', positions: u.positions.length })),
          priceFeed: {
            enabled: !!s.priceFeed.enabled,
            offline: !!s.priceFeed.offline,
            pollMs: s.priceFeed.pollMs || 2000,
            usdUgx: s.priceFeed.usdUgx || null,
            world: s.priceFeed.world || {},
            factors: s.priceFeed.factors || {},
            lastFetchAt: s.priceFeed.lastFetchAt || null,
            lastOkAt: s.priceFeed.lastOkAt || null,
            lastError: s.priceFeed.lastError || null,
            consecutiveErrors: s.priceFeed.consecutiveErrors || 0,
          },
          auditLog: (s.auditLog || []).slice(0, 15),
          notifications: (s.notifications || []).slice(0, 10),
        });
      }

      // ----- Command Centre: dashboard KPIs, activity feed and quick-action queues -----
      if (method === 'GET' && path === '/api/admin/stats') {
        const users = Object.values(s.users);
        const real = users.filter((u) => !u.demo);
        const eatDayStart = Math.floor((Date.now() + 3 * 3600_000) / 86_400_000) * 86_400_000 - 3 * 3600_000;
        let vol24 = 0, volAll = 0, trades24 = 0, tradesAll = 0;
        const hourly = Array(8).fill(0);   // last 8 hourly volume buckets for the sparkline
        const HOUR = 3600_000;
        const recent = [];
        for (const u of users) {
          for (const t of (u.txs || [])) {
            const isTrade = t.type === 'trade_open' || t.type === 'trade_close' || t.type === 'shock_close';
            const v = isTrade ? Math.abs(Number(t.amount) || 0) : 0;
            volAll += v; tradesAll += isTrade ? 1 : 0;
            if (t.t >= eatDayStart) { vol24 += v; trades24 += isTrade ? 1 : 0; }
            const bucket = Math.min(7, Math.max(0, Math.floor((Date.now() - t.t) / HOUR)));
            hourly[7 - bucket] += v;
            if (isTrade) recent.push({ kind: 'trade', text: `@${u.username} ${t.type === 'trade_open' ? 'opened' : 'closed'} a position (${t.note || ''})`.slice(0, 120), t: t.t });
          }
          if (u.createdAt) recent.push({ kind: 'register', text: `@${u.username} created an account`, t: u.createdAt });
        }
        for (const k of real.filter((u) => u.kycStatus === 'pending' && u.kyc && u.kyc.submittedAt)) {
          recent.push({ kind: 'kyc', text: `@${k.username} submitted ID verification`, t: k.kyc.submittedAt });
        }
        for (const w of (s.withdrawals || []).slice(-20)) {
          recent.push({ kind: 'withdrawal', text: `@${w.username || 'user'} withdrawal ${w.status} (${Math.round(w.amount || 0).toLocaleString('en-UG')} UGX)`, t: w.updatedAt || w.createdAt || w.t || 0 });
        }
        recent.sort((a, b) => b.t - a.t);
        const lpUgx = round(Object.values(s.markets).reduce((a, m) => a + (m.lp.accruedUgx || 0), 0), 0);
        const treasuryUgx = round((s.treasury && s.treasury.feesUgx) || 0, 0);
        const pairs = Object.values(s.markets).map((m) => {
          const price = this.engine.midUgx(m);
          return {
            id: m.id,
            priceUgx: round(price, 2),
            change24h: m.dayOpenUgx ? round(((price - m.dayOpenUgx) / m.dayOpenUgx) * 100, 2) : 0,
            volume24h: round(m.volumeUgx24h || 0, 0),
            sparkline: (m.sparkline || []).slice(-24),
          };
        }).sort((a, b) => b.volume24h - a.volume24h);
        const active24h = real.filter((u) => (u.lastActiveAt || 0) >= eatDayStart || Object.values(s.sessions || {}).some((x) => x.userId === u.id && x.expiresAt > Date.now())).length;
        return this.ok({
          kpis: {
            users: real.length,
            trades24h: trades24,
            tradesAll: tradesAll,
            volume24hUgx: round(vol24, 0),
            volumeAllUgx: round(volAll, 0),
            revenueUgx: round(treasuryUgx + lpUgx, 0),
            treasuryUgx,
            lpUgx,
          },
          volumeSpark: hourly.map((v) => round(v, 0)),
          userStats: { active: active24h, inactive: real.length - active24h, suspended: real.filter((u) => u.suspended).length, demo: users.length - real.length },
          queues: {
            pendingWithdrawals: (s.withdrawals || []).filter((w) => w.status === 'pending').length,
            pendingDeposits: (s.deposits || []).filter((d) => d.status === 'pending').length,
            pendingKyc: real.filter((u) => u.kycStatus === 'pending').length,
            openSupport: (s.support || []).filter((t) => t.status === 'open' || t.status === 'in_progress').length,
            paused: !!s.paused,
          },
          pairs,
          recent: recent.slice(0, 15),
          auditHead: s.auditHead || null,
        });
      }

      // ----- Command Centre: reports (fees, volume, money flows by status) -----
      if (method === 'GET' && path === '/api/admin/reports') {
        const byStatus = (rows) => {
          const out = {};
          for (const r of rows) {
            const st = r.status || 'unknown';
            out[st] = out[st] || { count: 0, amountUgx: 0 };
            out[st].count++; out[st].amountUgx = round(out[st].amountUgx + (Number(r.amount) || 0), 0);
          }
          return out;
        };
        return this.ok({
          fees: {
            treasuryUgx: round((s.treasury && s.treasury.feesUgx) || 0, 0),
            lpUgx: round(Object.values(s.markets).reduce((a, m) => a + (m.lp.accruedUgx || 0), 0), 0),
          },
          balances: {
            userBalancesUgx: round(Object.values(s.users).filter((u) => !u.demo).reduce((a, u) => a + (u.balance || 0), 0), 0),
            lpTvlUgx: round(Object.values(s.markets).reduce((a, m) => a + (m.lp.totalUgx || 0), 0), 0),
            vaultTvlUgx: round((s.vaults || []).reduce((a, v) => a + (v.tvlUgx || 0), 0), 0),
            treasuryUgx: round((s.treasury && s.treasury.balanceUgx) || 0, 0),
          },
          deposits: byStatus(s.deposits || []),
          withdrawals: byStatus(s.withdrawals || []),
          markets: Object.values(s.markets).map((m) => ({ id: m.id, volume24hUgx: round(m.volumeUgx24h || 0, 0), lpAccruedUgx: round(m.lp.accruedUgx || 0, 0) })),
        });
      }

      // ----- Command Centre: user management (suspend, unsuspend, role, sign-out) -----
      if (method === 'POST' && path === '/api/admin/users/manage') {
        const totpErr = this.checkAdminTotp(admin, body.totp);
        if (totpErr) return this.bad(totpErr, 401);
        const username = String(body.username || '').trim().toLowerCase();
        const target = Object.values(s.users).find((u) => u.username === username);
        if (!target) return this.bad('User not found');
        if (target.role === 'admin') return this.bad('Admin accounts cannot be managed here');
        const action = String(body.action || '');
        const reason = String(body.reason || '').slice(0, 200);
        if (action === 'suspend') {
          target.suspended = true;
          this.engine.signOutAllSessions(target.id, null);
          this.engine.audit('user_suspended', admin.username, `@${target.username}${reason ? ` — ${reason}` : ''}`);
          this.engine.notifyUser(target, 'AGROTRADE: your account has been suspended. Contact support for details.');
        } else if (action === 'unsuspend') {
          target.suspended = false;
          this.engine.audit('user_unsuspended', admin.username, `@${target.username}${reason ? ` — ${reason}` : ''}`);
          this.engine.notifyUser(target, 'AGROTRADE: your account suspension has been lifted. Welcome back.');
        } else if (action === 'signout') {
          const n = this.engine.signOutAllSessions(target.id, null);
          this.engine.audit('user_sessions_revoked', admin.username, `@${target.username} (${n?.removed ?? 0} session(s))${reason ? ` — ${reason}` : ''}`);
        } else if (action === 'role') {
          const role = String(body.role || '');
          if (!['user', 'support'].includes(role)) return this.bad('Role must be user or support (admin roles are managed in code)');
          target.role = role;
          this.engine.audit('user_role_changed', admin.username, `@${target.username} -> ${role}${reason ? ` — ${reason}` : ''}`);
        } else return this.bad('Unknown action');
        this.engine.save();
        return this.ok({ ok: true });
      }

      // ----- oversight: full user directory with search -----
      if (method === 'GET' && path === '/api/admin/users') {
        const q = String(req.url.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.min(200, Math.max(1, Number(req.url.searchParams.get('limit')) || 200));
        let list = Object.values(s.users).filter((u) => u.role !== 'admin');
        if (q) list = list.filter((u) => String(u.username || '').toLowerCase().includes(q) || String(u.email || '').toLowerCase().includes(q));
        list = list.slice(-limit).reverse();
        return this.ok({
          count: list.length,
          users: list.map((u) => ({
            username: u.username,
            email: u.email ? String(u.email).replace(/^(.{2}).*?(@.*)$/, '$1***$2') : null,
            demo: !!u.demo,
            country: u.country || 'UG',
            currency: u.currency || 'UGX',
            balance: round(u.balance, 2),
            positions: u.positions.length,
            openNotionalUgx: round(u.positions.reduce((a, p) => { const m = s.markets[p.pair]; return a + (m ? p.qtyBase * this.engine.midUgx(m) : 0); }, 0), 0),
            txs: (u.txs || []).length,
            locStatus: u.locStatus || 'unknown',
            kycStatus: u.kyc ? u.kyc.status : 'none',
            createdAt: u.createdAt || null,
            lastActiveAt: (u.txs && u.txs[0] && u.txs[0].t) || u.createdAt || null,
          })),
        });
      }

      // ----- oversight: one user's full file (positions, ledger, money) -----
      if (method === 'GET' && seg[2] === 'user' && seg[3]) {
        const uname = decodeURIComponent(String(seg[3])).toLowerCase();
        const u = Object.values(s.users).find((x) => x.role !== 'admin' && String(x.username || '').toLowerCase() === uname);
        if (!u) return this.bad('User not found', 404);
        const positions = u.positions.map((p) => {
          const m = s.markets[p.pair];
          const markUgx = m ? round(this.engine.midUgx(m), 2) : p.entryUgx;
          const pnl = m ? this.engine.positionPnlUgx(m, p).pnl : 0;
          return { id: p.id, pair: p.pair, side: p.side, qtyBase: p.qtyBase, entryUgx: p.entryUgx, markUgx, leverage: p.leverage || 1, margin: p.margin, pnlUgx: round(pnl, 2), pnlPct: p.margin > 0 ? round((pnl / p.margin) * 100, 1) : 0, openedAt: p.openedAt, stopLoss: p.stopLoss || null, takeProfit: p.takeProfit || null };
        });
        return this.ok({
          user: {
            username: u.username,
            email: u.email ? String(u.email).replace(/^(.{2}).*?(@.*)$/, '$1***$2') : null,
            demo: !!u.demo,
            country: u.country || 'UG',
            currency: u.currency || 'UGX',
            balance: round(u.balance, 2),
            locStatus: u.locStatus || 'unknown',
            kycStatus: u.kyc ? u.kyc.status : 'none',
            kycFullName: u.kyc && u.kyc.fullName ? u.kyc.fullName : null,
            suspended: !!u.suspended,
            role: u.role || 'user',
            createdAt: u.createdAt || null,
            lastActiveAt: (u.txs && u.txs[0] && u.txs[0].t) || u.createdAt || null,
          },
          positions,
          txs: (u.txs || []).slice(0, 40),
          deposits: s.deposits.filter((d) => d.userId === u.id).slice(0, 20),
          withdrawals: s.withdrawals.filter((w) => w.userId === u.id).slice(0, 20),
        });
      }

      // ----- oversight: every open position, crowd vs the house -----
      if (method === 'GET' && path === '/api/admin/positions') {
        const rows = [];
        for (const u of Object.values(s.users)) {
          for (const p of u.positions) {
            const m = s.markets[p.pair];
            const markUgx = m ? round(this.engine.midUgx(m), 2) : p.entryUgx;
            const pnl = m ? this.engine.positionPnlUgx(m, p).pnl : 0;
            rows.push({ username: u.username, demo: !!u.demo, pair: p.pair, side: p.side, qtyBase: p.qtyBase, entryUgx: p.entryUgx, markUgx, leverage: p.leverage || 1, margin: p.margin, pnlUgx: round(pnl, 2), pnlPct: p.margin > 0 ? round((pnl / p.margin) * 100, 1) : 0, openedAt: p.openedAt });
          }
        }
        rows.sort((a, b) => a.pnlUgx - b.pnlUgx); // biggest user losses (house gains) first
        const byMarket = Object.values(s.markets).map((m) => {
          let longs = 0, shorts = 0, longNotional = 0, shortNotional = 0;
          for (const u of Object.values(s.users)) {
            for (const p of u.positions) {
              if (p.pair !== m.id) continue;
              const notional = p.qtyBase * this.engine.midUgx(m);
              if (p.side === 'long') { longs++; longNotional += notional; } else { shorts++; shortNotional += notional; }
            }
          }
          return { pair: m.id, longs, shorts, longNotionalUgx: round(longNotional, 0), shortNotionalUgx: round(shortNotional, 0), houseInventoryUgx: round(m.houseInvBase * m.thetaUgx, 0), invUsagePct: round(Math.abs(this.engine.invRatio(m)) * 100, 1), netDemandUgx: round(m.netDemandUgx, 0) };
        });
        return this.ok({ totalOpen: rows.length, positions: rows, byMarket });
      }

      // ----- oversight: the full audit trail, searchable -----
      if (method === 'GET' && path === '/api/admin/audit') {
        const q = String(req.url.searchParams.get('q') || '').trim().toLowerCase();
        const limit = Math.min(500, Math.max(1, Number(req.url.searchParams.get('limit')) || 200));
        let log = s.auditLog || [];
        if (q) log = log.filter((a) => String(a.action || '').toLowerCase().includes(q) || String(a.actor || '').toLowerCase().includes(q) || String(a.details || '').toLowerCase().includes(q));
        return this.ok({ head: s.auditHead || null, count: log.length, log: log.slice(0, limit) });
      }

      if (method === 'POST' && path === '/api/admin/pause') {
        s.paused = !!body.paused;
        this.engine.audit(s.paused ? 'market_pause' : 'market_resume', admin.username);
        this.engine.save();
        return this.ok({ paused: s.paused });
      }

      if (method === 'POST' && path === '/api/admin/money-flags') {
        s.moneyFlags = Object.assign({ depositsPaused: false, withdrawalsPaused: false }, s.moneyFlags || {});
        if (typeof body.depositsPaused === 'boolean') s.moneyFlags.depositsPaused = body.depositsPaused;
        if (typeof body.withdrawalsPaused === 'boolean') s.moneyFlags.withdrawalsPaused = body.withdrawalsPaused;
        this.engine.audit('money_flags', admin.username, `deposits ${s.moneyFlags.depositsPaused ? 'PAUSED' : 'open'}, withdrawals ${s.moneyFlags.withdrawalsPaused ? 'PAUSED' : 'open'}`);
        this.engine.save();
        return this.ok({ moneyFlags: s.moneyFlags });
      }

      if (method === 'POST' && path === '/api/admin/bots') {
        if (typeof body.enabled === 'boolean') { s.bots.enabled = body.enabled; this.engine.audit(body.enabled ? 'bots_on' : 'bots_off', admin.username); }
        if (body.fundUgx) { s.bots.capitalUgx = round(s.bots.capitalUgx + Number(body.fundUgx), 2); this.engine.audit('bots_fund', admin.username, `${body.fundUgx} UGX`); }
        this.engine.save();
        return this.ok({ bots: s.bots });
      }

      if (method === 'POST' && path === '/api/admin/treasury') {
        if (body.fundUgx) {
          s.treasury.balanceUgx = round(s.treasury.balanceUgx + Number(body.fundUgx), 2);
          this.engine.audit('treasury_fund', admin.username, `${body.fundUgx} UGX`);
        }
        this.engine.save();
        return this.ok({ treasury: s.treasury });
      }

      if (method === 'POST' && path === '/api/admin/wallets') {
        if (process.env.AGRO_ALLOW_ADMIN_WALLETS !== '1') {
          return this.bad('Deposit addresses are pinned by environment variables and cannot be changed from the web UI');
        }
        const totpErr = this.checkAdminTotp(admin, body.totp);
        if (totpErr) return this.bad(totpErr, 401);
        const r = this.engine.setCryptoWallets(body.wallets);
        return r.error ? this.bad(r.error) : this.ok(r);
      }

      if (method === 'POST' && path === '/api/admin/markethours') {
        const r = this.engine.setMarketForce(body.force);
        return r.error ? this.bad(r.error) : this.ok(r);
      }

      if (method === 'POST' && path === '/api/admin/autoprices') {
        const f = this.engine.configurePriceFeed({ enabled: body.enabled, pollMs: body.pollMs });
        this.engine.save();
        return this.ok({ priceFeed: f });
      }

      if (method === 'POST' && path === '/api/admin/seed') {
        this.engine.applySeedPrices(body.prices || {});
        this.engine.audit('reference_prices', admin.username, JSON.stringify(body.prices || {}).slice(0, 120));
        this.engine.save();
        return this.ok({ commodities: s.commodities });
      }

      if (method === 'GET' && path === '/api/admin/kyc') {
        const pending = Object.values(s.users).filter((u) => u.kyc && u.kyc.status === 'pending');
        return this.ok({ pending: pending.map((u) => ({ userId: u.id, username: u.username, kyc: u.kyc })) });
      }

      if (method === 'POST' && seg[2] === 'kyc' && seg[4] === 'review') {
        const r = this.engine.reviewKyc(admin, seg[3], body.approve === true);
        return r.error ? this.bad(r.error) : this.ok(r);
      }

      if (method === 'GET' && path === '/api/admin/deposits') {
        return this.ok({ deposits: s.deposits.slice(0, 100) });
      }

      if (method === 'POST' && seg[2] === 'deposits' && seg[4] === 'review') {
        const d = s.deposits.find((x) => x.id === seg[3]);
        if (!d || d.status !== 'pending') return this.bad('Deposit not found or already processed');
        if (s.moneyFlags && s.moneyFlags.depositsPaused && body.approve === true) {
          return this.bad('Deposits are paused by the operator \u2014 resume them before approving');
        }
        const totpErr = this.checkAdminTotp(admin, body.totp);
        if (totpErr) return this.bad(totpErr, 401);
        const approve = body.approve === true;
        if (approve && d.amount >= TWO_ADMIN_DEPOSIT_UGX && this.engine.adminCount() >= 2) {
          d.approvals = d.approvals || [];
          if (!d.approvals.includes(admin.username)) d.approvals.push(admin.username);
          if (d.approvals.length < 2) {
            this.engine.audit('deposit_approval_1of2', admin.username, `@${d.username} ${d.amount} UGX \u2014 awaiting a second admin`);
            this.engine.save();
            return this.ok({ deposit: d, awaitingSecondAdmin: true });
          }
        }
        d.status = approve ? 'approved' : 'rejected';
        d.reviewedAt = now();
        if (approve) {
          const u = s.users[d.userId];
          if (u) {
            const netName = d.method === 'crypto' ? ((ASSETS[d.asset] || {}).network || d.asset) : d.network;
            u.balance = round(u.balance + d.amount, 2);
            if (!u.firstDepositAt) u.firstDepositAt = now();
            this.engine.logTx(u, 'deposit', d.amount, `Deposit approved (${netName} tx ${d.txId})`);
            this.engine.notifyUser(u, `AGROTRADE: deposit of ${d.amount.toFixed(0)} UGX confirmed. Balance is now ${u.balance.toFixed(0)} UGX.`);
          }
        }
        this.engine.audit(approve ? 'deposit_approve' : 'deposit_reject', admin.username, `@${d.username} ${d.amount} UGX`);
        this.engine.save();
        return this.ok({ deposit: d });
      }

      if (method === 'GET' && path === '/api/admin/withdrawals') {
        return this.ok({ withdrawals: s.withdrawals.slice(0, 100), treasuryBalance: s.treasury.balanceUgx });
      }

      if (method === 'POST' && seg[2] === 'withdrawals' && seg[4] === 'autopay') {
        const totpErr = this.checkAdminTotp(admin, body.totp);
        if (totpErr) return this.bad(totpErr, 401);
        const r = await this.engine.autoPayCryptoWithdrawal(admin, seg[3]);
        return r.error ? this.bad(r.error) : this.ok(r);
      }

      if (method === 'POST' && seg[2] === 'withdrawals' && seg[4] === 'review') {
        const w = s.withdrawals.find((x) => x.id === seg[3]);
        if (!w || w.status !== 'pending') return this.bad('Withdrawal not found or already processed');
        if (s.moneyFlags && s.moneyFlags.withdrawalsPaused && body.approve === true) {
          return this.bad('Withdrawals are paused by the operator \u2014 resume them before approving');
        }
        const totpErr = this.checkAdminTotp(admin, body.totp);
        if (totpErr) return this.bad(totpErr, 401);
        const approve = body.approve === true;
        if (approve && w.method === 'crypto' && body.txId) {
          w.txId = String(body.txId).trim().slice(0, 120);
          try { w.explorer = require('./chaincheck').ASSETS[w.asset].explorer(w.txId); } catch (e) { /* leave without link */ }
        }
        if (w.payout && (w.payout.state === 'signed' || w.payout.state === 'sent')) {
          return this.bad('A wallet payout is in flight for this withdrawal \u2014 it settles automatically when the chain confirms it');
        }
        const settled = this.engine.settleWithdrawal(w, approve, admin.username);
        if (settled.error) return this.bad(settled.error);
        return this.ok({ withdrawal: w });
      }
    }

    return { status: 404, json: { error: 'Not found' } };
  }

  requireUser(req) {
    return this.userFromToken(req);
  }

  ok(json) {
    return { status: 200, json };
  }

  bad(error, status = 400) {
    return { status, json: { error } };
  }
}

module.exports = { Api, publicUser };
