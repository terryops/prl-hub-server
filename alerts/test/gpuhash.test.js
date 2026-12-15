import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { GPU_KEY, GPU_STATE_KEY, modelName, summarize, weightedMedian, aggregate, refreshGpuHashrate } from "../src/gpuhash.js";
import { makeEnv, call, restoreNow, T0 } from "./helpers.js";

const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
// A cron minute that works (minute % 5 === 1) and one that does not.
const RUN = Math.floor(T0 / 300) * 300 + 60, IDLE = RUN + 60;
const addr = (i) => `prl1p${String(i).padStart(6, "0")}${"q".repeat(40)}`;
const SEED = addr(0), PAYER = addr(999);
const TX1 = "a".repeat(64), TX2 = "b".repeat(64);

const session = (model, count, th, extra = {}) => ({
  authorized: true, stale: false, reported_hashrate: th * 1e12 * count, reported_gpus: count,
  client_info: { version: "v2.4.3", os: "linux", gpus: [{ model, count }] }, ...extra,
});
const worker = (sessions, pool = {}) => ({ worker: "w", sessions, pool: { partial_24h: false, relative_error_24h: 0.05, ...pool } });

test("card names drop the maker's prefixes; anything else is not a name", () => {
  assert.equal(modelName("NVIDIA GeForce RTX 4070 SUPER"), "RTX 4070 SUPER");
  assert.equal(modelName("NVIDIA CMP 50HX"), "CMP 50HX");
  assert.equal(modelName("Tesla T4"), "Tesla T4");
  assert.equal(modelName("NVIDIA A100-PCIE-40GB"), "A100-PCIE-40GB");
  assert.equal(modelName("  NVIDIA   GeForce RTX 5090 "), "RTX 5090");
  for (const bad of ["<img src=x>", "", "x".repeat(60), 7, null]) assert.equal(modelName(bad), null);
});

test("an address's summary counts live Pearl Fortune Miner connections with one card model", () => {
  const body = { data: { workers: [
    worker([session("NVIDIA GeForce RTX 4090", 8, 340)], { hashrate_24h: 8 * 332e12 }),
    // Two connections on one worker: their reports count, the worker's pool figure does not.
    worker([session("NVIDIA GeForce RTX 4090", 1, 350), session("NVIDIA GeForce RTX 4090", 1, 330)], { hashrate_24h: 700e12 }),
    worker([session("NVIDIA GeForce RTX 4090", 1, 900, { stale: true })]),
    worker([session("NVIDIA GeForce RTX 4090", 1, 900, { authorized: false })]),
    worker([{ authorized: true, stale: false, reported_hashrate: 9e14, client_info: { version: "srb-proxy/telemetry-v2 SRBMiner-MULTI/3.0.1" } }]),
    worker([session("NVIDIA GeForce RTX 4090", 2, 900, { client_info: { version: "v2.4.3", gpus: [{ model: "NVIDIA GeForce RTX 4090", count: 1 }, { model: "NVIDIA GeForce RTX 3090", count: 1 }] } })]),
    worker([session("NVIDIA GeForce RTX 4090", 2, 900, { reported_gpus: 1 })]),
    worker([session("NVIDIA GeForce RTX 4090", 1, 0.5)]),
    // A partial day, or one the pool is unsure of, gives no pool figure.
    worker([session("NVIDIA CMP 50HX", 1, 87)], { hashrate_24h: 80e12, partial_24h: true }),
    worker([session("NVIDIA CMP 50HX", 1, 85)], { hashrate_24h: 80e12, relative_error_24h: 0.2 }),
  ] } };
  assert.deepEqual(summarize(body), [["RTX 4090", 3, 340e12, 1, 332e12], ["CMP 50HX", 2, 86e12, 0, null]]);
  assert.deepEqual(summarize({ workers: [] }), []);
  assert.throws(() => summarize({ data: {} }));
});

test("the table weights each address's median by its connections and keeps models seen often enough", () => {
  assert.equal(weightedMedian([[10, 1], [20, 1], [30, 5]]), 30);
  assert.equal(weightedMedian([[10, 3], [20, 1], [30, 1]]), 10);
  assert.equal(weightedMedian([]), null);
  const table = aggregate({
    [addr(1)]: [["RTX 4090", 8, 339.96e12, 8, 332.04e12], ["RTX 3090", 5, 145e12, 0, null]],
    [addr(2)]: [["RTX 4090", 1, 350e12, 1, 336e12]],
    [addr(3)]: [["RTX 4090", 1, 330e12, 0, null], ["Tesla T4", 2, 40e12, 1, 41e12]],
    [addr(4)]: [["Tesla T4", 1, 40.5e12, 1, 40e12], ["RTX 5090", 2, 440e12, 2, 440e12]],
    [addr(5)]: [],
  }, T0);
  // RTX 3090: one address. RTX 5090: two connections. Tesla T4: too few pool samples for a pool figure.
  assert.deepEqual(table, { at: T0, cards: [
    { model: "RTX 4090", machines: 10, addresses: 3, reported: 340, pool: 332, poolMachines: 9 },
    { model: "Tesla T4", machines: 3, addresses: 2, reported: 40, pool: null, poolMachines: 2 },
  ] });
});

/// The pool and the indexer as a round sees them: every ledger lists TX1 and TX2 (paying addresses 1–10 and 11–20);
/// odd addresses mine on RTX 4090s, even ones on CMP 50HX; `down` addresses answer 503, `idle` ones have no workers.
function upstream({ down = [], idle = [], ledger = [TX1, TX2] } = {}) {
  const calls = [];
  const tx = (from) => ({ vin: [{ addresses: [PAYER] }], vout: [{ addresses: [PAYER], value: "100000" },
    ...Array.from({ length: 10 }, (_, i) => ({ addresses: [addr(from + i)], value: String(1000 + i) }))] });
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    calls.push(String(url));
    const m = u.pathname.match(/^\/api\/v1\/miners\/([^/]+)\/(ledger|connections)$/);
    if (u.hostname === "pearlfortune.org" && m?.[2] === "ledger") return Response.json({ data: { entries: [...ledger.map((tx_hash) => ({ tx_hash })), { tx_hash: "bad" }] } });
    if (u.hostname === "pearlfortune.org" && m?.[2] === "connections") {
      const i = Number(m[1].slice(5, 11));
      if (down.includes(i)) return new Response("busy", { status: 503 });
      if (idle.includes(i)) return Response.json({ data: { workers: [] } });
      return Response.json({ data: { workers: [i % 2
        ? worker([session("NVIDIA GeForce RTX 4090", 1, 340)], { hashrate_24h: 332e12 })
        : worker([session("NVIDIA CMP 50HX", 1, 87)], { hashrate_24h: 85e12 })] } });
    }
    const t = u.pathname.match(/\/api\/v2\/tx\/([0-9a-f]{64})$/)?.[1];
    if (t === TX1) return Response.json(tx(1));
    if (t === TX2) return Response.json(tx(11));
    return new Response("nope", { status: 404 });
  };
  return calls;
}
const state = async (env) => JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(GPU_STATE_KEY).first())?.v ?? "{}");

test("a round finds the payout's addresses, reads them eight per run, then publishes; the table stays until the next round ends", async () => {
  const env = makeEnv();
  await env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").bind("realfees:auto:Pearl Fortune", SEED, 0).run();
  const calls = upstream({ down: [20], idle: [19] });
  await refreshGpuHashrate(env, IDLE);
  assert.equal(calls.length, 0);

  await refreshGpuHashrate(env, RUN);
  assert.ok(calls[0].startsWith(`https://pearlfortune.org/api/v1/miners/${SEED}/ledger?`));
  assert.equal(calls.filter((c) => c.includes("/api/v2/tx/")).length, 2);
  const queue = (await state(env)).queue;
  assert.deepEqual([...queue].sort(), Array.from({ length: 20 }, (_, i) => addr(i + 1)));

  calls.length = 0;
  await refreshGpuHashrate(env, RUN + 300);
  assert.deepEqual(calls, queue.slice(0, 8).map((a) => `https://pearlfortune.org/api/v1/miners/${a}/connections`));
  assert.deepEqual((await call(env, "GET", "/v1/gpu-hashrate")).body, { at: null, cards: [] });
  await refreshGpuHashrate(env, RUN + 600);
  await refreshGpuHashrate(env, RUN + 900);
  const first = await call(env, "GET", "/v1/gpu-hashrate");
  assert.equal(first.headers.get("cache-control"), "public, max-age=1800");
  // Address 20 failed and 19 mines nothing: nine of each.
  assert.deepEqual(first.body, { at: RUN + 900, cards: [
    { model: "CMP 50HX", machines: 9, addresses: 9, reported: 87, pool: 85, poolMachines: 9 },
    { model: "RTX 4090", machines: 9, addresses: 9, reported: 340, pool: 332, poolMachines: 9 },
  ] });
  const kept = await state(env);
  assert.deepEqual([kept.kept.sort(), kept.next], [Array.from({ length: 18 }, (_, i) => addr(i + 1)), RUN + 12 * 3600]);

  // Nothing until twelve hours after the round began.
  calls.length = 0;
  await refreshGpuHashrate(env, RUN + 1200);
  await refreshGpuHashrate(env, RUN + 12 * 3600 - 300);
  assert.equal(calls.length, 0);

  // The next round seeds from the stored address and what the last round kept; the old table stands meanwhile.
  upstream({ down: [1, 2, 3, 4] });
  await refreshGpuHashrate(env, RUN + 12 * 3600);
  assert.equal((await state(env)).queue.length, 20);
  await refreshGpuHashrate(env, RUN + 12 * 3600 + 300);
  assert.equal((await call(env, "GET", "/v1/gpu-hashrate")).body.at, RUN + 900);
  for (let i = 2; i <= 3; i++) await refreshGpuHashrate(env, RUN + 12 * 3600 + 300 * i);
  const second = (await call(env, "GET", "/v1/gpu-hashrate")).body;
  assert.equal(second.at, RUN + 12 * 3600 + 900);
  assert.deepEqual(second.cards.map((c) => [c.model, c.machines]), [["CMP 50HX", 8], ["RTX 4090", 8]]);
});

test("a round with no addresses tries again in half an hour; the configured sample seeds it too", async () => {
  const env = makeEnv({ REAL_FEE_SAMPLES: JSON.stringify([{ pool: "Pearl Fortune", addr: addr(7) }, { pool: "Kryptex", addr: addr(8) }]) });
  const calls = upstream({ ledger: [] });
  await refreshGpuHashrate(env, RUN);
  assert.deepEqual(calls, [`https://pearlfortune.org/api/v1/miners/${addr(7)}/ledger?page=1&page_size=20&entry_type=payout`]);
  assert.deepEqual(await state(env), { kept: [], next: RUN + 1800 });
  calls.length = 0;
  await refreshGpuHashrate(env, RUN + 1500);
  assert.equal(calls.length, 0);
  upstream();
  await refreshGpuHashrate(env, RUN + 1800);
  assert.equal((await state(env)).queue.length, 20);
  assert.equal((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(GPU_KEY).first()), null);
});
