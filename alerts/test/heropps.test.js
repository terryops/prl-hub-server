import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { heroSchemeName, heroRounds, mergeHeroRounds, heroMeasurement, refreshHeroFees, HERO_FEES_KEY, HERO_SAMPLES_KEY } from "../src/heropps.js";
import { expectedEarnings, readRealFees, attachRealFees, validMeasurement } from "../src/realfees.js";
import { buildOverview } from "../src/overview.js";
import { makeEnv, call, setNow, restoreNow } from "./helpers.js";

const fixture = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/real_fee_samples.json", import.meta.url), "utf8"));
const prop = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/herominers_address_prop.json", import.meta.url), "utf8"));
const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
const DAY = 86400, ROUND = 4320, MATURE = 100 * 194, UNIT = 2 ** 32;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

// Pearl's unlocked line: height : hash : difficulty : block reward : reward : shares : round shares : status : nonce :
// region : scheme : round shares : score : round score : fee % : effort [: ppsEarned].
const line = ({ h, score, reward = 0, status = "unlocked", scheme = "pps+", effort = "1939975523261767726", earned = null, roundScore = 9e12 }) =>
  [h, "", 4.16e12, 215e9, reward, score, 9e12, status, "ab".repeat(32), "as-hk", scheme, 9e12, score, roundScore, 1,
    ...(effort == null && earned == null ? [] : [effort ?? "", ...(earned == null ? [] : [earned])])].join(":");

test("HeroMiners' scheme names: pps+ and ppsp are PPS+, the rest upper-cased; the overview row follows", () => {
  assert.deepEqual(["pps+", " PPSP ", "prop", "pplns", "", null, 7].map(heroSchemeName), ["PPS+", "PPS+", "PROP", "PPLNS", null, null, null]);
  const network = { hashrate: 10e18, reward: 2000, prlPerTHDay: 0.02 };
  const hero = { name: "HeroMiners", url: "https://pearl.herominers.com", scheme: "PPLNS", hashrate: 1e18, fee: 1, blocks: 40, miners: null };
  for (const rewardScheme of ["pps+", "ppsp"]) {
    const row = buildOverview([hero], network, { hero: { config: { rewardScheme, fee: 1 }, pool: {} } })[0];
    assert.deepEqual([row.scheme, row.pps, row.fee, row.payouts[0].scheme], ["PPS+", true, 1, "PPS+"]);
  }
  assert.equal(buildOverview([hero], network, { hero: { config: { rewardScheme: "prop", fee: 1 }, pool: {} } })[0].scheme, "PROP");
});

test("rounds: today's PROP reply has rounds but none PPS+; a PPS+ round is its share earnings plus, once matured, its fees", () => {
  const today = heroRounds(prop);
  assert.ok(today.rounds.length >= 20);
  assert.ok(today.rounds.every((r) => r[4] === 0 && r[3] === 0));
  assert.ok(today.rounds.every((r, i) => !i || r[0] > today.rounds[i - 1][0]));
  // 145758's line: score 677380096 units of 2^32 hashes.
  assert.equal(today.rounds.find((r) => r[0] === 145758)[2], 677380096 * UNIT);
  assert.equal(today.last, Math.max(...prop.unconfirmed.map((b) => Number(b.time))));
  const o = { stats: {}, unlocked: [
    line({ h: 12, score: 10, reward: 5e6, earned: 2e8 }), "1000",
    line({ h: 11, score: 10, reward: 5e6, earned: 2e8, status: "orphaned" }), "900",
    line({ h: 10, score: 10, reward: 5e6, earned: 2e8, roundScore: "s0" }), "800", // SOLO
    line({ h: 9, score: 10, reward: 5e6, earned: 2e8, roundScore: 1 }), "700", // SOLO
    line({ h: 8, score: 10, reward: 5e6, scheme: "pps+" }), "600", // PPS+ without its share earnings
    line({ h: 7, score: 10, reward: 5e6, earned: 2e8, status: "pending" }), "500",
    line({ h: 6, score: "x", reward: 5e6, earned: 2e8 }), "400",
    line({ h: 12, score: 10, reward: 5e6, earned: 2e8 }), "1000", // listed twice
  ], unconfirmed: [{ time: "1200" }] };
  assert.deepEqual(heroRounds(o), { last: 1200, rounds: [[8, 600, 10 * UNIT, 0, 0], [11, 900, 10 * UNIT, 2, 1], [12, 1000, 10 * UNIT, 2.05, 1]] });
  for (const bad of [null, {}, { error: "Not found" }, "x"]) assert.equal(heroRounds(bad), null);
});

test("kept rounds: a read joins on what is kept, or starts again; eight days are kept", () => {
  const r = (h, time) => [h, time, UNIT, 1, 1];
  const t = 100 * DAY;
  const kept = mergeHeroRounds(null, { rounds: [r(1, t - 3 * DAY), r(2, t - 2 * DAY)] }, t);
  assert.deepEqual(kept, { since: t - 3 * DAY, rounds: [r(1, t - 3 * DAY), r(2, t - 2 * DAY)] });
  const joined = mergeHeroRounds(kept, { rounds: [r(2, t - 2 * DAY), r(3, t - DAY)] }, t);
  assert.deepEqual(joined.rounds.map((x) => x[0]), [1, 2, 3]);
  assert.equal(joined.since, t - 3 * DAY);
  // A gap: rounds between the two reads may be missing.
  const restarted = mergeHeroRounds(joined, { rounds: [r(5, t - 3600)] }, t);
  assert.deepEqual(restarted, { since: t - 3600, rounds: [r(5, t - 3600)] });
  assert.deepEqual(mergeHeroRounds(joined, { rounds: [] }, t), joined);
  const later = mergeHeroRounds(joined, { rounds: [r(3, t - DAY)] }, t + 6 * DAY + 1);
  assert.deepEqual(later.rounds.map((x) => x[0]), [3]);
  assert.equal(later.since, t - DAY);
});

// A miner with `hashes` a round, a block every 1.2 h; PPS+ from `switchAt`, paying (1 − cost) of the chain's subsidy.
const RATE = 1e-17; // PRL per hash, for the synthetic measurement
const flat = ({ start, end, hashrate }) => hashrate * (end - start) * RATE;
function miner({ from, to, switchAt, cost = 0.01, hashes = 1e9 * UNIT, every = 1, orphan = 0 }) {
  const rounds = [];
  for (let time = from, h = 1; time < to; time += ROUND, h++) {
    if (h % every) continue;
    const pps = time >= switchAt ? 1 : 0, full = hashes * RATE * (1 - cost);
    rounds.push([h, time, hashes, pps ? (orphan && h % orphan === 0 ? full * 0.9 : full) : 0, pps]);
  }
  return { since: rounds[0][1], rounds };
}

test("measurement: the latest five complete days, all PPS+, run on from before and matured after", () => {
  const end = 200 * DAY, start = end - 5 * DAY, t = end + 6 * 3600;
  const a = miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: start - DAY });
  const o = heroMeasurement([a], flat, t);
  assert.deepEqual([o.pool, o.scheme, o.start, o.end, o.sampleCount, o.activeDays, o.addresses, o.theoryBasis],
    ["HeroMiners", "PPS+", start, end, 5, 5, 1, "hashrate_chain"]);
  near((1 - o.netPRL / o.expectedPRL) * 100, 1);
  assert.equal(o.rounds, a.rounds.filter((r) => r[1] >= start && r[1] < end).length);
  assert.equal(validMeasurement(o, t), true);
  // Two addresses at different costs add up by work.
  const b = miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: start - DAY, cost: 0.03, hashes: 3e9 * UNIT });
  near((1 - heroMeasurement([a, b], flat, t).netPRL / heroMeasurement([a, b], flat, t).expectedPRL) * 100, 2.5);
  // Partial history (2..4 complete PPS+ days): takes the longest complete window; under 2 complete days throws.
  const fourDays = heroMeasurement([miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: start + DAY })], flat, t);
  assert.deepEqual([fourDays.sampleCount, fourDays.activeDays, fourDays.start, fourDays.end], [4, 4, start + DAY, end]);
  assert.equal(validMeasurement(fourDays, t), true);
  const twoDays = heroMeasurement([miner({ from: end - 2 * DAY - 3600, to: t - MATURE, switchAt: 0 })], flat, t);
  assert.deepEqual([twoDays.sampleCount, twoDays.activeDays, twoDays.start, twoDays.end], [2, 2, end - 2 * DAY, end]);
  assert.equal(validMeasurement(twoDays, t), true);
  // Fewer than two complete PPS+ days, or none matured after the window yet.
  assert.throws(() => heroMeasurement([miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: end - DAY })], flat, t), /no_complete_window/);
  assert.throws(() => heroMeasurement([miner({ from: end - 2 * DAY + 3600, to: t - MATURE, switchAt: 0 })], flat, t), /no_complete_window/);
  assert.throws(() => heroMeasurement([miner({ from: end - 2 * DAY - 3600, to: end - 3600, switchAt: 0 })], flat, t), /no_complete_window/);
  // Until the next 00:00 the previous five days stand while today's rounds mature; then they are history.
  const early = miner({ from: start - 3 * DAY, to: end - 3600, switchAt: 0 });
  assert.equal(heroMeasurement([early], flat, t).end, end - DAY);
  assert.throws(() => heroMeasurement([early], flat, end + DAY), /no_complete_window/);
  // An address that skipped rounds: each round's work spreads over at most 3 hours, still 1%.
  near((1 - (({ netPRL, expectedPRL }) => netPRL / expectedPRL)(heroMeasurement([miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: 0, every: 7 })], flat, t))) * 100, 1);
  // Short-paid rounds (orphans) show as cost.
  assert.ok((({ netPRL, expectedPRL }) => 1 - netPRL / expectedPRL)(heroMeasurement([miner({ from: start - 2 * DAY, to: t - MATURE, switchAt: 0, orphan: 10 })], flat, t)) > 0.01);
});

// ── the hourly job, against HeroMiners and Blockbook replies ────────────────────────────────────────────────────
const POOL = "prl1" + "p".repeat(60), BIG = "prl1" + "b".repeat(60), MID = "prl1" + "m".repeat(60),
  SMALL = "prl1" + "s".repeat(60), NEXT = "prl1" + "n".repeat(60), FARM = "prl1" + "f".repeat(60), KEEPS = "prl1" + "k".repeat(60);
const points = fixture.points.filter((p, i, all) => !i || p.ts > all[i - 1].ts);
// Every address mines every round (a block every 1.2 h from `from`) at its own share; PPS+ pays 99% of the chain's
// subsidy for the round's work, plus 0.2% as fees at maturity.
function heroine({ from, switchAt, active, prop = [], farm = [] }) {
  const reply = (addr, at) => {
    const [first, last = Infinity, hashes] = active[addr] || [];
    if (!hashes) return { error: "Not found" };
    if (farm.includes(addr)) return { stats: {}, workers: Array.from({ length: 20000 }, (_, i) => ({ name: `rig-${i}`, hashrate: 1e14 })) };
    const unlocked = [], unconfirmed = [];
    for (let time = from, h = 1; time <= at; time += ROUND, h++) {
      if (time < first || time > last) continue;
      const pps = time >= switchAt && !prop.includes(addr), full = pps ? expectedEarnings(points, { start: time - ROUND, end: time, hashrate: hashes / ROUND }) : 1;
      if (time > at - MATURE) { unconfirmed.push({ height: h, time: String(time) }); continue; }
      unlocked.unshift(line({ h, score: hashes / UNIT, scheme: pps ? "pps+" : "prop", reward: pps ? Math.round(full * 0.002 * 1e8) : Math.round(full * 1e8),
        earned: pps ? Math.round(full * 0.988 * 1e8) : null }), String(time));
    }
    // Like HeroMiners, the last 100 rounds.
    return { stats: { hashrate: hashes / ROUND }, unlocked: unlocked.slice(0, 200), unconfirmed };
  };
  return reply;
}

test("hourly job: idle while HeroMiners says PROP; from PPS+ it follows payout addresses and measures five days", async () => {
  const env = makeEnv(), insert = env.DB.raw.prepare("INSERT INTO network_samples VALUES (?, ?, ?, ?)");
  for (const p of fixture.points) insert.run(p.height, p.ts, p.difficulty, fixture.end);
  // Our chain samples start 16 hours before the window.
  const switchAt = fixture.start - 12 * 3600, from = fixture.start - 2 * DAY;
  const active = { [BIG]: [from, Infinity, 2e9 * UNIT], [MID]: [from, fixture.start + 2 * DAY, 1e9 * UNIT], [SMALL]: [from, Infinity, 5e8 * UNIT],
    [NEXT]: [from, Infinity, 4e8 * UNIT], [FARM]: [from, Infinity, 9e10 * UNIT], [KEEPS]: [from, Infinity, 3e9 * UNIT] };
  // FARM's reply is megabytes; KEEPS stays on PROP after the pool moves to PPS+.
  const reply = heroine({ from, switchAt, active, prop: [KEEPS], farm: [FARM] });
  let scheme = "prop", now = 0;
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    asked.push(u.pathname + (u.searchParams.get("address")?.slice(0, 5) ?? ""));
    if (u.href === "https://pearl.herominers.com/api/stats")
      return Response.json({ config: { rewardScheme: scheme, fee: 1 }, pool: { payments: ["a".repeat(64) + ":1:1:4", "1", "b".repeat(64) + ":1:1:2", "2", "c".repeat(64) + ":1:1:2", "3"] } });
    if (u.pathname === "/api/stats_address") return Response.json(reply(u.searchParams.get("address"), now));
    if (u.pathname === "/api/v2/tx/" + "a".repeat(64))
      return Response.json({ vin: [{ addresses: [POOL] }], vout: [[POOL, 9e12], [FARM, 9e11], [KEEPS, 9e10], [BIG, 9e9], [MID, 5e9], [SMALL, 2e9]].map(([a, v]) => ({ addresses: [a], value: String(v) })) });
    if (u.pathname === "/api/v2/tx/" + "b".repeat(64))
      return Response.json({ vin: [{ addresses: [POOL] }], vout: [[POOL, 9e12], [NEXT, 1e9]].map(([a, v]) => ({ addresses: [a], value: String(v) })) });
    return new Response("bad", { status: 503 });
  };
  const run = async (at) => { now = at; setNow(at); await refreshHeroFees(env); };
  // PROP: only its config is read; nothing is kept.
  await run(switchAt - 3600);
  assert.deepEqual(asked, ["/api/stats"]);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k IN (?, ?)", HERO_FEES_KEY, HERO_SAMPLES_KEY).length, 0);
  // Within the hour the lease holds.
  asked.length = 0; await run(switchAt - 1800);
  assert.deepEqual(asked, []);
  // PPS+: the largest payees of the latest two payouts are tried, three an hour; FARM's reply is too large.
  scheme = "pps+"; asked.length = 0; await run(switchAt + 3600);
  assert.deepEqual(asked, ["/api/stats", "/api/v2/tx/" + "a".repeat(64), "/api/v2/tx/" + "b".repeat(64),
    "/api/stats_addressprl1f", "/api/stats_addressprl1k", "/api/stats_addressprl1b"]);
  const kept = () => JSON.parse(env.DB.rows("SELECT v FROM kv WHERE k=?", HERO_SAMPLES_KEY)[0].v);
  const followed = () => kept().samples.map((s) => s.addr.slice(0, 5));
  assert.deepEqual(followed(), ["prl1k", "prl1b"]);
  // The next hour FARM is not asked again; MID makes three.
  asked.length = 0; await run(switchAt + 2 * 3600);
  assert.ok(!asked.includes("/api/stats_addressprl1f"));
  assert.deepEqual(followed(), ["prl1k", "prl1b", "prl1m"]);
  // Once KEEPS' rounds after the switch mature as PROP, SMALL takes its place.
  for (let at = switchAt + 3 * 3600; at <= switchAt + 9 * 3600; at += 3600) await run(at);
  assert.deepEqual(followed(), ["prl1b", "prl1m", "prl1s"]);
  assert.deepEqual(kept().skip.map((x) => x[0].slice(0, 5)), ["prl1f", "prl1k"]);
  // Hourly on: MID stops mining two days in; twelve hours later NEXT takes its place.
  for (let at = switchAt + 10 * 3600; at <= fixture.end + 6 * 3600; at += 3600) await run(at);
  assert.deepEqual(followed(), ["prl1b", "prl1s", "prl1n"]);
  const [o] = (await readRealFees(env.DB, fixture.end + 6 * 3600)).filter((m) => m.pool === "HeroMiners");
  assert.deepEqual([o.scheme, o.start, o.end, o.activeDays, o.sampleCount], ["PPS+", fixture.start, fixture.end, 5, 5]);
  // NEXT's first read already listed its rounds from before the window.
  assert.equal(o.addresses, 3);
  near((1 - o.netPRL / o.expectedPRL) * 100, 1, 1e-4);
  // The overview's PPS+ row carries it; no address reaches public JSON.
  const row = { id: "https://pearl.herominers.com/", name: "HeroMiners", solo: false, scheme: "PPS+", payouts: [{ scheme: "PPS+", fee: 1, solo: false }] };
  const shown = attachRealFees({ rows: [row] }, [o]).rows[0];
  near(shown.payouts[0].realFeePercent, 1, 1e-4);
  assert.equal(shown.realFeeMeasurement.pool, "HeroMiners");
  const reply2 = await call(env, "GET", "/v1/pool-fees");
  assert.ok(reply2.body.measurements.some((m) => m.pool === "HeroMiners"));
  for (const a of [POOL, BIG, MID, SMALL, NEXT, FARM, KEEPS]) assert.ok(!JSON.stringify(reply2.body).includes(a));
  // Back to PROP: the figure and the followed addresses go.
  scheme = "prop"; await run(fixture.end + 7 * 3600);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k IN (?, ?)", HERO_FEES_KEY, HERO_SAMPLES_KEY).length, 0);
});

test("hourly job: a failed read keeps a current figure, retries five minutes later, and drops it once it is history", async () => {
  const env = makeEnv(), t = fixture.end + 6 * 3600;
  const o = { pool: "HeroMiners", scheme: "PPS+", netPRL: 99, expectedPRL: 100, start: fixture.start, end: fixture.end, measuredAt: t,
    estimated: true, sampleCount: 5, activeDays: 5, addresses: 1, rounds: 100, theoryBasis: "hashrate_chain" };
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run(HERO_FEES_KEY, JSON.stringify(o), t);
  const asked = [];
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response("bad", { status: 503 }); };
  setNow(t + 3600); await refreshHeroFees(env);
  assert.equal((await readRealFees(env.DB, t + 3600)).filter((m) => m.pool === "HeroMiners").length, 1);
  setNow(t + 3600 + 299); await refreshHeroFees(env);
  assert.equal(asked.length, 1); // leased
  setNow(t + 3600 + 300); await refreshHeroFees(env);
  assert.equal(asked.length, 2);
  setNow(fixture.end + 2 * DAY); await refreshHeroFees(env);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", HERO_FEES_KEY).length, 0);
});

test("schema upgrade: v1 kept samples are dropped and a poisoned cached measurement is cleared", async () => {
  const env = makeEnv(), t = fixture.end + 6 * 3600;
  const poisoned = { pool: "HeroMiners", scheme: "PPS+", netPRL: 1.23e12, expectedPRL: 1000, start: fixture.start, end: fixture.end,
    measuredAt: t - 3600, estimated: true, sampleCount: 5, activeDays: 5, addresses: 3, rounds: 300, theoryBasis: "hashrate_chain" };
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run(HERO_FEES_KEY, JSON.stringify(poisoned), t - 3600);
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run(HERO_SAMPLES_KEY,
    JSON.stringify({ v: 1, ppsAt: fixture.start - DAY, samples: [{ addr: BIG, since: fixture.start - DAY, rounds: [[1, fixture.start, UNIT, 4.6e9, 1]] }], skip: [] }), t - 3600);
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.href === "https://pearl.herominers.com/api/stats")
      return Response.json({ config: { rewardScheme: "pps+", fee: 1 }, pool: { payments: [] } });
    return new Response("bad", { status: 503 });
  };
  setNow(t); await refreshHeroFees(env);
  const kept = JSON.parse(env.DB.rows("SELECT v FROM kv WHERE k=?", HERO_SAMPLES_KEY)[0].v);
  assert.equal(kept.v, 2);
  assert.deepEqual(kept.samples, []);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", HERO_FEES_KEY).length, 0);
});

test("integrity: rejected addresses never pollute activeDays; missing rewardScheme keeps samples; same-height forks and real anchors work", async () => {
  // 1. Same-height orphan + canonical rounds (distinct timestamps) both survive; mergeHeroRounds requires a real shared height.
  const fork = heroRounds({ stats: {}, unlocked: [
    line({ h: 50, score: 10, reward: 5e6, earned: 2e8, status: "unlocked" }), "2000",
    line({ h: 50, score: 10, reward: 5e6, earned: 2e8, status: "orphaned" }), "1990",
  ] });
  assert.equal(fork.rounds.length, 2);
  const t = 100 * DAY;
  const kept = { since: t - 2 * DAY, rounds: [[10, t - 2 * DAY, UNIT, 1, 1], [15, t - DAY, UNIT, 1, 1]] };
  // Fresh starts below kept's latest height (12 <= 15) yet shares NO actual block height -> must restart, not stitch across a gap.
  const noAnchor = mergeHeroRounds(kept, { rounds: [[12, t - 12 * 3600, UNIT, 1, 1], [20, t - 3600, UNIT, 1, 1]] }, t);
  assert.deepEqual(noAnchor.rounds.map((r) => r[0]), [12, 20]);

  // 2. Rejected address (expected() throws on day 5) must NOT leak its days into the surviving address's activeDays.
  const end = 200 * DAY, start = end - 5 * DAY, nowT = end + 6 * 3600;
  const good = miner({ from: start - 2 * DAY, to: nowT - MATURE, switchAt: 0 });
  // Remove good's rounds on day 0 (so good only has 4 active days), while bad has a round on day 0 then fails on day 4.
  good.rounds = good.rounds.filter((r) => r[1] < start || r[1] >= start + DAY);
  const bad = { since: start - 2 * DAY, rounds: [[1, start - DAY, UNIT, 1, 1], [2, start + 100, UNIT, 1, 1], [3, end - 100, UNIT, 1, 1], [4, end + 100, UNIT, 1, 1]] };
  const exp = ({ start: a, end: b, hashrate }) => {
    if (b === end - 100) throw new Error("chain_gap");
    return flat({ start: a, end: b, hashrate });
  };
  const m = heroMeasurement([bad, good], exp, nowT);
  assert.equal(m.addresses, 1);
  assert.equal(m.activeDays, 4);

  // 3. Transient missing rewardScheme throws upstream and keeps HERO_SAMPLES_KEY intact (never deletes 8 days of samples).
  const env = makeEnv();
  const saved = { v: 2, ppsAt: fixture.start - DAY, samples: [{ addr: BIG, since: fixture.start - DAY, rounds: [[1, fixture.start, UNIT, 1, 1]] }], skip: [] };
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run(HERO_SAMPLES_KEY, JSON.stringify(saved), fixture.end);
  globalThis.fetch = async () => Response.json({ config: {}, pool: {} });
  setNow(fixture.end + 3600);
  await refreshHeroFees(env);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", HERO_SAMPLES_KEY).length, 1);

  // 4. Column-shift garbage (netPRL / expectedPRL > 2) fails validMeasurement.
  assert.equal(validMeasurement({ pool: "HeroMiners", scheme: "PPS+", netPRL: 1e9, expectedPRL: 100,
    start: fixture.start, end: fixture.end, measuredAt: fixture.end + 3600, estimated: true, sampleCount: 5, activeDays: 5,
    theoryBasis: "hashrate_chain" }, fixture.end + 3600), false);
});
