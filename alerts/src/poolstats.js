// Full pool adapters, ported from WidgetShared/Pools. Rates are always raw H/s.
import {
  sanitizeTarget,
  readCapped,
  UA,
  MAX_BODY,
  SOURCES,
  normalizeWorkers,
  statsRequests,
  DELISTED,
  heroHashScale,
} from "./pools.js";
import { cached, sha256, webJson as json, now } from "./http.js";
import { noteHealth } from "./health.js";
// How long a read of the pool may take: as long as a client waits for this reply (web/src/api.ts, which the
// Android app shares; the iOS app and widget wait less). A read that outlives a client still fills the cache
// for its next try (cached() hands the build to waitUntil). Peryn's miner endpoint took 16 s on 2026-12-07,
// twice the 8 s the 掉线提醒 polls allow.
export const STATS_TIMEOUT_MS = 30_000;
const n = (v) => {
  const x = typeof v === "string" ? Number(v.replace(/,/g, "")) : v;
  return typeof x === "number" && Number.isFinite(x) ? x : 0;
};
const list = (v) => (Array.isArray(v) ? v : []);
const rows = (v) => list(v).filter((x) => x && typeof x === "object");
const sum = (xs, fn) => list(xs).reduce((s, x) => s + fn(x), 0);
const windows = ["live", "hour", "day"];
const initial = () => ({
  windows,
  rates: {},
  pending: 0,
  pendingKind: "pending",
  paid: 0,
  workers: [],
  partial: false,
});
const rateText = (s) => {
  const [v, u] = String(s || "").split(/\s+/);
  return (
    n(v) *
    ({
      "EH/S": 1e18,
      "PH/S": 1e15,
      "TH/S": 1e12,
      "GH/S": 1e9,
      "MH/S": 1e6,
      "KH/S": 1e3,
    }[u?.toUpperCase()] || 1)
  );
};
const prl = (row) => String(row.coin_type || "pearl").toLowerCase() === "pearl";

/// Parse recorded replies; optional replies may be null, never fabricate worker averages.
export function parseStats(pool, replies, t = now()) {
  const [o, extra, third] = replies;
  if (!o || typeof o !== "object") throw new Error("invalid reply");
  const s = initial();
  const identities = SOURCES[pool].parse(pool === "Pearl Fortune" ? (extra || { data: { workers: [] } }) : o, t);
  const withRates = (raw, rates) => (identities.workers || []).map((w, i) => ({ ...w, rates: rates(raw[i]) }));
  if (pool === "AlphaPool") {
    if (
      !(
        n(o.last_seen) ||
        list(o.workers).length ||
        n(o.balance_prl) ||
        n(o.total_paid_prl) ||
        n(o.estHash24hRaw)
      )
    )
      return { missing: true };
    s.rates = { hour: n(o.estHash1hRaw), day: n(o.estHash24hRaw) };
    s.pending = n(o.balance_prl);
    s.paid = n(o.total_paid_prl);
    s.workers = withRates(rows(o.workers), (w) => ({ live: rateText(w.hashrate_live), hour: rateText(w.hashrate_1h), day: rateText(w.hashrate) }));

  } else if (pool === "Lucky Pool") {
    // The address's PROP and PPS accounts (pools.js), as one miner: each has its own rigs, balance and payments.
    const accounts = [o, extra].filter((a) => a?.stats);
    if (!accounts.length) return { missing: true };
    const total = (read) => sum(accounts, (a) => n(read(a.stats)));
    s.rates = {
      live: total((st) => st.hashrate),
      hour: total((st) => st.hashrateAvg?.["1h"]),
      day: total((st) => st.hashrateAvg?.["24h"]),
    };
    s.pending = (total((st) => st.unlocked) + total((st) => st.locked)) / 1e8;
    s.paid = total((st) => st.paid) / 1e8;
    s.pendingKind = "withdrawableAndUnconfirmed";
    s.workers = accounts.flatMap((a) => SOURCES[pool].parse(a, t).workers.map((w, i) => {
      const raw = rows(a.workers)[i];
      return { ...w, rates: { live: n(raw.hashrate), hour: n(raw.hashrateAvg?.["1h"]), day: n(raw.hashrateAvg?.["24h"]) } };
    }));

  } else if (pool === "HeroMiners") {
    const st = o.stats || {};
    const pending = sum(o.unconfirmed, (x) => {
      const p = typeof x === "string" ? x.split(":") : null;
      return (p ? p[7] : x.status) === "orphaned" ? 0 : n(p ? p[4] : x.reward);
    });
    const paid = sum(o.payments, (x) => n(String(x).split(":")[1]));
    if (
      !(
        n(st.hashrate) ||
        n(st.balance) ||
        n(st.paid) ||
        n(st.lastShare) ||
        list(o.workers).length ||
        pending ||
        paid
      )
    )
      return { missing: true };
    // The pool's own rate rides along since the rebuild; a reply without it says by the address's own rates.
    const k = heroHashScale(n(st.poolHashrate) || Math.max(n(st.hashrate), n(st.hashrate_1h), n(st.hashrate_24h)));
    s.rates = {
      live: n(st.hashrate) * k,
      hour: n(st.hashrate_1h) * k,
      day: n(st.hashrate_24h) * k,
    };
    s.pending = (n(st.balance) + pending) / 1e8;
    s.paid = (n(st.paid) || paid) / 1e8;
    s.workers = withRates(rows(o.workers), (w) => ({ live: n(w.hashrate) * k, hour: n(w.hashrate_1h) * k, day: n(w.hashrate_24h) * k }));

  } else if (pool === "Pearl Fortune") {
    const d = o.data,
      c = extra?.data,
      ledger = third?.data;
    if (!d) return { missing: true };
    const bal = n(d.balance?.balance_atomic),
      pend = n(d.pending_shares?.pending_estimate_amount_atomic);
    s.paid = n(ledger?.sum_payout_amount_coin);
    if (!(bal || pend || s.paid || list(c?.workers).length))
      return { missing: true };
    const live = n(c?.summary?.reported_hashrate);
    const roll = (h) =>
      n(
        list(d.hourly_shares?.rolling_hashrates).find((x) => x.hours === h)
          ?.hashrate,
      );
    const series = list(d.hourly_shares?.series).filter(
      (p) =>
        n(p.total_share_sum) > 0 &&
        p.pool_hashrate != null &&
        p.share_sum != null,
    );
    const derived =
      sum(
        series,
        (p) => (n(p.share_sum) / n(p.total_share_sum)) * n(p.pool_hashrate),
      ) / (series.length || 1);
    s.rates = { live, hour: roll(1) || live, day: roll(24) || derived || live };
    s.pending = (bal + pend) / 1e8;
    // Per rig (the app's PearlFortuneSource.rigs): live = Σ what the mining software reports on
    // its live connections, left out when a live one reports nothing; 1h / 24h = the pool's
    // own measurement. Before 2026-11-06 a rig was one connection with no measurement.
    s.workers = withRates(rows(c?.workers), (w) => {
      const live = (Array.isArray(w.sessions) ? rows(w.sessions) : [w]).filter((x) => x.stale === false);
      const reports = live.filter((x) => (x.reported_telemetry?.hashrate_source ?? "miner") === "miner" && x.reported_hashrate != null);
      const r = {}, m = w.pool;
      if (!live.length) r.live = 0;
      else if (reports.length) r.live = sum(reports, (x) => n(x.reported_hashrate));
      if (n(m?.observed_1h_s) > 0 && m.hashrate_1h != null) r.hour = n(m.hashrate_1h);
      if (n(m?.observed_24h_s) > 0 && m.hashrate_24h != null) r.day = n(m.hashrate_24h);
      return r;
    });
  } else if (pool === "Kryptex") {
    s.pending = n(extra?.total);
    s.paid = n(third?.paid);
    if (
      !(list(o.results).length || s.pending || s.paid || n(extra?.last_active))
    )
      return { missing: true };
    s.windows = ["m30", "h3", "day"];
    s.workers = withRates(rows(o.results), (w) => ({ m30: n(w.avg_hashrate_30m), h3: n(w.avg_hashrate_3h), day: n(w.avg_hashrate_24h) }));

  } else if (pool === "Jetski") {
    if (identities.missing) return { missing: true };
    s.windows = ["live", "hour", "h6"];
    s.rates = { live: n(o.hashrate_5m), hour: n(o.hashrate_1h), h6: n(o.hashrate_6h) };
    const confirming = n(o.pending_balance_grains) || n(o.estimated_pending_balance_grains);
    s.pending = (n(o.current_balance_grains) + confirming) / 1e8;
    s.paid = n(o.total_paid_grains) / 1e8;
    s.workers = withRates(rows(o.workers), (w) => ({ live: n(w.hashrate_5m), hour: n(w.hashrate_1h), h6: n(w.hashrate_6h) }));
  } else if (pool === "Peryn") {
    if (identities.missing) return { missing: true };
    // 1h and 24h only, both from accepted shares; owed (paid every 2 h from 1 PRL) + still confirming.
    s.windows = ["hour", "day"];
    s.rates = { hour: n(o.hashrate1h), day: n(o.hashrate24h) };
    s.pending = n(o.balance?.owedPrl) + n(o.balance?.pendingPrl);
    s.paid = n(o.balance?.paidPrl);
    s.workers = withRates(rows(o.workers), (w) => ({ hour: n(w.hashrate1h), day: n(w.hashrate24h) }));
  } else if (pool === "Pearlhash.io") {
    // Its own 5-minute, 30-minute, 3-hour and 24-hour averages, for the account and for each worker. Amounts are
    // text in PRL: the balance it owes (paid from 1 PRL) + what is still pending; `paid` is the lifetime total.
    const pending = n(extra?.balance) + n(extra?.pending), paid = n(third?.paid);
    if (identities.missing && !pending && !paid) return { missing: true };
    const rate = (h) => ({ live: n(h?.avg_5m), m30: n(h?.avg_30m), h3: n(h?.avg_3h), day: n(h?.avg_24h) });
    s.windows = ["live", "m30", "h3", "day"];
    s.rates = rate(o.hashrate);
    s.pending = pending;
    s.paid = paid;
    s.workers = withRates(rows(o.workers), (w) => rate(w.hashrate));
  } else if (pool === "F2Pool") {
    const d = o.originData;
    if (!d) return { missing: true };
    s.windows = ["m15", "day"];
    s.rates = {
      m15: n(d.summary?.hash_rate),
      day: n(d.summary?.hash_rate_daily),
    };
    const html = typeof third === "string" ? third : "";
    const bal = n(html.match(/data-balance="?([0-9][0-9.,]*)/)?.[1]);
    const est = n(
      html
        .split("revenue-est-today-tooltip")[1]
        ?.match(/class="num"[^>]*>\s*([0-9][0-9.,]*)/)?.[1],
    );
    s.pending = bal > 0 || est <= 0 ? bal : est;
    s.pendingKind = bal > 0 || est <= 0 ? "pending" : "todayEstimate";
    s.paid = sum(extra?.data, (x) => n(x.amount));
    s.workers = withRates(rows(d.workers), (w) => ({ m15: n(w.hashrate) * 1e12, day: n(w.hashrate_last_day) * 1e12 }));
    s.partial = n(d.worker_length_all) > s.workers.length;
  } else throw new Error("unknown pool");
  // Every worker: the clients total the per-worker rates, so a cut list would under-count the account.
  const normalized = normalizeWorkers({ workers: s.workers, partial: s.partial }, Infinity);
  s.workers = normalized.workers;
  s.partial = normalized.partial;
  s.workers.sort((a, b) => Number(b.online) - Number(a.online) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return s;
}

/// Reserve all requests atomically before starting any: concurrent cache misses share a cap.
export async function reserveBudget(db, pool, count, t, ip) {
  const limit = 60;
  if (!Number.isSafeInteger(count) || count < 1 || count > limit) return false;
  const reserve = (key, cap) => db
    .prepare(
      `INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)
    ON CONFLICT(k) DO UPDATE SET v = CAST(kv.v AS INTEGER) + excluded.v
    WHERE CAST(kv.v AS INTEGER) + excluded.v <= ? RETURNING v`,
    )
    .bind(key, String(count), t, cap)
    .first();
  // Charge misses, not cached reads. One caller may spend at most a third of
  // the global allowance; failing the global reservation only burns its share.
  if (ip != null && !await reserve(`pb:ip:${pool}:${Math.floor(t / 60)}:${await sha256(ip)}`, Math.floor(limit / 3))) return false;
  const row = await reserve(`pb:${pool}:${Math.floor(t / 60)}`, limit);
  return !!row;
}
export async function poolStats(env, body, ctx, ip = "?") {
  const addr = sanitizeTarget(body?.pool, body?.addr, body?.acct);
  if (!addr) return json({ ok: false, error: "bad target" }, 400);
  const pool = body.pool,
    t = now();
  if (DELISTED.has(pool)) return json({ ok: false, error: "delisted" }, 410);
  try {
    return await cached(
      `pool/${encodeURIComponent(pool)}/${await sha256(addr)}`,
      300,
      ctx,
      async () => {
        const urls = statsRequests(pool, addr);
        if (!(await reserveBudget(env.DB, pool, urls.length, t, ip)))
          throw new Error("busy");
        const replies = await Promise.allSettled(
          urls.map(async (url, i) => {
            const html = pool === "F2Pool" && i === 2;
            const r = await fetch(url, {
              headers: {
                "user-agent": UA,
                accept: html ? "text/html" : "application/json",
                ...(!html ? SOURCES[pool].headers : {}),
              },
              redirect: "manual",
              signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
            });
            if (
              (i === 0 || SOURCES[pool].pps) &&
              (SOURCES[pool].gone || []).includes(r.status)
            )
              return { missing: true };
            if (r.status !== 200) throw Object.assign(new Error("upstream"), { status: r.status });
            const text = await readCapped(r, SOURCES[pool].maxBody || MAX_BODY);
            return html ? text : JSON.parse(text);
          }),
        );
        // 数据源掉线提醒 (health.js): did the pool answer for this miner?
        await noteHealth(env.DB, [[`miner:${pool}`, replies[0].status === "fulfilled", replies[0].reason]], t);
        if (replies[0].status === "rejected") throw new Error("upstream");
        // Missing only if every account of the address is (Lucky Pool keeps two; the other pools' second reads are extras).
        if ((SOURCES[pool].pps ? replies : replies.slice(0, 1)).every((r) => r.value?.missing)) return { ok: true, missing: true };
        const partial = replies.some((r) => r.status === "rejected");
        const s = parseStats(
          pool,
          replies.map((r) => (r.status === "fulfilled" ? r.value : null)),
          t,
        );
        // Optional failures cannot prove that an account has never existed.
        if (s.missing && partial) throw new Error("upstream");
        return {
          ok: true,
          pool,
          ts: t,
          ...s,
          ...(s.missing ? {} : { partial: partial || s.partial }),
        };
      },
    );
  } catch (e) {
    return e.message === "busy"
      ? json({ ok: false, error: "busy", retry_after: 60 - (t % 60) }, 429)
      : json({ ok: false, error: "upstream" }, 502);
  }
}
