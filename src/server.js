'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Engine } = require('./engine');
const { Api } = require('./api');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// One build id for the whole client, derived from the served file contents:
// index.html (script tag + build marker) and sw.js (cache name) get it injected
// at serve time, so the page, the worker and the About screen always agree.
const BUILD_SOURCES = ['/index.html', '/app.js', '/styles.css', '/sw.js', '/qrcode.js'];
const BUILD = (() => {
  const h = crypto.createHash('sha256');
  for (const f of BUILD_SOURCES) h.update(fs.readFileSync(path.join(PUBLIC_DIR, f)));
  return h.digest('hex').slice(0, 8);
})();

function injectBuild(text) {
  return String(text).split('__BUILD__').join(BUILD);
}

const engine = new Engine();

const api = new Api(engine);

function applySecurityHeaders(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  // HSTS only makes sense when the request actually arrived over TLS (Render
  // and other proxies tell us via x-forwarded-proto).
  if (req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

function send(res, status, json) {
  const data = JSON.stringify(json);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  if (pathname === '/GUIDE.md' || pathname === '/TERMS.md' || pathname === '/README.md') {
    const rootDoc = path.join(__dirname, '..', pathname.slice(1));
    fs.readFile(rootDoc, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  let file = pathname === '/' ? '/index.html' : pathname;
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      // SPA fallback for unknown non-API paths
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, index) => {
        if (err2) {
          res.writeHead(404);
          return res.end('Not found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(injectBuild(index));
      });
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const isIndex = file === '/index.html';
    const isSw = file === '/sw.js';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(isIndex || isSw ? injectBuild(data) : data);
  });
}

// Live market stream (Server-Sent Events). Public, read-only market data:
// prices are public, and authenticated data keeps flowing through the normal
// fetch API (EventSource cannot send an Authorization header).
function marketTickPayload() {
  const s = engine.state;
  return {
    ts: Date.now(),
    paused: !!s.paused,
    marketHours: engine.marketHoursState(),
    markets: Object.values(s.markets).map((m) => {
      const price = engine.midUgx(m);
      const change24h = m.dayOpenUgx ? ((price - m.dayOpenUgx) / m.dayOpenUgx) * 100 : 0;
      const shock = engine.freshShock(m);
      const halfSpread = ((m.effectiveSpreadBps || m.spreadBps) / 10_000) / 2;
      return {
        id: m.id,
        priceUgx: Math.round(price * 100) / 100,
        change24h: Math.round(change24h * 100) / 100,
        spreadBps: m.effectiveSpreadBps,
        bidUgx: Math.round(price * (1 - halfSpread) * 100) / 100,
        askUgx: Math.round(price * (1 + halfSpread) * 100) / 100,
        dayHighUgx: Math.round((m.dayHighUgx ?? price) * 100) / 100,
        dayLowUgx: Math.round((m.dayLowUgx ?? price) * 100) / 100,
        volume24h: Math.round(m.volumeUgx24h),
        shock: shock ? { pct: shock.pct } : null,
        spark: (m.tickHistory || []).slice(-40).map((p) => p.p),
      };
    }),
  };
}

// Per-IP cap on open SSE streams: blocks file-descriptor exhaustion from a
// single address hammering /api/stream. When the cap is hit the OLDEST stream
// for that IP is closed, so a fresh page always wins over abandoned tabs.
const SSE_PER_IP = Math.min(20, Math.max(2, Number(process.env.AGRO_SSE_PER_IP) || 6));
const sseByIp = new Map();

function handleStream(req, res) {
  const ip = api.ip(req);
  let set = sseByIp.get(ip);
  if (!set) { set = new Set(); sseByIp.set(ip, set); }
  while (set.size >= SSE_PER_IP) {
    const oldest = set.values().next().value;
    set.delete(oldest);
    try { oldest.end(); } catch (_) { /* already gone */ }
  }
  set.add(res);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  const sendTick = () => {
    try {
      res.write(`data: ${JSON.stringify(marketTickPayload())}\n\n`);
    } catch (_) { /* client gone */ }
  };
  sendTick();
  const tick = setInterval(sendTick, 2000);
  const beat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (_) { /* client gone */ }
  }, 15000);
  req.on('close', () => {
    clearInterval(tick);
    clearInterval(beat);
    set.delete(res);
    if (!set.size) sseByIp.delete(ip);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  req.url = url;
  applySecurityHeaders(req, res);

  if (url.pathname === '/health') {
    return send(res, 200, { ok: true }); // deliberately minimal: nothing about storage or state
  }

  if (url.pathname === '/api/stream') {
    return handleStream(req, res);
  }

  if (url.pathname.startsWith('/api/')) {
    let body = {};
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      try {
        body = await readBody(req);
      } catch (e) {
        return send(res, e.message === 'Body too large' ? 413 : 400, { error: e.message });
      }
    }
    const result = await api.handle(req, res, body);
    if (result === null) return send(res, 404, { error: 'Not found' });
    return send(res, result.status, result.json);
  }

  serveStatic(req, res, url.pathname);
});

// Boot: load the state (database when DATABASE_URL is set, otherwise the local
// file) BEFORE opening the port, so no request is served against an empty market.
(async () => {
  try {
    await engine.start();
    await seedAdmin();
    server.listen(PORT, () => {
      console.log(`AGROTRADE running on http://localhost:${PORT}`);
      console.log(`Storage: ${engine.storage === 'postgres' ? 'database (DATABASE_URL)' : 'local state file'}`);
      // Configuration report: say plainly what is NOT configured, so a missing
      // secret is noticed at deploy time rather than by a user.
      for (const [asset, key] of [['USDT-BEP20', 'AGRO_DEPOSIT_ADDRESS_BEP20'], ['USDT-XLAYER', 'AGRO_DEPOSIT_ADDRESS_XLAYER'], ['USDT-SOL', 'AGRO_DEPOSIT_ADDRESS_SOL']]) {
        if (!process.env[key] && !(engine.state.cryptoWallets || {})[asset]) console.warn(`[config] ${asset} deposits are unavailable: set ${key}`);
      }
      const nw = engine.nativeWallet;
      if (nw) {
        console.log(`[wallet] native wallets: deposits ${nw.depositsEnabled ? 'ON (per-user addresses)' : 'off (set AGRO_EVM_XPUB)'}, payouts ${nw.payoutsEnabled ? `ON from hot wallet ${nw.hotAddress}` : 'off (set AGRO_HOT_EVM_KEY)'}`);
        if (nw.payoutsEnabled) console.log(`[wallet] payout limits: $${engine.walletLimits().perTxUsd} per payout, $${engine.walletLimits().dailyUsd} per day`);
      } else console.log('[wallet] native wallets are off (AGRO_EVM_XPUB / AGRO_HOT_EVM_KEY not set)');
      if (!process.env.AGRO_BACKUP_KEY) console.warn('[config] AGRO_BACKUP_KEY not set: backups are stored unencrypted');
      if (!process.env.AGRO_AUDIT_WEBHOOK && !process.env.AGRO_AUDIT_FILE) console.warn('[config] no off-box audit sink: set AGRO_AUDIT_WEBHOOK (HTTPS) or ship the platform log to an external drain');
      if (process.env.TRUST_PROXY !== '1') console.warn('[config] TRUST_PROXY is not 1: behind Render, client IPs and rate limits will be wrong');
    });
  } catch (e) {
    console.error(`[boot] ${e.message}`);
    process.exit(1);
  }
})();

// Seed the admin account if missing. The password is a 12-word phrase.
// It is NEVER written to the log (host log history would keep it forever):
// supply AGRO_ADMIN_PHRASE to control it, otherwise it is generated once and
// written to a 0600 file under data/ that the operator must move somewhere safe.
async function seedAdmin() {
  const crypto = require('crypto');
  const { generatePhrase, hashPhrase, PHRASE_LENGTH } = require('./auth');
  const s = engine.state;
  if (!Object.values(s.users).some((u) => u.role === 'admin')) {
    const envPhrase = (process.env.AGRO_ADMIN_PHRASE || '').trim().split(/\s+/).filter(Boolean);
    const fromEnv = envPhrase.length >= PHRASE_LENGTH;
    let phrase = null;
    if (fromEnv) {
      phrase = envPhrase.slice(0, PHRASE_LENGTH).map((w) => w.toLowerCase());
    } else {
      phrase = generatePhrase();
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
    s.users[id] = {
      id,
      username: 'admin',
      role: 'admin',
      salt,
      phraseHashes: await hashPhrase(phrase, salt),
      balance: 0,
      positions: [],
      pendingOrders: [],
      liquidity: {},
      txs: [],
      createdAt: Date.now(),
    };
    engine.save();
    if (fromEnv) {
      console.log('=== ADMIN ACCOUNT CREATED ===');
      console.log('Username: admin');
      console.log('Phrase: taken from AGRO_ADMIN_PHRASE (not logged).');
      console.log('=============================');
    } else {
      const fs = require('fs');
      const file = path.join(__dirname, '..', 'data', `admin-phrase-${Date.now()}.txt`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `AGROTRADE admin recovery phrase (username: admin)\nShown only here, never in the logs. MOVE THIS FILE somewhere safe and delete it from the server.\n\n${phrase.join(' ')}\n`, { mode: 0o600 });
      console.log('=== ADMIN ACCOUNT CREATED ===');
      console.log('Username: admin');
      console.log(`Recovery phrase written to ${file} (permissions 600) - it is NOT in the logs.`);
      console.log('Move it somewhere safe, then delete the file. Next time set AGRO_ADMIN_PHRASE instead.');
      console.log('=============================');
    }
  } else if ((process.env.AGRO_ADMIN_PHRASE || '').trim()) {
    // Operator recovery path: when AGRO_ADMIN_PHRASE is set, keep the admin
    // account's phrase in sync with it. This lets an operator who lost the
    // original phrase regain access by setting the env var and restarting,
    // without touching the database by hand. Requires Render/env access,
    // which is the same bar as every other admin capability.
    const envPhrase = process.env.AGRO_ADMIN_PHRASE.trim().split(/\s+/).filter(Boolean);
    if (envPhrase.length >= PHRASE_LENGTH) {
      const phrase = envPhrase.slice(0, PHRASE_LENGTH).map((w) => w.toLowerCase());
      const admin = Object.values(s.users).find((u) => u.role === 'admin');
      if (admin && Array.isArray(admin.phraseHashes)) {
        const { verifyWord } = require('./auth');
        const matches = admin.phraseHashes.length === phrase.length
          && (await (async () => {
            for (let i = 0; i < phrase.length; i++) {
              if (!(await verifyWord(phrase[i], admin.salt, i, admin.phraseHashes[i]))) return false;
            }
            return true;
          })());
        if (!matches) {
          admin.salt = crypto.randomBytes(16).toString('hex');
          admin.phraseHashes = await hashPhrase(phrase, admin.salt);
          engine.save();
          console.log('=== ADMIN PHRASE UPDATED ===');
          console.log('Admin phrase re-synced from AGRO_ADMIN_PHRASE (never logged).');
          console.log('============================');
        }
      }
    }
  }
}

function shutdown() {
  engine.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
