// The network and each pool's blocks, read off the chain by Pearl Hub's own node (owner, 2026-11-18: our own data —
// the explorer (lordofpearls) and prlscan are no longer read). Our node's chainwatch lists every main-chain block of
// the last 8 days with the address its coinbase pays (NODE_BLOCKS); our Blockbook gives the tip block (difficulty,
// coinbase); network_samples (sampleNetwork, every minute) the difficulty over the last week. Which pool an address
// belongs to: the owners the luck bookkeeping keeps (pplns.js learnOwners).
import { now } from "./http.js";
import { validNodeBlocks } from "./pplns.js";
const DAY = 86400, WORK = 2 ** 48;
const finite = (v) => typeof v === "number" && Number.isFinite(v);
/// Blocks this deep under the tip are counted for good (a reorg rarely reaches past one or two).
const CONFIRM = 6;

/// difficulty now and its means over the last 1, 3 and 7 days, from the chain samples (null where none fall).
export async function readDifficulty(db, t) {
  const avg = (days) => `(SELECT AVG(difficulty) FROM network_samples WHERE ts > ${Math.floor(t - days * DAY)} AND ts <= ${Math.floor(t)})`;
  try {
    return await db.prepare(`SELECT (SELECT difficulty FROM network_samples ORDER BY height DESC LIMIT 1) AS now,
      ${avg(1)} AS d1, ${avg(3)} AS d3, ${avg(7)} AS d7`).first();
  } catch { return null; }
}

/// The network from our own chain data: the tip block's difficulty and coinbase (its reward), the block time over
/// the node's last 24 hours, and the difficulty's 1/3/7-day means. Null without a fresh node list (written in the
/// last 30 minutes) reaching back a day, or without a difficulty.
export function chainNetwork({ node, tip, samples }, t) {
  if (!validNodeBlocks(node, t)) return null;
  const blocks = node.blocks, tipTime = node?.tip?.time;
  if (!finite(tipTime) || node.from > tipTime - DAY) return null;
  const day = blocks.filter((b) => b[1] > tipTime - DAY && b[1] <= tipTime).length;
  const own = Number(tip?.difficulty), sampled = Number(samples?.now);
  const difficulty = own > 0 ? own : sampled > 0 ? sampled : null;
  const coinbase = Number(tip?.txs?.[0]?.value), reward = coinbase > 0 ? coinbase / 1e8 : null;
  if (!difficulty || day < 1) return null;
  const blockTime = DAY / day, mean = (v) => (Number(v) > 0 ? Number(v) : null);
  return {
    source: "node",
    ts: finite(node.ts) ? node.ts : t,
    difficulty,
    hashrate: (difficulty * WORK) / blockTime,
    blockTime,
    reward,
    prlPerTHDay: reward ? (reward * 86400 * 1e12) / (difficulty * WORK) : null,
    difficulty24h: mean(samples?.d1),
    difficulty3d: mean(samples?.d3),
    difficulty7d: mean(samples?.d7),
  };
}

/// Each pool's main-chain blocks by its payout addresses: how many in the 24 hours up to the tip, and the time of its
/// latest one in the node's 8 days (none for a pool without a block in them). A pool none of whose addresses is known,
/// or every pool when the node's list is stale (over 30 minutes) or missing, gets nothing.
export function poolChainBlocks(node, owners, t = now()) {
  const out = new Map(), tipTime = node?.tip?.time;
  if (!validNodeBlocks(node, t) || !owners || !finite(tipTime)) return out;
  const day = node.from <= tipTime - DAY;
  for (const id of new Set(Object.values(owners))) if (typeof id === "string") out.set(id, { day: day ? 0 : null, last: null });
  for (const [, ts, i] of node.blocks) {
    const id = i == null ? null : owners[node.miners[i]];
    if (typeof id !== "string") continue;
    const s = out.get(id);
    if (day && ts > tipTime - DAY && ts <= tipTime) s.day++;
    s.last = Math.max(s.last ?? 0, ts);
  }
  return out;
}

/// A pool's main-chain blocks in (from, to], by its payout addresses; null unless the node's list covers the window
/// (reaches back to `from`, written at or after `to`).
export function blocksBetween(node, owners, id, from, to, t = now()) {
  if (!validNodeBlocks(node, t) || !owners || node.from > from || node.ts < to) return null;
  let n = 0;
  for (const [, ts, i] of node.blocks) if (i != null && owners[node.miners[i]] === id && ts > from && ts <= to) n++;
  return n;
}

/// Each pool's blocks since the explorer's lifetime count it was seeded with (`seeded`, once): every main-chain block
/// above `height` and at least CONFIRM deep is added to its owner's count. A gap (the node no longer reaching back to
/// `height`) leaves the counts as they are and goes on from the node's oldest block.
export const POOL_BLOCKS_KEY = "public:pool-blocks:v1";
export const validPoolBlocks = (o) => !!o && o.v === 1 && Number.isSafeInteger(o.height) && o.height > 0 && !!o.counts &&
  typeof o.counts === "object" && !Array.isArray(o.counts) && Object.values(o.counts).every((n) => Number.isSafeInteger(n) && n >= 0) &&
  Array.isArray(o.seeded) && o.seeded.every((id) => typeof id === "string");
export function countPoolBlocks(previous, node, owners) {
  if (!validPoolBlocks(previous) || !Array.isArray(node?.blocks) || !node.blocks.length ||
      !Array.isArray(node?.miners) || !Number.isSafeInteger(node?.tip?.height) ||
      !owners || !Object.keys(owners).length) return previous ?? null;
  const top = node.tip.height - CONFIRM, counts = { ...previous.counts };
  let height = previous.height;
  if (top <= height) return previous;
  const byHeight = new Map();
  let minH = Infinity, maxH = -Infinity;
  for (const [h, , i] of node.blocks) {
    if (!Number.isSafeInteger(h) || h <= 0) continue;
    byHeight.set(h, i);
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  const endH = Math.min(top, maxH);
  if (endH <= height) return previous;
  // Walk contiguously from the first available height above `height`: never advance past a missing
  // height inside the node's list, nor past the highest block actually present in `node.blocks`.
  const startH = Math.max(height + 1, minH);
  for (let h = startH; h <= endH; h++) {
    if (!byHeight.has(h)) break;
    const i = byHeight.get(h);
    const id = i == null ? null : owners[node.miners[i]];
    if (typeof id === "string") counts[id] = (counts[id] ?? 0) + 1;
    height = h;
  }
  return height === previous.height ? previous : { v: 1, height, counts, seeded: previous.seeded };
}
/// A pool's lifetime blocks: its count, for a pool the store was seeded with.
export const lifetimeOf = (store, id) => (validPoolBlocks(store) && store.seeded.includes(id) ? store.counts[id] ?? 0 : null);

export async function recordPoolBlocks(db, node, owners) {
  let row;
  try { row = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(POOL_BLOCKS_KEY).first(); } catch { return null; }
  let stored = null;
  try { stored = JSON.parse(row?.v || "null"); } catch {}
  const next = countPoolBlocks(stored, node, owners);
  if (next && next !== stored && JSON.stringify(next) !== row?.v) {
    try { await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(POOL_BLOCKS_KEY, JSON.stringify(next), now()).run(); }
    catch { console.warn("pool block counts not saved"); }
  }
  return next;
}
