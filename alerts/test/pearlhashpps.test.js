import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePearlhashIOMinerPage, mergePearlhashIOPeriods, pearlhashIOMeasurement, refreshPearlhashIOFees,
  PEARLHASH_IO_FEES_KEY, PEARLHASH_IO_SAMPLES_KEY } from "../src/pearlhashpps.js";
import { expectedEarnings, readRealFees, attachRealFees, validMeasurement } from "../src/realfees.js";
import { makeEnv, call, setNow, restoreNow } from "./helpers.js";

const fixture = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/real_fee_samples.json", import.meta.url), "utf8"));
const points = fixture.points.filter((p, i, all) => !i || p.ts > all[i - 1].ts);
const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
const DAY = 86400, PERIOD = 1800, BUCKET = 600;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

const utcStamp = (s) => new Date(s * 1000).toISOString().replace("T", " ").replace(".000Z", "");

/// Builds a synthetic /coins/pearl/miner?address=<a> HTML page with 10-minute chart buckets
/// and closed 30-minute PPS periods (plus an optional "In progress" open period).
function minerPage({ unit = "PH/s", mult = 1e15, buckets, periods, inProgress = null }) {
  const times = buckets.map(([s]) => s * 1000).join(",");
  const values = buckets.map(([, h]) => (h == null ? "null" : String(h / mult))).join(",");
  const rows = [
    ...(inProgress ? [`<li><span>PPS ${utcStamp(inProgress[0])} UTC<span>In progress</span></span><span class="font-mono">${inProgress[1].toFixed(8)}<span>PEARL</span></span></li>`] : []),
    ...periods.map(([s, prl]) => `<li><span>PPS ${utcStamp(s)} UTC</span><span class="font-mono">${prl.toFixed(8)}<span>PEARL</span></span></li>`),
  ].join("");
  return `<html><body><script>self.__next_f.push([1,"{\\"unit\\":\\"${unit}\\",\\"times\\":[${times}],\\"fromZero\\":true,\\"series\\":[{\\"name\\":\\"10 minutes\\",\\"values\\":[${values}]}]}"])</script>` +
    `<p>What your shares earned in each PPS period.</p><ul>${rows}</ul><div>Page 1 of 3</div>` +
    `<p>Credits</p><ul><li><span>PPS ${utcStamp(periods[0]?.[0] ?? 1800)} UTC</span><span class="font-mono">999.00000000<span>PEARL</span></span></li></ul></body></html>`;
}

test("parsePearlhashIOMinerPage: pairs closed 30m PPS periods with exact 3×10m buckets and skips open/credits rows", () => {
  const base = fixture.start, h = 2e15;
  const buckets = [];
  for (let s = base; s < base + 6 * PERIOD; s += BUCKET) buckets.push([s, h]);
  const periods = [
    [base + 3 * PERIOD, 0.55],
    [base + 2 * PERIOD, 0.54],
    [base + PERIOD, 0.53],
    [base, 0.52],
  ];
  const html = minerPage({ buckets, periods, inProgress: [base + 4 * PERIOD, 0.12] });
  const parsed = parsePearlhashIOMinerPage(html, base + 6 * PERIOD);
  assert.equal(parsed.periods.length, 4);
  assert.deepEqual(parsed.periods[0], [base, 0.52, h, h, h]);
  assert.deepEqual(parsed.periods[3], [base + 3 * PERIOD, 0.55, h, h, h]);
  assert.equal(parsed.last, base + 6 * PERIOD - BUCKET);
  // Missing one of the 3 10-min buckets drops that 30-min period rather than guessing.
  const gapped = minerPage({ buckets: buckets.filter(([s]) => s !== base + BUCKET), periods });
  assert.equal(parsePearlhashIOMinerPage(gapped, base + 6 * PERIOD).periods.length, 3);
  // Page without PPS section (e.g. PPLNS miner) returns null.
  assert.equal(parsePearlhashIOMinerPage("<html>no pps here</html>", base), null);
});

test("mergePearlhashIOPeriods & pearlhashIOMeasurement: requires 48/48 30m periods per UTC day over 2..5 days", () => {
  const RATE = 1e-17;
  const flat = ({ start, end, hashrate }) => hashrate * (end - start) * RATE;
  const end = 200 * DAY, start = end - 5 * DAY, t = end + 3600, h = 3e15;
  const makePeriods = (from, to, cost = 0.01) => {
    const out = [];
    for (let s = from; s < to; s += PERIOD) out.push([s, h * PERIOD * RATE * (1 - cost), h, h, h]);
    return out;
  };
  const a = mergePearlhashIOPeriods(null, { periods: makePeriods(start, end, 0.01), last: end - BUCKET }, t);
  const m = pearlhashIOMeasurement([a], flat, t);
  assert.deepEqual([m.pool, m.scheme, m.start, m.end, m.sampleCount, m.activeDays, m.addresses, m.periods, m.theoryBasis],
    ["Pearlhash.io", "PPS", start, end, 5, 5, 1, 5 * 48, "hashrate_chain"]);
  near((1 - m.netPRL / m.expectedPRL) * 100, 1);
  assert.equal(validMeasurement(m, t), true);

  // One missing 30-min period on day 0 drops the 5-day window to the remaining 4 complete days.
  const four = { ...a, periods: a.periods.filter((p) => p[0] !== start + 5 * PERIOD) };
  const m4 = pearlhashIOMeasurement([four], flat, t);
  assert.deepEqual([m4.sampleCount, m4.activeDays, m4.start, m4.end], [4, 4, start + DAY, end]);

  // Fewer than 2 complete UTC days throws.
  assert.throws(() => pearlhashIOMeasurement([{ periods: makePeriods(end - DAY, end), last: end - BUCKET }], flat, t), /no_complete_window/);

  // Zero-credit period with positive work is rejected (never counted as 100% cost).
  const twoDay = makePeriods(end - 2 * DAY, end, 0.01);
  const bad = { periods: twoDay.map((p, i) => (i === twoDay.length - 1 ? [p[0], 0, h, h, h] : p)), last: end - BUCKET };
  assert.throws(() => pearlhashIOMeasurement([bad], flat, t), /no_complete_window/);
});

test("hourly job: discovers PPS finders, collects 30m periods into 5 complete days, keeps samples on transient errors, clears if PPS removed", async () => {
  const env = makeEnv(), insert = env.DB.raw.prepare("INSERT INTO network_samples VALUES (?, ?, ?, ?)");
  for (const p of fixture.points) insert.run(p.height, p.ts, p.difficulty, fixture.end);
  const PPS1 = "prl1" + "a".repeat(60), PPS2 = "prl1" + "b".repeat(60), PPLNS = "prl1" + "c".repeat(60);
  const h1 = 4e15, h2 = 2e15;
  let methods = ["pps", "pplns"], now = 0;

  const pageFor = (addr, at) => {
    const h = addr === PPS1 ? h1 : h2;
    const latestClosed = Math.floor(at / PERIOD) * PERIOD - PERIOD;
    const buckets = [], periods = [];
    for (let s = latestClosed - 48 * BUCKET; s <= latestClosed + 2 * BUCKET; s += BUCKET) buckets.push([s, h]);
    // 9 latest closed 30-minute periods (matches live Pearlhash.io Page 1).
    for (let k = 0; k < 9; k++) {
      const ps = latestClosed - k * PERIOD;
      if (ps < fixture.start - DAY) continue;
      let exp = 0;
      try { exp = expectedEarnings(points, { start: ps, end: ps + PERIOD, hashrate: h }); } catch { continue; }
      periods.push([ps, exp * 0.99]);
    }
    return minerPage({ buckets, periods, inProgress: [latestClosed + PERIOD, 0.1] });
  };

  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/v1/pearl/pool") return Response.json(methods ? { reward: { methods, pps_fee: 1, pplns_fee: 1 } } : {});
    if (u.pathname === "/api/v1/pearl/blocks") return Response.json({ blocks: [{ finder: PPLNS }, { finder: PPS1 }, { finder: PPS2 }] });
    if (u.pathname.endsWith("/balance")) {
      const addr = u.pathname.split("/")[5];
      return Response.json({ address: addr, method: addr === PPLNS ? "pplns" : "pps" });
    }
    if (u.pathname === "/coins/pearl/miner") return new Response(pageFor(u.searchParams.get("address"), now));
    return new Response("bad", { status: 503 });
  };

  const run = async (at) => { now = at; setNow(at); await refreshPearlhashIOFees(env); };
  // Poll every 3 hours from fixture.start + 3600 to fixture.end + 3600 (well within 4.5h Page 1 overlap).
  for (let at = fixture.start + 3600; at <= fixture.end + 3600; at += 3 * 3600) await run(at);
  const [o] = (await readRealFees(env.DB, fixture.end + 3600)).filter((m) => m.pool === "Pearlhash.io");
  assert.ok(o);
  assert.deepEqual([o.scheme, o.start, o.end, o.sampleCount, o.activeDays, o.addresses],
    ["PPS", fixture.start, fixture.end, 5, 5, 2]);
  near((1 - o.netPRL / o.expectedPRL) * 100, 1, 1e-4);

  // Attaches to Pearlhash.io's PPS payout only; no address ever leaks into /v1/pool-fees.
  const row = { id: "https://pearlhash.io/", name: "Pearlhash.io", solo: false,
    payouts: [{ scheme: "PPS", fee: 1, solo: false }, { scheme: "PPLNS", fee: 1, solo: false }] };
  const attached = attachRealFees({ rows: [row] }, [o]).rows[0];
  near(attached.payouts[0].realFeePercent, 1, 1e-4);
  assert.equal(attached.payouts[1].realFeePercent, null);
  const reply = await call(env, "GET", "/v1/pool-fees");
  assert.ok(reply.body.measurements.some((m) => m.pool === "Pearlhash.io"));
  for (const a of [PPS1, PPS2, PPLNS]) assert.ok(!JSON.stringify(reply.body).includes(a));

  // Transient malformed /pool reply (no reward.methods) must NOT wipe stored samples.
  methods = null;
  await run(fixture.end + 2 * 3600);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", PEARLHASH_IO_SAMPLES_KEY).length, 1);

  // Explicit removal of PPS from reward.methods cleans up both samples and published fee.
  methods = ["pplns"];
  await run(fixture.end + 3 * 3600);
  assert.equal(env.DB.rows("SELECT k FROM kv WHERE k IN (?, ?)", PEARLHASH_IO_FEES_KEY, PEARLHASH_IO_SAMPLES_KEY).length, 0);
});
