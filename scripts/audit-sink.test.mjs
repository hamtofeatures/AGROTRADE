// The off-box audit sink: batches entries to an HTTPS endpoint, retries on failure,
// never blocks the engine, and refuses non-HTTPS URLs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'agro-sink-'));
process.env.AGROTRADE_STATE = join(dir, 'state.json');
process.env.AGRO_AUDIT_WEBHOOK = 'https://logs.example.test/ingest';
process.env.AGRO_AUDIT_WEBHOOK_TOKEN = 'tok_test';
const calls = [];
let failNext = 1;
globalThis.fetch = async (url, opts) => {
  calls.push({ url, opts });
  if (failNext-- > 0) return { ok: false, status: 503 };
  return { ok: true, status: 200 };
};
const require = createRequire(import.meta.url);
const { Engine } = require('../src/engine.js');

test('audit entries are shipped to the webhook in order, with retry after a failure', async () => {
  const eng = new Engine();
  const log = console.log, err = console.error; console.log = () => {}; console.error = () => {};
  try {
    eng.audit('a_one', 'x', '1'); eng.audit('a_two', 'x', '2');
    await eng._auditFlush();                       // first attempt fails (503), entries stay queued
    assert.equal(eng._auditQueue.length, 2, 'entries are kept for retry');
    await eng._auditFlush();                       // retry succeeds
    assert.equal(eng._auditQueue.length, 0, 'queue drained after success');
  } finally { console.log = log; console.error = err; clearTimeout(eng._auditTimer); }
  const last = calls[calls.length - 1];
  assert.equal(last.url, 'https://logs.example.test/ingest');
  assert.equal(last.opts.headers.authorization, 'Bearer tok_test');
  const sent = JSON.parse(last.opts.body);
  assert.deepEqual(sent.map((e) => e.action), ['a_one', 'a_two']);
  assert.equal(sent[1].prev, sent[0].h, 'chain links survive transport');
});
