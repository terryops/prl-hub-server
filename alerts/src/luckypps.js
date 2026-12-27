// Lucky Pool PPS Real Cost. Lucky Pool pays PPS (1%, since 2026-12-24) beside its PROP: a miner logs in as
// `pps:<address>`, an account of its own whose public stats (/api/stats_address?address=pps:<a>) keep two running
// totals from the day it opened: `hashes`, the difficulty of every share accepted (in units of 2^32 hashes), and what
// those shares were credited (`paid` + `unlocked` + `locked`, in grains), booked every half hour on the half hour.
// (The hashrates shown beside them run about 3% above `hashes`, 2026-12-27: they are not what is paid for.)
//
// So each hourly read is a point on two running totals, and Real Cost between any two of them = 1 − credited ÷ the
// chain's subsidy for the work: a rig that comes and goes, or an hour not read, moves both and never their ratio. It is
// taken over the latest 2..5 complete UTC days, as for the other PPS pools (realfees.js).
//
// PPS accounts are found from the pool's payouts: each run (every two hours) pays PPS in a transaction of its own
// beside PROP's. The points of a few accounts are kept in a private kv row; addresses never reach public JSON.
import { readCapped, MAX_BODY, UA, SOURCES, sanitizeTarget } from "./pools.js";
import { reserveBudget } from "./poolstats.js";
import { now } from "./http.js";
import { expectedEarnings, validMeasurement, perynPayees } from "./realfees.js";

export const LUCKY_POOL = "Lucky Pool";
const STATS = "https://pearl.luckypool.io/api/stats";
const TX = "https://blockbook.pearlresearch.ai/api/v2/tx/";
const DAY = 86400, HOUR = 3600, DAYS = 5, MIN_DAYS = 2, UNIT = 2 ** 32, COIN = 1e8;
/// Reads are hourly, this long past the hour: after the pool's half-hourly booking and its two-hourly payout run.
const OFFSET = 300;
/// Accounts followed at once, latest payouts looked through for new ones, new ones tried an hour.
const SAMPLES = 3, PAYMENTS = 4, TRIES = 4;
const KEEP = 8 * DAY, SKIP = DAY, SKIPPED = 200;
/// An account with no share for this long has stopped mining here and is replaced.
const IDLE = 12 * HOUR;
export const LUCKY_FEES_KEY = "public:realfees:Lucky Pool";
export const LUCKY_SAMPLES_KEY = "realfees:lucky-samples";
const LEASE_KEY = "realfees:lease:Lucky Pool";
const SAMPLES_VERSION = 1;

const oldestEnd = (t) => Math.floor(t / DAY) * DAY - DAY;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const count = (v) => (typeof v === "number" || typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null;
const address = (a) => sanitizeTarget(LUCKY_POOL, a) === a;

/// One PPS account's reply → { point: [time, work in hashes, credited PRL], last: its last share's time }, or null for
/// a reply that is not an account's. Work since the last booking is not credited yet: it is taken off (at the last
/// hour's rate), and the point stands at that booking.
export function luckyPoint(o, t = now()) {
  const s = o?.stats;
  if (!s || typeof s !== "object") return null;
  const hashes = count(s.hashes), money = [s.paid, s.unlocked, s.locked].map(count), last = count(s.lastShare);
  if (hashes == null || last == null || money.includes(null)) return null;
  const booked = Math.max(0, ...(Array.isArray(o.rewards) ? o.rewards : []).map((r) => count(r?.timestamp) ?? 0)) / 1000;
  let time = t, work = hashes * UNIT;
  if (last / 1000 > booked) {
    // Bookings are half an hour apart, so whatever is open was mined within the last hour.
    const rate = count(s.hashrateAvg?.["1h"]), open = Math.min(Math.max(0, t - booked), HOUR);
    if (rate == null) return null;
    time = t - open; work = Math.max(0, work - rate * open);
  }
  return { point: [Math.round(time), work, money.reduce((a, b) => a + b, 0) / COIN], last: last / 1000 };
}

/// Adds a read to an account's kept points. Both totals only grow; a read where one fell (a payout caught half way) is
/// left out, as is one that stands at a booking already read.
export function mergeLuckyPoint(points, point, t = now()) {
  const kept = (points || []).filter((p) => Array.isArray(p) && p.length === 3 && p.every(finite) && p[0] >= t - KEEP);
  const prev = kept.at(-1);
  if (!point || prev && !(point[0] > prev[0] && point[1] >= prev[1] && point[2] >= prev[2])) return kept;
  return [...kept, point];
}

/// The latest complete UTC window (up to five days, at least MIN_DAYS) over the accounts with a point within an hour of
/// both its ends. `expected(interval)` is the chain's subsidy for { start, end, hashrate } (expectedEarnings over our
/// network samples); the work between two points is spread evenly over the time between them.
export function luckyMeasurement(samples, expected, t = now()) {
  // theory[i]: what the work between points i − 1 and i was worth (NaN where our network samples do not reach).
  const accounts = samples.map((s) => {
    const points = s?.points || [];
    return { points, theory: points.map(([end, work], i) => {
      if (!i || work === points[i - 1][1]) return 0;
      const [start, before] = points[i - 1];
      try { return expected({ start, end, hashrate: (work - before) / (end - start) }); } catch { return NaN; }
    }) };
  });
  const nearest = (points, at) => points.reduce((best, p, i) =>
    Math.abs(p[0] - at) <= HOUR && (best < 0 || Math.abs(p[0] - at) < Math.abs(points[best][0] - at)) ? i : best, -1);
  for (const end of [Math.floor(t / DAY) * DAY, oldestEnd(t)]) {
    for (let spanDays = DAYS; spanDays >= MIN_DAYS; spanDays--) {
      const start = end - spanDays * DAY, days = new Set();
      let netPRL = 0, expectedPRL = 0, addresses = 0;
      for (const { points, theory } of accounts) {
        const a = nearest(points, start), b = nearest(points, end);
        if (a < 0 || b < 0) continue;
        const net = points[b][2] - points[a][2], e = theory.slice(a + 1, b + 1).reduce((sum, v) => sum + v, 0);
        if (!(e > 0)) continue;
        for (let i = a + 1; i <= b; i++)
          if (points[i][1] > points[i - 1][1]) days.add(Math.floor((points[i][0] + points[i - 1][0]) / 2 / DAY));
        netPRL += net; expectedPRL += e; addresses++;
      }
      const o = { pool: LUCKY_POOL, scheme: "PPS", netPRL, expectedPRL, start, end, measuredAt: t, estimated: true,
        sampleCount: spanDays, activeDays: Math.min(days.size, spanDays), addresses, theoryBasis: "hashrate_chain" };
      if (addresses && validMeasurement(o, t)) return o;
    }
  }
  throw new Error("no_complete_window");
}

/// A reply's JSON, or null when the pool answers that it has no such account.
async function getJSON(env, url) {
  if (!await reserveBudget(env.DB, LUCKY_POOL, 1, now())) throw new Error("busy");
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error("upstream");
  return JSON.parse(await readCapped(r, MAX_BODY));
}
const readAccount = async (env, addr, t) => luckyPoint(await getJSON(env, SOURCES[LUCKY_POOL].pps(addr)), t);

/// The kept row: { v, samples: [{ addr, last, points }], skip: [[addr, until]] }.
function readKept(v, t) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  if (o?.v !== SAMPLES_VERSION) o = null;
  return {
    samples: Array.isArray(o?.samples) ? o.samples.filter((s) => address(s?.addr) && finite(s.last) && Array.isArray(s.points)) : [],
    skip: Array.isArray(o?.skip) ? o.skip.filter((x) => Array.isArray(x) && address(x[0]) && finite(x[1]) && x[1] > t) : [],
  };
}

/// New accounts to try: payees of the latest payouts, from the one with the fewest payees (PPS, so far) and the one with
/// the most in turn, largest first. A payee without a PPS account is a PROP or SOLO miner.
async function candidates(env, passed) {
  const payments = (await getJSON(env, STATS))?.payments;
  const recent = (Array.isArray(payments) ? payments : []).filter((p) => /^[0-9a-f]{64}$/.test(p?.txHash) && count(p.payees) != null)
    .sort((a, b) => count(b.timestamp) - count(a.timestamp)).slice(0, PAYMENTS).sort((a, b) => count(a.payees) - count(b.payees));
  const lists = [];
  for (const id of new Set([recent[0], recent.at(-1)].flatMap((p) => p ? [p.txHash] : []))) {
    try { lists.push(perynPayees([await getJSON(env, TX + id)]).filter((a) => address(a) && !passed.has(a))); } catch {}
  }
  const out = new Set();
  for (let i = 0; i < TRIES; i++) for (const list of lists) if (list[i]) out.add(list[i]);
  return [...out].slice(0, TRIES);
}

/// Hourly, from the minute cron (index.js, after refreshPearlhashIOFees), under its own lease, whose time is the hour's
/// mark so reads stay OFFSET past the hour. A failed run tries again five minutes later.
export async function refreshLuckyFees(env) {
  const t = now(), mark = Math.floor((t - OFFSET) / HOUR) * HOUR + OFFSET, token = crypto.randomUUID();
  const lease = await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?)
    ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts WHERE kv.ts<=?`)
    .bind(LEASE_KEY, token, mark, t - HOUR).run();
  if (!lease.meta.changes) return;
  const outdated = env.DB.prepare(`DELETE FROM kv WHERE k=? AND CASE WHEN json_valid(v)
    THEN coalesce(json_extract(v, '$.end'), 0) < ? ELSE 1 END`).bind(LUCKY_FEES_KEY, oldestEnd(t));
  try {
    const { samples: kept, skip } = readKept((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(LUCKY_SAMPLES_KEY).first())?.v ?? "", t);
    const samples = [];
    let answered = false;
    const drop = (addr) => skip.push([addr, t + SKIP]);
    for (const s of kept.slice(0, SAMPLES)) {
      let read;
      try { read = await readAccount(env, s.addr, t); answered = true; }
      catch { if (s.last >= t - IDLE) samples.push(s); continue; } // read again next hour
      if (!read || read.last < t - IDLE) drop(s.addr);
      else samples.push({ addr: s.addr, last: read.last, points: mergeLuckyPoint(s.points, read.point, t) });
    }
    if (samples.length < SAMPLES) {
      let fresh = [];
      try { fresh = await candidates(env, new Set([...kept.map((s) => s.addr), ...skip.map((x) => x[0])])); answered = true; } catch {}
      for (const addr of fresh) {
        if (samples.length >= SAMPLES) break;
        let read;
        try { read = await readAccount(env, addr, t); } catch { continue; }
        if (read && read.last >= t - IDLE) samples.push({ addr, last: read.last, points: mergeLuckyPoint([], read.point, t) });
        else drop(addr);
      }
    }
    if (!answered) throw new Error("upstream");
    const { results: points } = await env.DB.prepare("SELECT height,ts,difficulty FROM network_samples WHERE ts>=? ORDER BY ts,height")
      .bind(t - KEEP - HOUR).all();
    const distinct = points.filter((p, i) => !i || p.ts > points[i - 1].ts);
    let found = null;
    try { found = luckyMeasurement(samples, (interval) => expectedEarnings(distinct, interval), t); } catch {}
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(LUCKY_SAMPLES_KEY,
        JSON.stringify({ v: SAMPLES_VERSION, samples, skip: skip.slice(-SKIPPED) }), t),
      found ? env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(LUCKY_FEES_KEY, JSON.stringify(found), t) : outdated,
    ]);
  } catch {
    // Never log an address or a response.
    console.warn("real-fee sample unavailable", LUCKY_POOL);
    await env.DB.batch([env.DB.prepare("UPDATE kv SET ts=? WHERE k=? AND v=?").bind(t - 3300, LEASE_KEY, token), outdated]);
  }
}
