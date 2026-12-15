// Server-owned PPS measurements and public PPLNS output estimates. Sampling credentials stay in a
// Worker secret; neither addresses nor read-only capabilities enter public JSON.
import { readCapped, MAX_BODY, UA, SOURCES, sanitizeTarget, KRYPTEX_API } from "./pools.js";
import { reserveBudget } from "./poolstats.js";
import { now, webJson as json } from "./http.js";
import { validPPLNSMeasurement, costEstimated } from "./pplns.js";
import { HERO, PEARLHASH, validRollingShareMeasurement } from "./shareyield.js";
import { indexers, blockbookJSON } from "./chain.js";

const DAY = 86400, DAYS = 5, MIN_ACTIVE_DAYS = 3, F2POOL_MAX_DAYS = 30, WORK = 2 ** 48, EMISSION = 650226n;
const POOLS = { "Pearl Fortune": "PPS", Kryptex: "PPS+", F2Pool: "PPS" };
const F2POOL_HISTORY_KEY = "realfees:f2pool-days";
const key = (pool) => `public:realfees:${pool}`;
const number = (v) => (typeof v === "number" || typeof v === "string") && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null;
const unwrap = (v) => v?.data || v;
// A window ends at the latest 00:00 UTC, or the one before while pools still settle
// yesterday. Anything older is history: never served, never searched for.
const oldestEnd = (t) => Math.floor(t / DAY) * DAY - DAY;
const current = (end, t) => end <= t && end >= oldestEnd(t);

// Peryn's PPS+ is measured per fee tier: its Founding Miners' addresses and everyone else's (perynMeasurement).
// A tier needs 3 addresses over 3 days, or 10 addresses (each with a countable day): PPS+ pays every share at a set
// rate, so one address-day already measures it, and the median of 10 is steady (2026-11-23, user chose to show the 2%
// tier from its first full day rather than wait for a third).
const PERYN = "Peryn", PERYN_TIERS = ["standard", "founding"], PERYN_MIN_DAYS = 3, PERYN_MIN_ADDRESSES = 3, PERYN_WIDE = 10;
const perynKey = (tier) => key(`${PERYN}:${tier}`);
// Founding Miners' tier is the owner's alone (2026-11-27, user: only those with the delisted view's key see it): it is
// measured and stored as before, and only the owner's view (index.js, X-Delisted-View) gets it in /v1/pool-fees or as
// `realFeeTier` / `realFeeTiers` in /v1/pools; every other reader sees only the standard figure, with no tiers.
const ownerOnly = (o) => o.pool === PERYN && o.tier === "founding";
// HeroMiners' PPS+ (heropps.js) and Pearlhash.io's PPS (pearlhashpps.js): sampled over 2..5 complete UTC days.
const HERO_PPS = "HeroMiners", HERO_MIN_DAYS = 2;
const PEARLHASH_IO_PPS = "Pearlhash.io", PEARLHASH_IO_MIN_DAYS = 2;
const KEYS = [...Object.keys(POOLS).map(key), ...PERYN_TIERS.map(perynKey), key(HERO_PPS), key(PEARLHASH_IO_PPS)];

export function validMeasurement(o, t = now()) {
  const hero = o?.pool === HERO_PPS && o.scheme === "PPS+" && o.tier == null;
  const phio = o?.pool === PEARLHASH_IO_PPS && o.scheme === "PPS" && o.tier == null;
  const f2pool = o?.pool === "F2Pool" && o.scheme === "PPS" && o.tier == null;
  const fixedPool = POOLS[o?.pool] === o?.scheme && o.tier == null;
  const daysOK = hero || phio
    ? Number.isSafeInteger(o.sampleCount) && o.sampleCount >= (hero ? HERO_MIN_DAYS : PEARLHASH_IO_MIN_DAYS) && o.sampleCount <= DAYS
    : f2pool
      ? Number.isSafeInteger(o.sampleCount) && o.sampleCount >= DAYS && o.sampleCount <= F2POOL_MAX_DAYS
      : o?.sampleCount === DAYS;
  const activeOK = !fixedPool || o.activeDays === undefined ||
    (Number.isSafeInteger(o.activeDays) && o.activeDays >= (f2pool ? 1 : MIN_ACTIVE_DAYS));
  const peryn = o?.pool === PERYN && o.scheme === "PPS+" && PERYN_TIERS.includes(o.tier) &&
    Number.isFinite(o.medianPercent) && o.medianPercent >= -100 && o.medianPercent <= 100 &&
    (o.addresses >= PERYN_WIDE && o.activeDays >= 1 || o.addresses >= PERYN_MIN_ADDRESSES && o.activeDays >= PERYN_MIN_DAYS);
  return !!o && (fixedPool || peryn || hero || phio) && activeOK &&
    o.theoryBasis === "hashrate_chain" &&
    Number.isFinite(o.netPRL) && o.netPRL >= 0 && Number.isFinite(o.expectedPRL) && o.expectedPRL > 0 &&
    // Sanity bound (mirrors validPPLNSMeasurement's ratio <= 2): prevents schema-shift garbage (e.g. effort * 1e18) from publishing.
    o.netPRL / o.expectedPRL <= 2 &&
    Number.isSafeInteger(o.start) && o.start > 0 && Number.isSafeInteger(o.end) &&
    daysOK && o.end - o.start === o.sampleCount * DAY && o.start % DAY === 0 && current(o.end, t) &&
    Number.isFinite(o.measuredAt) && o.measuredAt >= o.end && o.measuredAt <= t + 60 &&
    typeof o.estimated === "boolean";
}

export async function readRealFees(db, t = now()) {
  const { results } = await db.prepare(`SELECT v FROM kv WHERE k IN (${KEYS.map(() => "?").join(", ")})`)
    .bind(...KEYS).all();
  return results.flatMap(({ v }) => {
    try { const o = JSON.parse(v); return validMeasurement(o, t) ? [o] : []; }
    catch { return []; }
  });
}

export async function realFees(env, ownerView = false) {
  const measurements = (await readRealFees(env.DB)).filter((o) => ownerView || !ownerOnly(o));
  return json({ ok: true, days: DAYS, measurements });
}

// PPLNS / PROP: luck taken out by the pool's own per-block effort (pplnsMeasurement). HeroMiners' effort counts the
// same shares it pays for, and PearlHash publishes no per-block effort at all, so both get the rolling 30-day output
// estimate against accepted share work instead, with its count interval (shareyield.js), and nothing until then.
function pplnsEstimate(row, payout, measurements) {
  if (!costEstimated(row, payout)) return null;
  const sample = measurements.find((o) => o.id === row.id && o.pool === row.name && validPPLNSMeasurement(o));
  const rollingPool = row.id === HERO || row.name === "HeroMiners" || row.id === PEARLHASH || row.name === "PearlHash";
  if (rollingPool && !validRollingShareMeasurement(sample, now())) return null;
  if (!sample) return null;
  const isRolling = sample.theoryBasis === "accepted_share_rounds" || sample.theoryBasis === "accepted_share_work";
  const percent = (1 - sample.ratio) * 100;
  // Exact same-window multiplicative breakdown for effort-based PPLNS / PROP estimates:
  // total = fee + (1 - fee/100) * orphanRate + other. Keeps breakdown on the exact same
  // window as realFeePercent (fixing 30d Jetski vs 7d row.orphans mismatch).
  const fee = Number.isFinite(sample.feePercent) ? sample.feePercent
    : Number.isFinite(payout.fee) ? payout.fee : null;
  const breakdown = !isRolling && fee != null && Number.isSafeInteger(sample.poolBlocks) && sample.poolBlocks > 0 &&
      Number.isSafeInteger(sample.orphans) && sample.orphans >= 0 && sample.orphans <= sample.poolBlocks
    ? (() => {
        const orphanPercent = (1 - fee / 100) * (sample.orphans / sample.poolBlocks) * 100;
        const otherPercent = percent - fee - orphanPercent;
        return {
          feePercent: fee,
          orphans: sample.orphans,
          blocks: sample.poolBlocks,
          orphanPercent,
          otherPercent,
          totalPercent: percent,
          days: Math.max(1, Math.round((sample.end - sample.start) / DAY)),
          ...(typeof sample.capped === "boolean" ? { capped: sample.capped } : {}),
        };
      })()
    : null;
  return { percent, start: sample.start, end: sample.end, rolling: isRolling ? sample : null, breakdown };
}

// Peryn's tiers: the median address (perynMeasurement); every other pool: credited against theory over its samples.
const measuredPercent = (o) => o.pool === PERYN && Number.isFinite(o.medianPercent) ? o.medianPercent : (1 - o.netPRL / o.expectedPRL) * 100;

/// `ownerView`: the owner's delisted view (index.js, X-Delisted-View), the only one given Peryn's tiers (ownerOnly).
export function attachRealFees(snapshot, measurements, pplnsMeasurements = [], rollingEnabled = true, ownerView = false) {
  return { ...snapshot, rows: snapshot.rows.map((row) => {
    const own = measurements.filter((o) => o.pool === row.name && validMeasurement(o));
    // Peryn: only the standard ("Other addresses", the list fee) figure is its Real Cost; Founding Miners' rate is closed
    // to new miners, so without a standard figure there is none (2026-11-23, user: not 0.6% beside a 2% fee). Both go
    // in `realFeeTiers` for the bubble when there is one, in the owner's view only.
    const tiers = row.name === PERYN ? Object.fromEntries(own.filter((o) => o.tier).map((o) => [o.tier, o])) : null;
    const observation = tiers ? tiers.standard : own.find((o) => o.tier == null);
    const matches = !row.solo && observation && (row.payouts || []).some((p) => !p.solo && p.scheme === observation.scheme);
    return { ...row, realFeeMeasurement: matches ? observation : null,
      payouts: row.payouts?.map((p) => {
        const measured = matches && !p.solo && p.scheme === observation.scheme;
        const observationEstimate = measured ? null : pplnsEstimate(row, p, pplnsMeasurements);
        // The rolling estimate only for clients that can show its interval.
        const estimate = observationEstimate?.rolling && !rollingEnabled ? null : observationEstimate;
        const cost = measured ? measuredPercent(observation) : estimate?.percent ?? null;
        const { shareYield: previousYield, realFeeEstimate: previousEstimate, realFeeBreakdown: previousBreakdown,
          outputObservation: previousOutput, settlementCost: previousSettlement, realFeeTier: previousTier,
          realFeeTiers: previousTiers, ...payout } = p;
        return { ...payout,
          ...(estimate?.rolling ? { realFeeEstimate: estimate.rolling } : {}),
          ...(estimate?.breakdown ? { realFeeBreakdown: estimate.breakdown } : {}),
          ...(measured && observation.tier && ownerView ? { realFeeTier: observation.tier,
            realFeeTiers: Object.fromEntries(PERYN_TIERS.map((k) => [k, tiers[k] ? measuredPercent(tiers[k]) : null])) } : {}),
          realFeePercent: cost,
          realFeeEstimated: measured ? observation.estimated : estimate ? true : null,
          realFeePeriod: measured ? (Number.isSafeInteger(observation.from) && Number.isSafeInteger(observation.to) &&
              observation.start <= observation.from && observation.from < observation.to && observation.to <= observation.end
            ? { start: observation.from, end: observation.to } : { start: observation.start, end: observation.end })
            : estimate ? { start: estimate.start, end: estimate.end } : null,
        };
      }) };
  }) };
}

// Same consensus subsidy and hashrate integral as the independently checked audit.
export function chainRate(points, t) {
  if (points.length < 2 || t < points[0].ts || t > points.at(-1).ts) throw new Error("chain_coverage");
  let lo = 0, hi = points.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (points[m].ts <= t) lo = m; else hi = m; }
  const a = points[lo], b = points[hi], f = (t - a.ts) / (b.ts - a.ts);
  const difficulty = a.difficulty + (b.difficulty - a.difficulty) * f;
  const height = BigInt(Math.floor(a.height + (b.height - a.height) * f));
  if (!(difficulty > 0) || height < 1n) throw new Error("chain_data");
  const grains = 2100000000n * 100000000n * EMISSION / ((height + EMISSION) * (height - 1n + EMISSION));
  return Number(grains) / 1e8 / (difficulty * WORK);
}
export function expectedEarnings(points, interval) {
  const { start, end, hashrate } = interval;
  if (!Number.isFinite(hashrate) || hashrate < 0 || end <= start) throw new Error("hashrate_data");
  if (hashrate === 0) return 0;
  const steps = Math.ceil((end - start) / 300), dt = (end - start) / steps;
  let total = 0;
  for (let i = 0; i < steps; i++) total += chainRate(points, start + (i + .5) * dt) * hashrate * dt;
  return total;
}

export function fortuneDays(raw, t = now()) {
  const o = unwrap(raw), hours = new Map(), income = new Map();
  for (const p of o?.pps_income?.hourly || []) {
    if (!Number.isSafeInteger(p.hour) || p.hour % 3600) continue;
    try { income.set(p.hour, { mature: BigInt(p.matured_q64), immature: BigInt(p.immature_q64) }); } catch {}
  }
  for (const p of o?.series || []) {
    const h = p?.hour, s = p?.share_statistics, rate = number(s?.effective_hashrate), work = number(s?.accepted_work_sum);
    const tol = work != null ? Math.max(1, work * 1e-12) : 1;
    const rateMatches = rate != null && work != null && s?.observed_ms > 0 &&
      (Math.abs(rate * s.observed_ms / 1000 - work) <= tol || Math.abs(rate * 3600 - work) <= tol);
    if (!Number.isSafeInteger(h) || h % 3600 || !s || s.from !== h || s.to !== h + 3600 ||
        !(s.observed_ms > 0 && s.observed_ms <= 3600000) || rate == null || rate < 0 || work == null || work < 0 ||
        number(s.dropped_events) !== 0 || !rateMatches || hours.has(h)) {
      if (Number.isSafeInteger(h)) hours.set(h, null);
      continue;
    }
    // Incomplete restart hours (complete === false or observed_ms < 3600000) can mismatch share
    // statistics vs pps_income; exclude both work and income for that hour symmetrically rather
    // than integrating effective_hashrate over a full 3600 s.
    if (s.complete === false || s.observed_ms < 3600000) {
      hours.set(h, { incomplete: true });
    } else {
      hours.set(h, { start: h, end: h + 3600, hashrate: work / 3600 });
    }
  }
  const days = [];
  for (const start of new Set([...hours.keys()].map((h) => Math.floor(h / DAY) * DAY))) {
    if (start + DAY > t) continue;
    const intervals = []; let net = 0n, valid = true, skipped = 0;
    for (let h = start; h < start + DAY; h += 3600) {
      const work = hours.get(h), paid = income.get(h);
      if (!work) { valid = false; break; }
      if (work.incomplete) { if (++skipped > 2) { valid = false; break; } continue; }
      if ((work.hashrate > 0 && !paid) || (paid && (paid.immature !== 0n || paid.mature < 0n))) { valid = false; break; }
      intervals.push(work); net += paid?.mature || 0n;
    }
    // matured_q64 is settled net PPS income, not its quoted gross price. Its
    // fractional balance differs from integer credits by less than one grain.
    if (valid && intervals.length) days.push({ start, end: start + DAY, net: Number(net) / 2 ** 64 / 1e8, intervals });
  }
  return days;
}

export function kryptexDays(chart, rewards, t = now()) {
  if (!Array.isArray(chart) || !Array.isArray(rewards)) throw new Error("source_data");
  return rewards.flatMap((r) => {
    const start = number(r.timestamp) / 1000;
    if (!Number.isSafeInteger(start) || start % DAY || start + DAY > t || number(r.reward) !== 0) return [];
    const samples = chart.filter((p) => start < p.timestamp / 1000 && p.timestamp / 1000 <= start + DAY).sort((a, b) => a.timestamp - b.timestamp);
    if (samples.length !== 144 || samples.some((p, i) => p.timestamp / 1000 !== start + (i + 1) * 600 || number(p.hashrate) == null || number(p.hashrate) < 0)) return [];
    // An idle day has no transfer at all; a day with positive hashrate and zero/missing transfer is unsettled/anomalous.
    const hasWork = samples.some((p) => number(p.hashrate) > 0);
    const transferred = number(r.reward_transferred);
    const net = hasWork ? (transferred != null && transferred > 0 ? transferred : null) : (transferred ?? 0);
    if (net == null || net < 0) return [];
    return [{ start, end: start + DAY, net, intervals: samples.map((p) => ({ start: p.timestamp / 1000 - 600, end: p.timestamp / 1000, hashrate: number(p.hashrate) })) }];
  });
}

export function f2poolDays(income, chart, t = now()) {
  const rates = new Map((chart?.data?.hashrate_history?.values || []).map((p) => [p[0] / 1000, number(p[1])]));
  // Aggregate all PPS revenue rows per UTC day instead of overwriting duplicates in a Map.
  const revByDay = new Map();
  for (const r of income?.data?.income_data || []) {
    const end = number(r.created_at), start = end - DAY, net = number(r.amount);
    if (r.type !== "revenue" || !String(r.comment || "").includes("PPS") || !Number.isSafeInteger(end) || end % DAY || end > t ||
        net == null || net < 0) continue;
    revByDay.set(start, (revByDay.get(start) ?? 0) + net);
  }
  const out = [];
  for (const [start, rate] of rates) {
    if (!Number.isSafeInteger(start) || start % DAY !== 0 || start + DAY > t || rate == null || rate < 0) continue;
    const end = start + DAY, net = revByDay.get(start);
    if (rate >= 100) {
      if (net != null) out.push({ start, end, net, intervals: [{ start, end, hashrate: rate * 1e12 }] });
    } else if (net == null || net <= 0.5) {
      // Below the 100 TH/s residual threshold with no material payout: treat as idle (zero weight).
      // A low-hashrate day with a large payout (> 0.5 PRL) is anomalous and left out rather than zeroed.
      out.push({ start, end, net: 0, intervals: [{ start, end, hashrate: 0 }] });
    }
  }
  return out;
}

export function calculateMeasurement(pool, cohorts, points, t = now()) {
  if (!POOLS[pool] || !cohorts.length) throw new Error("no_samples");
  const computed = cohorts.map((days) => new Map(days.flatMap((d) => {
    try {
      const expected = Number.isFinite(d.expected) ? d.expected
        : d.intervals.reduce((sum, interval) => sum + expectedEarnings(points, interval), 0);
      // An idle day (no work, no pay) is complete and adds nothing to either side, so the
      // latest five days still measure whatever was mined in them.
      return Number.isFinite(d.net) && d.net >= 0 && (expected > 0 || expected === 0 && d.net === 0) ? [[d.start, { ...d, expected }]] : [];
    } catch { return []; }
  })));
  const starts = [...computed[0].keys()].sort((a, b) => b - a);
  for (const last of starts) {
    const start = last - (DAYS - 1) * DAY, end = last + DAY;
    if (!current(end, t)) continue;
    let netPRL = 0, expectedPRL = 0, valid = true;
    const activeStarts = [];
    for (let day = start; valid && day < end; day += DAY) {
      const values = computed.map((cohort) => cohort.get(day));
      if (values.some((v) => !v)) { valid = false; break; }
      for (const v of values) { netPRL += v.net; expectedPRL += v.expected; }
      if (values.some((v) => v.expected > 0)) activeStarts.push(day);
    }
    const activeDays = activeStarts.length;
    // Prefer a standard 5-day window with at least MIN_ACTIVE_DAYS mined days.
    if (valid && activeDays >= MIN_ACTIVE_DAYS) {
      const result = { pool, scheme: POOLS[pool], netPRL, expectedPRL, start, end,
        ...(activeDays < DAYS ? { from: activeStarts[0], to: activeStarts.at(-1) + DAY } : {}),
        measuredAt: t, estimated: true, sampleCount: DAYS, activeDays, theoryBasis: "hashrate_chain" };
      if (validMeasurement(result, t)) return result;
    }
  }
  // F2Pool has no public miner discovery: when the single read-only account has fewer than MIN_ACTIVE_DAYS
  // active days in the latest 5 days, look back up to F2POOL_MAX_DAYS (30 days) to gather up to 5 active days.
  if (pool === "F2Pool") {
    for (const last of starts) {
      const end = last + DAY;
      if (!current(end, t)) continue;
      const picked = [];
      for (let day = last; day >= end - F2POOL_MAX_DAYS * DAY && picked.length < DAYS; day -= DAY) {
        const values = computed.map((cohort) => cohort.get(day));
        if (values.some((v) => !v)) continue;
        const net = values.reduce((s, v) => s + v.net, 0), expected = values.reduce((s, v) => s + v.expected, 0);
        if (expected > 0) picked.push({ start: day, net, expected });
      }
      if (!picked.length) continue;
      picked.reverse();
      const start = Math.min(picked[0].start, end - DAYS * DAY);
      const sampleCount = (end - start) / DAY;
      const netPRL = picked.reduce((s, d) => s + d.net, 0);
      const expectedPRL = picked.reduce((s, d) => s + d.expected, 0);
      const result = { pool, scheme: POOLS[pool], netPRL, expectedPRL, start, end,
        from: picked[0].start, to: picked.at(-1).start + DAY,
        measuredAt: t, estimated: true, sampleCount, activeDays: picked.length, theoryBasis: "hashrate_chain" };
      if (validMeasurement(result, t)) return result;
    }
  }
  throw new Error("no_complete_window");
}

function configuration(env) {
  try {
    const samples = JSON.parse(env.REAL_FEE_SAMPLES || "[]");
    if (!Array.isArray(samples) || samples.length > 12) return [];
    return samples.flatMap((s) => {
      const target = sanitizeTarget(s?.pool, s?.addr, s?.acct);
      return POOLS[s?.pool] && target ? [{ pool: s.pool, target }] : [];
    });
  } catch { return []; }
}
async function getJSON(env, pool, url, headers = {}) {
  if (!await reserveBudget(env.DB, pool, 1, now())) throw new Error("busy");
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json", ...headers }, redirect: "manual", signal: AbortSignal.timeout(10000) });
  if (r.status !== 200) throw new Error("upstream");
  return JSON.parse(await readCapped(r, MAX_BODY));
}
// Mining now: work in the last two hours (Pearl Fortune's hourly series, Kryptex's ten-minute chart). A sample that
// stopped is replaced while its five days still stand, by one that has them too and is mining now.
const LIVE = 2 * 3600;
export const fortuneLive = (raw, t = now()) => (unwrap(raw)?.series || [])
  .some((p) => Number.isSafeInteger(p?.hour) && p.hour + 3600 > t - LIVE && p.hour <= t && number(p.share_statistics?.effective_hashrate) > 0);
export const kryptexLive = (chart, t = now()) => Array.isArray(chart) &&
  chart.some((p) => p?.timestamp / 1000 > t - LIVE && p.timestamp / 1000 <= t + 600 && number(p.hashrate) > 0);

// One sample's settled days and whether it is mining now (F2Pool's chart is daily: taken as yes).
async function collect(env, { pool, target }, t) {
  const address = encodeURIComponent(target);
  if (pool === "Pearl Fortune") {
    const raw = await getJSON(env, pool, `https://pearlfortune.org/api/v1/miners/${address}/hourly-shares?hours=360&tz_offset_min=0`);
    return { days: fortuneDays(raw, t), live: fortuneLive(raw, t) };
  }
  if (pool === "Kryptex") {
    const base = `${KRYPTEX_API}/v1/miner/`;
    const [chart, rewards] = await Promise.all([getJSON(env, pool, `${base}chart/${address}?days=30`), getJSON(env, pool, `${base}worker-reward-chart/${address}`)]);
    return { days: kryptexDays(chart, rewards, t), live: kryptexLive(chart, t) };
  }
  const base = new URL(SOURCES.F2Pool.url(target)), cut = target.indexOf("/"), account = cut < 0 ? "" : target.slice(cut + 1);
  const request = (action, params) => {
    const url = new URL(base); url.searchParams.set("action", action);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return getJSON(env, pool, url.href, SOURCES.F2Pool.headers);
  };
  const [income, chart] = await Promise.all([request("load_payout_history_income", { account, currency_code: "prl" }), request("load_by_duration", { duration: "30" })]);
  return { days: f2poolDays(income, chart, t), live: true };
}

// Public lists of active miners, for when the configured samples have not mined all of the
// latest five days; `seeds` are the miners already known (the remembered one first).
// Pearl Fortune masks block finders, and its blocks' share snapshot (extra_data) is empty since
// about 2026-11-17. A miner's ledger still names each payout's transaction in full, and one
// payout pays every miner then due, on chain: so the latest payout to a known miner lists the
// others, largest first. A PPLNS miner there has no PPS income, so its days never validate.
// Kryptex labels each block's scheme. F2Pool has no public per-account data.
const DISCOVER = {
  "Pearl Fortune": async (env, seeds) => {
    for (const seed of seeds) {
      const ledger = unwrap(await getJSON(env, "Pearl Fortune",
        `https://pearlfortune.org/api/v1/miners/${encodeURIComponent(seed)}/ledger?page=1&page_size=5&entry_type=payout`));
      for (const txid of (ledger?.entries || []).map((e) => e?.tx_hash).filter((h) => /^[0-9a-f]{64}$/.test(h || ""))) {
        for (const [, base, headers] of indexers(env)) {
          try { return payees(await blockbookJSON(base, `/api/v2/tx/${txid}`, { headers })); } catch {}
        }
      }
    }
    return [];
  },
  Kryptex: async (env) => (await getJSON(env, "Kryptex", `${KRYPTEX_API}/v1/pool/blocks`))
    ?.results?.filter((b) => String(b?.scheme).toLowerCase() === "pps").map((b) => b.miner) || [],
};
// A batch payout's recipients, largest first: not the payer, nor its change (of three or more outputs, one larger than
// all the others together; with two, either could be the change, so both are kept).
export function payees(tx) {
  if (!Array.isArray(tx?.vin) || !Array.isArray(tx?.vout)) throw new Error("source_data");
  const payer = new Set(tx.vin.flatMap((v) => v?.addresses || []));
  const outs = tx.vout.flatMap((v) => v?.addresses?.length === 1 && !payer.has(v.addresses[0]) && number(v.value) > 0
    ? [[v.addresses[0], number(v.value)]] : []).sort((a, b) => b[1] - a[1]);
  const rest = outs.slice(1).reduce((s, [, v]) => s + v, 0);
  return (outs.length > 2 && outs[0][1] > rest ? outs.slice(1) : outs).map(([a]) => a);
}
const TRIES = 3; // new candidates per pool per hour
const autoKey = (pool) => `realfees:auto:${pool}`;
// Each hour asks the next TRIES of the list, so a list that starts with PPLNS or idle miners is still worked through.
export const rotation = (list, t) => {
  const from = list.length ? Math.floor(t / 3600) * TRIES % list.length : 0;
  return [...list.slice(from), ...list.slice(0, from)].slice(0, TRIES);
};

// Private 30-day settled-day archive for F2Pool ({ [dayStart]: [net, expected] }), never served publicly.
// Preserves active days even if F2Pool's income API only returns the most recent rows.
async function readF2PoolHistory(db, cutoff) {
  try {
    const v = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k=?").bind(F2POOL_HISTORY_KEY).first())?.v || "{}");
    const out = new Map();
    if (v && typeof v === "object") {
      for (const [k, pair] of Object.entries(v)) {
        const start = Number(k);
        if (Number.isSafeInteger(start) && start % DAY === 0 && start >= cutoff &&
            Array.isArray(pair) && pair.length === 2 && Number.isFinite(pair[0]) && pair[0] >= 0 &&
            Number.isFinite(pair[1]) && (pair[1] > 0 || pair[1] === 0 && pair[0] === 0))
          out.set(start, { start, end: start + DAY, net: pair[0], expected: pair[1] });
      }
    }
    return out;
  } catch { return new Map(); }
}

// Called by the existing minute cron. Per-pool atomic leases make work hourly,
// independent of clients or edge regions; a failure keeps the last result only
// while it is still current, and deletes it once it is history.
export async function refreshRealFees(env) {
  const samples = configuration(env), t = now();
  for (const pool of Object.keys(POOLS)) {
    const group = samples.filter((s) => s.pool === pool).slice(0, 4);
    if (!group.length) continue;
    const leaseKey = `realfees:lease:${pool}`, token = crypto.randomUUID();
    const lease = await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?)
      ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts WHERE kv.ts<=?`)
      .bind(leaseKey, token, t, t - 3600).run();
    if (!lease.meta.changes) continue;
    try {
      // F2Pool can expand back up to F2POOL_MAX_DAYS (30 days); PF and Kryptex use 5-day windows.
      const lookback = pool === "F2Pool" ? F2POOL_MAX_DAYS : DAYS;
      const { results: points } = await env.DB.prepare("SELECT height,ts,difficulty FROM network_samples WHERE ts>=? ORDER BY ts,height")
        .bind(oldestEnd(t) - (lookback + 3) * DAY).all();
      const distinct = points.filter((p, i) => !i || p.ts > points[i - 1].ts);
      const f2Cutoff = oldestEnd(t) - F2POOL_MAX_DAYS * DAY;
      const f2Archive = pool === "F2Pool" && group.length === 1 ? await readF2PoolHistory(env.DB, f2Cutoff) : null;
      let f2ArchiveNext = null;
      // The window with the most mined days wins, then a sample mining now; the configured samples win ties.
      let best = null, bestAuto = null, bestRank = -1;
      const consider = async (targets, auto = null) => {
        try {
          const collected = [];
          for (const target of targets) collected.push(await collect(env, { pool, target }, t));
          let cohorts = collected.map((x) => x.days);
          if (f2Archive && collected.length === 1) {
            const merged = new Map(f2Archive);
            for (const d of collected[0].days) {
              try {
                const expected = d.intervals.reduce((sum, interval) => sum + expectedEarnings(distinct, interval), 0);
                if (Number.isFinite(d.net) && d.net >= 0 && (expected > 0 || expected === 0 && d.net === 0) && d.start >= f2Cutoff)
                  merged.set(d.start, { start: d.start, end: d.end, net: d.net, expected });
              } catch {}
            }
            f2ArchiveNext = merged;
            cohorts = [[...merged.values()]];
          }
          const o = calculateMeasurement(pool, cohorts, distinct, t);
          const rank = o.activeDays * 2 + (collected.some((x) => x.live) ? 1 : 0);
          if (rank > bestRank) { best = o; bestAuto = auto; bestRank = rank; }
        } catch {}
      };
      // Settled: all five days mined, by a sample still mining.
      const settled = () => bestRank >= DAYS * 2 + 1;
      await consider(group.map((s) => s.target));
      let stored = null;
      if (DISCOVER[pool] && !settled()) {
        stored = (await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(autoKey(pool)).first())?.v ?? null;
        const tried = new Set(group.map((s) => s.target));
        if (stored && !tried.has(stored)) { tried.add(stored); await consider([stored], stored); }
        if (!settled()) {
          let found = [];
          try { found = await DISCOVER[pool](env, [stored, ...group.map((s) => s.target)].filter(Boolean)); } catch {}
          const fresh = [...new Set(found.map((a) => sanitizeTarget(pool, a)).filter((a) => a && !tried.has(a)))];
          for (const target of rotation(fresh, t)) {
            await consider([target], target);
            if (settled()) break;
          }
        }
      }
      if (!best) throw new Error("no_complete_window");
      await env.DB.batch([
        env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(key(pool), JSON.stringify(best), t),
        env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(`realfees:last-success:${pool}`, "1", t),
        ...(f2ArchiveNext?.size ? [env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(
          F2POOL_HISTORY_KEY, JSON.stringify(Object.fromEntries([...f2ArchiveNext].map(([s, d]) => [s, [d.net, d.expected]]))), t)] : []),
        ...(bestAuto && bestAuto !== stored ? [env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(autoKey(pool), bestAuto, t)] : []),
      ]);
    } catch {
      // Never log an upstream URL, credential, account identifier or response.
      console.warn("real-fee sample unavailable", pool);
      await env.DB.batch([
        env.DB.prepare("UPDATE kv SET ts=? WHERE k=? AND v=?").bind(t - 3300, leaseKey, token),
        // CASE evaluates lazily, so a malformed value is deleted instead of failing json_extract.
        env.DB.prepare(`DELETE FROM kv WHERE k=? AND CASE WHEN json_valid(v)
          THEN coalesce(json_extract(v, '$.end'), 0) < ? ELSE 1 END`).bind(key(pool), oldestEnd(t)),
      ]);
    }
  }
  await refreshPerynFees(env);
}

// ── Peryn (peryn.ai): PPS+ per fee tier ───────────────────────────────────────────────────────────────────────
// Its public dashboard for an address (app.peryn.ai/address/<a>, no sign-in) states the PPS+ fee that address pays
// ("PPS+ · 0.5% fee (Founding Miner)" or "PPS+ · 2% fee"; its layout changed on 2026-11-22, see perynAddress), and lists its hashrate per UTC day for 7 days (credited
// share difficulty over the day, three significant figures) and the $PEARL credited per day for 14 (two decimals)
// beside Peryn's own prediction. Its JSON API (/api/v1/miner) has no history. Addresses come from its payout
// batches (/api/v1/payments, each transaction's outputs less the pool's own inputs), largest first.
// 2026-11-03, Oct 29 – Nov 2 against this chain integral: Founding Miner addresses 0.78% (11 addresses, 26 days),
// everyone else 1.26% (4, 10); "Founding Miner Claimed" badges that still state 1% count with the 1%. From
// 2026-11-21 new addresses pay 2% ("standard" from then); those 1% addresses are labelled Founding Miner and left out.
// A day counts when the address mined the day before too (a first day comes ~2% short: what is credited a few
// minutes late lands on the next day) and Peryn's prediction is within 3% of ours (a day with PPLNS work, or a
// misread figure, is not a PPS+ day).
const PERYN_APP = "https://app.peryn.ai", PERYN_TX = "https://blockbook.pearlresearch.ai/api/v2/tx/";
const PERYN_PAYMENTS = 12, PERYN_PAGES = 32, PERYN_PAGE_BYTES = 4_000_000, PERYN_SETTLE = 1800, PERYN_BATCH = 4;
export const PERYN_MAX_HASHRATE = 50e15;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const HASH_UNITS = { H: 1, kH: 1e3, KH: 1e3, MH: 1e6, GH: 1e9, TH: 1e12, PH: 1e15, EH: 1e18 };
const figure = (s) => { const v = Number(String(s).replace(/,/g, "")); return Number.isFinite(v) && v >= 0 ? v : null; };
// "28 Oct" on a page read at t: the latest such day not after t.
function perynDay(d, m, t) {
  const month = MONTHS.indexOf(m), day = Number(d);
  if (month < 0 || !(day >= 1 && day <= 31)) return null;
  const year = new Date(t * 1000).getUTCFullYear();
  for (const y of [year, year - 1]) {
    const s = Date.UTC(y, month, day) / 1000;
    if (new Date(s * 1000).getUTCDate() === day && s <= t) return s;
  }
  return null;
}

export function perynPayees(txs, maxPaid = Infinity) {
  const pool = new Set(), paid = new Map();
  for (const tx of txs) for (const v of tx?.vin || []) for (const a of v?.addresses || []) pool.add(a);
  for (const tx of txs) for (const o of tx?.vout || []) {
    const a = o?.addresses?.[0], v = number(o?.value);
    if (typeof a !== "string" || !/^prl1[0-9a-z]{20,100}$/.test(a) || pool.has(a) || v == null || v <= 0) continue;
    paid.set(a, (paid.get(a) || 0) + v);
  }
  return [...paid].filter(([, v]) => !(v > maxPaid)).sort((a, b) => b[1] - a[1]).map(([a]) => a);
}

// The page as served from 2026-11-22: the payout badge reads "PPS+ 0.5%" (just "PPS+" for VIP and custom-rate
// accounts) after an empty status dot, and its ⓘ tip (also its aria-label) carries the fee line, now naming both
// schemes: "PPS+ · 0.5% fee (Founding Miner) · PPLNS · no fee · …", "PPS+ · 2% fee · PPLNS · 1% fee". Workers no
// longer show a mode. Peryn's PPS+ went to 2% for new addresses; earlier ones that kept 1% now state
// "PPS+ · 1% fee (Founding Miner) · PPLNS · 1% fee" — neither tier (Founding Miners pay PERYN_FOUNDING_FEE).
const PERYN_FOUNDING_FEE = "0.5", PERYN_STANDARD_FEE = 2;
const PERYN_FEE = /[>"]PPS\+ · ([0-9.]+)% fee( \(Founding Miner\))?(?=[<"\\]| · )/g;

// One address's dashboard: its tier, quoted feeRate and days, or null unless every worker shown is on PPS+ (excluding VIP custom-rebate accounts).
export function perynAddress(html, t = now()) {
  if (typeof html !== "string") return null;
  // Every statement of the fee must agree (the badge's tip is in the page twice, and again in its React payload).
  const fees = new Set([...html.matchAll(PERYN_FEE)].map((m) => `${m[1]}${m[2] ? " founding" : ""}`));
  const [rate, founding] = fees.size === 1 ? [...fees][0].split(" ") : [];
  const feeRate = Number(rate);
  const mode = html.match(/data-payout-mode="[^"]*">(?:<span aria-hidden="true"[^>]*><\/span>)?([^<]*)</);
  const badge = mode?.[1].match(/^PPS\+ ([0-9.]+)%/);
  if (!rate || !Number.isFinite(feeRate) || feeRate < 0 || feeRate > 100 || !mode || !/^PPS\+/.test(mode[1]) ||
      badge && badge[1] !== rate || />PPLNS</.test(html) || />VIP Miner</i.test(html))
    return null;
  if (founding && rate !== PERYN_FOUNDING_FEE) return null;
  const hashrate = new Map(), credit = new Map(), seen = new Set();
  for (const [, d, m, v, u] of html.matchAll(/<title>(\d{1,2}) ([A-Z][a-z]{2}): ([\d,.]+) ([kKMGTPE]?H)\/s<\/title>/g)) {
    const s = perynDay(d, m, t), h = figure(v);
    if (s == null || h == null) continue;
    if (hashrate.has(s)) seen.add(s);
    hashrate.set(s, h * HASH_UNITS[u]);
  }
  // From 2026-11-28 Peryn replaced the SVG hashrate bars with a canvas chart whose daily H/s series sits in the RSC payload.
  if (!hashrate.size) {
    for (const [, iso, v] of html.matchAll(/\\?"day\\?":\\?"(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?Z\\?",\\?"hashrate\\?":([0-9.eE+-]+)/g)) {
      const s = Date.parse(`${iso}T00:00:00Z`) / 1000, h = Number(v);
      if (!Number.isFinite(s) || s > t || !Number.isFinite(h) || h < 0) continue;
      if (hashrate.has(s)) seen.add(s);
      hashrate.set(s, h);
    }
  }
  for (const [, d, m, p, a] of html.matchAll(/<title>(\d{1,2}) ([A-Z][a-z]{2}): predicted ([\d,.]+) \$PEARL, actual ([\d,.]+) \$PEARL<\/title>/g)) {
    const s = perynDay(d, m, t), predicted = figure(p), actual = figure(a);
    if (s == null || predicted == null || actual == null) continue;
    if (credit.has(s)) seen.add(s);
    credit.set(s, { predicted, actual });
  }
  // A day listed twice is ambiguous: neither reading counts.
  const days = [...credit].filter(([s]) => !seen.has(s)).map(([start, c]) => ({ start, ...c, hashrate: hashrate.get(start) ?? null }));
  return { tier: founding ? "founding" : "standard", feeRate, days };
}

// Each address of the tier that has a countable day in the window: its credited and theoretical PRL there.
// `standardFee`: when set, standard-tier addresses must state this exact fee rate (excludes grandfathered 1% / custom rates).
function perynTierSample(tier, addresses, points, t, standardFee = null) {
  const end = Math.floor(t / DAY) * DAY, start = end - DAYS * DAY;
  const days = new Set(), used = [];
  for (const [i, a] of addresses.entries()) {
    if (a?.tier !== tier || a.days.some((d) => d.hashrate > PERYN_MAX_HASHRATE)) continue;
    if (tier === "standard" && standardFee != null && a.feeRate !== standardFee) continue;
    const byDay = new Map(a.days.map((d) => [d.start, d]));
    const feeFrac = Number.isFinite(a.feeRate) ? a.feeRate / 100 : (tier === "founding" ? 0.005 : PERYN_STANDARD_FEE / 100);
    let net = 0, expected = 0;
    for (const d of a.days) {
      if (d.start < start || d.start >= end || !(d.hashrate > 0) || !(d.actual > 0)) continue;
      // Require steady prior-day mining (>= 50% of today's hashrate, or >= 50% credit when prior hashrate is outside the 7d chart)
      // so ramp-up days do not lose midnight spillover credits.
      const prev = byDay.get(d.start - DAY);
      if (!prev || !(prev.actual > 0) || (prev.hashrate != null ? prev.hashrate < d.hashrate * 0.5 : prev.actual < d.actual * 0.5)) continue;
      let e;
      try { e = expectedEarnings(points, { start: d.start, end: d.start + DAY, hashrate: d.hashrate }); } catch { continue; }
      // Peryn's `predicted` is already net of fee and may include up to a 5% difficulty-volatility buffer (Terms §12.4):
      // check against [(1 - fee) * 0.90, 1.03] instead of ±3% around gross theory, avoiding survival-bias cutoff at 3%.
      const predRatio = e > 0 ? d.predicted / e : NaN;
      if (!(e > 0) || !(predRatio >= (1 - feeFrac) * 0.90 && predRatio <= 1.03)) continue;
      net += d.actual; expected += e; days.add(d.start);
    }
    if (expected > 0) used.push({ i, net, expected });
  }
  return { start, end, days, used };
}

// The tier's Real Cost is the median of its addresses' own (1 − credited ÷ theory): a few large accounts on private
// terms pull a PRL-weighted figure below what an ordinary miner pays (2026-11-22: 2% addresses weighted 1.81%, median
// 2.19%; user: 中位数). netPRL / expectedPRL stay the tier's totals.
export function perynMeasurement(tier, addresses, points, t = now(), standardFee = null) {
  const { start, end, days, used } = perynTierSample(tier, addresses, points, t, standardFee);
  const costs = used.map((u) => (1 - u.net / u.expected) * 100).sort((a, b) => a - b), mid = costs.length >> 1;
  const o = { pool: PERYN, scheme: "PPS+", tier, netPRL: used.reduce((s, u) => s + u.net, 0), expectedPRL: used.reduce((s, u) => s + u.expected, 0),
    start, end, measuredAt: t, estimated: true, sampleCount: DAYS, activeDays: days.size, addresses: used.length,
    // The days that counted (the window can be wider): what the figure's period shows.
    ...(days.size ? { from: Math.min(...days), to: Math.max(...days) + DAY } : {}),
    medianPercent: costs.length % 2 ? costs[mid] : (costs[mid - 1] + costs[mid]) / 2, theoryBasis: "hashrate_chain" };
  if (!validMeasurement(o, t)) throw new Error("no_complete_window");
  return o;
}

// A private panel of addresses that counted last time, per tier, read first each day so each tier's median rests on
// enough addresses: the 32 largest payees are mostly VIP and Founding Miners, with few paying the 2% list fee.
// Seeded 2026-11-23 with 2% payees found from the chain. Never served: the key has no public: prefix.
const PERYN_PANEL_KEY = "realfees:peryn-panel", PERYN_PANEL = { standard: 16, founding: 6 };
async function readPerynPanel(db) {
  try {
    const v = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k=?").bind(PERYN_PANEL_KEY).first())?.v || "[]");
    return Array.isArray(v) ? v.filter((p) => typeof p?.a === "string" && /^prl1[0-9a-z]{20,100}$/.test(p.a) && Object.hasOwn(PERYN_PANEL, p.tier)) : [];
  } catch { return []; }
}
// Peryn's current standard PPS+ list fee from the latest overview snapshot (no extra upstream fetch), else PERYN_STANDARD_FEE.
async function readPerynStandardFee(db) {
  try {
    const snap = JSON.parse((await db.prepare("SELECT v FROM kv WHERE k='public:overview:v1'").first())?.v || "null");
    const fee = snap?.rows?.find((r) => r?.name === PERYN && !r.solo)?.payouts?.find((p) => !p.solo && p.scheme === "PPS+")?.fee;
    return Number.isFinite(fee) && fee >= 0 && fee <= 100 ? fee : PERYN_STANDARD_FEE;
  } catch { return PERYN_STANDARD_FEE; }
}
// Panel addresses Peryn paid in the batches read today, each tier up to its share.
export function perynPanelTargets(panel, payees) {
  const paid = new Set(payees);
  return PERYN_TIERS.flatMap((tier) => panel.filter((p) => p.tier === tier && paid.has(p.a)).slice(0, PERYN_PANEL[tier]).map((p) => p.a));
}
// Tomorrow's panel: today's addresses that counted, in today's reading order (panel first), each tier up to its share.
export function perynNextPanel(usable, points, t, standardFee = null) {
  return PERYN_TIERS.flatMap((tier) => perynTierSample(tier, usable.map((r) => r.page), points, t, standardFee).used
    .slice(0, PERYN_PANEL[tier]).map((u) => ({ a: usable[u.i].a, tier })));
}

async function getPage(env, url) {
  if (!await reserveBudget(env.DB, PERYN, 1, now())) throw new Error("busy");
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "text/html", "accept-language": "en" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
  if (r.status !== 200) throw new Error("upstream");
  return readCapped(r, PERYN_PAGE_BYTES);
}
async function settled(items, read) {
  const out = [];
  for (let i = 0; i < items.length; i += PERYN_BATCH)
    out.push(...await Promise.allSettled(items.slice(i, i + PERYN_BATCH).map(read)));
  return out.flatMap((r) => r.status === "fulfilled" && r.value ? [r.value] : []);
}

// Once a day, half an hour after 00:00 UTC (Peryn credits a few minutes late); a failed read tries again next hour.
export async function refreshPerynFees(env) {
  const t = now(), end = Math.floor(t / DAY) * DAY, doneKey = `realfees:last-success:${PERYN}`;
  if (t - end < PERYN_SETTLE) return;
  if ((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(doneKey).first())?.v === String(end)) return;
  const leaseKey = `realfees:lease:${PERYN}`, token = crypto.randomUUID();
  const lease = await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?)
    ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts WHERE kv.ts<=?`)
    .bind(leaseKey, token, t, t - 3600).run();
  if (!lease.meta.changes) return;
  const outdated = PERYN_TIERS.map((tier) => env.DB.prepare(`DELETE FROM kv WHERE k=? AND CASE WHEN json_valid(v)
    THEN coalesce(json_extract(v, '$.end'), 0) < ? ELSE 1 END`).bind(perynKey(tier), oldestEnd(t)));
  try {
    const payments = (await getJSON(env, PERYN, `${PERYN_APP}/api/v1/payments?limit=${PERYN_PAYMENTS}`))?.payments;
    const txids = [...new Set((Array.isArray(payments) ? payments : []).flatMap((p) => Array.isArray(p?.txids) ? p.txids : []))]
      .filter((id) => /^[0-9a-f]{64}$/.test(id)).slice(0, 2 * PERYN_PAYMENTS);
    const txs = await settled(txids, (id) => getJSON(env, PERYN, PERYN_TX + id));
    if (!txids.length || txs.length < txids.length / 2) throw new Error("upstream");
    const { results: points } = await env.DB.prepare("SELECT height,ts,difficulty FROM network_samples WHERE ts>=? ORDER BY ts,height")
      .bind(oldestEnd(t) - (DAYS + 3) * DAY).all();
    const distinct = points.filter((p, i) => !i || p.ts > points[i - 1].ts);
    let maxPaid = Infinity;
    try {
      const capDayPRL = expectedEarnings(distinct, { start: end - DAY, end, hashrate: PERYN_MAX_HASHRATE });
      if (capDayPRL > 0) maxPaid = 1.05 * capDayPRL * 1e8 * Math.min(1, Math.max(txs.length, 6) / PERYN_PAYMENTS);
    } catch {}
    const payees = perynPayees(txs, maxPaid);
    const panel = perynPanelTargets(await readPerynPanel(env.DB), payees);
    const targets = [...panel, ...payees.filter((a) => !panel.includes(a))].slice(0, PERYN_PAGES);
    const read = await settled(targets, async (a) => ({ a, page: perynAddress(await getPage(env, `${PERYN_APP}/address/${a}`), t) }));
    if (!targets.length || read.length < targets.length / 2) throw new Error("upstream");
    const usable = read.filter((r) => r.page);
    // If zero pages parsed (e.g. markup change or upstream block), never wipe the panel or mark the day done.
    if (!usable.length) throw new Error("upstream");
    const pages = usable.map((r) => r.page), standardFee = await readPerynStandardFee(env.DB);
    const found = PERYN_TIERS.flatMap((tier) => { try { return [perynMeasurement(tier, pages, distinct, t, standardFee)]; } catch { return []; } });
    const nextPanel = perynNextPanel(usable, distinct, t, standardFee);
    await env.DB.batch([
      ...found.map((o) => env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(perynKey(o.tier), JSON.stringify(o), t)),
      ...(nextPanel.length ? [env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(PERYN_PANEL_KEY, JSON.stringify(nextPanel), t)] : []),
      // A tier without enough days this time keeps yesterday's figure only while it is still current.
      ...outdated,
      ...(found.length ? [env.DB.prepare("INSERT OR REPLACE INTO kv (k,v,ts) VALUES (?,?,?)").bind(doneKey, String(end), t)] : []),
    ]);
  } catch {
    // Never log an address or a response.
    console.warn("real-fee sample unavailable", PERYN);
    await env.DB.batch(outdated);
  }
}
