// HeroMiners PPS+ Real Cost. HeroMiners' new pool (2026-11-18) started on PROP 1% and said it would move to PPS+ 1%
// once its first blocks were paid. Its /api/stats config states the scheme in `rewardScheme`: "prop" so far; its own
// site reads "pps+" or "ppsp" as PPS+ (minerDashboardData: `e === "pps+" || e === "ppsp"`).
//
// Under PPS+, each round a miner had shares in is listed on its /api/stats_address `unlocked` (once the block matures,
// ~100 blocks): its score (accepted share work, in the pool's units of 2^32 hashes), the share earnings credited as it
// mined (`ppsEarned`), and its part of the block's fees (the round's reward, added at maturity). Real Cost =
// 1 − credited ÷ the chain's subsidy for that work, over the latest five complete UTC days, as for the other PPS pools
// (realfees.js). A day's rounds are the ones whose blocks were found that day: each round's credit and work go
// together, so where a round crosses midnight moves both, never their ratio.
//
// The list holds about the last 100 rounds, about five days at 20 blocks a day, so the rounds of a few payout
// addresses are kept between hourly reads (a private kv row; addresses never reach public JSON). All of it stays
// idle while the pool states any other scheme.
import { readCapped, MAX_BODY, UA, sanitizeTarget } from "./pools.js";
import { reserveBudget } from "./poolstats.js";
import { now } from "./http.js";
import { expectedEarnings, validMeasurement, perynPayees } from "./realfees.js";

export const HERO_POOL = "HeroMiners";
const STATS = "https://pearl.herominers.com/api/stats";
const ADDRESS = (a) => `https://pearl.herominers.com/api/stats_address?address=${encodeURIComponent(a)}&longpoll=false`;
const TX = "https://blockbook.pearlresearch.ai/api/v2/tx/";
const DAY = 86400, DAYS = 5, MIN_DAYS = 2, UNIT = 2 ** 32, COIN = 1e8;
/// Addresses followed at once, rounds kept per address, payout transactions read for new ones, new ones tried an hour.
const SAMPLES = 3, KEEP = 8 * DAY, PAYMENTS = 2, TRIES = 3;
/// A miner's reply grows with its workers: a farm's runs to megabytes (16 MB for one on 2026-11-20), a few rigs' to
/// tens of kilobytes. A larger one is not followed, nor is an address that would not do, for a day.
const ADDRESS_BODY = 1_000_000, SKIP = DAY, SKIPPED = 200;
/// An address with no round (pending or matured) for this long has stopped mining here and is replaced.
const IDLE = 12 * 3600;
/// A round's work is spread over the time since the address's previous round, at most this long before its block.
const SPAN = 3 * 3600;
export const HERO_FEES_KEY = "public:realfees:HeroMiners";
export const HERO_SAMPLES_KEY = "realfees:hero-samples";
const LEASE_KEY = "realfees:lease:HeroMiners";
const oldestEnd = (t) => Math.floor(t / DAY) * DAY - DAY;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const amount = (v) => (typeof v === "number" || typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;

/// HeroMiners' own scheme name → ours: "pps+" / "ppsp" are PPS+; anything else upper-cased ("prop" → "PROP").
export function heroSchemeName(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim().toLowerCase();
  return s === "pps+" || s === "ppsp" ? "PPS+" : s.toUpperCase();
}

/// One stats_address reply → its matured rounds [height, time, hashes, credited PRL, 1 when PPS+ (else 0)], oldest
/// first, and when it last had a round at all (pending ones too), or null for a reply that is not a miner's.
/// Pearl's line (HeroMiners' parser with pre 0, mid 1): height : hash : difficulty : block reward : reward : shares :
/// round shares : status : nonce : region : scheme : round shares : score : round score : fee % : effort : ppsEarned
/// (effort, scaled by 1e16, was inserted before ppsEarned on 2026-12-05). A SOLO round has a round score of 1 or one
/// starting with "s".
export function heroRounds(o) {
  if (!o || typeof o !== "object" || o.error || !o.stats) return null;
  const rounds = [], list = Array.isArray(o.unlocked) ? o.unlocked : [];
  let last = 0;
  for (let i = 0; i + 1 < list.length; i += 2) {
    const p = String(list[i]).split(":"), time = Number(list[i + 1]), height = Number(p[0]);
    if (p.length < 13 || !Number.isSafeInteger(height) || height <= 0 || !Number.isSafeInteger(time) || time <= 0) continue;
    const roundScore = String(p[13] ?? "");
    if (/^s/i.test(roundScore) || Number(roundScore) === 1) continue;
    const status = p[7], score = amount(p.length > 13 ? p[12] : p[5]), reward = amount(p[4]);
    if ((status !== "unlocked" && status !== "orphaned") || score == null || reward == null) continue;
    last = Math.max(last, time);
    const feePct = p.length > 14 && p[14] !== "" ? amount(p[14]) : null;
    const earned = heroSchemeName(p[10]) === "PPS+" && p.length > 16 && p[16] !== "" &&
      (feePct == null || feePct <= 100) ? amount(p[16]) : null;
    // An orphaned block pays no fees; its shares were paid as they came.
    rounds.push([height, time, score * UNIT, earned == null ? 0 : (earned + (status === "unlocked" ? reward : 0)) / COIN, earned == null ? 0 : 1]);
  }
  for (const b of Array.isArray(o.unconfirmed) ? o.unconfirmed : []) {
    const time = Number(b?.time);
    if (Number.isSafeInteger(time) && time > 0) last = Math.max(last, time);
  }
  rounds.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { rounds: rounds.filter((r, i) => !i || r[0] !== rounds[i - 1][0] || r[1] !== rounds[i - 1][1]), last };
}

/// Adds a read to an address's kept rounds. The read must share at least one round height with what is kept, or
/// rounds between them may be missing and the address starts again from this read. `since` is the oldest round the
/// kept list runs on from without a gap.
export function mergeHeroRounds(kept, read, t) {
  const fresh = read?.rounds || [];
  if (!fresh.length) return kept?.rounds?.length ? kept : { since: null, rounds: [] };
  const keptHeights = new Set(kept?.rounds?.map((r) => r[0]) || []);
  const joins = keptHeights.size > 0 && fresh.some((r) => keptHeights.has(r[0]));
  const byKey = new Map(joins ? kept.rounds.map((r) => [`${r[0]}:${r[1]}`, r]) : []);
  for (const r of fresh) byKey.set(`${r[0]}:${r[1]}`, r);
  const rounds = [...byKey.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).filter((r) => r[1] >= t - KEEP);
  return { since: rounds.length ? rounds[0][1] : null, rounds };
}

/// The latest complete UTC window (up to five days, at least MIN_DAYS while history accumulates) over the addresses
/// whose kept rounds cover it: each must run on from before the window (so none of its rounds there is missing), have
/// a matured round after it (so all of them have matured), and be PPS+ in every round in it (a window across the switch
/// is not). `expected(interval)` is the chain's subsidy for { start, end, hashrate } (realfees.js expectedEarnings over
/// our network samples).
export function heroMeasurement(samples, expected, t = now()) {
  for (const end of [Math.floor(t / DAY) * DAY, oldestEnd(t)]) {
    for (let spanDays = DAYS; spanDays >= MIN_DAYS; spanDays--) {
      const start = end - spanDays * DAY;
      let netPRL = 0, expectedPRL = 0, addresses = 0, rounds = 0;
      const days = new Set();
      for (const s of samples) {
        const list = s?.rounds || [];
        if (!(s?.since < start) || !list.length || !(list.at(-1)[1] >= end)) continue;
        const inWindow = list.map((r, i) => [r, list[i - 1]]).filter(([r]) => r[1] >= start && r[1] < end);
        if (inWindow.some(([r]) => r[4] !== 1)) continue;
        let net = 0, exp = 0, ok = true;
        const addrDays = new Set();
        for (const [r, prev] of inWindow) {
          const from = Math.max(prev ? prev[1] : r[1] - SPAN, r[1] - SPAN), span = r[1] - from;
          let e;
          try { e = span > 0 ? expected({ start: from, end: r[1], hashrate: r[2] / span }) : null; } catch { e = null; }
          if (!finite(e) || e < 0) { ok = false; break; }
          net += r[3]; exp += e;
          if (r[2] > 0) addrDays.add(Math.floor(r[1] / DAY) * DAY);
        }
        if (!ok || !(exp > 0)) continue;
        for (const d of addrDays) days.add(d);
        netPRL += net; expectedPRL += exp; addresses++; rounds += inWindow.length;
      }
      const o = { pool: HERO_POOL, scheme: "PPS+", netPRL, expectedPRL, start, end, measuredAt: t, estimated: true,
        sampleCount: spanDays, activeDays: days.size, addresses, rounds, theoryBasis: "hashrate_chain" };
      if (addresses && validMeasurement(o, t)) return o;
    }
  }
  throw new Error("no_complete_window");
}

async function getJSON(env, url, max = MAX_BODY) {
  if (!await reserveBudget(env.DB, HERO_POOL, 1, now())) throw new Error("busy");
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (r.status !== 200) throw new Error("upstream");
  return JSON.parse(await readCapped(r, max));
}
const address = (a) => sanitizeTarget(HERO_POOL, a) === a;
const SAMPLES_VERSION = 2;
/// The kept row: { v: 2, ppsAt (when the pool was first seen on PPS+), samples: [{ addr, since, rounds }], skip: [[addr, until]] }.
/// A row from an older schema (v: 1, before effort was inserted before ppsEarned on 2026-12-05) drops its stored rounds
/// and resets any cached measurement so poisoned rounds cannot linger in the five-day window.
function readKept(v, t) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  const reset = !!o && o.v !== SAMPLES_VERSION;
  return { reset, ppsAt: finite(o?.ppsAt) && o.ppsAt <= t ? o.ppsAt : t,
    samples: !reset && Array.isArray(o?.samples) ? o.samples.filter((s) => address(s?.addr) && Array.isArray(s.rounds)) : [],
    skip: Array.isArray(o?.skip) ? o.skip.filter((x) => Array.isArray(x) && address(x[0]) && finite(x[1]) && x[1] > t) : [] };
}
/// Whether an address mines PPS+ here: a matured round found an hour or more after the pool was first seen on PPS+
/// that is not PPS+ says it does not (HeroMiners may let a miner keep PROP).
const notPPS = (rounds, ppsAt) => rounds.some((r) => r[1] >= ppsAt + 3600 && r[4] !== 1);

// Hourly, from the minute cron (index.js, after refreshRealFees), under its own lease. A failed read keeps the last
// figure only while it is still current, deletes it once it is history, and tries again five minutes later.
export async function refreshHeroFees(env) {
  const t = now(), token = crypto.randomUUID();
  const lease = await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?)
    ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts WHERE kv.ts<=?`)
    .bind(LEASE_KEY, token, t, t - 3600).run();
  if (!lease.meta.changes) return;
  const outdated = env.DB.prepare(`DELETE FROM kv WHERE k=? AND CASE WHEN json_valid(v)
    THEN coalesce(json_extract(v, '$.end'), 0) < ? ELSE 1 END`).bind(HERO_FEES_KEY, oldestEnd(t));
  try {
    const stats = await getJSON(env, STATS);
    const scheme = heroSchemeName(stats?.config?.rewardScheme);
    if (scheme == null) throw new Error("upstream");
    if (scheme !== "PPS+") {
      // Explicitly not (or no longer) PPS+: nothing to sample, and no PPS+ figure or followed addresses are kept.
      await env.DB.batch([env.DB.prepare("DELETE FROM kv WHERE k IN (?, ?)").bind(HERO_FEES_KEY, HERO_SAMPLES_KEY)]);
      return;
    }
    const kept = readKept((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(HERO_SAMPLES_KEY).first())?.v ?? "", t);
    const { ppsAt, skip } = kept, samples = [];
    const drop = (addr) => skip.push([addr, t + SKIP]);
    for (const s of kept.samples.slice(0, SAMPLES)) {
      let read;
      try { read = heroRounds(await getJSON(env, ADDRESS(s.addr), ADDRESS_BODY)); }
      catch { if ((s.rounds.at(-1)?.[1] ?? 0) >= t - IDLE) samples.push(s); continue; } // read again next hour
      const merged = read && mergeHeroRounds(s, read, t), last = read ? Math.max(read.last, merged.rounds.at(-1)?.[1] ?? 0) : 0;
      // Gone from HeroMiners, stopped mining here, or not on PPS+: another address takes its place.
      if (!read || last < t - IDLE || notPPS(merged.rounds, ppsAt)) drop(s.addr);
      else samples.push({ addr: s.addr, ...merged });
    }
    if (samples.length < SAMPLES) {
      // New addresses from HeroMiners' latest payouts ("txid:amount:fee:payees", time, …), largest first.
      const payments = Array.isArray(stats?.pool?.payments) ? stats.pool.payments : [];
      const txids = payments.filter((_, i) => i % 2 === 0).map((p) => String(p).split(":")[0]).filter((id) => /^[0-9a-f]{64}$/.test(id)).slice(0, PAYMENTS);
      const txs = [];
      for (const id of txids) { try { txs.push(await getJSON(env, TX + id)); } catch {} }
      const passed = new Set([...kept.samples.map((s) => s.addr), ...skip.map((x) => x[0])]);
      const fresh = perynPayees(txs).filter((a) => address(a) && !passed.has(a)).slice(0, TRIES);
      for (const addr of fresh) {
        if (samples.length >= SAMPLES) break;
        let read = null;
        try { read = heroRounds(await getJSON(env, ADDRESS(addr), ADDRESS_BODY)); } catch {}
        const merged = read?.rounds.length ? mergeHeroRounds(null, read, t) : null;
        if (merged && read.last >= t - IDLE && !notPPS(merged.rounds, ppsAt)) samples.push({ addr, ...merged });
        else drop(addr);
      }
    }
    const { results: points } = await env.DB.prepare("SELECT height,ts,difficulty FROM network_samples WHERE ts>=? ORDER BY ts,height")
      .bind(oldestEnd(t) - (DAYS + 3) * DAY).all();
    const distinct = points.filter((p, i) => !i || p.ts > points[i - 1].ts);
    let found = null;
    try { found = heroMeasurement(samples, (interval) => expectedEarnings(distinct, interval), t); } catch {}
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(HERO_SAMPLES_KEY,
        JSON.stringify({ v: SAMPLES_VERSION, ppsAt, samples, skip: skip.slice(-SKIPPED) }), t),
      found ? env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(HERO_FEES_KEY, JSON.stringify(found), t)
        : kept.reset ? env.DB.prepare("DELETE FROM kv WHERE k=?").bind(HERO_FEES_KEY) : outdated,
    ]);
  } catch {
    // Never log an address or a response.
    console.warn("real-fee sample unavailable", HERO_POOL);
    await env.DB.batch([env.DB.prepare("UPDATE kv SET ts=? WHERE k=? AND v=?").bind(t - 3300, LEASE_KEY, token), outdated]);
  }
}
