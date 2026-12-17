// Unit tests for multi-room community chat and the upgraded support workflow:
// seeded rooms, legacy flat-chat migration, staff-room access, reactions,
// reports, pins, moderation, and the ticket number/category/priority/status/
// assignment workflow. Run with: npm test

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Engine, COMMUNITY_ROOMS, ROOM_MSG_CAP, ROOM_PIN_CAP } = require('../src/engine.js');
const { Api } = require('../src/api.js');

function makeEngine() {
  const e = new Engine();
  e.state.marketHours.force = 'open';
  e.save = () => {};
  return e;
}

function makeApi(e) {
  const api = new Api(e);
  const mk = (headers = {}) => ({ url: new URL('http://x/api/x'), method: 'POST', socket: { remoteAddress: '10.0.0.1' }, headers: { 'user-agent': 'TestAgent/1.0', ...headers } });
  const addUser = (id, role = 'user', demo = false) => {
    const u = { id, username: id, role, balance: role === 'user' ? 1_000_000 : 0, positions: [], txs: [], passwordSalt: 's', passwordHash: 'h', createdAt: Date.now() };
    if (demo) { u.demo = true; u.demoPassHash = 'd'; }
    e.state.users[u.id] = u;
    return u;
  };
  const tokenFor = (u) => api.issueToken(u, mk());
  return { api, mk, addUser, tokenFor };
}

test('the engine seeds the curated rooms and migrates the legacy flat chat into #global', () => {
  const e = makeEngine();
  const ids = Object.keys(e.state.rooms);
  assert.deepEqual(ids, COMMUNITY_ROOMS.map((r) => r.id));
  assert.ok(ids.includes('global') && ids.includes('staff'));
  assert.ok(!ids.includes('reports'));

  const e2 = makeEngine();
  e2.state.rooms = null;
  e2.state.community = [
    { id: 'msg_new', userId: 'b', username: 'bob', text: 'newest', t: 2 },
    { id: 'msg_old', userId: 'a', username: 'alice', text: 'oldest', t: 1 },
  ];
  e2.initRooms();
  const g = e2.state.rooms.global.messages;
  assert.equal(g.length, 2);
  assert.equal(g[0].id, 'msg_new', 'storage stays newest-first like the flat room');
  assert.equal(typeof g[0].reactions, 'object');
  assert.deepEqual(g[0].replyTo, null);
  assert.equal(e2.state.community.length, 0, 'the legacy list is emptied so the state does not carry it forever');
  assert.ok(e2.state.rooms.staff, 'the private staff room always exists');
});

test('room access: everyone can read public rooms, only admins and support can enter the staff room', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const agent = addUser('agent', 'support');
  addUser('admin1', 'admin');
  const tUser = tokenFor(alice);
  const tAgent = tokenFor(agent);

  const list = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'GET', '/api/rooms', {});
  assert.equal(list.status, 200);
  assert.equal(list.json.rooms.length, COMMUNITY_ROOMS.length - 1, 'users never see the staff room in their list');
  assert.equal(list.json.staff, false);

  const denied = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'GET', '/api/rooms/staff', {});
  assert.equal(denied.status, 403);

  const staffList = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'GET', '/api/rooms', {});
  assert.equal(staffList.json.rooms.length, COMMUNITY_ROOMS.length, 'support sees the staff room');
  const staffRoom = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'GET', '/api/rooms/staff', {});
  assert.equal(staffRoom.status, 200);
  assert.equal(staffRoom.json.room.name, 'Staff room');
});

test('posting, replying and reacting; demo accounts are read-only', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const demo = addUser('demodemo', 'user', true);
  const tUser = tokenFor(alice);
  const tDemo = tokenFor(demo);
  const auth = { authorization: `Bearer ${tUser}` };

  const posted = await api.route(mk(auth), 'POST', '/api/rooms/global/messages', { text: 'hello room' });
  assert.equal(posted.status, 200);
  const mid = posted.json.message.id;

  const reply = await api.route(mk(auth), 'POST', '/api/rooms/global/messages', { text: 'a reply', replyTo: mid });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.message.replyTo.username, 'alice');

  const badReply = await api.route(mk(auth), 'POST', '/api/rooms/global/messages', { text: 'x', replyTo: 'msg_missing' });
  assert.match(badReply.json.error, /no longer in the room/);

  const on = await api.route(mk(auth), 'POST', `/api/rooms/global/messages/${mid}/react`, { emoji: '👍' });
  assert.deepEqual(on.json.reactions['👍'], ['alice']);
  const off = await api.route(mk(auth), 'POST', `/api/rooms/global/messages/${mid}/react`, { emoji: '👍' });
  assert.deepEqual(off.json.reactions, {});
  const unknown = await api.route(mk(auth), 'POST', `/api/rooms/global/messages/${mid}/react`, { emoji: '💸' });
  assert.match(unknown.json.error, /Unknown reaction/);

  const demoPost = await api.route(mk({ authorization: `Bearer ${tDemo}` }), 'POST', '/api/rooms/global/messages', { text: 'demo post' });
  assert.equal(demoPost.status, 400);
  assert.match(demoPost.json.error, /Demo accounts cannot post/);

  const room = await api.route(mk(auth), 'GET', '/api/rooms/global', {});
  assert.equal(room.json.messages.length, 2);
  assert.equal(room.json.canPost, true);
  assert.equal(room.json.canModerate, false);
});

test('reports reach the staff, and only staff can delete messages and manage pins', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const admin1 = addUser('admin1', 'admin');
  const tUser = tokenFor(alice);
  const tAdmin = tokenFor(admin1);

  const posted = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', '/api/rooms/global/messages', { text: 'suspicious link' });
  const mid = posted.json.message.id;

  const reported = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', `/api/rooms/global/messages/${mid}/report`, { reason: 'phishing' });
  assert.equal(reported.status, 200);
  assert.equal(e.state.roomReports.length, 1);
  assert.equal(e.state.roomReports[0].reason, 'phishing');
  assert.ok(e.state.auditLog.some((a) => a.action === 'chat_reported'), 'reports are audited');
  assert.ok(e.state.notifications.some((n) => n.userId === 'admin1'), 'staff is notified');

  const reports = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'GET', '/api/rooms/reports', {});
  assert.equal(reports.json.reports.length, 1);
  const handled = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'POST', `/api/rooms/reports/${reports.json.reports[0].id}/handle`, {});
  assert.equal(handled.json.report.handled, true);

  const userDel = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'DELETE', `/api/rooms/global/messages/${mid}`, {});
  assert.equal(userDel.status, 404, 'non-staff get no moderation route at all');
  const adminDel = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'DELETE', `/api/rooms/global/messages/${mid}`, {});
  assert.equal(adminDel.status, 200);

  const pinned = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', '/api/rooms/beginners/messages', { text: 'tip' });
  const pid = pinned.json.message.id;
  const userPin = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', '/api/rooms/beginners/pin', { messageId: pid });
  assert.equal(userPin.status, 404);
  const adminPin = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'POST', '/api/rooms/beginners/pin', { messageId: pid });
  assert.deepEqual(adminPin.json.pinned, [pid]);

  for (let i = 0; i < ROOM_PIN_CAP + 1; i++) {
    const m = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'POST', '/api/rooms/beginners/messages', { text: `pin me ${i}` });
    await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'POST', '/api/rooms/beginners/pin', { messageId: m.json.message.id });
  }
  const room = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'GET', '/api/rooms/beginners', {});
  assert.equal(room.json.pinned.length, ROOM_PIN_CAP, 'pins are capped');

  const firstPinId = room.json.pinned[0].id;
  const unpin = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'DELETE', `/api/rooms/beginners/pin/${firstPinId}`, {});
  assert.equal(unpin.json.pinned.length, ROOM_PIN_CAP - 1);
});

test('room messages are capped and the legacy /api/community endpoints keep working', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const bob = addUser('bob');
  const tUser = tokenFor(alice);
  const tBob = tokenFor(bob);

  // the chat rate limit allows 10 posts/min, so the cap is exercised by
  // overfilling the room directly and posting one more with a fresh user
  for (let i = 0; i < ROOM_MSG_CAP + 10; i++) {
    e.state.rooms.global.messages.unshift({ id: `msg_fill${i}`, userId: 'x', username: 'filler', text: `fill ${i}`, t: 1000 + i, replyTo: null, reactions: {} });
  }
  const room = await api.route(mk({ authorization: `Bearer ${tBob}` }), 'GET', '/api/rooms/global', {});
  assert.equal(room.json.messages.length, 100, 'reads are paginated to 100');

  const post = await api.route(mk({ authorization: `Bearer ${tBob}` }), 'POST', '/api/rooms/global/messages', { text: 'cap check' });
  assert.equal(post.status, 200);
  assert.equal(e.state.rooms.global.messages.length, ROOM_MSG_CAP, 'posting trims the room to the cap');
  assert.equal(e.state.rooms.global.messages[0].text, 'cap check', 'newest message wins the cap');

  const legacy = await api.route(mk({ authorization: `Bearer ${tBob}` }), 'GET', '/api/community', {});
  assert.equal(legacy.status, 200);
  assert.ok(legacy.json.messages.length > 0, 'cached clients see the global room');
  const legacyPost = await api.route(mk({ authorization: `Bearer ${tBob}` }), 'POST', '/api/community', { text: 'via legacy' });
  assert.equal(legacyPost.status, 200);
});

test('support tickets: numbers, category, staff-only workflow, assignment, priority, reopen-on-reply', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const bob = addUser('bob');
  const agent = addUser('agent', 'support');
  addUser('admin1', 'admin');
  const tUser = tokenFor(alice);
  const tBob = tokenFor(bob);
  const tAgent = tokenFor(agent);
  const tAdmin = tokenFor(e.state.users.admin1);

  const t1 = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', '/api/support', { subject: 'Deposit missing', text: 'sent 2h ago', category: 'Deposit' });
  assert.equal(t1.status, 200);
  assert.equal(t1.json.ticket.number, 1);
  assert.equal(t1.json.ticket.category, 'Deposit');
  assert.equal(t1.json.ticket.priority, 'normal');
  assert.equal(t1.json.ticket.status, 'open');

  const t2 = await api.route(mk({ authorization: `Bearer ${tBob}` }), 'POST', '/api/support', { subject: 'Other thing', text: '' });
  assert.equal(t2.json.ticket.number, 2, 'ticket numbers increment globally');
  assert.equal(t2.json.ticket.category, 'Other', 'missing category falls back to Other');

  const mine = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'GET', '/api/support', {});
  assert.equal(mine.json.tickets.length, 1);
  assert.equal(mine.json.staff, false);
  const all = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'GET', '/api/support', {});
  assert.equal(all.json.tickets.length, 2, 'the support role sees every ticket');
  assert.equal(all.json.staff, true);

  const userAssign = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', `/api/support/${t1.json.ticket.id}/assign`, {});
  assert.match(userAssign.json.error, /platform team/);
  const agentAssign = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}/assign`, {});
  assert.equal(agentAssign.json.ticket.assignedTo, 'agent');
  const agentPriority = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}/priority`, { priority: 'high' });
  assert.equal(agentPriority.json.ticket.priority, 'high');
  const badPriority = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}/priority`, { priority: 'asap' });
  assert.match(badPriority.json.error, /Unknown priority/);

  const userStatus = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', `/api/support/${t1.json.ticket.id}/status`, { status: 'closed' });
  assert.match(userStatus.json.error, /platform team/);
  const wip = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}/status`, { status: 'in_progress' });
  assert.equal(wip.json.ticket.status, 'in_progress');

  const staffReply = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}`, { text: 'checking with the provider' });
  assert.equal(staffReply.json.ticket.messages.at(-1).by, 'admin', 'staff replies still ride the admin channel');
  const resolved = await api.route(mk({ authorization: `Bearer ${tAgent}` }), 'POST', `/api/support/${t1.json.ticket.id}/status`, { status: 'resolved' });
  assert.equal(resolved.json.ticket.status, 'resolved');
  assert.ok(e.state.notifications.some((n) => n.userId === 'alice' && /resolved/.test(n.message)), 'the user is told their ticket was resolved');

  const reopen = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', `/api/support/${t1.json.ticket.id}`, { text: 'still missing' });
  assert.equal(reopen.json.ticket.status, 'open', 'a user reply on a resolved ticket reopens it');
  assert.ok(e.state.auditLog.some((a) => a.action === 'support_reopened'));

  const closed = await api.route(mk({ authorization: `Bearer ${tAdmin}` }), 'POST', `/api/support/${t1.json.ticket.id}/close`, {});
  assert.equal(closed.json.ticket.status, 'closed');
  assert.ok(e.state.notifications.some((n) => n.userId === 'alice' && /closed/.test(n.message)));
  const afterClose = await api.route(mk({ authorization: `Bearer ${tUser}` }), 'POST', `/api/support/${t1.json.ticket.id}`, { text: 'one more' });
  assert.match(afterClose.json.error, /closed/);
});

test('the open-ticket limit still applies, now counting only open and in-progress tickets', async () => {
  const e = makeEngine();
  const { api, mk, addUser, tokenFor } = makeApi(e);
  const alice = addUser('alice');
  const auth = { authorization: `Bearer ${tokenFor(alice)}` };
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await api.route(mk(auth), 'POST', '/api/support', { subject: `Ticket ${i}`, text: 'x' });
    ids.push(r.json.ticket.id);
  }
  const fourth = await api.route(mk(auth), 'POST', '/api/support', { subject: 'One too many', text: 'x' });
  assert.match(fourth.json.error, /3 open requests/);

  const agent = addUser('agent', 'support');
  await api.route(mk({ authorization: `Bearer ${tokenFor(agent)}` }), 'POST', `/api/support/${ids[0]}/status`, { status: 'resolved' });
  const fifth = await api.route(mk(auth), 'POST', '/api/support', { subject: 'Slot freed', text: 'x' });
  assert.equal(fifth.status, 200, 'a resolved ticket frees a slot');
});
