import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { luckyPoint, mergeLuckyPoint, luckyMeasurement, refreshLuckyFees, LUCKY_FEES_KEY, LUCKY_SAMPLES_KEY } from "../src/luckypps.js";
import { expectedEarnings, readRealFees, attachRealFees, validMeasurement } from "../src/realfees.js";
import { makeEnv, call, setNow, restoreNow } from "./helpers.js";

const fixture = JSON.parse(readFileSync(new URL("../../Tests/Fixtures/real_fee_samples.json", import.meta.url), "utf8"));
const points = fixture.points.filter((p, i, all) => !i || p.ts > all[i - 1].ts);
const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
const DAY = 86400, HOUR = 3600, BOOKING = 1800, UNIT = 2 ** 32;
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

/// A reply in the shape of 2026-12-27: totals as strings, times in ms, one booking each half hour while mining.
const reply = ({ work, prl, last, booked = [], rate = 0 }) => ({
  stats: { hashes: String(Math.round(work / UNIT)), paid: String(Math.floor(prl * 1e8 * .9)), unlocked: 0,
    locked: Math.round(prl * 1e8) - Math.floor(prl * 1e8 * .9), lastShare: String(Math.round(last * 1000)),
    hashrate: rate, hashrateAvg: { "1h": rate } },
  rewards: booked.map((s) => ({ height: null, hash: null, timestamp: s * 1000 + 44, minerReward: 1 })),
});

test("luckyPoint: work since the last booking is taken off, and the point stands at that booking", () => {
  const t = 20000 * DAY + 300, rate = 5e15, work = 1e21;
  const p = luckyPoint(reply({ work, prl: 100, last: t - 2, booked: [t - 300, t - 2100], rate }), t);
  assert.equal(p.point[0], t - 300); near(p.point[1] / (work - rate * 300), 1, 1e-6); near(p.point[2], 100); near(p.last, t - 2);
  // Stopped before the last booking: everything is credited, and the point is now.
  const idle = luckyPoint(reply({ work, prl: 100, last: t - 7200, booked: [t - 6300] }), t);
  assert.equal(idle.point[0], t); near(idle.point[1] / work, 1, 1e-9);
  // Back after hours away and not booked yet: only the last hour's work can be open.
  const back = luckyPoint(reply({ work, prl: 100, last: t - 2, booked: [t - 40000], rate: 1e15 }), t);
  assert.equal(back.point[0], t - HOUR); near(back.point[1] / (work - 1e15 * HOUR), 1, 1e-6);
  // Opened minutes ago, nothing booked: nothing credited, no work counted.
  assert.deepEqual(luckyPoint(reply({ work: 1e15 * 600, prl: 0, last: t - 2, rate: 1e15 * 600 / HOUR }), t).point.slice(1), [0, 0]);
  for (const bad of [null, {}, { error: "not found" }, { stats: {} }, { stats: { ...reply({ work, prl: 1, last: t }).stats, paid: "x" } }])
    assert.equal(luckyPoint(bad, t), null);
});

test("mergeLuckyPoint: totals only grow, and eight days are kept", () => {
  const t = 20000 * DAY, a = [t - 7200, 10, 1], b = [t - 3600, 20, 2];
  assert.deepEqual(mergeLuckyPoint([a], b, t), [a, b]);
  assert.deepEqual(mergeLuckyPoint([a, b], [t - 3600, 25, 2.5], t), [a, b]); // the same booking read again
  assert.deepEqual(mergeLuckyPoint([a, b], [t, 30, 1.5], t), [a, b]); // credited fell: a payout caught half way
  assert.deepEqual(mergeLuckyPoint([a, b], [t, 5, 3], t), [a, b]);
  assert.deepEqual(mergeLuckyPoint([[t - 8 * DAY - 1, 1, 0], a], b, t), [a, b]);
  assert.deepEqual(mergeLuckyPoint(null, b, t), [b]);
});

test("luckyMeasurement: a rig that comes and goes measures the same, and a missed read costs nothing", () => {
  const RATE = 1e-17, flat = ({ start, end, hashrate }) => hashrate * (end - start) * RATE;
  const end = 200 * DAY, t = end + 600;
  // `on(s)` says whether the rig mines in the hour from s; hours in `missed` were not read.
  const account = (from, on, fee, missed = () => false) => {
    const out = []; let work = 0;
    for (let s = from; s <= end; s += HOUR) {
      if (!missed(s)) out.push([s, work, work * RATE * (1 - fee)]);
      if (on(s)) work += 3e15 * HOUR;
    }
    return { points: out };
  };
  const nights = (s) => s / HOUR % 24 < 9;
  const o = luckyMeasurement([account(end - 5 * DAY, nights, .01)], flat, t);
  assert.deepEqual([o.pool, o.scheme, o.start, o.end, o.sampleCount, o.activeDays, o.addresses], ["Lucky Pool", "PPS", end - 5 * DAY, end, 5, 5, 1]);
  near((1 - o.netPRL / o.expectedPRL) * 100, 1); assert.ok(validMeasurement(o, t));
  // Hours missed in the middle of the window, and the hour at its very start.
  const gaps = luckyMeasurement([account(end - 5 * DAY, nights, .01, (s) => s === end - 5 * DAY || s > end - 3 * DAY && s < end - 2 * DAY)], flat, t);
  assert.equal(gaps.sampleCount, 5); near((1 - gaps.netPRL / gaps.expectedPRL) * 100, 1);
  // Two days are the least, and an account that does not reach both ends is left out.
  assert.equal(luckyMeasurement([account(end - 2 * DAY, nights, .01)], flat, t).sampleCount, 2);
  assert.throws(() => luckyMeasurement([account(end - DAY, nights, .01)], flat, t), /no_complete_window/);
  assert.equal(luckyMeasurement([account(end - 5 * DAY, nights, .01), account(end - DAY, nights, .5)], flat, t).addresses, 1);
  // An idle account measures nothing; a day without work is not an active day.
  assert.throws(() => luckyMeasurement([account(end - 5 * DAY, () => false, .01)], flat, t), /no_complete_window/);
  assert.equal(luckyMeasurement([account(end - 5 * DAY, (s) => s < end - 3 * DAY, .01)], flat, t).activeDays, 2);
  // Points older than our network samples: the window they are in is not measured, a later one is.
  const covered = (i) => { if (i.start < end - 3 * DAY) throw new Error("chain_coverage"); return flat(i); };
  assert.equal(luckyMeasurement([account(end - 5 * DAY, nights, .01)], covered, t).sampleCount, 3);
  // Before today's first read, yesterday's window still stands; nothing older does.
  assert.equal(luckyMeasurement([account(end - 5 * DAY, nights, .01)], flat, t + DAY).end, end);
  assert.throws(() => luckyMeasurement([account(end - 5 * DAY, nights, .01)], flat, t + 2 * DAY), /no_complete_window/);
});

test("refreshLuckyFees: finds PPS accounts from the payouts, reads them hourly, and publishes no address", async () => {
  const env = makeEnv();
  for (const p of points) env.DB.raw.prepare("INSERT OR REPLACE INTO network_samples (height, ts, difficulty, sampled_at) VALUES (?,?,?,?)").run(p.height, p.ts, p.difficulty, p.ts);
  const a = (n) => `prl1p${String(n).repeat(58)}`, [BIG, SMALL, STOPS, LATER, PROP, SOLO, POOL] = [2, 3, 4, 5, 6, 7, 8].map(a);
  const PPS_TX = "a".repeat(64), PROP_TX = "b".repeat(64);
  const from = points[0].ts, stop = from + DAY;
  let now = from, down = false, dip = false; const asked = [];
  // An account's totals at s: credited to the last half hour at 1% under the chain, 2 PH/s while it mines.
  const rates = { [BIG]: 4e15, [SMALL]: 1e15, [STOPS]: 2e15, [LATER]: 3e15 };
  const sum = (addr, s) => {
    const until = addr === STOPS ? Math.min(s, stop) : s;
    return until <= from ? 0 : expectedEarnings(points, { start: from, end: until, hashrate: rates[addr] }) * .99;
  };
  const tx = (outs) => ({ vin: [{ addresses: [POOL] }], vout: [{ addresses: [POOL], value: "99999999999" }, ...outs.map(([addr, v]) => ({ addresses: [addr], value: String(v) }))] });
  globalThis.fetch = async (url) => {
    const u = new URL(url); asked.push(u);
    if (down) return new Response("busy", { status: 429 });
    if (u.pathname === "/api/stats") return Response.json({ payments: [
      { timestamp: String(now * 1000), txHash: PROP_TX, payees: 899, amount: "1" }, { timestamp: String(now * 1000 + 5), txHash: PPS_TX, payees: 5, amount: "1" }] });
    if (u.pathname.endsWith(PPS_TX)) return Response.json(tx(now < stop + 13 * HOUR ? [[BIG, 9e9], [STOPS, 5e9], [SOLO, 4e9], [SMALL, 2e9]] : [[BIG, 9e9], [LATER, 5e9], [SMALL, 2e9]]));
    if (u.pathname.endsWith(PROP_TX)) return Response.json(tx([[PROP, 9e9]]));
    const login = u.searchParams.get("address"), addr = login?.slice(4);
    assert.ok(login?.startsWith("pps:"));
    if (!rates[addr]) return Response.json({ error: "not found" }, { status: 404 });
    const until = addr === STOPS ? Math.min(now, stop) : now, booked = Math.floor(until / BOOKING) * BOOKING;
    return Response.json(reply({ work: rates[addr] * (until - from), prl: sum(addr, addr === STOPS && now >= stop + BOOKING ? stop : booked) * (dip ? .5 : 1),
      last: until - 1, booked: [addr === STOPS && now >= stop + BOOKING ? stop + BOOKING : booked], rate: until < now ? 0 : rates[addr] }));
  };
  const run = async (at) => { now = at; setNow(at); await refreshLuckyFees(env); };
  const kept = () => JSON.parse(env.DB.one("SELECT v FROM kv WHERE k=?", LUCKY_SAMPLES_KEY)?.v ?? "null");
  const first = Math.ceil(from / HOUR) * HOUR + HOUR + 700;

  await run(first);
  assert.deepEqual(kept().samples.map((s) => s.addr), [BIG, STOPS]); // four tried, from both payouts in turn, largest first
  assert.deepEqual(kept().skip.map((x) => x[0]), [PROP, SOLO]);
  await run(first + 60);
  assert.equal(kept().samples[0].points.length, 1); // hourly
  // From then on five minutes past the hour, wherever in the hour the first run fell.
  const second = first - 700 + HOUR + 300;
  await run(second - 60); assert.equal(kept().samples[0].points.length, 1);
  await run(second);
  assert.deepEqual(kept().samples.map((s) => s.addr), [BIG, STOPS, SMALL]);
  assert.equal(kept().samples[0].points.length, 2);
  assert.equal(kept().samples[0].points[1][0], second - 300); // stands at the booking on the hour
  // A read that catches a payout half way is left out; a pool that does not answer keeps everything, asked again in five minutes.
  dip = true; await run(second + HOUR); dip = false;
  assert.equal(kept().samples[0].points.length, 2);
  down = true; await run(second + 2 * HOUR); down = false;
  assert.equal(kept().samples.length, 3);
  await run(second + 2 * HOUR + 299); assert.equal(kept().samples[0].points.length, 2);
  await run(second + 2 * HOUR + 300); assert.equal(kept().samples[0].points.length, 3);

  const end = Math.floor(points.at(-1).ts / DAY) * DAY;
  for (let at = second + 3 * HOUR; at <= end + 300; at += HOUR) await run(at);
  // The one that stopped was replaced once twelve hours had passed.
  assert.deepEqual(kept().samples.map((s) => s.addr), [BIG, SMALL, LATER]);
  const [o] = (await readRealFees(env.DB, now)).filter((m) => m.pool === "Lucky Pool");
  assert.ok(o); assert.equal(o.end, end); assert.equal(o.scheme, "PPS"); assert.ok(o.sampleCount >= 2 && o.addresses >= 2);
  near((1 - o.netPRL / o.expectedPRL) * 100, 1, .02);

  // Its PPS payout only, and no address in public JSON.
  const row = { id: "https://pearl.luckypool.io/", name: "Lucky Pool", solo: false,
    payouts: [{ scheme: "PROP", fee: 1, solo: false }, { scheme: "PPS", fee: 1, solo: false }] };
  const attached = attachRealFees({ rows: [row] }, [o]).rows[0];
  assert.equal(attached.payouts[0].realFeePercent, null); near(attached.payouts[1].realFeePercent, 1, .02);
  const body = JSON.stringify((await call(env, "GET", "/v1/pool-fees")).body);
  assert.ok(body.includes('"Lucky Pool"')); assert.ok(!/prl1/.test(body));

  // Nothing answers for two days: the figure goes once it is history, the accounts' points stay.
  down = true; asked.length = 0;
  await run(end + HOUR + 300); assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", LUCKY_FEES_KEY).length, 1);
  await run(end + 2 * DAY + 300); assert.equal(env.DB.rows("SELECT k FROM kv WHERE k=?", LUCKY_FEES_KEY).length, 0);
});
