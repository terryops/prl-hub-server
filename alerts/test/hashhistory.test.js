import { test } from "node:test";
import assert from "node:assert/strict";
import { addHashSamples, hashTrend, validHashHistory, recordHashrates, recentHashrate, readHashHistory, HASH_HISTORY_KEY } from "../src/hashhistory.js";
import { makeEnv, T0 } from "./helpers.js";

const HOUR = 3600, H0 = Math.floor(T0 / HOUR) * HOUR;
const row = (id, hashrate) => ({ id, hashrate });

test("hash history: readings within an hour average into it; the next hour starts a point", () => {
  let h = addHashSamples(null, [row("a", 10), row("b", 5)], H0 + 60);
  h = addHashSamples(h, [row("a", 20), row("b", null)], H0 + 360);
  h = addHashSamples(h, [row("a", 30)], H0 + HOUR + 10);
  assert.deepEqual(h, { v: 1, pools: { a: [[H0, 15, 2], [H0 + HOUR, 30, 1]], b: [[H0, 5, 1]] } });
  assert.ok(validHashHistory(h));
  // Rows without an id or with a reading that isn't one add nothing; a zero is a reading.
  const z = addHashSamples(null, [row("", 1), row(null, 1), row("c", -1), row("d", NaN), row("e", "7"), row("f", 0)], H0);
  assert.deepEqual(z.pools, { f: [[H0, 0, 1]] });
});

test("hash history: eight days are kept, a pool no longer listed keeps its hours until then", () => {
  let h = addHashSamples(null, [row("a", 1), row("gone", 2)], H0);
  h = addHashSamples(h, [row("a", 3)], H0 + 8 * 86400 - HOUR);
  assert.deepEqual(Object.keys(h.pools).sort(), ["a", "gone"]);
  h = addHashSamples(h, [row("a", 4)], H0 + 8 * 86400);
  assert.deepEqual(h.pools, { a: [[H0 + 8 * 86400 - HOUR, 3, 1], [H0 + 8 * 86400, 4, 1]] });
  // A store that isn't one starts again rather than carrying bad points.
  for (const bad of [{ v: 2, pools: {} }, { v: 1, pools: { a: [[H0 + 1, 1, 1]] } }, { v: 1, pools: { a: [[H0, 1, 0]] } },
    { v: 1, pools: { a: [[H0, 1, 1], [H0, 2, 1]] } }, { v: 1, pools: [] }, "x"])
    assert.deepEqual(addHashSamples(bad, [row("b", 1)], H0).pools, { b: [[H0, 1, 1]] }, JSON.stringify(bad));
});

test("hash history: the trend is the last 7 days at mid-hour; the average needs a day of whole hours", () => {
  let h = null;
  // Hours 0–46 read 1000, the rest 10: the last 168 whole hours before hour 215 begin at hour 47.
  for (let i = 0; i < 9 * 24; i++) h = addHashSamples(h, [row("a", i < 47 ? 1000 : 10)], H0 + i * HOUR);
  const t = H0 + (9 * 24 - 1) * HOUR + 1200, now = Math.floor(t / HOUR) * HOUR;
  const { history, averageHashrate7d } = hashTrend(h, "a", t);
  // Eight days kept, seven shown: the 168 hours before this one and this one so far.
  assert.equal(history.length, 169);
  assert.deepEqual(history.at(-1), { ts: now + HOUR / 2, hashrate: 10 });
  assert.equal(history[0].ts, now - 7 * 86400 + HOUR / 2);
  assert.equal(averageHashrate7d, 10);
  // 23 whole hours: no average; 24: one.
  let young = null;
  for (let i = 0; i < 24; i++) young = addHashSamples(young, [row("n", i + 1)], H0 + i * HOUR);
  assert.equal(hashTrend(young, "n", H0 + 23 * HOUR + 5).averageHashrate7d, null);
  assert.equal(hashTrend(young, "n", H0 + 24 * HOUR).averageHashrate7d, 12.5);
  assert.deepEqual(hashTrend(young, "unknown", H0), { history: [], averageHashrate7d: null });
  assert.deepEqual(hashTrend(null, "n", H0), { history: [], averageHashrate7d: null });
});

test("hash history: recorded in D1 per snapshot; an unreadable D1 writes nothing, a bad record starts again", async () => {
  const env = makeEnv();
  const first = await recordHashrates(env.DB, [row("a", 2)], H0);
  await recordHashrates(env.DB, [row("a", 4)], H0 + 300);
  assert.deepEqual(JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k = '${HASH_HISTORY_KEY}'`).v), { v: 1, pools: { a: [[H0, 3, 2]] } });
  assert.deepEqual(first, { v: 1, pools: { a: [[H0, 2, 1]] } });
  await env.DB.prepare("UPDATE kv SET v = 'not json' WHERE k = ?").bind(HASH_HISTORY_KEY).run();
  assert.deepEqual(await recordHashrates(env.DB, [row("a", 5)], H0 + 600), { v: 1, pools: { a: [[H0, 5, 1]] } });
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1"); }, run: async () => { throw new Error("written"); } }) }) };
  assert.equal(await recordHashrates(broken, [row("a", 1)], H0), null);
});

test("hash history: a pool's latest hourly mean of the last two hours stands in for a failed read", async () => {
  const h = addHashSamples(addHashSamples(null, [row("a", 7)], H0 - HOUR), [row("a", 9), row("b", 3)], H0);
  assert.equal(recentHashrate(h, "a", H0 + 600), 9);
  assert.equal(recentHashrate(h, "a", H0 + 2 * HOUR - 1), 9);
  assert.equal(recentHashrate(h, "a", H0 + 2 * HOUR), null);
  assert.equal(recentHashrate(h, "c", H0), null);
  assert.equal(recentHashrate(null, "a", H0), null);
  const env = makeEnv();
  assert.deepEqual(await readHashHistory(env.DB), { stored: null });
  await recordHashrates(env.DB, [row("a", 1)], H0);
  assert.deepEqual(await readHashHistory(env.DB), { stored: { v: 1, pools: { a: [[H0, 1, 1]] } } });
  // A read handed in is used as it is: nothing read twice.
  assert.deepEqual(await recordHashrates(env.DB, [row("a", 3)], H0, { stored: null }), { v: 1, pools: { a: [[H0, 3, 1]] } });
});
