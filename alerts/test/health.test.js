// 数据源掉线提醒 (src/health.js): the model, the owner's pushes, and how the server feeds it.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as H from "./helpers.js";
import { installFetch, setNow, restoreNow, T0, tok, call, tick, makeChain, signJWS, proTx } from "./helpers.js";
import { TELL_AFTER, freshHealth, outageOdds, observe, healthLabel, healthPushes, failure, noteHealth, checkHealth, healthBeat, span } from "../src/health.js";
import { snapshotHealth } from "../src/overview.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  restoreNow();
  globalThis.fetch = realFetch;
});

const chain = await makeChain();
const PRO = await signJWS(chain, proTx());
const makeEnv = (extra = {}, hooks = {}) => H.makeEnv({ APPLE_ROOT_SHA256: chain.rootSHA256, ...extra }, hooks);
const OWNER = tok(9);
const state = (env, key) => JSON.parse(env.DB.one("SELECT state FROM health WHERE source = ?", key).state);

// ── the model ──────────────────────────────────────────────────────────────

test("health model: a source never seen failing is told at its second failure in a row half an hour into the run, once, and when it's back", () => {
  const s = freshHealth();
  assert.equal(TELL_AFTER, 1800, "the owner's bound");
  assert.equal(observe(s, true, 0), null);
  // Every minute from T = 60: the odds say outage from the second failure, the owner hears of it 30 minutes in.
  for (let m = 1; m <= 30; m++) assert.equal(observe(s, false, 60 * m, "HTTP 503"), null, `minute ${m}`);
  assert.ok(outageOdds(s) > 0.5);
  assert.equal(observe(s, false, 60 * 31, "HTTP 503"), "down");
  assert.equal(observe(s, false, 60 * 32, "HTTP 502"), null, "told once");
  assert.deepEqual([s.k, s.since, s.told, s.err], [32, 60, 60 * 31, "HTTP 502"]);
  assert.equal(observe(s, true, 60 * 33), "back");
  assert.deepEqual([s.k, s.since, s.told], [0, 0, 0]);
  // The run that was told counts towards the habit only as far as it wasn't an outage.
  assert.equal(s.runs, 1);
  assert.ok(s.ends > 0 && s.ends < 0.1, `ends ${s.ends}`);
});

test("health model: half an hour counts from the run's first failure to the check that sees it, however few the reads", () => {
  // Read now and then (a miner nobody looked up for a while): its second failure, 40 minutes on, is told.
  const sparse = freshHealth();
  assert.equal(observe(sparse, false, 1000, "HTTP 503"), null);
  assert.equal(observe(sparse, false, 1000 + 2400, "HTTP 503"), "down");
  // The check's time, not the read's: a read 20 s before a check that lands on the half hour.
  const late = freshHealth();
  assert.equal(observe(late, false, 1000), null);
  assert.equal(observe(late, false, 2780, "", 2799), null);
  assert.equal(observe(late, false, 2790, "", 2800), "down");
  // Back before then: nothing either way, and the run still teaches the habit.
  const short = freshHealth();
  for (let m = 0; m < 29; m++) assert.equal(observe(short, false, 60 * m), null);
  assert.equal(observe(short, true, 60 * 29), null);
  assert.ok(short.runs === 1 && short.cont > 0);
});

test("health model: a source that fails twice in a row as a habit learns that two is no outage; one that lasts is told", () => {
  const s = freshHealth();
  // Once a minute: runs of two minutes are never told (the half hour), and still teach the habit.
  let t = 0, told = 0;
  for (let i = 0; i < 60; i++) {
    for (const ok of [false, false, true, true, true]) if (observe(s, ok, (t += 60)) === "down") told++;
  }
  assert.equal(told, 0);
  assert.ok(outageOdds(s, 2) < 0.5);
  // Now it breaks for good: the odds say outage within a few failures, the owner hears of it half an hour in.
  let odds = 0, at = 0;
  for (let k = 1; k <= 50 && !at; k++) {
    if (observe(s, false, t + 60 * k) === "down") at = k;
    if (!odds && outageOdds(s) > 0.5) odds = k;
  }
  assert.ok(odds >= 3 && odds <= 12, `odds past ½ at ${odds}`);
  assert.equal(at, 31);
});

test("health model: failing 40 in a row that always ends by itself becomes the habit; a far longer run is still told", () => {
  const s = freshHealth();
  const at = [];
  // Once a minute, each run 40 minutes long.
  for (let n = 0; n < 10; n++) {
    let told = 0;
    for (let k = 1; k <= 40; k++) if (observe(s, false, 1e5 * n + 60 * k) === "down") told = k;
    observe(s, true, 1e5 * n + 60 * 41);
    at.push(told);
  }
  assert.deepEqual(at.slice(0, 2), [31, 31], "the first ones are told half an hour in");
  assert.ok(at.slice(4).every((k) => k === 0), `told at ${at}`);
  // Told once it is well past what ten such runs make likely: about 40·ln(11).
  let k = 1;
  while (observe(s, false, 2e6 + 60 * k) !== "down") k++;
  assert.ok(k > 40 && k < 150, `told at ${k}`);
});

// ── what the owner reads ───────────────────────────────────────────────────

test("health labels, spans and failures read as the owner reads them", () => {
  assert.equal(healthLabel("pool:Kryptex"), "Kryptex 总览");
  assert.equal(healthLabel("miner:Peryn"), "Peryn 地址查询");
  assert.equal(healthLabel("price:safetrade"), "SafeTrade 价格推送");
  assert.equal(healthLabel("price:gate"), "gate 价格");
  assert.equal(healthLabel("cron:income"), "定时任务：到账扫描");
  assert.equal(healthLabel("cron:new"), "定时任务：new");
  assert.equal(healthLabel("feed:node blocks"), "自建节点出块");
  assert.equal(healthLabel("network"), "全网难度和算力（自建节点）");
  assert.equal(healthLabel("watchdog"), "officenuc 看门狗");
  assert.equal(span(30), "1 分钟");
  assert.equal(span(3 * 3600 + 5 * 60), "3 小时 5 分钟");
  assert.equal(span(2.5 * 86400), "2 天 12 小时");
  assert.equal(failure(Object.assign(new Error("upstream"), { status: 503 })), "HTTP 503");
  assert.equal(failure(new DOMException("timed out", "TimeoutError")), "TimeoutError");
  assert.equal(failure(new SyntaxError("Unexpected token <")), "SyntaxError: Unexpected token <");
  assert.equal(failure(new Error("busy")), "busy");
  assert.equal(failure("no quote"), "no quote");
  assert.equal(failure(null), "");
});

test("health pushes: what went down with sound, what came back passive, one push each", () => {
  const t = Date.UTC(2026, 11, 7, 1, 5) / 1000;
  const [down, back] = healthPushes(
    [{ key: "pool:Kryptex", since: t - 600, err: "HTTP 503" }, { key: "cron:income", since: t - 120, err: "" }],
    [{ key: "miner:Peryn", since: t - 3 * 3600 }], t);
  assert.deepEqual(down, { aps: { alert: { title: "⚠️ 2 个数据源掉线",
    body: "Kryptex 总览 · 12/7 08:55 起 · HTTP 503\n定时任务：到账扫描 · 12/7 09:03 起" }, sound: "default", "thread-id": "health" } });
  assert.deepEqual(back, { aps: { alert: { title: "✅ Peryn 地址查询已恢复", body: "Peryn 地址查询 · 断了 3 小时" },
    "interruption-level": "passive", "thread-id": "health" } });
  assert.equal(healthPushes([{ key: "pool:Jetski", since: t, err: "TimeoutError" }], [], t)[0].aps.alert.title, "⚠️ Jetski 总览掉线");
  assert.deepEqual(healthPushes([], [], t), []);
});

// ── the check ──────────────────────────────────────────────────────────────

test("checkHealth: folds the reads made since the last check with the cron's own, tells the owner, and keeps a heartbeat", async () => {
  const env = makeEnv();
  const told = [];
  const tell = async (p) => { told.push(p.aps.alert.title); };
  const boom = new Error("boom");
  // Reads outside the cron: two at the same moment are one attempt, which worked if either did.
  await noteHealth(env.DB, [["miner:Peryn", false, { status: 503 }], ["miner:Peryn", true], ["miner:Jetski", false, { status: 502 }]], T0);
  assert.equal(env.DB.rows("SELECT * FROM health_obs").length, 2);
  assert.deepEqual(await checkHealth(env, [["cron:income", false, boom]], tell, T0 + 60), { down: [], back: [] });
  assert.equal(env.DB.rows("SELECT * FROM health_obs").length, 0, "claimed");
  assert.deepEqual(state(env, "miner:Peryn"), freshHealth());
  assert.equal(state(env, "miner:Jetski").err, "HTTP 502");
  assert.equal(env.DB.one("SELECT ts FROM kv WHERE k = 'health:cron'").ts, T0 + 60);

  // Failing every minute: nothing until half an hour after each one's first failure.
  for (let t = T0 + 120; t <= T0 + 1800; t += 60) await checkHealth(env, [["cron:income", false, boom]], tell, t);
  assert.deepEqual(told, []);
  await noteHealth(env.DB, [["miner:Jetski", false, new DOMException("t", "TimeoutError")]], T0 + 1830);
  const r = await checkHealth(env, [["cron:income", false, boom]], tell, T0 + 1860);
  assert.deepEqual(r.down.map((d) => [d.key, d.since, d.err]), [["miner:Jetski", T0, "TimeoutError"], ["cron:income", T0 + 60, "boom"]]);
  assert.deepEqual(told, ["⚠️ 2 个数据源掉线"]);
  // Still down: nothing more.
  await checkHealth(env, [["cron:income", false, boom]], tell, T0 + 1920);
  assert.equal(told.length, 1);
  const back = await checkHealth(env, [["cron:income", true]], tell, T0 + 1980);
  assert.deepEqual(back.back, [{ key: "cron:income", since: T0 + 60 }]);
  assert.deepEqual(told, ["⚠️ 2 个数据源掉线", "✅ 定时任务：到账扫描已恢复"]);
});

test("checkHealth: a source's reads since the last check are one attempt: a source that works for some reads is up", async () => {
  const env = makeEnv();
  const told = [];
  const tell = async (p) => { told.push(p.aps.alert.title); };
  // Peryn, 2026-12-07: big addresses 503, small ones fine, interleaved within each minute (each a call of its own).
  for (let m = 0; m < 5; m++) {
    for (const [dt, ok] of [[5, false], [15, false], [25, true], [35, false], [45, false]]) {
      await noteHealth(env.DB, [["miner:Peryn", ok, ok ? null : { status: 503 }]], T0 + 60 * m + dt);
    }
    await checkHealth(env, [], tell, T0 + 60 * (m + 1));
  }
  assert.deepEqual(told, []);
  assert.deepEqual(state(env, "miner:Peryn"), freshHealth());
  // Every read fails: told at the first check half an hour after its first failed read, with the last one's error.
  for (let m = 5; m < 36; m++) {
    await noteHealth(env.DB, [["miner:Peryn", false, { status: 503 }]], T0 + 60 * m + 5);
    await noteHealth(env.DB, [["miner:Peryn", false, new DOMException("t", "TimeoutError")]], T0 + 60 * m + 35);
    const r = await checkHealth(env, [], tell, T0 + 60 * (m + 1));
    assert.deepEqual(r.down, m === 35 ? [{ key: "miner:Peryn", since: T0 + 305, err: "TimeoutError" }] : [], `minute ${m}`);
  }
  assert.deepEqual(told, ["⚠️ Peryn 地址查询掉线"]);
  // One read back within a minute of failures: back, once.
  await noteHealth(env.DB, [["miner:Peryn", false, { status: 503 }]], T0 + 60 * 36 + 5);
  await noteHealth(env.DB, [["miner:Peryn", true]], T0 + 60 * 36 + 25);
  const back = await checkHealth(env, [], tell, T0 + 60 * 37);
  assert.deepEqual(back, { down: [], back: [{ key: "miner:Peryn", since: T0 + 305 }] });
  assert.deepEqual(told, ["⚠️ Peryn 地址查询掉线", "✅ Peryn 地址查询已恢复"]);
});

test("checkHealth: a push that fails or a tell that throws doesn't fail the check", async () => {
  const env = makeEnv();
  for (let t = T0; t <= T0 + 1800; t += 60) await checkHealth(env, [["cron:gpu", false, "x"]], async () => { throw new Error("apns"); }, t);
  assert.equal(state(env, "cron:gpu").told, T0 + 1800);
});

test("checkHealth: two crons that overlap each fold their own reads (a state written underneath is read again)", async () => {
  let raced = false;
  const env = makeEnv({}, {
    before(sql) {
      if (!raced && /^UPDATE health SET/.test(sql)) {
        raced = true;
        // Another run folds a failure of the same source first.
        const s = { ...freshHealth(), k: 1, since: T0 + 30, err: "HTTP 500" };
        env.DB.raw.prepare("UPDATE health SET state = ?, ver = ver + 1 WHERE source = 'pool:Kryptex'").run(JSON.stringify(s));
      }
    },
  });
  await checkHealth(env, [["pool:Kryptex", true]], null, T0);
  const r = await checkHealth(env, [["pool:Kryptex", false, { status: 503 }]], null, T0 + 1830);
  assert.ok(raced);
  assert.deepEqual(r.down, [{ key: "pool:Kryptex", since: T0 + 30, err: "HTTP 503" }]);
  assert.equal(env.DB.one("SELECT ver FROM health WHERE source = 'pool:Kryptex'").ver, 2);
});

test("checkHealth: the watchdog's pings — none since the last check is a failure, none ever is nothing", async () => {
  const env = makeEnv();
  const told = [];
  const tell = async (p) => { told.push(p.aps.alert.title); };
  await checkHealth(env, [], tell, T0);
  await checkHealth(env, [], tell, T0 + 60);
  assert.equal(env.DB.one("SELECT 1 AS x FROM health WHERE source = 'watchdog'"), null, "never pinged: not watched");
  setNow(T0 + 90);
  assert.deepEqual(await healthBeat(env.DB, true), { ok: true, cron: T0 + 60 });
  await checkHealth(env, [], tell, T0 + 120);
  assert.equal(state(env, "watchdog").k, 0);
  for (let t = T0 + 180; t < T0 + 1980; t += 60) await checkHealth(env, [], tell, t);
  assert.deepEqual(told, []);
  await checkHealth(env, [], tell, T0 + 1980);
  assert.deepEqual(told, ["⚠️ officenuc 看门狗掉线"]);
  setNow(T0 + 1990);
  await healthBeat(env.DB, true);
  await checkHealth(env, [], tell, T0 + 2040);
  assert.deepEqual(told, ["⚠️ officenuc 看门狗掉线", "✅ officenuc 看门狗已恢复"]);
});

test("GET /v1/health: the last check's time; the watchdog's header counts as its ping, anyone else's doesn't", async () => {
  setNow(T0);
  installFetch();
  const env = makeEnv();
  const plain = await call(env, "GET", "/v1/health");
  assert.deepEqual(plain.body, { ok: true, cron: null });
  assert.equal(plain.headers.get("cache-control"), "no-store");
  assert.equal(env.DB.one("SELECT ts FROM kv WHERE k = 'health:ping'"), null);
  await call(env, "GET", "/v1/health", undefined, { "x-pearl-watchdog": "1" });
  assert.equal(env.DB.one("SELECT ts FROM kv WHERE k = 'health:ping'").ts, T0);
  env.RL_READ = { limit: async () => ({ success: false }) };
  assert.equal((await call(env, "GET", "/v1/health")).status, 429);
});

// ── what feeds it ──────────────────────────────────────────────────────────

test("snapshot health: a listed pool works if its row got a hashrate; a read the budget held back is no attempt", () => {
  const ok = (value) => ({ status: "fulfilled", value });
  const no = (reason) => ({ status: "rejected", reason });
  const replies = [ok({}), no(Object.assign(new Error("upstream"), { status: 503 })), ok({ pool: {} }), no(new Error("busy")),
    ok({}), ok({}), ok(""), ok({}), ok({}), ok({})];
  const rows = [
    { name: "Kryptex", hashrate: null }, { name: "HeroMiners", hashrate: null }, { name: "Lucky Pool", hashrate: null },
    { name: "Pearl Fortune", hashrate: 5 }, { name: "Peryn", hashrate: 6 }, { name: "F2Pool", hashrate: 7 },
    { name: "Jetski", hashrate: 8 }, { name: "skypool.org", hashrate: 9 }, { name: "AlphaPool", hashrate: 10 },
    { name: "PearlHash", hashrate: null },
  ];
  const missed = new Map([["prlscan", new SyntaxError("bad")], ["Peryn launch", new Error("busy")]]);
  const got = snapshotHealth(replies, rows, missed, null).map(([k, ok, e]) => [k, ok, ok ? "" : failure(e)]);
  assert.deepEqual(got, [
    ["feed:node blocks", true, ""],
    ["pool:Kryptex", false, "HTTP 503"],
    ["pool:HeroMiners", false, "no hashrate in its reply"],
    ["pool:Pearl Fortune", true, ""],
    ["pool:Peryn", true, ""],
    ["pool:F2Pool", true, ""],
    ["pool:Jetski", true, ""],
    ["pool:skypool.org", true, ""],
    ["pool:AlphaPool", true, ""],
    ["feed:Pearl Fortune fee rate", true, ""],
    ["feed:skypool config", true, ""],
    ["feed:skypool blocks", true, ""],
    ["feed:prlscan", false, "SyntaxError: bad"],
    ["network", false, "no network figures from our node"],
  ]);
});

test("pool stats: each read of a miner is an attempt for its pool, with the status it failed with", async () => {
  setNow(T0);
  const env = makeEnv();
  const addr = "prl1" + "a".repeat(38);
  globalThis.fetch = async () => new Response("down", { status: 503 });
  assert.equal((await call(env, "POST", "/v1/pool/stats", { pool: "Lucky Pool", addr })).status, 502);
  globalThis.fetch = async () => new Response("", { status: 404 });
  assert.equal((await call(env, "POST", "/v1/pool/stats", { pool: "Lucky Pool", addr })).body.missing, true);
  assert.deepEqual(env.DB.rows("SELECT source, ok, err FROM health_obs ORDER BY id"),
    [{ source: "miner:Lucky Pool", ok: 0, err: "HTTP 503" }, { source: "miner:Lucky Pool", ok: 1, err: "" }]);
});


test("overview: a snapshot's reads are attempts for each listed pool and feed (delisted PearlHash isn't watched)", async () => {
  setNow(T0);
  installFetch();
  const env = makeEnv();
  assert.equal((await call(env, "GET", "/v1/pools")).status, 502);
  const got = env.DB.rows("SELECT source, ok, err FROM health_obs ORDER BY id");
  assert.deepEqual(got.map((r) => r.source).sort(), ["feed:Pearl Fortune fee rate", "feed:Peryn launch", "feed:node blocks", "feed:prlscan",
    "feed:skypool blocks", "feed:skypool config", "network", "pool:AlphaPool", "pool:F2Pool", "pool:HeroMiners", "pool:Jetski", "pool:Kryptex",
    "pool:Lucky Pool", "pool:Pearl Fortune", "pool:Pearlhash.io", "pool:Peryn", "pool:skypool.org"]);
  assert.ok(got.every((r) => r.ok === 0));
  assert.equal(got.find((r) => r.source === "pool:Kryptex").err, "HTTP 503");
});
