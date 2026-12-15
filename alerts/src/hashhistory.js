// Each listed pool's hashrate hour by hour, from our own snapshots (owner, 2026-11-18: our own data, no more
// miningpoolstats). Every snapshot (five minutes apart) adds its reading to the UTC hour it falls in; a pool's
// 7-day trend is those hourly means and its 7-day average the mean of the last 168 whole hours. The store began
// with miningpoolstats' last week (readings above the network dropped), read once when the switch was made.
export const HASH_HISTORY_KEY = "public:pool-hashrate:v1";
const HOUR = 3600, WEEK = 7 * 86400, KEEP = 8 * 86400, MAX_POOLS = 50, MIN_HOURS = 24;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

/// { v: 1, pools: { [row id]: [[hour start, mean H/s, readings], …] } }, hours ascending.
export function validHashHistory(o) {
  if (!o || o.v !== 1 || !o.pools || typeof o.pools !== "object" || Array.isArray(o.pools)) return false;
  const pools = Object.entries(o.pools);
  return pools.length <= MAX_POOLS && pools.every(([id, pts]) => id.length <= 300 && Array.isArray(pts) &&
    pts.length <= KEEP / HOUR + 1 && pts.every((p, i) => Array.isArray(p) && Number.isSafeInteger(p[0]) && p[0] % HOUR === 0 &&
      finite(p[1]) && p[1] >= 0 && Number.isSafeInteger(p[2]) && p[2] > 0 && (!i || p[0] > pts[i - 1][0])));
}

/// The store with this snapshot's readings added: a row without a hashrate adds nothing, and hours older than
/// eight days fall away (a pool no longer listed keeps its hours until then).
export function addHashSamples(previous, rows, t) {
  const hour = Math.floor(t / HOUR) * HOUR, pools = {};
  for (const [id, pts] of Object.entries(validHashHistory(previous) ? previous.pools : {})) {
    const kept = pts.filter((p) => p[0] > hour - KEEP && p[0] <= hour);
    if (kept.length) pools[id] = kept;
  }
  for (const r of rows) {
    if (typeof r?.id !== "string" || !r.id || r.id.length > 300 || !finite(r.hashrate) || r.hashrate < 0) continue;
    const pts = pools[r.id] ? [...pools[r.id]] : [], last = pts.at(-1);
    if (last?.[0] === hour) pts[pts.length - 1] = [hour, (last[1] * last[2] + r.hashrate) / (last[2] + 1), last[2] + 1];
    else pts.push([hour, r.hashrate, 1]);
    pools[r.id] = pts;
  }
  const ids = Object.keys(pools);
  // More pools than the store holds: the ones read most recently stay.
  if (ids.length > MAX_POOLS) for (const id of ids.sort((a, b) => pools[b].at(-1)[0] - pools[a].at(-1)[0]).slice(MAX_POOLS)) delete pools[id];
  return { v: 1, pools };
}

/// A row's `history` (the last 7 days, each hour at its middle, the current one so far) and
/// `averageHashrate7d` (the mean of the last 168 whole hours; none before a day of them).
export function hashTrend(history, id, t) {
  const hour = Math.floor(t / HOUR) * HOUR;
  const pts = validHashHistory(history) && Array.isArray(history.pools[id]) ? history.pools[id] : [];
  const week = pts.filter((p) => p[0] >= hour - WEEK && p[0] <= hour);
  const whole = week.filter((p) => p[0] < hour);
  return {
    history: week.map((p) => ({ ts: p[0] + HOUR / 2, hashrate: p[1] })),
    averageHashrate7d: whole.length >= MIN_HOURS ? whole.reduce((sum, p) => sum + p[1], 0) / whole.length : null,
  };
}

/// A pool's latest hourly mean no older than `maxAge` (the hour it falls in, counted from its start), or null.
export function recentHashrate(history, id, t, maxAge = 2 * HOUR) {
  const last = validHashHistory(history) && Array.isArray(history.pools[id]) ? history.pools[id].at(-1) : null;
  return last && last[0] <= t && t - last[0] < maxAge ? last[1] : null;
}

/// The stored hours: { stored } (null for none or a record that isn't one), or null when D1 can't be read.
export async function readHashHistory(db) {
  let row;
  try { row = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(HASH_HISTORY_KEY).first(); } catch { return null; }
  let stored = null;
  try { stored = JSON.parse(row?.v || "null"); } catch {}
  return { stored: validHashHistory(stored) ? stored : null };
}

/// Adds the snapshot's readings to the stored hours and returns the store (null when D1 can't be read; then
/// nothing is written, so a passing failure never empties the week). `read` is what readHashHistory gave.
export async function recordHashrates(db, rows, t, read = undefined) {
  const got = read === undefined ? await readHashHistory(db) : read;
  if (!got) return null;
  const next = addHashSamples(got.stored, rows, t);
  try {
    await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(HASH_HISTORY_KEY, JSON.stringify(next), t).run();
  } catch { console.warn("pool hashrate history not saved"); }
  return next;
}
