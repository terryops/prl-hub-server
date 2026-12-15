// Pearlhash.io PPS Real Cost. Pearlhash.io (https://pearlhash.io/) offers both PPS (default, 1%) and
// PPLNS (1%). Its /api/v1/pearl/miner/<addr>/earnings endpoint and 1W/1M charts are keyed by the
// 6-hour-delayed maturity/credit time ("counted":"credits"), which misaligns daily credits against
// daily hashrate by up to ~15% on ramp-up/down days.
//
// Each miner's public page (/coins/pearl/miner?address=<a>) instead publishes exact 30-minute PPS
// periods ("PPS YYYY-MM-DD HH:MM:SS UTC" → PEARL earned, plus an "In progress" tag for the open one)
// alongside its 10-minute accepted-hashrate chart (`times` + `10 minutes` series). Each closed 30-min
// period [start, start + 1800) pairs directly with its three 10-minute hashrate buckets [start,
// start + 600, start + 1200]. Real Cost = 1 − credited ÷ chain subsidy over 2..5 complete UTC days
// (all 48 closed 30-minute periods per day), following the same hourly-sampling pattern as heropps.js.
import { readCapped, MAX_BODY, UA, sanitizeTarget } from "./pools.js";
import { reserveBudget } from "./poolstats.js";
import { now } from "./http.js";
import { expectedEarnings, validMeasurement } from "./realfees.js";

export const PEARLHASH_IO_POOL = "Pearlhash.io";
const POOL_URL = "https://pearlhash.io/api/v1/pearl/pool";
const BLOCKS_URL = "https://pearlhash.io/api/v1/pearl/blocks?limit=50";
const BALANCE_URL = (a) => `https://pearlhash.io/api/v1/pearl/miner/${encodeURIComponent(a)}/balance`;
const PAGE_URL = (a) => `https://pearlhash.io/coins/pearl/miner?address=${encodeURIComponent(a)}`;
const DAY = 86400, PERIOD = 1800, BUCKET = 600, PERIODS_PER_DAY = DAY / PERIOD;
const DAYS = 5, MIN_DAYS = 2, KEEP = 8 * DAY;
const SAMPLES = 3, TRIES = 3, SKIP = DAY, SKIPPED = 200, IDLE = 12 * 3600;
const PAGE_BODY = 1_500_000;
const SAMPLES_VERSION = 1;
export const PEARLHASH_IO_FEES_KEY = "public:realfees:Pearlhash.io";
export const PEARLHASH_IO_SAMPLES_KEY = "realfees:pearlhashio-samples";
const LEASE_KEY = "realfees:lease:Pearlhash.io";

const UNITS = { "H/s": 1, "kH/s": 1e3, "KH/s": 1e3, "MH/s": 1e6, "GH/s": 1e9, "TH/s": 1e12, "PH/s": 1e15, "EH/s": 1e18 };
const oldestEnd = (t) => Math.floor(t / DAY) * DAY - DAY;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
const address = (a) => sanitizeTarget(PEARLHASH_IO_POOL, a) === a;

/// Parses one /coins/pearl/miner?address=<a> HTML page → closed 30-minute PPS periods
/// `[start, prl, h0, h1, h2]` (oldest first; h0..h2 are the three 10-minute hashrate buckets in H/s)
/// and `last` (latest 10-minute bucket timestamp with positive hashrate), or null if the page lacks
/// a valid chart or PPS period list (e.g. a PPLNS miner or markup change).
export function parsePearlhashIOMinerPage(html, t = now()) {
  if (typeof html !== "string") return null;
  const chartM = html.match(/\\?"unit\\?":\\?"([kKMGTPE]?H\/s)\\?",\\?"times\\?":\[([0-9,]+)\][^[\]]*?\\?"series\\?":\[\{\\?"name\\?":\\?"10 minutes\\?",\\?"values\\?":\[([0-9.,eE+-null]+)\]/);
  if (!chartM) return null;
  const mult = UNITS[chartM[1]];
  if (!mult) return null;
  const times = chartM[2].split(",").map(Number);
  const vals = chartM[3].split(",").map((v) => (v === "null" ? null : Number(v)));
  if (!times.length || times.length !== vals.length) return null;
  const buckets = new Map();
  let last = 0;
  for (let i = 0; i < times.length; i++) {
    const s = times[i] / 1000, v = vals[i];
    if (!Number.isSafeInteger(s) || s % BUCKET !== 0 || s > t + BUCKET) continue;
    if (v != null && finite(v) && v >= 0) {
      const h = v * mult;
      buckets.set(s, h);
      if (h > 0 && s > last) last = s;
    }
  }
  const ppsStart = html.indexOf("What your shares earned in each PPS period");
  if (ppsStart < 0) return null;
  const pageEnd = html.indexOf("Page 1", ppsStart);
  const section = html.slice(ppsStart, pageEnd > ppsStart ? pageEnd : ppsStart + 16000);
  const re = /PPS (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) UTC([\s\S]{0,400}?)<span class="font-mono">([\d.]+)<span[^>]*>PEARL/g;
  const byStart = new Map();
  for (const m of section.matchAll(re)) {
    if (/In progress/i.test(m[2])) continue;
    const start = Date.parse(m[1].replace(" ", "T") + "Z") / 1000;
    const prl = Number(m[3]);
    if (!Number.isSafeInteger(start) || start <= 0 || start % PERIOD !== 0 || start + PERIOD > t + 60) continue;
    if (!finite(prl) || prl < 0) continue;
    const h0 = buckets.get(start), h1 = buckets.get(start + BUCKET), h2 = buckets.get(start + 2 * BUCKET);
    if (h0 == null || h1 == null || h2 == null) continue;
    byStart.set(start, [start, prl, h0, h1, h2]);
  }
  const periods = [...byStart.values()].sort((a, b) => a[0] - b[0]);
  return { periods, last };
}

/// Merges a fresh page read into an address's stored 30-minute periods, retaining KEEP seconds.
/// Because periods sit on an exact 1800 s UTC grid, completeness is verified per day (48/48)
/// rather than relying on overlap heuristics.
export function mergePearlhashIOPeriods(kept, read, t = now()) {
  const byStart = new Map();
  for (const p of kept?.periods || []) {
    if (Array.isArray(p) && p.length === 5 && Number.isSafeInteger(p[0]) && p[0] % PERIOD === 0 &&
        p.slice(1).every((v) => finite(v) && v >= 0)) byStart.set(p[0], p);
  }
  for (const p of read?.periods || []) byStart.set(p[0], p);
  const periods = [...byStart.values()].filter((p) => p[0] >= t - KEEP).sort((a, b) => a[0] - b[0]);
  return { periods, last: Math.max(kept?.last ?? 0, read?.last ?? 0, periods.at(-1)?.[0] ?? 0) };
}

/// Latest complete UTC window (2..5 complete days, 48/48 closed 30-minute periods per day)
/// over all tracked PPS addresses that cover the window.
export function pearlhashIOMeasurement(samples, expected, t = now()) {
  for (const end of [Math.floor(t / DAY) * DAY, oldestEnd(t)]) {
    for (let spanDays = DAYS; spanDays >= MIN_DAYS; spanDays--) {
      const start = end - spanDays * DAY;
      let netPRL = 0, expectedPRL = 0, addresses = 0, periodsCount = 0;
      const days = new Set();
      for (const s of samples) {
        const list = s?.periods || [];
        if (list.length < spanDays * PERIODS_PER_DAY) continue;
        const byStart = new Map(list.map((p) => [p[0], p]));
        let net = 0, exp = 0, ok = true;
        const addrDays = new Set();
        for (let day = start; ok && day < end; day += DAY) {
          let dayExp = 0;
          for (let k = 0; k < PERIODS_PER_DAY; k++) {
            const ps = day + k * PERIOD, p = byStart.get(ps);
            if (!p) { ok = false; break; }
            const [, prl, h0, h1, h2] = p;
            let e0, e1, e2;
            try {
              e0 = expected({ start: ps, end: ps + BUCKET, hashrate: h0 });
              e1 = expected({ start: ps + BUCKET, end: ps + 2 * BUCKET, hashrate: h1 });
              e2 = expected({ start: ps + 2 * BUCKET, end: ps + PERIOD, hashrate: h2 });
            } catch { ok = false; break; }
            const pe = e0 + e1 + e2;
            if (!finite(pe) || pe < 0 || (pe > 0 && !(prl > 0))) { ok = false; break; }
            net += prl; exp += pe; dayExp += pe;
          }
          if (ok && dayExp > 0) addrDays.add(day);
        }
        if (!ok || !(exp > 0)) continue;
        for (const d of addrDays) days.add(d);
        netPRL += net; expectedPRL += exp; addresses++; periodsCount += spanDays * PERIODS_PER_DAY;
      }
      const o = { pool: PEARLHASH_IO_POOL, scheme: "PPS", netPRL, expectedPRL, start, end, measuredAt: t,
        estimated: true, sampleCount: spanDays, activeDays: days.size, addresses, periods: periodsCount,
        theoryBasis: "hashrate_chain" };
      if (addresses && validMeasurement(o, t)) return o;
    }
  }
  throw new Error("no_complete_window");
}

async function getText(env, url, accept, max = MAX_BODY) {
  if (!await reserveBudget(env.DB, PEARLHASH_IO_POOL, 1, now())) throw new Error("busy");
  const r = await fetch(url, { headers: { "user-agent": UA, accept }, redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (r.status !== 200) throw new Error("upstream");
  return readCapped(r, max);
}
const getJSON = async (env, url) => JSON.parse(await getText(env, url, "application/json", MAX_BODY));
const getHTML = (env, url) => getText(env, url, "text/html", PAGE_BODY);

function readKept(v, t) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  const reset = !!o && o.v !== SAMPLES_VERSION;
  return {
    reset,
    samples: !reset && Array.isArray(o?.samples) ? o.samples.filter((s) => address(s?.addr) && Array.isArray(s.periods)) : [],
    skip: Array.isArray(o?.skip) ? o.skip.filter((x) => Array.isArray(x) && address(x[0]) && finite(x[1]) && x[1] > t) : [],
  };
}

/// Hourly cron job (called from index.js after refreshHeroFees), under its own atomic lease.
export async function refreshPearlhashIOFees(env) {
  const t = now(), token = crypto.randomUUID();
  const lease = await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?)
    ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts WHERE kv.ts<=?`)
    .bind(LEASE_KEY, token, t, t - 3600).run();
  if (!lease.meta.changes) return;
  const outdated = env.DB.prepare(`DELETE FROM kv WHERE k=? AND CASE WHEN json_valid(v)
    THEN coalesce(json_extract(v, '$.end'), 0) < ? ELSE 1 END`).bind(PEARLHASH_IO_FEES_KEY, oldestEnd(t));
  try {
    const pool = await getJSON(env, POOL_URL);
    if (!Array.isArray(pool?.reward?.methods)) throw new Error("upstream");
    const methods = pool.reward.methods.map((m) => String(m).trim().toLowerCase());
    if (!methods.includes("pps")) {
      await env.DB.batch([env.DB.prepare("DELETE FROM kv WHERE k IN (?, ?)").bind(PEARLHASH_IO_FEES_KEY, PEARLHASH_IO_SAMPLES_KEY)]);
      return;
    }
    const kept = readKept((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(PEARLHASH_IO_SAMPLES_KEY).first())?.v ?? "", t);
    const { skip } = kept, samples = [];
    const drop = (addr) => skip.push([addr, t + SKIP]);
    for (const s of kept.samples.slice(0, SAMPLES)) {
      let read;
      try { read = parsePearlhashIOMinerPage(await getHTML(env, PAGE_URL(s.addr)), t); }
      catch { if ((s.last ?? s.periods.at(-1)?.[0] ?? 0) >= t - IDLE) samples.push(s); continue; }
      const merged = read && mergePearlhashIOPeriods(s, read, t);
      if (!read || !merged.periods.length || merged.last < t - IDLE) drop(s.addr);
      else samples.push({ addr: s.addr, ...merged });
    }
    if (samples.length < SAMPLES) {
      let blocks = [];
      try { blocks = (await getJSON(env, BLOCKS_URL))?.blocks || []; } catch {}
      const passed = new Set([...kept.samples.map((s) => s.addr), ...skip.map((x) => x[0])]);
      const fresh = [...new Set((Array.isArray(blocks) ? blocks : []).map((b) => b?.finder).filter((a) => address(a) && !passed.has(a)))].slice(0, TRIES);
      for (const addr of fresh) {
        if (samples.length >= SAMPLES) break;
        let bal = null, read = null;
        try { bal = await getJSON(env, BALANCE_URL(addr)); } catch { continue; }
        if (String(bal?.method || "").trim().toLowerCase() !== "pps") { drop(addr); continue; }
        try { read = parsePearlhashIOMinerPage(await getHTML(env, PAGE_URL(addr)), t); } catch { continue; }
        const merged = read?.periods.length ? mergePearlhashIOPeriods(null, read, t) : null;
        if (merged && merged.last >= t - IDLE) samples.push({ addr, ...merged });
        else drop(addr);
      }
    }
    const { results: points } = await env.DB.prepare("SELECT height,ts,difficulty FROM network_samples WHERE ts>=? ORDER BY ts,height")
      .bind(oldestEnd(t) - (DAYS + 3) * DAY).all();
    const distinct = points.filter((p, i) => !i || p.ts > points[i - 1].ts);
    let found = null;
    try { found = pearlhashIOMeasurement(samples, (interval) => expectedEarnings(distinct, interval), t); } catch {}
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(PEARLHASH_IO_SAMPLES_KEY,
        JSON.stringify({ v: SAMPLES_VERSION, samples, skip: skip.slice(-SKIPPED) }), t),
      found ? env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(PEARLHASH_IO_FEES_KEY, JSON.stringify(found), t)
        : kept.reset ? env.DB.prepare("DELETE FROM kv WHERE k=?").bind(PEARLHASH_IO_FEES_KEY) : outdated,
    ]);
  } catch {
    // Never log an address or a response.
    console.warn("real-fee sample unavailable", PEARLHASH_IO_POOL);
    await env.DB.batch([env.DB.prepare("UPDATE kv SET ts=? WHERE k=? AND v=?").bind(t - 3300, LEASE_KEY, token), outdated]);
  }
}
