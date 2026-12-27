import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fortuneDays, kryptexDays, f2poolDays, calculateMeasurement, validMeasurement, expectedEarnings,
  refreshRealFees, readRealFees, attachRealFees, perynAddress, perynPayees, perynMeasurement, perynPanelTargets, payees, rotation,
  fortuneLive, kryptexLive } from "../src/realfees.js";
import { makeEnv, call, setNow, restoreNow } from "./helpers.js";

const fixture = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/real_fee_samples.json", import.meta.url), "utf8"));
const t = fixture.end + 86400;
const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);
const measurement = () => calculateMeasurement("Pearl Fortune", [fortuneDays(fixture.fortune, t)], fixture.points, t);
// The fixture's series ends a day before `t`; this copy is mining now too: one more hour of work just before `at`. That
// hour's day is otherwise empty, so it never settles and no window changes.
const liveFortune = (at = t) => {
  const o = structuredClone(fixture.fortune), data = o.data || o, hour = Math.floor(at / 3600) * 3600 - 3600;
  data.series.push({ ...data.series.at(-1), hour, share_statistics: { ...data.series.at(-1).share_statistics, from: hour, to: hour + 3600 } });
  return o;
};
// Peryn is read once a day from 00:30 UTC; tests of the other pools mark that day as done.
const perynRead = (env, at) => env.DB.raw.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)")
  .run("realfees:last-success:Peryn", String(Math.floor(at / 86400) * 86400), at);

test("independent golden audit: PF hourly hashrate, Kryptex ten-minute and F2 daily work share one chain and five-day window", () => {
  const inputs = [
    // PF golden fixture has 1 incomplete restart hour (1790787600: complete=false, observed_ms=2867587);
    // excluding it symmetrically leaves 119 complete hours at 5.0157% (vs 5.2037% when over-integrated).
    ["Pearl Fortune", fortuneDays(fixture.fortune, t), 29.081975622332674, 30.617673229512455, 5.015722767919273],
    ["Kryptex", kryptexDays(fixture.kChart, fixture.kRewards, t), 34.531810074422815, 36.237751867334154, 4.707636939390625],
    ["F2Pool", f2poolDays(fixture.f2Income, fixture.f2Chart, t), 120.47412850680897, 127.79148111445443, 5.726009702549573],
  ];
  for (const [pool, days, net, expected, cost] of inputs) {
    const o = calculateMeasurement(pool, [days], fixture.points, t);
    near(o.netPRL, net); near(o.expectedPRL, expected); near((1 - o.netPRL / o.expectedPRL) * 100, cost);
    assert.equal(o.start, fixture.start); assert.equal(o.end, fixture.end);
    assert.equal(o.sampleCount, 5); assert.equal(o.theoryBasis, "hashrate_chain");
  }
});

test("missing hashrate, immature income and unbracketed chain history cannot manufacture a new fee", () => {
  const missing = structuredClone(fixture.fortune); missing.data.series.splice(24, 1);
  assert.throws(() => calculateMeasurement("Pearl Fortune", [fortuneDays(missing, t)], fixture.points, t), /no_complete_window/);
  const pending = structuredClone(fixture.kRewards); pending[0].reward = 1;
  assert.throws(() => calculateMeasurement("Kryptex", [kryptexDays(fixture.kChart, pending, t)], fixture.points, t), /no_complete_window/);
  assert.throws(() => calculateMeasurement("Pearl Fortune", [fortuneDays(fixture.fortune, t)], fixture.points.slice(-2), t), /no_complete_window/);
});

test("invalid or pricing-based observations are withheld; negative measured shortfalls survive", () => {
  const good = measurement();
  assert.equal(validMeasurement(good, t), true);
  for (const change of [{ theoryBasis: "pool_pps_pricing" }, { expectedPRL: 0 }, { end: t + 1 }, { sampleCount: 4 }])
    assert.equal(validMeasurement({ ...good, ...change }, t), false);
  setNow(t);
  const lucky = { ...good, netPRL: good.expectedPRL * 1.1 };
  const out = attachRealFees({ rows: [{ name: good.pool, solo: false, payouts: [{ scheme: "PPS", solo: false }, { scheme: "PPLNS", solo: false }] }] }, [lucky]);
  near(out.rows[0].payouts[0].realFeePercent, -10);
  assert.equal(out.rows[0].payouts[1].realFeePercent, null);
});

test("only the latest window counts: one day of settlement lag, never an older five days", () => {
  const good = measurement(), day = 86400;
  // Ends at the previous 00:00 UTC while the pool settles yesterday, until the next 00:00.
  for (const at of [t, t + day - 1]) assert.equal(validMeasurement(good, at), true);
  assert.equal(validMeasurement(good, t + day), false);
  // The data still holds that complete window, but a day later it is history.
  assert.throws(() => calculateMeasurement("Pearl Fortune", [fortuneDays(fixture.fortune, t)], fixture.points, t + day), /no_complete_window/);
  setNow(t + day);
  const row = { name: good.pool, solo: false, payouts: [{ scheme: "PPS", solo: false }] };
  const out = attachRealFees({ rows: [row] }, [good]).rows[0];
  assert.equal(out.payouts[0].realFeePercent, null);
  assert.equal(out.realFeeMeasurement, null);
});

test("idle days count as zero, so the latest five days update daily from whatever was mined", () => {
  const day = 86400, end = fixture.end;
  const chart = (extra) => ({ data: { hashrate_history: { values: [...fixture.f2Chart.data.hashrate_history.values, ...extra] } } });
  // Two days after the sample: one idle, one with a residual 0.886 TH/s and its tiny payout.
  const income = structuredClone(fixture.f2Income);
  income.data.income_data.unshift({ type: "revenue", comment: "With PPS", created_at: end + 2 * day, amount: 0.017 });
  const t2 = end + 2 * day + 3600;
  const days = f2poolDays(income, chart([[end * 1000, 0, "prl"], [(end + day) * 1000, 0.886, "prl"]]), t2);
  const o = calculateMeasurement("F2Pool", [days], fixture.points, t2);
  assert.equal(o.start, end - 3 * day); assert.equal(o.end, end + 2 * day); assert.equal(o.activeDays, 3);
  const mined = days.filter((d) => d.start >= end - 3 * day && d.start < end);
  near(o.netPRL, mined.reduce((s, d) => s + d.net, 0));
  near(o.expectedPRL, mined.reduce((s, d) => s + expectedEarnings(fixture.points, d.intervals[0]), 0));
  assert.equal(validMeasurement(o, t2), true);
  assert.deepEqual([o.from, o.to], [end - 3 * day, end]);
  // When the latest 5 days have fewer than 3 mined days (e.g. 5 idle days after the 5 mined days),
  // F2Pool looks back up to 30 days to collect up to 5 historical active days instead of going blank.
  const idle = [0, 1, 2, 3, 4, 5].map((i) => [(end + i * day) * 1000, 0, "prl"]);
  const at = (t) => calculateMeasurement("F2Pool", [f2poolDays(fixture.f2Income, chart(idle), t)], fixture.points, t);
  const hist5 = at(end + 5 * day + 3600);
  assert.equal(hist5.activeDays, 5);
  assert.equal(hist5.sampleCount, 10);
  assert.deepEqual([hist5.start, hist5.end], [end - 5 * day, end + 5 * day]);
  assert.deepEqual([hist5.from, hist5.to], [end - 5 * day, end]);
  assert.equal(validMeasurement(hist5, end + 5 * day + 3600), true);
  // Once all 5 mined days fall beyond 30 days ago (even allowing 1-day settlement lag), F2Pool throws no_complete_window.
  const idle31 = Array.from({ length: 32 }, (_, i) => [(end + i * day) * 1000, 0, "prl"]);
  assert.throws(() => calculateMeasurement("F2Pool", [f2poolDays(fixture.f2Income, chart(idle31), end + 31 * day + 3600)], fixture.points, end + 31 * day + 3600), /no_complete_window/);
  // Pearl Fortune & Kryptex still require >= 3 active days within the 5-day window (they have miner discovery).
  assert.equal(validMeasurement({ ...measurement(), activeDays: 2 }, t), false);
  // Duplicate same-day PPS revenue rows are summed instead of overwritten; anomalous >0.5 PRL on <100 TH/s is not zeroed into idle.
  const dupIncome = { data: { income_data: [
    { type: "revenue", comment: "With PPS", created_at: end, amount: 10 },
    { type: "revenue", comment: "With PPS", created_at: end, amount: 5 },
    { type: "revenue", comment: "With PPS", created_at: end + day, amount: 20 },
  ] } };
  const dupDays = f2poolDays(dupIncome, { data: { hashrate_history: { values: [[(end - day) * 1000, 500, "prl"], [end * 1000, 50, "prl"]] } } }, end + 2 * day);
  assert.equal(dupDays.length, 1);
  assert.equal(dupDays[0].net, 15);
});

test("Kryptex: a day without a transfer is idle only when nothing was mined; zero transfer with work is rejected", () => {
  const day = 86400, start = fixture.end, t2 = start + day;
  const samples = (rate) => Array.from({ length: 144 }, (_, i) => ({ timestamp: (start + (i + 1) * 600) * 1000, hashrate: rate }));
  const rewards = [{ timestamp: start * 1000, reward: 0, reward_transferred: null }];
  assert.deepEqual(kryptexDays(samples(0), rewards, t2).map((d) => d.net), [0]);
  assert.deepEqual(kryptexDays(samples(1e15), rewards, t2), []); // Mined, null transfer -> unsettled.
  assert.deepEqual(kryptexDays(samples(1e15), [{ timestamp: start * 1000, reward: 0, reward_transferred: 0 }], t2), []); // Mined, 0 transfer -> anomalous, never 100% fee.
  assert.deepEqual(kryptexDays(samples(0), [{ ...rewards[0], reward: 1 }], t2), []);
});

// 100 blocks on chain where the displayed work expected 120: 78.4% after a 2% fee. The pool's
// own list took 120 blocks of work for its 100 (luck 0.833), so luck-free it is 0.784 × 1.2 = 0.9408.
const publicPPLNS = (id, pool, ratio = .9408) => ({ id, pool, scheme: "PPLNS", netPRL: 78.4, expectedPRL: 100, expectedBlocks: 120,
  poolBlocks: 100, orphans: 0, work: 120, luck: 100 / 120, ratio,
  start: t - 5 * 86400, end: t, estimated: true, sampleCount: 1440, blocksSample: 100, theoryBasis: "pool_effort" });

test("PPLNS requires five days of public work; the cost is the luck-free ratio, never the raw block count", () => {
  setNow(t);
  const row = { id: "alpha", name: "AlphaPool", solo: false, theoreticalEarningsPerPH: 100, sampleDays: 1,
    payouts: [{ scheme: "PPLNS", fee: 2, grossPerPH: 80, solo: false }] };
  const estimate = (sample = publicPPLNS(row.id, row.name)) => attachRealFees({ ts: t, rows: [row] }, [], [sample]).rows[0].payouts[0];
  const before = structuredClone(row), p = estimate();
  near(p.realFeePercent, 5.92);
  assert.equal(p.realFeeEstimated, true);
  assert.deepEqual(p.realFeePeriod, { start: t - 5 * 86400, end: t });
  assert.deepEqual(row, before);
  near(estimate(publicPPLNS(row.id, row.name, 1.2)).realFeePercent, -20);
  assert.equal(estimate(publicPPLNS(row.id, row.name, 1)).realFeePercent, 0);
  assert.equal(estimate(publicPPLNS(row.id, row.name, 0)).realFeePercent, 100);
  assert.equal(attachRealFees({ ts: t, rows: [row] }, []).rows[0].payouts[0].realFeePercent, null);
  for (const change of [{ start: t - 86400 }, { start: t - 5 * 86400 + 1 }, { expectedPRL: 0 },
    { netPRL: NaN }, { end: t - 1801 }, { id: "other" }, { pool: "other" }, { theoryBasis: "hashrate_chain" },
    // Written before luck was taken out: block luck included, so never shown.
    { theoryBasis: "public_pool_work" }, { ratio: undefined }, { ratio: NaN }, { ratio: 2.01 }, { poolBlocks: 0 }, { work: 0 },
    { expectedBlocks: 99.9 }, { expectedBlocks: undefined }]) {
    assert.equal(estimate({ ...publicPPLNS(row.id, row.name), ...change }).realFeePercent, null);
  }
});

test("the shared-reward estimate reaches PROP and PearlHash's rolling estimate, not an unnamed payout", () => {
  setNow(t);
  const cost = (id, name, scheme) => attachRealFees({ ts: t, rows: [{ id, name, solo: false,
    payouts: [{ scheme, fee: 2, grossPerPH: 80, solo: false }] }] }, [], [publicPPLNS(id, name)]).rows[0].payouts[0];
  assert.equal(cost("hero", "HeroMiners", "PROP").realFeePercent, null); // Legacy summaries cannot replace its rolling estimate.
  assert.equal(cost("https://pearlhash.xyz/", "PearlHash", "PROP").realFeePercent, null); // Same for PearlHash.
  const end = Math.floor(t / 86400) * 86400, start = end - 7 * 86400;
  const rollingPH = { id: "https://pearlhash.xyz/", pool: "PearlHash", scheme: "PPLNS", theoryBasis: "accepted_share_work",
    start, end, measuredAt: t, estimated: true, targetDays: 30, blocksSample: 560, poolBlocks: 560, orphans: 0,
    work: 600, feePercent: 1, foundYield: 560 / 600, foundYield95: [.85, 1.02], ratio: .99 * 560 / 600,
    cost95: [0, 16], confidence: .95, confidenceMethod: "poisson_count_only", sourceVersion: 2 };
  const pearlhash = attachRealFees({ ts: t, rows: [{ id: "https://pearlhash.xyz/", name: "PearlHash", solo: false,
    payouts: [{ scheme: "PROP", fee: 1, grossPerPH: 80, solo: false }] }] }, [], [rollingPH]).rows[0].payouts[0];
  near(pearlhash.realFeePercent, (1 - rollingPH.ratio) * 100);
  assert.equal(pearlhash.realFeeEstimated, true);
  assert.deepEqual(pearlhash.realFeePeriod, { start, end });
  assert.equal(pearlhash.realFeeEstimate.theoryBasis, "accepted_share_work");
  assert.equal(cost("other", "Other", null).realFeePercent, null);
  assert.equal(cost("https://pearlhash.xyz/", "PearlHash", "PPS").realFeePercent, null);
});

test("PearlHash and HeroMiners require rolling observations and strip retired shareYield fields", () => {
  setNow(t);
  const out = (rows, samples, rolling = true) => attachRealFees({ ts: t, rows }, [], samples, rolling).rows;
  const row = (id, name, solo = false) => ({ id, name, solo, payouts: [{ scheme: solo ? "SOLO" : "PROP", fee: 1, grossPerPH: 80, solo }] });
  const PH = "https://pearlhash.xyz/", end = Math.floor(t / 86400) * 86400, start = end - 7 * 86400;
  const phRolling = { id: PH, pool: "PearlHash", scheme: "PPLNS", theoryBasis: "accepted_share_work",
    start, end, measuredAt: t, estimated: true, targetDays: 30, blocksSample: 560, poolBlocks: 560, orphans: 0,
    work: 600, feePercent: 1, foundYield: 560 / 600, foundYield95: [.85, 1.02], ratio: .99 * 560 / 600,
    cost95: [0, 16], confidence: .95, confidenceMethod: "poisson_count_only", sourceVersion: 2 };
  const [ph, phSolo, hero] = out([row(PH, "PearlHash"), row(PH + "solo", "PearlHash SOLO", true), row("hero", "HeroMiners")],
    [phRolling, publicPPLNS("hero", "HeroMiners", .99)]);
  const p = ph.payouts[0];
  near(p.realFeePercent, (1 - phRolling.ratio) * 100);
  assert.equal(p.shareYield, undefined);
  assert.equal(p.realFeeEstimated, true);
  assert.equal(p.realFeeEstimate.poolBlocks, 560);
  // Legacy clients (rollingEnabled = false) and legacy shareYield summaries get no figure.
  assert.equal(out([row(PH, "PearlHash")], [phRolling], false)[0].payouts[0].realFeePercent, null);
  const legacy = out([row(PH, "PearlHash")], [{ ...publicPPLNS(PH, "PearlHash", .99), shareYield: .982 }])[0].payouts[0];
  assert.equal(legacy.realFeePercent, null); assert.equal(legacy.shareYield, undefined); assert.equal(legacy.realFeePeriod, null);
  assert.equal(phSolo.payouts[0].shareYield, undefined);
  assert.equal(hero.payouts[0].shareYield, undefined); assert.equal(hero.payouts[0].realFeePercent, null);
  for (const k of ["minerReport", "realFeePending"]) assert.equal(p[k], undefined, k);
  // A cached payout carrying a retired shareYield field is cleaned when re-attached.
  const stale = { ...row(PH, "PearlHash"), payouts: [{ ...row(PH, "PearlHash").payouts[0], shareYield: .982, realFeePercent: 2.77 }] };
  const cleaned = out([stale], [phRolling])[0].payouts[0];
  near(cleaned.realFeePercent, (1 - phRolling.ratio) * 100);
  assert.equal(cleaned.shareYield, undefined);
});

test("Fortune retains the PPS settlement window alongside its five-day PPLNS output estimate", () => {
  setNow(t);
  const observation = measurement();
  const row = { id: "fortune", name: observation.pool, solo: false,
    payouts: [{ scheme: "PPS", fee: 5, grossPerPH: 100, solo: false },
      { scheme: "PPLNS", fee: 2, grossPerPH: 80, solo: false }] };
  const sample = { ...publicPPLNS(row.id, row.name), start: t - 6 * 86400 };
  const out = attachRealFees({ ts: t, rows: [row] }, [observation], [sample]);
  const [pps, pplns] = out.rows[0].payouts;
  near(pps.realFeePercent, 5.015722767919273); near(pplns.realFeePercent, 5.92);
  assert.deepEqual(pps.realFeePeriod, { start: observation.start, end: observation.end });
  assert.deepEqual(pplns.realFeePeriod, { start: sample.start, end: t });
  assert.deepEqual(out.rows[0].realFeeMeasurement, observation);
  // Same-window multiplicative breakdown rides on effort-based PPLNS payouts, never on PPS.
  assert.equal(pps.realFeeBreakdown, undefined);
  assert.equal(pplns.realFeeBreakdown.blocks, 100);
  assert.equal(pplns.realFeeBreakdown.orphans, 0);
  near(pplns.realFeeBreakdown.feePercent + pplns.realFeeBreakdown.orphanPercent + pplns.realFeeBreakdown.otherPercent, pplns.realFeePercent);
  const unmeasured = attachRealFees({ ts: t, rows: [row] }, [], [sample]).rows[0];
  assert.equal(unmeasured.payouts[0].realFeePercent, null);
  near(unmeasured.payouts[1].realFeePercent, 5.92);
  assert.equal(unmeasured.realFeeMeasurement, null);
});

test("hourly job is leased across concurrent invocations and public clients never trigger mining-data fetches", async () => {
  setNow(t);
  const target = "prl1" + "a".repeat(60);
  const env = makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: target }]) });
  const insert = env.DB.raw.prepare("INSERT INTO network_samples VALUES (?, ?, ?, ?)");
  for (const p of fixture.points) insert.run(p.height, p.ts, p.difficulty, t);
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json(liveFortune()); };
  await Promise.all([refreshRealFees(env), refreshRealFees(env), refreshRealFees(env)]);
  assert.equal(calls, 1);
  const observations = await readRealFees(env.DB, t);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].end, fixture.end);
  const reply = await call(env, "GET", "/v1/pool-fees");
  assert.equal(reply.status, 200);
  const body = reply.body;
  assert.equal(body.measurements[0].end, fixture.end);
  assert.ok(!JSON.stringify(body).includes(target));
  assert.equal(calls, 1);
  // The configured sample fails, so its latest payout is asked for a replacement; that fails too.
  const urls = [];
  setNow(t + 3600); perynRead(env, t + 3600); globalThis.fetch = async (url) => { calls++; urls.push(String(url)); return new Response("bad", { status: 503 }); };
  await refreshRealFees(env);
  assert.deepEqual(urls.map((u) => new URL(u).pathname.split("/").at(-1)), ["hourly-shares", "ledger"]);
  const retained = await readRealFees(env.DB, t + 3600);
  assert.equal(retained[0].end, fixture.end);
  assert.equal(retained[0].measuredAt, t); // Failure never relabels an old sample as newly measured.
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k='public:realfees:Pearl Fortune'").length, 1);

  // A day later the same replies hold no current window and no replacement is listed: the old
  // one is deleted, not kept.
  setNow(t + 86400 + 3600); perynRead(env, t + 86400 + 3600); globalThis.fetch = async (url) => { calls++; return String(url).includes("/ledger") ? Response.json({ data: { entries: [] } }) : Response.json(fixture.fortune); };
  await refreshRealFees(env);
  assert.equal(calls, 5);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k='public:realfees:Pearl Fortune'").length, 0);
  assert.deepEqual((await call(env, "GET", "/v1/pool-fees")).body.measurements, []);
});

test("a malformed stored value is deleted after a failed refresh", async () => {
  setNow(t);
  const env = makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: "prl1" + "a".repeat(60) }]) });
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run("public:realfees:Pearl Fortune", "{", t);
  globalThis.fetch = async () => new Response("bad", { status: 503 });
  await refreshRealFees(env);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k='public:realfees:Pearl Fortune'").length, 0);
});

// A configured sample that mined nothing: complete hours with zero work and no PPS income.
const idleFortune = () => {
  const o = structuredClone(fixture.fortune), data = o.data || o;
  for (const p of data.series) Object.assign(p.share_statistics, { effective_hashrate: 0, accepted_work_sum: 0 });
  data.pps_income.hourly = [];
  return o;
};
const withChain = (env) => {
  const insert = env.DB.raw.prepare("INSERT INTO network_samples VALUES (?, ?, ?, ?)");
  for (const p of fixture.points) insert.run(p.height, p.ts, p.difficulty, t);
  return env;
};

test("an idle sample is replaced by a miner paid in its latest payout, which is remembered", async () => {
  setNow(t);
  const configured = "prl1" + "a".repeat(60), pplns = "prl1" + "b".repeat(60), active = "prl1" + "c".repeat(60);
  const payer = "prl1" + "h".repeat(60), change = "prl1" + "g".repeat(60), txid = "f".repeat(64);
  const env = withChain(makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: configured }]) }));
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    // The ledger masks addresses but names each payout's transaction in full.
    if (u.pathname.endsWith("/ledger")) {
      asked.push("ledger");
      assert.equal(u.searchParams.get("entry_type"), "payout");
      return Response.json({ data: { miner_address: "prl1paaaa...aaaa", entries: [{ entry_type: "payout", tx_hash: "not-a-hash" }, { entry_type: "payout", tx_hash: txid }] } });
    }
    // Our own indexer is down; the official one has it. The change and the payer are no candidates.
    if (u.pathname === `/api/v2/tx/${txid}`) {
      asked.push(u.hostname);
      if (u.hostname === "node.pearlhub.net") return new Response("bad", { status: 503 });
      const out = (a, value) => ({ addresses: [a], value: String(value) });
      return Response.json({ txid, vin: [{ addresses: [payer], value: "500000" }],
        vout: [out(active, 10), out(configured, 99), { addresses: [], value: "50" }, out(change, 400000), out(pplns, 20), out(payer, 70), out("prl1" + "d".repeat(60), 1)] });
    }
    const who = decodeURIComponent(u.pathname.split("/")[4]);
    asked.push(who === configured ? "configured" : who === pplns ? "pplns" : who === active ? "active" : who);
    if (who === configured) return Response.json(idleFortune());
    // A PPLNS miner works but has no PPS income, so its days never validate.
    if (who === pplns) { const o = structuredClone(fixture.fortune); (o.data || o).pps_income.hourly = []; return Response.json(o); }
    return Response.json(liveFortune());
  };
  await refreshRealFees(env);
  // Largest payees first, skipping the configured sample and anything invalid.
  assert.deepEqual(asked, ["configured", "ledger", "node.pearlhub.net", "blockbook.pearlresearch.ai", "pplns", "active"]);
  const [o] = await readRealFees(env.DB, t);
  assert.equal(o.activeDays, 5); assert.equal(o.end, fixture.end);
  near(o.netPRL, measurement().netPRL);
  assert.equal(env.DB.one("SELECT v FROM kv WHERE k='realfees:auto:Pearl Fortune'").v, active);
  const reply = await call(env, "GET", "/v1/pool-fees");
  for (const a of [configured, pplns, active]) assert.ok(!JSON.stringify(reply.body).includes(a));

  // Next hour the remembered miner is asked directly; no payout is.
  asked.length = 0; setNow(t + 3600); perynRead(env, t + 3600);
  await refreshRealFees(env);
  assert.deepEqual(asked, ["configured", "active"]);
});

test("payout recipients leave out the payer and the change; each hour asks the next candidates", () => {
  const out = (a, value) => ({ addresses: [a], value: String(value) });
  const tx = { vin: [{ addresses: ["p"] }], vout: [out("x", 5), out("change", 100), out("p", 3), out("y", 9), { addresses: ["u", "v"], value: "8" }] };
  assert.deepEqual(payees(tx), ["y", "x"]);
  // Of two outputs either could be the change: both are kept.
  assert.deepEqual(payees({ vin: [], vout: [out("x", 5), out("change", 4)] }), ["x", "change"]);
  assert.deepEqual(payees({ vin: [], vout: [out("x", 5)] }), ["x"]);
  assert.throws(() => payees({}), /source_data/);
  const list = ["a", "b", "c", "d", "e"], hour = 3600;
  assert.deepEqual(rotation(list, 0), ["a", "b", "c"]);
  assert.deepEqual(rotation(list, hour), ["d", "e", "a"]);
  assert.deepEqual(rotation(list, 2 * hour + 59), ["b", "c", "d"]);
  assert.deepEqual(rotation(["a"], 7 * hour), ["a"]);
  assert.deepEqual(rotation([], hour), []);
});

test("a sample that stopped mining is replaced by one mining now, while its own five days stand until then", async () => {
  setNow(t);
  const configured = "prl1" + "a".repeat(60), stopped = "prl1" + "s".repeat(60), mining = "prl1" + "m".repeat(60), txid = "f".repeat(64);
  const env = withChain(makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: configured }]) }));
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run("realfees:auto:Pearl Fortune", stopped, t - 86400);
  let replies = { [mining]: () => fixture.fortune };
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/ledger")) { asked.push("ledger"); return Response.json({ data: { entries: [{ tx_hash: txid }] } }); }
    if (u.pathname === `/api/v2/tx/${txid}`) {
      const out = (a, value) => ({ addresses: [a], value: String(value) });
      return Response.json({ vin: [{ addresses: ["prl1" + "h".repeat(60)] }], vout: [out(mining, 5), out(stopped, 9), out(configured, 7)] });
    }
    const who = decodeURIComponent(u.pathname.split("/")[4]);
    asked.push(who === configured ? "configured" : who === stopped ? "stopped" : who === mining ? "mining" : who);
    return Response.json(who === configured ? idleFortune() : who === stopped ? fixture.fortune : replies[mining]());
  };
  // The remembered sample has all five days but no work in the last two hours; the only other payee isn't mining either.
  await refreshRealFees(env);
  assert.deepEqual(asked, ["configured", "stopped", "ledger", "mining"]);
  let [o] = await readRealFees(env.DB, t);
  assert.equal(o.activeDays, 5); near(o.netPRL, measurement().netPRL);
  assert.equal(env.DB.one("SELECT v FROM kv WHERE k='realfees:auto:Pearl Fortune'").v, stopped);

  // An hour later that payee is mining: it is remembered instead, and then asked first with nothing else.
  asked.length = 0; setNow(t + 3600); perynRead(env, t + 3600); replies = { [mining]: () => liveFortune(t + 3600) };
  await refreshRealFees(env);
  assert.deepEqual(asked, ["configured", "stopped", "ledger", "mining"]);
  [o] = await readRealFees(env.DB, t + 3600);
  assert.equal(o.activeDays, 5); assert.equal(o.measuredAt, t + 3600);
  assert.equal(env.DB.one("SELECT v FROM kv WHERE k='realfees:auto:Pearl Fortune'").v, mining);
  asked.length = 0; setNow(t + 7200); perynRead(env, t + 7200);
  await refreshRealFees(env);
  assert.deepEqual(asked, ["configured", "mining"]);
});

test("mining now: work in the last two hours, never a later hour", () => {
  const hour = Math.floor(t / 3600) * 3600;
  assert.equal(fortuneLive(fixture.fortune, t), false);
  assert.equal(fortuneLive(liveFortune(t), t), true);
  assert.equal(fortuneLive(liveFortune(t), t + 3600 - 1), true);
  assert.equal(fortuneLive(liveFortune(t), hour + 7200), false);
  const zero = liveFortune(t), data = zero.data || zero;
  data.series.at(-1).share_statistics.effective_hashrate = 0;
  assert.equal(fortuneLive(zero, t), false);
  assert.equal(fortuneLive(liveFortune(t + 7200), t), false);
  assert.equal(fortuneLive({}, t), false);
  const point = (s, hashrate) => ({ timestamp: s * 1000, hashrate });
  assert.equal(kryptexLive([point(t - 600, 5)], t), true);
  assert.equal(kryptexLive([point(t - 600, 0), point(t - 7200, 5)], t), false);
  assert.equal(kryptexLive([point(t + 3600, 5)], t), false);
  assert.equal(kryptexLive(null, t), false);
});

test("a configured sample that mined all five days asks nothing else; Kryptex candidates must be PPS", async () => {
  setNow(t);
  const env = withChain(makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: "prl1" + "a".repeat(60) }, { pool: "Kryptex", addr: "prl1" + "k".repeat(60) }]) }));
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url); asked.push(u.replace(/prl1([a-z])\1+/, (m) => m.slice(0, 5)));
    if (u.includes("pearlfortune")) return Response.json(liveFortune());
    if (u.endsWith("/pool/blocks")) return Response.json({ results: [{ miner: "prl1" + "p".repeat(60), scheme: "pplns" }, { miner: "prl1" + "s".repeat(60), scheme: "pps" }] });
    return new Response("bad", { status: 503 });
  };
  await refreshRealFees(env);
  assert.equal(asked.filter((u) => u.includes("pearlfortune")).length, 1);
  const kryptex = asked.filter((u) => u.includes("kryptex"));
  assert.ok(kryptex.some((u) => u.includes("/prl1s")));
  assert.ok(!kryptex.some((u) => u.includes("/prl1p")));
});

// ── Peryn ──────────────────────────────────────────────────────────────────────────────────────────────
// Its address dashboard as served on 2026-11-03, cut to what is read: the fee card, the payout mode, a worker's mode
// cell, the per-day hashrate and credited $PEARL (the same titles as its charts).
const DAY = 86400;
const label = (s) => { const d = new Date(s * 1000); return `${d.getUTCDate()} ${d.toLocaleString("en", { month: "short", timeZone: "UTC" })}`; };
const perynPage = ({ fee = "1% fee", payout = "PPS+ · paid every 2 hours", modes = ["PPS+"], hashrate = [], credit = [] }) =>
  `<html><body><h1 id="address-title">Mining dashboard</h1><section data-fee=""><p class="text-text">PPLNS · 1% fee</p>` +
  `<p class="text-text">PPS+ · ${fee}</p></section><span class="text-sm" data-payout-mode="">${payout}</span>` +
  hashrate.map(([s, v]) => `<g><title>${label(s)}: ${v}</title></g>`).join("") +
  credit.map(([s, p, a]) => `<g><title>${label(s)}: predicted ${p} $PEARL, actual ${a} $PEARL</title></g>`).join("") +
  `<table>${modes.map((m) => `<tr><td class="px-4 py-4 hidden lg:table-cell text-xs">${m}</td></tr>`).join("")}</table></body></html>`;
// An address that mined `rate` H/s from the day before the window through its end, credited (1 − cost) of the chain
// integral; Peryn predicts ours × `predict`.
const perynMiner = (rate, cost, { from = fixture.start - DAY, predict = 1, skip = [] } = {}) => {
  const hashrate = [], credit = [];
  for (let s = from; s < fixture.end; s += DAY) {
    if (skip.includes(s)) continue;
    const e = s >= fixture.start ? expectedEarnings(fixture.points, { start: s, end: s + DAY, hashrate: rate }) : 10;
    hashrate.push([s, `${(rate / 1e15).toFixed(2)} PH/s`]);
    credit.push([s, (e * predict).toFixed(2), (e * (1 - cost / 100)).toFixed(2)]);
  }
  return { hashrate, credit };
};
const perynAt = fixture.end + 1800; // half an hour after the window's last 00:00 UTC
const PH = 1e15;

test("Peryn: an address page gives its fee tier and days; a PPLNS worker, a PPLNS payout or no fee card leaves it out", () => {
  const days = perynMiner(5 * PH, 0.5);
  const founding = perynAddress(perynPage({ fee: "0.5% fee (Founding Miner)", ...days }), perynAt);
  assert.equal(founding.tier, "founding");
  assert.equal(founding.days.length, 6);
  assert.equal(founding.days[0].start, fixture.start - DAY);
  assert.equal(founding.days[1].hashrate, 5 * PH);
  assert.equal(perynAddress(perynPage({ ...days }), perynAt).tier, "standard");
  // Thousands separators and other units.
  const big = perynAddress(perynPage({ hashrate: [[fixture.start, "980 TH/s"]], credit: [[fixture.start, "1,234.56", "1,222.21"]] }), perynAt);
  assert.deepEqual(big.days, [{ start: fixture.start, predicted: 1234.56, actual: 1222.21, hashrate: 980e12 }]);
  for (const page of [perynPage({ modes: ["PPS+", "PPLNS"], ...days }), perynPage({ payout: "PPLNS · paid from blocks", ...days }),
    perynPage({ ...days }).replace(/<p class="text-text">PPS\+[^<]*<\/p>/, ""),
    perynPage({ ...days }).replace("Mining dashboard", "Mining dashboard<span>VIP Miner</span>")])
    assert.equal(perynAddress(page, perynAt), null);
  // A day listed twice is not read at all.
  const twice = perynAddress(perynPage({ credit: [[fixture.start, "1", "1"], [fixture.start, "2", "2"], [fixture.start + DAY, "3", "3"]] }), perynAt);
  assert.deepEqual(twice.days.map((d) => d.start), [fixture.start + DAY]);
  // "30 Sep" read in early January is last year's.
  const january = Date.UTC(2027, 0, 2) / 1000;
  assert.equal(perynAddress(perynPage({ credit: [[fixture.start, "1", "1"]] }), january).days[0].start, fixture.start);
});

// The same page as served from 2026-11-22: the payout badge (a status dot, "PPS+ 0.5%", an ⓘ whose aria-label and tip
// carry the fee line for both schemes), on the desktop and phone layouts and again in the React payload; no worker mode.
const perynPage2 = ({ badge = "PPS+ 0.5%", tip = "PPS+ · 0.5% fee (Founding Miner) · PPLNS · no fee · Founding Miners: 0% on PPLNS until Pearl’s FP8 upgrade and for 6 months after it. PPS+ (the default): 0.5%.", vip = false, hashrate = [], credit = [] }) => {
  const info = tip == null ? "" : `<span class="ml-1" data-info-tip=""><button type="button" aria-label="${tip}" class="grid">i</button>` +
    `<span role="tooltip" class="absolute hidden">${tip}</span></span>`;
  const payout = (id) => `<h2 id="${id}" class="t">Payouts</h2></div><span class="inline-flex" data-payout-mode=""><span aria-hidden="true" class="size-1.5 rounded-full"></span>${badge}${info}</span>`;
  return `<html><head><title>Mining dashboard · Peryn</title></head><body><div data-badge-row="">` +
    (vip ? `<span data-vip-badge=""><span role="img" aria-label="VIP Miner"><span aria-hidden="true" class="x">VIP Miner</span></span></span>` : "") +
    `</div>${payout("prl-title")}${payout("prl-title-phone")}` +
    hashrate.map(([s, v]) => `<g><title>${label(s)}: ${v}</title></g>`).join("") +
    credit.map(([s, p, a]) => `<g><title>${label(s)}: predicted ${p} $PEARL, actual ${a} $PEARL</title></g>`).join("") +
    `<table><tr><td data-worker-cell=""><button type="button">rig1</button></td><td><span data-status="">Online</span></td></tr></table>` +
    `<p>PPLNS follows the pool’s luck; PPS+ matches the prediction.</p>` +
    (tip == null ? "" : `<script>self.__next_f.push([1,"{\\"aria-label\\":\\"${tip}\\",\\"children\\":\\"${tip}\\"}"])</script>`) +
    `</body></html>`;
};

test("Peryn: the 2026-11-22 page — Founding Miners at 0.5%, the 2% list fee as standard, the 1% kept by earlier addresses in neither", () => {
  const days = perynMiner(5 * PH, 0.5);
  const founding = perynAddress(perynPage2(days), perynAt);
  assert.equal(founding.tier, "founding");
  assert.equal(founding.days.length, 6);
  assert.equal(founding.days[1].hashrate, 5 * PH);
  assert.equal(perynAddress(perynPage2({ badge: "PPS+ 2%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", ...days }), perynAt).tier, "standard");
  for (const page of [
    // Founding Miner label at 1%: an earlier address that kept the old rate, not the Founding Miner terms.
    perynPage2({ badge: "PPS+ 1%", tip: "PPS+ · 1% fee (Founding Miner) · PPLNS · 1% fee", ...days }),
    // VIP / custom rate: the badge has no fee and no tip.
    perynPage2({ badge: "PPS+", tip: null, vip: true, ...days }),
    perynPage2({ badge: "PPS+", tip: null, ...days }),
    perynPage2({ badge: "PPS+ 2%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", vip: true, ...days }),
    // On PPLNS, or a badge that disagrees with the tip.
    perynPage2({ badge: "PPLNS 1%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", ...days }),
    perynPage2({ badge: "PPS+ 1%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", ...days }),
    // Two different fee lines on one page.
    perynPage2(days).replace("</body>", "<span>PPS+ · 2% fee · PPLNS · 1% fee</span></body>"),
  ]) assert.equal(perynAddress(page, perynAt), null);
  // 2026-11-28 canvas chart: no SVG hashrate <title>s, daily H/s sits in the escaped RSC payload.
  const rscDays = days.hashrate.map(([s]) => `{\\"day\\":\\"${new Date(s * 1000).toISOString()}\\",\\"hashrate\\":${5 * PH}}`).join(",");
  const canvasPage = perynPage2({ badge: "PPS+ 2%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", credit: days.credit })
    .replace("</body>", `<script>self.__next_f.push([1,"\\"days\\":[${rscDays}]"])</script></body>`);
  const parsedCanvas = perynAddress(canvasPage, perynAt);
  assert.equal(parsedCanvas.tier, "standard");
  assert.equal(parsedCanvas.days.length, 6);
  assert.equal(parsedCanvas.days[1].hashrate, 5 * PH);
  // 2026-12-24: the badge's text moved into a span of its own; "PPS+, PPLNS" is an address with workers on both.
  const wrapped = (badge, fee) => perynPage2({ badge, tip: `PPS+ · ${fee} · 1% fee`, ...days })
    .replaceAll(`${badge}<span class="ml-1"`, `<span class="truncate">${badge}</span><span class="ml-1"`);
  assert.ok(wrapped("PPS+ 2%", "2% fee · PPLNS").includes('<span class="truncate">PPS+ 2%</span>'));
  assert.equal(perynAddress(wrapped("PPS+ 2%", "2% fee · PPLNS"), perynAt).tier, "standard");
  assert.equal(perynAddress(wrapped("PPS+ 0.5%", "0.5% fee (Founding Miner) · PPLNS"), perynAt).tier, "founding");
  assert.equal(perynAddress(wrapped("PPS+, PPLNS", "2% fee · PPLNS"), perynAt), null);
  assert.equal(perynAddress(wrapped("PPLNS 1%", "2% fee · PPLNS"), perynAt), null);
});

test("Peryn: each tier's figure is its median address, without first days or days Peryn predicted differently", () => {
  const page = (fee, days) => perynAddress(perynPage({ fee, ...days }), perynAt);
  const f = "0.5% fee (Founding Miner)";
  const addresses = [
    page(f, perynMiner(8 * PH, 0.7)),
    // Starts inside the window: its first day is left out, the rest count.
    page(f, perynMiner(2 * PH, 0.9, { from: fixture.start + DAY })),
    page(f, perynMiner(1 * PH, 0.5)),
    page("1% fee", perynMiner(20 * PH, 1.25)),
    // One large address on private terms: the median does not follow it (a PRL-weighted figure would).
    page("1% fee", perynMiner(40 * PH, -1.0)),
    page("1% fee", perynMiner(2 * PH, 2.2)),
    page("1% fee", perynMiner(3 * PH, 2.1)),
    // Peryn predicted 10% more than the chain gives: work that was not PPS+, never a fee.
    page("1% fee", perynMiner(4 * PH, 30, { predict: 1.1 })),
    // Addresses above 50 PH/s are excluded so large custom-rebate farms cannot skew the tier.
    page(f, perynMiner(50.1 * PH, -2.0)),
    page("1% fee", perynMiner(55 * PH, -2.0)),
  ];
  const founding = perynMeasurement("founding", addresses, fixture.points, perynAt);
  const standard = perynMeasurement("standard", addresses, fixture.points, perynAt);
  assert.equal(founding.start, fixture.start); assert.equal(founding.end, fixture.end);
  assert.equal(founding.addresses, 3); assert.equal(founding.activeDays, 5);
  assert.equal(standard.addresses, 4);
  // Founding: 0.5, 0.7, 0.9 -> 0.7. Standard: −1.0, 1.25, 2.1, 2.2 -> (1.25 + 2.1) / 2.
  assert.ok(Math.abs(founding.medianPercent - 0.7) < 0.01);
  assert.ok(Math.abs(standard.medianPercent - 1.675) < 0.01);
  // The totals stay the tier's, PRL-weighted: far below the median here.
  assert.ok((1 - standard.netPRL / standard.expectedPRL) * 100 < 0.5);
  assert.equal(validMeasurement(founding, perynAt), true);
  // The figure served is the median.
  setNow(perynAt);
  const row = { name: "Peryn", solo: false, payouts: [{ scheme: "PPS+", solo: false }] };
  near(attachRealFees({ rows: [row] }, [standard, founding]).rows[0].payouts[0].realFeePercent, standard.medianPercent);
  // Fewer than three days in the window, or fewer than three addresses, is no figure.
  const short = [page("1% fee", perynMiner(20 * PH, 1, { from: fixture.end - 3 * DAY }))];
  assert.throws(() => perynMeasurement("standard", short, fixture.points, perynAt), /no_complete_window/);
  const two = [page("1% fee", perynMiner(20 * PH, 1)), page("1% fee", perynMiner(5 * PH, 2))];
  assert.throws(() => perynMeasurement("standard", two, fixture.points, perynAt), /no_complete_window/);
  // Ten addresses that joined two days before the window's end: one countable day each is enough. The period is that day.
  const late = (n) => Array.from({ length: n }, (_, k) => page("1% fee", perynMiner((1 + k) * PH, 2 + k / 100, { from: fixture.end - 2 * DAY })));
  assert.throws(() => perynMeasurement("standard", late(9), fixture.points, perynAt), /no_complete_window/);
  const wide = perynMeasurement("standard", late(10), fixture.points, perynAt);
  assert.equal(wide.addresses, 10); assert.equal(wide.activeDays, 1);
  assert.ok(Math.abs(wide.medianPercent - 2.045) < 0.02);
  assert.equal(wide.from, fixture.end - DAY); assert.equal(wide.to, fixture.end);
  setNow(perynAt);
  assert.deepEqual(attachRealFees({ rows: [row] }, [wide]).rows[0].payouts[0].realFeePeriod, { start: fixture.end - DAY, end: fixture.end });
  // Over the whole window, the period is the window.
  assert.deepEqual(attachRealFees({ rows: [row] }, [standard]).rows[0].payouts[0].realFeePeriod, { start: fixture.start, end: fixture.end });
  // Payees: largest first, never the pool's own inputs, and capped at maxPaid when given.
  const pool = "prl1" + "p".repeat(60), a = "prl1" + "a".repeat(60), b = "prl1" + "b".repeat(60), whale = "prl1" + "w".repeat(60);
  const tx = (vin, vout) => ({ vin: vin.map((x) => ({ addresses: [x] })), vout: vout.map(([x, v]) => ({ addresses: [x], value: String(v) })) });
  assert.deepEqual(perynPayees([tx([pool], [[a, 100], [pool, 9e9], [b, 300], [whale, 5000]]), tx([pool], [[a, 250], ["junk", 1e9]])], 1000), [a, b]);
});

test("Peryn: read once a day from 00:30 UTC from its payout batches; addresses never reach public JSON", async () => {
  const env = withChain(makeEnv({ DELISTED_VIEW_KEY: "owner-key" }));
  const addr = (c) => "prl1" + c.repeat(60);
  const pool = addr("p"), mixed = addr("m"), vip = addr("v"), whale = addr("w");
  const founders = ["f", "g", "h"].map(addr), others = ["s", "t", "u"].map(addr), kept = addr("k");
  const std = (rate, cost) => perynPage2({ badge: "PPS+ 2%", tip: "PPS+ · 2% fee · PPLNS · 1% fee", ...perynMiner(rate, cost) });
  const pages = {
    [founders[0]]: perynPage({ fee: "0.5% fee (Founding Miner)", ...perynMiner(6 * PH, 0.8) }),
    [founders[1]]: perynPage2(perynMiner(4 * PH, 0.6)),
    [founders[2]]: perynPage2(perynMiner(2 * PH, 0.7)),
    [others[0]]: std(3 * PH, 2.3), [others[1]]: std(5 * PH, 2.1), [others[2]]: std(1 * PH, 2.2),
    [kept]: std(1 * PH, 2.4),
    [vip]: perynPage({ fee: "0.5% fee (Founding Miner)", ...perynMiner(15 * PH, -2.0) }).replace("Mining dashboard", "Mining dashboard<span>VIP Miner</span>"),
    [mixed]: perynPage({ modes: ["PPLNS"], ...perynMiner(9 * PH, 50) }),
  };
  let outs = [[pool, 9e10], [whale, 9e13], [founders[0], 6e8], [others[1], 5e8], [founders[1], 4e8], [others[0], 3e8], [vip, 2e8],
    [founders[2], 2e8], [others[2], 1e8], [mixed, 1e8]];
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = new URL(url); asked.push(u.pathname.replace(/prl1([a-z])\1+/, (m) => m.slice(0, 5)));
    if (u.pathname === "/api/v1/payments") return Response.json({ v: 1, payments: [{ txids: ["a".repeat(64)] }, { txids: ["b".repeat(64), "bad"] }] });
    if (u.pathname.startsWith("/api/v2/tx/")) return Response.json({ vin: [{ addresses: [pool] }],
      vout: outs.map(([a, v]) => ({ addresses: [a], value: String(v) })) });
    if (u.pathname.startsWith("/address/")) return new Response(pages[u.pathname.slice(9)]);
    return new Response("bad", { status: 503 });
  };
  // Before 00:30 the day is still being credited: nothing is asked.
  setNow(fixture.end + 1799); await refreshRealFees(env);
  assert.deepEqual(asked, []);
  setNow(perynAt); await refreshRealFees(env);
  assert.deepEqual(asked, ["/api/v1/payments", "/api/v2/tx/" + "a".repeat(64), "/api/v2/tx/" + "b".repeat(64),
    ...["f", "t", "g", "s", "v", "h", "u", "m"].map((c) => "/address/prl1" + c)]);
  const ms = await readRealFees(env.DB, perynAt);
  const by = Object.fromEntries(ms.map((o) => [o.tier, o]));
  assert.ok(Math.abs(by.founding.medianPercent - 0.7) < 0.01);
  // (2.1, 2.2, 2.3; the 1 PH/s address's credits are rounded to 0.01 PRL a day, so ±0.03)
  assert.ok(Math.abs(by.standard.medianPercent - 2.2) < 0.03, JSON.stringify(by.standard));
  // Founding Miners' tier only in the owner's view (X-Delisted-View); everyone else gets the standard one.
  for (const headers of [{}, { "x-delisted-view": "wrong" }])
    assert.deepEqual((await call(env, "GET", "/v1/pool-fees", undefined, headers)).body.measurements.map((o) => o.tier), ["standard"]);
  const reply = await call(env, "GET", "/v1/pool-fees", undefined, { "x-delisted-view": "owner-key" });
  assert.deepEqual(reply.body.measurements.map((o) => o.tier).sort(), ["founding", "standard"]);
  const panelOf = () => JSON.parse(env.DB.rows("SELECT v FROM kv WHERE k='realfees:peryn-panel'")[0].v);
  // The private panel: the addresses that counted, standard first, in reading order; never in public JSON.
  assert.deepEqual(panelOf(), [...[others[1], others[0], others[2]].map((a) => ({ a, tier: "standard" })),
    ...founders.map((a) => ({ a, tier: "founding" }))]);
  for (const a of [pool, ...founders, ...others, mixed, vip, whale]) assert.ok(!JSON.stringify(reply.body).includes(a));
  for (const r of env.DB.rows("SELECT k, v FROM kv WHERE k LIKE 'public:%'")) assert.ok(!/prl1[a-z]{60}/.test(r.v), r.k);
  // perynPanelTargets: panel addresses paid today first, each tier up to its share.
  assert.deepEqual(perynPanelTargets(panelOf(), [whale, founders[0], others[2], kept]), [others[2], founders[0]]);
  // Done for the day: later runs ask nothing, even with the lease free.
  asked.length = 0; setNow(perynAt + 2 * 3600); await refreshRealFees(env);
  assert.deepEqual(asked, []);
  // The next day Peryn is down: nothing is written, yesterday's figures stay while current, and the next hour tries again.
  globalThis.fetch = async (url) => { asked.push(String(url)); return new Response("bad", { status: 503 }); };
  setNow(perynAt + DAY); await refreshRealFees(env);
  assert.equal(asked.length, 1);
  assert.equal((await readRealFees(env.DB, perynAt + DAY)).length, 2);
  setNow(perynAt + DAY + 1800); await refreshRealFees(env);
  assert.equal(asked.length, 1); // leased for the hour
  setNow(perynAt + DAY + 3600); await refreshRealFees(env);
  assert.equal(asked.length, 2);
  // Two days on, they are history and deleted.
  setNow(perynAt + 2 * DAY); await refreshRealFees(env);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k LIKE 'public:realfees:Peryn:%'").length, 0);
  // A panel address (small, paid last) is read first; one not paid in the batches read is not read at all.
  env.DB.raw.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").run("realfees:peryn-panel",
    JSON.stringify([{ a: kept, tier: "standard" }, { a: addr("z"), tier: "standard" }, { a: "not an address", tier: "standard" }]), 0);
  outs = [...outs, [kept, 5e7]];
  globalThis.fetch = async (url) => {
    const u = new URL(url); asked.push(u.pathname.replace(/prl1([a-z])\1+/, (m) => m.slice(0, 5)));
    if (u.pathname === "/api/v1/payments") return Response.json({ v: 1, payments: [{ txids: ["a".repeat(64)] }] });
    if (u.pathname.startsWith("/api/v2/tx/")) return Response.json({ vin: [{ addresses: [pool] }], vout: outs.map(([a, v]) => ({ addresses: [a], value: String(v) })) });
    if (u.pathname.startsWith("/address/")) return new Response(pages[u.pathname.slice(9)]);
    return new Response("bad", { status: 503 });
  };
  asked.length = 0; setNow(perynAt + 3 * DAY); await refreshRealFees(env);
  const read = asked.filter((x) => x.startsWith("/address/"));
  assert.equal(read[0], "/address/prl1k"); assert.ok(!read.includes("/address/prl1z"));
});

test("Peryn: the standard ('Other addresses') figure leads, open or closed; Founding Miners' alone is no Real Cost; tiers for the owner only", () => {
  setNow(perynAt);
  const base = { pool: "Peryn", scheme: "PPS+", start: fixture.start, end: fixture.end, measuredAt: perynAt, estimated: true,
    sampleCount: 5, activeDays: 5, addresses: 3, theoryBasis: "hashrate_chain" };
  const founding = { ...base, tier: "founding", netPRL: 99.2, expectedPRL: 100, medianPercent: 0.8 },
    standard = { ...base, tier: "standard", netPRL: 98.7, expectedPRL: 100, medianPercent: 1.3 };
  const row = (open) => ({ name: "Peryn", solo: false, payouts: [
    { scheme: "PPLNS", solo: false, [open ? "founding" : "foundingClosed"]: { fee: 0, afterFP8Months: 6 } },
    { scheme: "PPS+", solo: false, [open ? "founding" : "foundingClosed"]: { fee: 0.5 } }] });
  // Everyone but the owner: the standard figure alone, no tiers (Founding Miners' is the owner's view only).
  const pub = attachRealFees({ rows: [row(false)] }, [founding, standard]).rows[0];
  near(pub.payouts[1].realFeePercent, 1.3); assert.equal(pub.realFeeMeasurement.tier, "standard");
  assert.equal(pub.payouts[1].realFeeTier, undefined); assert.equal(pub.payouts[1].realFeeTiers, undefined);
  assert.ok(!JSON.stringify(pub).includes("0.8"), JSON.stringify(pub));
  const view = (r, ms) => attachRealFees(r, ms, [], true, true);
  const [pplns, open] = view({ rows: [row(true)] }, [founding, standard]).rows[0].payouts;
  near(open.realFeePercent, 1.3); assert.equal(open.realFeeTier, "standard");
  near(open.realFeeTiers.standard, 1.3); near(open.realFeeTiers.founding, 0.8);
  assert.deepEqual(open.realFeePeriod, { start: fixture.start, end: fixture.end });
  assert.equal(pplns.realFeePercent, null); assert.equal(pplns.realFeeTier, undefined);
  const closed = view({ rows: [row(false)] }, [founding, standard]).rows[0];
  near(closed.payouts[1].realFeePercent, 1.3); assert.equal(closed.payouts[1].realFeeTier, "standard");
  assert.equal(closed.realFeeMeasurement.tier, "standard"); near(closed.payouts[1].realFeeTiers.founding, 0.8);
  // Founding Miners alone: no figure at all (their rate is closed to new miners), not even in the bubble.
  const onlyFounding = view({ rows: [row(false)] }, [founding]).rows[0];
  const only = onlyFounding.payouts[1];
  assert.equal(only.realFeePercent, null); assert.equal(only.realFeeTier, undefined); assert.equal(only.realFeeTiers, undefined);
  assert.equal(only.realFeePeriod, null); assert.equal(onlyFounding.realFeeMeasurement, null);
  // Standard alone: that one, named, with the other missing.
  const onlyStandard = view({ rows: [row(false)] }, [standard]).rows[0].payouts[1];
  near(onlyStandard.realFeePercent, 1.3); assert.equal(onlyStandard.realFeeTier, "standard"); assert.equal(onlyStandard.realFeeTiers.founding, null);
  // A tier needs three days, and a tier is Peryn's alone.
  assert.equal(validMeasurement({ ...founding, activeDays: 2 }, perynAt), false);
  assert.equal(validMeasurement({ ...founding, pool: "Kryptex" }, perynAt), false);
  assert.equal(validMeasurement({ ...founding, tier: "gold" }, perynAt), false);
});

test("Peryn hardening: standard fee match, Terms §12.4 buffer, ramp-up filter, and parse-failure panel protection", async () => {
  const page = (fee, days) => perynAddress(perynPage({ fee, ...days }), perynAt);
  // 1. Standard fee filter excludes non-2% addresses (grandfathered 1% or custom 3%) when standardFee = 2.
  const std2 = [
    page("2% fee", perynMiner(5 * PH, 2.6, { predict: 0.971 })), // Dec 14 live ratio 0.971 (was 0.08% from old 3% cutoff!)
    page("2% fee", perynMiner(4 * PH, 6.2, { predict: 0.935 })), // Terms §12.4 5% difficulty buffer (0.98/1.05=0.933)
    page("2% fee", perynMiner(3 * PH, 2.7, { predict: 0.97 })),
    page("1% fee", perynMiner(6 * PH, 1.1, { predict: 0.99 })),  // non-2% must be excluded
  ];
  const m2 = perynMeasurement("standard", std2, fixture.points, perynAt, 2);
  assert.equal(m2.addresses, 3);
  assert.ok(Math.abs(m2.medianPercent - 2.7) < 0.05);

  // 2. Ramp-up prior day (< 50% hashrate of today) is excluded even when prior actual > 0.
  const ramp = perynMiner(10 * PH, 2.5);
  ramp.hashrate[0] = [fixture.start - DAY, "1.00 PH/s"]; // 10% of day 1's 10 PH/s -> day 1 excluded
  const rampAddr = page("2% fee", ramp);
  const steadyA = page("2% fee", perynMiner(5 * PH, 2.5)), steadyB = page("2% fee", perynMiner(6 * PH, 2.5));
  // Make rampAddr's day 1 have a fake 10% cost; if ramp filter works, day 1 is skipped and rampAddr stays at 2.5%.
  rampAddr.days.find((d) => d.start === fixture.start).actual *= 0.92;
  const mRamp = perynMeasurement("standard", [rampAddr, steadyA, steadyB], fixture.points, perynAt, 2);
  assert.ok(Math.abs(mRamp.medianPercent - 2.5) < 0.05);

  // 3. When all fetched pages fail to parse (e.g. markup change), neither PERYN_PANEL_KEY nor doneKey is overwritten.
  const env = withChain(makeEnv());
  const addr = (c) => "prl1" + c.repeat(60);
  const oldPanel = [{ a: addr("s"), tier: "standard" }];
  env.DB.raw.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").run("realfees:peryn-panel", JSON.stringify(oldPanel), perynAt - DAY);
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/v1/payments") return Response.json({ payments: [{ txids: ["a".repeat(64)] }] });
    if (u.pathname.startsWith("/api/v2/tx/")) return Response.json({ vin: [{ addresses: [addr("p")] }],
      vout: [{ addresses: [addr("s")], value: "500000000" }, { addresses: [addr("t")], value: "400000000" }] });
    if (u.pathname.startsWith("/address/")) return new Response("<html><body>Challenge page</body></html>");
    return new Response("bad", { status: 503 });
  };
  setNow(perynAt);
  await refreshRealFees(env);
  assert.deepEqual(JSON.parse(env.DB.one("SELECT v FROM kv WHERE k='realfees:peryn-panel'").v), oldPanel);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k='realfees:last-success:Peryn'").length, 0);

  // 4. Non-Peryn pool cannot hijack realFeePercent via a stray medianPercent field.
  setNow(t);
  const pf = measurement();
  const out = attachRealFees({ rows: [{ name: pf.pool, solo: false, payouts: [{ scheme: "PPS", solo: false }] }] },
    [{ ...pf, medianPercent: 99 }]);
  near(out.rows[0].payouts[0].realFeePercent, 5.015722767919273);
});
