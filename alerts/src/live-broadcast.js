// 锁屏盯盘 on iOS 18+ (2.1.17+): broadcast channels and push-to-start.
//
// Every running 锁屏盯盘 shows the same thing — PRL's price and its 1h / 24h change; the localized
// labels and the style are fixed attributes — so instead of one push per activity the worker
// broadcasts. Nine permanent APNs broadcast channels per environment (kv 'live_channels:<env>:<topic>',
// made once by tools/apns-channels-init.mjs: a Worker can't reach the channel-management ports) serve
// as hourly buckets: an activity started in hour H (unix s / 3600) listens on channel H % 9. A price
// move is then at most 8 broadcasts (buckets H-7 … H) however many people watch, and one kv row.
//
// iOS ends an activity after 8 h. From minute 50 of hour H the bucket H-7 (activities 6h51m–7h50m old)
// is renewed: every install still Pro with a push-to-start token gets a successor on channel H % 9 (a
// passive "start" push), then one broadcast "end" takes the bucket's old activities — renewed or not —
// off the Lock Screen. Its slot, (H-7) % 9 = (H+2) % 9, stays unused until hour H+2.
//
//   PUT    /v1/live-sub/:install_id   { env, topic, want_live, start?, pts_token?, title, label_1h,
//                                       label_24h, style, pro_jws? }
//          → { ok, mode: "broadcast", channel_id, bucket_hour }: run the activity on that channel;
//            { ok, mode: "token", channel_id: null }: no channels in this environment (yet) — the app
//            keeps a per-activity push token and PUT /v1/live/:token (index.js).
//          `start: true`: the app is about to start a fresh activity (current bucket). Otherwise an
//          install that is already on keeps its bucket: a push-to-start token that rotated, a relaunch.
//   DELETE /v1/live-sub/:install_id   the user stopped 锁屏盯盘: no more renewals.
//
// Pro: a registration needs a purchase the worker can check again (a signed StoreKit transaction, or
// the account's own Pro), since renewals go on without the app. It is checked again at every renewal;
// a refunded or revoked install gets no successor, and the bucket's "end" removes its activity.

import { send, sendBroadcast, apnsConfigured } from "./apns.js";
import { accountPushAllowed } from "./push.js";
import { claimPush, releasePush } from "./account.js";
import { fmtUSD } from "./i18n.js";
import { json, now } from "./http.js";

export const SLOTS = 9;
const ROLL_MINUTE = 50;            // renewals start at this minute of the hour…
const BUCKET_SPAN = 7;             // …for the bucket opened this many hours before
const HEARTBEAT = 10 * 60;         // re-broadcast an unchanged price this often (stale date)
const STALE_AFTER = 15 * 60;
const UPDATE_TTL = 300;            // a live price is stale within minutes
const START_TTL = 3600;            // a successor delivered late still has hours to run
const ROLL_BATCH = 200;            // renewals per tick; the rest go next minute
const ROLL_PARALLEL = 6;           // Workers hold at most 6 connections open at once
const STOPPED_KEEP = 86400;        // a row the user or a renewal switched off is kept this long
const ABANDONED_HOURS = 24;        // an install no renewal has moved for this long is forgotten

export const INSTALL_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PTS_RE = /^[0-9a-f]{64,512}$/;
const CHANNEL_RE = /^[A-Za-z0-9+/=_-]{8,128}$/;
const STYLES = new Set(["full", "lock", "island"]);
const MAX_LABEL = 80;
const ENVS = new Set(["production", "sandbox"]);

/// An install's account claim (account_push_claims), apart from APNs / FCM tokens.
export const subClaim = (id) => `livesub:${id}`;

const hourOf = (t) => Math.floor(t / 3600);
const changed = (r) => !!(r && r.meta && r.meta.changes > 0);
const ACCOUNT_PRO = " AND EXISTS(SELECT 1 FROM groups g JOIN sessions s ON s.user_id=g.gid WHERE s.id=? AND g.pro_at IS NOT NULL)";

const validChannels = (v) => Array.isArray(v) && v.length === SLOTS && v.every((c) => typeof c === "string" && CHANNEL_RE.test(c));

/// Every environment with its nine channels → [{ env, topic, key, channels }].
async function channelConfigs(db) {
  const { results } = await db.prepare("SELECT k, v FROM kv WHERE k GLOB 'live_channels:*'").all();
  const out = [];
  for (const r of results) {
    const [, env, topic] = r.k.split(":");
    let channels = null;
    try { channels = JSON.parse(r.v); } catch { /* reported below */ }
    if (ENVS.has(env) && topic && validChannels(channels)) out.push({ env, topic, key: `${env}:${topic}`, channels });
    else console.error("live: ignoring", r.k);
  }
  return out;
}

async function channelsFor(db, env, topic) {
  const row = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(`live_channels:${env}:${topic}`).first();
  let v = null;
  try { v = row ? JSON.parse(row.v) : null; } catch { /* none */ }
  return validChannels(v) ? v : null;
}

async function readState(db, k) {
  const row = await db.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  try { return (row && JSON.parse(row.v)) || {}; } catch { return {}; }
}

const label = (v) => (typeof v === "string" && v.trim() && v.length <= MAX_LABEL ? v : null);

// ── registration ─────────────────────────────────────────────────────────────

/// deps: { registrationPro, pushActive (index.js PUSH_ACTIVE), topics }
export async function putLiveSub(env, id, body, session, deps) {
  if (session?.client === "purchase") return json({ error: "not pro" }, 403);
  if (!body || typeof body !== "object") return json({ error: "bad body" }, 400);
  if (!deps.topics.includes(body.topic)) return json({ error: "bad topic" }, 400);
  if (!ENVS.has(body.env)) return json({ error: "bad env" }, 400);
  const title = label(body.title), label1h = label(body.label_1h), label24h = label(body.label_24h);
  const style = body.style == null ? "full" : body.style;
  if (!title || !label1h || !label24h || !STYLES.has(style)) return json({ error: "bad attributes" }, 400);
  let pts = null;
  if (body.pts_token != null) {
    pts = typeof body.pts_token === "string" ? body.pts_token.toLowerCase() : "";
    if (!PTS_RE.test(pts)) return json({ error: "bad token" }, 400);
  }
  const pro = await deps.registrationPro(env, body.pro_jws, session);
  // Renewals run for hours without the app: only a purchase the worker can check again later.
  if (!pro || (!pro.otid && !pro.account)) return json({ error: "not pro" }, 403);
  const claim = subClaim(id);
  if (!session) await releasePush(env, claim);
  if (session && !await claimPush(env, session, claim, "live")) return json({ error: "device_conflict" }, 409);

  const t = now(), H = hourOf(t);
  const want = body.want_live ? 1 : 0;
  // A fresh activity goes into the current bucket. An install already on keeps its bucket (its activity
  // listens there) unless that bucket is past renewing — then it is as good as new.
  const keep = body.start === true ? 0 : 1;
  const keepSQL = "? = 1 AND live_subs.want_live = 1 AND excluded.want_live = 1 AND live_subs.bucket_hour >= ?";
  const row = await env.DB.prepare(
    `INSERT INTO live_subs (install_id, pts_token, env, topic, bucket_hour, want_live, title, label_1h, label_24h, style,
                            original_transaction_id, account_pro, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${session ? deps.pushActive : "1"}${pro.account ? ACCOUNT_PRO : ""}
     ON CONFLICT(install_id) DO UPDATE SET
       bucket_hour = CASE WHEN ${keepSQL} THEN live_subs.bucket_hour ELSE excluded.bucket_hour END,
       roll_tried = CASE WHEN ${keepSQL} THEN live_subs.roll_tried ELSE NULL END,
       pts_token = COALESCE(excluded.pts_token, live_subs.pts_token),
       env = excluded.env, topic = excluded.topic, want_live = excluded.want_live,
       title = excluded.title, label_1h = excluded.label_1h, label_24h = excluded.label_24h, style = excluded.style,
       original_transaction_id = COALESCE(excluded.original_transaction_id, live_subs.original_transaction_id),
       account_pro = excluded.account_pro, updated_at = excluded.updated_at
     RETURNING bucket_hour`
  ).bind(id, pts, body.env, body.topic, H, want, title, label1h, label24h, style, pro.otid ?? null, pro.account ? 1 : 0, t,
    ...(session ? [session.id, claim] : []), ...(pro.account ? [session.id] : []),
    keep, H - BUCKET_SPAN, keep, H - BUCKET_SPAN).first();
  if (!row) return json({ error: "unauthorized" }, 401);
  const channels = await channelsFor(env.DB, body.env, body.topic);
  if (!channels) return json({ ok: true, mode: "token", channel_id: null });
  if (!want) return json({ ok: true, mode: "broadcast", channel_id: null });
  return json({ ok: true, mode: "broadcast", channel_id: channels[row.bucket_hour % SLOTS], bucket_hour: row.bucket_hour });
}

export async function deleteLiveSub(env, id) {
  await env.DB.prepare("DELETE FROM live_subs WHERE install_id = ?").bind(id).run();
  return json({ ok: true });
}

// ── cron ─────────────────────────────────────────────────────────────────────

/// Once a minute, after the price: broadcast it to the buckets that have someone in them (when it
/// moved, or every HEARTBEAT), and from minute 50 renew the bucket opened 7 hours before.
export async function tickLiveBroadcast(env, db, t, usd, change) {
  const H = hourOf(t), minute = Math.floor((t % 3600) / 60);
  if (minute === 0) {
    await db.prepare("DELETE FROM live_subs WHERE (want_live = 0 AND updated_at < ?) OR bucket_hour < ?")
      .bind(t - STOPPED_KEEP, H - ABANDONED_HOURS).run();
  }
  if (!apnsConfigured(env)) return;
  const configs = await channelConfigs(db);
  if (!configs.length) return;
  const state = { usd, change1h: change[3600], change24h: change[86400], at: t };
  await broadcastPrice(env, db, t, H, configs, state);
  for (const c of configs) {
    try { await renew(env, db, t, H, minute, c, state); }
    catch (e) { console.error("live renew", c.key, e && e.stack ? e.stack : String(e)); }
  }
}

async function broadcastPrice(env, db, t, H, configs, state) {
  // The buckets whose activities can still be running: H-7 … H (an older one has had its "end").
  const [{ results: live }, last] = await Promise.all([
    db.prepare(`SELECT env, topic, bucket_hour FROM live_subs WHERE want_live = 1 AND bucket_hour BETWEEN ? AND ?
                GROUP BY env, topic, bucket_hour`).bind(H - BUCKET_SPAN, H).all(),
    readState(db, "live_bcast_state"),
  ]);
  const payload = { aps: { timestamp: t, event: "update", "content-state": state, "stale-date": t + STALE_AFTER } };
  const jobs = [];
  for (const c of configs) {
    const slots = [...new Set(live.filter((r) => r.env === c.env && r.topic === c.topic).map((r) => r.bucket_hour % SLOTS))];
    const prev = last[c.key];
    const moved = !prev || prev.usd !== state.usd;
    if (slots.length && (moved || t - prev.at >= HEARTBEAT)) jobs.push({ c, slots, moved });
  }
  if (!jobs.length) return;
  let sent = 0;
  await Promise.all(jobs.map(async ({ c, slots, moved }) => {
    // Unchanged price: low priority, so the heartbeat doesn't spend the activities' update budget.
    const outs = await Promise.all(slots.map((s) => sendBroadcast(env, db, { envName: c.env, topic: c.topic, channelId: c.channels[s] },
      payload, { priority: moved ? 10 : 5, ttl: UPDATE_TTL }).catch((e) => ({ ok: false, retry: true, reason: String(e) }))));
    outs.forEach((o, i) => {
      if (o.ok) sent++;
      else console.error("live broadcast", c.key, `slot=${slots[i]}`, o.status, o.reason);
    });
    // Sent, or refused for good (a channel APNs doesn't know: a configuration error, logged above).
    // Anything transient goes again next minute.
    if (!outs.some((o) => o.retry)) last[c.key] = { usd: state.usd, at: t };
  }));
  await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES ('live_bcast_state', ?, ?)").bind(JSON.stringify(last), t).run();
  console.log(`live broadcast sent=${sent} of=${jobs.reduce((n, j) => n + j.slots.length, 0)}`);
}

/// Run `fn` over `items`, `n` at a time.
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i]); }
      catch (e) { out[i] = { ok: false, retry: true, reason: String(e) }; }
    }
  }));
  return out;
}

/// Renew the activities of bucket R-7, R being the hour whose renewal is due: this one from minute 50,
/// before that the previous one if it never finished (no price for its ten minutes, say). Each install
/// is claimed (roll_tried = R) before its push, so overlapping ticks can't start two successors, and a
/// transient failure waits for the next hour's renewal instead of holding this one up.
async function renew(env, db, t, H, minute, c, state) {
  const R = minute >= ROLL_MINUTE ? H : H - 1;
  const done = await readState(db, "live_rollover_done");
  if (done[c.key] != null && done[c.key] >= R) return;
  const expiring = R - BUCKET_SPAN;
  const { results: rows } = await db.prepare(
    `SELECT s.install_id, s.pts_token, s.bucket_hour, s.title, s.label_1h, s.label_24h, s.style,
            s.original_transaction_id AS otid, s.account_pro, p.token AS claim, g.pro_at AS group_pro, ap.revoked_at AS apple_revoked
       FROM live_subs s
       LEFT JOIN account_push_claims p ON p.token = 'livesub:' || s.install_id
       LEFT JOIN groups g ON g.gid = p.user_id
       LEFT JOIN apple_purchases ap ON ap.original_tx = s.original_transaction_id
      WHERE s.env = ? AND s.topic = ? AND s.want_live = 1 AND s.bucket_hour <= ? AND COALESCE(s.roll_tried, -1) < ?
      ORDER BY s.bucket_hour LIMIT ?`
  ).bind(c.env, c.topic, expiring, R, ROLL_BATCH).all();

  let renewed = 0, stopped = 0, dropped = 0, failed = 0;
  if (rows.length) {
    const claims = await db.batch(rows.map((r) => db.prepare(
      "UPDATE live_subs SET roll_tried = ? WHERE install_id = ? AND bucket_hour = ? AND want_live = 1 AND COALESCE(roll_tried, -1) < ?"
    ).bind(R, r.install_id, r.bucket_hour, R)));
    const mine = rows.filter((_, i) => changed(claims[i]));
    // Still Pro, through an installation that is still signed in (if it ever was), with a token to start on.
    const why = await Promise.all(mine.map(async (r) => {
      if (r.claim && !await accountPushAllowed(db, r.claim)) return "revoked";
      if (r.account_pro ? r.group_pro == null : !r.otid || r.apple_revoked != null) return "not pro";
      return r.pts_token ? null : "no token";
    }));
    const go = mine.filter((_, i) => !why[i]);
    const channel = c.channels[H % SLOTS];
    const outs = await pool(go, ROLL_PARALLEL, (r) => send(env, db, { token: r.pts_token, env: c.env, topic: c.topic }, {
      aps: {
        timestamp: t,
        event: "start",
        "input-push-channel": channel,
        "attributes-type": "PriceActivityAttributes",
        attributes: { title: r.title, label1h: r.label_1h, label24h: r.label_24h, style: r.style },
        "content-state": state,
        "stale-date": t + STALE_AFTER,
        // No sound: the successor replaces the old activity without lighting up or ringing the phone.
        "interruption-level": "passive",
        alert: { title: r.title, body: fmtUSD(state.usd) },
      },
    }, { pushType: "liveactivity", priority: 10, ttl: START_TTL }));
    const writes = [];
    mine.forEach((r, i) => {
      if (!why[i]) return;
      stopped++;
      writes.push(db.prepare("UPDATE live_subs SET want_live = 0, updated_at = ? WHERE install_id = ? AND bucket_hour = ? AND roll_tried = ?")
        .bind(t, r.install_id, r.bucket_hour, R));
    });
    go.forEach((r, i) => {
      const out = outs[i];
      if (out.ok) {
        renewed++;
        writes.push(db.prepare("UPDATE live_subs SET bucket_hour = ?, updated_at = ? WHERE install_id = ? AND bucket_hour = ? AND want_live = 1")
          .bind(H, t, r.install_id, r.bucket_hour));
      } else if (out.drop) {
        dropped++;
        writes.push(db.prepare("DELETE FROM live_subs WHERE install_id = ? AND pts_token = ?").bind(r.install_id, r.pts_token));
      } else {
        failed++;
        console.log("live renew", out.retry ? "retry" : "refused", r.install_id.slice(0, 8), out.status, out.reason);
      }
    });
    if (writes.length) await db.batch(writes);
  }
  if (rows.length === ROLL_BATCH) {
    console.log(`live renew ${c.key} hour=${R} renewed=${renewed} stopped=${stopped} dropped=${dropped} failed=${failed} (more next minute)`);
    return;
  }
  // Every install of the bucket has had its turn: end its activities in one go. Also the bucket before
  // when its own renewal never finished — its slot is only free while it is the next hour's.
  const ends = [expiring, ...(R === H && done[c.key] != null && done[c.key] < R - 1 ? [expiring - 1] : [])];
  // Only when the bucket had someone: this hour's batches all claimed their rows (roll_tried = R).
  const anyone = rows.length || await db.prepare("SELECT 1 FROM live_subs WHERE env = ? AND topic = ? AND roll_tried = ? LIMIT 1")
    .bind(c.env, c.topic, R).first();
  if (anyone) {
    const outs = await Promise.all(ends.map((b) => sendBroadcast(env, db, { envName: c.env, topic: c.topic, channelId: c.channels[b % SLOTS] },
      { aps: { timestamp: t, event: "end", "content-state": state, "dismissal-date": t } },
      // Gone before the slot's next bucket opens: a stored "end" must never reach that bucket's activities.
      { priority: 10, expiration: Math.min(t + 3600, (b + SLOTS) * 3600 - 60) })));
    outs.forEach((o, i) => { if (!o.ok) console.error("live end", c.key, `slot=${ends[i] % SLOTS}`, o.status, o.reason); });
  }
  done[c.key] = R;
  await db.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES ('live_rollover_done', ?, ?)").bind(JSON.stringify(done), t).run();
  console.log(`live renew ${c.key} hour=${R} renewed=${renewed} stopped=${stopped} dropped=${dropped} failed=${failed} ended=${anyone ? ends.length : 0}`);
}
