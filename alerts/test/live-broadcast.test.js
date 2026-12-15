// 锁屏盯盘 on iOS 18+: broadcast channels, hourly buckets and the minute-50 renewal (live-broadcast.js),
// and the per-activity route it falls back to (index.js pushLive: the "end" before iOS's 8 h).

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { makeEnv, installFetch, setNow, restoreNow, T0, liveTok, call, tick, makeChain, signJWS, proTx } from "./helpers.js";
import { setupAccount, request, login } from "./account-fixture.js";
import { makeSession, random } from "../src/auth.js";
import { revokeDevice } from "../src/account-lifecycle.js";
import { sha256 } from "../src/http.js";

afterEach(() => restoreNow());

const CH = Array.from({ length: 9 }, (_, i) => Buffer.alloc(16, i + 1).toString("base64"));
const hour = (t) => Math.floor(t / 3600);
const uuid = (i) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const ptsTok = (i) => i.toString(16).padStart(128, "c");

const setChannels = (env, chans = CH, key = "live_channels:production:com.prl.wizard") =>
  env.DB.raw.prepare("INSERT OR REPLACE INTO kv (k, v, ts) VALUES (?, ?, ?)").run(key, JSON.stringify(chans), T0);

const body = (extra = {}) => ({ env: "production", topic: "com.prl.wizard", want_live: true, pts_token: ptsTok(0),
  title: "PRL", label_1h: "1h", label_24h: "24h", style: "full", ...extra });
const put = (env, id, extra, headers) => call(env, "PUT", `/v1/live-sub/${id}`, body(extra), headers);

/// A registered install, straight into the table.
function sub(env, i, bucket, extra = {}) {
  const r = { install_id: uuid(i), pts_token: ptsTok(i), env: "production", topic: "com.prl.wizard", bucket_hour: bucket,
    want_live: 1, title: `PRL ${i}`, label_1h: "1h", label_24h: "24h", style: "full", original_transaction_id: "111",
    account_pro: 0, updated_at: bucket * 3600, ...extra };
  const cols = Object.keys(r);
  env.DB.raw.prepare(`INSERT INTO live_subs (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...Object.values(r));
}
const row = (env, i) => env.DB.one("SELECT * FROM live_subs WHERE install_id = ?", uuid(i));

/// installFetch, plus each APNs request's full URL (the broadcast path isn't a device token).
function net() {
  const n = installFetch();
  const inner = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const res = inner(url, init);   // records the call before its first await
    const u = new URL(url);
    if (u.hostname.endsWith("push.apple.com")) n.calls.at(-1).path = u.pathname;
    return res;
  };
  n.broadcasts = (event) => n.calls.filter((c) => c.headers["apns-channel-id"] && (!event || c.body.aps.event === event));
  n.starts = () => n.calls.filter((c) => c.body.aps?.event === "start");
  return n;
}
const since = (list, before) => list.slice(before);

test("live-sub: channel = hour % 9; languages and styles share it; a relaunch keeps its bucket", async () => {
  const t = T0 + 5 * 60;
  setNow(t);
  net();
  const chain = await makeChain();
  const env = makeEnv({ APPLE_ROOT_SHA256: chain.rootSHA256 });
  setChannels(env);
  const pro_jws = await signJWS(chain, proTx());
  const H = hour(t);

  assert.deepEqual(await put(env, uuid(1), { pro_jws, start: true }),
    { status: 200, body: { ok: true, mode: "broadcast", channel_id: CH[H % 9], bucket_hour: H } });
  // Another language and style: same hour, same channel — the price is the same for everyone.
  const zh = await put(env, uuid(2).toUpperCase(), { pro_jws, start: true, title: "PRL 价格", label_1h: "1小时", label_24h: "24小时", style: "lock", pts_token: ptsTok(2).toUpperCase() });
  assert.equal(zh.status, 200);
  assert.equal(zh.body.channel_id, CH[H % 9]);
  assert.deepEqual(env.DB.one("SELECT title, label_1h, label_24h, style, pts_token, original_transaction_id AS otid, account_pro, want_live FROM live_subs WHERE install_id = ?", uuid(2)),
    { title: "PRL 价格", label_1h: "1小时", label_24h: "24小时", style: "lock", pts_token: ptsTok(2), otid: "1000001", account_pro: 0, want_live: 1 });

  // Nine hours in a row: nine different channels.
  const seen = new Set();
  for (let k = 0; k < 9; k++) {
    setNow(t + k * 3600);
    const r = await put(env, uuid(100 + k), { pro_jws, start: true });
    assert.equal(r.body.channel_id, CH[(H + k) % 9]);
    seen.add(r.body.channel_id);
  }
  assert.equal(seen.size, 9);

  // An hour later: a relaunch / rotated push-to-start token keeps the activity's bucket…
  setNow(t + 3600);
  const again = await put(env, uuid(1), { pro_jws, pts_token: ptsTok(11) });
  assert.deepEqual(again.body, { ok: true, mode: "broadcast", channel_id: CH[H % 9], bucket_hour: H });
  assert.equal(row(env, 1).pts_token, ptsTok(11));
  // …a body without a token keeps the one on file…
  await put(env, uuid(1), { pro_jws, pts_token: null });
  assert.equal(row(env, 1).pts_token, ptsTok(11));
  // …and a fresh activity moves to this hour's channel.
  assert.equal((await put(env, uuid(1), { pro_jws, start: true })).body.channel_id, CH[(H + 1) % 9]);
  assert.equal(row(env, 1).bucket_hour, H + 1);

  // Past renewing (older than 7 h): as good as new, even without `start`.
  setNow(t + 9 * 3600 + 7200);
  assert.equal((await put(env, uuid(2), { pro_jws })).body.bucket_hour, H + 11);

  // Switched off: stored, no channel.
  assert.deepEqual((await put(env, uuid(1), { pro_jws, want_live: false })).body, { ok: true, mode: "broadcast", channel_id: null });
  assert.equal(row(env, 1).want_live, 0);
  assert.deepEqual(await call(env, "DELETE", `/v1/live-sub/${uuid(1)}`), { status: 200, body: { ok: true } });
  assert.equal(row(env, 1), null);
});

test("live-sub: only a Pro purchase the worker can check again; bad input refused", async () => {
  setNow(T0);
  net();
  const chain = await makeChain();
  const env = makeEnv({ APPLE_ROOT_SHA256: chain.rootSHA256 });
  setChannels(env);
  const refused = [
    {},                                                                                      // nothing to check later
    { pro_jws: await signJWS(await makeChain(), proTx()) },                                  // forged
    { pro_jws: await signJWS(chain, proTx({ revocationDate: Date.UTC(2026, 8, 2) })) },     // revoked
    { pro_jws: await signJWS(chain, proTx({ productId: "com.prl.wizard.other" })) },
    { pro_jws: await signJWS(chain, proTx({ environment: "Xcode" }), { x5c: (await makeChain()).x5c }) },
  ];
  for (const extra of refused) assert.equal((await put(env, uuid(1), { ...extra, start: true })).status, 403);
  // Refunded (App Store Server Notification on file).
  env.DB.raw.prepare("INSERT INTO apple_purchases (original_tx, revoked_at) VALUES ('333', ?)").run(T0 - 60);
  assert.equal((await put(env, uuid(1), { pro_jws: await signJWS(chain, proTx({ originalTransactionId: "333" })), start: true })).status, 403);
  assert.equal(env.DB.one("SELECT count(*) AS n FROM live_subs").n, 0);

  const pro_jws = await signJWS(chain, proTx());
  const bad = [
    ["zz", {}], [uuid(1).replace(/-/g, ""), {}],
    [uuid(1), { topic: "com.evil" }], [uuid(1), { env: "staging" }], [uuid(1), { style: "huge" }],
    [uuid(1), { title: "" }], [uuid(1), { label_1h: 7 }], [uuid(1), { label_24h: "x".repeat(81) }],
    [uuid(1), { pts_token: "nothex" }], [uuid(1), { pts_token: "ab" }],
  ];
  for (const [id, extra] of bad) assert.equal((await put(env, id, { pro_jws, ...extra })).status, 400, JSON.stringify(extra));
  assert.equal((await call(env, "PUT", `/v1/live-sub/${uuid(1)}`, { ...body({ pro_jws }), pad: "x".repeat(9000) })).status, 413);
  assert.equal((await call(env, "POST", `/v1/live-sub/${uuid(1)}`, body({ pro_jws }))).status, 404);
  assert.equal(env.DB.one("SELECT count(*) AS n FROM live_subs").n, 0);
  assert.equal((await put(env, uuid(1), { pro_jws, style: undefined })).status, 200);   // style defaults to full
  assert.equal(row(env, 1).style, "full");
});

test("live-sub: account Pro claims the install; other accounts can't touch it; revoked devices stop renewing", async () => {
  const f = setupAccount();
  setNow(T0 + 120);
  const env = f.env;
  const a = await login(f);
  env.DB.raw.prepare("INSERT INTO entitlements VALUES('admin',?,?,'pro','web',?,NULL)").run(a.user_id, a.user_id, T0);
  const phone = async () => {
    const s = await makeSession(env, a.user_id, { device_id: random(24), platform: "ios" }, "native");
    return { auth: { Authorization: `Bearer ${s.access_token}` }, session: env.DB.one("SELECT * FROM sessions WHERE access_hash = ?", await sha256(s.access_token)) };
  };
  const keep = await phone(), gone = await phone();
  const n = installFetchWithChannels(env);
  const H = hour(T0 + 120);
  for (const [i, p] of [[1, keep], [2, gone]]) {
    const r = await request(env, "PUT", `/v1/live-sub/${uuid(i)}`, body({ start: true, pts_token: ptsTok(i) }), p.auth);
    assert.deepEqual([r.status, r.data.channel_id], [200, CH[H % 9]]);
  }
  assert.deepEqual(env.DB.rows("SELECT install_id, account_pro, original_transaction_id AS otid FROM live_subs ORDER BY install_id"),
    [{ install_id: uuid(1), account_pro: 1, otid: null }, { install_id: uuid(2), account_pro: 1, otid: null }]);
  assert.equal(env.DB.one("SELECT kind FROM account_push_claims WHERE token = ?", `livesub:${uuid(1)}`).kind, "live");

  const other = await login(f, "other@163.com");
  assert.equal((await request(env, "PUT", `/v1/live-sub/${uuid(1)}`, body({ start: true }), other.credentials)).status, 401);
  assert.equal((await request(env, "DELETE", `/v1/live-sub/${uuid(1)}`, undefined, other.credentials)).status, 401);
  assert.equal((await request(env, "DELETE", `/v1/live-sub/${uuid(1)}`)).status, 401);
  assert.equal(env.DB.one("SELECT count(*) AS n FROM live_subs").n, 2);

  await env.DB.batch(revokeDevice(env.DB, a.user_id, gone.session.device_id));
  setNow(hour(T0) * 3600 + 7 * 3600 + 50 * 60);
  await tick(env);
  assert.deepEqual(n.starts().map((c) => c.token), [ptsTok(1)]);
  assert.equal(row(env, 1).bucket_hour, H + 7);
  assert.equal(row(env, 2).want_live, 0);
  assert.equal(n.broadcasts("end").length, 1);

  // Pro gone from the account: the next renewal stops this one too.
  env.DB.raw.prepare("UPDATE entitlements SET revoked_at = ? WHERE user_id = ?").run(T0, a.user_id);
  env.DB.raw.prepare("UPDATE groups SET pro_at = NULL WHERE gid = ?").run(a.user_id);
  setNow((H + 14) * 3600 + 50 * 60);
  await tick(env);
  assert.deepEqual(n.starts().map((c) => c.token), [ptsTok(1)]);
  assert.equal(row(env, 1).want_live, 0);
});

/// For fixtures that install their own fetch (the account one): APNs recorded on top of it.
function installFetchWithChannels(env) {
  const prev = globalThis.fetch;
  const n = net();
  const mine = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).startsWith("https://challenges.cloudflare.com/") ? prev(url, init) : mine(url, init));
  setChannels(env);
  return n;
}

test("live broadcast: 100 installs in 3 buckets = 3 broadcasts; an unchanged price none until the heartbeat", async () => {
  const t = T0 + 3 * 3600 + 10 * 60;
  setNow(t);
  const n = net();
  const env = makeEnv();
  setChannels(env);
  const H = hour(t);
  for (let i = 0; i < 100; i++) sub(env, i, i < 40 ? H : i < 80 ? H - 2 : H - 5);
  sub(env, 200, H - 1, { want_live: 0 });            // switched off: no reason to broadcast to H-1
  sub(env, 201, H - 9, { roll_tried: H - 1 });        // its renewal at H-1:50 failed; its activity is gone (8 h)
  env.DB.raw.prepare("INSERT INTO kv (k, v, ts) VALUES ('live_rollover_done', ?, ?)").run(JSON.stringify({ "production:com.prl.wizard": H - 1 }), t);
  sub(env, 202, H - 3, { env: "sandbox" });           // no sandbox channels: not broadcast

  await tick(env);
  const first = n.broadcasts();
  assert.equal(first.length, 3);
  assert.deepEqual(new Set(first.map((c) => c.headers["apns-channel-id"])), new Set([CH[H % 9], CH[(H - 2) % 9], CH[(H - 5) % 9]]));
  for (const c of first) {
    assert.equal(c.host, "api.push.apple.com");
    assert.equal(c.path, "/4/broadcasts/apps/com.prl.wizard");
    assert.equal(c.headers["apns-push-type"], "liveactivity");
    assert.equal(c.headers["apns-priority"], "10");
    assert.equal(c.headers["apns-topic"], undefined);
    assert.ok(Number(c.headers["apns-expiration"]) > t && Number(c.headers["apns-expiration"]) <= t + 300);
    assert.equal(c.body.aps.event, "update");
    assert.equal(c.body.aps["stale-date"], t + 900);
    assert.equal(c.body.aps["content-state"].usd, first[0].body.aps["content-state"].usd);
    assert.equal(c.body.aps["content-state"].at, t);
  }
  assert.equal(n.calls.filter((c) => c.path?.startsWith("/3/device/")).length, 0);   // nobody to renew
  assert.equal(env.DB.one("SELECT count(*) AS n FROM kv WHERE k = 'live_bcast_state'").n, 1);

  // Same price a minute later: nothing.
  setNow(t + 60);
  await tick(env);
  assert.equal(n.broadcasts().length, 3);
  // Heartbeat (10 min): the same three, at low priority.
  setNow(t + 600);
  await tick(env);
  assert.deepEqual(since(n.broadcasts(), 3).map((c) => c.headers["apns-priority"]), ["5", "5", "5"]);
  // A move: high priority again. A channel APNs can't take now is tried again next minute.
  n.price = 0.83;
  n.apns = (c) => (c.headers["apns-channel-id"] === CH[H % 9] ? { status: 503, reason: "ServiceUnavailable" } : { status: 200 });
  setNow(t + 660);
  await tick(env);
  assert.deepEqual(since(n.broadcasts(), 6).map((c) => c.headers["apns-priority"]), ["10", "10", "10"]);
  n.apns = () => ({ status: 200 });
  setNow(t + 720);
  await tick(env);
  assert.equal(since(n.broadcasts(), 9).length, 3);
  setNow(t + 780);
  await tick(env);
  assert.equal(since(n.broadcasts(), 12).length, 0);
});

test("live renewal (minute 50): passive push-to-start on this hour's channel, refunds stopped, one end, once an hour", async () => {
  const H = hour(T0) + 10;
  setNow(H * 3600 + 49 * 60);
  const n = net();
  const env = makeEnv();
  setChannels(env);
  env.DB.raw.prepare("INSERT INTO apple_purchases (original_tx, revoked_at) VALUES ('222', ?)").run(H * 3600 - 7200);
  sub(env, 1, H - 7, { title: "PRL 价格", label_1h: "1小时", label_24h: "24小时", style: "island" });
  sub(env, 2, H - 7, { original_transaction_id: "222" });   // refunded since
  sub(env, 3, H - 7, { original_transaction_id: null });    // no purchase on file
  sub(env, 4, H - 7, { pts_token: null });                  // iOS never gave it a push-to-start token
  sub(env, 5, H - 7);                                       // app deleted: APNs says the token is gone
  sub(env, 6, H - 7);                                       // APNs down for this one
  sub(env, 7, H - 7, { want_live: 0 });                     // switched off
  sub(env, 8, H - 3);                                       // not due
  n.apns = (c) => c.token === ptsTok(5) ? { status: 410, reason: "Unregistered" }
    : c.token === ptsTok(6) ? { status: 500, reason: "InternalServerError" } : { status: 200 };

  await tick(env);                                          // minute 49: not yet
  assert.equal(n.starts().length, 0);
  assert.equal(n.broadcasts("end").length, 0);

  const t = H * 3600 + 50 * 60;
  setNow(t);
  await tick(env);
  const starts = n.starts();
  assert.deepEqual(starts.map((c) => c.token).sort(), [ptsTok(1), ptsTok(5), ptsTok(6)].sort());
  const s = starts.find((c) => c.token === ptsTok(1));
  assert.equal(s.path, `/3/device/${ptsTok(1)}`);
  assert.equal(s.headers["apns-topic"], "com.prl.wizard.push-type.liveactivity");
  assert.equal(s.headers["apns-push-type"], "liveactivity");
  assert.equal(s.headers["apns-priority"], "10");
  const aps = s.body.aps;
  assert.equal(aps.event, "start");
  assert.equal(aps["input-push-channel"], CH[H % 9]);
  assert.equal(aps["interruption-level"], "passive");
  assert.equal("sound" in aps, false);
  assert.equal("sound" in aps.alert, false);
  assert.equal(aps["attributes-type"], "PriceActivityAttributes");
  assert.deepEqual(aps.attributes, { title: "PRL 价格", label1h: "1小时", label24h: "24小时", style: "island" });
  assert.equal(aps.alert.title, "PRL 价格");
  assert.match(aps.alert.body, /\$0\.8/);
  assert.equal(aps["content-state"].at, t);
  assert.equal(aps["stale-date"], t + 900);
  assert.equal(aps.timestamp, t);

  assert.deepEqual([row(env, 1).bucket_hour, row(env, 1).want_live], [H, 1]);
  for (const i of [2, 3, 4]) assert.equal(row(env, i).want_live, 0, `install ${i}`);
  assert.equal(row(env, 5), null);
  assert.deepEqual([row(env, 6).bucket_hour, row(env, 6).want_live, row(env, 6).roll_tried], [H - 7, 1, H]);
  assert.deepEqual([row(env, 7).want_live, row(env, 7).roll_tried], [0, null]);
  assert.deepEqual([row(env, 8).bucket_hour, row(env, 8).roll_tried], [H - 3, null]);

  const ends = n.broadcasts("end");
  assert.equal(ends.length, 1);
  const end = ends[0];
  assert.equal(end.headers["apns-channel-id"], CH[(H - 7) % 9]);
  assert.equal(end.headers["apns-priority"], "10");
  assert.deepEqual(end.body.aps, { timestamp: t, event: "end", "content-state": end.body.aps["content-state"], "dismissal-date": t });
  // Expires before that slot's next bucket (H+2) opens.
  assert.ok(Number(end.headers["apns-expiration"]) > t && Number(end.headers["apns-expiration"]) <= (H + 2) * 3600 - 60);

  // The same hour again: nothing more, however many ticks.
  for (const m of [51, 55, 59]) {
    setNow(H * 3600 + m * 60);
    await tick(env);
  }
  assert.equal(n.starts().length, 3);
  assert.equal(n.broadcasts("end").length, 1);

  // Next hour's renewal tries the one APNs couldn't take, and ends that bucket.
  n.apns = () => ({ status: 200 });
  setNow((H + 1) * 3600 + 50 * 60);
  await tick(env);
  assert.deepEqual(since(n.starts(), 3).map((c) => [c.token, c.body.aps["input-push-channel"]]), [[ptsTok(6), CH[(H + 1) % 9]]]);
  assert.equal(row(env, 6).bucket_hour, H + 1);
  assert.deepEqual(since(n.broadcasts("end"), 1).map((c) => c.headers["apns-channel-id"]), [CH[(H - 6) % 9]]);
});

test("live renewal: a big bucket goes over several ticks, one end after the last; a missed hour catches up", async () => {
  const H = hour(T0) + 20;
  const n = net();
  const env = makeEnv();
  setChannels(env);
  for (let i = 0; i < 250; i++) sub(env, 1000 + i, H - 7);
  setNow(H * 3600 + 50 * 60);
  await tick(env);
  assert.equal(n.starts().length, 200);
  assert.equal(n.broadcasts("end").length, 0);
  setNow(H * 3600 + 51 * 60);
  await tick(env);
  assert.equal(n.starts().length, 250);
  assert.equal(new Set(n.starts().map((c) => c.token)).size, 250);
  assert.equal(n.broadcasts("end").length, 1);
  assert.equal(env.DB.one("SELECT count(*) AS n FROM live_subs WHERE bucket_hour = ?", H).n, 250);

  // No tick from H+1:50 to H+1:59 (no price, say): H+2's first minute renews H-6's installs and ends
  // that bucket (its slot is free until H+3); H+2:50 renews H-5 as usual.
  for (let i = 0; i < 3; i++) sub(env, 2000 + i, H - 6);
  for (let i = 0; i < 2; i++) sub(env, 3000 + i, H - 5);
  setNow((H + 2) * 3600 + 5 * 60);
  await tick(env);
  assert.deepEqual(since(n.starts(), 250).map((c) => c.body.aps["input-push-channel"]), Array(3).fill(CH[(H + 2) % 9]));
  const late = since(n.broadcasts("end"), 1);
  assert.deepEqual(late.map((c) => c.headers["apns-channel-id"]), [CH[(H - 6) % 9]]);
  assert.ok(Number(late[0].headers["apns-expiration"]) <= (H + 3) * 3600 - 60);
  setNow((H + 2) * 3600 + 50 * 60);
  await tick(env);
  assert.equal(since(n.starts(), 253).length, 2);
  assert.deepEqual(since(n.broadcasts("end"), 2).map((c) => c.headers["apns-channel-id"]), [CH[(H - 5) % 9]]);

  // No tick at all from H+1:50 until H+2:50: one renewal takes both buckets and ends both.
  const env2 = makeEnv();
  setChannels(env2);
  env2.DB.raw.prepare("INSERT INTO kv (k, v, ts) VALUES ('live_rollover_done', ?, ?)").run(JSON.stringify({ "production:com.prl.wizard": H }), H * 3600);
  for (let i = 0; i < 3; i++) sub(env2, 2000 + i, H - 6);
  for (let i = 0; i < 2; i++) sub(env2, 3000 + i, H - 5);
  const before = [n.starts().length, n.broadcasts("end").length];
  setNow((H + 2) * 3600 + 50 * 60);
  await tick(env2);
  assert.equal(n.starts().length - before[0], 5);
  const both = since(n.broadcasts("end"), before[1]);
  assert.deepEqual(both.map((c) => c.headers["apns-channel-id"]), [CH[(H - 5) % 9], CH[(H - 6) % 9]]);
  assert.ok(Number(both[1].headers["apns-expiration"]) <= (H + 3) * 3600 - 60);
  assert.equal(env2.DB.one("SELECT count(*) AS n FROM live_subs WHERE bucket_hour = ?", H + 2).n, 5);
});

test("live broadcast: stopped and abandoned installs are pruned on the hour", async () => {
  const t = T0 + 30 * 3600;
  setNow(t);
  net();
  const env = makeEnv();
  const H = hour(t);
  sub(env, 1, H - 2, { want_live: 0, updated_at: t - 86400 - 60 });   // off for a day: gone
  sub(env, 2, H - 2, { want_live: 0, updated_at: t - 3600 });         // off for an hour: kept
  sub(env, 3, H - 25);                                                // no renewal moved it for a day: gone
  sub(env, 4, H - 3);
  await tick(env);
  assert.deepEqual(env.DB.rows("SELECT install_id FROM live_subs ORDER BY install_id").map((r) => r.install_id), [uuid(2), uuid(4)]);
});

test("no channels yet: live-sub answers mode token; /v1/live keeps working and ends each activity before its 8 h", async () => {
  const t = T0 + 10 * 3600 + 50 * 60;
  setNow(t);
  const n = net();
  const chain = await makeChain();
  const env = makeEnv({ APPLE_ROOT_SHA256: chain.rootSHA256 });
  const pro_jws = await signJWS(chain, proTx());
  assert.deepEqual(await put(env, uuid(1), { pro_jws, start: true }), { status: 200, body: { ok: true, mode: "token", channel_id: null } });
  sub(env, 9, hour(t) - 7);                                                    // would be due, but there's no channel

  const livePut = (tok, started_at) => call(env, "PUT", `/v1/live/${tok}`, { env: "production", topic: "com.prl.wizard", pro_jws, started_at });
  assert.equal((await livePut(liveTok(1))).status, 200);                       // just started
  assert.equal((await livePut(liveTok(2), t - 8 * 3600 + 300)).status, 200);   // 7h55m
  assert.equal((await livePut(liveTok(3), t - 9 * 3600)).status, 200);         // past 8 h, never ended
  assert.equal((await livePut(liveTok(4), t - 7 * 3600 - 45 * 60)).status, 200); // 7h45m
  await tick(env);
  assert.equal(n.broadcasts().length, 0);
  assert.equal(n.starts().length, 0);
  const live = () => n.calls.filter((c) => c.headers["apns-push-type"] === "liveactivity");
  const ev = (list) => Object.fromEntries(list.map((c) => [c.token, c.body.aps.event]));
  assert.deepEqual(ev(live()), { [liveTok(1)]: "update", [liveTok(2)]: "end", [liveTok(3)]: "end", [liveTok(4)]: "update" });
  const end = live().find((c) => c.token === liveTok(2));
  assert.equal(end.headers["apns-priority"], "10");
  assert.equal(end.headers["apns-topic"], "com.prl.wizard.push-type.liveactivity");
  assert.deepEqual(end.body.aps, { timestamp: t, event: "end", "content-state": end.body.aps["content-state"], "dismissal-date": t });
  assert.deepEqual(env.DB.rows("SELECT token, ended_at FROM live ORDER BY token").map((r) => r.ended_at), [null, t, t, null]);

  // 6 minutes on: liveTok(4) is 7h51m — its end; nothing for the ended ones; no heartbeat due yet.
  setNow(t + 360);
  await tick(env);
  assert.deepEqual(ev(live().slice(4)), { [liveTok(4)]: "end" });
  // The heartbeat: only the running one.
  setNow(t + 660);
  await tick(env);
  assert.deepEqual(ev(live().slice(5)), { [liveTok(1)]: "update" });
  // An end APNs refuses for good isn't retried every minute.
  assert.equal((await livePut(liveTok(5), t + 660 - 8 * 3600)).status, 200);
  n.apns = (c) => (c.token === liveTok(5) ? { status: 400, reason: "BadExpirationDate" } : { status: 200 });
  setNow(t + 720);
  await tick(env);
  setNow(t + 780);
  await tick(env);
  assert.equal(live().filter((c) => c.token === liveTok(5)).length, 1);

  // Channels configured later: the same install now gets one.
  setChannels(env);
  setNow(t + 840);
  assert.equal((await put(env, uuid(1), { pro_jws })).body.mode, "broadcast");
});
