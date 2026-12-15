import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chainNetwork, poolChainBlocks, blocksBetween, countPoolBlocks, lifetimeOf, readDifficulty, recordPoolBlocks, POOL_BLOCKS_KEY } from "../src/chainstats.js";
import { learnOwners } from "../src/pplns.js";
import { listedBlocks } from "../src/overview.js";
import { makeEnv, setNow, restoreNow, T0 } from "./helpers.js";

afterEach(restoreNow);
const DAY = 86400, WORK = 2 ** 48;
const A = "prl1paaaa", B = "prl1pbbbb", C = "prl1pcccc";
/// A block every 300 s for `days` up to `tip` (height 2000 at the tip), paid in turn to A, B, A, C.
const node = (days = 2, tip = T0 - 60) => {
  const n = days * DAY / 300, blocks = [];
  for (let k = 0; k < n; k++) blocks.push([2000 - n + 1 + k, tip - (n - 1 - k) * 300, [0, 1, 0, 2][k % 4]]);
  return { v: 1, ts: tip + 30, tip: { height: 2000, time: tip }, from: blocks[0][1], miners: [A, B, C], blocks, stale: [] };
};

test("chain network: the tip's difficulty and coinbase, the node's 24h block time, the samples' 1/3/7-day means", () => {
  setNow(T0);
  const n = chainNetwork({ node: node(), tip: { difficulty: "62000000", txs: [{ value: "215900000000" }] }, samples: { now: 61e6, d1: 61.5e6, d3: 60e6, d7: null } }, T0);
  assert.deepEqual([n.source, n.ts, n.difficulty, n.blockTime, n.reward, n.difficulty24h, n.difficulty3d, n.difficulty7d],
    ["node", T0 - 30, 62e6, 300, 2159, 61.5e6, 60e6, null]);
  assert.equal(n.hashrate, 62e6 * WORK / 300);
  assert.equal(n.prlPerTHDay, 2159 * 86400 * 1e12 / (62e6 * WORK));
  // No tip block: the latest sample's difficulty, and no reward.
  const sampled = chainNetwork({ node: node(), tip: null, samples: { now: 61e6 } }, T0);
  assert.deepEqual([sampled.difficulty, sampled.reward, sampled.prlPerTHDay], [61e6, null, null]);
  // Less than a day of blocks, no blocks at all, no difficulty: nothing made up.
  assert.equal(chainNetwork({ node: { ...node(), from: T0 - DAY / 2 }, tip: { difficulty: 1 } }, T0), null);
  assert.equal(chainNetwork({ node: null, tip: { difficulty: 1 } }, T0), null);
  assert.equal(chainNetwork({ node: node(), tip: { difficulty: "x" }, samples: {} }, T0), null);
  // A list chainwatch stopped writing over half an hour ago is no network.
  assert.equal(chainNetwork({ node: node(2, T0 - 2000), tip: { difficulty: 1 } }, T0), null);
});

test("pool blocks: each pool's last 24h and latest block by its payout addresses; an unknown address counts for none", () => {
  setNow(T0);
  const owners = { [A]: "https://a.pool/", [C]: "https://c.pool/", prl1pidle: "https://idle.pool/" };
  const by = poolChainBlocks(node(), owners);
  assert.deepEqual(by.get("https://a.pool/"), { day: 144, last: T0 - 60 - 300 });
  assert.deepEqual(by.get("https://c.pool/"), { day: 72, last: T0 - 60 }); // the tip pays C (A, B, A, C …)
  assert.equal(by.has(B), false);
  // A known pool without a block in the node's days: none, not unknown.
  assert.deepEqual(by.get("https://idle.pool/"), { day: 0, last: null });
  assert.equal([...by.keys()].length, 3);
  // A stale list counts for no pool.
  assert.equal(poolChainBlocks(node(2, T0 - 2000), owners).size, 0);
  // A node reaching back less than a day: the latest blocks, no 24h count.
  assert.deepEqual(poolChainBlocks({ ...node(), from: T0 - 3600 }, owners).get("https://c.pool/").day, null);
  assert.equal(poolChainBlocks(null, owners).size, 0);
  // A key that isn't an address never matches.
  assert.equal(poolChainBlocks({ ...node(), miners: ["constructor", B, C] }, {}).size, 0);
  // Any window the list covers: written after its end, reaching back to its start.
  assert.equal(blocksBetween(node(), owners, "https://c.pool/", T0 - 60 - DAY, T0 - 60), 72);
  assert.equal(blocksBetween(node(), owners, "https://c.pool/", T0 - 60 - 1200, T0 - 60), 1);
  assert.equal(blocksBetween(node(), owners, "https://c.pool/", T0 - 3 * DAY, T0 - 60), null);
  assert.equal(blocksBetween(node(), owners, "https://c.pool/", T0 - DAY, T0), null);
});

test("lifetime counts: seeded once, then every block above the seed height and 6 deep is added to its owner", () => {
  const owners = { [A]: "a", [B]: "b" }, seed = { v: 1, height: 1990, counts: { a: 100, b: 5 }, seeded: ["a", "b"] };
  // Heights 1991–1994 are counted (tip 2000, 6 deep): A, C, A, B by the rotation (2000 − 575 + k).
  const next = countPoolBlocks(seed, node(), owners);
  assert.deepEqual(next, { v: 1, height: 1994, counts: { a: 102, b: 6 }, seeded: ["a", "b"] });
  assert.deepEqual(countPoolBlocks(next, node(), owners), next, "the same tip counts nothing twice");
  assert.deepEqual([lifetimeOf(next, "a"), lifetimeOf(next, "b"), lifetimeOf(next, "c")], [102, 6, null]);
  // Without a seed there is nothing to continue; a bad node read or empty owners changes nothing.
  assert.equal(countPoolBlocks(null, node(), owners), null);
  assert.equal(countPoolBlocks(seed, null, owners), seed);
  assert.equal(countPoolBlocks(seed, node(), {}), seed);
  // Missing intermediate height (1992) stops advancing before the gap instead of permanently skipping it.
  const gapped = { ...node(), blocks: node().blocks.filter((b) => b[0] !== 1992) };
  assert.deepEqual(countPoolBlocks(seed, gapped, owners), { v: 1, height: 1991, counts: { a: 101, b: 5 }, seeded: ["a", "b"] });
  // Node blocks trailing tip.height - CONFIRM advance only up to the highest block present.
  const short = { ...node(), blocks: node().blocks.filter((b) => b[0] <= 1992) };
  assert.deepEqual(countPoolBlocks(seed, short, owners), { v: 1, height: 1992, counts: { a: 101, b: 5 }, seeded: ["a", "b"] });
  assert.equal(lifetimeOf({ v: 1, height: 1, counts: { a: 1 }, seeded: [] }, "a"), null);
});

test("lifetime counts: recorded in D1; the difficulty's means come from the chain samples", async () => {
  setNow(T0);
  const env = makeEnv(), owners = { [A]: "a" };
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(POOL_BLOCKS_KEY, JSON.stringify({ v: 1, height: 1990, counts: { a: 1 }, seeded: ["a"] }), T0).run();
  assert.deepEqual((await recordPoolBlocks(env.DB, node(), owners)).counts, { a: 3 });
  assert.deepEqual(JSON.parse(env.DB.one(`SELECT v FROM kv WHERE k = '${POOL_BLOCKS_KEY}'`).v).counts, { a: 3 });
  for (const [h, ts, d] of [[1, T0 - 6 * DAY, 10], [2, T0 - 2 * DAY, 20], [3, T0 - 3600, 30], [4, T0 - 60, 40]])
    await env.DB.prepare("INSERT INTO network_samples (height, ts, difficulty, sampled_at) VALUES (?, ?, ?, ?)").bind(h, ts, d, T0).run();
  assert.deepEqual(await readDifficulty(env.DB, T0), { now: 40, d1: 35, d3: 30, d7: 25 });
});

test("owners: an address is learned from two of one pool's own blocks it pays, never from a SOLO or another pool's", () => {
  setNow(T0);
  const n = node(), at = (address) => n.blocks.filter((b) => n.miners[b[2]] === address).map((b) => b[0]);
  const [a1, a2] = at(A), [b1, b2] = at(B), [c1, c2] = at(C);
  // Pool x lists two of A's blocks and one of B's (a block it names wrongly, or a SOLO one): A is x's.
  assert.deepEqual(learnOwners({}, n, { x: [a1, a2, b1] }, T0), { [A]: "x" });
  // Once known, an address keeps its pool; one listed by two pools is no one's; one block is not enough.
  assert.deepEqual(learnOwners({ [A]: "kryptex" }, n, { x: [a1, a2] }, T0), { [A]: "kryptex" });
  assert.deepEqual(learnOwners({}, n, { x: [c1, c2], y: [c1] }, T0), {});
  assert.deepEqual(learnOwners({}, n, { x: [b1], y: [b2, b2] }, T0), {});
  // A stale node read or no lists: the owners as they were.
  assert.deepEqual(learnOwners({ [A]: "x" }, { ...n, ts: T0 - 3600 }, { y: [b1, b2] }, T0), { [A]: "x" });
  assert.deepEqual(learnOwners({ [A]: "x" }, n, null, T0), { [A]: "x" });
});

test("listed blocks: Peryn's, AlphaPool's and skypool's own heights, SOLO and lost blocks left out", () => {
  const listed = listedBlocks({
    peryn: { blocks: { recent: [{ height: 10, status: "pending" }, { height: 11, status: "orphaned" }, { height: 12, status: "rejected" }, { height: "13" }] } },
    alpha: { recentBlocks: [{ height: 20, is_solo: false }, { height: 21, is_solo: true }, { height: 22 }] },
    skyBlocks: { data: { items: [{ height: 30, status: "mature" }, { height: 31, status: "orphan" }, { height: 32, solo: true }] } },
  });
  assert.deepEqual(listed, { "https://peryn.ai/": [10], "https://pearl.alphapool.tech/": [20, 22], "https://pool.skypool.org/": [30] });
  assert.deepEqual(listedBlocks({}), { "https://peryn.ai/": [], "https://pearl.alphapool.tech/": [], "https://pool.skypool.org/": [] });
});
