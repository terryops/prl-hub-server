import { test } from "node:test";
import assert from "node:assert/strict";
import { alignDayYield } from "../src/overview.js";

// Peryn on 2026-11-23: 24 blocks in 24 h, 7.88 EH/s now, but its day's work was worth 29.3 blocks (a node outage).
const theory = 10.29;
const peryn = { id: "https://peryn.ai/", name: "Peryn", solo: false, pps: false, sampleDays: 1, blocksPerDay: 24,
  theoreticalEarningsPerPH: theory, earningsPerPH: theory * 0.606, yieldRatio: 0.606,
  luck: { "24h": { ratio: 0.75, blocks: 22, expectedBlocks: 29.3 }, "7d": { ratio: 1.016, blocks: 280, expectedBlocks: 276.6 } },
  payouts: [{ scheme: "PPS+", fee: 2, grossPerPH: theory }, { scheme: "PPLNS", fee: 1, grossPerPH: theory * 0.606 }] };

test("a block-paid pool's 24h yield is its blocks over the blocks its day's work was worth", () => {
  const [r] = alignDayYield({ rows: [peryn] }).rows;
  assert.ok(Math.abs(r.yieldRatio - 24 / 29.3) < 1e-12);
  assert.ok(Math.abs(r.earningsPerPH - theory * 24 / 29.3) < 1e-12);
  assert.equal(r.payouts[0].grossPerPH, theory); // PPS+ is paid per share
  assert.ok(Math.abs(r.payouts[1].grossPerPH - theory * 24 / 29.3) < 1e-12);
});

test("unchanged: PPS, SOLO, Pearl Fortune's own 24h, multi-day counts, and rows without a 24h luck window", () => {
  for (const row of [{ ...peryn, pps: true }, { ...peryn, solo: true }, { ...peryn, name: "Pearl Fortune" }, { ...peryn, sampleDays: 3 },
    { ...peryn, luck: null }, { ...peryn, luck: { "24h": { expectedBlocks: 0 } } }, { ...peryn, blocksPerDay: null }, { ...peryn, yieldRatio: null }])
    assert.deepEqual(alignDayYield({ rows: [row] }).rows[0], row);
  assert.deepEqual(alignDayYield({ ok: false }), { ok: false, rows: [] });
});

test("partial 24h luck coverage scales expectedBlocks to a full 24h before dividing blocksPerDay", () => {
  const partial = { ...peryn, luck: { "24h": { ratio: 0.75, blocks: 22, expectedBlocks: 27, covered: 77760 } } }; // 90% of 86400
  const [r] = alignDayYield({ rows: [partial] }).rows;
  assert.ok(Math.abs(r.yieldRatio - 24 / (27 * 86400 / 77760)) < 1e-12);
});
