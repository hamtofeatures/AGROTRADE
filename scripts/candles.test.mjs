// Daily candles must roll over at EAST AFRICA midnight (UTC+3), not UTC midnight
// (which is 03:00 EAT — the bug where the 1D chart showed the wrong day).
// Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Engine } = require('../src/engine.js');
const EAT = 3 * 3600_000;

test('daily candle buckets roll at EAT midnight', () => {
  const eng = new Engine();
  eng.save = () => {};
  const m = Object.values(eng.state.markets)[0];
  m.dayCandles = [];
  // 2026-12-10 21:30 UTC = 2026-12-11 00:30 EAT -> bucket must be 2026-12-10 21:00 UTC (= EAT midnight)
  const t = Date.UTC(2026, 11, 10, 21, 30);
  eng.upsertCandle(m.dayCandles, t, 100, 86_400_000, 35, EAT);
  assert.equal(m.dayCandles[0].t, Date.UTC(2026, 11, 10, 21, 0));
  // Same EAT day: 2026-12-11 00:30 UTC = 03:30 EAT -> still the same candle
  eng.upsertCandle(m.dayCandles, Date.UTC(2026, 11, 11, 0, 30), 110, 86_400_000, 35, EAT);
  assert.equal(m.dayCandles.length, 1);
  assert.equal(m.dayCandles[0].c, 110);
  // Next EAT day: 2026-12-11 21:00 UTC = 2026-12-12 00:00 EAT -> new candle
  eng.upsertCandle(m.dayCandles, Date.UTC(2026, 11, 11, 21, 0), 120, 86_400_000, 35, EAT);
  assert.equal(m.dayCandles.length, 2);
  assert.equal(m.dayCandles[1].t, Date.UTC(2026, 11, 11, 21, 0));
  assert.equal(m.dayCandles[1].o, 120);
});

test('hourly and 1-minute buckets stay UTC-aligned (offset is a whole multiple)', () => {
  const eng = new Engine();
  eng.save = () => {};
  const m = Object.values(eng.state.markets)[0];
  m.candles = [];
  m.hourCandles = [];
  eng.upsertCandle(m.candles, Date.UTC(2026, 11, 10, 8, 0, 5), 100, 60_000, 1440);
  assert.equal(m.candles[0].t, Date.UTC(2026, 11, 10, 8, 0));
  eng.upsertCandle(m.hourCandles, Date.UTC(2026, 11, 10, 8, 0, 5), 100, 3_600_000, 720);
  assert.equal(m.hourCandles[0].t, Date.UTC(2026, 11, 10, 8, 0));
});
