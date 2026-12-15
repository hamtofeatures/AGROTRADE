// Candle volume is real traded notional, accumulated on the live candle of every timeframe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AGROTRADE_STATE = join(mkdtempSync(join(tmpdir(), 'agro-vol-')), 'state.json');
const require = createRequire(import.meta.url);
const { Engine } = require('../src/engine.js');

test('addCandleVolume adds to the live 1m, 1h and 1d candles and aggregates upward', () => {
  const eng = new Engine();
  const m = Object.values(eng.state.markets)[0];
  const t = Date.now();
  m.candles = [{ t: t - 60_000, o: 1, h: 1, l: 1, c: 1, v: 5 }, { t, o: 1, h: 1, l: 1, c: 1, v: 0 }];
  m.hourCandles = [{ t, o: 1, h: 1, l: 1, c: 1, v: 0 }];
  m.dayCandles = [{ t, o: 1, h: 1, l: 1, c: 1 }];   // older saved candles have no v yet
  eng.addCandleVolume(m, 250_000);
  eng.addCandleVolume(m, 100_000);
  assert.equal(m.candles[1].v, 350_000);
  assert.equal(m.candles[0].v, 5, 'closed candles are untouched');
  assert.equal(m.hourCandles[0].v, 350_000);
  assert.equal(m.dayCandles[0].v, 350_000, 'candles saved before this feature start counting from zero');
});
