// Unit tests for B4 account security: password strength + breach screening,
// new-device sign-in alerts, SMS phone verification and the change-password
// flow (which arms the 24h withdrawal hold). Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const require = createRequire(import.meta.url);
const { Engine } = require('../src/engine.js');
const { Api } = require('../src/api.js');
const { passwordProblemSync, passwordProblem, hashPassword, verifyPassword } = require('../src/auth.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  return e;
}

function makeUser(e, id, { demo = false, password = 'Plough-Market-77x' } = {}) {
  const u = { id, username: id, role: 'user', balance: 1_000_000, positions: [], txs: [], passwordSalt: 's', passwordHash: 'h', createdAt: Date.now() };
  if (demo) u.demo = true;
  e.state.users[u.id] = u;
  return u;
}

function mockReq(headers = {}) {
  return { url: new URL('http://x/api/x'), method: 'POST', socket: { remoteAddress: '10.0.0.1' }, headers: { 'user-agent': 'TestAgent/1.0', ...headers } };
}

test('weak and common passwords are rejected locally', () => {
  assert.match(passwordProblemSync('password123'), /too common/);
  assert.match(passwordProblemSync('Password1'), /too common/); // case-insensitive blocklist
  assert.match(passwordProblemSync('12345678'), /too common/);
  assert.match(passwordProblemSync('short1'), /at least 8/);
  assert.match(passwordProblemSync('joseph1234', { username: 'joseph' }), /must not contain your username/);
  assert.match(passwordProblemSync('abcdefgh'), /mix letters and numbers/);
  assert.equal(passwordProblemSync('Strong-Pass-77x'), null);
  assert.equal(passwordProblemSync('Plough-Market-77x'), null); // smoke fixture passes the local checks
  // 'harvest1234' passes the local checks but IS a breached password — the async
  // HIBP screening (tested above) is what catches it, which is why the smoke now
  // uses 'Plough-Market-77x'.
});

test('breached passwords are caught via the k-anonymity range API, and failures fail open', async () => {
  const origFetch = globalThis.fetch;
  try {
    // the stub answers with the suffix of the exact password under test, like the real range API
    const sha1 = createHash('sha1').update('Breach-Test-99').digest('hex').toUpperCase();
    globalThis.fetch = async (url) => {
      const prefix = String(url).split('/').pop();
      if (prefix !== sha1.slice(0, 5)) throw new Error('unexpected range prefix');
      return { ok: true, text: async () => `${sha1.slice(5)}:999\n` };
    };
    const breached = await passwordProblem('Breach-Test-99');
    assert.match(breached, /data breaches/);

    globalThis.fetch = async () => { throw new Error('network down'); };
    const failOpen = await passwordProblem('Clean-Pass-77x');
    assert.equal(failOpen, null, 'a HIBP outage must never block a strong password');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('new devices trigger a sign-in alert once, known devices stay silent, demo accounts never alert', () => {
  const e = makeEngine();
  const u = makeUser(e, 'alice');
  e.recordSession('tok1', 'alice', 'Mozilla/5.0 TestBrowser', '1.2.3.4');
  const first = e.state.notifications.filter((n) => n.userId === 'alice');
  assert.equal(first.length, 1);
  assert.match(first[0].message, /new device signed in/);
  assert.ok(e.state.auditLog.some((a) => a.action === 'signin_new_device'));

  e.recordSession('tok2', 'alice', 'Mozilla/5.0 TestBrowser', '1.2.3.4');
  assert.equal(e.state.notifications.filter((n) => n.userId === 'alice').length, 1, 'same device+IP must not re-alert');

  e.recordSession('tok3', 'alice', 'Mozilla/5.0 TestBrowser', '5.6.7.8');
  assert.equal(e.state.notifications.filter((n) => n.userId === 'alice').length, 2, 'a new IP is a new device');

  const d = makeUser(e, 'demo1', { demo: true });
  e.recordSession('tok4', 'demo1', 'Mozilla/5.0 Demo', '9.9.9.9');
  assert.equal(e.state.notifications.filter((n) => n.userId === 'demo1').length, 0, 'demo accounts are silent');
  assert.ok(!d.knownDevices);
});

test('phone verification: code rides SMS, wrong codes rejected, right code verifies, changing phone un-verifies', () => {
  const e = makeEngine();
  const u = makeUser(e, 'bob');
  assert.equal(e.setPhone(u, '256771234567').ok, true);

  assert.equal(e.requestPhoneVerify(u).ok, true);
  const code = u.phoneVerify.code;
  assert.match(code, /^\d{6}$/);
  const sent = e.state.notifications.filter((n) => n.userId === 'bob' && n.message.includes(code));
  assert.equal(sent.length, 1, 'the code is delivered through the notification/SMS channel');

  assert.match(e.verifyPhone(u, '000000').error, /Incorrect code/);
  assert.equal(u.phoneVerified, false, 'saving a phone starts unverified');
  assert.equal(e.verifyPhone(u, ` ${code} `).ok, true, 'trailing whitespace is tolerated');
  assert.equal(u.phoneVerified, true);
  assert.ok(e.state.auditLog.some((a) => a.action === 'phone_verified'));

  e.setPhone(u, '256779999999');
  assert.equal(u.phoneVerified, false, 'changing the phone resets verification');
  assert.equal(u.phoneVerify, undefined);
});

test('change password: wrong current rejected, success re-hashes, signs out other devices and arms the 24h withdrawal hold', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const u = makeUser(e, 'carol');
  u.passwordSalt = 'salt123';
  u.passwordHash = await hashPassword('OldPass-11', u.passwordSalt);

  const token = api.issueToken(u, mockReq());
  const token2 = api.issueToken(u, mockReq({ 'user-agent': 'Other/2.0' }));
  assert.ok(token && token2);

  const req = mockReq({ authorization: `Bearer ${token}` });

  let r = await api.route(mockReq({ authorization: `Bearer ${token}` }), 'POST', '/api/auth/password', { currentPassword: 'wrong', newPassword: 'NewPass-22', confirmPassword: 'NewPass-22' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /current password is incorrect/);

  r = await api.route(req, 'POST', '/api/auth/password', { currentPassword: 'OldPass-11', newPassword: 'password123', confirmPassword: 'password123' });
  assert.equal(r.status, 400, 'breached/common new password is refused');

  r = await api.route(req, 'POST', '/api/auth/password', { currentPassword: 'OldPass-11', newPassword: 'NewPass-22', confirmPassword: 'Different-99' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /do not match/);

  r = await api.route(req, 'POST', '/api/auth/password', { currentPassword: 'OldPass-11', newPassword: 'NewPass-22', confirmPassword: 'NewPass-22' });
  assert.equal(r.status, 200);
  assert.ok(await verifyPassword('NewPass-22', u.passwordSalt, u.passwordHash), 'new password verifies');
  assert.ok(u.credentialsChangedAt, 'the hold hook is armed');

  const s = e.state.sessions || {};
  const { createHash } = await import('node:crypto');
  const h = (t) => createHash('sha256').update(String(t)).digest('hex');
  const liveTokens = Object.keys(e.state.tokens || {}).filter((k) => e.state.tokens[k].userId === 'carol');
  assert.equal(liveTokens.length, 1, 'only the current device survives');
  assert.equal(liveTokens[0], h(token), 'the current device keeps its session');
  assert.ok(e.state.auditLog.some((a) => a.action === 'password_changed'));
  assert.ok(e.state.notifications.some((n) => n.userId === 'carol' && /password was changed/.test(n.message)));

  // the 24h withdrawal hold now applies to carol (hook from the admin-hardening round)
  e.state.moneyFlags = { depositsPaused: false, withdrawalsPaused: false };
  e.state.treasury = e.state.treasury || { balanceUgx: 100_000_000 };
  e.state.cryptoWallets = e.state.cryptoWallets || {};
  const wd = e.requestCryptoWithdrawal(e.state.users.carol, { method: 'crypto', asset: 'USDT-BEP20', address: '0x' + 'a'.repeat(40), amountUsd: 1 });
  assert.match(wd.error, /withdrawals unlock 24 hours/, 'credential change arms the withdrawal hold');
});

test('registration refuses breached-style weak passwords', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const req = mockReq();
  const r = await api.route(req, 'POST', '/api/auth/register', { username: 'newbie1', email: 'newbie1@example.com', password: 'agrotrade', country: 'UG', tz: 'Africa/Kampala' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /too common/);
});

test('applyState keeps modern states (password, phrase, demo users) and only discards true PIN-era users', () => {
  const e = makeEngine();
  const parked = [];
  e.quarantineState = (raw, reason) => parked.push({ raw, reason });

  const modern = JSON.parse(JSON.stringify(new Engine().state));
  modern.users = {
    pw: { id: 'pw', username: 'pw', role: 'user', passwordHash: 'h', passwordSalt: 's', demo: false },
    ph: { id: 'ph', username: 'ph', role: 'admin', phraseHashes: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], salt: 's' },
    dm: { id: 'dm', username: 'demo_dm', role: 'user', demo: true, demoPassHash: 'h' },
  };
  e.applyState(modern);
  assert.equal(e.state.users.pw.username, 'pw', 'password accounts keep the state alive');
  assert.equal(parked.length, 0, 'nothing parked for a modern state');

  const pinEra = { users: { old: { id: 'old', username: 'old', role: 'user', pinHash: 'h' } }, markets: {}, commodities: {} };
  e.applyState(pinEra);
  assert.equal(parked.length, 1, 'the discarded PIN-era state is parked, not silently dropped');
  assert.equal(parked[0].reason, 'old PIN auth format');
  assert.equal(parked[0].raw.users.old.pinHash, 'h');
});

test('password reset via the 12-word phrase: challenge, reset, old password dies, new works', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const reg = await api.route(mockReq(), 'POST', '/api/auth/register', { username: 'resette', email: 'resette@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  assert.equal(reg.status, 200);
  const phrase = reg.json.phrase;

  const f1 = await api.route(mockReq(), 'POST', '/api/auth/forgot-password', { username: 'resette' });
  assert.equal(f1.status, 200);
  assert.ok(f1.json.challengeId);
  const words = f1.json.positions.map((p) => phrase[p - 1]);

  const wrongWords = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'resette', challengeId: f1.json.challengeId, words: words.map((w) => (w === 'zebra' ? 'oak' : 'zebra')), newPassword: 'Fresh-Plough-88z', confirmPassword: 'Fresh-Plough-88z' });
  assert.equal(wrongWords.status, 401, 'wrong phrase words are rejected');

  const ok = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'resette', challengeId: f1.json.challengeId, words, newPassword: 'Fresh-Plough-88z', confirmPassword: 'Fresh-Plough-88z' });
  assert.equal(ok.status, 200);

  const oldLogin = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'resette@example.com', password: 'Plough-Market-77x' });
  assert.equal(oldLogin.status, 401, 'the old password no longer works');
  const newLogin = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'resette@example.com', password: 'Fresh-Plough-88z' });
  assert.equal(newLogin.status, 200, 'the new password logs in');

  const reused = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'resette', challengeId: f1.json.challengeId, words, newPassword: 'Another-Plough-99', confirmPassword: 'Another-Plough-99' });
  assert.equal(reused.status, 401, 'a used challenge can never be replayed');

  const f2 = await api.route(mockReq(), 'POST', '/api/auth/forgot-password', { username: 'resette' });
  const wrongUser = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'someoneelse', challengeId: f2.json.challengeId, words: f2.json.positions.map((p) => phrase[p - 1]), newPassword: 'Another-Plough-99', confirmPassword: 'Another-Plough-99' });
  assert.equal(wrongUser.status, 401, 'the nickname must match the challenged account');

  const audit = e.state.auditLog.filter((a) => a.action === 'password_reset_via_phrase');
  assert.equal(audit.length, 1, 'the reset is audited once');
});

test('forgot password accepts the email, not just the username', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const reg = await api.route(mockReq(), 'POST', '/api/auth/register', { username: 'mailuser', email: 'mailuser@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  assert.equal(reg.status, 200);
  const phrase = reg.json.phrase;

  const f1 = await api.route(mockReq(), 'POST', '/api/auth/forgot-password', { username: 'mailuser@example.com' });
  assert.equal(f1.status, 200, 'email works as the handle in step 1');
  const words = f1.json.positions.map((p) => phrase[p - 1]);
  const ok = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'mailuser@example.com', challengeId: f1.json.challengeId, words, newPassword: 'Fresh-Plough-88z', confirmPassword: 'Fresh-Plough-88z' });
  assert.equal(ok.status, 200, 'the same email works in step 2');
  const login = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'mailuser@example.com', password: 'Fresh-Plough-88z' });
  assert.equal(login.status, 200);
});

test('legacy phrase-only accounts can set a password via forgot password', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const { hashPhrase } = require('../src/auth.js');
  const salt = 'legacy-salt';
  const phrase = ['able', 'acid', 'acorn', 'actor', 'adapt', 'agent', 'album', 'alert', 'alien', 'alley', 'amber', 'anchor'];
  const legacy = { id: 'usr_legacy', username: 'oldtimer', email: 'old@example.com', role: 'user', salt, phraseHashes: await hashPhrase(phrase, salt), balance: 0, positions: [], txs: [] };
  e.state.users[legacy.id] = legacy;

  const f1 = await api.route(mockReq(), 'POST', '/api/auth/forgot-password', { username: 'oldtimer' });
  assert.equal(f1.status, 200, 'phrase-only accounts are not blocked as demo');
  const words = f1.json.positions.map((p) => phrase[p - 1]);
  const ok = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'oldtimer', challengeId: f1.json.challengeId, words, newPassword: 'Brand-New-Pass-1', confirmPassword: 'Brand-New-Pass-1' });
  assert.equal(ok.status, 200, 'a password is set from the phrase');
  const login = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'oldtimer', password: 'Brand-New-Pass-1' });
  assert.equal(login.status, 200, 'the account now logs in with the new password');
});

test('forgot password falls back to the Main wallet when activeWalletId is missing', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const reg = await api.route(mockReq(), 'POST', '/api/auth/register', { username: 'walletless', email: 'wl@example.com', password: 'Plough-Market-77x', country: 'UG', tz: 'Africa/Kampala' });
  assert.equal(reg.status, 200);
  const phrase = reg.json.phrase;
  const u = Object.values(e.state.users).find((x) => x.username === 'walletless');
  u.activeWalletId = 'wl_gone';

  const f1 = await api.route(mockReq(), 'POST', '/api/auth/forgot-password', { username: 'walletless' });
  assert.equal(f1.status, 200);
  const words = f1.json.positions.map((p) => phrase[p - 1]);
  const ok = await api.route(mockReq(), 'POST', '/api/auth/reset-password', { username: 'walletless', challengeId: f1.json.challengeId, words, newPassword: 'Fresh-Plough-88z', confirmPassword: 'Fresh-Plough-88z' });
  assert.equal(ok.status, 200, 'wl_main phrase is used when activeWalletId points nowhere');
});

test('login survives user records without a positions array (no 500 from publicUser)', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const u = { id: 'usr_old', username: 'oldfields', email: 'oldfields@example.com', role: 'user', balance: 5000, passwordSalt: 's', passwordHash: 'h' };
  e.state.users[u.id] = u;   // no positions, no txs — a pre-hardening record
  const login = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'oldfields@example.com', password: 'whatever' });
  assert.equal(login.status, 401, 'wrong password still fails cleanly');
  u.passwordHash = 'h'; // correct-hash path below via a known hash instead:
  const { hashPassword } = require('../src/auth.js');
  u.passwordSalt = 'salt1';
  u.passwordHash = await hashPassword('Plough-Market-77x', 'salt1');
  const ok = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 'oldfields@example.com', password: 'Plough-Market-77x' });
  assert.equal(ok.status, 200, 'login succeeds and publicUser does not throw');
  assert.equal(ok.json.user.positions.length, 0);
});

test('suspended accounts are blocked from password login', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const u = { id: 'usr_s', username: 'suspenda', email: 's@example.com', role: 'user', balance: 1000, positions: [], txs: [], createdAt: Date.now() };
  u.passwordSalt = 'salt_s';
  u.passwordHash = await hashPassword('Plough-Market-77x', 'salt_s');
  e.state.users[u.id] = u;
  const ok = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 's@example.com', password: 'Plough-Market-77x' });
  assert.equal(ok.status, 200);
  u.suspended = true;
  const blocked = await api.route(mockReq(), 'POST', '/api/auth/login', { email: 's@example.com', password: 'Plough-Market-77x' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.json.error, /[Ss]uspended/);
});

test('admin users/manage: suspend, unsuspend, signout, role — audit-logged, admin accounts protected', async () => {
  const e = makeEngine();
  const api = new Api(e);
  const admin = { id: 'adm_1', username: 'operator', role: 'admin', balance: 0, positions: [], txs: [], createdAt: Date.now() };
  e.state.users[admin.id] = admin;
  const target = { id: 'usr_t', username: 'tradeguy', role: 'user', balance: 500, positions: [], txs: [], createdAt: Date.now() };
  e.state.users[target.id] = target;
  const atok = api.issueToken(admin, mockReq());
  const auth = { authorization: `Bearer ${atok}` };
  api.issueToken(target, mockReq());
  api.issueToken(target, mockReq({ 'user-agent': 'Phone/2.0' }));
  const sessionsBefore = Object.keys(e.state.sessions || {}).length;

  const forbidden = await api.route(mockReq({ 'user-agent': 'Phone/2.0' }), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'suspend', reason: 'x' });
  assert.equal(forbidden.status, 403, 'non-admins cannot call user management');

  const sup = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'suspend', reason: 'fraud review' });
  assert.equal(sup.status, 200);
  assert.equal(target.suspended, true);
  assert.ok((e.state.auditLog || []).some((a) => a.action === 'user_suspended' && String(a.details).includes('tradeguy') && a.details.includes('fraud review')));

  const so = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'signout', reason: 'security' });
  assert.equal(so.status, 200);
  const sessionsAfter = Object.keys(e.state.sessions || {}).filter((k) => e.state.sessions[k].userId === 'usr_t').length;
  assert.equal(sessionsAfter, 0, 'all target sessions revoked');
  assert.ok(sessionsBefore >= 2);
  assert.ok(
    (e.state.auditLog || []).some((a) => a.action === 'user_sessions_revoked' && /\(\d+ session\(s\)\)/.test(String(a.details))),
    'audit records a numeric session count, not [object Object]'
  );

  const role = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'role', role: 'support', reason: 'kyc helper' });
  assert.equal(role.status, 200);
  assert.equal(target.role, 'support');
  const badRole = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'role', role: 'admin' });
  assert.equal(badRole.status, 400, 'admin role cannot be granted through the API');

  const unsup = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'tradeguy', action: 'unsuspend', reason: 'cleared' });
  assert.equal(unsup.status, 200);
  assert.equal(target.suspended, false);

  const onAdmin = await api.route(mockReq(auth), 'POST', '/api/admin/users/manage', { username: 'operator', action: 'suspend', reason: 'x' });
  assert.equal(onAdmin.status, 400, 'admin accounts cannot be managed here');
});

test('account lockouts survive an app restart (persisted to state)', () => {
  const e = makeEngine();
  const api1 = new Api(e);
  const ip = api1.ip(mockReq());
  for (let i = 0; i < 6; i++) api1.recordAuthFailure('bruteforce', ip);   // threshold is 5
  assert.ok(api1.lockedUntil('bruteforce', ip) > Date.now(), 'locked in memory');
  assert.ok(e.state.authLocks[api1.lockKey('bruteforce', ip)], 'lock persisted to state');

  const api2 = new Api(e);   // simulates a fresh container after a redeploy
  assert.ok(api2.lockedUntil('bruteforce', ip) > Date.now(), 'lockout survives restart');

  api2.recordAuthSuccess('bruteforce', ip);
  assert.equal(api2.lockedUntil('bruteforce', ip), 0, 'successful auth clears the lock');
  assert.ok(!e.state.authLocks[api1.lockKey('bruteforce', ip)], 'persisted lock removed');
});

test('admin tokens are bound to device; IP changes do NOT log the admin out', () => {
  const e = makeEngine();
  const api = new Api(e);
  const admin = { id: 'adm_b', username: 'boundop', role: 'admin', balance: 0, positions: [], txs: [], createdAt: Date.now() };
  e.state.users[admin.id] = admin;
  const tok = api.issueToken(admin, mockReq({ 'user-agent': 'OperatorChrome/1.0' }));
  const auth = { authorization: `Bearer ${tok}` };

  assert.equal(api.userFromToken(mockReq({ ...auth, 'user-agent': 'OperatorChrome/1.0' })), admin, 'same device + IP works');

  const rotated = api.userFromToken(mockReq({ ...auth, 'user-agent': 'OperatorChrome/1.0', 'x-forwarded-for': '41.210.140.9, 10.1.2.3' }));
  assert.equal(rotated, admin, 'a rotating IP must not revoke the token');

  const stolen = api.userFromToken(mockReq({ ...auth, 'user-agent': 'AttackerBot/9.9' }));
  assert.equal(stolen, null, 'different device revokes the token');

  const again = api.userFromToken(mockReq({ ...auth, 'user-agent': 'OperatorChrome/1.0' }));
  assert.equal(again, null, 'the token no longer works for anyone');

  assert.ok((e.state.auditLog || []).some((a) => a.action === 'admin_session_env_changed' && a.actor === 'boundop'), 'revocation is audit-logged');
});
