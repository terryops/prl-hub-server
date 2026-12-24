// Address-free pool comparison and network yield: each pool's own API, our own node (chainstats.js). Mirrors the
// app's PoolsOverview.
import { readCapped, MAX_BODY, delistedRow, heroHashScale, KRYPTEX_API } from "./pools.js";
import { cached, webJson as json, now } from "./http.js";
import { reserveBudget } from "./poolstats.js";
import { attachRealFees, readRealFees } from "./realfees.js";
import { recordPPLNSSnapshot, readPoolLuck, attachLuck, readOwners, NODE_BLOCKS, PEARLHASH_STATS, PERYN_STATS } from "./pplns.js";
import { recordHashrates, hashTrend, readHashHistory, recentHashrate } from "./hashhistory.js";
import { readDifficulty, chainNetwork, poolChainBlocks, blocksBetween, recordPoolBlocks, lifetimeOf } from "./chainstats.js";
import { indexers, blockbookJSON } from "./chain.js";
import { heroSchemeName } from "./heropps.js";
import { noteHealth } from "./health.js";

export const WORK = 2 ** 48;
const num = (v) =>
  ["number", "string"].includes(typeof v) &&
  v !== "" &&
  Number.isFinite(Number(v))
    ? Number(v)
    : null;
const positive = (v) => (num(v) > 0 ? num(v) : null);
const count = (v) =>
  num(v) !== null && num(v) >= 0 ? Math.floor(num(v)) : null;
const median = (xs) => {
  const a = xs
    .map(positive)
    .filter((v) => v !== null)
    .sort((a, b) => a - b);
  return a.length ? a[Math.floor(a.length / 2)] : null;
};
const elements = (tag, s) =>
  [
    ...s.matchAll(
      new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "gi"),
    ),
  ].map((m) => m[1]);
const decode = (s) =>
  s.replace(
    /&(amp|lt|gt|quot|#39|nbsp|mdash|ndash|middot);/g,
    (_, k) =>
      ({
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        "#39": "'",
        nbsp: " ",
        mdash: "—",
        ndash: "–",
        middot: "·",
      })[k],
  );
const text = (s) =>
  decode(s.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
const scheme = (s) =>
  s && !["—", "-"].includes(s) ? s.split("|")[0].split("%")[0] : null;
const safeURL = (s) => {
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password ? u.href : "";
  } catch {
    return "";
  }
};
const names = {
  "alphapool.tech": "AlphaPool",
  "luckypool.io": "Lucky Pool",
  "herominers.com": "HeroMiners",
  "pearlfortune.org": "Pearl Fortune",
  "f2pool.com": "F2Pool",
  "kryptex.network": "Kryptex",
  "kryptex.com": "Kryptex",
  "2miners.com": "2Miners",
  "akoyapool.com": "AkoyaPool",
  "jetskipool.ai": "Jetski",
  "peryn.ai": "Peryn",
  "pearlhash.io": "Pearlhash.io",
};
// Pearl Fortune quotes its PPS fee apart from the summary (/api/v1/stats/pool-fee-rate: 4% on
// 2026-10-23, 5% before). This is the figure when that read fails.
const FORTUNE_PPS_FEE = 4;
// F2Pool merge-mines NOCK for its PRL miners since 2026-10-21 (NOCK on PPLNS with a 1% fee, paid
// to a NOCK address set in the account), worth about 1–2% of the PRL income (owner's estimate,
// 2026-10-23). A label beside the fee: yield and Real Cost leave it out.
const MERGE_BONUS = { F2Pool: { coin: "NOCK", minPercent: 1, maxPercent: 2 } };
const pretty = (url, fallback) => {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return (
      Object.entries(names).find(
        ([k]) => h === k || h.endsWith("." + k),
      )?.[1] || fallback
    );
  } catch {
    return fallback;
  }
};
const UNITS = { E: 1e18, P: 1e15, T: 1e12, G: 1e9, M: 1e6, K: 1e3 };
/// "390.35 PH/s" → 3.9035e17.
const rateText = (s) => {
  const m = typeof s === "string" ? s.trim().match(/^([\d.,]+)\s*([EPTGMK])?H\/s$/i) : null;
  return m ? Number(m[1].replace(/,/g, "")) * (UNITS[m[2]?.toUpperCase()] || 1) : null;
};
const seconds = (v) => {
  const t = typeof v === "string" && !/^\d+(\.\d+)?$/.test(v) ? Date.parse(v) / 1000 : num(v);
  return Number.isFinite(t) && t > 0 ? (t > 1e11 ? t / 1000 : t) : null;
};

/// The pools the table lists, each read from its own API (owner, 2026-11-18: our own data — nothing from
/// miningpoolstats or the explorer's table any more; the pools only miningpoolstats listed, together about
/// 0.3% of the network, are gone). A pool whose read failed keeps its row with these terms and no hashrate. Its own
/// reply may change the terms: buildOverview reads Kryptex's, HeroMiners', Lucky Pool's, Pearl Fortune's and
/// Peryn's, ownPoolRows the rest's.
export const LISTED_POOLS = [
  { name: "Kryptex", url: "https://prl.kryptex.network/", fee: 3, scheme: "PPS+" },
  { name: "Pearl Fortune", url: "https://pearlfortune.org/", fee: 2, scheme: "PPLNS" },
  // PPS beside its PROP since 2026-12-24 (a miner logs in as `pps:<address>`), at the same fee.
  { name: "Lucky Pool", url: "https://pearl.luckypool.io/", fee: 1, scheme: "PROP", ppsFee: 1 },
  { name: "Peryn", url: "https://peryn.ai/", fee: 1, scheme: "PPLNS" },
  { name: "HeroMiners", url: "https://pearl.herominers.com/", fee: 1, scheme: "PROP" },
  { name: "F2Pool", url: "https://www.f2pool.com/", fee: 1, scheme: "PPS" },
  { name: "Jetski", url: "https://pearl.jetskipool.ai/", fee: 1, scheme: "PPLNS" },
  { name: "skypool.org", url: "https://pool.skypool.org/", fee: 1, scheme: "PPS" },
  { name: "AlphaPool", url: "https://pearl.alphapool.tech/", fee: 1, scheme: "PROP" },
  // Pearlhash.io (owner, 2026-12-10: list it, not the delisted pearlhash.xyz): its own name is "Pearlhash", which the
  // released apps and pages read as the delisted PearlHash, hence the domain. PPS (its default) and PPLNS, 1% each.
  { name: "Pearlhash.io", url: "https://pearlhash.io/", fee: 1, scheme: "PPLNS", ppsFee: 1 },
];
/// Pools delisted at their owner's request (pools.js DELISTED) that are still read for the owner's delisted view
/// (`overview(…, delisted)`): their rows are built and stored with the rest and dropped from every other reply.
/// PearlHash's API names neither scheme nor fee: each UTC hour's blocks are shared by that hour's shares (PROP by the
/// hour, its account API 2026-10-31); the fee is its site's "1% pool fee" (owner, 2026-11-01).
export const DELISTED_READ = [
  { name: "PearlHash", url: "https://pearlhash.xyz/", fee: 1, scheme: "PROP" },
];
const percentOf = (v) => (num(v) != null && num(v) >= 0 && num(v) <= 100 ? num(v) : null);
/// F2Pool publishes no pool API: its home page lists every coin, PRL's row with the pool's hashrate
/// ("3456.47 PH/s", 2026-11-18) and its payout ("PRL PPS 1%", NOCK beside it). The page follows
/// Accept-Language and the label before the payout with it ("Payout", "费率", "Выплата", "Comisión"):
/// 2 of 4 snapshots on 2026-11-18 lost the fee to a Chinese or Russian page, so it's asked for in
/// English and read without the label.
export function f2poolStats(html) {
  if (typeof html !== "string") return null;
  const at = html.search(/class="row-common row-prl[\s"]/);
  if (at < 0) return null;
  const next = html.indexOf("row-common row-", at + 20);
  const row = html.slice(at, next > at ? next : at + 20000);
  const hash = row.match(/td-hashrate">\s*([\d.,]+)\s*<span[^>]*>\s*([EPTGMK]?)H\/s/i);
  const pay = text(row).match(/\bPRL (PPS\+?|FPPS|PPLNS|PROP) ([\d.]+) ?%/i);
  return { hashrate: hash ? rateText(`${hash[1]} ${hash[2]}H/s`) : null,
    scheme: pay ? pay[1].toUpperCase() : null, fee: pay ? percentOf(pay[2]) : null };
}
/// Every listed pool's row from its own reply: hashrate, miners, the blocks of its last 24 hours where it counts
/// them itself (our node's count wins), its last block, and its terms where buildOverview doesn't read them.
export function ownPoolRows(f = {}, t = now()) {
  const perynData = perynPool(f.peryn, t);
  const hero = positive(f.hero?.pool?.hashrate);
  const lucky = f.lucky?.stats?.pool;
  const day = Array.isArray(f.fortune?.pool_stats?.rolling_stats) ? f.fortune.pool_stats.rolling_stats : [];
  const jet = f.jetski, alpha = f.alpha, sky = f.sky?.data?.pool, skyConfig = f.skyConfig?.data, f2 = f2poolStats(f.f2pool);
  const phio = pearlhashIOPool(f.pearlhashIO);
  const alphaLast = (Array.isArray(alpha?.recentBlocks) ? alpha.recentBlocks : []).filter((b) => b?.is_solo !== true)
    .map((b) => seconds(b?.time)).filter(Boolean);
  const own = {
    Kryptex: f.kryptex && { hashrate: positive(f.kryptex.hashrate), miners: count(f.kryptex.miners) },
    "Pearl Fortune": f.fortune && { hashrate: positive(day.find((p) => num(p?.hours) === 1)?.hashrate) },
    "Lucky Pool": lucky && { hashrate: positive(lucky.hashrate), miners: count(lucky.miners), lastBlockTime: seconds(lucky.lastBlockFound) },
    Peryn: perynData && { hashrate: perynData.hashrate, miners: perynData.miners, blocks: perynData.blocks, lastBlockTime: perynData.lastBlockTime },
    HeroMiners: f.hero && { hashrate: hero ? hero * heroHashScale(hero) : null, miners: count(f.hero.pool?.miners) },
    F2Pool: f2 && { hashrate: f2.hashrate, ...(f2.scheme && f2.fee != null ? { scheme: f2.scheme, fee: f2.fee, feeFromPoolAPI: true } : {}) },
    Jetski: jet && { hashrate: positive(jet.pool_hashrate), miners: count(jet.connected_addresses), lastBlockTime: seconds(jet.last_pool_block?.time),
      ...(typeof jet.payout_type === "string" && percentOf(jet.pool_fee_percentage) != null
        ? { scheme: scheme(jet.payout_type.trim().toUpperCase()), fee: percentOf(jet.pool_fee_percentage), feeFromPoolAPI: true } : {}) },
    "skypool.org": sky && { hashrate: positive(sky.hashrate), miners: count(sky.miners), lastBlockTime: seconds(sky.lastBlockAt),
      ...(typeof skyConfig?.payoutScheme === "string" && num(skyConfig.feeBps) != null && percentOf(num(skyConfig.feeBps) / 100) != null
        ? { scheme: scheme(skyConfig.payoutScheme.trim().toUpperCase()), fee: num(skyConfig.feeBps) / 100, feeFromPoolAPI: true } : {}) },
    // Its displayed hashrate (accepted shares × 2^48 × its display factor, 0.9821 since 2026-11-04); it counts no miners.
    PearlHash: f.pearlhash && { hashrate: positive(f.pearlhash.hashrate) },
    AlphaPool: alpha?.pool && { hashrate: rateText(alpha.pool.hashrate), miners: count(alpha.pool.miners24h), blocks: count(alpha.pool.blocks24h),
      lastBlockTime: alphaLast.length ? Math.max(...alphaLast) : null,
      ...(typeof alpha.payout_scheme === "string" && percentOf(alpha.feePercent) != null
        ? { scheme: scheme(alpha.payout_scheme.trim().toUpperCase()), fee: percentOf(alpha.feePercent), feeFromPoolAPI: true } : {}) },
    "Pearlhash.io": phio,
  };
  return [...LISTED_POOLS, ...DELISTED_READ].map((p) => ({ name: p.name, url: p.url, hashrate: null, miners: null, blocks: null, fee: p.fee,
    scheme: p.scheme, ppsFee: p.ppsFee ?? null, lastBlockTime: null, feeFromPoolAPI: false, ...(own[p.name] || {}), source: "pool" }));
}
/// Pearlhash.io's /api/v1/pearl/pool (2026-12-10): hashrate in H/s over 5 minutes, 30 minutes, 3 hours and a day (the
/// 5-minute one, as a snapshot is taken every five minutes; the day's, `dayHashrate`, for the day's blocks), `accounts`
/// (the miners on its page), `last_block_at`, its blocks of the last 24 hours by status and the schemes it offers with
/// their fees. Both offered: PPLNS is the row's scheme and PPS rides beside it (`ppsFee`), as Peryn's PPS+ does.
export function pearlhashIOPool(o) {
  if (!o || typeof o !== "object") return null;
  const day = o.blocks?.["24h"], methods = Array.isArray(o.reward?.methods) ? o.reward.methods.map((m) => String(m).trim().toLowerCase()) : [];
  const pps = methods.includes("pps") ? percentOf(o.reward?.pps_fee) : null, pplns = methods.includes("pplns") ? percentOf(o.reward?.pplns_fee) : null;
  const kept = count(day?.confirmed) != null && count(day?.waiting) != null ? count(day.confirmed) + count(day.waiting) : null;
  return { hashrate: positive(o.hashrate?.avg_5m), dayHashrate: positive(o.hashrate?.avg_24h), miners: count(o.accounts), blocks: kept,
    lastBlockTime: seconds(o.last_block_at),
    ...(pplns != null ? { scheme: "PPLNS", fee: pplns, ppsFee: pps, feeFromPoolAPI: true }
      : pps != null ? { scheme: "PPS", fee: pps, ppsFee: null, feeFromPoolAPI: true } : {}) };
}
/// Peryn (peryn.ai), listed by neither the explorer's table nor miningpoolstats on 2026-11-02, read
/// from its own app.peryn.ai/api/pool/live: its 10-minute hashrate (accepted share difficulty × 2^64 /
/// 0xffff per second, pearld's CalcWork, the 2^48 a unit of difficulty takes), the addresses that sent
/// shares in the last hour (the "miners" of its own stats page), its fee and scheme, and the blocks it
/// lists (`foundAt`; orphaned and rejected ones left out). It pays PPLNS or PPS+ (its default, `fpps`
/// in the API), 1% each on 2026-11-02; its Founding Miners' fees: PERYN_FOUNDING.
const PERYN_URL = "https://peryn.ai/";
// Its Founding Miner terms (peryn.ai/mine, 2026-11-02): PPS+ 0.5%, PPLNS 0% until Pearl's FP8 upgrade and for 6
// months after it; an ⓘ beside the fee, never in yield or Real Cost. Sign-ups close on 8 Nov 2026 (Peryn's founder,
// 2026-11-05) and registered addresses keep the terms. While its peryn.ai/api/live says
// `launch.foundingRegistration` is "open" they ride as `founding` with the closing day; once it says anything else
// or the day is over, as `foundingClosed` (a new field: 2.1.11 apps read `founding` as open sign-ups).
const PERYN_LAUNCH = "https://peryn.ai/api/live";
const PERYN_FOUNDING = { "PPS+": { fee: 0.5 }, PPLNS: { fee: 0, afterFP8Months: 6 } };
const PERYN_FOUNDING_CLOSES = "2026-11-08";
const PERYN_FOUNDING_CLOSED = Date.parse(`${PERYN_FOUNDING_CLOSES}T24:00:00Z`) / 1000;
const perynPercent = (v) => (num(v) != null && num(v) >= 0 && num(v) <= 100 ? num(v) : null);
// Its blocks over the last 24 hours. `blocks.recent` lists only its newest 10: once all 10 fall inside the day the list
// no longer reaches back 24 hours (2026-11-09: it showed 10 where it had found 15, Peryn: "our 24h blocks count is
// stuck?"). The rest of the day then comes from `hourly` (blocks per UTC hour, the last 25): what the hour of the
// oldest listed block holds beyond the listed ones, and every earlier hour whose middle is inside the day.
export function perynBlocks24h(blocks, hourly, t = now()) {
  const recent = Array.isArray(blocks?.recent) ? blocks.recent : null;
  if (!recent) return null;
  const time = (b) => (typeof b?.foundAt === "string" ? Date.parse(b.foundAt) / 1000 : NaN);
  const listed = recent.map(time).filter((s) => Number.isFinite(s) && s > 0 && s <= t + 60);
  const kept = recent.filter((b) => !/^(orphan|reject)/i.test(typeof b?.status === "string" ? b.status : ""))
    .map(time).filter((s) => Number.isFinite(s) && s > 0 && s <= t + 60);
  const day = t - 86400, inDay = kept.filter((s) => s > day).length;
  if (!listed.length || Math.min(...listed) <= day) return inDay;
  const hours = (Array.isArray(hourly) ? hourly : []).map((h) => ({ ts: typeof h?.hour === "string" ? Date.parse(h.hour) / 1000 : NaN, n: count(h?.blocks) }))
    .filter((h) => Number.isFinite(h.ts) && h.ts % 3600 === 0 && h.n != null);
  const cut = Math.floor(Math.min(...listed) / 3600) * 3600;
  // Without the hours before the list began, the listed day is all there is to count.
  if (!hours.some((h) => h.ts < cut && h.ts + 1800 > day)) return inDay;
  const sameHour = hours.find((h) => h.ts === cut)?.n ?? 0;
  const before = hours.filter((h) => h.ts < cut && h.ts + 1800 > day).reduce((total, h) => total + h.n, 0);
  return inDay + Math.max(0, sameHour - listed.filter((s) => s >= cut && s < cut + 3600).length) + before;
}
export function perynPool(o, t = now()) {
  const pool = o?.pool, blocks = o?.blocks;
  const hashrate = positive(pool?.hashrate?.macsPerSecond);
  if (!pool || typeof pool !== "object" || hashrate == null) return null;
  const recent = Array.isArray(blocks?.recent) ? blocks.recent : null;
  const times = (recent || [])
    .filter((b) => !/^(orphan|reject)/i.test(typeof b?.status === "string" ? b.status : ""))
    .map((b) => (typeof b?.foundAt === "string" ? Date.parse(b.foundAt) / 1000 : NaN))
    .filter((s) => Number.isFinite(s) && s > 0 && s <= t + 60);
  const found = count(blocks?.found);
  const byStatus = blocks?.byStatus;
  const canonical = byStatus && typeof byStatus === "object" && ["submitted", "pending", "mature"].some((k) => count(byStatus[k]) != null)
    ? (count(byStatus.submitted) ?? 0) + (count(byStatus.pending) ?? 0) + (count(byStatus.mature) ?? 0)
    : null;
  const lost = (count(byStatus?.orphaned) ?? 0) + (count(byStatus?.rejected) ?? 0);
  const own = typeof pool.scheme === "string" ? scheme(pool.scheme.trim().toUpperCase()) : null;
  const ppsFee = pool.fpps?.active === true ? perynPercent(pool.fpps.feePct) : null;
  return {
    name: "Peryn",
    url: PERYN_URL,
    hashrate,
    miners: count(pool.minersLastHour),
    blocks: recent ? perynBlocks24h(blocks, o?.hourly, t) : found === 0 ? 0 : null,
    fee: own || ppsFee == null ? perynPercent(pool.feePct) : ppsFee,
    scheme: own || (ppsFee != null ? "PPS+" : null),
    // PPS+ beside a shared-reward scheme; a pool whose own scheme is PPS already says it.
    ppsFee: own && !/^(PPS|FPPS)/i.test(own) ? ppsFee : null,
    lifetimeBlocks: canonical ?? (found != null && found >= lost ? found - lost : null),
    lastBlockTime: times.length ? Math.max(...times) : null,
  };
}
/// The network when our node can't be read: Kryptex's own reply. Prefer `estimated_profit_day`
/// (PRL per H/s·day, matching chain difficulty directly) over `net_hashrate * block_time` because
/// Kryptex's static `block_time: 194` disagrees with Pearl's actual ~164 s block interval by ~12%.
export function kryptexNetwork(k) {
  const hash = positive(k?.net_hashrate), blockTime = positive(k?.block_time), reward = positive(k?.block_reward);
  const profit = positive(k?.estimated_profit_day);
  if (!hash || (!blockTime && !(profit && reward))) return null;
  const difficulty = profit && reward ? (reward * 86400) / (profit * WORK) : (hash * blockTime) / WORK;
  const actualBlockTime = profit && reward ? (difficulty * WORK) / hash : blockTime;
  return {
    source: "kryptex",
    ts: now(),
    hashrate: hash,
    blockTime: actualBlockTime,
    reward,
    difficulty,
    prlPerTHDay: profit && reward ? profit * 1e12 : reward ? (reward * 86400 * 1e12) / (hash * blockTime) : null,
    difficulty24h: null,
    difficulty3d: null,
    difficulty7d: null,
  };
}
export function buildOverview(
  rows,
  network,
  { hero = null, lucky = null, kryptex = null, fortune = null, fortuneFees = null, peryn = null, perynLaunch = null } = {},
) {
  // No pool outruns the whole network: a hashrate above it is a unit mistake, not a reading.
  const ceiling = positive(network?.hashrate);
  // Peryn from its own API, unless the table already lists it (then that row takes its terms).
  const perynData = perynPool(peryn);
  const registration = perynLaunch?.launch?.foundingRegistration;
  const foundingClosed = now() >= PERYN_FOUNDING_CLOSED || (typeof registration === "string" && registration !== "open");
  const foundingOpen = !foundingClosed && registration === "open";
  const normalized = [...rows.map((r) => ({
    ...r,
    sampleDays: 1,
    source: r.source ?? "pool",
  })), ...(perynData && !rows.some((p) => samePool(p.url, perynData.url)) ? [{ ...perynData, sampleDays: 1, source: "pool" }] : [])];
  // A delisted pool's row (pools.js DELISTED) is built like any other: overview() drops it from every reply but the
  // delisted view's.
  return normalized
    .map((r) => {
      const solo =
        (r.scheme || "").toUpperCase() === "SOLO" ||
        r.url.toLowerCase().includes("solo");
      let hash = ceiling && r.hashrate > ceiling ? null : r.hashrate,
        fee = r.fee,
        payout = r.scheme,
        sidePPSFee = r.ppsFee ?? null,
        hashFromPoolAPI = false,
        feeFromPoolAPI = r.feeFromPoolAPI === true;
      if (r.name === "HeroMiners" && hash == null) {
        const own = positive(hero?.pool?.hashrate);
        hash = positive(hero?.pool?.realHashrate) || (own ? own * heroHashScale(own) : null);
        hashFromPoolAPI = hash != null;
      }
      if (r.name === "Kryptex" && !solo && kryptex) {
        payout = scheme(kryptex.fee_type) || payout;
        fee = num(kryptex.fee) != null ? num(kryptex.fee) * 100 : fee;
        if (!(hash > 0)) {
          hash = positive(kryptex.hashrate);
          hashFromPoolAPI = hash != null;
        }
        feeFromPoolAPI = true;
      }
      // HeroMiners' own config names its scheme and fee: "prop" and 0 on 2026-10-20, while the
      // pool table said PPLNS. A SOLO row keeps its own terms.
      if (r.name === "HeroMiners" && !solo && hero?.config) {
        // "pps+" or "ppsp" is PPS+ on its own site (heropps.js).
        const own = scheme(heroSchemeName(hero.config.rewardScheme));
        const ownFee = num(hero.config.fee);
        if (own) payout = own;
        if (ownFee != null && ownFee >= 0 && ownFee <= 100) { fee = ownFee; feeFromPoolAPI = true; }
      }
      // Lucky Pool's own config names its payout and fee: "prop" and 1 on 2026-11-02 (its site shows "PROP"),
      // while the pool table said PPLNS. A SOLO row keeps its own terms. PPS (2026-12-24) is not in the config: its
      // site offers it on Pearl whenever paymentMode is "prop", at the config's one fee ("PROP / PPS" there), and
      // reads "pps" as PPS alone.
      if (r.name === "Lucky Pool" && !solo && lucky?.config) {
        const own = typeof lucky.config.paymentMode === "string" ? lucky.config.paymentMode.trim().toUpperCase() : "";
        const ownFee = num(lucky.config.fee);
        if (own === "PROP" || own === "PPLNS" || own === "PPS") payout = own;
        if (ownFee != null && ownFee >= 0 && ownFee <= 100) { fee = ownFee; feeFromPoolAPI = true; }
        if (payout === own) sidePPSFee = own === "PROP" ? fee : null;
      }
      // Peryn's own API names its scheme and fee, and is where its own row's hashrate comes from.
      const isPeryn = r.name === "Peryn" && !solo && !!perynData;
      if (isPeryn) {
        if (r.source === "pool" || !(hash > 0)) { hash = perynData.hashrate; hashFromPoolAPI = true; }
        if (perynData.scheme) payout = perynData.scheme;
        if (perynData.fee != null) { fee = perynData.fee; feeFromPoolAPI = true; }
      }
      const isFortune = r.name === "Pearl Fortune" && !solo;
      let ppsFee = FORTUNE_PPS_FEE;
      if (isFortune) {
        payout = "PPLNS";
        fee = num(fortune?.pool_stats?.pool_fee_rate) != null
          ? Math.round(num(fortune.pool_stats.pool_fee_rate) * 10000) / 100 : 2;
        feeFromPoolAPI ||= !!fortune;
        const rate = num(fortuneFees?.pps_fee_rate);
        if (rate != null && rate >= 0 && rate <= 1) ppsFee = Math.round(rate * 10000) / 100;
      }
      const pps = /^(PPS|FPPS)/i.test(payout || "");
      // The chain's 24h count by the pool's payout addresses (our node, chainstats.js) wins over the pool's own; a SOLO
      // row's blocks pay its miners, so it keeps its own.
      const scanned = !solo && Number.isSafeInteger(r.chainBlocks) && r.chainBlocks >= 0 ? r.chainBlocks : null;
      let perDay = scanned ??
        (r.blocks != null && r.sampleDays > 0 ? r.blocks / r.sampleDays : null);
      const reward = network?.reward;
      let theoretical = reward > 0 && network?.difficulty24h > 0
        ? reward * 86400 * 1e15 / (network.difficulty24h * WORK)
        : network?.prlPerTHDay != null ? network.prlPerTHDay * 1000 : null;
      // A day's blocks over the day's hashrate where the pool states it (Pearlhash.io, its first days still climbing:
      // 5 blocks were 56% of theory against its 5-minute rate, 96% against its 24-hour one), else the current one. Once
      // our own record holds the day, alignDayYield prices the day by it.
      const dayHash = positive(r.dayHashrate) && !(ceiling && r.dayHashrate > ceiling) ? r.dayHashrate : hash;
      let earnings = pps
        ? theoretical
        : dayHash > 0 && reward > 0 && perDay != null
          ? (perDay * reward) / (dayHash / 1e15)
          : null;
      let sample = scanned ?? r.blocks;
      let sampleDays = scanned != null ? 1 : r.sampleDays;
      const rolling = Array.isArray(fortune?.pool_stats?.rolling_stats) ? fortune.pool_stats.rolling_stats : [];
      const day = rolling.find((p) => num(p.hours) === 24);
      if (isFortune && fortune) {
        hash = positive(rolling.find((p) => num(p.hours) === 1)?.hashrate) || hash;
        if (positive(day?.hashrate)) {
          hash ||= positive(day.hashrate);
          if (scanned == null) {
            perDay = count(day.block_count);
            sample = perDay;
            sampleDays = 1;
          }
          earnings = num(day.total_coins) != null && num(day.total_coins) >= 0
            ? num(day.total_coins) / (num(day.hashrate) / 1e15) : null;
          theoretical = num(day.expected_coins) != null && num(day.expected_coins) >= 0
            ? num(day.expected_coins) / (num(day.hashrate) / 1e15) : null;
        }
      }
      const payouts = isFortune ? [
        payoutComparison("PPS", ppsFee, theoretical, theoretical, true, false),
        payoutComparison("PPLNS", fee, earnings, theoretical, sample == null || sample < 20, false),
      ] : [
        // Peryn's PPS+ (its default) beside its PPLNS, priced like PF's PPS.
        ...(isPeryn && !pps && perynData.ppsFee != null ? [payoutComparison("PPS+", perynData.ppsFee, theoretical, theoretical, true, false)] : []),
        // Another pool's PPS beside its shared scheme (Pearlhash.io, Lucky Pool), the same way.
        ...(!isPeryn && !pps && !solo && sidePPSFee != null ? [payoutComparison("PPS", sidePPSFee, theoretical, theoretical, true, false)] : []),
        payoutComparison(payout, fee, earnings, theoretical, pps || sample == null || sample < 20, solo),
      ];
      const bonus = !solo && Object.hasOwn(MERGE_BONUS, r.name) ? MERGE_BONUS[r.name] : null;
      if (bonus) for (const p of payouts) p.mergeBonus = { ...bonus };
      if (isPeryn && (foundingOpen || foundingClosed)) for (const p of payouts) if (Object.hasOwn(PERYN_FOUNDING, p.scheme)) {
        if (foundingOpen) p.founding = { ...PERYN_FOUNDING[p.scheme], closes: PERYN_FOUNDING_CLOSES };
        else p.foundingClosed = { ...PERYN_FOUNDING[p.scheme] };
      }
      const lastTimes = [positive(r.lastBlockTime), positive(r.chainLastBlock), isPeryn ? perynData.lastBlockTime : null].filter(Boolean);
      return {
        id: r.url || r.name,
        name: r.name + (solo ? " SOLO" : ""),
        url: r.url,
        hashrate: hash,
        share:
          hash != null && network?.hashrate > 0
            ? hash / network.hashrate
            : null,
        miners:
          r.name === "Kryptex" && kryptex && !solo
            ? count(kryptex.miners)
            : r.miners,
        fee,
        scheme: payout,
        solo,
        pps,
        blocksPerDay: perDay,
        blocksSample: sample,
        sampleDays,
        ...(scanned != null ? { blocksSource: r.chainSource === "prlscan" ? "prlscan" : "chain" } : {}),
        earningsPerPH: earnings,
        theoreticalEarningsPerPH: theoretical,
        yieldRatio: !solo && !pps && theoretical > 0 && earnings != null ? earnings / theoretical : null,
        payouts,
        // From our own hourly record (hashhistory.js), attached once the snapshot's readings are in it.
        history: [],
        averageHashrate7d: null,
        lastBlockTime: lastTimes.length ? Math.max(...lastTimes) : null,
        lifetimeBlocks: Number.isSafeInteger(r.lifetimeBlocks) ? r.lifetimeBlocks : isPeryn ? perynData.lifetimeBlocks : null,
        trustworthy:
          !solo &&
          !pps &&
          sample >= 20 &&
          earnings != null,
        source: r.source,
        hashFromPoolAPI,
        feeFromPoolAPI,
        devFee: r.name === "HeroMiners" ? 3 : null,
      };
    })
    .sort((a, b) => (b.hashrate ?? -1) - (a.hashrate ?? -1));
}

/// prlscan (api.prlscan.com/v1/pools): each pool's payout address and its 24h blocks counted on the chain by it. The
/// stand-in for our node (owner, 2026-11-18): over the same 24 hours the two agreed on all 11 pools, so our node's
/// counts are the ones shown and prlscan's only where our node can't count (its list missing, stale or not reaching
/// back a day, or the pool's address unknown to us). Each snapshot checks one against the other in the log, where a
/// pool's new payout address shows up. A reply older than 30 minutes, or from the future, is none.
const PRLSCAN_POOLS = "https://api.prlscan.com/v1/pools";
export function prlscanPools(o, t = now()) {
  const at = typeof o?.updated_at === "string" ? Date.parse(o.updated_at) / 1000 : NaN;
  if (!Number.isFinite(at) || at > t + 300 || t - at > 1800 || !Array.isArray(o.items)) return null;
  return { at, items: o.items.flatMap((p) => {
    const url = safeURL(p?.website_url), blocks = p?.blocks_24h;
    const last = typeof p?.last_block_at === "string" ? Date.parse(p.last_block_at) / 1000 : NaN;
    return url && Number.isSafeInteger(blocks) && blocks >= 0 ? [{ url, blocks,
      address: typeof p.address === "string" && p.address.length <= 120 ? p.address : null,
      last: Number.isFinite(last) && last > 0 ? last : null }] : [];
  }) };
}
/// A listed pool's prlscan entry on its host, else the one pool of its name (Kryptex is pool.kryptex.com there); none
/// when two could be it.
function prlscanByHost(scan, url) {
  if (!scan || !safeURL(url)) return null;
  const host = (u) => new URL(u).hostname.toLowerCase();
  const same = scan.items.filter((p) => samePool(p.url, url)), exact = same.filter((p) => host(p.url) === host(url));
  return exact.length === 1 ? exact[0] : !exact.length && same.length === 1 ? same[0] : null;
}
/// A listed pool's prlscan entry: the one crediting an address our owners give the pool, else prlscanByHost.
export function prlscanFor(scan, owners, id, url = id) {
  if (!scan) return null;
  const mine = scan.items.filter((p) => p.address && owners?.[p.address] === id);
  return mine.length === 1 ? mine[0] : prlscanByHost(scan, url);
}
/// Where prlscan and our node disagree, for the log: an address prlscan credits a listed pool with that our owners
/// don't give it, and a 24h count that differs over prlscan's own 24 hours (where our node's list covers them).
export function prlscanMismatches(scan, node, owners, rows, t = now()) {
  const out = [];
  for (const r of rows) {
    const entry = prlscanByHost(scan, r.url);
    if (!entry) continue;
    if (entry.address && owners?.[entry.address] !== r.url)
      out.push(`${r.name}: prlscan credits ${entry.address}, our owners ${owners?.[entry.address] ? `give it to ${owners[entry.address]}` : "don't know it"}`);
    // A pool none of whose addresses we know has no count of ours to compare (the line above says so).
    const known = Object.values(owners || {}).includes(r.url);
    const ours = known ? blocksBetween(node, owners, r.url, scan.at - 86400, scan.at, t) : null;
    if (ours != null && ours !== entry.blocks) out.push(`${r.name}: 24h blocks prlscan ${entry.blocks}, our node ${ours}`);
  }
  return out;
}

function samePool(a, b) {
  if (!safeURL(a) || !safeURL(b)) return false;
  const ah = new URL(a).hostname.toLowerCase(), bh = new URL(b).hostname.toLowerCase();
  return ah === bh || (!!pretty(a, "") && pretty(a, "") === pretty(b, ""));
}

/// A pool paid from its blocks: its 24h yield is its blocks over the blocks its work was worth in those 24 hours (the
/// luck bookkeeping's 24h expected blocks), not over today's hashrate × 24 h. Peryn's hashrate fell for part of
/// 2026-11-22/23 (a node outage): 24 blocks read as 61% of theory against 7.88 EH/s, 82% against its day's work
/// (user: 出块那么少，但是PPLNS却那么高). Pearl Fortune's day is its own 24h averages, and a multi-day count keeps its own.
export function alignDayYield(snapshot) {
  return { ...snapshot, rows: (snapshot.rows || []).map((row) => {
    const dayLuck = row.luck?.["24h"], expected = num(dayLuck?.expectedBlocks), blocks = num(row.blocksPerDay), theory = num(row.theoreticalEarningsPerPH);
    if (row.solo || row.pps || row.name === "Pearl Fortune" || row.sampleDays !== 1 || row.yieldRatio == null ||
        !(expected > 0) || blocks == null || blocks < 0 || !(theory > 0)) return row;
    const covered = num(dayLuck?.covered);
    const expected24h = covered != null && covered > 0 && covered < 86400 ? expected * (86400 / covered) : expected;
    const before = row.earningsPerPH, ratio = blocks / expected24h, earnings = theory * ratio;
    return { ...row, earningsPerPH: earnings, yieldRatio: ratio,
      payouts: row.payouts?.map((p) => p.grossPerPH === before && !/^(PPS|FPPS)/i.test(p.scheme || "") ? { ...p, grossPerPH: earnings } : p) };
  }) };
}

export function payoutComparison(scheme, fee, gross, theoretical, estimated, solo) {
  return {
    scheme, fee, grossPerPH: gross, estimated, solo,
    // The server attaches settlement measurements and PPLNS estimates after reading its snapshot.
    realFeePercent: null,
  };
}

async function get(url, db, budget, headers = {}) {
  if (!(await reserveBudget(db, budget, 1, now()))) throw new Error("busy");
  const r = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
      accept: "*/*",
      ...headers,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  if (r.status !== 200) throw Object.assign(new Error("upstream"), { status: r.status });
  return readCapped(r, MAX_BODY);
}
// Every failed feed is logged with what went wrong, and a pool's own API gets one more try a second later:
// on 2026-10-21 about one snapshot in twenty lost Pearl Fortune's summary while the same six reads, run from
// seven regions for 90 minutes, never failed.
export const FEED_RETRY_MS = 1000;
async function feed(name, read, retry = false) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (e) {
      const detail = e?.status != null ? `HTTP ${e.status}` : `${e?.name || "Error"}: ${e?.message || e}`;
      console.warn(`overview feed failed: ${name}, attempt ${attempt}, ${detail.slice(0, 160)}`);
      if (!retry || attempt > 1) throw e;
      await new Promise((resolve) => setTimeout(resolve, FEED_RETRY_MS));
    }
  }
}
const HERO_STATS = "https://pearl.herominers.com/api/stats";
const LUCKY_STATS = "https://pearl.luckypool.io/api/stats";
const JETSKI_STATS = "https://pearl.jetskipool.ai/api/stats";
const ALPHA_STATS = "https://pearl.alphapool.tech/api/stats";
const F2POOL_HOME = "https://www.f2pool.com/";
const SKY_OVERVIEW = "https://api.main.skypool.xyz/v1/prl/overview";
const SKY_CONFIG = "https://api.main.skypool.xyz/v1/prl/config";
const SKY_BLOCKS = "https://api.main.skypool.xyz/v1/prl/blocks?limit=10";
const PEARLHASH_IO_STATS = "https://pearlhash.io/api/v1/pearl/pool";
/// The heights other pools' replies in this snapshot say they found (row id → heights): Peryn's recent blocks, AlphaPool's
/// and skypool's, SOLO and lost ones left out. With the block lists the luck bookkeeping reads they name each pool's
/// payout address (pplns.js learnOwners).
export function listedBlocks({ peryn, alpha, skyBlocks } = {}) {
  const heights = (list, keep = () => true) => (Array.isArray(list) ? list : []).filter((b) => b && keep(b))
    .map((b) => b.height).filter((h) => Number.isSafeInteger(h) && h > 0);
  return {
    [PERYN_URL]: heights(peryn?.blocks?.recent, (b) => !/^(orphan|reject)/i.test(typeof b.status === "string" ? b.status : "")),
    "https://pearl.alphapool.tech/": heights(alpha?.recentBlocks, (b) => b.is_solo !== true),
    "https://pool.skypool.org/": heights(skyBlocks?.data?.items, (b) => b.solo !== true && !/orphan|reject/i.test(String(b.status ?? ""))),
  };
}
/// The block at our node's tip, from our Blockbook (with its key), else the official one: its difficulty and coinbase.
async function tipBlock(env, node) {
  const height = node?.tip?.height;
  if (!Number.isSafeInteger(height) || height <= 0) return null;
  for (const [, base, headers] of indexers(env)) {
    try {
      if (!(await reserveBudget(env.DB, "Blockbook", 1, now()))) return null;
      const o = await blockbookJSON(base, `/api/v2/block/${height}`, { headers });
      if (o.height === height) return o;
    } catch { /* the next one */ }
  }
  return null;
}
/// A read that only adds to a row (a fee, a count): failing, it is logged and the snapshot stays whole; what went
/// wrong goes to `missed` (name → error), for 数据源掉线提醒.
const optional = (name, read, missed) => read().catch((e) => {
  console.warn(`overview feed failed: ${name}, ${e?.status != null ? `HTTP ${e.status}` : `${e?.name || "Error"}: ${e?.message || e}`}`);
  missed?.set(name, e);
  return null;
});
/// The first replies of a snapshot, in order: our node's blocks, then each listed pool's own API (by its row's name).
const SNAPSHOT_READS = ["node blocks", "Kryptex", "HeroMiners", "Lucky Pool", "Pearl Fortune", "Peryn", "F2Pool", "Jetski",
  "skypool.org", "AlphaPool", "Pearlhash.io"];
const OPTIONAL_READS = ["Pearl Fortune fee rate", "Peryn launch", "skypool config", "skypool blocks", "prlscan"];
/// What one snapshot's reads say for 数据源掉线提醒 (health.js): a listed pool worked if its row got a hashrate from
/// its reply (a reply it no longer fills is as broken as none), each other read if it answered, our node's network
/// figures if chainNetwork could make them (`chain`). A read our own budget held back ("busy") was never made;
/// delisted pools aren't watched.
export function snapshotHealth(replies, rows, missed, chain) {
  const busy = (e) => e?.message === "busy";
  const out = [];
  SNAPSHOT_READS.forEach((name, i) => {
    const r = replies[i];
    if (!r || (r.status === "rejected" && busy(r.reason))) return;
    if (!i) return void out.push(["feed:node blocks", r.status === "fulfilled", r.reason]);
    const row = rows.find((x) => x.name === name);
    out.push([`pool:${name}`, row?.hashrate != null, r.status === "rejected" ? r.reason : "no hashrate in its reply"]);
  });
  for (const name of OPTIONAL_READS) if (!busy(missed.get(name))) out.push([`feed:${name}`, !missed.has(name), missed.get(name)]);
  out.push(["network", chain != null, "no network figures from our node"]);
  return out;
}
const fetchJSONFor = (db) => (url, budget) => get(url, db, budget).then(JSON.parse);
/// `delisted`: the owner's delisted view (index.js, X-Delisted-View) — the rows of pools delisted at their owner's
/// request stay in the reply, and so do Peryn's Real Cost tiers (realfees.js ownerOnly); every other reader gets neither.
export async function overview(env, ctx, rollingCost = false, delisted = false) {
  try {
    // What this snapshot read that the luck bookkeeping reads too, so it isn't fetched twice.
    let prefetched = null;
    // The bookkeeping reads more block lists and doesn't hold up this reply: handed to waitUntil
    // (its windows reach readers from the next request on).
    let claims = {}, carried = new Set();
    const record = (value) => {
      const work = recordPPLNSSnapshot(env.DB, value, fetchJSONFor(env.DB), prefetched, claims, carried)
        .catch(() => console.warn("public PPLNS sample unavailable"));
      if (ctx?.waitUntil) ctx.waitUntil(work); else return work;
    };
    const response = await cached("pools/overview-v3", 30, ctx, () => sharedSnapshot(env.DB, async () => {
      const missed = new Map();
      const replies = await Promise.allSettled([
        // Every main-chain block of the last 8 days with the address it pays, from our own node.
        feed("node blocks", () => get(NODE_BLOCKS, env.DB, "overview-node").then(JSON.parse), true),
        feed("Kryptex", () => get(`${KRYPTEX_API}/v1/pool/stats`, env.DB, "Kryptex").then(JSON.parse), true),
        feed("HeroMiners", () => get(HERO_STATS, env.DB, "HeroMiners").then(JSON.parse), true),
        feed("Lucky Pool", () => get(LUCKY_STATS, env.DB, "Lucky Pool").then(JSON.parse), true),
        feed("Pearl Fortune", () => get("https://pearlfortune.org/api/v1/summary", env.DB, "Pearl Fortune")
          .then(JSON.parse).then((o) => o?.data || null), true),
        feed("Peryn", () => get(PERYN_STATS, env.DB, "Peryn").then(JSON.parse), true),
        feed("F2Pool", () => get(F2POOL_HOME, env.DB, "F2Pool", { "accept-language": "en" }), true),
        feed("Jetski", () => get(JETSKI_STATS, env.DB, "Jetski").then(JSON.parse), true),
        feed("skypool", () => get(SKY_OVERVIEW, env.DB, "skypool").then(JSON.parse), true),
        feed("AlphaPool", () => get(ALPHA_STATS, env.DB, "AlphaPool").then(JSON.parse), true),
        feed("Pearlhash.io", () => get(PEARLHASH_IO_STATS, env.DB, "Pearlhash.io").then(JSON.parse), true),
        // Pearl Fortune's PPS fee is not in its summary: without it the row keeps FORTUNE_PPS_FEE.
        optional("Pearl Fortune fee rate", () => get("https://pearlfortune.org/api/v1/stats/pool-fee-rate", env.DB, "Pearl Fortune")
          .then(JSON.parse).then((o) => o?.data || null), missed),
        // Whether Peryn's Founding Miner sign-ups are open: without it its founding terms are left out until the
        // closing day is over.
        optional("Peryn launch", () => get(PERYN_LAUNCH, env.DB, "Peryn").then(JSON.parse), missed),
        // skypool's terms: without them its row keeps LISTED_POOLS'. Its blocks: which address it pays (learnOwners).
        optional("skypool config", () => get(SKY_CONFIG, env.DB, "skypool").then(JSON.parse), missed),
        optional("skypool blocks", () => get(SKY_BLOCKS, env.DB, "skypool").then(JSON.parse), missed),
        // prlscan's 24h counts: where our node can't count, and to check it against.
        optional("prlscan", () => get(PRLSCAN_POOLS, env.DB, "overview-prlscan").then(JSON.parse), missed),
        // PearlHash, delisted (DELISTED_READ): its failure marks nothing partial, as its row reaches no public reply.
        optional("PearlHash", () => get(PEARLHASH_STATS, env.DB, "PearlHash").then(JSON.parse)),
      ]);
      const [node, kryptex, hero, lucky, fortune, peryn, f2pool, jetski, sky, alpha, pearlhashIO, fortuneFees, perynLaunch, skyConfig, skyBlocks,
        prlscan, pearlhash] = replies.map((r) => (r.status === "fulfilled" ? r.value : null));
      prefetched = { [NODE_BLOCKS]: node, [HERO_STATS]: hero, [LUCKY_STATS]: lucky, [JETSKI_STATS]: jetski, [PEARLHASH_STATS]: pearlhash,
        [PERYN_STATS]: peryn };
      claims = listedBlocks({ peryn, alpha, skyBlocks });
      const ts = now();
      // The tip block (difficulty, coinbase) from our own Blockbook, else the official one; the difficulty's week
      // from the chain samples; the pools' payout addresses and lifetime counts from what the bookkeeping keeps.
      const [tip, samples, owners, hourly] = await Promise.all([tipBlock(env, node), readDifficulty(env.DB, ts), readOwners(env.DB), readHashHistory(env.DB)]);
      const chain = chainNetwork({ node, tip, samples }, ts), network = chain || kryptexNetwork(kryptex);
      const byPool = poolChainBlocks(node, owners, ts), counts = await recordPoolBlocks(env.DB, node, owners);
      const scan = prlscanPools(prlscan, ts);
      // A pool whose own read failed this time keeps its latest hourly mean of the last two hours (Pearl Fortune
      // answers 403 to about one snapshot in twenty); it is not recorded again as a reading.
      carried = new Set();
      const read = ownPoolRows({ kryptex, hero, lucky, fortune, peryn, f2pool, jetski, sky, skyConfig, alpha, pearlhash, pearlhashIO }, ts);
      await noteHealth(env.DB, snapshotHealth(replies, read, missed, chain), ts);
      const own = read.map((r) => {
        const kept = r.hashrate == null ? recentHashrate(hourly?.stored, r.url, ts) : null;
        if (kept != null) carried.add(r.url);
        // Our node's count, else prlscan's (its entry for an address our owners give the pool, else on its host).
        const chain = byPool.get(r.url), entry = chain?.day == null ? prlscanFor(scan, owners, r.url) : null;
        return { ...r, ...(kept != null ? { hashrate: kept } : {}),
          chainBlocks: chain?.day ?? entry?.blocks ?? null, chainSource: chain?.day != null ? "chain" : entry ? "prlscan" : null,
          chainLastBlock: chain ? chain.last : entry?.last ?? null, lifetimeBlocks: lifetimeOf(counts, r.url) };
      });
      for (const m of prlscanMismatches(scan, node, owners, own, ts)) console.warn(`prlscan check: ${m}`);
      const built = buildOverview(own, network, {
        kryptex,
        hero,
        lucky,
        fortune,
        fortuneFees,
        peryn,
        perynLaunch,
      });
      // No listed pool read this time: nothing to show that the last snapshot doesn't show better.
      if (!built.some((r) => r.hashrate != null && !carried.has(r.id) && !delistedRow(r))) throw new Error("upstream");
      const hours = await recordHashrates(env.DB, built.filter((r) => !carried.has(r.id)), ts, hourly);
      const rows = built.map((r) => ({ ...r, ...hashTrend(hours, r.id, ts) }));
      return {
        ok: true,
        schemaVersion: 1,
        ts,
        // The value 2.1 apps read as "24h counts, one-day samples" (any other reads as miningpoolstats' 1,000 blocks);
        // nothing comes from lordofpearls since 2026-11-18.
        source: "lordofpearls",
        network,
        rows,
        partial:
          replies.some((r) => r.status === "rejected") ||
          !network,
        stale: !!network && now() - network.ts > 900,
      };
    }, record));
    if (!response.ok) return response;
    const snapshot = await response.json();
    // A delisted pool's row is stored with the rest: only the delisted view keeps it.
    if (Array.isArray(snapshot.rows) && !delisted) snapshot.rows = snapshot.rows.filter((r) => !delistedRow(r));
    let measurements = [], luck = { pplns: [], luck: new Map() };
    try { measurements = await readRealFees(env.DB); } catch {}
    try { luck = await readPoolLuck(env.DB); } catch {}
    return json(alignDayYield(attachLuck(attachRealFees(snapshot, measurements, luck.pplns, rollingCost, delisted), luck.luck)));
  } catch {
    return json({ ok: false, error: "upstream" }, 502);
  }
}

// D1 holds one public snapshot across edge regions, Web sessions and app installs.
// The atomic lease prevents different regions from polling the same nine feeds
// at once. Neither cache key includes an address, account or installation ID.
const SNAPSHOT_KEY = "public:overview:v1";
const LEASE_KEY = "public:overview:lease:v1";
const FRESH_SECONDS = 300;
const FALLBACK_SECONDS = 1800;
const LEASE_SECONDS = 30;
/// `record(value)` runs after a new snapshot is stored (the luck bookkeeping); it may hand its
/// work to waitUntil and return at once.
export async function sharedSnapshot(db, build, record = (value) => recordPPLNSSnapshot(db, value, fetchJSONFor(db))) {
  const read = async () => {
    const stored = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(SNAPSHOT_KEY).first();
    try {
      const value = JSON.parse(stored?.v || "null");
      return value?.ok === true && value.schemaVersion === 1 && Number.isFinite(value.ts) &&
        value.ts > 0 && value.ts <= now() + 60 && Array.isArray(value.rows) &&
        (value.rows.length || value.network) ? value : null;
    } catch { return null; }
  };
  const reply = (value, degraded = false) => ({ ...value,
    stale: degraded || !!value.stale || (!!value.network?.ts && now() - value.network.ts > 900),
    partial: degraded || !!value.partial,
  });
  const previous = await read();
  if (previous && now() - previous.ts < FRESH_SECONDS) return reply(previous);
  const token = crypto.randomUUID();
  const lease = await db.prepare(`INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)
    ON CONFLICT(k) DO UPDATE SET v = excluded.v, ts = excluded.ts WHERE kv.ts <= ?`)
    .bind(LEASE_KEY, token, now(), now() - LEASE_SECONDS).run();
  if (!lease.meta.changes) {
    if (previous && now() - previous.ts <= FALLBACK_SECONDS) return json(reply(previous, true));
    // Cold deployment: briefly allow the current owner to finish instead of polling
    // the upstream feeds a second time. A retry remains possible if it is slower.
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const value = await read();
      if (value && now() - value.ts < FRESH_SECONDS) return reply(value);
    }
    throw new Error("busy");
  }
  try {
    // Another owner may have completed between our first read and lease acquisition.
    const current = await read();
    if (current && now() - current.ts < FRESH_SECONDS) return reply(current);
    const value = await build();
    if (!value?.ok || !Array.isArray(value.rows) || (!value.rows.length && !value.network)) throw new Error("upstream");
    if (previous?.rows.length && !value.rows.length) throw new Error("upstream");
    await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES (?, ?, ?)")
      .bind(SNAPSHOT_KEY, JSON.stringify(value), value.ts).run();
    // The pools' own block lists (each block's effort) take luck out of the cost estimate.
    try { await record(value); }
    catch { console.warn("public PPLNS sample unavailable"); }
    return value;
  } catch (error) {
    if (previous && now() - previous.ts <= FALLBACK_SECONDS) return json(reply(previous, true));
    throw error;
  } finally {
    await db.prepare("DELETE FROM kv WHERE k = ? AND v = ?").bind(LEASE_KEY, token).run();
  }
}
