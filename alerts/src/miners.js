// 挖矿软件 page: each listed miner's latest GitHub release, read from github.com itself (not the API, whose
// unauthenticated limit is per egress IP and shared with every other Worker). A few repositories a run, from the
// minute cron, so a refresh never costs more than a handful of subrequests; each is read again every six hours.
import { readCapped, UA } from "./pools.js";
import { json, now } from "./http.js";

// Keep in step with prl-hub-web web/src/miners.ts (the page lists only these).
export const MINER_REPOS = [
  "OneZeroMiner/onezerominer",
  "pearlfortune/pearl-miner",
  "doktor83/SRBMiner-Multi",
  "andru-kun/wildrig-multi",
  "sp-hash/TeamBlackMiner",
  "bzminer/bzminer",
  "kryptex/krig-miner",
  "redPeaRL-miner/redpearl-miner-releases",
  "redPeaRL-miner/redpearl-miner-releases-nvidia",
  "Printscan/rgminer",
  "peakminer/peakminer",
  "pepsykolya/FreeForGem",
  "liqdmetal/cutlass-miner-release",
];
export const MINERS_KEY = "public:miner-releases:v1";
const EVERY = 6 * 3600, RETRY = 1800, PER_RUN = 2, FEED_BODY = 2_000_000;
const TAG = /^[\w.+-]{1,64}$/;

/// The tag GitHub's /releases/latest redirect names (its newest release that is not a pre-release).
export function latestTag(location, repo) {
  const prefix = `https://github.com/${repo}/releases/tag/`;
  if (typeof location !== "string" || !location.startsWith(prefix)) return null;
  let tag;
  try { tag = decodeURIComponent(location.slice(prefix.length)); } catch { return null; }
  return TAG.test(tag) ? tag : null;
}
const unescape = (s) => s.replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/// The releases feed's entries, newest first: { tag, at } (at = the entry's <updated>, in seconds).
export function feedEntries(xml, repo) {
  const out = [];
  for (const m of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const href = m[1].match(/<link rel="alternate" type="text\/html" href="([^"]+)"/)?.[1];
    const tag = href ? latestTag(unescape(href), repo) : null;
    const at = Date.parse(m[1].match(/<updated>([^<]+)<\/updated>/)?.[1] ?? "");
    if (tag) out.push({ tag, at: Number.isFinite(at) ? Math.floor(at / 1000) : null });
  }
  return out;
}

async function readRelease(repo) {
  const opts = { headers: { "user-agent": UA }, redirect: "manual", signal: AbortSignal.timeout(10000) };
  const [latest, feed] = await Promise.all([
    fetch(`https://github.com/${repo}/releases/latest`, opts),
    fetch(`https://github.com/${repo}/releases.atom`, { ...opts, headers: { ...opts.headers, accept: "application/atom+xml" } }),
  ]);
  if (feed.status !== 200) throw new Error("upstream");
  const entries = feedEntries(await readCapped(feed, FEED_BODY), repo);
  // No full release yet (only pre-releases): /releases/latest is a 404 and the feed's newest entry stands in.
  const tag = latest.status === 302 ? latestTag(latest.headers.get("location"), repo) : latest.status === 404 ? entries[0]?.tag : null;
  await latest.body?.cancel();
  if (!tag) throw new Error("upstream");
  return { tag, at: entries.find((e) => e.tag === tag)?.at ?? null };
}

function readKept(v) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  return o && typeof o === "object" && !Array.isArray(o) ? o : {};
}

/// Every five minutes: the (at most PER_RUN) repositories read longest ago, if that is six hours or more.
/// A failed read keeps the last release and is tried again half an hour later.
export async function refreshMinerReleases(env, t = now()) {
  if (Math.floor(t / 60) % 5 !== 3) return;
  const kept = readKept((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(MINERS_KEY).first())?.v ?? "");
  const due = MINER_REPOS.filter((r) => (kept[r]?.checked ?? 0) <= t - EVERY && (kept[r]?.retry ?? 0) <= t)
    .sort((a, b) => (kept[a]?.checked ?? 0) - (kept[b]?.checked ?? 0)).slice(0, PER_RUN);
  if (!due.length) return;
  const out = Object.fromEntries(MINER_REPOS.filter((r) => kept[r]).map((r) => [r, kept[r]]));
  for (const repo of due) {
    try { out[repo] = { ...(await readRelease(repo)), checked: t }; }
    catch { out[repo] = { ...out[repo], retry: t + RETRY }; }
  }
  await env.DB.prepare(`INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts`)
    .bind(MINERS_KEY, JSON.stringify(out), t).run();
}

/// GET /v1/miners → { releases: { "owner/repo": { tag, at } } } (repositories never read successfully are left out).
export async function minerReleases(env) {
  const kept = readKept((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(MINERS_KEY).first())?.v ?? "");
  const releases = {};
  for (const r of MINER_REPOS) if (kept[r]?.tag) releases[r] = { tag: kept[r].tag, at: kept[r].at ?? null };
  return json({ releases }, 200, { "cache-control": "public, max-age=600" });
}
