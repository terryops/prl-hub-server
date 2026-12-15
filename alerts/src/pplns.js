// Public pool work and attributed block counters only; no miner credentials.
import { now } from "./http.js";
import { HERO, PEARLHASH, SHARE_YIELD_DAYS, rollingShareMeasurement, rollingPearlHashMeasurement, validRollingShareMeasurement } from "./shareyield.js";

// MIN_WINDOW is observed time, not span: holes left by gaps do not count towards it.
// The PPLNS cost estimate keeps its seven-day span; block luck reads the full fortnight.
const DAY = 86400, MIN_WINDOW = 5 * DAY, FEE_SPAN = 7 * DAY, KEEP = 14 * DAY, MAX_GAP = 1800, MAX_SEGMENTS = 400;
/// A pool whose source names a longer `span` (Jetski: a week of its work is worth ~38 blocks, 2026-11-27) reaches back
/// up to it when the week falls short of MIN_PPLNS_BLOCKS, so it keeps that much history. Only such a pool's history
/// grows past MAX_SEGMENTS (code from before 2026-11-27 reads a longer one as corrupt and starts it again).
export const LONG_SPAN = 30 * DAY;
const LONG_SEGMENTS = 1000;
/// A cost estimate also needs the window's work to be worth this many blocks. Luck over N
/// expected blocks swings about ±1/√N: ±10% at 100, while 4 blocks read as −24%.
export const MIN_PPLNS_BLOCKS = 100;
/// Block luck is published per window once 90% of it has been observed. A day of ~20
/// blocks swings ±20% on luck alone; a week of the same pool is within ~8%.
export const LUCK_WINDOWS = { "24h": DAY, "7d": 7 * DAY, "14d": 14 * DAY };
const COVERAGE = 0.9;
const key = (id) => `public:pplns:${id}`;
// Every row's windows, computed when a snapshot is recorded, so a read never parses history.
const SUMMARY_KEY = "public:pool-luck:v1";
const finite = (v) => typeof v === "number" && Number.isFinite(v);

/// The contract a pool's own luck reaches: PPLNS, PROP or one the source leaves unnamed.
/// PPS contracts and SOLO are paid on other terms.
export function sharedPayout(row) {
  if (!row || row.solo) return null;
  return row.payouts?.find((p) => !p.solo && !/^(PPS|FPPS|SOLO)/i.test(p.scheme?.trim() || "")) || null;
}

/// Whether a payout gets a cost estimate: PPLNS or PROP by name. Both pay out the blocks found,
/// so luck is part of the cost.
export function costEstimated(row, payout) {
  if (!row || row.solo || !payout || payout.solo) return false;
  const name = payout.scheme?.trim().toUpperCase() || "";
  return name === "PPLNS" || name === "PROP";
}

export function pplnsPoint(snapshot, row) {
  const payout = sharedPayout(row);
  const unit = snapshot.network?.prlPerTHDay;
  if (snapshot.stale || row.solo || !payout || !row.id || !row.name ||
      !finite(snapshot.ts) || snapshot.ts <= 0 || !finite(row.hashrate) || row.hashrate < 0 ||
      // More than the whole network is a unit mistake (HeroMiners' rebuild, 2026-11-18: 1.4e28 H/s), not work.
      (finite(row.share) && row.share > 1) ||
      !Number.isSafeInteger(row.lifetimeBlocks) || row.lifetimeBlocks < 0 ||
      !finite(unit) || unit <= 0 || !finite(snapshot.network?.reward) || snapshot.network.reward <= 0 ||
      !finite(payout.fee) || payout.fee < 0 || payout.fee > 100) return null;
  return { ts: snapshot.ts, hashPH: row.hashrate / 1e15, unit: unit * 1000,
    reward: snapshot.network.reward, fee: payout.fee, blocks: row.lifetimeBlocks };
}

const validPoint = (p) => p && finite(p.ts) && p.ts > 0 && finite(p.hashPH) && p.hashPH >= 0 &&
  finite(p.unit) && p.unit > 0 && finite(p.reward) && p.reward > 0 &&
  finite(p.fee) && p.fee >= 0 && p.fee <= 100 && Number.isSafeInteger(p.blocks) && p.blocks >= 0;
// grossPRL and work arrived with the luck windows; older segments derive them (see luckWindows).
const optional = (v) => v === undefined || finite(v) && v >= 0;
const validSegment = (s) => s && finite(s.start) && s.start > 0 && finite(s.end) && s.end > s.start &&
  s.end - s.start <= 3600 && finite(s.netPRL) && s.netPRL >= 0 && finite(s.expectedPRL) && s.expectedPRL >= 0 &&
  optional(s.grossPRL) && optional(s.work) && optional(s.expectedBlocks) &&
  Number.isSafeInteger(s.blocks) && s.blocks >= 0 && Number.isSafeInteger(s.samples) && s.samples > 0;
const segExpectedBlocks = (s, fallbackReward) => (finite(s.expectedBlocks) ? s.expectedBlocks : s.expectedPRL / fallbackReward);
const validHistory = (h) => h && typeof h.id === "string" && typeof h.pool === "string" && validPoint(h.last) &&
  Array.isArray(h.segments) && h.segments.length <= LONG_SEGMENTS && h.segments.every((s, i) =>
    validSegment(s) && (!i || s.start >= h.segments[i - 1].end)) &&
  (!h.segments.length || h.segments.at(-1).end <= h.last.ts);

/// Pools the overview has renamed (old → new). A history kept under the old name carries on
/// under the new one; a plain name change would otherwise restart it from nothing.
const RENAMED = { Pearlski: "Jetski" };
const currentName = (name) => (Object.hasOwn(RENAMED, name) ? RENAMED[name] : name);

/// `keep`: how far back segments are kept (KEEP, or a long-span pool's span and a day).
export function extendPPLNSHistory(previous, id, pool, point, keep = KEEP) {
  if (!validPoint(point)) throw new Error("invalid_pplns_point");
  if (!validHistory(previous) || previous.id !== id || currentName(previous.pool) !== pool) return { id, pool, last: point, segments: [] };
  // Renamed: the same history under the new name, so even a cached read rewrites it once.
  if (previous.pool !== pool) previous = { ...previous, pool };
  const last = previous.last, dt = point.ts - last.ts;
  if (dt <= 0) return previous; // Cached reads and concurrent callers cannot count the same work twice.
  const segments = previous.segments.filter((s) => s.end > point.ts - keep)
    .slice(1 - (keep > KEEP ? LONG_SEGMENTS : MAX_SEGMENTS)).map((s) => ({ ...s }));
  // A gap, a counter that went back or an implausible jump leaves a hole: that interval's
  // blocks and its expected output are both left out, and the rest of the window stays.
  const hole = () => ({ id, pool, last: point, segments });
  if (dt > MAX_GAP || point.blocks < last.blocks) return hole();
  const blocks = point.blocks - last.blocks, reward = (last.reward + point.reward) / 2;
  const grossPRL = blocks * reward, netPRL = grossPRL * (1 - (last.fee + point.fee) / 200);
  const expectedPRL = (last.hashPH * last.unit + point.hashPH * point.unit) / 2 * dt / DAY;
  const expectedBlocks = expectedPRL / reward;
  const work = (last.hashPH + point.hashPH) / 2 * dt / DAY; // PH·days
  if (!finite(netPRL) || !finite(expectedPRL) || !finite(expectedBlocks) || !finite(work)) return hole();
  // Far more blocks than the pool's work could find means the counter changed source.
  if (blocks > Math.max(5, 10 * expectedBlocks)) return hole();
  const tail = segments.at(-1);
  if (tail && tail.end === last.ts && point.ts - tail.start <= 3600 && finite(tail.work) && finite(tail.expectedBlocks)) {
    tail.end = point.ts; tail.netPRL += netPRL; tail.grossPRL += grossPRL; tail.expectedPRL += expectedPRL;
    tail.expectedBlocks += expectedBlocks; tail.work += work; tail.blocks += blocks; tail.samples++;
  } else segments.push({ start: last.ts, end: point.ts, netPRL, grossPRL, expectedPRL, expectedBlocks, work, blocks, samples: 1 });
  return { id, pool, last: point, segments };
}

/// The work the pool's shares did in the time we observed (`segments`), in blocks: each listed block's effort spread
/// evenly over its round (from the pool's block before it) and counted for the part of the round we observed; the round
/// still open at `end` counts at the displayed rate. The first listed block's round began before the list: what we saw
/// of it, up to its effort. Whole efforts of the blocks found in the window read a long open round as lost work, and a
/// round begun before the window (or in a hole) as work done inside it: Pearl Fortune on 2026-11-23, 3.3 hours into a
/// round with its last block, showed 4.13% for 2.76%.
function observedWork(segments, blocks, end, reward) {
  let j = 0;
  // The observed seconds of (a, b] and the blocks the display expected in them; `a` never decreases.
  const seen = (a, b) => {
    while (j < segments.length && segments[j].end <= a) j++;
    let time = 0, shown = 0;
    for (let k = j; k < segments.length && segments[k].start < b; k++) {
      const s = segments[k], lo = Math.max(a, s.start), hi = Math.min(b, s.end);
      if (hi > lo) { time += hi - lo; shown += segExpectedBlocks(s, reward) * (hi - lo) / (s.end - s.start); }
    }
    return { time, shown };
  };
  let work = 0, prev = null;
  for (const [, ts, e] of blocks) {
    if (prev === null) work += Math.min(e, seen(-Infinity, ts).shown);
    else if (ts > prev) work += e * seen(prev, ts).time / (ts - prev);
    else if (segments.some((s) => s.start < ts && ts <= s.end)) work += e; // found the same second as the one before
    prev = ts;
    if (prev >= end) return work;
  }
  return prev === null ? work : work + seen(prev, end).shown;
}

/// The cost estimate leaves block luck out. The chain says how many blocks the pool found for
/// the work it displayed (fee, luck and lost work together); the pool's own block list says
/// how much work those blocks took (Σ effort, each block's shares ÷ difficulty), so its luck
/// is blocks ÷ Σ effort. Dividing that out leaves the fee and the work the pool loses: what a
/// miner gives up in the long run. Pools that publish no per-block effort get no estimate here.
/// `longest`: a week worth fewer than MIN_PPLNS_BLOCKS reads back up to this span instead (as far as both the
/// history and the pool's list go), with the list alone (no daily totals).
export function pplnsMeasurement(history, t = now(), effort = null, longest = FEE_SPAN, span = FEE_SPAN) {
  if (!validHistory(history) || !validEffort(effort)) return null;
  const end = history.last.ts, daily = span === FEE_SPAN ? dailyPart(effort, end) : null;
  const segments = history.segments.filter((s) => s.end > end - span && s.start >= (daily ? daily.from : effort.since));
  if (!segments.length) return null;
  const start = segments[0].start;
  const sum = (field) => segments.reduce((total, s) => total + s[field], 0);
  const covered = segments.reduce((total, s) => total + s.end - s.start, 0);
  if (covered < MIN_WINDOW || end - start > span + 3600 || end > t + 60 || end < t - 1800) return null;
  // Net at today's fee, not the one each segment was written with: what a miner pays from now on.
  const fee = history.last.fee;
  const gross = segments.reduce((total, s) => total + (s.grossPRL ?? (fee < 100 ? s.netPRL / (1 - fee / 100) : NaN)), 0);
  const netPRL = gross * (1 - fee / 100), expectedPRL = sum("expectedPRL");
  if (!finite(netPRL) || !finite(expectedPRL) || expectedPRL <= 0) return null;
  const expectedBlocks = segments.reduce((total, s) => total + segExpectedBlocks(s, history.last.reward), 0);
  if (!(expectedBlocks >= MIN_PPLNS_BLOCKS)) return span < longest && !daily ? pplnsMeasurement(history, t, effort, longest, longest) : null;
  // The pool's blocks inside observed time: holes drop the pool's blocks as they drop the chain's.
  const listed = [];
  for (let i = 0, k = 0; k < effort.blocks.length; k++) {
    const b = effort.blocks[k];
    while (i < segments.length && segments[i].end < b[1]) i++;
    if (i === segments.length) break;
    if (b[1] > segments[i].start) listed.push(b);
  }
  if (daily) {
    // Daily totals also count blocks found while we saw nothing; luck is read as their mean effort,
    // which those do not tilt, but most of the time must have been seen.
    const seen = segments.reduce((total, s) => total + Math.max(0, Math.min(s.end, daily.until) - Math.max(s.start, daily.from)), 0);
    if (seen < (daily.until - daily.from) * .9) return pplnsMeasurement(history, t, { since: effort.since, blocks: effort.blocks }, longest);
  }
  // The pool's blocks, orphans and work, and the output its display expected, up to `until` (the end, or a block).
  const upto = (until) => {
    const mine = listed.filter((b) => b[1] <= until);
    let expPRL = 0, expBlocks = 0;
    for (const s of segments) {
      const frac = Math.min(1, Math.max(0, (until - s.start) / (s.end - s.start)));
      if (frac > 0) { expPRL += s.expectedPRL * frac; expBlocks += segExpectedBlocks(s, history.last.reward) * frac; }
    }
    return { poolBlocks: (daily?.blocks ?? 0) + mine.length, orphans: (daily?.orphans ?? 0) + mine.reduce((n, b) => n + b[3], 0),
      work: (daily?.work ?? 0) + observedWork(segments, effort.blocks, until, history.last.reward),
      expectedPRL: expPRL, expectedBlocks: expBlocks };
  };
  let read = upto(end);
  // The pool's list must describe the blocks the chain credits it with.
  const chainBlocks = sum("blocks"), kept = read.poolBlocks - read.orphans;
  if (!read.poolBlocks || !(read.work > 0) || Math.abs(chainBlocks - kept) > Math.max(3, kept * .05)) return null;
  // Our chain counter can trail the pool's list by a few blocks for hours (Pearl Fortune, 2026-11-20 to 22: up to 3
  // behind, each time caught up). Blocks the chain has not credited yet are not in netPRL either, so with a list that
  // covers the window the reading ends at the last block the chain has credited: the same blocks on both sides.
  // (With daily totals the list may also hold blocks found in our holes, which the chain count leaves out.)
  if (!daily && kept > chainBlocks && chainBlocks > 0) {
    const credited = listed.filter((b) => !b[3]).at(chainBlocks - 1);
    if (credited) read = upto(credited[1]);
  }
  const { poolBlocks, orphans, work } = read;
  if (!poolBlocks || !(work > 0) || !(read.expectedPRL > 0) || !(read.expectedBlocks >= MIN_PPLNS_BLOCKS)) return null;
  // Luck out: × the pool's mean effort per block (its blocks ÷ the work they took, inverted).
  // Its own shares above the hashrate it displays mean the display runs low: the shares are the
  // work its miners did, so the baseline becomes the blocks the chain saw plus orphans, at the
  // reward those blocks paid (fee and orphans remain). Below it, miners did work that never
  // became shares, and the display stays the baseline. (Pricing that baseline at the latest
  // block reward read ~0.4% low while the reward fell: HeroMiners at fee 0 showed −0.44%.)
  const rawRatio = netPRL / read.expectedPRL * work / poolBlocks;
  const cap = chainBlocks ? (1 - fee / 100) * chainBlocks / (chainBlocks + orphans) : Infinity;
  const ratio = Math.min(rawRatio, cap), capped = rawRatio > cap;
  if (!finite(ratio)) return null;
  return { id: history.id, pool: history.pool, scheme: "PPLNS", start, end, netPRL,
    expectedPRL: read.expectedPRL, expectedBlocks: read.expectedBlocks,
    poolBlocks, orphans, work, luck: poolBlocks / work, ratio, rawRatio, capped, feePercent: fee,
    estimated: true, sampleCount: sum("samples"), blocksSample: chainBlocks, covered, theoryBasis: "pool_effort" };
}

export function validPPLNSMeasurement(o, t = now()) {
  if (o?.theoryBasis === "accepted_share_rounds" || o?.theoryBasis === "accepted_share_work") return validRollingShareMeasurement(o, t);
  return !!o && typeof o.id === "string" && typeof o.pool === "string" && o.scheme === "PPLNS" &&
    o.theoryBasis === "pool_effort" && o.estimated === true &&
    finite(o.start) && o.start > 0 && finite(o.end) && o.end - o.start >= MIN_WINDOW && o.end - o.start <= LONG_SPAN + 3600 &&
    o.end <= t + 60 && o.end >= t - 1800 && finite(o.netPRL) && o.netPRL >= 0 &&
    finite(o.expectedPRL) && o.expectedPRL > 0 && finite(o.expectedBlocks) && o.expectedBlocks >= MIN_PPLNS_BLOCKS &&
    Number.isSafeInteger(o.poolBlocks) && o.poolBlocks > 0 && finite(o.work) && o.work > 0 &&
    finite(o.ratio) && o.ratio >= 0 && o.ratio <= 2 && o.shareYield === undefined &&
    Number.isSafeInteger(o.sampleCount) && o.sampleCount > 0 &&
    Number.isSafeInteger(o.blocksSample) && o.blocksSample >= 0;
}

// ── Each pool's own block list: when it found each block and the work that took ──────────

/// Stored per pool as [height, time, effort, orphan 0/1], oldest first. `since` is the time
/// from which the list is complete; a week of it is needed for an estimate.
const EFFORT_KEEP = 8 * DAY, EFFORT_MAX = 3000;
const effortKey = (id) => `public:effort:${id}`;
/// Optional `days`: a pool's own daily totals, [UTC day start, blocks, work (blocks × effort), orphans].
const validDays = (days) => Array.isArray(days) && days.length <= 40 && days.every((d, i) => Array.isArray(d) &&
  Number.isSafeInteger(d[0]) && d[0] > 0 && d[0] % DAY === 0 && Number.isSafeInteger(d[1]) && d[1] >= 0 &&
  finite(d[2]) && d[2] >= 0 && Number.isSafeInteger(d[3]) && d[3] >= 0 && d[3] <= d[1] && (!i || d[0] > days[i - 1][0]));
const validEffort = (e) => !!e && finite(e.since) && Array.isArray(e.blocks) && e.blocks.length <= EFFORT_MAX &&
  e.blocks.every((b, i) => Array.isArray(b) && Number.isSafeInteger(b[0]) && b[0] > 0 && finite(b[1]) && b[1] > 0 &&
    finite(b[2]) && b[2] >= 0 && (b[3] === 0 || b[3] === 1) && (!i || b[0] > e.blocks[i - 1][0] && b[1] >= e.blocks[i - 1][1])) &&
  (e.days === undefined || validDays(e.days)) && (e.cursor === undefined || Number.isSafeInteger(e.cursor) && e.cursor > 0);

/// While a pool's block list is shorter than the week, its own daily totals stand in for the whole
/// UTC days before it: from the week's first whole day through the day the list starts, that day
/// counted as its total less the blocks the list holds for it. The day must be over (its total final)
/// and every day present; otherwise the list is measured alone.
function dailyPart(effort, end) {
  if (!effort.days?.length || !effort.blocks.length || effort.since <= end - FEE_SPAN) return null;
  const until = effort.blocks[0][1], first = Math.floor(until / DAY) * DAY, from = Math.ceil((end - FEE_SPAN) / DAY) * DAY;
  if (first + DAY > end - 3600 || from > first) return null;
  const byDay = new Map(effort.days.map((d) => [d[0], d]));
  let blocks = 0, work = 0, orphans = 0;
  for (let day = from; day <= first; day += DAY) {
    if (!byDay.has(day)) return null;
    let [, n, w, o] = byDay.get(day);
    if (day === first) for (const b of effort.blocks) if (b[1] < first + DAY) { n--; w -= b[2]; o -= b[3]; }
    if (n < 0 || o < 0 || o > n || w < -.05 * Math.max(1, n)) return null;
    blocks += n; work += Math.max(0, w); orphans += o;
  }
  return { from, until, blocks, work, orphans };
}

/// Orphan rate: the share of a pool's own blocks over the last week that lost the race, from its
/// list (complete from `since`) and, while that is short of the week, its daily totals for the
/// whole days before it. Our own sampling plays no part, so holes in it do not thin the count.
/// Published from 20 blocks over at least a day.
export const MIN_ORPHAN_BLOCKS = 20;
export function orphanWindow(effort, t = now()) {
  if (!validEffort(effort) || !effort.blocks.length) return null;
  const daily = dailyPart(effort, t), start = daily ? daily.from : Math.max(effort.since, t - FEE_SPAN);
  let blocks = daily ? daily.blocks : 0, orphans = daily ? daily.orphans : 0;
  for (const [, ts, , orphan] of effort.blocks) if (ts >= start) { blocks++; orphans += orphan; }
  return blocks >= MIN_ORPHAN_BLOCKS && t - start >= DAY ? { start, end: t, blocks, orphans, source: "pool" } : null;
}
export const validOrphans = (o, t = now()) => !!o && finite(o.start) && o.start > 0 && finite(o.end) &&
  o.end - o.start >= DAY && o.end - o.start <= FEE_SPAN + 60 && o.end <= t + 60 && o.end >= t - 1800 &&
  Number.isSafeInteger(o.blocks) && o.blocks >= MIN_ORPHAN_BLOCKS &&
  Number.isSafeInteger(o.orphans) && o.orphans >= 0 && o.orphans <= o.blocks &&
  (o.source === undefined || o.source === "pool" || o.source === "chain");

// ── Orphans the chain saw, for every pool the explorer can name ─────────────────────────────

/// lordofpearls' node reports the blocks it saw lose the race: `orphans.recent` in `/api/public`,
/// the last 30 with their miner and, when it knows it, the pool. Kept for a week and a day next to
/// each pool's chain block counter (an hourly point), they give an orphan rate for every pool whose
/// blocks the explorer credits. A node does not see every orphan: on 2026-10-20 it had none of
/// Pearl Fortune's 1 or HeroMiners' 3 that their own lists show. No longer served (2026-11-17): the
/// explorer listed a block that stayed on the main chain (Pearl Fortune's 144502) after its node
/// briefly followed the other branch, so only our own node's count is published (nodeOrphanWindow).
/// Still recorded, as a cross-check of our node and for the names of the addresses it credits.
const CHAIN_KEY = "public:chain-orphans:v1", CHAIN_KEEP = 8 * DAY, CHAIN_STEP = 3600;
/// Payout addresses the explorer leaves unnamed, checked against the pool's own block list or its
/// coinbase tag (as POOL_ADDRESSES in overview.js).
const CHAIN_ADDRESSES = {
  prl1pgr2znrzz8nwu2lrw4phrzaqqa8ukt76qsqc29wxgcwgalanur7zsk8w070: "https://pearl.jetskipool.ai/",
  prl1prsmhnjnphz4ll4v9lhg8nhr0tv3v7g8sl6qkuyqmnwkq7rhs9c2qqak0rr: "https://www.f2pool.com/",
  // Peryn's 10 recent blocks in app.peryn.ai/api/pool/live all pay it; 295 found = the explorer's count for it (2026-11-17).
  prl1pj7zvvfag58glzyeu7hssuwkg9sqwajxhptmjm6d7kvxnw7cj29fsa3g6f5: "https://peryn.ai/",
};
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch { return null; } };
const MAX_OWNERS = 500;
const validOwners = (o) => o === undefined || !!o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).length <= MAX_OWNERS && Object.values(o).every((id) => typeof id === "string" && id.length <= 300);
const validChain = (c) => !!c && finite(c.since) && Array.isArray(c.orphans) && c.orphans.length <= 2000 && validOwners(c.owners) &&
  c.orphans.every((o) => Array.isArray(o) && typeof o[0] === "string" && finite(o[1]) && Number.isSafeInteger(o[2]) &&
    (o[3] === null || typeof o[3] === "string")) &&
  !!c.counters && typeof c.counters === "object" && Object.values(c.counters).every((pts) => Array.isArray(pts) &&
    pts.length <= 400 && pts.every((p, i) => Array.isArray(p) && finite(p[0]) && Number.isSafeInteger(p[1]) && p[1] >= 0 &&
      (!i || p[0] > pts[i - 1][0] && p[1] >= pts[i - 1][1])));

/// Adds what the explorer reports now: its orphan list (a gap since the last read, when nothing
/// overlaps, starts the list again) and each named pool's block counter, at most once an hour.
/// `seed(id, row)` gives earlier counter points for a pool seen for the first time.
export function extendChainOrphans(previous, recent, rows, t, seed = () => []) {
  const prev = validChain(previous) ? previous : null;
  const byHost = new Map(rows.filter((r) => !r.solo && r.id).map((r) => [hostOf(r.id), r.id]));
  const owner = (o) => byHost.get(hostOf(o?.pool?.url)) ?? (Object.hasOwn(CHAIN_ADDRESSES, o?.miner || "") ? byHost.get(hostOf(CHAIN_ADDRESSES[o.miner])) ?? null : null);
  const fresh = (Array.isArray(recent) ? recent : []).flatMap((o) => typeof o?.hash === "string" && finite(o.detected_at) &&
    Number.isSafeInteger(o.height) ? [[o.hash, o.detected_at, o.height, owner(o)]] : []).sort((a, b) => a[1] - b[1]);
  let orphans = prev ? prev.orphans : [], since = prev ? prev.since : t;
  if (fresh.length) {
    const known = new Set(orphans.map((o) => o[0]));
    if (!prev || !fresh.some((o) => known.has(o[0])) && fresh[0][1] > (orphans.at(-1)?.[1] ?? 0)) { orphans = fresh; since = fresh[0][1]; }
    else orphans = [...orphans, ...fresh.filter((o) => !known.has(o[0]))].sort((a, b) => a[1] - b[1]);
  }
  orphans = orphans.filter((o) => o[1] >= t - CHAIN_KEEP);
  const counters = {};
  for (const r of rows) {
    if (r.solo || !r.id || !Number.isSafeInteger(r.lifetimeBlocks) || r.lifetimeBlocks < 0) continue;
    let pts = prev?.counters[r.id] ?? seed(r.id, r).filter((p) => p[0] < t && p[1] <= r.lifetimeBlocks);
    // A counter that went back changed source: start that pool again.
    if (pts.length && r.lifetimeBlocks < pts.at(-1)[1]) pts = [];
    if (!pts.length || t - pts.at(-1)[0] >= CHAIN_STEP) pts = [...pts, [t, r.lifetimeBlocks]];
    counters[r.id] = pts.filter((p) => p[0] >= t - CHAIN_KEEP);
  }
  const next = { since: Math.max(since, t - CHAIN_KEEP), orphans, counters };
  return validChain(next) ? next : prev;
}

/// A pool's orphan rate on chain over the last week: the orphans the node saw ÷ the blocks the
/// chain credits the pool with plus those orphans, from its first counter point inside the week.
/// Not served since 2026-11-17 (see CHAIN_KEY); kept to compare the explorer's count with ours.
export function chainOrphanWindow(chain, id, t = now()) {
  if (!validChain(chain)) return null;
  const pts = chain.counters[id];
  if (!pts?.length) return null;
  const from = Math.max(t - FEE_SPAN, chain.since), first = pts.find((p) => p[0] >= from), last = pts.at(-1);
  if (!first || last[0] - first[0] < DAY) return null;
  const orphans = chain.orphans.filter((o) => o[3] === id && o[1] > first[0] && o[1] <= t).length;
  const blocks = last[1] - first[1] + orphans;
  return blocks >= MIN_ORPHAN_BLOCKS ? { start: first[0], end: t, blocks, orphans, source: "chain" } : null;
}

/// The higher of the two rates; on a tie, the chain's (read independently of the pool).
const worseOrphans = (own, chain) => !own ? chain : !chain ? own : chain.orphans * own.blocks >= own.orphans * chain.blocks ? chain : own;

// ── Orphans read off the chain by Pearl Hub's own node ──────────────────────────────────────

/// Pearl Hub's own pearld (the node box behind node.pearlhub.net, node-gateway/chainwatch) lists
/// every block it saw over the last 8 days: the main chain (`blocks`, [height, time, miner]) and
/// the side branches (`stale`, [hash, height, time, miner]: blocks that lost the race), each with
/// the address its coinbase pays (`miners[miner]`). A pool's orphan rate is then read off the
/// chain itself, by its payout addresses. Only what our node saw: the explorer's list once counted
/// a block that stayed on the main chain. One node does not see every orphan (one that lost at
/// once may never reach it), so the pool's own list still wins when it shows more.
export const NODE_BLOCKS = "https://node.pearlhub.net/chain/blocks.json";
const HASH_RE = /^[0-9a-f]{64}$/;
const minerAt = (i, miners) => i === null || Number.isSafeInteger(i) && i >= 0 && i < miners;
export const validNodeBlocks = (n, t = now()) => !!n && n.v === 1 && finite(n.ts) && n.ts <= t + 60 && n.ts >= t - 1800 &&
  finite(n.from) && n.from > 0 && n.from <= n.ts &&
  Array.isArray(n.miners) && n.miners.length <= 5000 && n.miners.every((a) => typeof a === "string" && a.length <= 120) &&
  Array.isArray(n.blocks) && n.blocks.length <= 20000 && n.blocks.every((b) => Array.isArray(b) &&
    Number.isSafeInteger(b[0]) && finite(b[1]) && minerAt(b[2], n.miners.length)) &&
  Array.isArray(n.stale) && n.stale.length <= 2000 && n.stale.every((b) => Array.isArray(b) && typeof b[0] === "string" &&
    HASH_RE.test(b[0]) && Number.isSafeInteger(b[1]) && finite(b[2]) && minerAt(b[3], n.miners.length));

/// Which pool each payout address belongs to (address → row id): the explorer's names for the
/// addresses it lists (lifetime and 24-hour boards), CHAIN_ADDRESSES for those it leaves unnamed.
/// Kept with the chain record, so a snapshot without the explorer keeps the last known owners.
export function addressOwners(previous, lop, rows) {
  const byHost = new Map(rows.filter((r) => !r.solo && r.id).map((r) => [hostOf(r.id), r.id]));
  const fresh = {};
  for (const [address, url] of Object.entries(CHAIN_ADDRESSES)) {
    const id = byHost.get(hostOf(url));
    if (id) fresh[address] = id;
  }
  for (const list of [lop?.lifetime?.top, lop?.leaderboard?.top]) for (const e of Array.isArray(list) ? list : []) {
    const id = typeof e?.address === "string" && e.address.length <= 120 && typeof e?.pool?.url === "string" ? byHost.get(hostOf(e.pool.url)) : null;
    if (id) fresh[e.address] = id;
  }
  const owners = { ...(validOwners(previous) && previous ? previous : {}), ...fresh };
  return Object.keys(owners).length <= MAX_OWNERS ? owners : fresh;
}

/// Payout addresses learned from the pools' own block lists (`listed`: row id → heights it says it found), now that
/// the explorer's names are no longer read (2026-11-18). An address no pool is known by becomes one pool's once at
/// least two of the blocks that pool lists pay it on our node's main chain, and none of the blocks another pool lists
/// does: a SOLO block pays its miner, and skypool listed one block that paid Kryptex's address (2026-11-18). A known
/// address keeps its pool.
export function learnOwners(owners, node, listed, t = now()) {
  if (!validNodeBlocks(node, t) || !listed || typeof listed !== "object") return owners;
  const byHeight = new Map(node.blocks.map((b) => [b[0], b[2]]));
  const tally = new Map();     // address → Map(id → blocks)
  for (const [id, heights] of Object.entries(listed)) {
    if (!Array.isArray(heights)) continue;
    for (const h of new Set(heights)) {
      const i = byHeight.get(h), address = i == null ? null : node.miners[i];
      if (typeof address !== "string") continue;
      const by = tally.get(address) || new Map();
      by.set(id, (by.get(id) || 0) + 1);
      tally.set(address, by);
    }
  }
  const next = { ...(owners || {}) };
  for (const [address, by] of tally) {
    if (Object.hasOwn(next, address) || by.size !== 1) continue;
    const [[id, blocks]] = by;
    if (blocks >= 2 && id.length <= 300) next[address] = id;
  }
  return Object.keys(next).length <= MAX_OWNERS ? next : owners;
}

/// A pool's orphan rate over the last week from the node's blocks: its side-branch blocks ÷ those
/// plus its main-chain blocks, by block time.
export function nodeOrphanWindow(node, chain, id, t = now()) {
  if (!validNodeBlocks(node, t) || !validChain(chain) || !chain.owners) return null;
  const start = Math.max(t - FEE_SPAN, node.from);
  if (t - start < DAY) return null;
  const mine = new Set();
  node.miners.forEach((address, i) => { if (chain.owners[address] === id) mine.add(i); });
  if (!mine.size) return null;
  let kept = 0;
  for (const [, ts, i] of node.blocks) if (ts > start && ts <= t && mine.has(i)) kept++;
  const lost = new Set();
  for (const [hash, , ts, i] of node.stale) if (ts > start && ts <= t && mine.has(i)) lost.add(hash);
  const blocks = kept + lost.size;
  return blocks >= MIN_ORPHAN_BLOCKS ? { start, end: t, blocks, orphans: lost.size, source: "chain" } : null;
}

/// Earlier counter points: from a PPLNS history (its last counter, less the blocks of the segments
/// after each point) or, for a pool without one, its row's count of its last 24 hours.
/// The walk back stops at the first hole (a gap, or a counter that went back or jumped): the blocks
/// found in it are unknown, and taking them as none would put every earlier point too high.
export function counterSeed(history, row, t) {
  if (!validHistory(history)) {
    const day = (row?.source === "pool" || row?.source === "lordofpearls") && row.sampleDays === 1 && Number.isSafeInteger(row.blocksSample)
      ? row.blocksSample : null;
    return day != null && row.lifetimeBlocks - day >= 0 ? [[t - DAY, row.lifetimeBlocks - day]] : [];
  }
  const pts = [[history.last.ts, history.last.blocks]];
  let blocks = history.last.blocks;
  for (let i = history.segments.length - 1; i >= 0; i--) {
    const s = history.segments[i];
    if (s.end !== pts[0][0] || blocks - s.blocks < 0) break;
    blocks -= s.blocks;
    pts.unshift([s.start, blocks]);
  }
  // Hourly points are enough: each one at least an hour after the last one kept, and the latest.
  const hourly = [];
  for (const p of pts) if (!hourly.length || p[0] - hourly.at(-1)[0] >= CHAIN_STEP) hourly.push(p);
  if (hourly.at(-1) !== pts.at(-1)) hourly.push(pts.at(-1));
  return hourly;
}

const amount = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};
/// One block, or null when anything is missing: a list with a block we cannot read is not used.
function block(height, time, effort, orphan) {
  const h = Number(height), ts = amount(time), e = amount(effort);
  return Number.isSafeInteger(h) && h > 0 && ts > 0 && e != null ? [h, ts, e, orphan ? 1 : 0] : null;
}
const shares = (diff, done) => amount(diff) > 0 && amount(done) != null ? amount(done) / amount(diff) : null;
/// "hash:time:difficulty:shares:…" entries, each followed by its height. `read` returns a
/// block, false for one that is not the pool's (a solo block), or null when it cannot read it.
function pairs(list, read) {
  if (!Array.isArray(list) || list.length % 2) return null;
  const out = [];
  for (let i = 0; i < list.length; i += 2) {
    const b = typeof list[i] === "string" ? read(list[i].split(":"), list[i + 1]) : null;
    if (b === null) return null;
    if (b) out.push(b);
  }
  return out;
}
function objects(list, read) {
  if (!Array.isArray(list)) return null;
  const out = list.map(read);
  return out.includes(null) ? null : out.filter(Boolean);
}

const fortunePage = (e) => e.cursor ?? Math.floor(e.blocks.length / 20) + 1;
/// Pools whose block lists carry each block's effort, checked 2026-10-20 against the chain:
/// each list's block count over the week matched the blocks the explorer credits the pool with.
export const EFFORT_SOURCES = {
  // 20 blocks a page, newest first, rejected ones included. created_at carries its offset; effort is
  // shares ÷ difficulty.
  "https://pearlfortune.org/": {
    budget: "Pearl Fortune",
    latest: "https://pearlfortune.org/api/v1/blocks?page=1",
    // The page at our count, at first: new blocks only push older ones down, so it holds our oldest block
    // or one above it. Rejected blocks are on the pool's pages but not in our list, so it can fall short;
    // after each page the next one down, which never skips a block for the same reason.
    older: (e) => `https://pearlfortune.org/api/v1/blocks?page=${fortunePage(e)}`,
    next: (e) => fortunePage(e) + 1,
    parse: (o) => objects(o?.data?.blocks, (b) => /reject|fail|invalid/i.test(b?.submit_status || "") ? false :
      block(b?.block_height, Date.parse(b?.created_at) / 1000, b?.effort, /orphan/i.test(b?.submit_status || ""))),
  },
  // The last 100 blocks: hash:time:difficulty:shares:orphaned:reward:solo. On Pearl, Lucky Pool
  // leaves orphaned="0" and sets reward="0" on orphaned blocks (verified on block 156256, v2 status
  // "orphaned"); its round shares reset on orphans, so an orphan's own effort is real work.
  "https://pearl.luckypool.io/": {
    budget: "Lucky Pool",
    latest: "https://pearl.luckypool.io/api/stats",
    parse: (o) => pairs(o?.pool?.blocks, (p, h) => p.length < 6 ? null : p[6] === "1" ? false :
      block(h, p[1], shares(p[2], p[3]), p[4] === "1" || amount(p[5]) === 0)),
    // 31 UTC days: date (the day's last second), block (canonical blocks only — excludes orphan),
    // effort (mean effort of those canonical blocks), orphan, solo. Total blocks for the day are
    // block + orphan, with 1.0 expected effort added per orphan since block-stats omits orphan effort.
    // A day with solo blocks is left out, which leaves a gap the week cannot cross.
    days: "https://pearl.luckypool.io/api/block-stats",
    parseDays: (o) => objects(o?.data, (d) => {
      const start = Number(d?.date) + 1 - DAY, n = d?.block, e = amount(d?.effort), o = d?.orphan ?? 0;
      if (Number(d?.solo ?? 0) !== 0) return false;
      return Number.isSafeInteger(start) && start > 0 && start % DAY === 0 && Number.isSafeInteger(n) && n >= 0 && e != null &&
        Number.isSafeInteger(o) && o >= 0 ? [start, n + o, n * e + o, o] : null;
    }),
  },
  // hash:time:difficulty:shares:score:hash:status:reward:address:region:scheme. /api/stats has
  // the newest blocks; get_blocks?height=H the ten before H.
  "https://pearl.herominers.com/": {
    budget: "HeroMiners",
    keep: 35 * DAY,
    backfillSpan: (SHARE_YIELD_DAYS + 1) * DAY,
    latest: "https://pearl.herominers.com/api/stats",
    older: (e) => `https://pearl.herominers.com/api/get_blocks?height=${e.cursor ?? e.blocks[0][0]}`,
    // Below the lowest block that page held, solo ones included: ten solo blocks in a row would
    // otherwise be asked for again every round.
    next: (e, o) => {
      const heights = Array.isArray(o) ? o.filter((_, i) => i % 2).map(Number).filter((h) => Number.isSafeInteger(h) && h > 0) : [];
      const low = heights.length ? Math.min(...heights) : null;
      return low && low < (e.cursor ?? e.blocks[0][0]) ? low : null;
    },
    // The public tail field can say "prop" on a SOLO block. HeroMiners' own
    // renderer recognizes SOLO by the score's "s" prefix (for example "s0").
    parse: (o) => pairs(Array.isArray(o) ? o : o?.pool?.blocks, (p, h) => p.length < 7 ? null : /^s/i.test(p[4] || "") || /solo/i.test(p[10] || "") ? false :
      block(h, p[1], shares(p[2], p[3]), /orphan/i.test(p[6]))),
  },
  // The last 50 blocks, each with its effort and lifecycle ("orphan" when it lost the race). Kept for the long span:
  // 50 blocks is about nine days of it, so the list only grows by reading it every snapshot.
  "https://pearl.jetskipool.ai/": {
    budget: "Jetski",
    span: LONG_SPAN,
    keep: LONG_SPAN + DAY,
    latest: "https://pearl.jetskipool.ai/api/stats",
    parse: (o) => objects(o?.recent_blocks_found, (b) => block(b?.height, b?.time, b?.effort, /orphan/i.test(b?.lifecycle_status || ""))),
  },
  // /api/v1/pearl/blocks (2026-12-10): newest first, at most 100 a page, each with its effort (1 = the network
  // difficulty's work) and status (waiting, confirmed, orphaned). `next` is the `before` cursor for older pages.
  // About 12 blocks a day at ~3 EH/s, so the long span, as Jetski's, with cursor backfill up to 30 days.
  "https://pearlhash.io/": {
    budget: "Pearlhash.io",
    span: LONG_SPAN,
    keep: LONG_SPAN + DAY,
    backfillSpan: LONG_SPAN + 3600,
    latest: "https://pearlhash.io/api/v1/pearl/blocks?limit=100",
    older: (e) => Number.isSafeInteger(e.cursor) && e.cursor > 0
      ? `https://pearlhash.io/api/v1/pearl/blocks?limit=100&before=${e.cursor}` : null,
    initialCursor: (o) => Number.isSafeInteger(o?.next) && o.next > 0 ? o.next : null,
    next: (e, o) => Number.isSafeInteger(o?.next) && o.next > 0 && (e.cursor == null || o.next < e.cursor) ? o.next : null,
    parse: (o) => objects(o?.blocks, (b) => block(b?.height, b?.found_at, b?.effort, /orphan/i.test(b?.status || ""))),
  },
};

/// Adds a list to the stored one. The newest list must reach back into what is stored, or
/// blocks between them may be missing and the store starts again from it. An older page
/// extends the store backwards (each source asks only for pages that join on).
export function mergeEfforts(stored, list, t, older = false, keep = EFFORT_KEEP) {
  if (!Array.isArray(list) || !list.length) return validEffort(stored) ? stored : null;
  const fresh = [...new Map(list.map((b) => [b[0], b])).values()].sort((a, b) => a[0] - b[0]);
  let blocks, since, restarted = false;
  if (!validEffort(stored) || !stored.blocks.length) {
    if (older) return null;
    blocks = fresh; since = fresh[0][1]; restarted = true;
  } else if (older) {
    const oldest = stored.blocks[0][0];
    const before = fresh.filter((b) => b[0] < oldest);
    if (!before.length) return stored;
    blocks = [...before, ...stored.blocks]; since = Math.min(stored.since, before[0][1]);
  } else if (fresh[0][0] > stored.blocks.at(-1)[0]) {
    blocks = fresh; since = fresh[0][1]; restarted = true;
  } else {
    const byHeight = new Map(stored.blocks.map((b) => [b[0], b]));
    for (const b of fresh) byHeight.set(b[0], b);
    blocks = [...byHeight.values()].sort((a, b) => a[0] - b[0]); since = stored.since;
  }
  // A pool that re-dates a block cannot make the list run backwards.
  for (let i = 1; i < blocks.length; i++) if (blocks[i][1] < blocks[i - 1][1]) blocks[i] = [blocks[i][0], blocks[i - 1][1], blocks[i][2], blocks[i][3]];
  blocks = blocks.filter((b) => b[1] >= t - keep).slice(-EFFORT_MAX);
  if (!blocks.length) return null;
  const next = { since: Math.max(since, blocks[0][1]), blocks };
  // Daily totals stay with the list whatever happens to it (they are the pool's own, by day).
  if (validDays(stored?.days)) next.days = stored.days.filter((d) => d[0] >= t - EFFORT_KEEP - DAY);
  // Where the backfill goes on from belongs to the list it was worked out for.
  if (!restarted && stored.cursor !== undefined) next.cursor = stored.cursor;
  if (!restarted && finite(stored?.observedAt)) next.observedAt = stored.observedAt;
  if (!restarted && stored?.sourceVersion === 2) next.sourceVersion = 2;
  return validEffort(next) ? next : null;
}

/// Fetches each pool's newest blocks and, while the stored list is short of a week, one older page
/// or the pool's daily totals.
async function refreshEfforts(stored, ids, t, fetchJSON) {
  const out = new Map();
  await Promise.all(ids.map(async (id) => {
    const source = EFFORT_SOURCES[id], before = stored.get(effortKey(id));
    let effort = validEffort(before) && (id !== HERO || before.sourceVersion === 2) ? before : null;
    const keep = source.keep ?? EFFORT_KEEP;
    const short = !!effort?.blocks.length && effort.since > t - (source.backfillSpan ?? FEE_SPAN + 3600);
    const olderUrl = short && source.older ? source.older(effort) : null, backfill = !!olderUrl;
    const [latest, older, daily] = await Promise.allSettled([fetchJSON(source.latest, source.budget),
      backfill ? fetchJSON(olderUrl, source.budget) : null,
      short && source.days ? fetchJSON(source.days, source.budget) : null]);
    const oldest = effort?.blocks[0]?.[0];
    if (latest.status === "fulfilled") {
      const parsed = source.parse(latest.value);
      effort = mergeEfforts(effort, parsed, t, false, keep);
      if (id === HERO && effort && Array.isArray(parsed) && parsed.length) effort = { ...effort, observedAt: t, sourceVersion: 2 };
      // Cursor-paginated lists (Pearlhash.io) expose their first older-page cursor on the newest page.
      if (effort && source.initialCursor && (oldest == null || effort.blocks[0][0] !== oldest)) {
        const init = source.initialCursor(latest.value);
        if (Number.isSafeInteger(init) && init > 0) effort = { ...effort, cursor: init };
      }
    }
    // The older page was asked for below the stored list; if the newest list started over, it no longer joins.
    const page = effort && backfill && effort.blocks[0][0] === oldest && older.status === "fulfilled" && older.value ? source.parse(older.value) : null;
    if (page) {
      effort = mergeEfforts(effort, page, t, true, keep) || effort;
      // Read, so the next round asks for the page after it (`before` is the list it was chosen for).
      const cursor = source.next?.(before, older.value);
      if (Number.isSafeInteger(cursor) && cursor > 0) effort = { ...effort, cursor };
      else if (source.initialCursor && effort.cursor !== undefined) { const { cursor: _, ...rest } = effort; effort = rest; }
    }
    if (effort && short && source.days && daily.status === "fulfilled" && daily.value) {
      const days = source.parseDays(daily.value)?.filter((d) => d[0] >= t - EFFORT_KEEP - DAY);
      if (days?.length && validDays(days)) effort = { ...effort, days };
    }
    out.set(id, effort);
  }));
  return out;
}

/// Block luck per window: the pool's blocks ÷ the blocks its reported work should have found
/// at each moment's difficulty (`ratio`), and what both come to per PH·day. Only segments
/// wholly inside the window count; holes are unobserved time, never zero work.
export function luckWindows(history, t = now()) {
  if (!validHistory(history) || !history.segments.length) return {};
  const { ts: end, fee, unit, reward } = history.last;
  if (end > t + 60 || end < t - 1800) return {};
  const out = {};
  for (const [name, span] of Object.entries(LUCK_WINDOWS)) {
    const segments = history.segments.filter((s) => s.start >= end - span);
    const sum = (f) => segments.reduce((total, s) => total + f(s), 0);
    const covered = sum((s) => s.end - s.start);
    if (covered < span * COVERAGE) continue;
    // Segments from before these fields existed: the pool's fee and the network's yield
    // per PH·day barely move inside the fortnight they can still be part of.
    const gross = sum((s) => s.grossPRL ?? (fee < 100 ? s.netPRL / (1 - fee / 100) : NaN));
    const work = sum((s) => s.work ?? s.expectedPRL / unit), expected = sum((s) => s.expectedPRL);
    if (!finite(gross) || !(work > 0) || !(expected > 0)) continue;
    out[name] = { start: segments[0].start, end, covered, blocks: sum((s) => s.blocks),
      expectedBlocks: sum((s) => segExpectedBlocks(s, reward)), ratio: gross / expected,
      grossPerPH: gross / work, theoreticalPerPH: expected / work };
  }
  return out;
}

const validLuck = (w, span, t) => !!w && finite(w.start) && finite(w.end) && w.end > w.start &&
  w.end - w.start <= span + 3600 && w.end <= t + 60 && w.end >= t - 1800 &&
  finite(w.covered) && w.covered >= span * COVERAGE && Number.isSafeInteger(w.blocks) && w.blocks >= 0 &&
  [w.expectedBlocks, w.ratio, w.grossPerPH, w.theoreticalPerPH].every((v) => finite(v) && v >= 0) &&
  w.expectedBlocks > 0 && w.theoreticalPerPH > 0;

// ── PearlHash: its accepted-share rate, recorded to learn what its own numbers mean ───────
// Delisted at its request (2026-11-17): its row only reaches the delisted view (overview.js), but the record goes on.

/// PearlHash publishes no per-block effort, only `hashrate_diff_5m` in `/api/stats`: its accepted
/// share difficulty per second (an account's value ÷ the pool's equals that account's share of
/// an hourly payout). Per UTC day this keeps the observed seconds, the canonical blocks found and
/// the blocks each reading predicts, up to 60 days, feeding its 30-day rolling output estimate.
export const PEARLHASH_STATS = "https://pearlhash.xyz/api/stats";
const PH_KEY = "public:pearlhash-work:v1", PH_DAYS = 60;
const validPHPoint = (p) => !!p && finite(p.ts) && p.ts > 0 && Number.isSafeInteger(p.blocks) && p.blocks >= 0 &&
  finite(p.diffRate) && p.diffRate >= 0 && finite(p.display) && p.display >= 0 && finite(p.difficulty) && p.difficulty > 0;
const validPHDays = (days) => Array.isArray(days) && days.length <= PH_DAYS + 1 && days.every((d, i) => Array.isArray(d) &&
  d.length === 5 && Number.isSafeInteger(d[0]) && d[0] % DAY === 0 && d.slice(1).every((v) => finite(v) && v >= 0) &&
  Number.isSafeInteger(d[2]) && (!i || d[0] > days[i - 1][0]));

/// Adds one observation. Like the PPLNS history, a gap, a counter that went back or an implausible
/// jump leaves the interval out. Per day: [UTC day, seconds, blocks found, blocks predicted by the
/// accepted-share rate at 2^48 hashes a unit, blocks predicted by the displayed hashrate].
export function extendPearlHashWork(previous, point) {
  if (!validPHPoint(point)) return previous;
  const ok = previous && validPHPoint(previous.last) && validPHDays(previous.days);
  const days = ok ? previous.days.filter((d) => d[0] >= Math.floor(point.ts / DAY) * DAY - PH_DAYS * DAY).map((d) => [...d]) : [];
  const last = ok ? previous.last : null, dt = last ? point.ts - last.ts : 0;
  if (last && dt <= 0) return previous;
  if (last && dt <= MAX_GAP && point.blocks >= last.blocks) {
    const difficulty = (last.difficulty + point.difficulty) / 2;
    const accepted = (last.diffRate + point.diffRate) / 2 * dt / difficulty;
    const shown = (last.display + point.display) / 2 * dt / (difficulty * 2 ** 48);
    const blocks = point.blocks - last.blocks;
    if (blocks <= Math.max(5, 10 * Math.max(accepted, shown)) && finite(accepted) && finite(shown)) {
      const day = Math.floor(point.ts / DAY) * DAY;
      if (days.at(-1)?.[0] !== day) days.push([day, 0, 0, 0, 0]);
      const d = days.at(-1);
      d[1] += dt; d[2] += blocks; d[3] += accepted; d[4] += shown;
    }
  }
  return { last: { ts: point.ts, blocks: point.blocks, diffRate: point.diffRate, display: point.display, difficulty: point.difficulty }, days };
}

/// PearlHash's row (its blocks: our node's count by its payout address, chainstats.js) and the network difficulty from
/// the snapshot, its own rate and display from `/api/stats` (the snapshot's own read, else asked again).
async function recordPearlHash(stored, snapshot, fetchJSON) {
  const row = snapshot.rows.find((r) => r.id === PEARLHASH && !r.solo);
  const difficulty = snapshot.network?.difficulty;
  if (!row || !Number.isSafeInteger(row.lifetimeBlocks) || !finite(difficulty) || difficulty <= 0) return null;
  let o;
  try { o = await fetchJSON(PEARLHASH_STATS, "PearlHash"); } catch { return null; }
  const point = { ts: snapshot.ts, blocks: row.lifetimeBlocks, diffRate: amount(o?.hashrate_diff_5m), display: amount(o?.hashrate), difficulty };
  const previous = stored.get(PH_KEY), next = extendPearlHashWork(previous, point);
  return next !== previous ? next : null;
}

// ── Peryn: its own accepted-share totals by hour and by UTC day, for its luck ───────────────
// Peryn publishes no per-block effort (/api/v1/blocks: height, time, reward, status). Its hashrate is, by its own
// stated formula, its accepted share difficulty × 2^64 / 0xffff per second: the work its shares did, in the unit our
// display of it uses. /api/pool/live (the overview's own read of it) gives that per hour (`hourly`, the last 25, the
// current one over the time it has run) and per UTC day (`history`, 14 days, today so far), and its blocks by status
// (`blocks.byStatus`; `blocks.found` leaves the orphaned ones out). Checked 2026-12-07: the last 25 hours' totals agree
// with its usefulWork.last24h. Those totals stand in for Σ effort in the PPLNS estimate (perynPPLNSMeasurement), the
// way the other pools' block lists do; its block counters give its own orphan rate (perynOrphanWindow).
export const PERYN_POOL = "https://peryn.ai/";
export const PERYN_STATS = "https://app.peryn.ai/api/pool/live";
const PERYN_KEY = "public:peryn-work:v1", PERYN_HOUR = 3600;
const PERYN_MAX = { hours: EFFORT_KEEP / PERYN_HOUR + 2, days: EFFORT_KEEP / DAY + 2, counts: EFFORT_KEEP / CHAIN_STEP + 2 };
/// [start, end, mean H/s over it]: one per hour or UTC day, `end` short of the period's while it was still running.
const validSpans = (list, unit, max) => Array.isArray(list) && list.length <= max && list.every((s, i) => Array.isArray(s) &&
  s.length === 3 && Number.isSafeInteger(s[0]) && s[0] > 0 && s[0] % unit === 0 && Number.isSafeInteger(s[1]) &&
  s[1] > s[0] && s[1] <= s[0] + unit && finite(s[2]) && s[2] >= 0 && (!i || s[0] >= list[i - 1][1]));
/// [time, its blocks (orphaned ones included), orphaned]: an hour apart, and the latest.
const validCounts = (list) => Array.isArray(list) && list.length <= PERYN_MAX.counts && list.every((c, i) => Array.isArray(c) &&
  c.length === 3 && c.every(Number.isSafeInteger) && c[0] > 0 && c[2] >= 0 && c[2] <= c[1] &&
  (!i || c[0] > list[i - 1][0] && c[1] >= list[i - 1][1] && c[2] >= list[i - 1][2]));
const validPerynWork = (r) => !!r && r.v === 1 && validSpans(r.hours, PERYN_HOUR, PERYN_MAX.hours) &&
  validSpans(r.days, DAY, PERYN_MAX.days) && validCounts(r.counts);

/// Its `hourly` or `history` entries as spans, or null when one cannot be read.
function perynSpans(list, field, unit, generated) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const e of list) {
    const ms = typeof e?.[field] === "string" ? Date.parse(e[field]) : NaN, start = ms / 1000, rate = amount(e?.hashrate);
    if (!Number.isSafeInteger(start) || start <= 0 || start % unit || rate == null) return null;
    const end = Math.min(start + unit, generated);
    if (end > start) out.push([start, end, rate]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
/// A period read again replaces the one stored when it has run at least as long.
function mergeSpans(stored, fresh, from) {
  const byStart = new Map(stored.map((s) => [s[0], s]));
  for (const s of fresh) if (!byStart.has(s[0]) || s[1] >= byStart.get(s[0])[1]) byStart.set(s[0], s);
  return [...byStart.values()].filter((s) => s[1] > from).sort((a, b) => a[0] - b[0]);
}

/// Adds one /api/pool/live reply (`o`) read at `t`. A reply that is not fresh, or a part of it that cannot be read,
/// leaves what is stored; a block counter that went back starts the counters again.
export function extendPerynWork(previous, o, t = now()) {
  const generated = Math.floor(Date.parse(o?.generatedAt) / 1000);
  if (!Number.isSafeInteger(generated) || generated > t + 60 || generated < t - 1800) return previous;
  const ok = validPerynWork(previous) ? previous : { v: 1, hours: [], days: [], counts: [] }, from = t - EFFORT_KEEP;
  const hours = perynSpans(o?.hourly, "hour", PERYN_HOUR, generated), days = perynSpans(o?.history, "day", DAY, generated);
  let counts = ok.counts.filter((c) => c[0] > from);
  const status = o?.blocks?.byStatus, n = (k) => status?.[k] ?? 0;
  const read = ["submitted", "pending", "mature", "orphaned"].map(n);
  if (status && typeof status === "object" && read.every((v) => Number.isSafeInteger(v) && v >= 0)) {
    const point = [generated, read.reduce((a, b) => a + b, 0), n("orphaned")], last = counts.at(-1);
    if (!last || point[0] > last[0]) {
      if (last && (point[1] < last[1] || point[2] < last[2])) counts = [];
      // Hourly points, and the latest: a newer one replaces a latest under an hour past the point before it.
      else if (counts.length >= 2 && last[0] - counts.at(-2)[0] < CHAIN_STEP) counts.pop();
      counts.push(point);
    }
  }
  const next = { v: 1, hours: mergeSpans(ok.hours, hours || [], from), days: mergeSpans(ok.days, days || [], from), counts };
  return validPerynWork(next) ? next : previous;
}

/// Peryn's own orphan rate over the last week (at least a day of counters, MIN_ORPHAN_BLOCKS blocks), as orphanWindow's.
export function perynOrphanWindow(record, t = now()) {
  if (!validPerynWork(record) || !record.counts.length) return null;
  const last = record.counts.at(-1), first = record.counts.find((c) => c[0] >= t - FEE_SPAN);
  if (last[0] > t + 60 || last[0] < t - 1800 || !first) return null;
  const o = { start: first[0], end: last[0], blocks: last[1] - first[1], orphans: last[2] - first[2], source: "pool" };
  return validOrphans(o, t) ? o : null;
}

/// Peryn's work over (a, b], from its hourly totals and, where they do not reach, its daily ones: the seconds they cover
/// and the PH·days they hold (our history's unit of work).
function perynWork(record, a, b) {
  let seconds = 0, hashes = 0, gaps = [[a, b]];
  for (const spans of [record.hours, record.days]) {
    const left = [];
    for (const [lo0, hi0] of gaps) {
      let cursor = lo0;
      for (const [s, e, rate] of spans) {
        if (s >= hi0) break;
        if (e <= cursor) continue;
        const lo = Math.max(cursor, s), hi = Math.min(hi0, e);
        if (lo > cursor) left.push([cursor, lo]);
        seconds += hi - lo; hashes += rate * (hi - lo); cursor = hi;
      }
      if (cursor < hi0) left.push([cursor, hi0]);
    }
    gaps = left;
  }
  return { seconds, work: hashes / 1e15 / DAY };
}

/// pplnsMeasurement for Peryn: its own share totals take the place of Σ effort. In each segment they count at the
/// segment's chain rate (the blocks its display expected per PH·day); where they do not reach, the display stands in,
/// as it does for a round still open, and most of the observed time must be theirs. Its orphans are the rate the
/// summary serves (`orphans`: its own counters' or our node's, the higher) applied to the blocks the chain credited.
export function perynPPLNSMeasurement(history, record, orphans, t = now()) {
  if (!validHistory(history) || !validPerynWork(record) || !validOrphans(orphans, t) || orphans.orphans >= orphans.blocks) return null;
  const end = history.last.ts, segments = history.segments.filter((s) => s.end > end - FEE_SPAN);
  if (!segments.length) return null;
  const start = segments[0].start;
  const sum = (field) => segments.reduce((total, s) => total + s[field], 0);
  const covered = segments.reduce((total, s) => total + s.end - s.start, 0);
  if (covered < MIN_WINDOW || end - start > FEE_SPAN + 3600 || end > t + 60 || end < t - 1800) return null;
  const fee = history.last.fee, reward = history.last.reward;
  const gross = segments.reduce((total, s) => total + (s.grossPRL ?? (fee < 100 ? s.netPRL / (1 - fee / 100) : NaN)), 0);
  const netPRL = gross * (1 - fee / 100), expectedPRL = sum("expectedPRL");
  if (!finite(netPRL) || !finite(expectedPRL) || expectedPRL <= 0) return null;
  const expectedBlocks = segments.reduce((total, s) => total + segExpectedBlocks(s, reward), 0);
  if (!(expectedBlocks >= MIN_PPLNS_BLOCKS)) return null;
  let work = 0, own = 0;
  for (const s of segments) {
    const shown = segExpectedBlocks(s, reward), span = s.end - s.start, its = perynWork(record, s.start, s.end);
    if (finite(s.work) && s.work > 0 && its.seconds > 0) {
      work += shown * (1 - its.seconds / span) + shown * its.work / s.work;
      own += its.seconds;
    } else work += shown;
  }
  if (own < covered * COVERAGE || !(work > 0)) return null;
  const chainBlocks = sum("blocks");
  const lost = Math.round(chainBlocks * orphans.orphans / (orphans.blocks - orphans.orphans)), poolBlocks = chainBlocks + lost;
  if (!chainBlocks) return null;
  // As pplnsMeasurement's: luck out by its mean work per block, capped at its fee and orphans.
  const rawRatio = netPRL / expectedPRL * work / poolBlocks;
  const cap = (1 - fee / 100) * chainBlocks / poolBlocks;
  const ratio = Math.min(rawRatio, cap), capped = rawRatio > cap;
  if (!finite(ratio)) return null;
  return { id: history.id, pool: history.pool, scheme: "PPLNS", start, end, netPRL, expectedPRL, expectedBlocks,
    poolBlocks, orphans: lost, work, luck: poolBlocks / work, ratio, rawRatio, capped, feePercent: fee,
    estimated: true, sampleCount: sum("samples"), blocksSample: chainBlocks, covered, theoryBasis: "pool_effort" };
}

const estimatedRows = (rows) => rows.filter((r) => costEstimated(r, sharedPayout(r)) && Object.hasOwn(EFFORT_SOURCES, r.id));
async function histories(db, rows) {
  const keys = [...new Set([...rows.filter(sharedPayout).map((r) => key(r.id)), ...estimatedRows(rows).map((r) => effortKey(r.id)),
    ...(rows.some((r) => r.id === PEARLHASH) ? [PH_KEY] : []), ...(rows.some((r) => r.id === PERYN_POOL) ? [PERYN_KEY] : []), CHAIN_KEY])];
  if (!keys.length) return new Map();
  const { results } = await db.prepare(`SELECT k,v FROM kv WHERE k IN (${keys.map(() => "?").join(",")})`).bind(...keys).all();
  return new Map(results.flatMap(({ k, v }) => { try { return [[k, JSON.parse(v)]]; } catch { return []; } }));
}

// The merges return a new object even when nothing changed; rewriting a list of up to 3,000 blocks
// every five minutes for nothing costs D1 writes.
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/// `fetchJSON(url, budget)` reads a pool's block list; without it the stored lists are used as they are.
/// `prefetched` (url → parsed body) holds pages the snapshot itself just read — our node's blocks,
/// HeroMiners' /api/stats — used as they are instead of asking again. `claims` (row id → heights) are
/// the blocks other pools' own replies in the snapshot list, for learnOwners.
export async function recordPPLNSSnapshot(db, snapshot, fetchJSON = null, prefetched = null, claims = {}, carried = null) {
  if (snapshot.stale) return;
  if (fetchJSON && prefetched) {
    const fetchUpstream = fetchJSON;
    fetchJSON = (url, budget) => Object.hasOwn(prefetched, url) && prefetched[url] != null
      ? Promise.resolve(prefetched[url]) : fetchUpstream(url, budget);
  }
  const stored = await histories(db, snapshot.rows), writes = [], summary = [];
  const ids = [...new Set(estimatedRows(snapshot.rows).map((r) => r.id))];
  // The block lists, PearlHash's rate and our node's blocks do not depend on each other: asked for
  // together, the snapshot's first reader waits for the slowest, not for all in turn.
  const [efforts, pearlhash, node, perynLive] = await Promise.all([
    fetchJSON ? refreshEfforts(stored, ids, snapshot.ts, fetchJSON)
      : new Map(ids.map((id) => [id, validEffort(stored.get(effortKey(id))) ? stored.get(effortKey(id)) : null])),
    fetchJSON ? recordPearlHash(stored, snapshot, fetchJSON) : null,
    fetchJSON ? Promise.resolve().then(() => fetchJSON(NODE_BLOCKS, "overview-node")).catch(() => null) : null,
    fetchJSON && snapshot.rows.some((r) => r.id === PERYN_POOL) ? Promise.resolve().then(() => fetchJSON(PERYN_STATS, "Peryn")).catch(() => null) : null,
  ]);
  if (pearlhash) writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(PH_KEY, JSON.stringify(pearlhash), snapshot.ts));
  let perynRecord = stored.get(PERYN_KEY);
  if (perynLive) {
    const next = extendPerynWork(perynRecord, perynLive, snapshot.ts);
    if (next !== perynRecord && !same(next, perynRecord)) {
      perynRecord = next;
      writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(PERYN_KEY, JSON.stringify(next), snapshot.ts));
    }
  }
  // The explorer's orphan list is no longer read (2026-11-18): the record keeps its counters and owners.
  const recent = null;
  for (const [id, effort] of efforts) if (effort && !same(effort, stored.get(effortKey(id))))
    writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(effortKey(id), JSON.stringify(effort), snapshot.ts));
  let chain = validChain(stored.get(CHAIN_KEY)) ? stored.get(CHAIN_KEY) : null;
  if (fetchJSON) {
    const extended = extendChainOrphans(chain, recent, snapshot.rows, snapshot.ts, (id, row) => counterSeed(stored.get(key(id)), row, snapshot.ts));
    const listed = { ...claims };
    for (const [id, effort] of efforts) if (effort) listed[id] = [...(listed[id] || []), ...effort.blocks.filter((b) => b[3] === 0).map((b) => b[0])];
    const next = extended && { ...extended, owners: learnOwners(addressOwners(chain?.owners, null, snapshot.rows), node, listed, snapshot.ts) };
    if (next && !same(next, chain)) { chain = next; writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)").bind(CHAIN_KEY, JSON.stringify(chain), snapshot.ts)); }
  }
  const orphanRate = (row) => worseOrphans(efforts.get(row.id) ? orphanWindow(efforts.get(row.id), snapshot.ts)
    : row.id === PERYN_POOL ? perynOrphanWindow(perynRecord, snapshot.ts) : null,
    chain && !row.solo ? nodeOrphanWindow(node, chain, row.id, snapshot.ts) : null);
  const summarized = new Set();
  for (const row of snapshot.rows) {
    const previous = stored.get(key(row.id));
    // A row whose hashrate was carried forward from an older hourly mean when its API failed
    // must not extend its work history (leave a clean gap instead), while still keeping its
    // existing luck / PPLNS / orphan summary in SUMMARY_KEY.
    const point = carried?.has(row.id) ? null : pplnsPoint(snapshot, row);
    if (!point && !validHistory(previous)) continue;
    const span = Object.hasOwn(EFFORT_SOURCES, row.id) ? EFFORT_SOURCES[row.id].span ?? FEE_SPAN : FEE_SPAN;
    const next = point ? extendPPLNSHistory(previous, row.id, row.name, point, Math.max(KEEP, span + DAY)) : previous;
    if (point && next !== previous) writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)")
      .bind(key(row.id), JSON.stringify(next), snapshot.ts));
    // Every shared contract gets luck windows; a cost estimate only where `costEstimated` says so
    // and the pool publishes its blocks' effort (PearlHash: its share record; Peryn: its share totals). The
    // measurement keeps scheme "PPLNS": it names the kind of estimate, not the pool's contract.
    const effort = row.id === PEARLHASH ? pearlhash ?? stored.get(PH_KEY) : efforts.get(row.id), orphans = orphanRate(row);
    const pplns = row.id === HERO ? rollingShareMeasurement(effort, sharedPayout(row)?.fee, snapshot.ts)
      : row.id === PEARLHASH ? rollingPearlHashMeasurement(effort, sharedPayout(row)?.fee, snapshot.ts)
      : !costEstimated(row, sharedPayout(row)) ? null
      : row.id === PERYN_POOL ? perynPPLNSMeasurement(next, perynRecord, orphans, snapshot.ts)
      : pplnsMeasurement(next, snapshot.ts, effort, span);
    summary.push({ id: row.id, pool: row.name, luck: luckWindows(next, snapshot.ts), pplns, orphans });
    summarized.add(row.id);
  }
  // Pools with no shared contract (PPS) still get the chain's orphan rate.
  for (const row of snapshot.rows) {
    if (summarized.has(row.id) || row.solo || !row.id || !row.name) continue;
    const orphans = orphanRate(row);
    if (orphans) summary.push({ id: row.id, pool: row.name, luck: {}, pplns: null, orphans });
  }
  if (summary.length) writes.push(db.prepare("INSERT OR REPLACE INTO kv(k,v,ts) VALUES(?,?,?)")
    .bind(SUMMARY_KEY, JSON.stringify({ ts: snapshot.ts, rows: summary }), snapshot.ts));
  if (writes.length) await db.batch(writes);
}

/// Which pool each payout address belongs to (address → row id), as the chain record keeps it; {} without one.
export async function readOwners(db) {
  try {
    const o = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k=?").bind(CHAIN_KEY).first())?.v || "null");
    return validChain(o) && o.owners ? o.owners : {};
  } catch { return {}; }
}

/// The latest recorded windows and PPLNS estimates → { pplns: [measurement], luck: Map(id → { pool, windows }) }.
export async function readPoolLuck(db, t = now()) {
  const out = { pplns: [], luck: new Map() };
  let o = null;
  try { o = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k=?").bind(SUMMARY_KEY).first())?.v || "null"); } catch {}
  if (!o || !finite(o.ts) || o.ts > t + 60 || o.ts < t - 1800 || !Array.isArray(o.rows)) return out;
  for (const r of o.rows) {
    if (typeof r?.id !== "string" || typeof r.pool !== "string") continue;
    // A summary written before a rename is read under the new name.
    if (validPPLNSMeasurement(r.pplns, t) && r.pplns.id === r.id) out.pplns.push({ ...r.pplns, pool: currentName(r.pplns.pool) });
    const windows = Object.fromEntries(Object.entries(LUCK_WINDOWS)
      .flatMap(([name, span]) => validLuck(r.luck?.[name], span, t) ? [[name, r.luck[name]]] : []));
    const orphans = validOrphans(r.orphans, t) ? { start: r.orphans.start, end: r.orphans.end, blocks: r.orphans.blocks,
      orphans: r.orphans.orphans, source: r.orphans.source ?? "pool" } : null;
    if (Object.keys(windows).length || orphans) out.luck.set(r.id, { pool: currentName(r.pool), windows, orphans });
  }
  return out;
}

/// Rows gain `luck` — the windows recorded under the same id and pool name, or null — and
/// `orphans`, the pool's own orphan count over the last week, or null.
export function attachLuck(snapshot, luck) {
  return { ...snapshot, rows: snapshot.rows.map((row) => {
    const found = luck.get(row.id), own = !!found && found.pool === row.name && !row.solo;
    return { ...row, luck: own && Object.keys(found.windows).length ? found.windows : null, orphans: own ? found.orphans ?? null : null };
  }) };
}
