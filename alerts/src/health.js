// 数据源掉线提醒 (the owner's outage alerts): has a source the server reads gone down?
//
// Each check (the cron's, every minute) is one attempt per source read since the last one, which worked
// if any of those reads did: a pool's own API in the overview, a pool's miner endpoint behind
// /v1/pool/stats and 掉线提醒, a price source, our node, each cron step. Reads within one minute aren't
// independent evidence (Peryn, 2026-12-07: its big addresses failed and its small ones worked, every
// minute), and a run is then counted in minutes, not in however many reads the traffic made. What a
// source does when it is fine is learned from its own history, as runs: each run of failures between
// two successes is a hiccup of its habit, or the start of an outage (it broke, and stays broken until
// someone fixes it). The habit: a run that has reached j failures goes on with probability c, with a
// Beta posterior from the source's own runs. An outage: once broken, every attempt fails.
// After the current run reached k failures:
//   P(outage) = π / (π + (1 − π)·E[c^(k−1)]),  π = P(a run is an outage) ~ Beta(1, 1 + N)
// with N the runs seen so far: the rule of succession, as no run has ever been shown to be an outage
// (nobody tells the server). The owner is told once that is more likely than not, i.e. once
// (N + 1)·E[c^(k−1)] < 1: the source's own runs say fewer than one run in N + 1 gets this long, and
// once the run has lasted TELL_AFTER, the owner's own bound: an outage shorter than that isn't worth
// a push to them, however sure the model is. A source never seen failing is reported at its second
// failure in a row, half an hour after its first at the earliest; one that fails a few times in a row
// as a habit (Pearl Fortune's summary, about one snapshot in twenty) waits for a run longer than its
// habit makes. The first success after that is told too: that it's back.
// When a run ends, it counts towards the habit as far as it wasn't an outage, 1 − P(outage) at the
// length it reached (an online EM step; how it ended says nothing, as an outage ends too once fixed):
// a 2½-day outage doesn't teach the habit to wait 2½ days, and a run that was told by a hair mostly does.

import { now } from "./http.js";

// ── The model ─────────────────────────────────────────────────────────────────

// log Γ(x), Lanczos (g = 7, n = 9): every argument here is a count plus one.
const LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function lgamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = LANCZOS[0];
  const t = x + 7.5;
  for (let i = 1; i < 9; i++) a += LANCZOS[i] / (x + i);
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
const lbeta = (a, b) => lgamma(a) + lgamma(b) - lgamma(a + b);

/// A source nothing is known about: `runs` runs of failures ended so far; `cont` / `ends` = how often a
/// run of its habit went on after a failure / ended there. `k` failures since the last success, the
/// first at `since`; `told` = when the owner was told it is down (0: not told); `err` = its last failure.
export const freshHealth = () => ({ runs: 0, cont: 0, ends: 0, k: 0, since: 0, told: 0, err: "" });

/// P(outage) once the current run reached k failures.
export function outageOdds(s, k = s.k) {
  if (k < 1) return 0;
  // log E[c^(k−1)], c ~ Beta(1 + cont, 1 + ends)
  const a = 1 + s.cont, b = 1 + s.ends;
  const survive = lbeta(a + k - 1, b) - lbeta(a, b);
  return 1 / (1 + (s.runs + 1) * Math.exp(survive));
}

/// The shortest outage the owner wants to hear of: their own bound (2026-12-07, 「起码失败半小时再告诉我」).
export const TELL_AFTER = 30 * 60;

/// One attempt at time `t`, seen by a check at `checked`. → "down" when the owner should now be told it
/// is down, "back" when it was and isn't any more, else null.
export function observe(s, ok, t, err = "", checked = t) {
  if (!ok) {
    s.k++;
    if (!s.since) s.since = t;
    s.err = String(err || "").slice(0, 120);
    if (s.told || checked - s.since < TELL_AFTER || outageOdds(s) <= 0.5) return null;
    s.told = t;
    return "down";
  }
  const k = s.k, was = s.told;
  if (k) {
    const habit = 1 - outageOdds(s, k);
    s.runs++;
    s.cont += habit * (k - 1);
    s.ends += habit;
  }
  s.k = 0;
  s.since = 0;
  s.told = 0;
  return was ? "back" : null;
}

// ── What the owner reads ──────────────────────────────────────────────────────

const CRON_NAMES = {
  price: "取价", watches: "掉线提醒", payments: "网页订单收款", network: "全网采样", income: "到账扫描",
  realfees: "真实费用", herofees: "HeroMiners PPS 费率", pearlhashiofees: "Pearlhash.io PPS 费率", luckyfees: "Lucky Pool PPS 费率",
  miners: "挖矿软件版本", gpu: "显卡算力",
  overview: "矿池总览", prune: "清理", play: "Google Play 对账",
};
const FEED_NAMES = {
  "node blocks": "自建节点出块", prlscan: "prlscan 出块", "Pearl Fortune fee rate": "Pearl Fortune 费率",
  "Peryn launch": "Peryn 创始档", "skypool config": "skypool 条款", "skypool blocks": "skypool 出块",
};
const OTHER_NAMES = { network: "全网难度和算力（自建节点）", watchdog: "officenuc 看门狗", worker: "pearlhub.net 服务器",
  cron: "服务器定时任务" };
/// A source's name for the owner. Keys: "pool:<row>", "miner:<pool>", "price:<source>", "cron:<step>",
/// "feed:<feed>", "api:<path>", or one of OTHER_NAMES.
export function healthLabel(key) {
  if (OTHER_NAMES[key]) return OTHER_NAMES[key];
  const at = key.indexOf(":"), kind = key.slice(0, at), name = key.slice(at + 1);
  if (kind === "pool") return `${name} 总览`;
  if (kind === "miner") return `${name} 地址查询`;
  if (kind === "price") return name === "safetrade" ? "SafeTrade 价格推送" : `${name} 价格`;
  if (kind === "cron") return `定时任务：${CRON_NAMES[name] || name}`;
  if (kind === "feed") return FEED_NAMES[name] || name;
  if (kind === "api") return `pearlhub.net ${name}`;
  return key;
}

const clock = (t) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t * 1000));
export function span(sec) {
  const m = Math.max(1, Math.round(sec / 60)), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d) return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`;
  if (h) return m % 60 ? `${h} 小时 ${m % 60} 分钟` : `${h} 小时`;
  return `${m} 分钟`;
}

/// The pushes for one check: [{ payload }] — what went down (with sound), what came back (passive: it
/// goes to the notification list without lighting the screen).
/// `down`/`back`: [{ key, since, err }] / [{ key, since }], `t` = now.
export function healthPushes(down, back, t) {
  const out = [];
  const title = (list, verb) => (list.length === 1 ? `${healthLabel(list[0].key)}${verb}` : `${list.length} 个数据源${verb}`);
  if (down.length) {
    out.push({ aps: { alert: { title: `⚠️ ${title(down, "掉线")}`,
      body: down.map((d) => `${healthLabel(d.key)} · ${clock(d.since)} 起${d.err ? ` · ${d.err}` : ""}`).join("\n") },
    sound: "default", "thread-id": "health" } });
  }
  if (back.length) {
    out.push({ aps: { alert: { title: `✅ ${title(back, "已恢复")}`,
      body: back.map((b) => `${healthLabel(b.key)} · 断了 ${span(t - b.since)}`).join("\n") },
    "interruption-level": "passive", "thread-id": "health" } });
  }
  return out;
}

/// What a failed read was, short: "HTTP 404", "TimeoutError", "SyntaxError: …".
export function failure(e) {
  if (e == null) return "";
  if (e.status != null) return `HTTP ${e.status}`;
  if (e.name && e.name !== "Error") return e.message && e.name !== "TimeoutError" ? `${e.name}: ${e.message}` : e.name;
  return String(e.message || e);
}

// ── Storage ───────────────────────────────────────────────────────────────────

/// One call's reads, [key, ok, err?] each, as one attempt per source: reads made at the same moment
/// aren't independent evidence, so the source worked if any of them did.
function attempts(outcomes) {
  const by = new Map();
  for (const [key, ok, err] of outcomes) {
    if (typeof key !== "string" || !key) continue;
    const was = by.get(key);
    if (!was) by.set(key, { ok: !!ok, err: ok ? "" : failure(err) });
    else if (ok) was.ok = true;
  }
  return [...by].map(([key, a]) => [key, a.ok, a.ok ? "" : a.err]);
}

/// Records reads made outside the cron (a /v1/pool/stats fill, a snapshot a request built); the next
/// cron folds them in. Never throws: an outage alert must not become one.
export async function noteHealth(db, outcomes, t = now()) {
  try {
    const rows = attempts(outcomes);
    if (rows.length) await db.batch(rows.map(([key, ok, err]) =>
      db.prepare("INSERT INTO health_obs (source, ok, ts, err) VALUES (?, ?, ?, ?)").bind(key, ok ? 1 : 0, t, err)));
  } catch (e) {
    console.warn(`health note failed: ${failure(e)}`);
  }
}

/// The watchdog's (tools/watchdog.mjs) GET /v1/health: when the last cron got as far as this check.
export async function healthBeat(db, ping) {
  if (ping) await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES ('health:ping', '', ?)").bind(now()).run();
  const row = await db.prepare("SELECT ts FROM kv WHERE k = 'health:cron'").first();
  return { ok: true, cron: row ? row.ts : null };
}

/// The cron's check, last in each run: the reads recorded since the last check plus this run's own
/// (`steps`), one attempt per source folded into its model; then one push for what went down and one for what came
/// back, through `tell(payload)`. Two runs that overlap each fold their own reads: a state written
/// under the other's feet is read again and folded again.
export async function checkHealth(env, steps = [], tell = null, t = now()) {
  const db = env.DB;
  const { results } = await db.prepare("DELETE FROM health_obs RETURNING id, source, ok, ts, err").all();
  const reads = results.sort((a, b) => a.id - b.id).map((r) => [r.source, !!r.ok, r.ts, r.err || ""]);
  for (const [key, ok, err] of attempts(steps)) reads.push([key, ok, t, err]);
  // The watchdog pings every minute from outside: a cron that saw no ping since the last one counts a
  // failure (none until its first ping).
  const [ping, beat] = await Promise.all([
    db.prepare("SELECT ts FROM kv WHERE k = 'health:ping'").first(),
    db.prepare("SELECT ts FROM kv WHERE k = 'health:cron'").first(),
  ]);
  if (ping && beat) reads.push(["watchdog", ping.ts > beat.ts, t, ping.ts > beat.ts ? "" : `last ping ${clock(ping.ts)}`]);
  // One attempt per source: it failed if every read did, since the first of them, with the last one's error.
  const bySource = new Map();
  for (const [key, ok, at, err] of reads) {
    const a = bySource.get(key);
    if (!a) bySource.set(key, { ok, at: ok ? t : at, err: ok ? "" : err });
    else if (ok) Object.assign(a, { ok: true, at: t, err: "" });
    else if (!a.ok) Object.assign(a, { at: Math.min(a.at, at), err });
  }

  const down = [], back = [];
  let pending = [...bySource.keys()];
  while (pending.length) {
    // A row per source ever read: a few dozen.
    const { results: rows } = await db.prepare("SELECT source, state, ver FROM health").all();
    const stored = new Map(rows.map((r) => [r.source, r]));
    const work = pending.map((key) => {
      const row = stored.get(key);
      let s = freshHealth();
      try { if (row) s = { ...s, ...JSON.parse(row.state) }; } catch { /* a fresh start */ }
      const events = [];
      const { ok, at, err } = bySource.get(key), since = s.since;
      const ev = observe(s, ok, at, err, t);
      if (ev === "down") events.push(["down", { key, since: s.since, err: s.err }]);
      if (ev === "back") events.push(["back", { key, since }]);
      const json = JSON.stringify(s);
      return { key, events, stmt: row
        ? db.prepare("UPDATE health SET state = ?, ver = ver + 1, ts = ? WHERE source = ? AND ver = ?").bind(json, t, key, row.ver)
        : db.prepare("INSERT INTO health (source, state, ver, ts) VALUES (?, ?, 0, ?) ON CONFLICT(source) DO NOTHING").bind(key, json, t) };
    });
    const res = await db.batch(work.map((w) => w.stmt));
    pending = [];
    work.forEach((w, i) => {
      if (!res[i].meta.changes) { pending.push(w.key); return; }
      for (const [kind, ev] of w.events) (kind === "down" ? down : back).push(ev);
    });
  }
  await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES ('health:cron', '', ?)").bind(t).run();
  for (const payload of healthPushes(down, back, t)) {
    console.log(`health: ${payload.aps.alert.title} — ${payload.aps.alert.body.replace(/\n/g, "; ")}`);
    if (tell) {
      try { await tell(payload); } catch (e) { console.error(`health push failed: ${failure(e)}`); }
    }
  }
  return { down, back };
}
