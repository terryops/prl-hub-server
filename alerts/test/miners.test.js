import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { MINER_REPOS, MINERS_KEY, latestTag, feedEntries, refreshMinerReleases } from "../src/miners.js";
import { makeEnv, call, setNow, restoreNow, T0 } from "./helpers.js";

const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });
// A cron minute that refreshes (minute % 5 === 3) and one that does not.
const RUN = Math.floor(T0 / 300) * 300 + 180, IDLE = RUN + 60;

const feed = (repo, entries) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Release notes</title><updated>2026-11-30T04:23:40Z</updated>
${entries.map(([tag, at]) => `  <entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <updated>${at}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/${repo}/releases/tag/${tag}"/>
    <title>${tag} &lt;b&gt;</title>
    <content type="html">&lt;a href=&quot;https://github.com/${repo}/releases/tag/old&quot;&gt;</content>
  </entry>`).join("\n")}
</feed>`;

/// github.com as the refresh sees it: `latest[repo]` = the tag /releases/latest redirects to (null = 404),
/// `entries[repo]` = the feed; `down` repos answer 503. Every request is recorded.
function github({ latest = {}, entries = {}, down = [] } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: String(url), redirect: init.redirect });
    const m = u.pathname.match(/^\/([^/]+\/[^/]+)\/releases(\/latest|\.atom)$/);
    if (u.hostname !== "github.com" || !m) return new Response("nope", { status: 404 });
    const repo = m[1];
    if (down.includes(repo)) return new Response("busy", { status: 503 });
    if (m[2] === "/latest") {
      const tag = latest[repo];
      return tag ? new Response(null, { status: 302, headers: { location: `https://github.com/${repo}/releases/tag/${tag}` } }) : new Response("not found", { status: 404 });
    }
    return new Response(feed(repo, entries[repo] ?? []), { status: 200 });
  };
  return calls;
}
const kept = async (env) => JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(MINERS_KEY).first())?.v ?? "{}");

test("the latest tag comes only from this repository's own release URL", () => {
  const repo = "OneZeroMiner/onezerominer";
  assert.equal(latestTag(`https://github.com/${repo}/releases/tag/v1.8.7`, repo), "v1.8.7");
  assert.equal(latestTag(`https://github.com/${repo}/releases/tag/v0.7.0-beta.8.8`, repo), "v0.7.0-beta.8.8");
  assert.equal(latestTag("https://github.com/other/repo/releases/tag/v9", repo), null);
  assert.equal(latestTag(`https://github.com/${repo}/releases/tag/<script>`, repo), null);
  assert.equal(latestTag(`https://github.com/${repo}/releases`, repo), null);
  assert.equal(latestTag(null, repo), null);
});

test("the feed's entries are read in order with their times; links inside the notes are not entries", () => {
  const repo = "peakminer/peakminer";
  const entries = feedEntries(feed(repo, [["v2.22.2rc1", "2026-11-30T19:00:35Z"], ["v2.22.1", "2026-11-30T04:25:30Z"]]), repo);
  assert.deepEqual(entries, [{ tag: "v2.22.2rc1", at: Date.UTC(2026, 10, 30, 19, 0, 35) / 1000 }, { tag: "v2.22.1", at: Date.UTC(2026, 10, 30, 4, 25, 30) / 1000 }]);
  assert.deepEqual(feedEntries("<html>not a feed</html>", repo), []);
});

test("each five-minute run reads the two repositories read longest ago; /v1/miners serves what was read", async () => {
  const env = makeEnv();
  const [a, b, c] = MINER_REPOS;
  const latest = Object.fromEntries(MINER_REPOS.map((r) => [r, "v1.0.0"]));
  latest[a] = "v1.8.7";
  // A full release older than the newest pre-release: the release is shown, dated by its own entry.
  const entries = { [a]: [["v1.8.8rc1", "2026-11-30T00:00:00Z"], ["v1.8.7", "2026-11-27T10:00:00Z"]] };
  let calls = github({ latest, entries });
  await refreshMinerReleases(env, IDLE);
  assert.equal(calls.length, 0);
  await refreshMinerReleases(env, RUN);
  assert.deepEqual(calls.map((x) => x.url).sort(), [a, b].flatMap((r) => [`https://github.com/${r}/releases.atom`, `https://github.com/${r}/releases/latest`]).sort());
  assert.ok(calls.every((x) => x.redirect === "manual"));
  let k = await kept(env);
  assert.deepEqual(Object.keys(k).sort(), [a, b].sort());
  assert.deepEqual(k[a], { tag: "v1.8.7", at: Date.UTC(2026, 10, 27, 10) / 1000, checked: RUN });
  assert.deepEqual(k[b], { tag: "v1.0.0", at: null, checked: RUN }); // not in its feed: no date

  calls = github({ latest, entries });
  await refreshMinerReleases(env, RUN + 300);
  assert.ok(calls.some((x) => x.url.includes(c)) && !calls.some((x) => x.url.includes(a)));

  setNow(RUN + 300);
  const r = await call(env, "GET", "/v1/miners");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "public, max-age=600");
  assert.deepEqual(Object.keys(r.body.releases).sort(), [a, b, c, MINER_REPOS[3]].sort());
  assert.deepEqual(r.body.releases[a], { tag: "v1.8.7", at: Date.UTC(2026, 10, 27, 10) / 1000 });
});

test("all read: nothing is fetched until six hours on; a failure keeps the release and waits half an hour", async () => {
  const env = makeEnv();
  const latest = Object.fromEntries(MINER_REPOS.map((r) => [r, "v1"]));
  const old = Object.fromEntries(MINER_REPOS.map((r) => [r, { tag: "v1", at: 100, checked: RUN }]));
  await env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").bind(MINERS_KEY, JSON.stringify(old), RUN).run();
  let calls = github({ latest });
  await refreshMinerReleases(env, RUN + 6 * 3600 - 300);
  assert.equal(calls.length, 0);

  const [a, b] = MINER_REPOS;
  calls = github({ latest: { ...latest, [b]: "v2" }, down: [a] });
  const t = RUN + 6 * 3600;
  await refreshMinerReleases(env, t);
  let k = await kept(env);
  assert.deepEqual(k[a], { tag: "v1", at: 100, checked: RUN, retry: t + 1800 });
  assert.deepEqual(k[b], { tag: "v2", at: null, checked: t });
  // Half an hour later the failed one is due again, ahead of those read since.
  calls = github({ latest });
  await refreshMinerReleases(env, t + 900);
  assert.ok(!calls.some((x) => x.url.includes(a)));
  await refreshMinerReleases(env, t + 1800);
  assert.ok(calls.some((x) => x.url.includes(a)));
  k = await kept(env);
  assert.deepEqual(k[a], { tag: "v1", at: null, checked: t + 1800 });
});

test("only pre-releases: the feed's newest entry; a garbled kept row starts over; unknown repos are dropped", async () => {
  const env = makeEnv();
  const repo = "redPeaRL-miner/redpearl-miner-releases";
  await env.DB.prepare("INSERT INTO kv (k,v,ts) VALUES (?,?,?)").bind(MINERS_KEY, "{not json", RUN).run();
  const others = MINER_REPOS.filter((r) => r !== repo);
  const seeded = Object.fromEntries(others.map((r) => [r, { tag: "v1", at: null, checked: RUN }]));
  seeded["someone/else"] = { tag: "v9", checked: 0 };
  github({ latest: Object.fromEntries(MINER_REPOS.map((r) => [r, "v1"])) });
  await refreshMinerReleases(env, RUN);
  assert.deepEqual(Object.keys(await kept(env)), MINER_REPOS.slice(0, 2));

  await env.DB.prepare("UPDATE kv SET v=? WHERE k=?").bind(JSON.stringify(seeded), MINERS_KEY).run();
  github({ latest: { [repo]: null }, entries: { [repo]: [["v0.7.0-beta.8.8", "2026-11-06T09:00:00Z"]] } });
  await refreshMinerReleases(env, RUN + 300);
  const k = await kept(env);
  assert.equal(k["someone/else"], undefined);
  assert.deepEqual(k[repo], { tag: "v0.7.0-beta.8.8", at: Date.UTC(2026, 10, 6, 9) / 1000, checked: RUN + 300 });
  setNow(RUN + 300);
  assert.equal((await call(env, "GET", "/v1/miners")).body.releases["someone/else"], undefined);
});
