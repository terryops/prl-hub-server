// 挖矿软件 page: what each graphics card mines at, from Pearl Fortune's public per-connection data. Only Pearl
// Fortune Miner tells that pool its cards (other software connects through a proxy that sends none), so these are
// that miner's numbers: the hashrate each connection reports per card, and, for a worker with one connection, the
// pool's own 24-hour measure of it. Addresses come from the pool's batch payouts. A round reads them a few at a time
// from the minute cron and publishes when all are read; a new round starts twelve hours after the last one began.
import { readCapped, UA } from "./pools.js";
import { reserveBudget } from "./poolstats.js";
import { json, now } from "./http.js";
import { indexers, blockbookJSON, ADDRESS_RE } from "./chain.js";
import { payees } from "./realfees.js";

export const GPU_KEY = "public:gpu-hashrate:v1";
export const GPU_STATE_KEY = "gpuhash:state";
const PF = "Pearl Fortune", PF_API = "https://pearlfortune.org/api/v1/miners/";
const EVERY = 12 * 3600, RETRY = 1800, BATCH = 8, WAVE = 4, MAX_ADDRESSES = 160, SEEDS = 3, TXS = 8, BODY = 4_000_000;
const MIN_MACHINES = 3, MIN_ADDRESSES = 2;
const PER_GPU = [1e12, 3e15]; // H/s a card can plausibly report (a laptop card to well past an RTX 5090)
const PF_MINER = /^v\d+\.\d+\.\d+$/;
const unwrap = (v) => v?.data ?? v;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

/// "NVIDIA GeForce RTX 4070 SUPER" → "RTX 4070 SUPER"; anything that is not a plain model name → null.
export function modelName(raw) {
  if (typeof raw !== "string") return null;
  const m = raw.replace(/\s+/g, " ").trim().replace(/^NVIDIA /, "").replace(/^GeForce /, "");
  return /^[A-Za-z0-9][\w .+-]{1,47}$/.test(m) ? m : null;
}

/// A live Pearl Fortune Miner connection with one card model: { model, count, perGpu } (H/s), else null.
function card(s) {
  const ci = s?.client_info, g = ci?.gpus;
  if (s?.authorized !== true || s?.stale !== false || !PF_MINER.test(ci?.version ?? "") || !Array.isArray(g) || g.length !== 1) return null;
  const model = modelName(g[0]?.model), count = g[0]?.count, h = s.reported_hashrate;
  if (!model || !Number.isSafeInteger(count) || count < 1 || count > 64 || (s.reported_gpus != null && s.reported_gpus !== count) || !finite(h)) return null;
  const perGpu = h / count;
  return perGpu >= PER_GPU[0] && perGpu <= PER_GPU[1] ? { model, count, perGpu } : null;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/// [[value, weight]] → the value at half the total weight.
export function weightedMedian(pairs) {
  const s = pairs.filter(([v, w]) => finite(v) && w > 0).sort((a, b) => a[0] - b[0]);
  const half = s.reduce((n, [, w]) => n + w, 0) / 2;
  let run = 0;
  for (const [v, w] of s) if ((run += w) >= half) return v;
  return null;
}

/// One address's /connections → per model: [model, connections, median reported per card, pool samples, median pool per card].
/// The pool figure is the worker's 24-hour hashrate over its cards, taken only from a worker with this one connection
/// and a full, settled day (a worker with several connections mixes machines that came and went).
export function summarize(body) {
  const workers = unwrap(body)?.workers;
  if (!Array.isArray(workers)) throw new Error("source_data");
  const by = new Map();
  const at = (model) => by.get(model) ?? by.set(model, { reported: [], pool: [] }).get(model);
  for (const w of workers) {
    const sessions = Array.isArray(w?.sessions) ? w.sessions : [];
    for (const s of sessions) {
      const c = card(s);
      if (!c) continue;
      at(c.model).reported.push(c.perGpu);
      const p = w.pool;
      if (sessions.length === 1 && p?.partial_24h === false && finite(p.hashrate_24h) && p.hashrate_24h > 0 &&
          finite(p.relative_error_24h) && p.relative_error_24h <= 0.1) {
        const perGpu = p.hashrate_24h / c.count;
        if (perGpu >= PER_GPU[0] && perGpu <= PER_GPU[1]) at(c.model).pool.push(perGpu);
      }
    }
  }
  return [...by].map(([model, v]) => [model, v.reported.length, median(v.reported), v.pool.length, v.pool.length ? median(v.pool) : null]);
}

const th = (h) => h == null ? null : Math.round(h / 1e11) / 10;
/// Every address's summary → the published table: models seen on at least MIN_MACHINES connections across at least
/// MIN_ADDRESSES addresses, each address's median weighted by its connections (TH/s per card).
export function aggregate(data, t) {
  const by = new Map();
  for (const rows of Object.values(data)) for (const [model, n, reported, poolN, pool] of rows) {
    const e = by.get(model) ?? by.set(model, { machines: 0, addresses: 0, reported: [], pool: [], poolMachines: 0 }).get(model);
    e.machines += n; e.addresses++; e.reported.push([reported, n]);
    if (poolN) { e.pool.push([pool, poolN]); e.poolMachines += poolN; }
  }
  const cards = [...by].filter(([, e]) => e.machines >= MIN_MACHINES && e.addresses >= MIN_ADDRESSES)
    .map(([model, e]) => ({
      model, machines: e.machines, addresses: e.addresses, reported: th(weightedMedian(e.reported)),
      pool: e.poolMachines >= MIN_MACHINES ? th(weightedMedian(e.pool)) : null, poolMachines: e.poolMachines,
    }))
    .sort((a, b) => b.machines - a.machines || a.model.localeCompare(b.model));
  return { at: t, cards };
}

async function pfJSON(url, max) {
  const r = await fetch(url, { headers: { "user-agent": UA, accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(20000) });
  if (r.status !== 200) { await r.body?.cancel(); throw new Error("upstream"); }
  return JSON.parse(await readCapped(r, max));
}

/// Addresses paid in the seeds' recent payouts (each a batch payout to many miners).
async function discover(env, seeds, t) {
  const txids = new Set();
  for (const seed of seeds) {
    if (txids.size >= TXS || !await reserveBudget(env.DB, PF, 1, t)) break;
    try {
      const ledger = unwrap(await pfJSON(`${PF_API}${encodeURIComponent(seed)}/ledger?page=1&page_size=20&entry_type=payout`, 1_000_000));
      for (const e of ledger?.entries || []) if (/^[0-9a-f]{64}$/.test(e?.tx_hash || "")) txids.add(e.tx_hash);
    } catch {}
  }
  const found = new Set();
  for (const txid of [...txids].slice(0, TXS)) {
    for (const [, base, headers] of indexers(env)) {
      try { for (const a of payees(await blockbookJSON(base, `/api/v2/tx/${txid}`, { headers }))) found.add(a); break; } catch {}
    }
  }
  return [...found];
}

function seedsOf(env, stored, kept, t) {
  let configured = [];
  try { configured = JSON.parse(env.REAL_FEE_SAMPLES || "[]").filter((s) => s?.pool === PF).map((s) => s.addr); } catch {}
  const from = kept.length ? Math.floor(t / EVERY) % kept.length : 0;
  return [...new Set([stored, ...configured, ...kept.slice(from), ...kept.slice(0, from)])]
    .filter((a) => typeof a === "string" && ADDRESS_RE.test(a)).slice(0, SEEDS);
}

function readState(v) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  return o && typeof o === "object" && !Array.isArray(o) ? o : {};
}
const save = (env, k, v, t) => env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts")
  .bind(k, JSON.stringify(v), t).run();

/// Every five minutes (minute % 5 === 1): start a round when one is due, else read the next BATCH addresses; the
/// table is published once a round has read them all, and the last one stays until then. Addresses that showed
/// Pearl Fortune Miner cards are read again next round and seed its discovery.
export async function refreshGpuHashrate(env, t = now()) {
  if (Math.floor(t / 60) % 5 !== 1) return;
  const state = readState((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(GPU_STATE_KEY).first())?.v ?? "");
  const kept = Array.isArray(state.kept) ? state.kept.filter((a) => ADDRESS_RE.test(a)) : [];
  let queue = Array.isArray(state.queue) ? state.queue.filter((a) => ADDRESS_RE.test(a)) : [];
  if (!queue.length) {
    if ((state.next ?? 0) > t) return;
    const stored = (await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(`realfees:auto:${PF}`).first())?.v ?? null;
    queue = [...new Set([...await discover(env, seedsOf(env, stored, kept, t), t), ...kept])].filter((a) => ADDRESS_RE.test(a)).slice(0, MAX_ADDRESSES);
    await save(env, GPU_STATE_KEY, queue.length ? { started: t, queue, data: {}, kept } : { kept, next: t + RETRY }, t);
    return;
  }
  const batch = queue.slice(0, BATCH);
  if (!await reserveBudget(env.DB, PF, batch.length, t)) return;
  const data = state.data && typeof state.data === "object" ? state.data : {};
  for (let i = 0; i < batch.length; i += WAVE) {
    await Promise.all(batch.slice(i, i + WAVE).map(async (a) => {
      try { data[a] = summarize(await pfJSON(`${PF_API}${a}/connections`, BODY)); } catch {}
    }));
  }
  queue = queue.slice(BATCH);
  if (queue.length) return save(env, GPU_STATE_KEY, { ...state, queue, data }, t);
  const table = aggregate(data, t);
  const next = { kept: Object.keys(data).filter((a) => data[a].length).slice(0, MAX_ADDRESSES), next: (state.started ?? t) + EVERY };
  await env.DB.batch([
    ...(table.cards.length ? [env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts")
      .bind(GPU_KEY, JSON.stringify(table), t)] : []),
    env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts")
      .bind(GPU_STATE_KEY, JSON.stringify(next), t),
  ]);
}

/// GET /v1/gpu-hashrate → { at, cards: [{ model, machines, addresses, reported, pool, poolMachines }] } (TH/s per
/// card; pool is null without enough single-connection workers). Nothing published yet: { at: null, cards: [] }.
export async function gpuHashrate(env) {
  const o = readState((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(GPU_KEY).first())?.v ?? "");
  const cards = Array.isArray(o.cards) ? o.cards : [];
  return json({ at: Number.isFinite(o.at) ? o.at : null, cards }, 200, { "cache-control": "public, max-age=1800" });
}
