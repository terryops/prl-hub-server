// 掉线提醒: one miner's workers on one pool — which are online, and when each was
// last heard from. The same endpoints and the same "online" rule as the app's
// per-pool sources (Sources/WidgetShared/Pools/*.swift), so a push never
// disagrees with the app's monitor card.
//
// Every URL requested is built here from a pool in POOLS and an identifier that
// passed sanitizeTarget — never from a URL a client sent.

/// A worker counts as online for this long after its last share, on the pools
/// that publish only a timestamp (the app's rule).
const STALE = 600;
export const TIMEOUT_MS = 8_000;
export const MAX_BODY = 2_000_000;
/// Workers tracked per miner by the offline alerts (each one's state is stored in D1); a longer list is cut
/// (by name) and read as partial. /v1/pool/stats returns every worker: a cut list under-counts the total.
export const MAX_WORKERS = 500;
export const UA = "PearlHubAlerts/1.0 (+https://pearlhub.net)";
/// The name tracked for a worker the pool lists without one (i18n.js shows it localized).
export const ANON = "(unnamed)";
/// HeroMiners reported every hashrate >>32 (the pool ≈803 M for 3.45 EH/s, one GPU ≈52 k) until its
/// 2026-11-18 rebuild, which reports plain H/s (the pool ≈3.7e18, one GPU ≈1e14). `poolRate` is the
/// pool's own rate from the same reply: from 1e12 on it is H/s — read >>32 it would be 45× the network.
export const heroHashScale = (poolRate) => (poolRate >= 1e12 ? 1 : 2 ** 32);

const num = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") { const n = Number(v.replace(/,/g, "")); return Number.isFinite(n) ? n : 0; }
  return 0;
};
const text = (v) => (typeof v === "string" ? v.trim() : "");
const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
/// A unix-seconds stamp, or null when the pool gave none.
const stamp = (s) => (s > 0 ? Math.floor(s) : null);
const MISSING = { missing: true };
/// Jetski's "<address>.<name>" → the name its page shows (JetskiSource.workerName).
export const jetskiName = (v) => {
  const s = text(v), dot = s.indexOf(".");
  return dot < 0 ? s || "default" : s.slice(dot + 1) || "default";
};

// Each pool: `url(addr)` (+ `headers`), `gone` — the HTTP statuses that mean "no
// such miner here" — and `parse(json, now)` → { workers, partial? } | MISSING.
// A worker is { name, online, last } — last = unix s of its last share, or null.
// `pps(addr)`: a second account the pool keeps for the same address, answering as `url` does; the miner is both.
// Kryptex's PRL API. prl-api.kryptex.network (used since 2026-09, when this host served a JS challenge) stopped
// answering around 2026-12-04 18:30 UTC; the pool's own site now reads the same paths here, with no challenge.
export const KRYPTEX_API = "https://pool.kryptex.com/prl/api";
export const SOURCES = {
  AlphaPool: {
    url: (a) => `https://pearl.alphapool.tech/api/miner/${a}`,
    // Answers 200 for any address; a stranger has no history at all.
    parse(o, now) {
      const rigs = list(o.workers);
      const known = num(o.last_seen) > 0 || rigs.length > 0 || num(o.balance_prl) > 0
        || num(o.total_paid_prl) > 0 || num(o.estHash24hRaw) > 0;
      if (!known) return MISSING;
      return {
        workers: rigs.map((w) => {
          const last = stamp(num(w.time));
          return { name: text(w.name), online: typeof w.online === "boolean" ? w.online : last != null && now - last < STALE, last };
        }),
      };
    },
  },
  "Lucky Pool": {
    url: (a) => `https://pearl.luckypool.io/api/stats_address?address=${a}`,
    // Rigs that log in as `pps:<address>` (PPS, since 2026-12-24) are an account of their own: the plain address
    // leaves them out, and answers 404 for a miner that is only on PPS.
    pps: (a) => `https://pearl.luckypool.io/api/stats_address?address=pps:${a}`,
    gone: [404],
    parse(o, now) {
      if (!o.stats) return MISSING;
      return {
        workers: list(o.workers).map((w) => {
          const last = stamp(num(w.lastShare) / 1000);   // epoch ms, as a string
          // No usable stamp: the pool listing the worker at all is the signal.
          return { name: text(w.name), online: last == null || now - last < STALE, last };
        }),
      };
    },
  },
  HeroMiners: {
    url: (a) => `https://pearl.herominers.com/api/stats_address?address=${a}&longpoll=false`,
    // A stranger gets 200 {"error":"Not found"}.
    parse(o, now) {
      const rigs = list(o.workers);
      if (!o.stats && !rigs.length) return MISSING;
      return {
        workers: rigs.map((w) => {
          const last = stamp(num(w.lastShare));
          return { name: text(w.name), online: last != null && now - last < STALE, last };
        }),
      };
    },
  },
  "Pearl Fortune": {
    // `configured` is true for any address, so this pool never says "no such miner".
    // Since 2026-11-06 a worker lists its connections (`sessions`) and is online while any
    // of them is; before, it was one connection with `stale` / `last_stats_at` on top.
    url: (a) => `https://pearlfortune.org/api/v1/miners/${a}/connections`,
    parse(o) {
      if (!o.data || typeof o.data !== "object") throw new Error("no data");
      return {
        workers: list(o.data.workers).map((w) => {
          const conns = Array.isArray(w.sessions) ? list(w.sessions) : [w];
          return {
            name: text(w.worker), online: conns.some((s) => s.stale === false),
            last: stamp(Math.max(0, ...conns.map((s) => Date.parse(text(s.last_stats_at)) / 1000 || 0))),
          };
        }),
      };
    },
  },
  Kryptex: {
    // 200 with an empty list for an address that never mined here. About 540 B a worker: a farm of
    // 3,453 workers answered 1.85 MB on 2026-12-07, close to MAX_BODY.
    url: (a) => `${KRYPTEX_API}/v3/miner/workers/${a}`,
    maxBody: 4_000_000,
    parse(o, now) {
      return {
        workers: list(o.results).map((w) => {
          // A wallet on both schemes lists one name twice.
          const solo = text(w.scheme).toLowerCase() === "solo";
          return { name: (text(w.worker) || "—") + (solo ? " (SOLO)" : ""), online: text(w.status).toLowerCase() === "online",
                   last: stamp(num(w.last_share) / 1000) };
        }),
      };
    },
  },
  Jetski: {
    // Jetski Pool. 200 with zeros and no workers for an address that never mined here;
    // 400 for one it can't parse. A worker is "<address>.<name>", stale 10 min after its
    // last share (the pool's own page). Every worker carries its share counters, so a
    // big farm runs past MAX_BODY: ~1.4 KB a worker, 2 MB at about 1,450 workers.
    url: (a) => `https://pearl.jetskipool.ai/api/stats/${a}`,
    maxBody: 4_000_000,
    parse(o, now) {
      const rigs = list(o.workers);
      const known = rigs.length > 0 || ["last_share_time", "current_balance_grains", "pending_balance_grains",
        "total_paid_grains", "rolling_24h_mined_grains", "accepted_shares"].some((k) => num(o[k]) > 0);
      if (!known) return MISSING;
      return {
        workers: rigs.map((w) => {
          const last = stamp(num(w.last_share_time));
          return { name: jetskiName(w.worker), online: last != null && now - last < STALE, last };
        }),
      };
    },
  },
  Peryn: {
    // peryn.ai. 200 with zeros and no workers for an address that never mined here; 400
    // for one it can't parse. Each worker carries the pool's own `online` flag (it tracks
    // the connection: a rig can be offline a minute after its last share) and an ISO stamp.
    url: (a) => `https://app.peryn.ai/api/v1/miner/${a}`,
    parse(o) {
      const rigs = list(o.workers), b = o.balance && typeof o.balance === "object" ? o.balance : {};
      const known = rigs.length > 0 || list(o.payouts).length > 0
        || [o.hashrate1h, o.hashrate24h, b.owedPrl, b.pendingPrl, b.paidPrl].some((v) => num(v) > 0);
      if (!known) return MISSING;
      return {
        workers: rigs.map((w) => ({ name: text(w.name), online: w.online === true, last: stamp(Date.parse(text(w.lastShare)) / 1000) })),
      };
    },
  },
  "Pearlhash.io": {
    // pearlhash.io (listed 2026-12-10; the delisted PearlHash was pearlhash.xyz). 200 with zero rates and no
    // workers for an address that never mined here, 400 for one it can't parse. Each worker carries the pool's
    // own `online` flag and its last share (unix s).
    url: (a) => `https://pearlhash.io/api/v1/pearl/miner/${a}/workers`,
    parse(o, now) {
      const rigs = list(o.workers), h = o.hashrate;
      if (!Array.isArray(o.workers) && !(h && typeof h === "object")) throw new Error("no data");
      if (!rigs.length && !["avg_5m", "avg_30m", "avg_3h", "avg_24h"].some((k) => num(h?.[k]) > 0)) return MISSING;
      return {
        workers: rigs.map((w) => {
          const last = stamp(num(w.last_share_at));
          return { name: text(w.name), online: typeof w.online === "boolean" ? w.online : last != null && now - last < STALE, last };
        }),
      };
    },
  },
  F2Pool: {
    // The account's read-only page; `addr` is "<key>" or "<key>/<account>".
    // X-Requested-With is what makes it answer JSON instead of the HTML page.
    url(a) {
      const cut = a.indexOf("/");
      const key = cut < 0 ? a : a.slice(0, cut);
      const acct = encodeURIComponent(cut < 0 ? "" : a.slice(cut + 1));
      return `https://www.f2pool.com/mining-user-prl/${key}?user_name=${acct}&action=get_pagination_workers&account=${acct}&currency=PRL`;
    },
    headers: { "x-requested-with": "XMLHttpRequest", accept: "application/json, text/javascript, */*; q=0.01" },
    gone: [404],   // key revoked or mistyped
    parse(o) {
      const d = o.originData;
      if (!d || typeof d !== "object") return MISSING;
      const rigs = list(d.workers);
      // status: 0 online · 1 offline · 2 dead — seen both as a number and a string.
      const up = (s) => s === 0 || (typeof s === "string" && /^\s*0\s*$/.test(s));
      return {
        workers: rigs.map((w) => ({ name: text(w.name), online: up(w.status), last: stamp(num(w.last_share)) })),
        // A page of a longer list: a worker that isn't on it hasn't gone anywhere.
        partial: num(d.worker_length_all) > rigs.length,
      };
    },
  },
};

/// Full cards add balance/ledger requests to the same worker endpoint used by pushes.
export function statsRequests(pool, a) {
  const primary = SOURCES[pool].url(a), p = encodeURIComponent(a);
  switch (pool) {
    case "Lucky Pool": return [primary, SOURCES[pool].pps(a)];
    case "Pearl Fortune": {
      const base = primary.replace(/\/connections$/, "");
      return [base, primary, `${base}/ledger`];
    }
    case "Kryptex": return [primary, `${KRYPTEX_API}/v1/miner/balance/${p}`, `${KRYPTEX_API}/v1/miner/payouts/${p}/stats`];
    case "Pearlhash.io": {
      const base = primary.replace(/\/workers$/, "");
      return [primary, `${base}/balance`, `${base}/payments?limit=1`];   // `paid` is the total, whatever the page
    }
    case "F2Pool": {
      const base = primary.split("&action=")[0];
      const acct = encodeURIComponent(a.includes("/") ? a.slice(a.indexOf("/") + 1) : "");
      return [primary, `${base}&action=load_payout_history_outcome&account=${acct}&currency_code=prl`, base];
    }
    default: return [primary];
  }
}

/// Pools taken down at their owner's request (PearlHash, 2026-11-17): no overview row, no stats read, no
/// offline polling, nothing asked of them. The names stay valid targets: an app's synced monitors or a device's
/// registration that still carries one is accepted whole (refusing it would drop that user's other monitors
/// and alerts too) and the delisted monitor is simply never read.
export const DELISTED = new Set(["PearlHash"]);
const DELISTED_HOSTS = ["pearlhash.xyz"];
/// An overview row of a delisted pool, under its own name or, from a directory, its domain.
export function delistedRow(r) {
  if (DELISTED.has(r?.name)) return true;
  let host = "";
  try { host = new URL(r?.url || r?.id || "").hostname.toLowerCase(); } catch {}
  return DELISTED_HOSTS.some((h) => host === h || host.endsWith("." + h));
}
/// The pools a target may name; only those in SOURCES are ever asked.
export const POOLS = [...Object.keys(SOURCES), ...DELISTED];

/// The stored form of a client's (pool, identifier), or null when it isn't one.
/// Address pools: a lowercase PRL address. F2Pool: the read-only key, plus the
/// account name the page was shared under.
export function sanitizeTarget(pool, addr, acct) {
  if (!POOLS.includes(pool) || typeof addr !== "string") return null;
  if (pool !== "F2Pool") return /^prl1[0-9a-z]{20,100}$/.test(addr) ? addr : null;
  if (!/^[0-9a-f]{16,64}$/.test(addr)) return null;
  if (acct == null || acct === "") return addr;
  if (typeof acct !== "string" || acct.length > 64 || /[\u0000-\u001f\u007f]/.test(acct)) return null;
  return `${addr}/${acct}`;
}

/// The pool's answer, read: `status` + body → { workers, partial } | { missing }.
/// Throws on anything else (a failed poll says nothing about the workers).
export function parseMiner(pool, status, body, now) {
  const src = SOURCES[pool];
  if ((src.gone || []).includes(status)) return MISSING;
  if (status !== 200) throw new Error(`http ${status}`);
  const o = JSON.parse(body);
  if (!o || typeof o !== "object") throw new Error("not an object");
  const out = src.parse(o, now);
  if (out.missing) return MISSING;
  return normalizeWorkers(out);
}

export function normalizeWorkers(out, max = MAX_WORKERS) {
  // One name, one worker: a second session of the same worker is online if either is.
  const byName = new Map();
  for (const w of out.workers) {
    const name = (w.name || "—").slice(0, 64);
    const old = byName.get(name);
    const rates = w.rates || old?.rates ? Object.fromEntries([...new Set([...Object.keys(old?.rates || {}), ...Object.keys(w.rates || {})])].map((key) => [key, (old?.rates?.[key] || 0) + (w.rates?.[key] || 0)])) : null;
    byName.set(name, { name, online: old ? old.online || w.online : w.online,
      last: old ? Math.max(old.last || 0, w.last || 0) || null : w.last,
      ...(rates ? { rates } : {}) });
  }
  let workers = [...byName.values()];
  let partial = !!out.partial;
  if (workers.length > max) {
    workers = workers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, max);
    partial = true;
  }
  return { workers, partial };
}

/// The response body as text, given up on once it passes `max` bytes — before the
/// rest is buffered (six polls run side by side, and some pools answer with ledgers).
export async function readCapped(r, max) {
  if (!r.body) return "";
  const reader = r.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      reader.cancel().catch(() => {});
      throw new Error("too large");
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) { buf.set(c, at); at += c.byteLength; }
  return new TextDecoder().decode(buf);
}

/// The requests one fetchMiner makes of the pool, for the caller's cap.
export const pollRequests = (pool) => (SOURCES[pool].pps ? 2 : 1);
/// Ask the pool. → { ok: true, workers, partial } | { ok: true, missing: true }
///               | { ok: false, status, reason } — couldn't tell; never "offline".
export async function fetchMiner(pool, addr, now) {
  const src = SOURCES[pool];
  const own = await fetchAccount(pool, src.url(addr), now);
  if (!own.ok || !src.pps) return own;
  // One account unread says nothing about the rigs on it, so neither does the whole.
  const pps = await fetchAccount(pool, src.pps(addr), now);
  if (!pps.ok || own.missing) return pps;
  if (pps.missing) return own;
  return { ok: true, ...normalizeWorkers({ workers: [...own.workers, ...pps.workers], partial: own.partial || pps.partial }) };
}
async function fetchAccount(pool, url, now) {
  const src = SOURCES[pool];
  let status = 0;
  try {
    const r = await fetch(url, {
      headers: { "user-agent": UA, accept: "application/json", ...(src.headers || {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = r.status;
    return { ok: true, ...parseMiner(pool, status, await readCapped(r, src.maxBody || MAX_BODY), now) };
  } catch (e) {
    return { ok: false, status, reason: String(e && e.message ? e.message : e).slice(0, 80) };
  }
}
