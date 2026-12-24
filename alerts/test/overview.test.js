import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildOverview,
  ownPoolRows,
  listedBlocks,
  prlscanPools,
  prlscanFor,
  prlscanMismatches,
  f2poolStats,
  kryptexNetwork,
  LISTED_POOLS,
  DELISTED_READ,
  payoutComparison,
  sharedSnapshot,
  perynPool, perynBlocks24h,
  WORK,
} from "../src/overview.js";
import { hashTrend } from "../src/hashhistory.js";
import { delistedRow } from "../src/pools.js";
import { makeEnv, call, setNow, restoreNow, T0 } from "./helpers.js";
import worker from "../src/index.js";
const fixture = (n) =>
  readFileSync(new URL(`../../Tests/Fixtures/${n}`, import.meta.url), "utf8");
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  restoreNow();
  delete globalThis.caches;
});
const KRYPTEX_ADDRESS = "prl1puv0gqv4x0wd0ylwz086y3sqrg4a6umza9r08aecehjrmdqq7mctsmqaqsh";
/// Our node's blocks.json: a block every 200 s for two days up to T0 − 60, every other one Kryptex's.
const nodeReply = (t = T0) => {
  const blocks = [];
  for (let k = 0; k < 864; k++) blocks.push([1000 - 863 + k, t - 60 - (863 - k) * 200, k % 2 ? 0 : 1]);
  return { v: 1, ts: t - 30, tip: { height: 1000, time: t - 60 }, from: blocks[0][1], miners: [KRYPTEX_ADDRESS, "prl1pother"], blocks, stale: [] };
};
const near = (a, b) =>
  assert.ok(
    Math.abs(a - b) < Math.max(1e-8, Math.abs(b) * 1e-12),
    `${a} != ${b}`,
  );
test("PearlHash is delisted (2026-11-17): not listed, but read and built for the delisted view", () => {
  const rows = [{ name: "PearlHash", url: "https://pearlhash.xyz/", hashrate: 30, miners: 10, blocks: 70, fee: 1, scheme: "PROP" },
    { name: "Kryptex", url: "https://prl.kryptex.network/", hashrate: 40, blocks: 30, fee: 3, scheme: "PPS+" }];
  // overview() drops the row from every reply but the delisted view's (see "delisted view" below).
  assert.deepEqual(buildOverview(rows, { hashrate: 1000, reward: 1, prlPerTHDay: .02 }).map((p) => [p.name, p.scheme, p.fee]),
    [["Kryptex", "PPS+", 3], ["PearlHash", "PROP", 1]]);
  // Not under its name, nor its domain: Pearlhash.io (2026-12-10) is another pool, listed under a name the released
  // apps and pages don't read as PearlHash (they match the name without case, and pearlhash.xyz).
  assert.ok(!LISTED_POOLS.some((p) => delistedRow(p) || /pearlhash\.xyz/i.test(p.url) || p.name.toLowerCase() === "pearlhash"));
  assert.ok(LISTED_POOLS.some((p) => p.name === "Pearlhash.io" && p.url === "https://pearlhash.io/"));
  assert.deepEqual(DELISTED_READ.map((p) => [p.name, p.url, p.scheme, p.fee]), [["PearlHash", "https://pearlhash.xyz/", "PROP", 1]]);
});
test("own rows: every listed pool from its own reply — hashrate, miners, last block and the terms it states", () => {
  setNow(T0);
  const rows = Object.fromEntries(ownPoolRows({
    kryptex: { hashrate: 4.11e19, miners: 34347 },
    hero: { pool: { hashrate: 3964428679981700000, miners: 3704 } },
    lucky: { stats: { pool: { hashrate: 8369851879927674000, miners: 4173, lastBlockFound: "1795007370821" } } },
    fortune: { pool_stats: { rolling_stats: [{ hours: 0, hashrate: 0 }, { hours: 1, hashrate: 8959969002113317000 }] } },
    peryn: perynLive(),
    f2pool: fixture("f2pool_home_prl.html"),
    jetski: { pool_hashrate: 1.05879533780992e18, connected_addresses: 52, payout_type: "PPLNS", pool_fee_percentage: 1.0, last_pool_block: { time: 1795005595 } },
    sky: { data: { pool: { hashrate: "543314259045976637.00000000", miners: 138, lastBlockAt: "2026-11-17T18:48:26.266Z" } } },
    skyConfig: { data: { payoutScheme: "PPS", feeBps: 100 } },
    alpha: { feePercent: 1, payout_scheme: "PROP", pool: { hashrate: "390.35 PH/s", miners24h: 257, blocks24h: 1 },
      recentBlocks: [{ time: 1795004140, is_solo: false }, { time: 1795009999, is_solo: true }] },
    pearlhash: { hashrate: 13617280550548870000, hashrate_diff_5m: 49259.8, total_accounts: 29010, total_workers: 46805 },
    pearlhashIO: pearlhashIOLive(),
  }, T0).map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(rows), [...LISTED_POOLS, ...DELISTED_READ].map((p) => p.name));
  const pick = (r) => [r.hashrate, r.miners, r.blocks, r.lastBlockTime, r.scheme, r.fee, r.feeFromPoolAPI, r.source];
  assert.deepEqual(pick(rows.Kryptex), [4.11e19, 34347, null, null, "PPS+", 3, false, "pool"]);
  // HeroMiners' rebuilt API: plain H/s.
  assert.deepEqual(pick(rows.HeroMiners), [3964428679981700000, 3704, null, null, "PROP", 1, false, "pool"]);
  assert.deepEqual(pick(rows["Lucky Pool"]), [8369851879927674000, 4173, null, 1795007370.821, "PROP", 1, false, "pool"]);
  assert.equal(rows["Pearl Fortune"].hashrate, 8959969002113317000);
  assert.equal(rows.Peryn.hashrate, perynPool(perynLive()).hashrate);
  // F2Pool's home page (the next coin's 9.1 EH/s and its fee are not read); skypool's fee in basis points.
  assert.deepEqual(pick(rows.F2Pool), [3456.47e15, null, null, null, "PPS", 1, true, "pool"]);
  assert.deepEqual(pick(rows.Jetski), [1.05879533780992e18, 52, null, 1795005595, "PPLNS", 1, true, "pool"]);
  assert.deepEqual(pick(rows["skypool.org"]), [543314259045976637, 138, null, Date.parse("2026-11-17T18:48:26.266Z") / 1000, "PPS", 1, true, "pool"]);
  // AlphaPool's own terms say PROP (the explorer's table said PPLNS); its SOLO block is not its last.
  assert.deepEqual(pick(rows.AlphaPool), [390.35e15, 257, 1, 1795004140, "PROP", 1, true, "pool"]);
  assert.deepEqual(pick(rows["Pearlhash.io"]), [1958255189973239000, 822, 5, 1796895656, "PPLNS", 1, true, "pool"]);
  // PearlHash's /api/stats (2026-11-20): its displayed hashrate; its totals are all-time, not miners.
  assert.deepEqual(pick(rows.PearlHash), [13617280550548870000, null, null, null, "PROP", 1, false, "pool"]);
});
test("own rows: a pool whose read failed keeps its row and terms, with nothing it would have read", () => {
  const rows = ownPoolRows({}, T0), all = [...LISTED_POOLS, ...DELISTED_READ];
  assert.equal(rows.length, all.length);
  for (const [r, p] of rows.map((r, i) => [r, all[i]]))
    assert.deepEqual([r.name, r.url, r.hashrate, r.miners, r.blocks, r.lastBlockTime, r.fee, r.scheme, r.feeFromPoolAPI],
      [p.name, p.url, null, null, null, null, p.fee, p.scheme, false]);
  // Terms that aren't terms are left at the listed ones.
  const odd = Object.fromEntries(ownPoolRows({ skyConfig: { data: { payoutScheme: "PPS", feeBps: 50000 } }, sky: { data: { pool: { hashrate: "1" } } },
    jetski: { pool_hashrate: 1, payout_type: 7, pool_fee_percentage: 1 }, alpha: { pool: { hashrate: "fast" }, feePercent: -1, payout_scheme: "PPLNS" } }, T0)
    .map((r) => [r.name, [r.hashrate, r.scheme, r.fee, r.feeFromPoolAPI]]));
  assert.deepEqual([odd["skypool.org"], odd.Jetski, odd.AlphaPool], [[1, "PPS", 1, false], [1, "PPLNS", 1, false], [null, "PROP", 1, false]]);
});
test("F2Pool: its home page's PRL row, not another coin's; a page without one reads as nothing", () => {
  assert.deepEqual(f2poolStats(fixture("f2pool_home_prl.html")), { hashrate: 3456.47e15, scheme: "PPS", fee: 1 });
  assert.deepEqual(f2poolStats('<tr class="row-common row-prl x"><td class="td-hashrate">12.5<span class="unit">EH/s</span></td>' +
    'Payout</div><span class="code">PRL</span><span>PPLNS&nbsp;2.5%</span><tr class="row-common row-qtc"><span>PPS&nbsp;4%</span>'),
    { hashrate: 12.5e18, scheme: "PPLNS", fee: 2.5 });
  // The page in another language (live markup, 2026-11-18): the label before the payout is translated.
  const localized = (label) => '<div class="row-common row-prl " data-code="prl"><td class="td-hashrate">4033.93 <span class="unit">PH/s</span></td>' +
    `<div class="info-title">挖 PRL 按照 PPLNS 结算模式赠送 NOCK。</div><div class="info-title">${label}</div><div class="info-value"><div class="multi-payouts">` +
    '<div class="sub"> <span class="code">PRL</span> <span>PPS&nbsp;1%</span> </div> <div class="sub"> <span class="code">NOCK</span> <span>PPLNS&nbsp;1%</span> </div>' +
    '</div></div><div class="row-common row-qtc">';
  for (const label of ["费率", "費率", "Выплата", "Comisión", "Payout"])
    assert.deepEqual(f2poolStats(localized(label)), { hashrate: 4033.93e15, scheme: "PPS", fee: 1 }, label);
  assert.deepEqual(f2poolStats('<tr class="row-common row-prl"><td>maintenance</td><tr class="row-common row-qtc"><td class="td-hashrate">9.1<span>EH/s</span></td>'),
    { hashrate: null, scheme: null, fee: null });
  for (const bad of [null, "", "<html>blocked</html>", '<tr class="row-common row-prlx">']) assert.equal(f2poolStats(bad), null, String(bad));
});
test("real cost: public tariffs and block luck are never presented as settlement measurements", () => {
  for (const scheme of ["PPS", "PPS+", "FPPS", "PPLNS", "PROP", "SOLO", null])
    assert.equal(payoutComparison(scheme, 2, 100, 100, false, false).realFeePercent, null);
  assert.equal(payoutComparison("PPS", null, 100, 100, true, false).realFeePercent, null);
  assert.equal(payoutComparison("PPS", 2, 100, null, true, false).realFeePercent, null);
});
test("comparison: the chain's last block and lifetime count ride on the row; the pool's own last block counts too", () => {
  const row = (changes) => buildOverview([{ name: "Kryptex", url: "https://prl.kryptex.network/", hashrate: 300, fee: 2, blocks: 25, scheme: "PPS+", ...changes }],
    { hashrate: 1000, reward: 1, prlPerTHDay: .02 })[0];
  assert.deepEqual([row({ lastBlockTime: 1450, chainLastBlock: 1400, lifetimeBlocks: 60 })].map((r) => [r.hashrate, r.lastBlockTime, r.lifetimeBlocks]), [[300, 1450, 60]]);
  assert.equal(row({ lastBlockTime: null, chainLastBlock: 1400 }).lastBlockTime, 1400);
  assert.deepEqual([row({}).lastBlockTime, row({}).lifetimeBlocks], [null, null]);
  // The trend comes from our own hourly record, attached after the build.
  assert.deepEqual([row({}).history, row({}).averageHashrate7d], [[], null]);
});
test("comparison: a hashrate above the whole network is no reading; HeroMiners then takes its own API (2026-11-18)", () => {
  const net = { hashrate: 9.4e19, reward: 1, prlPerTHDay: .02 };
  const [row] = buildOverview([{ name: "HeroMiners", url: "https://pearl.herominers.com/", fee: 1, blocks: 13, scheme: "PROP", hashrate: 1.77e28 }], net,
    { hero: { pool: { hashrate: 3.9e18 } } });
  assert.equal(row.hashrate, 3.9e18);
  assert.equal(row.hashFromPoolAPI, true);
  const [other] = buildOverview([{ name: "Jetski", url: "https://pearl.jetskipool.ai/", fee: 1, blocks: 1, scheme: "PPLNS", hashrate: 1e21 }], net);
  assert.deepEqual([other.hashrate, other.share], [null, null]);
});
test("network without the explorer: Kryptex's own reply gives the network hashrate, block time and reward", () => {
  setNow(T0);
  const n = kryptexNetwork({ net_hashrate: 8.6e19, block_time: 194, block_reward: 2159 });
  assert.deepEqual([n.source, n.hashrate, n.blockTime, n.reward, n.ts], ["kryptex", 8.6e19, 194, 2159, T0]);
  near(n.difficulty, 8.6e19 * 194 / WORK);
  near(n.prlPerTHDay, 2159 * 86400 * 1e12 / (8.6e19 * 194));
  // With estimated_profit_day (live Kryptex API), derive exact difficulty & yield rather than stale block_time=194 (-12% error).
  const live = kryptexNetwork({ net_hashrate: 116907242901405600000, block_time: 194, block_reward: 2094.6580179, estimated_profit_day: 9.416424236018661e-15 });
  near(live.prlPerTHDay, 9.416424236018661e-3);
  assert.ok(live.difficulty > 68e6 && live.difficulty < 69e6, String(live.difficulty));
  assert.ok(live.blockTime > 160 && live.blockTime < 170, String(live.blockTime));
  assert.equal(kryptexNetwork({ net_hashrate: 8.6e19, block_time: 194 }).prlPerTHDay, null);
  for (const bad of [null, {}, { net_hashrate: 8.6e19 }, { block_time: 194 }, { net_hashrate: -1, block_time: 194 }]) assert.equal(kryptexNetwork(bad), null);
});
test("Fortune: two payout schemes share one hashrate and use the same daily work window", () => {
  const rows = buildOverview([{ name: "Pearl Fortune", url: "https://pearlfortune.org", hashrate: 3e15, blocks: 40, scheme: "PPS", fee: 5 }], null, {
    fortune: { pool_stats: { pool_fee_rate: .02, rolling_stats: [{ hours: 1, hashrate: 2e15 }, { hours: 24, hashrate: 1e15, total_coins: 80, expected_coins: 100, block_count: 25 }] } },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hashrate, 2e15);
  // No fee-rate reply: PPS keeps the fallback figure.
  assert.deepEqual(rows[0].payouts.map((p) => [p.scheme, p.fee, p.grossPerPH]), [["PPS", 4, 100], ["PPLNS", 2, 80]]);
  assert.equal(rows[0].payouts[0].realFeePercent, null);
  assert.equal(rows[0].payouts[1].realFeePercent, null);
  assert.equal(rows[0].blocksSample, 25);
  assert.ok(rows[0].payouts.every((p) => p.mergeBonus === undefined));
});
test("chain: our node's 24h count by the pool's addresses replaces the pool's own; SOLO and unknown keep theirs", () => {
  setNow(T0);
  const table = [
    { name: "Kryptex", url: "https://prl.kryptex.network/", hashrate: 4e19, fee: 3, blocks: 202, scheme: "PPS+", chainBlocks: 203 },
    { name: "k1pool.com", url: "https://k1pool.com/pool/pearl", hashrate: 1e16, fee: 1, blocks: 1, scheme: "PPLNS", chainBlocks: 0 },
    { name: "k1pool.com", url: "https://k1pool.com/pool/pearlsolo", hashrate: 1e16, fee: 1, blocks: 2, scheme: "SOLO", chainBlocks: 9 },
    { name: "Unlisted", url: "https://unlisted.example/", hashrate: 1e17, fee: 1, blocks: 3, scheme: "PPLNS", chainBlocks: null },
    { name: "Broken", url: "https://broken.example/", hashrate: 1e17, fee: 1, blocks: 7, scheme: "PPLNS", chainBlocks: -1 },
    { name: "F2Pool", url: "https://www.f2pool.com/", hashrate: 2e18, fee: 1, blocks: null, scheme: "PPLNS", chainBlocks: 15 },
    { name: "Jetski", url: "https://pearl.jetskipool.ai/", hashrate: 1e18, fee: 1, blocks: null, scheme: "PPLNS" },
  ];
  const network = { reward: 2000, hashrate: 8e19, prlPerTHDay: 0.02, ts: T0 };
  const by = (rows) => Object.fromEntries(rows.map((r) => [r.name, [r.blocksPerDay, r.blocksSample, r.sampleDays, r.blocksSource ?? null]]));
  const rows = buildOverview(table, network);
  assert.deepEqual(by(rows), {
    Kryptex: [203, 203, 1, "chain"],
    "k1pool.com": [0, 0, 1, "chain"],
    // A SOLO row's blocks pay its miners, not the pool's address.
    "k1pool.com SOLO": [2, 2, 1, null],
    // No count, or one that isn't one: the pool's own, or none.
    Unlisted: [3, 3, 1, null],
    Broken: [7, 7, 1, null],
    F2Pool: [15, 15, 1, "chain"],
    Jetski: [null, null, 1, null],
  });
  // The 24h yield follows the count it shows.
  near(rows.find((r) => r.name === "F2Pool").earningsPerPH, 15 * 2000 / (2e18 / 1e15));
});
test("chain: Pearl Fortune shows our node's count while its yield stays its own day's coins", () => {
  setNow(T0);
  const fortune = { pool_stats: { pool_fee_rate: .02, rolling_stats: [{ hours: 1, hashrate: 2e15 }, { hours: 24, hashrate: 1e15, total_coins: 80, expected_coins: 100, block_count: 25 }] } };
  const table = [{ name: "Pearl Fortune", url: "https://pearlfortune.org", hashrate: 3e15, blocks: 40, scheme: "PPS", fee: 5 }];
  const [own] = buildOverview(table, null, { fortune });
  const [scanned] = buildOverview([{ ...table[0], chainBlocks: 41 }], null, { fortune });
  assert.deepEqual([own.blocksPerDay, own.blocksSample, "blocksSource" in own], [25, 25, false]);
  assert.deepEqual([scanned.blocksPerDay, scanned.blocksSample, scanned.sampleDays, scanned.blocksSource], [41, 41, 1, "chain"]);
  assert.deepEqual(scanned.payouts.map((p) => [p.scheme, p.grossPerPH]), own.payouts.map((p) => [p.scheme, p.grossPerPH]));
});
test("Fortune: the PPS fee comes from its fee-rate API; nonsense keeps the fallback", () => {
  const ppsFee = (fortuneFees) => buildOverview([{ name: "Pearl Fortune", url: "https://pearlfortune.org", hashrate: 3e15, blocks: 40 }], null, {
    fortune: { pool_stats: { pool_fee_rate: .02, rolling_stats: [] } }, fortuneFees,
  })[0].payouts.map((p) => [p.scheme, p.fee]);
  assert.deepEqual(ppsFee({ pool_fee_rate: .02, pps_fee_rate: .04 }), [["PPS", 4], ["PPLNS", 2]]);
  assert.deepEqual(ppsFee({ pps_fee_rate: .035 }), [["PPS", 3.5], ["PPLNS", 2]]);
  assert.deepEqual(ppsFee({ pps_fee_rate: .05 }), [["PPS", 5], ["PPLNS", 2]]);
  for (const bad of [null, {}, { pps_fee_rate: null }, { pps_fee_rate: 1.5 }, { pps_fee_rate: -0.01 }, { pps_fee_rate: "x" }])
    assert.deepEqual(ppsFee(bad), [["PPS", 4], ["PPLNS", 2]], JSON.stringify(bad));
});
test("F2Pool: its NOCK merge-mining bonus rides on its payout as a label, yield and fee untouched", () => {
  const rows = buildOverview([
    { name: "F2Pool", url: "https://www.f2pool.com/", hashrate: 2e18, fee: 1, scheme: "PPS", blocks: 20 },
    { name: "F2Pool", url: "https://solo.f2pool.com/", hashrate: 1e17, fee: 1, scheme: "SOLO", blocks: 1 },
    { name: "another.test", url: "https://another.test/", hashrate: 1e16, blocks: 30, fee: 0 },
  ], { reward: 2000, hashrate: 1e19, prlPerTHDay: 0.02, ts: 1 });
  const f2 = rows.find((r) => r.name === "F2Pool");
  assert.deepEqual(f2.payouts.map((p) => [p.scheme, p.fee, p.mergeBonus]), [["PPS", 1, { coin: "NOCK", minPercent: 1, maxPercent: 2 }]]);
  assert.equal(f2.payouts[0].grossPerPH, 20);
  assert.ok(rows.filter((r) => r !== f2).every((r) => r.payouts.every((p) => p.mergeBonus === undefined)), JSON.stringify(rows.map((r) => [r.name, r.solo])));
});
test("comparison: HeroMiners bit shift, Kryptex authoritative PPS fee, low samples and SOLO excluded", () => {
  const network = { hashrate: 10e18, reward: 2000, prlPerTHDay: 0.02 };
  const base = (name, url, scheme = "PPLNS") => ({
    name,
    url,
    scheme,
    hashrate: 1e18,
    fee: 1,
    blocks: 40,
    miners: null,
  });
  const rows = buildOverview(
    [
      base("Kryptex", "https://prl.kryptex.network"),
      { ...base("HeroMiners", "https://pearl.herominers.com"), hashrate: null },
      base("Tiny", "https://tiny.test"),
      base("Solo", "https://solo.test", "SOLO"),
    ],
    network,
    {
      kryptex: { fee: 0.02, fee_type: "PPS+", miners: 9 },
      hero: { pool: { hashrate: 803000000 } },
    },
  );
  const k = rows.find((r) => r.name === "Kryptex");
  assert.equal(k.fee, 2);
  assert.equal(k.earningsPerPH, 20);
  assert.equal(k.trustworthy, false);
  assert.equal(k.feeFromPoolAPI, true);
  near(rows.find((r) => r.name === "HeroMiners").hashrate, 803000000 * 2 ** 32);
  // Since its 2026-11-18 rebuild HeroMiners reports plain H/s and no realHashrate.
  const rebuilt = buildOverview([{ ...base("HeroMiners", "https://pearl.herominers.com"), hashrate: null }], network,
    { hero: { pool: { hashrate: 3964428679981700000 } } })[0];
  near(rebuilt.hashrate, 3964428679981700000);
  assert.equal(rebuilt.hashFromPoolAPI, true);
  assert.equal(rows.find((r) => r.solo).trustworthy, false);
  const small = buildOverview(
    [{ ...base("Tiny", "https://tiny.test"), blocks: 2 }],
    network,
  )[0];
  assert.equal(small.trustworthy, false);
  near(small.earningsPerPH, 4);
  const zero = buildOverview(
    [{ ...base("Zero", "https://zero.test"), blocks: 0 }],
    network,
  )[0];
  assert.equal(zero.earningsPerPH, 0);
});
test("comparison: HeroMiners takes its scheme and fee from its own config; SOLO and bad values keep the table's", () => {
  const network = { hashrate: 10e18, reward: 2000, prlPerTHDay: 0.02 };
  const hero = (scheme = "PPLNS", extra = {}) => ({ name: "HeroMiners", url: "https://pearl.herominers.com", scheme,
    hashrate: 1e18, fee: 1, blocks: 40, miners: null, ...extra });
  const row = (config, input = hero()) => buildOverview([input], network, { hero: { config, pool: {} } })[0];
  const prop = row({ rewardScheme: "prop", fee: 0 });
  assert.equal(prop.scheme, "PROP"); assert.equal(prop.fee, 0); assert.equal(prop.feeFromPoolAPI, true);
  assert.deepEqual([prop.payouts[0].scheme, prop.payouts[0].fee], ["PROP", 0]);
  assert.equal(prop.pps, false);
  for (const config of [undefined, {}, { rewardScheme: "", fee: "x" }, { rewardScheme: 7, fee: -1 }, { fee: 101 }]) {
    const kept = row(config);
    assert.deepEqual([kept.scheme, kept.fee, kept.feeFromPoolAPI], ["PPLNS", 1, false]);
  }
  const solo = row({ rewardScheme: "prop", fee: 0 }, hero("SOLO", { url: "https://pearl.herominers.com/solo" }));
  assert.deepEqual([solo.scheme, solo.fee], ["SOLO", 1]);
});
test("comparison: Lucky Pool takes its payout and fee from its own config; SOLO and bad values keep the table's", () => {
  // Its /api/stats on 2026-11-02: config.paymentMode "prop", fee 1, while the pool table said PPLNS.
  const network = { hashrate: 10e18, reward: 2000, prlPerTHDay: 0.02 };
  const lucky = (scheme = "PPLNS", extra = {}) => ({ name: "Lucky Pool", url: "https://pearl.luckypool.io", scheme,
    hashrate: 1e18, fee: 2, blocks: 40, miners: null, ...extra });
  const row = (config, input = lucky()) => buildOverview([input], network, { lucky: { config, pool: {} } })[0];
  const prop = row({ paymentMode: "prop", fee: 1 });
  assert.deepEqual([prop.scheme, prop.fee, prop.feeFromPoolAPI, prop.pps], ["PROP", 1, true, false]);
  // PPS beside its PROP since 2026-12-24 (its site: "PROP / PPS" while paymentMode is "prop"), at the config's one fee.
  const terms = (r) => r.payouts.map((p) => [p.scheme, p.fee, p.grossPerPH === r.theoreticalEarningsPerPH]);
  assert.deepEqual(terms(prop), [["PPS", 1, true], ["PROP", 1, false]]);
  assert.deepEqual(terms(row({ paymentMode: "prop", fee: 1.5 })), [["PPS", 1.5, true], ["PROP", 1.5, false]]);
  assert.deepEqual(terms(row({ paymentMode: "prop" })), [["PPS", 2, true], ["PROP", 2, false]]);
  const alone = row({ paymentMode: "pps", fee: 1 }, lucky("PROP", { ppsFee: 1 }));
  assert.deepEqual([alone.scheme, alone.pps, terms(alone)], ["PPS", true, [["PPS", 1, true]]]);
  assert.deepEqual(terms(row({ paymentMode: "pplns", fee: 1 }, lucky("PROP", { ppsFee: 1 }))), [["PPLNS", 1, false]]);
  // Its reply failed: the listed terms, both schemes.
  const listed = buildOverview([ownPoolRows({}, T0).find((r) => r.name === "Lucky Pool")], network)[0];
  assert.deepEqual(listed.payouts.map((p) => [p.scheme, p.fee]), [["PPS", 1], ["PROP", 1]]);
  assert.deepEqual([row({ paymentMode: " PPLNS " }).scheme, row({ paymentMode: "pplns" }).fee], ["PPLNS", 2]);
  for (const config of [undefined, {}, { paymentMode: "", fee: "x" }, { paymentMode: 7, fee: -1 }, { paymentMode: "solo", fee: 101 }]) {
    const kept = row(config);
    assert.deepEqual([kept.scheme, kept.fee, kept.feeFromPoolAPI], ["PPLNS", 2, false]);
  }
  const solo = row({ paymentMode: "prop", fee: 1 }, lucky("SOLO", { url: "https://pearl.luckypool.io/solo" }));
  assert.deepEqual([solo.scheme, solo.fee, solo.payouts.length], ["SOLO", 2, 1]);
  // HeroMiners' config is not read for Lucky Pool, nor Lucky Pool's for HeroMiners.
  assert.equal(buildOverview([lucky()], network, { hero: { config: { rewardScheme: "prop", fee: 0 }, pool: {} } })[0].scheme, "PPLNS");
});
// pearlhash.io/api/v1/pearl/pool on 2026-12-10, as it answered.
const pearlhashIOLive = (o = {}) => ({ coin: "pearl", name: "Pearl", ticker: "PEARL", algorithm: "pearlhash",
  hashrate: { avg_5m: 1958255189973239000, avg_30m: 1880035170445192400, avg_3h: 1793906329571524900, avg_24h: 1145800500446041500 },
  accounts: 822, workers_online: 2802, reward: { methods: ["pps", "pplns"], pplns_fee: 1, pps_fee: 1 }, min_payout: "1.00000000",
  network: { difficulty: 8652889392.775032, block_reward: "2105.25183238", read_at: 1796916481 }, last_block_at: 1796895656,
  round: { effort: 1.8915307543011297 },
  blocks: { "24h": { waiting: 1, confirmed: 4, orphaned: 0, confirmed_reward: "8427.39405955", effort: 0.7106919566948374 },
    "7d": { waiting: 1, confirmed: 12, orphaned: 0, confirmed_reward: "25305.18745345", effort: 0.7985335396250316 },
    "30d": { waiting: 1, confirmed: 12, orphaned: 0, confirmed_reward: "25305.18745345", effort: 0.7985335396250316 } },
  as_of: 1796916523, ...o });
test("Pearlhash.io: its 5-minute hashrate, miners, last block and day's blocks; PPLNS the row's scheme with PPS beside it", () => {
  const row = (o) => ownPoolRows({ pearlhashIO: o }, T0).find((r) => r.name === "Pearlhash.io");
  const pick = (r) => [r.url, r.hashrate, r.miners, r.blocks, r.lastBlockTime, r.scheme, r.fee, r.ppsFee, r.feeFromPoolAPI];
  assert.deepEqual(pick(row(pearlhashIOLive())), ["https://pearlhash.io/", 1958255189973239000, 822, 5, 1796895656, "PPLNS", 1, 1, true]);
  // Its own fees, each for the scheme it names; one scheme only is that scheme alone.
  assert.deepEqual(pick(row(pearlhashIOLive({ reward: { methods: ["pps", "pplns"], pps_fee: 2, pplns_fee: 0.5 } }))).slice(5), ["PPLNS", 0.5, 2, true]);
  assert.deepEqual(pick(row(pearlhashIOLive({ reward: { methods: ["pps"], pps_fee: 1.5, pplns_fee: 1 } }))).slice(5), ["PPS", 1.5, null, true]);
  assert.deepEqual(pick(row(pearlhashIOLive({ reward: { methods: ["PPLNS"], pps_fee: 1, pplns_fee: 1 } }))).slice(5), ["PPLNS", 1, null, true]);
  // Terms that aren't terms, or no reply: the listed ones (PPLNS 1% with PPS 1% beside it).
  for (const o of [pearlhashIOLive({ reward: { methods: ["pps", "pplns"], pps_fee: 101, pplns_fee: -1 } }), pearlhashIOLive({ reward: null }), undefined])
    assert.deepEqual(pick(row(o)).slice(5), ["PPLNS", 1, 1, false]);
  assert.deepEqual(pick(row(pearlhashIOLive({ hashrate: { avg_5m: 0 }, accounts: -1, last_block_at: null, blocks: {} }))).slice(1, 5), [null, null, null, null]);
  // Its payouts: PPS at theory first, then PPLNS by its blocks, as Peryn's.
  const network = { hashrate: 96e18, reward: 2105, prlPerTHDay: 0.02, difficulty24h: 8.65e9 / 128 };
  const built = buildOverview(ownPoolRows({ pearlhashIO: pearlhashIOLive() }, T0).filter((r) => r.name === "Pearlhash.io"), network)[0];
  const theory = 2105 * 86400 * 1e15 / (network.difficulty24h * WORK);
  assert.deepEqual([built.name, built.scheme, built.fee, built.pps, built.blocksPerDay],
    ["Pearlhash.io", "PPLNS", 1, false, 5]);
  assert.deepEqual(built.payouts.map((p) => [p.scheme, p.fee, p.estimated, p.solo]), [["PPS", 1, true, false], ["PPLNS", 1, true, false]]);
  near(built.payouts[0].grossPerPH, theory);
  // The day's blocks over the day's hashrate (it was still climbing), not over the last five minutes'.
  near(built.payouts[1].grossPerPH, 5 * 2105 / (1145800500446041500 / 1e15));
  near(built.yieldRatio, built.payouts[1].grossPerPH / theory);
  const noDay = buildOverview(ownPoolRows({ pearlhashIO: pearlhashIOLive({ hashrate: { avg_5m: 2e18 } }) }, T0)
    .filter((r) => r.name === "Pearlhash.io"), network)[0];
  near(noDay.payouts[1].grossPerPH, 5 * 2105 / 2000);
  // A PPS row has no second PPS; a pool's own PPS fee beside PPLNS only rides with a shared scheme.
  const pps = buildOverview([{ name: "x", url: "https://x.example/", hashrate: 1e18, blocks: 1, fee: 1, scheme: "PPS", ppsFee: 1 }], network)[0];
  assert.deepEqual(pps.payouts.map((p) => p.scheme), ["PPS"]);
  assert.ok(!delistedRow(built));
});
// app.peryn.ai/api/pool/live on 2026-11-02, trimmed: no block found yet.
const perynLive = (pool = {}, blocks = {}) => ({
  network: "mainnet",
  pool: { hashrate: { macsPerSecond: 47454568246548616, windowSeconds: 600, unit: "H/s (pearld CalcWork)" },
    shareOfNetwork: 0.00058, feePct: 1, scheme: "PPLNS", activeWorkersLastHour: 142, minersLastHour: 35,
    luck30d: null, fpps: { active: true, feePct: 1 }, ...pool },
  networkStats: { difficulty: 51250567.95, height: 137075, hashrate: 82053867713851180000 },
  blocks: { found: 0, byStatus: { submitted: 0, pending: 0, mature: 0, orphaned: 0, rejected: 0 }, recent: [], ...blocks },
});
test("Peryn: its own API adds a row with PPS+ and PPLNS at its own fees; no block yet is 0, not unknown", () => {
  setNow(T0);
  const network = { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02, difficulty24h: 51e6 };
  const rows = buildOverview([{ name: "Kryptex", url: "https://prl.kryptex.network/", hashrate: 38e18, blocks: 230, fee: 3, scheme: "PPS+" }],
    network, { peryn: perynLive() });
  const pool = rows.find((r) => r.name === "Peryn");
  assert.equal(rows.length, 2);
  assert.deepEqual([pool.id, pool.url, pool.hashrate, pool.miners, pool.fee, pool.scheme, pool.pps, pool.solo],
    ["https://peryn.ai/", "https://peryn.ai/", 47454568246548616, 35, 1, "PPLNS", false, false]);
  near(pool.share, 47454568246548616 / 82e18);
  assert.deepEqual([pool.blocksPerDay, pool.blocksSample, pool.lifetimeBlocks, pool.lastBlockTime], [0, 0, 0, null]);
  assert.deepEqual([pool.source, pool.hashFromPoolAPI, pool.feeFromPoolAPI, pool.trustworthy], ["pool", true, true, false]);
  const theory = 2200 * 86400 * 1e15 / (51e6 * WORK);
  assert.deepEqual(pool.payouts.map((p) => [p.scheme, p.fee, p.estimated, p.solo]), [["PPS+", 1, true, false], ["PPLNS", 1, true, false]]);
  near(pool.payouts[0].grossPerPH, theory);
  assert.equal(pool.payouts[1].grossPerPH, 0);
  // Ranked by hashrate with the rest.
  assert.deepEqual(rows.map((r) => r.name), ["Kryptex", "Peryn"]);
});
test("Peryn: when its 10 listed blocks all fall inside the day, the older hours come from `hourly` (2026-11-09: 15, not 10)", () => {
  // app.peryn.ai/api/pool/live at 2026-11-09 14:36:54 UTC: the list reaches back to 18:42 yesterday.
  const t = Date.parse("2026-11-09T14:36:54Z") / 1000;
  const listed = ["13:05", "10:07", "06:29", "05:21", "00:25"].map((h) => `2026-11-09T${h}:00Z`)
    .concat(["23:58", "21:40", "20:31", "19:12", "18:42"].map((h) => `2026-11-08T${h}:00Z`));
  const recent = listed.map((foundAt, i) => ({ height: 140694 - i, foundAt, status: i < 2 ? "pending" : "mature" }));
  const perHour = [1, 3, 1, 0, 1, 2, 1, 1, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 1, 0]; // 14:00 yesterday … 14:00 today
  const start = Date.parse("2026-11-08T14:00:00Z");
  const hourly = perHour.map((blocks, i) => ({ hour: new Date(start + i * 3600_000).toISOString().replace(".000", ""), hashrate: 3e18, blocks }));
  // 10 listed + 15:00–17:59 yesterday (3 + 1 + 0); the 14:00 hour is mostly before the day began.
  assert.equal(perynBlocks24h({ recent }, hourly, t), 14);
  assert.equal(perynPool({ ...perynLive(), blocks: { found: 49, byStatus: { orphaned: 2 }, recent }, hourly }, t).blocks, 14);
  // An hour that held more blocks than the list shows of it: the unlisted ones count too.
  assert.equal(perynBlocks24h({ recent }, hourly.map((h, i) => i === 4 ? { ...h, blocks: 2 } : h), t), 15);
  // A list that reaches back a whole day is exact on its own; without hours, the listed day is all there is.
  assert.equal(perynBlocks24h({ recent: recent.slice(0, 3) }, hourly, Date.parse("2026-11-09T14:00:00Z") / 1000 + 86400), 0);
  assert.equal(perynBlocks24h({ recent }, undefined, t), 10);
  assert.equal(perynBlocks24h({ recent }, [{ hour: "bad", blocks: 9 }], t), 10);
});
test("Peryn: its listed blocks count by foundAt over 24h, orphaned and rejected left out", () => {
  setNow(T0);
  const at = (s) => new Date(s * 1000).toISOString();
  const o = perynLive({}, { found: 5, byStatus: { submitted: 0, pending: 2, mature: 1, orphaned: 1, rejected: 1 }, recent: [
    { height: 137100, foundAt: at(T0 - 600), status: "pending" },
    { height: 137090, foundAt: at(T0 - 3600), status: "orphaned" },
    { height: 137080, foundAt: at(T0 - 7200), status: "pending" },
    { height: 137000, foundAt: at(T0 - 2 * 86400), status: "mature" },
    { height: 136990, foundAt: at(T0 - 3 * 86400), status: "rejected" },
    { foundAt: "soon" }, { foundAt: at(T0 + 3600) }, null,
  ] });
  const p = perynPool(o);
  assert.deepEqual([p.blocks, p.lifetimeBlocks, p.lastBlockTime], [2, 3, T0 - 600]);
  const [row] = buildOverview([], { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02 }, { peryn: o });
  assert.deepEqual([row.blocksPerDay, row.lifetimeBlocks, row.lastBlockTime], [2, 3, T0 - 600]);
  near(row.payouts[1].grossPerPH, 2 * 2200 / (47454568246548616 / 1e15));
  // No list at all: a pool that says it found none has 0, anything else is unknown.
  assert.equal(perynPool(perynLive({}, { recent: undefined })).blocks, 0);
  assert.equal(perynPool(perynLive({}, { found: 4, recent: undefined })).blocks, null);
  assert.equal(perynPool(perynLive({}, { found: 1, byStatus: { orphaned: 2 } })).lifetimeBlocks, null);
  // Live Peryn sets `found = submitted + pending + mature` (already excluding orphans): never double-subtract orphans.
  assert.equal(perynPool(perynLive({}, { found: 869, byStatus: { submitted: 0, pending: 4, mature: 865, orphaned: 20, rejected: 0 } })).lifetimeBlocks, 869);
});
test("Peryn: terms it doesn't state are left out; a reply without a hashrate adds no row", () => {
  setNow(T0);
  // PPS+ switched off: PPLNS alone.
  assert.deepEqual(perynPool(perynLive({ fpps: { active: false, feePct: 1 } })).ppsFee, null);
  const [pplns] = buildOverview([], { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02 }, { peryn: perynLive({ fpps: null }) });
  assert.deepEqual(pplns.payouts.map((p) => [p.scheme, p.fee]), [["PPLNS", 1]]);
  // Only PPS+: a PPS row at that fee.
  const [pps] = buildOverview([], { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02 }, { peryn: perynLive({ scheme: null, feePct: 2, fpps: { active: true, feePct: 0.5 } }) });
  assert.deepEqual([pps.scheme, pps.fee, pps.pps, pps.payouts.length], ["PPS+", 0.5, true, 1]);
  // Nonsense fees are unknown, never 0.
  const odd = perynPool(perynLive({ feePct: -1, fpps: { active: true, feePct: "x" } }));
  assert.deepEqual([odd.fee, odd.ppsFee, odd.miners], [null, null, 35]);
  for (const o of [null, {}, "x", { pool: {} }, perynLive({ hashrate: { macsPerSecond: 0 } }), perynLive({ hashrate: 5e16 })])
    assert.deepEqual(buildOverview([], { hashrate: 82e18, reward: 2200 }, { peryn: o }), []);
});
test("Peryn: Founding Miner fees ride on its payouts — open with the closing day, then closed; fee, yield and other pools untouched", () => {
  setNow(T0);
  const network = { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02 };
  const rows = (perynLaunch) => buildOverview([{ name: "Lucky Pool", url: "https://pearl.luckypool.io/", hashrate: 6e18, blocks: 30, fee: 1, scheme: "PPLNS" }],
    network, { peryn: perynLive(), perynLaunch });
  const terms = (row) => row.find((r) => r.name === "Peryn").payouts.map((p) => [p.scheme, p.founding, p.foundingClosed]);
  const open = rows({ launch: { mining: "live", foundingRegistration: "open" } });
  const peryn = open.find((r) => r.name === "Peryn");
  assert.deepEqual(terms(open), [["PPS+", { fee: 0.5, closes: "2026-11-08" }, undefined], ["PPLNS", { fee: 0, afterFP8Months: 6, closes: "2026-11-08" }, undefined]]);
  assert.deepEqual(peryn.payouts.map((p) => p.fee), [1, 1]);
  assert.equal(peryn.fee, 1);
  assert.deepEqual(open.find((r) => r.name === "Lucky Pool").payouts.map((p) => [p.founding, p.foundingClosed]), [[undefined, undefined]]);
  // Closed (2.1.11 apps read `founding` as open sign-ups, so it is left out): registered addresses keep the terms.
  const closedTerms = [["PPS+", undefined, { fee: 0.5 }], ["PPLNS", undefined, { fee: 0, afterFP8Months: 6 }]];
  const closed = rows({ launch: { foundingRegistration: "closed" } });
  assert.deepEqual(terms(closed), closedTerms);
  assert.deepEqual(closed.find((r) => r.name === "Peryn").payouts.map((p) => p.grossPerPH), peryn.payouts.map((p) => p.grossPerPH));
  // Unknown before the closing day: no terms.
  for (const launch of [null, {}, { launch: null }, { launch: { foundingRegistration: true } }])
    assert.deepEqual(terms(rows(launch)), [["PPS+", undefined, undefined], ["PPLNS", undefined, undefined]]);
  // 8 Nov is the last day; from 9 Nov 00:00 UTC closed whatever its API says or whether it answers.
  setNow(Date.UTC(2026, 10, 8, 23, 59, 59) / 1000);
  assert.equal(terms(rows({ launch: { foundingRegistration: "open" } }))[0][1].closes, "2026-11-08");
  setNow(Date.UTC(2026, 10, 9) / 1000);
  for (const launch of [{ launch: { foundingRegistration: "open" } }, { launch: { foundingRegistration: "closed" } }, null])
    assert.deepEqual(terms(rows(launch)), closedTerms);
  setNow(T0);
  // Only the schemes it names: PPLNS alone when PPS+ is off.
  const pplns = buildOverview([], network, { peryn: perynLive({ fpps: null }), perynLaunch: { launch: { foundingRegistration: "open" } } })[0];
  assert.deepEqual(pplns.payouts.map((p) => [p.scheme, p.founding]), [["PPLNS", { fee: 0, afterFP8Months: 6, closes: "2026-11-08" }]]);
});
test("Peryn: its row is not doubled; its own API gives its hashrate and terms", () => {
  setNow(T0);
  const network = { hashrate: 82e18, reward: 2200, prlPerTHDay: 0.02 };
  // Its listed row keeps its 24h blocks and takes Peryn's own hashrate and terms.
  const listed = buildOverview([{ name: "Peryn", url: "https://peryn.ai", hashrate: 5e16, blocks: 1, fee: 0, scheme: "PROP", miners: 40 }],
    network, { peryn: perynLive() });
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].hashrate, listed[0].blocksPerDay, listed[0].miners, listed[0].source, listed[0].hashFromPoolAPI],
    [perynPool(perynLive()).hashrate, 1, 40, "pool", true]);
  assert.deepEqual(listed[0].payouts.map((p) => [p.scheme, p.fee]), [["PPS+", 1], ["PPLNS", 1]]);
  // Under any of its hosts it is the same pool.
  const other = buildOverview([{ name: "Peryn", url: "https://pool.peryn.ai/", hashrate: 4e16, blocks: 0, fee: 1, scheme: "PPLNS" }],
    network, { peryn: perynLive() });
  assert.deepEqual(other.map((r) => [r.name, r.source]), [["Peryn", "pool"]]);
  // Without its own API, nothing is made up.
  assert.deepEqual(buildOverview([], network, {}), []);
});
// F2Pool's home page as it lists PRL (trimmed): the row, the next coin's row.
const f2poolHome = (ph = "3456.47") => `<tr class="row-common row-prl  " data-code="prl"><td class="td-hashrate">\n${ph}<span\nclass="unit unit-right">PH/s</span></td>` +
  '<div class="info-title">Payout</div><div class="info-value"><div class="multi-payouts"><div class="sub"><span class="code">PRL</span>' +
  '<span>PPS&nbsp;1%</span></div><div class="sub"><span class="code">NOCK</span><span>PPLNS&nbsp;1%</span></div></div></div>' +
  '<tr class="row-common row-qtc " data-code="qtc"><td class="td-hashrate">9.1<span class="unit">EH/s</span></td><span>PPS&nbsp;4%</span>';
const POOL_REPLIES = {
  "https://pool.kryptex.com/prl/api/v1/pool/stats": { hashrate: 4e19, miners: 34000, fee: 0.02, fee_type: "PPS+", net_hashrate: 9e19, block_time: 200, block_reward: 2000 },
  "https://pearl.herominers.com/api/stats": { pool: { hashrate: 3.9e18, miners: 3700 }, config: { rewardScheme: "prop", fee: 1 } },
  "https://pearl.luckypool.io/api/stats": { config: { paymentMode: "prop", fee: 1 }, stats: { pool: { hashrate: 8e18, miners: 4100, lastBlockFound: "1790000000000" } }, pool: { blocks: [] } },
  "https://pearlfortune.org/api/v1/stats/pool-fee-rate": { data: { chain: "pearl", pool_fee_rate: 0.02, pps_fee_rate: 0.035 } },
  "https://pearlfortune.org/api/v1/summary": { data: { pool_stats: { pool_fee_rate: 0.02, rolling_stats: [{ hours: 1, hashrate: 9e18 },
    { hours: 24, hashrate: 8.5e18, total_coins: 85000, expected_coins: 90000, block_count: 40 }] } } },
  "https://peryn.ai/api/live": { launch: { mining: "live", foundingRegistration: "open" } },
  "https://pearl.jetskipool.ai/api/stats": { pool_hashrate: 1.1e18, connected_addresses: 52, payout_type: "PPLNS", pool_fee_percentage: 1, last_pool_block: { time: 1790000100 }, recent_blocks_found: [] },
  "https://api.main.skypool.xyz/v1/prl/overview": { data: { pool: { hashrate: "543314259045976637.00000000", miners: 138, lastBlockAt: "2026-11-17T18:48:26.266Z" } } },
  "https://api.main.skypool.xyz/v1/prl/config": { data: { payoutScheme: "PPS", feeBps: 100 } },
  "https://pearl.alphapool.tech/api/stats": { feePercent: 1, payout_scheme: "PROP", pool: { hashrate: "390.35 PH/s", miners24h: 257, blocks24h: 1 }, recentBlocks: [{ time: 1790000200, is_solo: false }] },
  "https://pearlhash.xyz/api/stats": { hashrate: 1.36e19, hashrate_diff_5m: 49259.8, total_accounts: 29010, total_workers: 46805 },
  "https://pearlhash.io/api/v1/pearl/pool": pearlhashIOLive(),
  "https://pearlhash.io/api/v1/pearl/blocks?limit=100": { blocks: [], next: null },
};
const mock = (env, { fail = false, fallback = false } = {}) => {
  const urls = [];
  urls.headers = {};
  globalThis.fetch = async (url, init) => {
    url = String(url);
    urls.push(url);
    urls.headers[url] = init?.headers;
    if (fail || (fallback && url.includes("node.pearlhub.net")))
      return new Response("down", { status: 503 });
    if (url === "https://node.pearlhub.net/chain/blocks.json") return Response.json(nodeReply());
    if (url === "https://node.pearlhub.net/api/v2/block/1000") return Response.json({ height: 1000, difficulty: "62000000", txs: [{ value: "215900000000" }] });
    if (url === "https://www.f2pool.com/") return new Response(f2poolHome());
    if (Object.hasOwn(POOL_REPLIES, url)) return Response.json(POOL_REPLIES[url]);
    if (url === "https://app.peryn.ai/api/pool/live") return Response.json(perynLive());
    if (url === "https://api.prlscan.com/v1/pools") return Response.json(prlscanReply([
      { website_url: "https://pool.kryptex.com/prl", address: KRYPTEX_ADDRESS, blocks_24h: 216, last_block_at: new Date((T0 - 60) * 1000).toISOString() },
      { website_url: "https://www.f2pool.com/#prl", address: "prl1pf2", blocks_24h: 20 }]));
    return Response.json({});
  };
  return urls;
};
const prlscanReply = (items, age = 60) => ({ updated_at: new Date((T0 - age) * 1000).toISOString(), items });
test("overview API: public no-store, capped budgets, full comparison and no personal identity", async () => {
  setNow(T0);
  const env = makeEnv(),
    urls = mock(env);
  const r = await call(env, "GET", "/v1/pools");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-store");
  // Every listed pool, from its own reply; nothing from miningpoolstats or the explorer's table.
  assert.deepEqual(r.body.rows.map((row) => row.name).sort(), LISTED_POOLS.map((p) => p.name).sort());
  assert.ok(r.body.rows.every((row) => row.hashrate > 0 && row.source === "pool"), JSON.stringify(r.body.rows.map((row) => [row.name, row.hashrate])));
  assert.equal(r.body.source, "lordofpearls");
  // Seventeen reads for the table (our node's blocks, ten pools, Pearl Fortune's fee rate, Peryn's launch state,
  // skypool's terms and blocks, prlscan's counts, delisted PearlHash's stats), the tip block from our Blockbook, then
  // the newest blocks of each pool whose luck is taken out of Real Cost. Our node's blocks and HeroMiners', Lucky
  // Pool's, Jetski's and PearlHash's come from the table's own reads, not a second fetch. Nothing from
  // miningpoolstats or the explorer.
  assert.equal(urls.length, 20);
  assert.ok(!urls.some((u) => /miningpoolstats|lordofpearls/.test(u)), urls.join(" "));
  for (const u of ["https://node.pearlhub.net/chain/blocks.json", "https://pearlfortune.org/api/v1/stats/pool-fee-rate", "https://app.peryn.ai/api/pool/live",
    "https://peryn.ai/api/live", "https://www.f2pool.com/", "https://api.main.skypool.xyz/v1/prl/config",
    "https://api.main.skypool.xyz/v1/prl/blocks?limit=10", "https://api.prlscan.com/v1/pools", "https://pearlhash.xyz/api/stats",
    "https://pearlhash.io/api/v1/pearl/pool"]) assert.ok(urls.slice(0, 17).includes(u), u);
  for (const u of ["https://pearl.luckypool.io/api/stats", "https://pearl.jetskipool.ai/api/stats", "https://pearl.herominers.com/api/stats",
    "https://node.pearlhub.net/chain/blocks.json", "https://api.prlscan.com/v1/pools"]) assert.equal(urls.filter((x) => x === u).length, 1, u);
  assert.deepEqual(urls.slice(17), ["https://node.pearlhub.net/api/v2/block/1000", "https://pearlfortune.org/api/v1/blocks?page=1",
    "https://pearlhash.io/api/v1/pearl/blocks?limit=100"]);
  // The network from our node: the tip's difficulty and coinbase, 432 blocks in its last 24 hours.
  const n = r.body.network;
  assert.deepEqual([n.source, n.difficulty, n.reward, n.blockTime, n.ts], ["node", 62000000, 2159, 200, T0 - 30]);
  near(n.hashrate, 62000000 * WORK / 200);
  const by = Object.fromEntries(r.body.rows.map((row) => [row.name, row]));
  assert.deepEqual(["F2Pool", "Jetski", "skypool.org", "AlphaPool", "Pearlhash.io"].map((n) => [n, by[n].scheme, by[n].fee, by[n].feeFromPoolAPI]),
    [["F2Pool", "PPS", 1, true], ["Jetski", "PPLNS", 1, true], ["skypool.org", "PPS", 1, true], ["AlphaPool", "PROP", 1, true], ["Pearlhash.io", "PPLNS", 1, true]]);
  // Pearlhash.io: both of its schemes, PPS priced at theory as PF's and Peryn's are.
  const phio = by["Pearlhash.io"];
  assert.deepEqual([phio.id, phio.hashrate, phio.miners, phio.lastBlockTime, phio.payouts.map((p) => [p.scheme, p.fee, p.estimated])],
    ["https://pearlhash.io/", 1958255189973239000, 822, 1796895656, [["PPS", 1, true], ["PPLNS", 1, true]]]);
  assert.equal(phio.payouts[0].grossPerPH, phio.theoreticalEarningsPerPH);
  // F2Pool's page in English, whatever language the Worker's region would get.
  assert.equal(urls.headers["https://www.f2pool.com/"]?.["accept-language"], "en");
  // The first snapshot is the first hour of our own record: a point, no 7-day average yet.
  assert.deepEqual(by.Kryptex.history, [{ ts: Math.floor(T0 / 3600) * 3600 + 1800, hashrate: 4e19 }]);
  assert.equal(by.Kryptex.averageHashrate7d, null);
  assert.equal(r.body.rows.find((row) => row.name === "Lucky Pool").scheme, "PROP");
  const peryn = r.body.rows.find((row) => row.name === "Peryn");
  assert.deepEqual([peryn.fee, peryn.miners, peryn.payouts.map((p) => [p.scheme, p.founding?.fee])], [1, 35, [["PPS+", 0.5], ["PPLNS", 0]]]);
  const pplns = r.body.rows.find((row) => row.scheme === "PPLNS" && row.earningsPerPH != null && row.fee != null);
  assert.ok(pplns);
  assert.equal(pplns.payouts[0].realFeePercent, null); // A 24h snapshot cannot supply a five-day PPLNS estimate.
  assert.equal(pplns.payouts[0].realFeeEstimated, null);
  assert.equal(pplns.payouts[0].realFeePeriod, null);
  assert.equal(env.DB.rows("SELECT * FROM groups").length, 0);
  assert.ok(env.DB.rows("SELECT * FROM kv WHERE k LIKE 'pb:%'").length >= 4);
});
test("delisted view: PearlHash's row only with the owner's key; its failed read marks nothing partial", async () => {
  setNow(T0);
  const env = makeEnv({ DELISTED_VIEW_KEY: "owner-key" });
  mock(env);
  const names = async (headers) => (await call(env, "GET", "/v1/pools?real_cost=rolling", undefined, headers)).body.rows.map((r) => r.name);
  for (const headers of [{}, { "x-delisted-view": "" }, { "x-delisted-view": "wrong" }, { authorization: "Bearer owner-key" }])
    assert.ok(!(await names(headers)).includes("PearlHash"), JSON.stringify(headers));
  const view = await call(env, "GET", "/v1/pools?real_cost=rolling", undefined, { "x-delisted-view": "owner-key" });
  assert.equal(view.headers.get("cache-control"), "no-store");
  const ph = view.body.rows.find((r) => r.name === "PearlHash");
  assert.deepEqual([ph.id, ph.hashrate, ph.scheme, ph.fee, ph.miners], ["https://pearlhash.xyz/", 1.36e19, "PROP", 1, null]);
  near(ph.share, 1.36e19 / view.body.network.hashrate);
  assert.equal(view.body.rows.length, LISTED_POOLS.length + 1);
  // Peryn's Real Cost tiers (its Founding Miners' figure) likewise: the standard figure for all, both tiers for the owner.
  const end = T0 - 86400, tier = (t, medianPercent) => ({ pool: "Peryn", scheme: "PPS+", tier: t, netPRL: 99, expectedPRL: 100,
    medianPercent, start: end - 5 * 86400, end, measuredAt: end + 1800, estimated: true, sampleCount: 5, activeDays: 5, addresses: 3,
    theoryBasis: "hashrate_chain" });
  for (const o of [tier("standard", 2.1), tier("founding", 0.61)])
    env.DB.raw.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").run(`public:realfees:Peryn:${o.tier}`, JSON.stringify(o), end);
  const perynPPS = async (headers) => (await call(env, "GET", "/v1/pools?real_cost=rolling", undefined, headers)).body.rows
    .find((r) => r.name === "Peryn").payouts.find((p) => p.scheme === "PPS+");
  for (const headers of [{}, { "x-delisted-view": "wrong" }]) {
    const p = await perynPPS(headers);
    near(p.realFeePercent, 2.1); assert.equal(p.realFeeTier, undefined); assert.equal(p.realFeeTiers, undefined);
  }
  const owner = await perynPPS({ "x-delisted-view": "owner-key" });
  near(owner.realFeePercent, 2.1); assert.equal(owner.realFeeTier, "standard"); near(owner.realFeeTiers.founding, 0.61);
  // Without the secret configured nobody gets it, the right header included.
  const closed = makeEnv();
  mock(closed);
  assert.ok(!(await call(closed, "GET", "/v1/pools", undefined, { "x-delisted-view": "owner-key" })).body.rows.some((r) => r.name === "PearlHash"));
  // PearlHash down: the public snapshot is whole; the view keeps the row with no hashrate.
  setNow(T0 + 400);
  const down = makeEnv({ DELISTED_VIEW_KEY: "owner-key" }), urls = mock(down);
  const fetchAll = globalThis.fetch;
  globalThis.fetch = (url, init) => String(url).includes("pearlhash.xyz") ? Promise.resolve(new Response("down", { status: 503 })) : fetchAll(url, init);
  const pub = await call(down, "GET", "/v1/pools");
  assert.equal(pub.body.partial, false);
  assert.equal(urls.filter((u) => u.includes("pearlhash.xyz")).length, 0);
  const kept = (await call(down, "GET", "/v1/pools", undefined, { "x-delisted-view": "owner-key" })).body.rows.find((r) => r.name === "PearlHash");
  assert.deepEqual([kept.hashrate, kept.fee], [null, 1]);
});
test("prlscan: where our node can't count, its 24h count and last block stand in; our node's win, and the two are checked", async () => {
  setNow(T0);
  const owners = { [KRYPTEX_ADDRESS]: "https://prl.kryptex.network/" };
  const putOwners = (env) => env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES ('public:chain-orphans:v1', ?, ?)")
    .bind(JSON.stringify({ since: T0 - 86400, orphans: [], counters: {}, owners }), T0).run();
  const warn = console.warn, warnings = [];
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    // Our node counts Kryptex (432 blocks in its day, every other one Kryptex's): its 216, labelled chain. F2Pool's
    // address is unknown to our owners: prlscan's 20.
    let env = makeEnv(); mock(env); await putOwners(env);
    let by = Object.fromEntries((await call(env, "GET", "/v1/pools")).body.rows.map((r) => [r.name, r]));
    assert.deepEqual([by.Kryptex.blocksPerDay, by.Kryptex.blocksSource, by.F2Pool.blocksPerDay, by.F2Pool.blocksSource], [216, "chain", 20, "prlscan"]);
    // prlscan's 24 hours (to T0 − 60) hold the same 216 Kryptex blocks: only F2Pool's unknown address is logged.
    assert.deepEqual(warnings.filter((w) => w.startsWith("prlscan check")), ["prlscan check: F2Pool: prlscan credits prl1pf2, our owners don't know it"]);
    // Our node down: every count prlscan has, and its last block.
    warnings.length = 0; setNow(T0); env = makeEnv(); mock(env, { fallback: true }); await putOwners(env);
    by = Object.fromEntries((await call(env, "GET", "/v1/pools")).body.rows.map((r) => [r.name, r]));
    assert.deepEqual([by.Kryptex.blocksPerDay, by.Kryptex.blocksSource, by.Kryptex.lastBlockTime, by.F2Pool.blocksPerDay, by.F2Pool.blocksSource],
      [216, "prlscan", T0 - 60, 20, "prlscan"]);
    // A pool prlscan doesn't list: nothing made up.
    assert.deepEqual([by.Jetski.blocksPerDay, "blocksSource" in by.Jetski], [null, false]);
  } finally { console.warn = warn; }
});
test("prlscan: a reply older than 30 minutes is none; entries by our owners' address, else by host; mismatches named", () => {
  setNow(T0);
  const reply = prlscanReply([
    { website_url: "https://pool.kryptex.com/prl", address: "prl1pk", blocks_24h: 202, last_block_at: "2026-09-21T00:00:00Z" },
    { website_url: "https://pearl.herominers.com", address: "prl1pnewhero", blocks_24h: 5 },
    { website_url: "https://broken.example/", blocks_24h: -1 }, { website_url: "javascript:x", blocks_24h: 3 }]);
  const scan = prlscanPools(reply, T0);
  assert.deepEqual(scan.items.map((p) => [p.url, p.blocks, p.address]),
    [["https://pool.kryptex.com/prl", 202, "prl1pk"], ["https://pearl.herominers.com/", 5, "prl1pnewhero"]]);
  for (const bad of [null, {}, prlscanReply([], 1801), prlscanReply([], -301), { ...reply, items: null }, { ...reply, updated_at: "soon" }])
    assert.equal(prlscanPools(bad, T0), null, JSON.stringify(bad));
  const owners = { prl1pk: "https://prl.kryptex.network/", prl1pheroold: "https://pearl.herominers.com/" };
  assert.equal(prlscanFor(scan, owners, "https://prl.kryptex.network/").blocks, 202);
  assert.equal(prlscanFor(scan, {}, "https://prl.kryptex.network/").blocks, 202);      // same pool by name
  assert.equal(prlscanFor(scan, owners, "https://pearl.herominers.com/").blocks, 5);    // by host
  assert.equal(prlscanFor(scan, owners, "https://unlisted.example/"), null);
  assert.equal(prlscanFor(null, owners, "https://prl.kryptex.network/"), null);
  // HeroMiners paid from a new address: logged, never taken into our owners.
  const rows = [{ name: "Kryptex", url: "https://prl.kryptex.network/" }, { name: "HeroMiners", url: "https://pearl.herominers.com/" }];
  assert.deepEqual(prlscanMismatches(scan, null, owners, rows, T0), ["HeroMiners: prlscan credits prl1pnewhero, our owners don't know it"]);
  assert.deepEqual(owners, { prl1pk: "https://prl.kryptex.network/", prl1pheroold: "https://pearl.herominers.com/" });
});
test("overview API: the luck bookkeeping is handed to waitUntil, not awaited by the reply", async () => {
  setNow(T0);
  const env = makeEnv();
  mock(env);
  const tasks = [];
  const res = await worker.fetch(new Request("https://prl.test/v1/pools"), env, { waitUntil: (t) => tasks.push(t) });
  assert.equal(res.status, 200);
  assert.ok(tasks.length >= 1);
  await Promise.all(tasks);
  assert.ok(env.DB.rows("SELECT * FROM kv WHERE k LIKE 'pb:%'").length >= 4);
});
test("overview fallback: without our node the network comes from Kryptex's own reply", async () => {
  setNow(T0);
  const env = makeEnv();
  mock(env, { fallback: true });
  const r = await call(env, "GET", "/v1/pools");
  assert.equal(r.status, 200);
  // 2.1 apps read any other value as miningpoolstats' 1,000-block samples.
  assert.equal(r.body.source, "lordofpearls");
  assert.deepEqual([r.body.network.source, r.body.network.hashrate, r.body.network.reward], ["kryptex", 9e19, 2000]);
  assert.ok(r.body.network.prlPerTHDay > 0);
  assert.equal(r.body.partial, true);
});
test("overview API: upstream failure and read limiter cannot fabricate successful empty rows", async () => {
  const env = makeEnv();
  mock(env, { fail: true });
  assert.equal((await call(env, "GET", "/v1/pools")).status, 502);
  env.RL_READ = { limit: async () => ({ success: false }) };
  assert.equal((await call(env, "GET", "/v1/pools")).status, 429);
});

// Pearl Fortune's summary fails `failures` times, then answers; every other feed answers as in mock().
const flakyFortune = (env, failures) => {
  const urls = mock(env), base = globalThis.fetch, warnings = [], warn = console.warn;
  // The feeds' own lines (prlscan's check against our node logs its own).
  console.warn = (...a) => { const line = a.join(" "); if (!line.startsWith("prlscan check")) warnings.push(line); };
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url) !== "https://pearlfortune.org/api/v1/summary") return base(url, init);
    urls.push(String(url));
    return ++calls <= failures ? new Response("down", { status: 503 })
      : Response.json({ data: { pool_stats: { pool_fee_rate: 0.02, rolling_stats: [] } } });
  };
  return { urls, warnings, restore: () => { console.warn = warn; } };
};
test("overview feeds: a pool's own API that fails once is read again a second later and the snapshot stays whole", async () => {
  setNow(T0);
  const env = makeEnv(), f = flakyFortune(env, 1);
  try {
    const r = await call(env, "GET", "/v1/pools");
    assert.equal(r.status, 200);
    assert.equal(r.body.partial, false);
    assert.equal(r.body.rows.find((row) => row.name === "Pearl Fortune").feeFromPoolAPI, true);
    assert.equal(f.urls.filter((u) => u === "https://pearlfortune.org/api/v1/summary").length, 2);
    assert.deepEqual(f.warnings, ["overview feed failed: Pearl Fortune, attempt 1, HTTP 503"]);
    // Through the whole reply (real fees and luck attached): PF's PPS fee from its fee-rate API, F2Pool's NOCK label.
    assert.deepEqual(r.body.rows.find((row) => row.name === "Pearl Fortune").payouts.map((p) => [p.scheme, p.fee]), [["PPS", 3.5], ["PPLNS", 2]]);
    assert.deepEqual(r.body.rows.find((row) => row.name === "F2Pool").payouts.map((p) => p.mergeBonus), [{ coin: "NOCK", minPercent: 1, maxPercent: 2 }]);
  } finally { f.restore(); }
});
test("overview feeds: a pool whose read failed twice keeps its last hour's hashrate, not recorded again", async () => {
  setNow(T0);
  const env = makeEnv(), f = flakyFortune(env, 2), hour = Math.floor(T0 / 3600) * 3600;
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES ('public:pool-hashrate:v1', ?, ?)")
    .bind(JSON.stringify({ v: 1, pools: { "https://pearlfortune.org/": [[hour - 3600, 8e18, 12], [hour, 9e18, 4]] } }), T0).run();
  try {
    const r = await call(env, "GET", "/v1/pools");
    const pf = r.body.rows.find((row) => row.name === "Pearl Fortune");
    assert.deepEqual([r.body.partial, pf.hashrate, pf.feeFromPoolAPI], [true, 9e18, false]);
    assert.deepEqual(JSON.parse(env.DB.one("SELECT v FROM kv WHERE k = 'public:pool-hashrate:v1'").v).pools["https://pearlfortune.org/"],
      [[hour - 3600, 8e18, 12], [hour, 9e18, 4]]);
  } finally { f.restore(); }
});
test("overview feeds: Pearl Fortune's fee rate failing alone keeps the snapshot whole with the fallback PPS fee", async () => {
  setNow(T0);
  const env = makeEnv(), f = flakyFortune(env, 0), base = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url) === "https://pearlfortune.org/api/v1/stats/pool-fee-rate"
    ? new Response("down", { status: 502 }) : base(url, init);
  try {
    const r = await call(env, "GET", "/v1/pools");
    assert.equal(r.status, 200);
    assert.equal(r.body.partial, false);
    const pf = r.body.rows.find((row) => row.name === "Pearl Fortune");
    assert.equal(pf.feeFromPoolAPI, true);
    assert.deepEqual(pf.payouts.map((p) => [p.scheme, p.fee]), [["PPS", 4], ["PPLNS", 2]]);
    assert.deepEqual(f.warnings, ["overview feed failed: Pearl Fortune fee rate, HTTP 502"]);
  } finally { f.restore(); }
});
test("overview feeds: a second failure leaves the snapshot partial; our node's feed is read twice too", async () => {
  setNow(T0);
  const env = makeEnv(), f = flakyFortune(env, 2);
  try {
    const r = await call(env, "GET", "/v1/pools");
    assert.equal(r.status, 200);
    assert.equal(r.body.partial, true);
    assert.equal(r.body.rows.find((row) => row.name === "Pearl Fortune").feeFromPoolAPI, false);
    assert.equal(f.urls.filter((u) => u === "https://pearlfortune.org/api/v1/summary").length, 2);
    assert.deepEqual(f.warnings, ["overview feed failed: Pearl Fortune, attempt 1, HTTP 503", "overview feed failed: Pearl Fortune, attempt 2, HTTP 503"]);
  } finally { f.restore(); }
  const env2 = makeEnv(), urls = mock(env2, { fallback: true }), warnings = [], warn = console.warn;
  console.warn = (...a) => warnings.push(a.join(" "));
  try {
    assert.equal((await call(env2, "GET", "/v1/pools")).body.partial, true);
    // The table's two reads, then the luck bookkeeping's.
    assert.equal(urls.filter((u) => u === "https://node.pearlhub.net/chain/blocks.json").length, 3);
    assert.ok(warnings.includes("overview feed failed: node blocks, attempt 2, HTTP 503"), warnings.join(" | "));
  } finally { console.warn = warn; }
});
test("shared source: API callers reuse the durable snapshot and refresh after five minutes", async () => {
  setNow(T0);
  const env = makeEnv(), urls = mock(env);
  const first = await call(env, "GET", "/v1/pools");
  assert.equal(first.body.schemaVersion, 1);
  setNow(T0 + 200);
  const next = await call(env, "GET", "/v1/pools");
  assert.equal(next.body.ts, first.body.ts);
  assert.equal(urls.length, 20);
  setNow(T0 + 301);
  const refreshed = await call(env, "GET", "/v1/pools");
  assert.equal(refreshed.body.ts, T0 + 301);
  assert.equal(urls.length, 40);
});
test("shared source: an upstream outage retains timestamped data, then expires it", async () => {
  setNow(T0);
  const env = makeEnv();
  mock(env);
  const first = await call(env, "GET", "/v1/pools");
  setNow(T0 + 301);
  mock(env, { fail: true });
  const stale = await call(env, "GET", "/v1/pools");
  assert.equal(stale.status, 200);
  assert.equal(stale.body.ts, first.body.ts);
  assert.equal(stale.body.stale, true);
  assert.equal(stale.body.partial, true);
  assert.deepEqual(stale.body.rows, first.body.rows);
  setNow(T0 + 1801);
  assert.equal((await call(env, "GET", "/v1/pools")).status, 502);
});
test("shared source: independent regions share an atomic lease and an expired lease can recover", async () => {
  setNow(T0);
  const env = makeEnv();
  let builds = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const snapshot = { ok: true, schemaVersion: 1, ts: T0, rows: [{ id: "pool" }], network: null, stale: false, partial: true };
  const first = sharedSnapshot(env.DB, async () => { builds++; await gate; return snapshot; });
  // Wait until the first request owns the lease, simulating a second isolate.
  while (!env.DB.one("SELECT k FROM kv WHERE k = 'public:overview:lease:v1'")) await new Promise((resolve) => setImmediate(resolve));
  const second = sharedSnapshot(env.DB, async () => { builds++; throw new Error("duplicate"); });
  release();
  assert.deepEqual(await first, snapshot);
  assert.deepEqual(await second, { ...snapshot, stale: false });
  assert.equal(builds, 1);
  assert.equal(env.DB.one("SELECT k FROM kv WHERE k = 'public:overview:lease:v1'"), null);
  setNow(T0 + 301);
  await env.DB.prepare("INSERT INTO kv(k,v,ts) VALUES('public:overview:lease:v1','abandoned',?)").bind(T0).run();
  const next = await sharedSnapshot(env.DB, async () => ({ ...snapshot, ts: T0 + 301 }));
  assert.equal(next.ts, T0 + 301);
});

test("shared contract: Swift fixture is produced by the same public normalization as Web", () => {
  const contract = JSON.parse(fixture("shared_overview.json"));
  const rows = buildOverview(contract.inputs.rows, contract.snapshot.network, contract.inputs.extras)
    .map((r) => ({ ...r, ...hashTrend(contract.inputs.hashHistory, r.id, contract.inputs.t) }));
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), contract.snapshot.rows);
});
