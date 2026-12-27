import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pplnsPoint, extendPPLNSHistory, pplnsMeasurement, validPPLNSMeasurement, recordPPLNSSnapshot, readPoolLuck, luckWindows, sharedPayout, costEstimated, mergeEfforts, EFFORT_SOURCES, extendPearlHashWork, orphanWindow, validOrphans, attachLuck, extendChainOrphans, chainOrphanWindow, counterSeed, nodeOrphanWindow, validNodeBlocks, addressOwners, NODE_BLOCKS, LONG_SPAN, PERYN_POOL, PERYN_STATS, extendPerynWork, perynOrphanWindow, perynPPLNSMeasurement } from "../src/pplns.js";
import { makeEnv, setNow, restoreNow, T0, call, installFetch, tick } from "./helpers.js";

afterEach(restoreNow);
const DAY = 86400;
const near = (a, b, e = 1e-8) => assert.ok(Math.abs(a - b) < e, `${a} != ${b}`);
const point = (ts, changes = {}) => ({ ts, hashPH: 1, unit: 100, reward: 1, fee: 2, blocks: 1000 + Math.floor((ts - T0) / 1080), ...changes });
const historyTo = (end, changes = {}) => {
  let value;
  for (let ts = T0; ts <= end; ts += 300) value = extendPPLNSHistory(value, "alpha", "AlphaPool", point(ts, changes));
  return value;
};
const history = (days, changes = {}) => historyTo(T0 + days * DAY, changes);
/// The pool's own block list for a history: a block wherever the chain counter steps (every
/// 1,080 s, 80 a day, where the displayed work expects 100), each taking `effort` blocks of work.
/// With `orphans`, an extra block that lost the race follows each one, ten minutes later.
const effortFor = (end, { effort = 1.25, since = T0, orphans = false, every = 1 } = {}) => {
  const blocks = [];
  for (let k = 1; T0 + k * 1080 <= end; k++) {
    if (T0 + k * 1080 < since || k % every) continue;
    blocks.push([10 * k, T0 + k * 1080, effort, 0]);
    if (orphans) blocks.push([10 * k + 5, T0 + k * 1080 + 600, effort, 1]);
  }
  return { since, blocks };
};
const measure = (h, t, options) => pplnsMeasurement(h, t, effortFor(h.last.ts, options));
const LUCKY = "https://pearl.luckypool.io/";
const row = { id: "alpha", name: "AlphaPool", solo: false, hashrate: 1e15, lifetimeBlocks: 1000,
  payouts: [{ scheme: "PPLNS", solo: false, fee: 2, grossPerPH: 80, realFeePercent: null }] };
const snapshot = (ts = T0, changes = {}) => ({ ok: true, schemaVersion: 1, ts, stale: false, partial: false,
  rows: [row], network: { ts, prlPerTHDay: .1, reward: 1 }, ...changes });

test("PPLNS: a complete five-day window is required; pool work and rewards are aggregated, not percentages", () => {
  const h = history(5), end = T0 + 5 * DAY, value = measure(h, end);
  assert.equal(measure(history(4), T0 + 4 * DAY), null);
  assert.equal(measure(history(5 - 300 / DAY), end), null);
  assert.equal(value.start, T0); assert.equal(value.end, end);
  near(value.expectedPRL, 500); near(value.netPRL, 392);
  near((1 - value.netPRL / value.expectedPRL) * 100, 21.6); // fee and luck together
  assert.equal(value.sampleCount, 1440); assert.equal(value.blocksSample, 400);
  assert.equal(value.poolBlocks, 400); near(value.work, 500); near(value.luck, .8);
  assert.ok(h.segments.length <= 121); // Bounded hourly buckets rather than thousands of stored samples.
});

test("PPLNS: a cost estimate needs the window's work to be worth 100 blocks", () => {
  // 15 blocks' worth a day: five days is 75 blocks, too few; a full week's 105 is enough.
  const small = { hashPH: .15 };
  assert.equal(measure(history(5, small), T0 + 5 * DAY), null);
  assert.equal(measure(history(6, small), T0 + 6 * DAY), null);
  const week = measure(history(7, small), T0 + 7 * DAY);
  near(week.expectedBlocks, 105, 1e-6);
  assert.ok(validPPLNSMeasurement(week, T0 + 7 * DAY));
  // Expected blocks follow the block reward: a doubled reward halves them.
  near(measure(history(5), T0 + 5 * DAY).expectedBlocks, 500, 1e-6);
  near(measure(history(5, { reward: 2 }), T0 + 5 * DAY).expectedBlocks, 250, 1e-6);
  assert.equal(measure(history(5, { reward: 5.01 }), T0 + 5 * DAY), null);
  // A summary written before the threshold carries no block count and is not shown.
  const { expectedBlocks, ...old } = week;
  assert.equal(validPPLNSMeasurement(old, T0 + 7 * DAY), false);
  assert.equal(validPPLNSMeasurement({ ...week, expectedBlocks: 99.99 }, T0 + 7 * DAY), false);
});

test("PPLNS: trapezoidal work and reward/fee changes use their observation intervals", () => {
  const first = point(T0, { blocks: 10, fee: 0 }), last = point(T0 + 600, { hashPH: 3, unit: 200, reward: 3, blocks: 12, fee: 10 });
  const h = extendPPLNSHistory(extendPPLNSHistory(null, "alpha", "AlphaPool", first), "alpha", "AlphaPool", last);
  near(h.segments[0].expectedPRL, 350 * 600 / DAY);
  near(h.segments[0].netPRL, 3.8);
  assert.equal(h.segments[0].blocks, 2);
  const same = extendPPLNSHistory(h, "alpha", "AlphaPool", last);
  assert.equal(same, h);
  assert.equal(extendPPLNSHistory(h, "alpha", "AlphaPool", first), h);
});

test("PPLNS: gaps and counter changes leave a hole instead of restarting; corrupt histories cannot establish coverage", () => {
  const h = history(5), end = h.last.ts, before = measure(h, end);
  // A long gap, a counter that went back and an implausible jump each drop only their interval.
  for (const p of [point(end + 1801), point(end + 300, { blocks: 0 }), point(end + 300, { blocks: h.last.blocks + 6 })]) {
    const next = extendPPLNSHistory(h, "alpha", "AlphaPool", p);
    assert.deepEqual(next.segments, h.segments.filter((s) => s.end > p.ts - 7 * DAY));
    assert.equal(next.last.ts, p.ts);
    const value = pplnsMeasurement(next, p.ts, effortFor(end));
    near(value.netPRL, before.netPRL); near(value.expectedPRL, before.expectedPRL); near(value.ratio, before.ratio);
    assert.equal(value.end, p.ts); assert.equal(value.covered, 5 * DAY);
    // Counting resumes from the new point, in a segment of its own.
    const resumed = extendPPLNSHistory(next, "alpha", "AlphaPool", { ...p, ts: p.ts + 300, blocks: p.blocks + 1 });
    assert.deepEqual(resumed.segments.at(-1), { start: p.ts, end: p.ts + 300, netPRL: .98, grossPRL: 1,
      expectedPRL: 100 * 300 / DAY, expectedBlocks: 100 * 300 / DAY, work: 300 / DAY, blocks: 1, samples: 1 });
  }
  // Up to 30 minutes is still one observed interval.
  assert.equal(extendPPLNSHistory(h, "alpha", "AlphaPool", point(end + 1800)).segments.at(-1).end, end + 1800);
  const overlap = structuredClone(h); overlap.segments[2].start--;
  assert.equal(measure(overlap, end), null);
  const negative = structuredClone(h); negative.segments[0].netPRL = -1;
  assert.equal(measure(negative, end), null);
  assert.equal(measure(h, end + 1801), null);
  assert.equal(measure(h, end - 61), null);
});

test("PPLNS: five days of observed time are required; holes extend the span up to seven days", () => {
  // Four days, a two-hour outage, then more: no value until observed time reaches five days.
  let h = history(4);
  const resume = h.last.ts + 2 * 3600;
  for (let ts = resume; ts <= T0 + 5 * DAY + 2 * 3600; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts));
  assert.equal(measure(h, T0 + 5 * DAY + 3600), null);
  const value = measure(h, h.last.ts);
  assert.equal(value.covered, 5 * DAY); assert.equal(value.end - value.start, 5 * DAY + 2 * 3600);
  // Blocks the pool found during the outage are left out with the chain's: still bad luck only.
  assert.equal(value.poolBlocks, value.blocksSample); near(value.ratio, .98, 1e-3);
  // More than two days of holes in the last seven leaves too little to show.
  let sparse = history(3);
  for (let ts = sparse.last.ts + 2.5 * DAY; ts <= T0 + 7 * DAY; ts += 300) sparse = extendPPLNSHistory(sparse, "alpha", "AlphaPool", point(ts));
  assert.equal(measure(sparse, sparse.last.ts), null);
});

/// A long-span pool's history (half-hour reads), kept for its span and a day.
const longHistory = (days, changes = {}) => {
  let value;
  for (let ts = T0; ts <= T0 + days * DAY; ts += 1800) value = extendPPLNSHistory(value, "alpha", "AlphaPool", point(ts, changes), LONG_SPAN + DAY);
  return value;
};

test("PPLNS: a long-span pool whose week is worth fewer than 100 blocks reads back up to 30 days", () => {
  // 10 blocks' worth a day: a week is 70, too few; twenty days are 200.
  const small = { hashPH: .1 }, end = T0 + 20 * DAY, h = longHistory(20, small);
  assert.equal(pplnsMeasurement(h, end, effortFor(end)), null);
  const long = pplnsMeasurement(h, end, effortFor(end), LONG_SPAN);
  assert.equal(long.start, T0); assert.equal(long.end, end);
  near(long.expectedBlocks, 200, 1e-6);
  assert.ok(validPPLNSMeasurement(long, end));
  // As far as the pool's list goes: twelve days are enough, nine are not.
  near(pplnsMeasurement(h, end, effortFor(end, { since: end - 12 * DAY }), LONG_SPAN).expectedBlocks, 120, 1e-6);
  assert.equal(pplnsMeasurement(h, end, effortFor(end, { since: end - 9 * DAY }), LONG_SPAN), null);
  // A week worth 100 blocks stays a week.
  const week = pplnsMeasurement(longHistory(20, { hashPH: .15 }), end, effortFor(end), LONG_SPAN);
  assert.equal(week.start, end - 7 * DAY); near(week.expectedBlocks, 105, 1e-6);
  // Never past the span: forty days of history read back thirty.
  const far = T0 + 40 * DAY, h40 = longHistory(40, small), thirty = pplnsMeasurement(h40, far, effortFor(far, { since: far - 31 * DAY }), LONG_SPAN);
  assert.equal(thirty.start, far - 30 * DAY); near(thirty.expectedBlocks, 300, 1e-6);
  assert.ok(validPPLNSMeasurement(thirty, far));
  assert.equal(validPPLNSMeasurement({ ...thirty, start: far - 31 * DAY }, far), false);
  // The history keeps the span and a day; read with the usual keep it is trimmed to the fortnight again.
  assert.equal(h40.segments[0].start, far - 31 * DAY);
  assert.ok(h40.segments.length > 400 && h40.segments.length <= 31 * 24);
  const trimmed = extendPPLNSHistory(h40, "alpha", "AlphaPool", point(far + 1800, small));
  assert.ok(trimmed.segments[0].end > far + 1800 - 14 * DAY && trimmed.segments.length <= 400);
  // Jetski is the long-span pool; its block list is kept as long.
  const jetski = EFFORT_SOURCES["https://pearl.jetskipool.ai/"];
  assert.equal(jetski.span, LONG_SPAN); assert.equal(jetski.keep, LONG_SPAN + DAY);
  // Pearlhash.io (2026-12-10) is the other: about nine blocks a day, a week short of 100.
  const phio = EFFORT_SOURCES["https://pearlhash.io/"];
  assert.equal(phio.span, LONG_SPAN); assert.equal(phio.keep, LONG_SPAN + DAY);
  assert.deepEqual(Object.entries(EFFORT_SOURCES).filter(([, s]) => s.span).map(([id]) => id), ["https://pearl.jetskipool.ai/", "https://pearlhash.io/"]);
  const b = (h, ts) => [h, ts, 1, 0];
  const kept = mergeEfforts({ since: T0, blocks: [b(1, T0), b(2, T0 + 20 * DAY)] }, [b(2, T0 + 20 * DAY), b(3, T0 + 25 * DAY)], T0 + 25 * DAY, false, jetski.keep);
  assert.deepEqual(kept.blocks.map((x) => x[0]), [1, 2, 3]); assert.equal(kept.since, T0);
});

test("PPLNS: a snapshot keeps Jetski's history for 31 days and serves its long-span estimate", async () => {
  const env = makeEnv(), end = T0 + 20 * DAY, id = "https://pearl.jetskipool.ai/"; setNow(end);
  const put = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), end).run();
  const pool = { ...row, id, name: "Jetski", hashrate: 1e14, lifetimeBlocks: point(end).blocks };
  await put(`public:pplns:${id}`, { ...longHistory(20 - 1800 / DAY, { hashPH: .1 }), id, pool: "Jetski" });
  await put(`public:effort:${id}`, effortFor(end));
  await recordPPLNSSnapshot(env.DB, snapshot(end, { rows: [pool] }));
  const stored = JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k='public:pplns:${id}'`).v);
  assert.equal(stored.segments[0].start, T0); assert.equal(stored.last.ts, end);
  const [estimate] = (await readPoolLuck(env.DB, end)).pplns;
  assert.equal(estimate.id, id); assert.equal(estimate.start, T0); near(estimate.expectedBlocks, 200, 1e-6);
  // Another pool with the same history keeps the fortnight and gets no estimate from its week.
  const other = { ...pool, id: "alpha", name: "AlphaPool" };
  await put("public:pplns:alpha", { ...longHistory(20 - 1800 / DAY, { hashPH: .1 }), id: "alpha", pool: "AlphaPool" });
  await recordPPLNSSnapshot(env.DB, snapshot(end, { rows: [other] }));
  assert.ok(JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:pplns:alpha'").v).segments[0].end > end - 14 * DAY);
});

test("PPLNS: luck is taken out — bad luck costs nothing, lost work and orphans do, a low display is capped", () => {
  const end = T0 + 5 * DAY, h = history(5); // 80 blocks a day on chain where the display expects 100, 2% fee
  const cost = (options, hist = h) => (1 - measure(hist, end, options).ratio) * 100;
  // The pool's own shares took 1.25 blocks of work a block: the shortfall is luck, only the fee remains.
  near(cost({ effort: 1.25 }), 2);
  // Its shares say luck was even: the work its display showed never became shares. That is kept.
  near(cost({ effort: 1 }), 21.6);
  // Shares worth 1.5 blocks each, above the displayed work: the display runs low and the shares
  // are the baseline. Without that, this pool would show −17.6%.
  near(cost({ effort: 1.5 }), 2);
  // Good luck is taken out the same way: twice the expected blocks at 0.5 blocks of work each.
  const lucky = history(5, { reward: 2, fee: 0 });
  near((1 - measure(lucky, end, { effort: 2 }).netPRL / measure(lucky, end, { effort: 2 }).expectedPRL) * 100, -60);
  near(cost({ effort: 2 }, lucky), 0);
  near(cost({ effort: 1.6 }, lucky), 0);
  // Orphans: blocks the pool found and lost. Their work counts, their reward never came.
  const orphaned = measure(h, end, { effort: 1.25, orphans: true });
  // (The last orphan would come after the window.) Half its blocks lost: about half its output.
  assert.equal(orphaned.poolBlocks, 799); assert.equal(orphaned.orphans, 399); assert.equal(orphaned.blocksSample, 400);
  near((1 - orphaned.ratio) * 100, (1 - .784 * 500 / 799) * 100);
  // No pool list, a list that starts late, or one that disagrees with the chain: no estimate.
  assert.equal(pplnsMeasurement(h, end), null);
  assert.equal(pplnsMeasurement(h, end, { since: T0, blocks: [] }), null);
  assert.equal(measure(h, end, { since: T0 + DAY }), null);
  assert.equal(measure(h, end, { every: 2 }), null);
  assert.equal(pplnsMeasurement(h, end, { since: T0, blocks: [[1, T0 + 1, 1, 0], [1, T0 + 2, 1, 0]] }), null);
  // A list that starts a little late still covers five days of a longer history.
  const week = history(7), later = measure(week, T0 + 7 * DAY, { since: T0 + DAY + 1 });
  assert.ok(later.start >= T0 + DAY + 1 && later.covered >= 5 * DAY); near((1 - later.ratio) * 100, 2);
  // A pool that found nothing has no blocks to measure its luck by.
  assert.equal(measure(history(5, { blocks: 1000 }), end), null);
  assert.equal(measure(history(5, { hashPH: 0 }), end), null);
  // A fortnight of history is kept for block luck; the cost estimate still spans one week.
  const kept = history(16), value = measure(kept, T0 + 16 * DAY);
  assert.ok(value.end - value.start >= 5 * DAY && value.end - value.start <= 7 * DAY + 3600);
  assert.ok(kept.segments.length <= 14 * 24 + 1);
  assert.ok(kept.segments[0].end > kept.last.ts - 14 * DAY && kept.segments[0].start >= kept.last.ts - 14 * DAY - 3600);
});

test("PPLNS: a capped pool's baseline is the reward its blocks paid, not the latest one", () => {
  // The block reward falls 1% over the week: a pool whose shares run above its display keeps exactly its
  // fee. Pricing its blocks at the latest reward used to read it ~0.5% low (HeroMiners at fee 0: −0.44%).
  const end = T0 + 7 * DAY, reward = (ts) => 1 - .01 * (ts - T0) / (7 * DAY);
  let h;
  for (let ts = T0; ts <= end; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts, { reward: reward(ts), unit: 100 * reward(ts) }));
  near((1 - pplnsMeasurement(h, end, effortFor(end, { effort: 1.5 })).ratio) * 100, 2, 1e-9);
  // Below the display (shares worth 80 a day for 80 found, the display expecting 100), the lost work stays.
  near((1 - pplnsMeasurement(h, end, effortFor(end, { effort: 1 })).ratio) * 100, (1 - .98 * .8) * 100, 1e-2);
});

test("PPLNS: luck is read over the same time as the work: a round still open, or begun before the window, is no lost work", () => {
  // A week, then three hours without a block (chain and list alike): the open round's work is not lost, so the
  // fee alone remains (whole efforts of the blocks found read 3.75%, as Pearl Fortune's 4.13% for 2.76% on 2026-11-23).
  const end = T0 + 7 * DAY, quiet = end - 3 * 3600;
  let h;
  for (let ts = T0; ts <= end; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts, { blocks: 1000 + Math.floor((Math.min(ts, quiet) - T0) / 1080) }));
  const open = pplnsMeasurement(h, end, effortFor(quiet));
  assert.equal(open.poolBlocks, open.blocksSample); near(open.expectedBlocks, 700, 1e-6);
  near(open.work, 700, 1e-9); near((1 - open.ratio) * 100, 2, 1e-9);
  // Its next block, once listed, gives that round's own effort: 1.25 every 1,080 s, the same work.
  near(pplnsMeasurement(h, end, { since: T0, blocks: [...effortFor(quiet).blocks, [99999, end + 600, (3 * 3600 + 600) / 1080 * 1.25, 0]] }).work, 700, 1e-9);
  // The pool kept finding blocks the last three hours, but our chain counter has not credited them yet: the reading
  // ends at the last block it has, so the blocks still to be credited count on neither side.
  const behind = pplnsMeasurement(h, end, effortFor(end));
  assert.equal(behind.blocksSample, 550); assert.equal(behind.poolBlocks, 550);
  near(behind.work, 687.5, 1e-9); near((1 - behind.ratio) * 100, 2, 1e-9);
  // Shares below the display (80 blocks' work a day where it expects 100): a list longer than the window counts only
  // the part of the first round inside it, so the lost fifth reads exactly, not shifted by where the window cuts.
  // (Ending on a block, 9 days and 5,400 s in; the window then starts at T0 + 2 days + 1 hour, inside a round.)
  const nineEnd = T0 + 9 * DAY + 5400, cut = pplnsMeasurement(historyTo(nineEnd), nineEnd, effortFor(nineEnd, { effort: 1 }));
  assert.equal(cut.start, T0 + 2 * DAY + 3600); assert.notEqual((cut.start - T0) % 1080, 0);
  assert.equal(cut.poolBlocks, cut.blocksSample);
  near(cut.ratio, .98 * .8, 1e-9);
});

test("PPLNS: the cost counts today's fee over the whole window, so a corrected fee shows at once", () => {
  // PearlHash, 2026-11-01: a week written at the 1% we assumed, then the 0.1% it pays.
  const end = T0 + 7 * DAY;
  let h;
  for (let ts = T0; ts < end; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts, { fee: 1 }));
  h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(end, { fee: .1 }));
  near((1 - pplnsMeasurement(h, end, effortFor(end, { effort: 1.5 })).ratio) * 100, .1, 1e-9);
  // Below the display the lost work stays, beside the same fee.
  near((1 - pplnsMeasurement(h, end, effortFor(end, { effort: 1 })).ratio) * 100, (1 - .999 * .8) * 100, 1e-2);
  // A fee that stayed put reads as before.
  near((1 - pplnsMeasurement(history(7), end, effortFor(end, { effort: 1.25 })).ratio) * 100, 2, 1e-9);
});

test("pool lists: the newest list joins on or starts again; older pages extend back; a week and a day is kept", () => {
  const b = (h, ts, e = 1, o = 0) => [h, ts, e, o];
  const first = mergeEfforts(null, [b(30, T0 + 300), b(10, T0 + 100), b(20, T0 + 200)], T0 + 300);
  assert.deepEqual(first, { since: T0 + 100, blocks: [b(10, T0 + 100), b(20, T0 + 200), b(30, T0 + 300)] });
  // Overlapping: new blocks join, and a block's later state (orphaned) replaces the old one.
  const joined = mergeEfforts(first, [b(30, T0 + 300, 1, 1), b(40, T0 + 400)], T0 + 400);
  assert.deepEqual(joined, { since: T0 + 100, blocks: [b(10, T0 + 100), b(20, T0 + 200), b(30, T0 + 300, 1, 1), b(40, T0 + 400)] });
  // Nothing in common with what is stored: blocks in between may be missing, so it starts again.
  assert.deepEqual(mergeEfforts(joined, [b(60, T0 + 600), b(70, T0 + 700)], T0 + 700), { since: T0 + 600, blocks: [b(60, T0 + 600), b(70, T0 + 700)] });
  // An older page: only blocks before the oldest stored one are added, and `since` moves back.
  const back = mergeEfforts(joined, [b(5, T0 + 50), b(8, T0 + 80), b(10, T0 + 100), b(99, T0 + 999)], T0 + 400, true);
  assert.equal(back.since, T0 + 50); assert.deepEqual(back.blocks.map((x) => x[0]), [5, 8, 10, 20, 30, 40]);
  assert.equal(mergeEfforts(joined, [b(20, T0 + 200)], T0 + 400, true), joined);
  assert.equal(mergeEfforts(null, [b(5, T0 + 50)], T0, true), null);
  // A list we could not read (null) or an empty one leaves the stored list as it is.
  assert.equal(mergeEfforts(joined, null, T0 + 400), joined);
  assert.equal(mergeEfforts(joined, [], T0 + 400), joined);
  // Re-dated blocks cannot run backwards; blocks older than eight days go and `since` follows.
  assert.deepEqual(mergeEfforts(null, [b(1, T0 + 500), b(2, T0 + 400)], T0 + 500).blocks.map((x) => x[1]), [T0 + 500, T0 + 500]);
  const old = mergeEfforts(joined, [b(40, T0 + 400), b(50, T0 + 8 * DAY + 250)], T0 + 8 * DAY + 250);
  assert.deepEqual(old.blocks.map((x) => x[0]), [30, 40, 50]); assert.equal(old.since, T0 + 300);
});

test("pool lists: before a short block list, the pool's own daily totals cover the week's whole days", () => {
  const end = T0 + 7 * DAY, h = history(7), all = effortFor(end);
  // The pool's daily totals, as its block-stats gives them: [day, blocks, blocks × effort, orphans].
  const days = (blocks) => [...Map.groupBy(blocks, (b) => Math.floor(b[1] / DAY) * DAY)].map(([d, bs]) =>
    [d, bs.length, bs.reduce((a, b) => a + b[2], 0), bs.reduce((a, b) => a + b[3], 0)]);
  const since = T0 + 4.25 * DAY, list = (extra = {}) => ({ since, blocks: all.blocks.filter((b) => b[1] >= since), days: days(all.blocks), ...extra });
  const full = pplnsMeasurement(h, end, all), joined = pplnsMeasurement(h, end, list());
  // The same week as the whole block list gives: bad luck only, the fee remains.
  assert.equal(joined.start, T0); near(joined.ratio, full.ratio, 1e-12); near((1 - joined.ratio) * 100, 2);
  assert.equal(joined.poolBlocks, full.poolBlocks); near(joined.work, full.work, 1e-9);
  // The block list alone is too short.
  assert.equal(pplnsMeasurement(h, end, list({ days: undefined })), null);
  // A missing day, a day the list starts on that is not over, or totals below what the list holds: no days.
  assert.equal(pplnsMeasurement(h, end, list({ days: days(all.blocks).filter((d) => d[0] !== T0 + 2 * DAY) })), null);
  const today = T0 + 6.9 * DAY;
  assert.equal(pplnsMeasurement(h, end, { since: today, blocks: all.blocks.filter((b) => b[1] >= today), days: days(all.blocks) }), null);
  assert.equal(pplnsMeasurement(h, end, list({ days: days(all.blocks).map((d) => d[0] === T0 + 4 * DAY ? [d[0], 10, 12.5, 0] : d) })), null);
  // Totals that disagree with the chain fail its check like a block list would.
  assert.equal(pplnsMeasurement(h, end, list({ days: days(all.blocks).map((d) => d[0] < T0 + 4 * DAY ? [d[0], d[1] + 10, d[2] + 12.5, 0] : d) })), null);
  // A two-hour hole in those days: daily totals count blocks we never saw, but luck is their mean
  // effort, so the result holds. Days we mostly did not see: the list is measured alone (too short).
  let holed = historyTo(T0 + 2 * DAY);
  for (let ts = holed.last.ts + 2 * 3600; ts <= end; ts += 300) holed = extendPPLNSHistory(holed, "alpha", "AlphaPool", point(ts));
  const withHole = pplnsMeasurement(holed, end, list());
  assert.equal(withHole.poolBlocks - withHole.blocksSample, 6); near(withHole.ratio, .98, 1e-12);
  let gone = historyTo(T0 + DAY);
  for (let ts = gone.last.ts + 12 * 3600; ts <= end; ts += 300) gone = extendPPLNSHistory(gone, "alpha", "AlphaPool", point(ts));
  assert.equal(pplnsMeasurement(gone, end, list()), null);
  // A list that already covers the week ignores the days.
  assert.deepEqual(pplnsMeasurement(h, end, { ...all, days: [[T0, 1, 99, 0]] }), full);
});

test("pool lists: each source reads its own format; a block it cannot read discards the list", () => {
  const parse = (id, o) => EFFORT_SOURCES[id].parse(o);
  // Pearlhash.io, 2026-12-10: found_at in seconds, effort (0.608 = 61% on its page), waiting / confirmed / orphaned.
  const phio = { blocks: [
    { height: 155036, hash: "12e2", found_at: 1796895656, status: "waiting", reward: "2105.76870986", network_difficulty: 8684498489, effort: 0.6082906538231536, finder: "prl1p7w" },
    { height: 154990, hash: "a113", found_at: 1796887612, status: "confirmed", reward: "2106.05655952", network_difficulty: 8669642393, effort: 1.3166865799697582, finder: "prl1pzh" },
    { height: 154980, hash: "b000", found_at: 1796886000, status: "orphaned", reward: "2106", network_difficulty: 8669642393, effort: 0.25, finder: "prl1pzh" }], next: 11 };
  assert.deepEqual(parse("https://pearlhash.io/", phio), [[155036, 1796895656, 0.6082906538231536, 0], [154990, 1796887612, 1.3166865799697582, 0],
    [154980, 1796886000, 0.25, 1]]);
  assert.equal(parse("https://pearlhash.io/", { blocks: [{ ...phio.blocks[0], effort: null }] }), null);
  assert.equal(parse("https://pearlhash.io/", { error: "not_found" }), null);
  // Pearl Fortune, 2026-10-20: created_at with its offset, effort, submit_status.
  const fortune = { data: { blocks: [
    { block_height: 130642, effort: 0.745947, submit_status: "accepted", created_at: "2026-10-20T15:40:25+08:00" },
    { block_height: 130628, effort: 1.662272, submit_status: "confirmed", created_at: "2026-10-20T15:08:23+08:00" },
    { block_height: 130600, effort: 2.1, submit_status: "orphaned", created_at: "2026-10-20T14:00:00+08:00" },
    { block_height: 130590, effort: 0.2, submit_status: "rejected", created_at: "2026-10-20T13:00:00+08:00" }] } };
  assert.deepEqual(parse("https://pearlfortune.org/", fortune), [[130642, 1792482025, 0.745947, 0],
    [130628, 1792480103, 1.662272, 0], [130600, 1792476000, 2.1, 1]]);
  assert.equal(parse("https://pearlfortune.org/", { data: { blocks: [{ ...fortune.data.blocks[0], effort: null }] } }), null);
  assert.equal(parse("https://pearlfortune.org/", { data: {} }), null);
  // Lucky Pool: hash:time:difficulty:shares:orphaned:reward:solo, then the height.
  // On Pearl, Lucky Pool sets orphaned="0" and reward="0" on orphans (block 156256), with real round effort.
  const lucky = { pool: { blocks: [
    "0x46:1792483029:171447745753230980:26806814333337600:0:223933423463:0", "130651",
    "0xf0:1792482609:171341118807249100:246868926159585280:1:223935717656:0", "130647",
    "0xf1:1797135575:171341118807249100:119253418689845373:0:0:0", "156256",
    "0xaa:1792482000:171341118807249100:171341118807249100:0:223935717656:1", "130640"] } };
  const l = parse(LUCKY, lucky);
  assert.deepEqual(l.map((x) => [x[0], x[1], x[3]]), [[130651, 1792483029, 0], [130647, 1792482609, 1], [156256, 1797135575, 1]]);
  near(l[0][2], 26806814333337600 / 171447745753230980); near(l[1][2], 246868926159585280 / 171341118807249100);
  near(l[2][2], 119253418689845373 / 171341118807249100);
  assert.equal(parse(LUCKY, { pool: { blocks: ["0x46:1792483029:0:5:0:1:0", "130651"] } }), null);
  assert.equal(parse(LUCKY, { pool: { blocks: ["0x46:1792483029:1:5:0:1:0"] } }), null);
  // HeroMiners: /api/stats and get_blocks share hash:time:difficulty:shares:score:hash:status:reward:address:region:scheme.
  const hero = ["d3:1792469299:2607960229071:3484127487590:3484006377062:d3:pending:224001991203:prl1p:na-ca:prop:", "130568",
    "64:1792373250:2541988767454:1590967350067:1590904592793:64:orphaned:224319402387:prl1p:eu-de:prop", "129995",
    "65:1792373000:2541988767454:1590967350067:1590904592793:65:unlocked:224319402387:prl1p:eu-de:solo", "129990",
    // Real API records can retain the prop tail while the score identifies SOLO.
    "66:1792372000:2541988767454:1590967350067:s0:66:unlocked:224319402387:prl1p:eu-de:prop", "129989"];
  const fromStats = parse("https://pearl.herominers.com/", { pool: { blocks: hero } });
  assert.deepEqual(fromStats, parse("https://pearl.herominers.com/", hero));
  assert.deepEqual(fromStats.map((x) => [x[0], x[3]]), [[130568, 0], [129995, 1]]);
  near(fromStats[0][2], 3484127487590 / 2607960229071);
  assert.equal(EFFORT_SOURCES["https://pearl.herominers.com/"].older({ blocks: [[129995, 1, 1, 0]] }),
    "https://pearl.herominers.com/api/get_blocks?height=129995");
  assert.equal(EFFORT_SOURCES["https://pearlfortune.org/"].older({ blocks: new Array(40) }), "https://pearlfortune.org/api/v1/blocks?page=3");
  // Jetski: recent_blocks_found with effort and lifecycle_status.
  const jetski = { recent_blocks_found: [
    { time: 1792482839, height: 130648, effort: 1.8887246077672546, status: "accepted", lifecycle_status: "confirmed" },
    { time: 1792470000, height: 130560, effort: 0.4, status: "accepted", lifecycle_status: "orphan" }] };
  assert.deepEqual(parse("https://pearl.jetskipool.ai/", jetski), [[130648, 1792482839, 1.8887246077672546, 0], [130560, 1792470000, 0.4, 1]]);
  assert.equal(parse("https://pearl.jetskipool.ai/", { recent_blocks_found: [{ ...jetski.recent_blocks_found[0], effort: null }] }), null);
  // Lucky Pool's daily totals: `block` is canonical blocks only (excludes `orphan`); total = block + orphan, work = block * effort + orphan.
  const stats = { avg7d: 1.04, data: [
    { date: 1792281599, effort: 0.9736, block: 31, solo: 0, orphan: 0, uncle: 0, label: "17-Oct" },
    { date: 1792367999, effort: 1.1596, block: 25, solo: 1, orphan: 0, uncle: 0, label: "18-Oct" },
    { date: 1792454399, effort: 1.0303, block: 28, solo: 0, orphan: 1, uncle: 0, label: "19-Oct" },
    { date: 1797206399, effort: 1.1584, block: 21, solo: 0, orphan: 1, uncle: 0, label: "13-Dec" }] };
  const d = EFFORT_SOURCES[LUCKY].parseDays(stats);
  assert.deepEqual(d.map((x) => [x[0], x[1], x[3]]), [[1792195200, 31, 0], [1792368000, 29, 1], [1797120000, 22, 1]]);
  near(d[0][2], 31 * .9736); near(d[1][2], 28 * 1.0303 + 1); near(d[2][2], 21 * 1.1584 + 1);
  assert.equal(EFFORT_SOURCES[LUCKY].parseDays({ data: [{ ...stats.data[0], date: 1792281000 }] }), null);
  assert.equal(EFFORT_SOURCES[LUCKY].parseDays({ data: [{ ...stats.data[0], effort: null }] }), null);
  assert.equal(EFFORT_SOURCES[LUCKY].days, "https://pearl.luckypool.io/api/block-stats");
  // PearlHash publishes no per-block effort: no list source (its share record stands in).
  assert.equal(EFFORT_SOURCES["https://pearlhash.xyz/"], undefined);
});

test("PPLNS: missing hash, counters, fee or network work withholds a public sample; PPS and SOLO are excluded", () => {
  assert.deepEqual(pplnsPoint(snapshot(), row), point(T0));
  for (const changes of [{ hashrate: null }, { hashrate: NaN }, { hashrate: -1 }, { lifetimeBlocks: null },
    { lifetimeBlocks: -1 }, { lifetimeBlocks: 1.1 }, { solo: true },
    { payouts: [{ scheme: "PPS", fee: 2 }] }, { payouts: [{ scheme: "PPLNS", fee: null }] },
    { payouts: [{ scheme: "PPLNS", fee: 101 }] }, { share: 1.5e8 }]) assert.equal(pplnsPoint(snapshot(), { ...row, ...changes }), null);
  assert.deepEqual(pplnsPoint(snapshot(), { ...row, share: .4 }), point(T0));
  for (const changes of [{ stale: true }, { network: null }, { network: { prlPerTHDay: 0, reward: 1 } }])
    assert.equal(pplnsPoint(snapshot(T0, changes), row), null);
});

test("PPLNS: cached snapshots cannot extend coverage; reads stay address-free and a ready window reaches the API", async () => {
  const env = makeEnv(); setNow(T0);
  const pool = { ...row, id: LUCKY, name: "Lucky Pool" }, put = (k, v, ts) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), ts).run();
  await recordPPLNSSnapshot(env.DB, snapshot(T0, { rows: [pool] }));
  await recordPPLNSSnapshot(env.DB, snapshot(T0, { rows: [pool] }));
  assert.deepEqual((await readPoolLuck(env.DB)).pplns, []);
  // Five days less one sample are stored; the next recorded snapshot completes the window.
  const end = T0 + 5 * DAY; setNow(end);
  await put(`public:pplns:${LUCKY}`, { ...historyTo(end - 300), id: LUCKY, pool: "Lucky Pool" }, end);
  const saved = snapshot(end, { rows: [{ ...pool, lifetimeBlocks: point(end).blocks }] });
  // Without the pool's own block list there is no estimate: it would be fee and luck together.
  await recordPPLNSSnapshot(env.DB, saved);
  assert.deepEqual((await readPoolLuck(env.DB)).pplns, []);
  await put(`public:pplns:${LUCKY}`, { ...historyTo(end - 300), id: LUCKY, pool: "Lucky Pool" }, end);
  await put(`public:effort:${LUCKY}`, effortFor(end), end);
  await recordPPLNSSnapshot(env.DB, saved);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind("public:overview:v1", JSON.stringify(saved), end).run();
  const response = await call(env, "GET", "/v1/pools");
  assert.equal(response.status, 200);
  // 80 blocks a day for 100 expected was luck (1.25 blocks of work each): the fee remains.
  near(response.body.rows[0].payouts[0].realFeePercent, 2);
  assert.deepEqual(response.body.rows[0].payouts[0].realFeePeriod, { start: T0, end });
  // Five days of history: the day is published, the week and the fortnight are not yet.
  assert.deepEqual(Object.keys(response.body.rows[0].luck), ["24h"]);
  near(response.body.rows[0].luck["24h"].ratio, .8);
  assert.ok(!JSON.stringify(response.body).includes("segments"));
  assert.ok(!JSON.stringify(response.body).includes("poolBlocks"));
  assert.equal(env.DB.rows("SELECT * FROM groups").length, 0);
  const before = env.DB.one(`SELECT v FROM kv WHERE k='public:pplns:${LUCKY}'`).v;
  await recordPPLNSSnapshot(env.DB, { ...saved, stale: true });
  assert.equal(env.DB.one(`SELECT v FROM kv WHERE k='public:pplns:${LUCKY}'`).v, before);
});

test("PPLNS: cron records public observations every five minutes without a visiting client", async () => {
  setNow(T0);
  const net = installFetch(), env = makeEnv(), alpha = "https://pearl.alphapool.tech/", address = "prl1palpha";
  // Our node: a block every 235 s from two days before T0 (height 735 at T0, 736 five minutes on); every tenth pays
  // AlphaPool, whose address the chain record already names.
  const node = (t) => {
    const blocks = [];
    for (let h = 1; T0 - 2 * DAY + h * 235 <= t; h++) blocks.push([h, T0 - 2 * DAY + h * 235, h % 10 ? 1 : 0]);
    return { v: 1, ts: t, tip: { height: blocks.at(-1)[0], time: blocks.at(-1)[1] }, from: blocks[0][1], miners: [address, "prl1pother"], blocks, stale: [] };
  };
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES ('public:chain-orphans:v1', ?, ?)")
    .bind(JSON.stringify({ since: T0, orphans: [], counters: {}, owners: { [address]: alpha } }), T0).run();
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES ('public:pool-blocks:v1', ?, ?)")
    .bind(JSON.stringify({ v: 1, height: 1, counts: { [alpha]: 1000 }, seeded: [alpha] }), T0).run();
  net.overview = (url) => {
    const t = Date.now() / 1000;
    if (url.hostname === "pearl.alphapool.tech") return Response.json({ feePercent: 2, payout_scheme: "PPLNS", pool: { hashrate: "1 PH/s", blocks24h: 80 } });
    if (url.pathname === "/chain/blocks.json") return Response.json(node(t));
    if (url.pathname.startsWith("/api/v2/block/")) return Response.json({ height: Number(url.pathname.split("/").pop()), difficulty: "1000", txs: [{ value: "100000000" }] });
    return new Response("unavailable", { status: 503 });
  };
  await tick(env);
  // Our node's blocks and its tip block; ten pools, nine of which fail and are read once more (AlphaPool
  // answers); Pearl Fortune's fee rate, Peryn's launch state, skypool's terms and blocks and PearlHash (delisted, read
  // for the delisted view), read once; then the block lists of HeroMiners, Lucky Pool, Jetski and Pearlhash.io and
  // Peryn's live stats (its PPLNS work), whose table reads failed. Nothing from the explorer.
  // And HeroMiners' stats, Pearlhash.io's pool and Lucky Pool's stats once more: their hourly PPS checks (heropps.js,
  // pearlhashpps.js, luckypps.js); failed, they are asked again five minutes on.
  assert.equal(net.overviewRequests.length, 34);
  assert.ok(!net.overviewRequests.some((r) => /lordofpearls|miningpoolstats|prlscan/.test(r.url)));
  // Written by the time the cron run returns, though the overview hands the bookkeeping to waitUntil.
  const first = env.DB.one(`SELECT v FROM kv WHERE k = 'public:pplns:${alpha}'`);
  assert.ok(first); assert.equal(JSON.parse(first.v).segments.length, 0);
  // Its 72 blocks up to 6 deep (heights 10–720) on the 1000 it was seeded with.
  const count = () => JSON.parse(env.DB.one("SELECT v FROM kv WHERE k = 'public:pool-blocks:v1'").v).counts[alpha];
  assert.equal(count(), 1072);
  setNow(T0 + 60); await tick(env);
  assert.equal(net.overviewRequests.length, 34);
  setNow(T0 + 300); await tick(env);
  assert.equal(net.overviewRequests.length, 68);
  // Height 730, AlphaPool's, reached six deep in those five minutes: its lifetime count and the segment's block.
  assert.equal(count(), 1073);
  const next = JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k = 'public:pplns:${alpha}'`).v);
  assert.equal(next.segments.length, 1);
  assert.equal(next.segments[0].blocks, 1);
  assert.equal(env.DB.rows("SELECT * FROM groups").length, 0);
});

test("pool lists: each snapshot reads the newest blocks and, while short of a week, one older page", async () => {
  const env = makeEnv(), hero = "https://pearl.herominers.com/", end = T0 + 2 * DAY;
  const rows = [{ ...row, id: hero, name: "HeroMiners", payouts: [{ scheme: "PROP", solo: false, fee: 0 }] },
    { ...row, id: "https://pearlhash.xyz/", name: "PearlHash", payouts: [{ scheme: null, solo: false, fee: 1 }] }];
  // A block every ten minutes, 125 shares for difficulty 100 each; get_blocks?height=H: the ten before H.
  const entry = (h) => [`x:${T0 + h * 600}:100:125:125:x:unlocked:1:prl1p:eu:prop`, String(h)];
  const range = (a, b) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
  const asked = [];
  let down = false;
  const fetchJSON = async (url, budget) => {
    if (url.includes("lordofpearls") || url === NODE_BLOCKS) return {};
    asked.push([url, budget]);
    if (down) throw new Error("upstream");
    const u = new URL(url);
    if (u.pathname === "/api/stats") return { pool: { blocks: range(80, 90).reverse().flatMap(entry) } };
    const below = Number(u.searchParams.get("height"));
    return range(Math.max(1, below - 10), below).reverse().flatMap(entry);
  };
  const stored = () => JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k='public:effort:${hero}'`).v);
  setNow(end); await recordPPLNSSnapshot(env.DB, snapshot(end, { rows }), fetchJSON);
  // The first time: the newest blocks only (PearlHash has no list to read).
  assert.deepEqual(asked, [["https://pearl.herominers.com/api/stats", "HeroMiners"]]);
  assert.equal(stored().since, T0 + 80 * 600); assert.equal(stored().blocks.length, 10);
  near(stored().blocks[0][2], 1.25);
  // Then one older page a snapshot until the pool has nothing older.
  for (let i = 1; i <= 9; i++) { setNow(end + i * 300); await recordPPLNSSnapshot(env.DB, snapshot(end + i * 300, { rows }), fetchJSON); }
  assert.equal(asked[2][0], "https://pearl.herominers.com/api/get_blocks?height=80");
  assert.equal(asked[4][0], "https://pearl.herominers.com/api/get_blocks?height=70");
  assert.deepEqual(stored().blocks.map((b) => b[0]), range(1, 90));
  assert.equal(stored().since, T0 + 600);
  // After an outage the newest list no longer joins and starts again; the older page asked for in the
  // same round belonged below the old list, so it waits for the next round.
  let jump = true;
  const after = async (url, budget) => {
    if (url.includes("lordofpearls") || url === NODE_BLOCKS) return {};
    asked.push([url, budget]);
    const u = new URL(url);
    if (u.pathname === "/api/stats") return { pool: { blocks: (jump ? range(200, 210) : range(80, 90)).reverse().flatMap(entry) } };
    return range(Math.max(1, Number(u.searchParams.get("height")) - 10), Number(u.searchParams.get("height"))).reverse().flatMap(entry);
  };
  const keep = stored(), short = { since: T0 + 85 * 600, sourceVersion: 2, blocks: keep.blocks.filter((x) => x[0] >= 85) };
  await env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:effort:${hero}`, JSON.stringify(short), end).run();
  setNow(end + 2700); await recordPPLNSSnapshot(env.DB, snapshot(end + 2700, { rows }), after);
  assert.equal(asked.at(-1)[0], "https://pearl.herominers.com/api/get_blocks?height=85");
  assert.deepEqual(stored().blocks.map((x) => x[0]), range(200, 210));
  await env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:effort:${hero}`, JSON.stringify(keep), end).run();
  // A failed read keeps what is stored.
  down = true; const before = stored();
  setNow(end + 3000); await recordPPLNSSnapshot(env.DB, snapshot(end + 3000, { rows }), fetchJSON);
  assert.deepEqual(stored(), before);
});

test("pool lists: rejected and solo blocks on a pool's pages do not stall the backfill", async () => {
  const env = makeEnv(), end = T0 + DAY, fortune = "https://pearlfortune.org/", hero = "https://pearl.herominers.com/";
  const rows = [{ ...row, id: fortune, name: "Pearl Fortune", payouts: [{ scheme: "PPLNS", solo: false, fee: 1 }] },
    { ...row, id: hero, name: "HeroMiners", payouts: [{ scheme: "PROP", solo: false, fee: 0 }] }];
  const range = (a, b) => Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
  // Pearl Fortune: blocks 1–120, 20 a page, newest first; 61–85 were rejected, so the page at our
  // count never reaches past our oldest block. HeroMiners: 70–79 are solo blocks.
  const fortuneList = range(1, 121).reverse().map((h) => ({ block_height: h, created_at: new Date((T0 + h * 600) * 1000).toISOString(),
    effort: 1, submit_status: h >= 61 && h <= 85 ? "rejected" : "confirmed" }));
  const entry = (h) => [`x:${T0 + h * 600}:100:125:125:x:unlocked:1:prl1p:eu:${h >= 70 && h < 80 ? "solo" : "prop"}`, String(h)];
  const asked = [];
  const fetchJSON = async (url) => {
    if (url.includes("lordofpearls") || url === NODE_BLOCKS) return {};
    asked.push(url);
    const u = new URL(url);
    if (u.hostname === "pearlfortune.org") {
      const page = Number(u.searchParams.get("page"));
      return { data: { blocks: fortuneList.slice((page - 1) * 20, page * 20) } };
    }
    if (u.pathname === "/api/stats") return { pool: { blocks: range(80, 90).reverse().flatMap(entry) } };
    const below = Number(u.searchParams.get("height"));
    return range(Math.max(1, below - 10), below).reverse().flatMap(entry);
  };
  const stored = (id) => JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k='public:effort:${id}'`).v);
  for (let i = 0; i <= 8; i++) { setNow(end + i * 300); await recordPPLNSSnapshot(env.DB, snapshot(end + i * 300, { rows }), fetchJSON); }
  // Every page once, in order, the all-rejected one included; then the next one down.
  assert.deepEqual(asked.filter((u) => u.includes("pearlfortune")).map((u) => new URL(u).searchParams.get("page")),
    ["1", "1", "2", "1", "3", "1", "4", "1", "5", "1", "6", "1", "7", "1", "8", "1", "9"]);
  assert.deepEqual(stored(fortune).blocks.map((b) => b[0]), [...range(1, 61), ...range(86, 121)]);
  // Below the solo page HeroMiners goes on from its lowest block, not from ours again.
  assert.deepEqual(asked.filter((u) => u.includes("get_blocks")).slice(0, 3),
    ["https://pearl.herominers.com/api/get_blocks?height=80", "https://pearl.herominers.com/api/get_blocks?height=70",
      "https://pearl.herominers.com/api/get_blocks?height=60"]);
  assert.deepEqual(stored(hero).blocks.map((b) => b[0]), [...range(1, 70), ...range(80, 90)]);
});

test("pool lists: the block lists, PearlHash's rate and our node's blocks are asked for at once", async () => {
  const env = makeEnv(), end = T0 + DAY, hero = "https://pearl.herominers.com/";
  const rows = [{ ...row, id: hero, name: "HeroMiners", payouts: [{ scheme: "PROP", solo: false, fee: 0 }] },
    { ...row, id: "https://pearlhash.xyz/", name: "PearlHash", payouts: [{ scheme: "PROP", solo: false, fee: 1 }] }];
  const started = [];
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  const fetchJSON = async (url) => {
    started.push(new URL(url).hostname);
    await gate;
    return url.includes("pearlhash") ? { hashrate_diff_5m: 1, hashrate: 1 } : url.includes("lordofpearls") ? {} : { pool: { blocks: [] } };
  };
  setNow(end);
  const done = recordPPLNSSnapshot(env.DB, snapshot(end, { rows, network: { ts: end, prlPerTHDay: .1, reward: 1, difficulty: 1000 } }), fetchJSON);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(started.sort(), ["node.pearlhub.net", "pearl.herominers.com", "pearlhash.xyz"]);
  open(); await done;
});

test("pool lists: a list that did not change is not written again", async () => {
  const env = makeEnv(), end = T0 + DAY, jetski = "https://pearl.jetskipool.ai/";
  const rows = [{ ...row, id: jetski, name: "Jetski", payouts: [{ scheme: "PPLNS", solo: false, fee: 1 }] }];
  const blocks = Array.from({ length: 5 }, (_, i) => ({ height: 100 - i, time: end - 600 * (i + 1), effort: 1, lifecycle_status: "confirmed" }));
  const fetchJSON = async (url) => url.includes("lordofpearls") ? {} : { recent_blocks_found: blocks };
  const written = () => env.DB.one(`SELECT ts FROM kv WHERE k='public:effort:${jetski}'`).ts;
  setNow(end); await recordPPLNSSnapshot(env.DB, snapshot(end, { rows }), fetchJSON);
  assert.equal(written(), end);
  setNow(end + 300); await recordPPLNSSnapshot(env.DB, snapshot(end + 300, { rows }), fetchJSON);
  assert.equal(written(), end);
  blocks.unshift({ height: 101, time: end + 200, effort: 2, lifecycle_status: "confirmed" });
  setNow(end + 600); await recordPPLNSSnapshot(env.DB, snapshot(end + 600, { rows }), fetchJSON);
  assert.equal(written(), end + 600);
});

test("pool lists: Lucky Pool's daily totals are read while its list is short of a week, and kept with it", async () => {
  const env = makeEnv(), end = T0 + 3 * DAY;
  const rows = [{ ...row, id: LUCKY, name: "Lucky Pool" }];
  const entry = (h) => [`x:${T0 + h * 600}:100:125:0:1:0`, String(h)];
  const asked = [];
  const fetchJSON = async (url, budget) => {
    if (url.includes("lordofpearls") || url === NODE_BLOCKS) return {};
    asked.push([url, budget]);
    if (url.endsWith("/api/stats")) return { pool: { blocks: [300, 301, 302].reverse().flatMap(entry) } };
    return { data: [0, 1, 2].map((d) => ({ date: T0 + (d + 1) * DAY - 1, effort: 1.25, block: 80, solo: 0, orphan: 0 })) };
  };
  const stored = () => JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k='public:effort:${LUCKY}'`).v);
  setNow(end); await recordPPLNSSnapshot(env.DB, snapshot(end, { rows }), fetchJSON);
  assert.deepEqual(asked.map((a) => a[0]), ["https://pearl.luckypool.io/api/stats"]);
  assert.equal(stored().days, undefined);
  setNow(end + 300); await recordPPLNSSnapshot(env.DB, snapshot(end + 300, { rows }), fetchJSON);
  assert.deepEqual(asked.slice(1), [["https://pearl.luckypool.io/api/stats", "Lucky Pool"], ["https://pearl.luckypool.io/api/block-stats", "Lucky Pool"]]);
  assert.deepEqual(stored().days, [[T0, 80, 100, 0], [T0 + DAY, 80, 100, 0], [T0 + 2 * DAY, 80, 100, 0]]);
  // The next newest list keeps them; a list that covers the week stops reading them.
  setNow(end + 600); await recordPPLNSSnapshot(env.DB, snapshot(end + 600, { rows }), fetchJSON);
  assert.equal(stored().days.length, 3);
  const covered = { ...stored(), since: end + 600 - 8 * DAY };
  await env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:effort:${LUCKY}`, JSON.stringify(covered), end).run();
  const before = asked.length;
  setNow(end + 900); await recordPPLNSSnapshot(env.DB, snapshot(end + 900, { rows }), fetchJSON);
  assert.deepEqual(asked.slice(before).map((a) => a[0]), ["https://pearl.luckypool.io/api/stats"]);
});

test("chain orphans: the explorer's orphan list, named by pool URL or a checked address, with hourly block counters", () => {
  const KRYPTEX = "https://prl.kryptex.network/", JETSKI = "https://pearl.jetskipool.ai/";
  const rows = [{ id: KRYPTEX, name: "Kryptex", solo: false, lifetimeBlocks: 1000 }, { id: JETSKI, name: "Jetski", solo: false, lifetimeBlocks: 50 },
    { id: "https://www.f2pool.com/", name: "F2Pool", solo: false, lifetimeBlocks: null }, { id: "solo", name: "X SOLO", solo: true, lifetimeBlocks: 5 }];
  const o = (hash, ts, extra = {}) => ({ hash, height: 100 + ts % 1000, detected_at: ts, reward: 1, branchlen: 1, miner: "prl1punknown", ...extra });
  const k = { pool: { url: "https://prl.kryptex.network/", name: "Kryptex Pool" } };
  const jet = { miner: "prl1pgr2znrzz8nwu2lrw4phrzaqqa8ukt76qsqc29wxgcwgalanur7zsk8w070" };
  let c = extendChainOrphans(null, [o("a", T0 - 100, k), o("b", T0 - 50, jet), o("c", T0 - 10)], rows, T0);
  assert.equal(c.since, T0 - 100);
  assert.deepEqual(c.orphans.map((x) => [x[0], x[3]]), [["a", KRYPTEX], ["b", JETSKI], ["c", null]]);
  assert.deepEqual(c.counters, { [KRYPTEX]: [[T0, 1000]], [JETSKI]: [[T0, 50]] }); // no counter: F2Pool; SOLO: never
  // Overlapping reads join (no duplicates); a counter point at most once an hour.
  c = extendChainOrphans(c, [o("c", T0 - 10), o("d", T0 + 200, k)], rows.map((r) => ({ ...r, lifetimeBlocks: r.lifetimeBlocks && r.lifetimeBlocks + 1 })), T0 + 300);
  assert.deepEqual(c.orphans.map((x) => x[0]), ["a", "b", "c", "d"]); assert.equal(c.counters[KRYPTEX].length, 1);
  c = extendChainOrphans(c, [], rows.map((r) => ({ ...r, lifetimeBlocks: r.lifetimeBlocks && r.lifetimeBlocks + 30 })), T0 + 3600);
  assert.deepEqual(c.counters[KRYPTEX], [[T0, 1000], [T0 + 3600, 1030]]);
  // A read that shares nothing with the stored list and starts after it: orphans may be missing, so it starts again.
  const gap = extendChainOrphans(c, [o("x", T0 + 5000, k), o("y", T0 + 5100, k)], rows, T0 + 5200);
  assert.deepEqual(gap.orphans.map((x) => x[0]), ["x", "y"]); assert.equal(gap.since, T0 + 5000);
  // A counter that went back starts that pool again; a pool seen first takes earlier points from its seed.
  const back = extendChainOrphans(c, [], rows.map((r) => r.id === KRYPTEX ? { ...r, lifetimeBlocks: 10 } : r), T0 + 7200);
  assert.deepEqual(back.counters[KRYPTEX], [[T0 + 7200, 10]]);
  const seeded = extendChainOrphans(null, [], [{ id: "p", name: "P", solo: false, lifetimeBlocks: 90 }], T0 + 10 * DAY,
    () => [[T0 + 2 * DAY, 10], [T0 + 5 * DAY, 40], [T0 + 9 * DAY, 80]]);
  assert.deepEqual(seeded.counters.p, [[T0 + 2 * DAY, 10], [T0 + 5 * DAY, 40], [T0 + 9 * DAY, 80], [T0 + 10 * DAY, 90]]);
});

test("chain orphans: F2Pool's coinbase-checked address names its orphans; the explorer's lifetime count gives it a rate", () => {
  const F2 = "https://www.f2pool.com/", f2 = "prl1prsmhnjnphz4ll4v9lhg8nhr0tv3v7g8sl6qkuyqmnwkq7rhs9c2qqak0rr";
  const rows = [{ id: F2, name: "F2Pool", solo: false, lifetimeBlocks: 228 }];
  const f = { hash: "f", height: 130988, detected_at: T0 - 60, reward: 1, branchlen: 1, miner: f2 };
  const c = extendChainOrphans(null, [f, { hash: "u", height: 130989, detected_at: T0 - 30, reward: 1, branchlen: 1, miner: "prl1punknown" }], rows, T0);
  assert.deepEqual(c.orphans.map((x) => [x[0], x[3]]), [["f", F2], ["u", null]]);
  assert.deepEqual(c.counters, { [F2]: [[T0, 228]] });
  // A day later, 22 more blocks on chain and one more orphan: only orphans after the first counter point count.
  const later = extendChainOrphans(c, [f, { hash: "g", height: 131300, detected_at: T0 + DAY / 2, reward: 1, branchlen: 1, miner: f2 }],
    [{ ...rows[0], lifetimeBlocks: 250 }], T0 + DAY + 60);
  assert.deepEqual(chainOrphanWindow(later, F2, T0 + DAY + 60), { start: T0, end: T0 + DAY + 60, blocks: 23, orphans: 1, source: "chain" });
});

test("chain orphans: a history seeds counter points back to its last hole, an hour apart", () => {
  // Readings every five minutes, a block every ten: three hours, a two-hour gap in which the pool
  // found 30 blocks, then three more hours.
  let h = null, blocks = 1000;
  const read = (ts) => { h = extendPPLNSHistory(h, "alpha", "AlphaPool", { ts, hashPH: 1, unit: 100, reward: 1, fee: 2, blocks }); };
  for (let ts = T0; ts <= T0 + 3 * 3600; ts += 300) { read(ts); if ((ts - T0) % 600 === 300) blocks++; }
  blocks += 30;
  const after = T0 + 5 * 3600;
  for (let ts = after; ts <= after + 3 * 3600; ts += 300) { read(ts); if ((ts - after) % 600 === 300) blocks++; }
  const pts = counterSeed(h, null, after + 4 * 3600);
  // Nothing from before the gap: those counts would be 30 too high.
  assert.deepEqual(pts.map((p) => p[0]), [after, after + 3600, after + 7200, after + 3 * 3600]);
  assert.deepEqual(pts.map((p) => p[1]), [h.last.blocks - 18, h.last.blocks - 12, h.last.blocks - 6, h.last.blocks]);
  // A history that ends in a hole seeds only its last reading.
  const holed = extendPPLNSHistory(h, "alpha", "AlphaPool", { ...h.last, ts: h.last.ts + 3600, blocks: h.last.blocks + 4 });
  assert.deepEqual(counterSeed(holed, null, holed.last.ts + 60), [[holed.last.ts, holed.last.blocks]]);
});

test("chain orphans: a PPS pool with no history starts its counter from its row's 24-hour count; the explorer is not read", async () => {
  const env = makeEnv(), id = "https://prl.kryptex.network/", end = T0 + 3 * DAY; setNow(end);
  const kryptex = { id, name: "Kryptex", solo: false, hashrate: 1e15, lifetimeBlocks: 5000, source: "lordofpearls", sampleDays: 1, blocksSample: 250,
    payouts: [{ scheme: "PPS+", solo: false, fee: 3, grossPerPH: 100, realFeePercent: null }] };
  const recent = [1, 2, 3].map((i) => ({ hash: `k${i}`, height: i, detected_at: end - i * 3600, miner: "x", pool: { url: id } }))
    .concat([{ hash: "old", height: 0, detected_at: end - 2 * DAY, miner: "x", pool: { url: id } }]);
  const fetchJSON = async (url) => url.includes("lordofpearls") ? { orphans: { recent } } : {};
  await recordPPLNSSnapshot(env.DB, snapshot(end, { rows: [kryptex] }), fetchJSON);
  const stored = JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:chain-orphans:v1'").v);
  assert.deepEqual(stored.counters[id], [[end - DAY, 4750], [end, 5000]]);
  // The explorer's orphan list is not read any more (2026-11-18); without our node, no rate (nor a summary row for this PPS pool).
  assert.equal(stored.orphans.length, 0);
  const summary = env.DB.one("SELECT v FROM kv WHERE k='public:pool-luck:v1'");
  assert.equal(summary ? JSON.parse(summary.v).rows.find((r) => r.id === id)?.orphans ?? null : null, null);
});

test("chain orphans: a week's rate is orphans ÷ (chain blocks + orphans); the higher of the pool's and the chain's is served", async () => {
  const end = T0 + 9 * DAY, id = "https://prl.kryptex.network/";
  // Ten blocks an hour on chain for nine days; an orphan every 50 blocks the explorer saw.
  const counters = { [id]: Array.from({ length: 9 * 24 + 1 }, (_, h) => [T0 + h * 3600, 1000 + 10 * h]) };
  const orphans = Array.from({ length: 9 * 24 * 10 / 50 }, (_, i) => [`h${i}`, T0 + i * 5 * 3600 + 1, i, id]);
  const chain = { since: T0, orphans, counters };
  const w = chainOrphanWindow(chain, id, end);
  assert.equal(w.start, end - 7 * DAY); assert.equal(w.source, "chain");
  assert.equal(w.orphans, 7 * 24 / 5 | 0); assert.equal(w.blocks, 7 * 24 * 10 + w.orphans);
  // Not before a day of counters, nor when the explorer's list starts late, nor from under 20 blocks.
  assert.equal(chainOrphanWindow({ ...chain, counters: { [id]: counters[id].slice(-20) } }, id, end), null);
  assert.equal(chainOrphanWindow({ ...chain, since: end - 3600 }, id, end), null);
  assert.equal(chainOrphanWindow({ since: T0, orphans: [], counters: { [id]: [[end - 2 * DAY, 0], [end, 10]] } }, id, end), null);
  assert.equal(chainOrphanWindow(chain, "other", end), null);

  // Through the snapshot (no node here): the explorer's orphans are not served. Lucky keeps its own
  // list's none, Kryptex (PPS, no list) gets nothing, HeroMiners its own list's.
  const env = makeEnv(); setNow(end);
  const put = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), end).run();
  const lucky = { ...row, id: LUCKY, name: "Lucky Pool", lifetimeBlocks: point(end).blocks };
  const hero = { ...row, id: "https://pearl.herominers.com/", name: "HeroMiners", lifetimeBlocks: point(end).blocks };
  const kryptex = { id, name: "Kryptex", solo: false, hashrate: 1e15, lifetimeBlocks: 1000 + 10 * 9 * 24,
    payouts: [{ scheme: "PPS+", solo: false, fee: 3, grossPerPH: 100, realFeePercent: null }] };
  await put(`public:effort:${LUCKY}`, effortFor(end, { since: end - 7 * DAY }));
  const heroList = effortFor(end, { since: end - 7 * DAY }); heroList.blocks = heroList.blocks.map((b, i) => i % 10 ? b : [b[0], b[1], b[2], 1]);
  await put("public:effort:https://pearl.herominers.com/", heroList);
  const luckyCounters = Array.from({ length: 8 * 24 + 1 }, (_, h) => [end - 8 * DAY + h * 3600, point(end - 8 * DAY + h * 3600).blocks]);
  await put("public:chain-orphans:v1", { since: T0, orphans: [...orphans, ["l1", end - DAY, 1, LUCKY], ["l2", end - 2 * DAY, 2, LUCKY],
    ["hh", end - DAY, 3, "https://pearl.herominers.com/"]], counters: { ...counters, [LUCKY]: luckyCounters, "https://pearl.herominers.com/": luckyCounters } });
  const saved = snapshot(end, { rows: [lucky, hero, kryptex] });
  await recordPPLNSSnapshot(env.DB, saved);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind("public:overview:v1", JSON.stringify(saved), end).run();
  const rows = (await call(env, "GET", "/v1/pools")).body.rows, by = (x) => rows.find((r) => r.id === x);
  assert.equal(by(LUCKY).orphans.source, "pool"); assert.equal(by(LUCKY).orphans.orphans, 0);
  assert.equal(by(id).orphans, null); assert.equal(by(id).luck, null);
  assert.equal(by("https://pearl.herominers.com/").orphans.source, "pool"); assert.ok(by("https://pearl.herominers.com/").orphans.orphans > 1);
  assert.ok(!JSON.stringify(rows).includes("counters"));
});

test("luck: shared-reward contracts are sampled, including an unnamed scheme; PPS, PPS+, FPPS and SOLO are not", () => {
  const scheme = (...names) => sharedPayout({ solo: false, payouts: names.map((n) => ({ scheme: n, solo: false, fee: 1 })) })?.scheme;
  assert.equal(scheme("PPLNS"), "PPLNS");
  assert.equal(scheme("PROP"), "PROP");
  assert.equal(scheme(null), null);                     // PearlHash: the explorer names no scheme
  assert.equal(scheme("PPS", "PPLNS"), "PPLNS");        // Pearl Fortune's two contracts
  for (const name of ["PPS", "PPS+", "FPPS", "SOLO", " pps "]) assert.equal(scheme(name), undefined);
  assert.equal(sharedPayout({ solo: true, payouts: [{ scheme: "PPLNS", fee: 1 }] }), null);
  assert.deepEqual(pplnsPoint(snapshot(), { ...row, payouts: [{ scheme: null, solo: false, fee: 2 }] }), point(T0));
});

// PearlHash: delisted at its request (2026-11-17); its record goes on for the owner's delisted view (overview.js).
test("PearlHash: per UTC day, the blocks found and the blocks its share rate and its display each predict", () => {
  // Difficulty 1000; a share rate of 0.01 units a second predicts 0.01 × 300 / 1000 = 0.003 blocks in five minutes.
  const p = (ts, blocks, changes = {}) => ({ ts, blocks, diffRate: .01, display: .01 * 2 ** 48 * .915, difficulty: 1000, ...changes });
  let w;
  for (let ts = T0; ts <= T0 + DAY; ts += 300) w = extendPearlHashWork(w, p(ts, 1000 + Math.floor((ts - T0) / 30000)));
  assert.equal(w.days.length, 2);
  const [d0, d1] = w.days;
  assert.equal(d0[0], T0); assert.equal(d0[1], DAY - 300); assert.equal(d1[0], T0 + DAY); assert.equal(d1[1], 300);
  near(d0[3], .01 * (DAY - 300) / 1000); near(d0[4], d0[3] * .915);
  assert.equal(d0[2] + d1[2], 2);
  // A gap, a counter that went back or a jump leaves the interval out but keeps the point.
  const end = w.last.ts;
  for (const next of [p(end + 1801, 1002), p(end + 300, 1000), p(end + 300, 1100)]) {
    const v = extendPearlHashWork(w, next);
    assert.deepEqual(v.days, w.days); assert.equal(v.last.ts, next.ts);
  }
  // Repeated or older points and unreadable values change nothing.
  assert.equal(extendPearlHashWork(w, p(end, 1002)), w);
  assert.equal(extendPearlHashWork(w, p(end + 300, 1002, { diffRate: null })), w);
  // Sixty days are kept.
  let long;
  for (let ts = T0; ts <= T0 + 70 * DAY; ts += 1800) long = extendPearlHashWork(long, p(ts, 1000));
  assert.ok(long.days.length <= 61 && long.days[0][0] >= T0 + 10 * DAY - DAY);
});

test("PearlHash: a snapshot uses its own /api/stats read (else asks under its budget) and stores the day totals", async () => {
  const env = makeEnv(), end = T0 + DAY;
  const ph = { ...row, id: "https://pearlhash.xyz/", name: "PearlHash", payouts: [{ scheme: "PROP", solo: false, fee: 1 }] };
  const asked = [];
  const fetchJSON = async (url, budget) => { if (url === NODE_BLOCKS) return {}; asked.push([url, budget]); return { hashrate: 1.4e19, hashrate_diff_5m: 54000 }; };
  const stored = () => JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:pearlhash-work:v1'")?.v || "null");
  const snap = (ts, blocks) => snapshot(ts, { rows: [{ ...ph, lifetimeBlocks: blocks }], network: { ts, prlPerTHDay: .1, reward: 1, difficulty: 4e7 } });
  setNow(end); await recordPPLNSSnapshot(env.DB, snap(end, 500), fetchJSON);
  assert.deepEqual(asked, [["https://pearlhash.xyz/api/stats", "PearlHash"]]);
  assert.deepEqual(stored().days, []); assert.equal(stored().last.diffRate, 54000);
  // The snapshot's own read of /api/stats is used as it is.
  setNow(end + 300); await recordPPLNSSnapshot(env.DB, snap(end + 300, 501), fetchJSON,
    { "https://pearlhash.xyz/api/stats": { hashrate: 1.4e19, hashrate_diff_5m: 54000 } });
  assert.equal(asked.length, 1);
  const [d] = stored().days;
  assert.equal(d[0], end); assert.equal(d[1], 300); assert.equal(d[2], 1);
  near(d[3], 54000 * 300 / 4e7); near(d[4], 1.4e19 * 300 / (4e7 * 2 ** 48));
  // No fetcher (a cached read) or a failed read: nothing recorded, nothing else disturbed.
  await recordPPLNSSnapshot(env.DB, snap(end + 600, 502));
  assert.equal(stored().last.ts, end + 300);
  setNow(end + 900); await recordPPLNSSnapshot(env.DB, snap(end + 900, 503), async () => { throw new Error("busy"); });
  assert.equal(stored().last.ts, end + 300);
  // Never in the public answer.
  const { pplns, luck } = await readPoolLuck(env.DB, end + 900);
  assert.ok(!JSON.stringify({ pplns, luck: [...luck] }).includes("diffRate"));
});

test("PearlHash: once five complete UTC days are recorded, the summary carries its block-count estimate", async () => {
  const env = makeEnv(), ph = { ...row, id: "https://pearlhash.xyz/", name: "PearlHash", payouts: [{ scheme: "PROP", solo: false, fee: 1, grossPerPH: 80, realFeePercent: null }] };
  // 125 blocks of work a day in shares for 80 found; PearlHash's own display is ignored by the rolling estimate.
  const fetchJSON = async (url) => url === NODE_BLOCKS ? {} : { hashrate: 80 * 4e7 * 2 ** 48 / DAY, hashrate_diff_5m: 125 * 4e7 / DAY };
  const snap = (ts) => snapshot(ts, { rows: [{ ...ph, lifetimeBlocks: point(ts).blocks }], network: { ts, prlPerTHDay: .1, reward: 1, difficulty: 4e7 } });
  for (let ts = T0; ts <= T0 + 6 * DAY; ts += 300) { setNow(ts); await recordPPLNSSnapshot(env.DB, snap(ts), fetchJSON); }
  const { pplns } = await readPoolLuck(env.DB, T0 + 6 * DAY);
  assert.deepEqual(pplns.map((m) => m.pool), ["PearlHash"]);
  assert.equal(pplns[0].theoryBasis, "accepted_share_work");
  near(pplns[0].ratio, .99 * 0.64, 2e-3);
  assert.equal(pplns[0].shareYield, undefined);
  // A cached read (no fetcher) still uses the stored record.
  setNow(T0 + 6 * DAY + 300); await recordPPLNSSnapshot(env.DB, snap(T0 + 6 * DAY + 300));
  near((await readPoolLuck(env.DB, T0 + 6 * DAY + 300)).pplns[0].ratio, .99 * 0.64, 2e-3);
});

test("cost estimate: PPLNS and PROP by name; nothing else, an unnamed scheme included", async () => {
  const pay = (scheme, extra = {}) => ({ scheme, solo: false, fee: 1, ...extra });
  const pearlhash = { id: "https://pearlhash.xyz/", name: "PearlHash", solo: false };
  for (const name of ["PPLNS", " pplns ", "PROP", "prop"]) assert.equal(costEstimated(row, pay(name)), true, name);
  // PearlHash's unnamed scheme had one until it was delisted (2026-11-17).
  assert.equal(costEstimated(pearlhash, pay(null)), false);
  assert.equal(costEstimated(pearlhash, pay("")), false);
  assert.equal(costEstimated(row, pay(null)), false);                     // an unnamed scheme elsewhere
  for (const name of ["PPS", "PPS+", "FPPS", "SOLO", "PPLNT"]) assert.equal(costEstimated(row, pay(name)), false, name);
  assert.equal(costEstimated({ ...row, solo: true }, pay("PROP")), false);
  assert.equal(costEstimated(row, pay("PROP", { solo: true })), false);
  assert.equal(costEstimated(row, null), false);
  // Six days of samples: the summary carries an estimate for a PROP pool that publishes its blocks'
  // effort; an unnamed scheme (PearlHash's, or elsewhere) gets none.
  const env = makeEnv(), propPool = "https://pearl.luckypool.io/", rows = [
    { ...row, id: propPool, name: "Lucky Pool", payouts: [pay("PROP", { fee: 2, grossPerPH: 80, realFeePercent: null })] },
    { ...row, id: pearlhash.id, name: "PearlHash", payouts: [pay(null, { fee: 2, grossPerPH: 80, realFeePercent: null })] },
    { ...row, id: "unnamed", name: "Unnamed", payouts: [pay(null, { fee: 2, grossPerPH: 80, realFeePercent: null })] }];
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:effort:${propPool}`, JSON.stringify(effortFor(T0 + 6 * DAY)), T0).run();
  for (let ts = T0; ts <= T0 + 6 * DAY; ts += 300) {
    setNow(ts);
    await recordPPLNSSnapshot(env.DB, snapshot(ts, { rows: rows.map((r) => ({ ...r, lifetimeBlocks: 1000 + Math.floor((ts - T0) / 1080) })) }));
  }
  const { pplns, luck } = await readPoolLuck(env.DB, T0 + 6 * DAY);
  assert.deepEqual(pplns.map((m) => m.pool), ["Lucky Pool"]);
  near((1 - pplns[0].ratio) * 100, 2);
  assert.equal(luck.size, 3);
});

test("luck: each window needs 90% of its span observed; ratio, gross and theory per PH·day", () => {
  // 80 blocks a day where the work should find 100.
  const check = (w, span) => {
    near(w.ratio, .8); near(w.grossPerPH, 80); near(w.theoreticalPerPH, 100);
    near(w.expectedBlocks, 100 * span / DAY); assert.equal(w.blocks, 80 * span / DAY);
  };
  assert.deepEqual(luckWindows(history(.5), T0 + .5 * DAY), {});
  const day = luckWindows(history(3), T0 + 3 * DAY);
  assert.deepEqual(Object.keys(day), ["24h"]); check(day["24h"], DAY);
  const all = luckWindows(history(15), T0 + 15 * DAY);
  assert.deepEqual(Object.keys(all), ["24h", "7d", "14d"]);
  check(all["24h"], DAY); check(all["7d"], 7 * DAY);
  assert.ok(all["14d"].covered >= .9 * 14 * DAY && all["14d"].end - all["14d"].start <= 14 * DAY);
  near(all["14d"].ratio, .8, 1e-3);
  // A three-hour hole in the last day: the day is too incomplete, the week is not.
  let h = history(8);
  for (let ts = h.last.ts + 3 * 3600; ts <= T0 + 9 * DAY; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts));
  assert.deepEqual(Object.keys(luckWindows(h, h.last.ts)), ["7d"]);
  // Stale or future histories publish nothing.
  assert.deepEqual(luckWindows(history(3), T0 + 3 * DAY + 1801), {});
  assert.deepEqual(luckWindows(history(3), T0 + 3 * DAY - 61), {});
});

test("luck: segments recorded before gross and work were stored derive them from the pool's fee and yield", () => {
  const fresh = history(8);
  const old = structuredClone(fresh);
  for (const s of old.segments) { delete s.grossPRL; delete s.work; }
  const a = luckWindows(fresh, fresh.last.ts), b = luckWindows(old, old.last.ts);
  for (const name of ["24h", "7d"]) for (const k of ["ratio", "grossPerPH", "theoreticalPerPH", "expectedBlocks"]) near(a[name][k], b[name][k]);
  // New observations never merge into an old segment, whose totals would lose the new fields.
  const next = extendPPLNSHistory(old, "alpha", "AlphaPool", point(old.last.ts + 300));
  assert.equal(next.segments.length, old.segments.length + 1);
  assert.equal(next.segments.at(-1).work, 300 / DAY);
  assert.equal(next.segments.at(-2).work, undefined);
});

test("luck: frequent holes keep the history bounded and valid", () => {
  let h = history(1), ts = h.last.ts;
  // A hole, then one observed interval, for two weeks: hundreds of short segments.
  while (ts < T0 + 15 * DAY) {
    ts += 1801; h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts));
    ts += 300; h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts));
  }
  assert.ok(h.segments.length <= 400 && h.segments.length >= 399);
  // Still a valid history: extending it keeps the segments instead of starting over.
  const next = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts + 300));
  assert.ok(next.segments.length >= 399 && next.segments.length <= 400);
  assert.equal(next.segments.at(-1).end, ts + 300);
});

test("luck: a renamed pool keeps its history — Pearlski's samples carry on as Jetski", async () => {
  const old = { ...history(6), id: "jetski", pool: "Pearlski" };
  const next = extendPPLNSHistory(old, "jetski", "Jetski", point(old.last.ts + 300));
  assert.equal(next.pool, "Jetski");
  assert.equal(next.segments.at(-1).end, old.last.ts + 300);
  assert.ok(next.segments.length >= old.segments.length);
  // A cached read (no new work) still moves the stored history to the new name, once.
  const same = extendPPLNSHistory(old, "jetski", "Jetski", old.last);
  assert.notEqual(same, old);
  assert.deepEqual(same, { ...old, pool: "Jetski" });
  assert.equal(extendPPLNSHistory(same, "jetski", "Jetski", old.last), same);
  // Only that rename: any other name change still starts over, and it never runs backwards.
  assert.deepEqual(extendPPLNSHistory(old, "jetski", "Other", point(old.last.ts + 300)).segments, []);
  assert.deepEqual(extendPPLNSHistory({ ...old, pool: "Jetski" }, "jetski", "Pearlski", point(old.last.ts + 300)).segments, []);
  assert.deepEqual(extendPPLNSHistory({ ...old, pool: "constructor" }, "jetski", "Jetski", point(old.last.ts + 300)).segments, []);

  // A summary recorded under the old name serves the renamed row until the next snapshot.
  const env = makeEnv(), end = T0 + 8 * DAY; setNow(end);
  const ski = { id: "jetski", name: "Jetski", solo: false, hashrate: 1e15, lifetimeBlocks: point(end).blocks,
    payouts: [{ scheme: "PPLNS", solo: false, fee: 2, grossPerPH: 80, realFeePercent: null }] };
  // What the old code left behind: the history and the summary, both under "Pearlski".
  const kept = { ...historyTo(end), id: "jetski", pool: "Pearlski" };
  const put = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), end).run();
  await put("public:pplns:jetski", kept);
  await put("public:pool-luck:v1", { ts: end, rows: [{ id: "jetski", pool: "Pearlski", luck: luckWindows(kept, end), pplns: pplnsMeasurement(kept, end, effortFor(end)) }] });
  const read = await readPoolLuck(env.DB, end);
  assert.equal(read.luck.get("jetski").pool, "Jetski");
  assert.equal(read.pplns[0].pool, "Jetski");
  const { attachLuck } = await import("../src/pplns.js");
  near(attachLuck({ rows: [ski] }, read.luck).rows[0].luck["7d"].ratio, .8);
  assert.equal(attachLuck({ rows: [{ ...ski, name: "Other" }] }, read.luck).rows[0].luck, null);
  // The next snapshot under the new name keeps every recorded segment.
  const before = JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind("public:pplns:jetski").first()).v);
  setNow(end + 300);
  await recordPPLNSSnapshot(env.DB, snapshot(end + 300, { rows: [{ ...ski, lifetimeBlocks: point(end + 300).blocks }] }));
  const after = JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind("public:pplns:jetski").first()).v);
  assert.equal(after.pool, "Jetski");
  assert.ok(after.segments.length >= before.segments.length && after.segments[0].start === before.segments[0].start);
});

test("luck: windows reach the API by id and pool name, from a recorded summary that expires with the snapshot", async () => {
  const env = makeEnv(), end = T0 + 8 * DAY; setNow(end);
  const hash = { id: "hash", name: "Unnamed Pool", solo: false, hashrate: 1e15, lifetimeBlocks: point(end).blocks,
    payouts: [{ scheme: null, solo: false, fee: 1, grossPerPH: 70, realFeePercent: null }] };
  const pps = { id: "kryptex", name: "Kryptex", solo: false, hashrate: 1e15, lifetimeBlocks: point(end).blocks,
    payouts: [{ scheme: "PPS+", solo: false, fee: 3, grossPerPH: 100, realFeePercent: null }] };
  const store = (id, pool) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)")
    .bind(`public:pplns:${id}`, JSON.stringify({ ...historyTo(end - 300), id, pool }), end).run();
  await store(LUCKY, "Lucky Pool"); await store("hash", "Unnamed Pool"); await store("kryptex", "Kryptex");
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:effort:${LUCKY}`, JSON.stringify(effortFor(end, { effort: 1.1 })), end).run();
  const saved = snapshot(end, { rows: [{ ...row, id: LUCKY, name: "Lucky Pool", lifetimeBlocks: point(end).blocks }, hash, pps] });
  await recordPPLNSSnapshot(env.DB, saved);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind("public:overview:v1", JSON.stringify(saved), end).run();
  const rows = (await call(env, "GET", "/v1/pools")).body.rows;
  const by = (id) => rows.find((r) => r.id === id);
  assert.deepEqual(Object.keys(by(LUCKY).luck), ["24h", "7d"]);
  // Luck stays in the luck windows; Real Cost is fee and lost work: 0.8 blocks for 1.1 blocks' work
  // each is luck 0.909, and 0.88 of the displayed work became shares.
  near(by(LUCKY).luck["7d"].ratio, .8);
  near(by(LUCKY).payouts[0].realFeePercent, (1 - .98 * .88) * 100, 1e-6);
  // An unnamed scheme gets luck but no PPLNS cost estimate; a PPS row gets neither.
  near(by("hash").luck["7d"].ratio, .8);
  assert.equal(by("hash").payouts[0].realFeePercent, null);
  assert.equal(by("kryptex").luck, null);
  // The summary is keyed by id and checked against the row's name.
  const luck = (await readPoolLuck(env.DB, end)).luck;
  assert.equal(luck.get("hash").pool, "Unnamed Pool");
  const { attachLuck } = await import("../src/pplns.js");
  assert.equal(attachLuck({ rows: [{ ...hash, name: "Renamed" }] }, luck).rows[0].luck, null);
  // Half an hour without a recorded snapshot and nothing is served.
  assert.equal((await readPoolLuck(env.DB, end + 1801)).luck.size, 0);
  assert.deepEqual((await readPoolLuck(env.DB, end + 1801)).pplns, []);
});

test("orphans: a pool's own blocks over the last week, with its daily totals while its list is short", () => {
  const end = T0 + 9 * DAY;
  // A list longer than the week, each block followed by one that lost the race: half are orphans.
  const full = orphanWindow(effortFor(end, { orphans: true }), end);
  assert.equal(full.start, end - 7 * DAY); assert.equal(full.end, end);
  assert.equal(full.blocks, 2 * full.orphans); assert.equal(full.orphans, 561); // 7 × 80, and one exactly at the start
  // Counted only from where the list is complete; our own sampling plays no part.
  const recent = effortFor(end, { since: end - 2 * DAY });
  assert.deepEqual(orphanWindow(recent, end), { start: end - 2 * DAY, end, blocks: recent.blocks.length, orphans: 0, source: "pool" });
  // Fewer than 20 blocks, or less than a day, or nothing readable: no rate.
  assert.equal(orphanWindow(effortFor(end, { since: end - 5 * 3600 }), end), null);
  const dense = { since: end - 3600, blocks: Array.from({ length: 30 }, (_, i) => [100 + i, end - 3500 + i * 100, 1, i % 2]) };
  assert.equal(orphanWindow(dense, end), null);
  for (const bad of [null, { since: end, blocks: [] }, { since: end, blocks: [[1, end, 1, 2]] }]) assert.equal(orphanWindow(bad, end), null);
  // Lucky Pool: its daily totals stand in for the whole days before a short list.
  const since = T0 + 7 * DAY + 3600, list = effortFor(end, { since }).blocks;
  const days = [2, 3, 4, 5, 6, 7].map((d) => [T0 + d * DAY, 80, 100, 2]);
  const onFirstDay = list.filter((b) => b[1] < T0 + 8 * DAY).length;
  assert.deepEqual(orphanWindow({ since, blocks: list, days }, end),
    { start: T0 + 2 * DAY, end, blocks: 5 * 80 + (80 - onFirstDay) + list.length, orphans: 12, source: "pool" });
  // A missing day: the list alone.
  assert.equal(orphanWindow({ since, blocks: list, days: days.filter((d) => d[0] !== T0 + 4 * DAY) }, end).start, since);
  // What a summary may serve.
  const ok = { start: end - 7 * DAY, end, blocks: 100, orphans: 3 };
  assert.ok(validOrphans(ok, end));
  for (const changes of [{ orphans: 101 }, { orphans: -1 }, { blocks: 19, orphans: 0 }, { blocks: 1.5 }, { start: end - 3600 },
    { start: end - 8 * DAY }, { end: end - 1801, start: end - 1801 - 7 * DAY }]) assert.equal(validOrphans({ ...ok, ...changes }, end), false);
});

test("orphans: rows with a pool block list carry its orphan count; the others carry null", async () => {
  const env = makeEnv(), end = T0 + 8 * DAY; setNow(end);
  const pps = { id: "kryptex", name: "Kryptex", solo: false, hashrate: 1e15, lifetimeBlocks: point(end).blocks,
    payouts: [{ scheme: "PPS+", solo: false, fee: 3, grossPerPH: 100, realFeePercent: null }] };
  const other = { ...row, id: "other", name: "Other", lifetimeBlocks: point(end).blocks };
  const put = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), end).run();
  await put(`public:pplns:${LUCKY}`, { ...historyTo(end - 300), id: LUCKY, pool: "Lucky Pool" });
  await put("public:pplns:other", { ...historyTo(end - 300), id: "other", pool: "Other" });
  // Every 20th block lost the race.
  const effort = effortFor(end, { since: end - 7 * DAY });
  effort.blocks = effort.blocks.map((b, i) => i % 20 ? b : [b[0], b[1], b[2], 1]);
  await put(`public:effort:${LUCKY}`, effort);
  const saved = snapshot(end, { rows: [{ ...row, id: LUCKY, name: "Lucky Pool", lifetimeBlocks: point(end).blocks }, other, pps] });
  await recordPPLNSSnapshot(env.DB, saved);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind("public:overview:v1", JSON.stringify(saved), end).run();
  const rows = (await call(env, "GET", "/v1/pools")).body.rows, by = (id) => rows.find((r) => r.id === id);
  assert.deepEqual(by(LUCKY).orphans, { start: end - 7 * DAY, end, blocks: effort.blocks.length, orphans: Math.ceil(effort.blocks.length / 20), source: "pool" });
  assert.equal(by("other").orphans, null);   // no block list of its own, and no chain record yet
  assert.equal(by("kryptex").orphans, null); // PPS: nothing recorded yet
  assert.ok(by("other").luck);               // its luck is unaffected
  // Checked against the row's name; a SOLO row never gets one; expires with the summary.
  const luck = (await readPoolLuck(env.DB, end)).luck;
  assert.equal(attachLuck({ rows: [{ ...by(LUCKY), name: "Renamed" }] }, luck).rows[0].orphans, null);
  assert.equal(attachLuck({ rows: [{ ...by(LUCKY), solo: true }] }, luck).rows[0].orphans, null);
  assert.equal((await readPoolLuck(env.DB, end + 1801)).luck.size, 0);
  // A summary holding only an orphan count still serves it, with no luck windows.
  await put("public:pool-luck:v1", { ts: end, rows: [{ id: LUCKY, pool: "Lucky Pool", luck: {}, pplns: null, orphans: { start: end - 2 * DAY, end, blocks: 40, orphans: 1 } }] });
  const only = attachLuck({ rows: [by(LUCKY)] }, (await readPoolLuck(env.DB, end)).luck).rows[0];
  assert.equal(only.luck, null); assert.deepEqual(only.orphans, { start: end - 2 * DAY, end, blocks: 40, orphans: 1, source: "pool" });
});

// ── Orphans read off the chain by our own node ──
const H = (c) => c.repeat(64);
/// What chainwatch publishes: a main-chain block every 1,080 s for each miner over 8 days before `end`.
const nodeBlocks = (end, { miners = ["prl1plucky"], stale = [], from = end - 8 * DAY } = {}) => {
  const blocks = [];
  for (let ts = from, h = 1; ts <= end; ts += 1080, h++) miners.forEach((_, i) => blocks.push([h * miners.length + i, ts, i]));
  return { v: 1, ts: end - 30, tip: { height: blocks.at(-1)[0], time: blocks.at(-1)[1] }, from, miners, blocks, stale };
};

test("node orphans: a pool's side-branch blocks ÷ all its blocks over the week, by payout address", () => {
  const end = T0 + 30 * DAY, owners = { prl1plucky: LUCKY, prl1pkrypt: "https://prl.kryptex.network/" };
  const node = nodeBlocks(end, { miners: ["prl1plucky", "prl1pkrypt", "prl1psolo"],
    stale: [[H("a"), 7, end - DAY, 0], [H("b"), 9, end - 2 * DAY, 1], [H("c"), 11, end - 8 * DAY, 0], [H("d"), 13, end - DAY, null]] });
  const chain = { since: end - 8 * DAY, orphans: [], counters: {}, owners };
  const kept = node.blocks.filter(([, ts, i]) => i === 0 && ts > end - 7 * DAY && ts <= end).length;
  // The week's one side-branch block of Lucky's (not the one eight days ago, nor one paying nobody).
  assert.deepEqual(nodeOrphanWindow(node, chain, LUCKY, end), { start: end - 7 * DAY, end, blocks: kept + 1, orphans: 1, source: "chain" });
  // Only what our node saw: the explorer's orphans add nothing (it once listed a block that stayed on the main chain).
  const both = { ...chain, orphans: [[H("a"), end - DAY + 5, 7, LUCKY], [H("e"), end - 3 * DAY, 5, LUCKY], [H("f"), end - 3 * DAY, 6, "x"]] };
  assert.deepEqual(nodeOrphanWindow(node, both, LUCKY, end), { start: end - 7 * DAY, end, blocks: kept + 1, orphans: 1, source: "chain" });
  // A pool with no known address, a node that started under a day ago, a stale or malformed file: no window.
  assert.equal(nodeOrphanWindow(node, chain, "https://pearl.herominers.com/", end), null);
  assert.equal(nodeOrphanWindow(node, { ...chain, owners: undefined }, LUCKY, end), null);
  assert.equal(nodeOrphanWindow({ ...node, from: end - DAY / 2 }, chain, LUCKY, end), null);
  assert.equal(nodeOrphanWindow({ ...node, from: end - 2 * DAY }, chain, LUCKY, end).start, end - 2 * DAY);
  assert.equal(nodeOrphanWindow({ ...node, ts: end - 3600 }, chain, LUCKY, end), null);
  assert.equal(validNodeBlocks({ ...node, stale: [["zz", 1, end, 0]] }, end), false);
  assert.equal(validNodeBlocks({ ...node, blocks: [[1, end, 3]] }, end), false);
  assert.equal(validNodeBlocks({ ...node, v: 2 }, end), false);
  assert.equal(validNodeBlocks(node, end), true);
  // Under 20 blocks in the window: none.
  assert.equal(nodeOrphanWindow({ ...node, blocks: node.blocks.slice(-6) }, chain, LUCKY, end), null);
});

test("node orphans: addresses are named by the explorer and the checked list, and kept when it is away", () => {
  const rows = [{ id: LUCKY, name: "Lucky Pool", solo: false }, { id: "https://www.f2pool.com/", name: "F2Pool", solo: false },
    { id: "https://pearl.luckypool.io/solo", name: "Lucky Pool SOLO", solo: true }];
  const lop = { lifetime: { top: [{ address: "prl1plucky", pool: { url: "https://pearl.luckypool.io/" } }, { address: "prl1pnobody", pool: null }] },
    leaderboard: { top: [{ address: "prl1plucky2", pool: { url: "https://pearl.luckypool.io/" } }, { address: "prl1pgone", pool: { url: "https://gone.example/" } }] } };
  const owners = addressOwners(undefined, lop, rows);
  assert.deepEqual(owners, { prl1prsmhnjnphz4ll4v9lhg8nhr0tv3v7g8sl6qkuyqmnwkq7rhs9c2qqak0rr: "https://www.f2pool.com/",
    prl1plucky: LUCKY, prl1plucky2: LUCKY });
  // Without the explorer the last owners stay; a new name wins over an old one.
  assert.deepEqual(addressOwners(owners, null, rows), owners);
  assert.equal(addressOwners(owners, { lifetime: { top: [{ address: "prl1plucky", pool: { url: "https://www.f2pool.com/" } }] } }, rows).prl1plucky,
    "https://www.f2pool.com/");
});

test("node orphans: through the snapshot the node's rate is served, a tie is labelled chain, the explorer is never read", async () => {
  const end = T0 + 30 * DAY, hero = "https://pearl.herominers.com/";
  const lucky = { ...row, id: LUCKY, name: "Lucky Pool", lifetimeBlocks: 5000 };
  const heroRow = { ...row, id: hero, name: "HeroMiners", lifetimeBlocks: 4000 };
  const owners = { prl1plucky: LUCKY, prl1phero: hero };
  const run = async (node, lists = {}) => {
    const env = makeEnv(); setNow(end);
    const put = (k, v) => env.DB.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(k, JSON.stringify(v), end).run();
    for (const [id, list] of Object.entries(lists)) await put(`public:effort:${id}`, list);
    // The payout addresses the record already names (learnOwners, or the explorer's names before 2026-11-18).
    await put("public:chain-orphans:v1", { since: end - 8 * DAY, orphans: [], counters: {}, owners });
    const asked = [];
    const fetchJSON = async (url) => {
      asked.push(url);
      if (url === NODE_BLOCKS) { if (!node) throw new Error("down"); return node; }
      return {};
    };
    await recordPPLNSSnapshot(env.DB, snapshot(end, { rows: [lucky, heroRow] }), fetchJSON);
    const summary = JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:pool-luck:v1'").v);
    return { by: (id) => summary.rows.find((r) => r.id === id)?.orphans ?? null, asked,
      stored: JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:chain-orphans:v1'").v) };
  };
  const node = nodeBlocks(end, { miners: ["prl1plucky", "prl1phero"], stale: [[H("a"), 7, end - DAY, 1]] });
  const week = (i) => node.blocks.filter(([, ts, m]) => m === i && ts > end - 7 * DAY).length;
  // Lucky's own list shows no orphan and neither does our node (the explorer's one is left out): the chain's figure, labelled chain.
  const ownLucky = effortFor(end, { since: end - 7 * DAY });
  let r = await run(node, { [LUCKY]: ownLucky });
  assert.ok(r.asked.includes(NODE_BLOCKS));
  assert.ok(!r.asked.some((u) => u.includes("lordofpearls")));
  assert.deepEqual(r.by(LUCKY), { start: end - 7 * DAY, end, blocks: week(0), orphans: 0, source: "chain" });
  assert.deepEqual(r.by(hero), { start: end - 7 * DAY, end, blocks: week(1) + 1, orphans: 1, source: "chain" });
  assert.deepEqual(r.stored.owners, { prl1plucky: LUCKY, prl1phero: hero });
  // A pool's own list with more orphans than the node saw keeps its own.
  const ownHero = { ...effortFor(end, { since: end - 7 * DAY }), sourceVersion: 2 }; ownHero.blocks = ownHero.blocks.map((b, i) => i % 10 ? b : [b[0], b[1], b[2], 1]);
  r = await run(node, { [hero]: ownHero });
  assert.equal(r.by(hero).source, "pool"); assert.ok(r.by(hero).orphans > 1);
  assert.equal(r.stored.orphans.length, 0); // the explorer's list is no longer kept
  // Node unreachable: Lucky's own list; HeroMiners, with none, gets no rate (the explorer's is not served).
  r = await run(null, { [LUCKY]: ownLucky });
  assert.equal(r.by(LUCKY).source, "pool"); assert.equal(r.by(LUCKY).orphans, 0);
  assert.equal(r.by(hero), null);
});

// ── Peryn: its own share totals by hour / UTC day stand in for per-block effort ──────────────

/// One app.peryn.ai/api/pool/live reply at `t`: every hour and day at `rate` H/s, its blocks by status.
const perynLive = (t, { rate = 1e15, total = 1000, orphaned = 0, hourly, generated = t } = {}) => {
  const hour = Math.floor(t / 3600) * 3600, day = Math.floor(t / DAY) * DAY, iso = (s) => new Date(s * 1000).toISOString();
  return { generatedAt: iso(generated),
    hourly: hourly ?? Array.from({ length: 25 }, (_, i) => ({ hour: iso(hour - (24 - i) * 3600).replace(".000", ""), hashrate: rate, blocks: 3 })),
    history: Array.from({ length: 14 }, (_, i) => ({ day: iso(day - (13 - i) * DAY).slice(0, 10), hashrate: rate, blocks: 70 })),
    blocks: { found: total - orphaned, byStatus: { submitted: 0, pending: 10, mature: total - orphaned - 10, orphaned, rejected: 0 } } };
};
/// A record of Peryn's work at `rate` H/s over (from, to], by hour or (`days`) by UTC day.
const perynRecord = (from, to, rate = 1e15, { days = false, counts = [] } = {}) => {
  const unit = days ? DAY : 3600, spans = [];
  for (let s = Math.floor(from / unit) * unit; s < to; s += unit) spans.push([s, Math.min(s + unit, to), rate]);
  return { v: 1, hours: days ? [] : spans, days: days ? spans : [], counts };
};

test("Peryn: its hourly and daily share totals and block counters are kept, the running hour replaced as it goes on", () => {
  const t = T0 + 10 * DAY + 1800, hour = Math.floor(t / 3600) * 3600;
  const first = extendPerynWork(undefined, perynLive(t, { total: 1000, orphaned: 10 }), t);
  assert.equal(first.hours.length, 25);
  assert.deepEqual(first.hours.at(-1), [hour, t, 1e15]); // the current hour, over the time it has run
  assert.deepEqual(first.hours[0], [hour - 24 * 3600, hour - 23 * 3600, 1e15]);
  assert.ok(first.days.every((d) => d[1] > t - 8 * DAY) && first.days.at(-1)[1] === t && first.days.length === 9);
  assert.deepEqual(first.counts, [[t, 1000, 10]]);
  // An hour later the hour that was running is whole; the counters keep a point an hour apart, and the latest.
  let r = first;
  for (let k = 1; k <= 14; k++) r = extendPerynWork(r, perynLive(t + k * 300, { total: 1000 + k, orphaned: 10 }), t + k * 300);
  assert.deepEqual(r.hours.find((h) => h[0] === hour), [hour, hour + 3600, 1e15]);
  assert.deepEqual(r.counts.map((c) => c[0]), [t, t + 12 * 300, t + 14 * 300]);
  assert.deepEqual(r.counts.at(-1), [t + 14 * 300, 1014, 10]);
  // A reply that is not fresh, or a time that does not move on: nothing changes.
  assert.equal(extendPerynWork(r, perynLive(t + 14 * 300, { generated: t }), t + 14 * 300), r);
  const same = extendPerynWork(r, perynLive(t + 14 * 300, { total: 1014, orphaned: 10 }), t + 14 * 300);
  assert.deepEqual(same.counts, r.counts);
  // A counter that went back starts the counters again; an hour list it cannot read keeps the hours stored.
  const reset = extendPerynWork(r, perynLive(t + 15 * 300, { total: 15, orphaned: 0, hourly: [{ hour: "soon", hashrate: 1 }] }), t + 15 * 300);
  assert.deepEqual(reset.counts, [[t + 15 * 300, 15, 0]]);
  assert.deepEqual(reset.hours, r.hours);
  // Kept for eight days.
  const later = extendPerynWork(r, perynLive(t + 9 * DAY), t + 9 * DAY);
  assert.ok(later.hours.every((h) => h[1] > t + DAY) && later.counts.every((c) => c[0] > t + DAY));
});

test("Peryn: its own orphan rate over the week comes from its block counters", () => {
  const t = T0 + 10 * DAY;
  const counts = Array.from({ length: 8 * 24 + 1 }, (_, h) => [t - 8 * DAY + h * 3600, 1000 + 3 * h, 10 + Math.floor(h / 24)]);
  const w = perynOrphanWindow(perynRecord(t - DAY, t, 1e15, { counts }), t);
  assert.deepEqual(w, { start: t - 7 * DAY, end: t, blocks: 7 * 24 * 3, orphans: 7, source: "pool" });
  // Under a day of counters, too few blocks, or counters that stopped: none.
  assert.equal(perynOrphanWindow(perynRecord(t - DAY, t, 1e15, { counts: counts.slice(-20) }), t), null);
  assert.equal(perynOrphanWindow(perynRecord(t - DAY, t, 1e15, { counts: counts.map(([ts, , o]) => [ts, 1000, o > 10 ? 10 : o]) }), t), null);
  assert.equal(perynOrphanWindow(perynRecord(t - DAY, t, 1e15, { counts: counts.slice(0, -2) }), t), null);
});

test("Peryn: luck is taken out by its own share totals — fee and orphans remain, a display above its shares is lost work", () => {
  const end = T0 + 7 * DAY, h = history(7); // 80 blocks a day on chain where the display (1 PH/s) expects 100, 2% fee
  const orphans = { start: end - 7 * DAY, end, blocks: 400, orphans: 4, source: "pool" };
  const cost = (record, o = orphans) => { const m = perynPPLNSMeasurement(h, record, o, end); return m && (1 - m.ratio) * 100; };
  // Its shares are its display: the chain's shortfall is luck. Left: the fee and 1% orphans (6 lost to 560 kept).
  const even = perynPPLNSMeasurement(h, perynRecord(T0, end), orphans, end);
  assert.equal(even.blocksSample, 560); assert.equal(even.orphans, 6); assert.equal(even.poolBlocks, 566);
  assert.equal(even.theoryBasis, "pool_effort"); assert.ok(validPPLNSMeasurement(even, end));
  near((1 - even.ratio) * 100, (1 - .98 * 560 / 566) * 100);
  // The same from its daily totals (the first week after release), or hours and days together.
  near(cost(perynRecord(T0, end, 1e15, { days: true })), (1 - .98 * 560 / 566) * 100);
  const mixed = { ...perynRecord(T0, end, 1e15, { days: true }), hours: perynRecord(end - 2 * DAY, end).hours };
  near(cost(mixed), (1 - .98 * 560 / 566) * 100);
  // Shares above the display: capped at the fee and orphans. Shares at 80% of it: that work never became shares.
  near(cost(perynRecord(T0, end, 1.5e15)), (1 - .98 * 560 / 566) * 100);
  near(cost(perynRecord(T0, end, .8e15)), (1 - .98 * .8 * 560 / 566) * 100, 1e-6);
  // Without orphans, at the fee alone.
  near(cost(perynRecord(T0, end), { ...orphans, orphans: 0 }), 2);
  // Its totals must cover most of the observed time; an orphan rate is needed; so are five days.
  assert.equal(cost(perynRecord(end - 3 * DAY, end)), null);
  assert.ok(cost(perynRecord(T0 + DAY / 2, end)) != null);
  assert.equal(cost(perynRecord(T0, end), null), null);
  assert.equal(cost(perynRecord(T0, end), { ...orphans, orphans: 400 }), null);
  assert.equal(perynPPLNSMeasurement(history(4), perynRecord(T0, T0 + 4 * DAY), { ...orphans, start: T0 + 4 * DAY - 7 * DAY + DAY, end: T0 + 4 * DAY }, T0 + 4 * DAY), null);
  assert.equal(perynPPLNSMeasurement(h, { v: 1, hours: [[1, 2, 3]], days: [], counts: [] }, orphans, end), null);
});

test("Peryn: through the snapshot its reply is recorded, its own orphans served, and a week later its PPLNS estimate", async () => {
  const env = makeEnv();
  const peryn = { ...row, id: PERYN_POOL, name: "Peryn", payouts: [{ scheme: "PPS+", solo: false, fee: 2 }, { scheme: "PPLNS", solo: false, fee: 1, grossPerPH: 80, realFeePercent: null }] };
  // 80 blocks a day kept, one orphaned to every 99 kept; its shares are its display (1 PH/s).
  const counter = (ts) => ({ total: point(ts).blocks + Math.floor((ts - T0) / (1080 * 99)), orphaned: Math.floor((ts - T0) / (1080 * 99)) });
  const asked = [];
  const fetchJSON = async (url, budget) => { asked.push([url, budget]); if (url === NODE_BLOCKS) return {}; if (url === PERYN_STATS) return perynLive(now, counter(now)); throw new Error(url); };
  let now = T0;
  const snap = (ts) => snapshot(ts, { rows: [{ ...peryn, lifetimeBlocks: point(ts).blocks }] });
  // The snapshot's own read is used as it is; without it, asked for under Peryn's budget.
  setNow(T0); await recordPPLNSSnapshot(env.DB, snap(T0), fetchJSON, { [PERYN_STATS]: perynLive(T0, counter(T0)) });
  assert.deepEqual(asked.map((a) => a[0]), [NODE_BLOCKS]);
  for (now = T0 + 300; now <= T0 + 7 * DAY; now += 300) { setNow(now); await recordPPLNSSnapshot(env.DB, snap(now), fetchJSON); }
  assert.deepEqual(asked.find((a) => a[0] === PERYN_STATS), [PERYN_STATS, "Peryn"]);
  const stored = JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='public:peryn-work:v1'").v);
  assert.ok(stored.hours.length > 7 * 24 && stored.counts.length > 7 * 24);
  const end = now - 300, { pplns, luck } = await readPoolLuck(env.DB, end);
  assert.deepEqual(pplns.map((m) => [m.pool, m.theoryBasis]), [["Peryn", "pool_effort"]]);
  const orphans = luck.get(PERYN_POOL).orphans;
  assert.equal(orphans.source, "pool"); assert.ok(orphans.orphans >= 5 && orphans.orphans <= 6);
  near((1 - pplns[0].ratio) * 100, (1 - .99 * pplns[0].blocksSample / pplns[0].poolBlocks) * 100, 1e-9);
  assert.ok(pplns[0].orphans >= 5 && pplns[0].orphans <= 6);
  // A cached read (no fetcher) uses the stored record.
  setNow(end + 60); await recordPPLNSSnapshot(env.DB, snap(end + 60));
  assert.equal((await readPoolLuck(env.DB, end + 60)).pplns[0].pool, "Peryn");
  // Served on its PPLNS payout; nothing of the record in the public answer.
  const saved = snap(end + 60);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind("public:overview:v1", JSON.stringify(saved), end + 60).run();
  const served = (await call(env, "GET", "/v1/pools")).body.rows.find((r) => r.id === PERYN_POOL);
  const p = served.payouts.find((x) => x.scheme === "PPLNS");
  near(p.realFeePercent, (1 - pplns[0].ratio) * 100, 1e-9);
  assert.equal(served.payouts.find((x) => x.scheme === "PPS+").realFeePercent, null);
  assert.ok(!JSON.stringify(served).includes("hours"));
});

test("PPLNS: upto truncation keeps expectedPRL/expectedBlocks consistent with ratio; expectedBlocks integrates per-segment reward; Pearlhash.io paginates via next cursor; carried rows skip history extension", async () => {
  // 1. Decaying block reward (1 -> 0.90 over 7d, constant 100 expected blocks/day): exact expectedBlocks is 700, not ~736.
  const end = T0 + 7 * DAY, reward = (ts) => 1 - 0.1 * (ts - T0) / (7 * DAY);
  let h;
  for (let ts = T0; ts <= end; ts += 300) h = extendPPLNSHistory(h, "alpha", "AlphaPool", point(ts, { reward: reward(ts), unit: 100 * reward(ts) }));
  const m = pplnsMeasurement(h, end, effortFor(end, { effort: 1.25 }));
  near(m.expectedBlocks, 700, 1e-6);
  near(luckWindows(h, end)["7d"].expectedBlocks, 700, 1e-6);

  // 2. Truncated window (upto credited[1]): returned expectedPRL/expectedBlocks match the truncated window used for ratio.
  const quiet = end - 3 * 3600;
  let hBehind;
  for (let ts = T0; ts <= end; ts += 300) hBehind = extendPPLNSHistory(hBehind, "alpha", "AlphaPool", point(ts, { blocks: 1000 + Math.floor((Math.min(ts, quiet) - T0) / 1080) }));
  const behind = pplnsMeasurement(hBehind, end, effortFor(end));
  near(behind.expectedBlocks, 687.5, 1e-6);
  near(behind.rawRatio, behind.netPRL / behind.expectedPRL * behind.work / behind.poolBlocks, 1e-12);
  assert.equal(behind.feePercent, 2);

  // 3. Pearlhash.io cursor backfill via `next` -> `before=<next>` until `next: null` stops polling older pages.
  const env = makeEnv(), phio = "https://pearlhash.io/", phRow = { ...row, id: phio, name: "Pearlhash.io", payouts: [{ scheme: "PPLNS", solo: false, fee: 1 }] };
  const mkBlock = (height) => ({ height, found_at: T0 + height * 3600, effort: 1, status: "confirmed" });
  const asked = [];
  const fetchJSON = async (url) => {
    if (url === NODE_BLOCKS) return {};
    asked.push(url);
    const u = new URL(url);
    const before = u.searchParams.get("before");
    if (!before) return { blocks: [mkBlock(15), mkBlock(14), mkBlock(13)], next: 12 };
    if (before === "12") return { blocks: [mkBlock(12), mkBlock(11), mkBlock(10)], next: null };
    return { blocks: [], next: null };
  };
  const t1 = T0 + 20 * 3600;
  setNow(t1); await recordPPLNSSnapshot(env.DB, snapshot(t1, { rows: [phRow] }), fetchJSON);
  setNow(t1 + 300); await recordPPLNSSnapshot(env.DB, snapshot(t1 + 300, { rows: [phRow] }), fetchJSON);
  setNow(t1 + 600); await recordPPLNSSnapshot(env.DB, snapshot(t1 + 600, { rows: [phRow] }), fetchJSON);
  const stored = JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k='public:effort:${phio}'`).v);
  assert.deepEqual(stored.blocks.map((b) => b[0]), [10, 11, 12, 13, 14, 15]);
  assert.equal(stored.cursor, undefined);
  assert.deepEqual(asked.filter((u) => u.includes("before=")), ["https://pearlhash.io/api/v1/pearl/blocks?limit=100&before=12"]);

  // 4. Carried stale hashrate does not extend history segments, yet preserves existing luck summary.
  const env2 = makeEnv();
  await env2.DB.prepare("INSERT INTO kv(k,v,ts) VALUES(?,?,?)").bind(`public:pplns:${LUCKY}`, JSON.stringify({ ...history(5), id: LUCKY, pool: "Lucky Pool" }), T0 + 5 * DAY).run();
  const snapCarried = snapshot(T0 + 5 * DAY + 300, { rows: [{ ...row, id: LUCKY, name: "Lucky Pool", hashrate: 9e15, lifetimeBlocks: point(T0 + 5 * DAY + 300).blocks }] });
  setNow(T0 + 5 * DAY + 300);
  await recordPPLNSSnapshot(env2.DB, snapCarried, null, null, {}, new Set([LUCKY]));
  const after = JSON.parse(env2.DB.one(`SELECT v FROM kv WHERE k='public:pplns:${LUCKY}'`).v);
  assert.equal(after.last.ts, T0 + 5 * DAY); // did not integrate carried 9 PH/s
  const luck = await readPoolLuck(env2.DB, T0 + 5 * DAY + 300);
  assert.ok(luck.luck.get(LUCKY)?.windows?.["24h"]);
});
