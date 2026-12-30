import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  PEARL_REPO,
  NEWS_RELEASES_KEY,
  NEWS_AUTO_KEY,
  NEWS_X_KEY,
  NEWS_OVERRIDE_KEY,
  XAI_RESPONSES_URL,
  EN_NEWS_URL,
  ZH_NEWS_URL,
  parsePearlReleases,
  parseSiteSitemap,
  parseHtmlMeta,
  parseGoogleNewsRss,
  parseXaiNewsResponse,
  buildNewsPayload,
  refreshPearlNews,
} from "../src/news.js";
import { makeEnv, call, setNow, restoreNow, T0 } from "./helpers.js";

const originalFetch = globalThis.fetch;
afterEach(() => { restoreNow(); globalThis.fetch = originalFetch; });

// A cron minute that refreshes pearl news (minute % 5 === 4) and one that does not.
const RUN = Math.floor(T0 / 300) * 300 + 240;
const IDLE = RUN + 60;

const atomFeed = (entries) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Release notes from pearl</title>
  <updated>2026-12-20T12:00:00Z</updated>
${entries.map(([tag, title, updated, content]) => `  <entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <updated>${updated}</updated>
    <link rel="alternate" type="text/html" href="https://github.com/${PEARL_REPO}/releases/tag/${tag}"/>
    <title>${title}</title>
    <content type="html">${content}</content>
  </entry>`).join("\n")}
</feed>`;

const rssFeed = (items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
${items.map(([title, link, pubDate, source]) => `  <item>
    <title>${title}</title>
    <link>${link}</link>
    <pubDate>${pubDate}</pubDate>
    <source url="https://example.com">${source}</source>
  </item>`).join("\n")}
</channel></rss>`;

const sitemapXml = (urls) => `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(([loc, lastmod]) => `  <url><loc>${loc}</loc><lastmod>${lastmod}</lastmod></url>`).join("\n")}
</urlset>`;

test("parsePearlReleases extracts full releases and skips pre-release RCs", () => {
  const xml = atomFeed([
    ["v1.6.4", "Release v1.6.4", "2026-12-20T10:00:00Z", "&lt;p&gt;Improves peer sync &amp; stability.&lt;/p&gt;"],
    ["v1.6.4-rc.1", "v1.6.4-rc.1", "2026-12-19T10:00:00Z", "pre-release"],
    ["v1.6.2", "Release v1.6.2 - FP8 on testnets", "2026-12-10T13:31:39Z", ""],
  ]);
  const out = parsePearlReleases(xml);
  assert.equal(out.length, 2);
  assert.equal(out[0].tag, "v1.6.4");
  assert.equal(out[0].date, "2026-12-20");
  assert.equal(out[0].excerpt, "Improves peer sync & stability.");
  assert.equal(out[1].tag, "v1.6.2");
  assert.equal(out[1].title, "Release v1.6.2 - FP8 on testnets");
});

test("parseGoogleNewsRss keeps high-signal Pearl news and drops price spam, pre-2026, and unrelated Pearl hits", () => {
  const xml = rssFeed([
    ["PEARL is available for trading! - Kraken Blog", "https://news.google.com/rss/articles/a1", "Fri, 13 Nov 2026 10:00:00 GMT", "Kraken Blog"],
    ["Pearl (pearlresearch.ai) Price Today | Live PEARL to USD Price - Binance", "https://news.google.com/rss/articles/spam1", "Sun, 20 Dec 2026 10:00:00 GMT", "Binance"],
    ["Pearl Jam Guitarist Joins The Show - NHL.com", "https://news.google.com/rss/articles/noise1", "Sat, 26 Oct 2026 10:00:00 GMT", "NHL.com"],
    ["Old Pearl Article From 2024 - OldNews", "https://news.google.com/rss/articles/old1", "Mon, 15 Apr 2024 10:00:00 GMT", "OldNews"],
    ["Pearl (pearlresearch.ai) marketcap - CoinMarketCap", "https://news.google.com/rss/articles/cmc1", "Sun, 20 Dec 2026 10:00:00 GMT", "CoinMarketCap"],
    ["AI clouds could cut costs by mining Pearl - Crypto Briefing", "https://news.google.com/rss/articles/a2", "Wed, 25 Nov 2026 12:00:00 GMT", "Crypto Briefing"],
  ]);
  const en = parseGoogleNewsRss(xml, "en");
  assert.equal(en.length, 2);
  assert.equal(en[0].title.en, "AI clouds could cut costs by mining Pearl");
  assert.equal(en[0].source, "Crypto Briefing");
  assert.equal(en[0].lang, "en");
  assert.equal(en[1].title.en, "PEARL is available for trading!");
  assert.equal(en[1].source, "Kraken Blog");

  const zhXml = rssFeed([
    ["Syncracy重仓Pearl：一边跑AI一边挖矿 - BlockBeats", "https://news.google.com/rss/articles/z1", "Wed, 18 Nov 2026 08:00:00 GMT", "BlockBeats"],
    ["Pearl (PEARL) 币价，图表，市值 - CoinMarketCap", "https://news.google.com/rss/articles/zspam", "Tue, 18 Aug 2026 08:00:00 GMT", "CoinMarketCap"],
    ["海珠珍珠酒店开业大吉 - LocalNews", "https://news.google.com/rss/articles/znoise", "Tue, 18 Nov 2026 08:00:00 GMT", "LocalNews"],
  ]);
  const zh = parseGoogleNewsRss(zhXml, "zh");
  assert.equal(zh.length, 1);
  assert.equal(zh[0].title.zh, "Syncracy重仓Pearl：一边跑AI一边挖矿");
  assert.equal(zh[0].lang, "zh");
});

test("parseSiteSitemap and parseHtmlMeta discover official Pearl Research blog & case-study pages", () => {
  const sm = sitemapXml([
    ["https://pearlresearch.ai", "2026-12-01T00:00:00Z"],
    ["https://pearlresearch.ai/research/blog/proof-of-useful-work", "2026-11-29T09:38:26Z"],
    ["https://pearlresearch.ai/enterprise/case-studies/together-ai", "2026-11-29T09:38:26Z"],
    ["https://pearlresearch.ai/legal/privacy", "2026-11-29T09:38:26Z"],
  ]);
  const entries = parseSiteSitemap(sm);
  assert.deepEqual(entries.map((x) => x.url), [
    "https://pearlresearch.ai/research/blog/proof-of-useful-work",
    "https://pearlresearch.ai/enterprise/case-studies/together-ai",
  ]);

  const meta = parseHtmlMeta(
    '<html><head><title>Proof of Useful Work · Pearl Research Labs</title><meta name="description" content="How matrix multiplications secure a blockchain."></head></html>',
    "https://pearlresearch.ai/research/blog/proof-of-useful-work"
  );
  assert.equal(meta.title, "Proof of Useful Work");
  assert.equal(meta.summary, "How matrix multiplications secure a blockchain.");

  // Numeric entities, as the site's framework writes an apostrophe.
  const gemm = parseHtmlMeta(
    '<title>Grouped GEMM</title><meta name="description" content="MoE&#x27;s core kernel &#8212; it&#39;s faster &amp; smaller &#x110000;"/>',
    "https://pearlresearch.ai/research/blog/grouped-gemm"
  );
  assert.equal(gemm.summary, "MoE's core kernel \u2014 it's faster & smaller &#x110000;");
});

test("a pearlresearch.ai rebuild refreshes an article's text but not its date", async () => {
  const env = makeEnv();
  const url = "https://pearlresearch.ai/research/blog/new-article";
  let lastmod = "2026-11-29T09:38:26Z", title = "First title", pageReads = 0;
  globalThis.fetch = async (u) => {
    if (String(u) === "https://pearlresearch.ai/sitemap.xml") return new Response(sitemapXml([[url, lastmod]]), { status: 200 });
    if (String(u) === url) { pageReads++; return new Response(`<title>${title}</title>`, { status: 200 }); }
    return new Response("not found", { status: 404 });
  };
  const item = async () => (await call(env, "GET", "/v1/news")).body.items.find((i) => i.url === url);

  await refreshPearlNews(env, RUN, { force: true });
  assert.equal((await item()).date, "2026-11-29");

  lastmod = "2026-12-29T13:47:38Z";
  title = "Edited title";
  await refreshPearlNews(env, RUN + 7200, { force: true });
  const after = await item();
  assert.equal(after.title.en, "Edited title");
  assert.equal(after.date, "2026-11-29");
  assert.equal(after.ts, Date.parse("2026-11-29T09:38:26Z") / 1000);

  // The same build again: the page is not read a second time.
  await refreshPearlNews(env, RUN + 14400, { force: true });
  assert.equal(pageReads, 2);
});

test("the curated feed has Chinese and English on every item", async () => {
  const { default: base } = await import("../src/news-data.json", { with: { type: "json" } });
  for (const i of [...base.items, ...base.milestones]) {
    assert.ok(i.title.zh && i.title.en && i.summary.zh && i.summary.en, i.id);
  }
});

test("buildNewsPayload merges curated, live releases, official pages, and media while deduplicating URLs", () => {
  const curated = {
    milestones: [{ id: "lockup-2026-11", kind: "lockup" }],
    items: [
      { id: "gh:v1.6.2", category: "release", date: "2026-12-10", ts: 1796921950, title: { zh: "精选标题", en: "Curated v1.6.2" }, url: `https://github.com/${PEARL_REPO}/releases/tag/v1.6.2` },
      { id: "official:together", category: "official", date: "2026-11-29", ts: 1795945106, title: { zh: "Together AI", en: "Together AI" }, url: "https://pearlresearch.ai/enterprise/case-studies/together-ai" },
      { id: "official:lockup", category: "official", date: "2026-11-09", ts: 1794182400, title: { zh: "团队锁仓承诺", en: "Team Lockup" }, url: "https://pearlresearch.ai/network#faq-holdings" },
      { id: "market:funding", category: "market", date: "2026-11-06", ts: 1793923200, title: { zh: "融资披露", en: "Funding" }, url: "https://pearlresearch.ai/network" },
    ],
  };
  const live = [
    { tag: "v1.6.4", title: "Release v1.6.4", date: "2026-12-20", ts: 1797760800, excerpt: "Bug fixes", url: `https://github.com/${PEARL_REPO}/releases/tag/v1.6.4` },
    { tag: "v1.6.2", title: "Release v1.6.2", date: "2026-12-10", ts: 1796921950, excerpt: "Raw", url: `https://github.com/${PEARL_REPO}/releases/tag/v1.6.2` },
  ];
  const autoSources = {
    official: [
      // Same URL as curated -> should be deduplicated
      { id: "site:dup", category: "official", date: "2026-11-29", ts: 1795945106, title: { en: "Together AI" }, url: "https://pearlresearch.ai/enterprise/case-studies/together-ai" },
      { id: "site:pouw", category: "official", date: "2026-11-29", ts: 1795945100, title: { en: "Proof of Useful Work" }, url: "https://pearlresearch.ai/research/blog/proof-of-useful-work" },
    ],
    en: [{ id: "auto:en:1", lang: "en", category: "market", date: "2026-12-18", ts: 1797580800, title: { en: "Pearl Update" }, url: "https://news.google.com/rss/articles/x1" }],
    zh: [{ id: "auto:zh:1", lang: "zh", category: "market", date: "2026-12-19", ts: 1797667200, title: { zh: "Pearl 深度报道" }, url: "https://news.google.com/rss/articles/x2" }],
  };
  const payload = buildNewsPayload(curated, live, 1797800000, autoSources);
  assert.deepEqual(payload.items.map((x) => x.id), ["gh:v1.6.4", "auto:zh:1", "auto:en:1", "gh:v1.6.2", "official:together", "site:pouw", "official:lockup", "market:funding"]);
  assert.equal(payload.items.find((x) => x.id === "gh:v1.6.2").title.en, "Curated v1.6.2");
  const fp8Payload = buildNewsPayload({ milestones: [], items: [] }, [
    { tag: "v1.7.0", title: "Release v1.7.0 — FP8 mainnet activation", date: "2026-12-22", ts: 1797910000, excerpt: "Sets FP8 mainnet height", url: `https://github.com/${PEARL_REPO}/releases/tag/v1.7.0` },
  ], 1797911000);
  assert.equal(fp8Payload.items[0].category, "fp8");
});

test("refreshPearlNews crawls GitHub, official sitemap, and EN/ZH RSS on minute % 5 === 4", async () => {
  const env = makeEnv();
  setNow(RUN);
  const calls = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    if (u === `https://github.com/${PEARL_REPO}/releases.atom`) {
      return new Response(atomFeed([["v1.6.4", "Release v1.6.4", "2026-12-20T10:00:00Z", "&lt;p&gt;Faster sync&lt;/p&gt;"]]), { status: 200 });
    }
    if (u === "https://pearlresearch.ai/sitemap.xml") {
      return new Response(sitemapXml([["https://pearlresearch.ai/research/blog/proof-of-useful-work", "2026-11-29T09:38:26Z"]]), { status: 200 });
    }
    if (u === "https://pearlresearch.ai/research/blog/proof-of-useful-work") {
      return new Response('<html><head><title>Proof of Useful Work · Pearl Research Labs</title><meta name="description" content="Technical intro to PoUW."></head></html>', { status: 200 });
    }
    if (u === EN_NEWS_URL) {
      return new Response(rssFeed([["AI clouds could cut costs by mining Pearl - Crypto Briefing", "https://news.google.com/rss/articles/en1", "Wed, 25 Nov 2026 12:00:00 GMT", "Crypto Briefing"]]), { status: 200 });
    }
    if (u === ZH_NEWS_URL) {
      return new Response(rssFeed([["Syncracy重仓Pearl：一边跑AI一边挖矿 - BlockBeats", "https://news.google.com/rss/articles/zh1", "Wed, 18 Nov 2026 08:00:00 GMT", "BlockBeats"]]), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  await refreshPearlNews(env, IDLE);
  assert.equal(calls.length, 0);

  await refreshPearlNews(env, RUN);
  assert.ok(calls.includes(`https://github.com/${PEARL_REPO}/releases.atom`));
  assert.ok(calls.includes("https://pearlresearch.ai/sitemap.xml"));
  assert.ok(calls.includes(EN_NEWS_URL));
  assert.ok(calls.includes(ZH_NEWS_URL));

  // Within the 2-hour TTL, subsequent cron runs do not re-fetch.
  const countAfterFirst = calls.length;
  await refreshPearlNews(env, RUN + 300);
  assert.equal(calls.length, countAfterFirst);

  const res = await call(env, "GET", "/v1/news");
  assert.equal(res.status, 200);
  const body = res.body;
  assert.ok(body.milestones.some((m) => m.id === "lockup-2026-11"));
  assert.equal(body.items[0].id, "gh:v1.6.4");
  assert.ok(body.items.some((i) => i.title?.en === "Proof of Useful Work"));
  assert.ok(body.items.some((i) => i.lang === "en" && i.source === "Crypto Briefing"));
  assert.ok(body.items.some((i) => i.lang === "zh" && i.source === "BlockBeats"));
});

test("GET /v1/news honors D1 override for zero-deploy milestone or item updates", async () => {
  const env = makeEnv();
  const override = {
    milestones: [{ id: "lockup-extended", kind: "lockup", startDate: "2026-11-09", endDate: "2027-11-09" }],
  };
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(NEWS_OVERRIDE_KEY, JSON.stringify(override), RUN).run();
  const res = await call(env, "GET", "/v1/news");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.milestones.map((m) => m.id), ["lockup-extended"]);
  assert.ok(res.body.items.length > 0);
});

test("refreshPearlNews preserves cached releases and auto news when upstreams return 503", async () => {
  const env = makeEnv();
  const oldChecked = RUN - 3 * 3600;
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(
    NEWS_RELEASES_KEY,
    JSON.stringify({ releases: [{ tag: "v1.6.3", title: "Release v1.6.3", date: "2026-12-16", ts: 1797437369, excerpt: "", url: `https://github.com/${PEARL_REPO}/releases/tag/v1.6.3` }], checked: oldChecked }),
    oldChecked
  ).run();
  await env.DB.prepare("INSERT INTO kv (k, v, ts) VALUES (?, ?, ?)").bind(
    NEWS_AUTO_KEY,
    JSON.stringify({ official: [], en: [{ id: "auto:en:old", lang: "en", category: "market", date: "2026-11-25", ts: 1795600000, title: { en: "Kept" }, summary: { en: "" }, source: "Crypto Briefing", url: "https://example.com/1" }], zh: [], checked: oldChecked }),
    oldChecked
  ).run();

  globalThis.fetch = async () => new Response("down", { status: 503 });
  await refreshPearlNews(env, RUN);

  const savedRel = JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_RELEASES_KEY).first()).v);
  const savedAuto = JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_AUTO_KEY).first()).v);
  assert.equal(savedRel.releases.length, 1);
  assert.equal(savedRel.retry, RUN + 1800);
  assert.equal(savedAuto.en.length, 1);
  assert.equal(savedAuto.retry, RUN + 1800);
});

test("POST /v1/ingest/news requires INGEST_TOKEN, sanitizes items, and merges into /v1/news", async () => {
  const env = makeEnv({ INGEST_TOKEN: "secret-news-token" });
  setNow(Math.floor(Date.parse("2026-12-21T12:00:00Z") / 1000));

  const unauth = await call(env, "POST", "/v1/ingest/news", { items: [] });
  assert.equal(unauth.status, 401);

  const res = await call(
    env,
    "POST",
    "/v1/ingest/news",
    {
      items: [
        {
          category: "official",
          date: "2026-12-20",
          source: "X · @prlnet",
          url: "https://x.com/prlnet/status/2001234567890123456",
          title: { zh: "官方宣布 FP8 测试网性能提升", en: "Pearl Research reports FP8 testnet gains" },
          summary: { zh: "官方 X 账号披露测试网推理吞吐实测数据。", en: "Official @prlnet post shares FP8 testnet throughput metrics." },
        },
        // Spam & invalid entries must be dropped silently while keeping valid ones.
        {
          category: "market",
          date: "2026-12-20",
          source: "SpamSite",
          url: "https://example.com/price",
          title: { en: "Pearl Price Today | Live PEARL to USD" },
        },
        {
          category: "market",
          date: "2024-05-01",
          source: "Old",
          url: "https://example.com/old",
          title: { en: "Ancient Pearl post" },
        },
        {
          category: "market",
          date: "2026-12-20",
          source: "BadScheme",
          url: "javascript:alert(1)",
          title: { en: "Pearl XSS" },
        },
      ],
    },
    { authorization: "Bearer secret-news-token" }
  );
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, accepted: 1, total: 1 });

  // Merge adds a second item without dropping the first.
  const res2 = await call(
    env,
    "POST",
    "/v1/ingest/news",
    {
      mode: "merge",
      items: [
        {
          category: "market",
          date: "2026-12-19",
          source: "Crypto Briefing",
          url: "https://cryptobriefing.com/pearl-ai-update",
          title: { zh: "AI 算力云接入 Pearl 挖矿", en: "AI clouds explore Pearl PoUW mining" },
          summary: { zh: "多家算力厂商评估接入 Pearl 推理网络。", en: "GPU cloud operators evaluate Pearl PoUW workloads." },
        },
      ],
    },
    { authorization: "Bearer secret-news-token" }
  );
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.body, { ok: true, accepted: 1, total: 2 });

  const feed = await call(env, "GET", "/v1/news");
  assert.equal(feed.status, 200);
  assert.equal(feed.body.items[0].source, "X · @prlnet");
  assert.equal(feed.body.items[0].url, "https://x.com/prlnet/status/2001234567890123456");
  assert.equal(feed.body.items[1].source, "Crypto Briefing");

  // Replace mode overwrites the ingested pool cleanly.
  const rep = await call(
    env,
    "POST",
    "/v1/ingest/news",
    {
      mode: "replace",
      items: [
        {
          category: "official",
          date: "2026-12-21",
          source: "X · @prlnet",
          url: "https://x.com/prlnet/status/2009999999999999999",
          title: { zh: "新公告", en: "New Announcement" },
        },
      ],
    },
    { authorization: "Bearer secret-news-token" }
  );
  assert.equal(rep.status, 200);
  assert.deepEqual(rep.body, { ok: true, accepted: 1, total: 1 });

  // Dedicated NEWS_INGEST_TOKEN works independently of INGEST_TOKEN.
  const dedicatedEnv = makeEnv({ INGEST_TOKEN: "safetrade-only", NEWS_INGEST_TOKEN: "openclaw-news-only" });
  const dedicatedOk = await call(
    dedicatedEnv,
    "POST",
    "/v1/ingest/news",
    { items: [{ category: "fp8", date: "2026-12-21", source: "X · @prlnet", url: "https://x.com/prlnet/status/2008888888888888888", title: { zh: "FP8 进展", en: "FP8 Update" } }] },
    { authorization: "Bearer openclaw-news-only" }
  );
  assert.equal(dedicatedOk.status, 200);
  assert.equal(dedicatedOk.body.accepted, 1);
});

test("parseXaiNewsResponse verifies x.com/i/status citations by tweet ID and drops hallucinated URLs", () => {
  const nowSec = Math.floor(Date.parse("2026-12-22T04:00:00Z") / 1000);
  const resp = {
    output: [
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "```json\n" + JSON.stringify({
              items: [
                {
                  category: "official",
                  date: "2026-12-11",
                  source: "X · @prlnet",
                  url: "https://x.com/prlnet/status/2131428748830339106",
                  title: { zh: "FP8 基准公布并将开源 pearl-vllm-miner", en: "Pearl Research shares FP8 benchmarks & pearl-vllm-miner" },
                  summary: { zh: "Blackwell GPU 同步跑 GLM 5.3 推理与挖矿零精度损失。", en: "Blackwell GPUs run GLM 5.3 inference and PEARL mining with zero accuracy loss." },
                },
                {
                  category: "official",
                  date: "2026-12-21",
                  source: "X · @prlnet",
                  url: "https://x.com/prlnet/status/9999999999999999999",
                  title: { zh: "编造推文", en: "Fabricated tweet" },
                },
              ],
            }) + "\n```",
            annotations: [
              { type: "url_citation", url: "https://x.com/i/status/2131428748830339106" },
            ],
          },
        ],
      },
    ],
  };

  const out = parseXaiNewsResponse(resp, nowSec);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "x:2131428748830339106");
  assert.equal(out[0].source, "X · @prlnet");
});

test("refreshPearlNews runs xAI x_search when XAI_API_KEY is set, merges into /v1/news, and backs off on 429", async () => {
  const t = Math.floor(Date.parse("2026-12-22T04:04:00Z") / 1000); // minute 4 -> % 5 === 4
  const env = makeEnv({ XAI_API_KEY: "xai-test", XAI_X_HANDLES: "prlnet,komargodski" });
  setNow(t);
  let xaiCalls = 0;
  let lastReqBody = null;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === XAI_RESPONSES_URL) {
      xaiCalls++;
      lastReqBody = JSON.parse(init.body);
      return Response.json({
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                text: JSON.stringify({
                  items: [
                    {
                      category: "official",
                      date: "2026-12-11",
                      source: "X · @prlnet",
                      url: "https://x.com/prlnet/status/2131428748830339106",
                      title: { zh: "FP8 基准公布", en: "FP8 benchmarks published" },
                      summary: { zh: "预告开源 pearl-vllm-miner。", en: "Announces upcoming pearl-vllm-miner open source release." },
                    },
                  ],
                }),
                annotations: [{ type: "url_citation", url: "https://x.com/i/status/2131428748830339106" }],
              },
            ],
          },
        ],
      });
    }
    return new Response("skip", { status: 503 });
  };

  await refreshPearlNews(env, t);
  assert.equal(xaiCalls, 1);
  assert.deepEqual(lastReqBody.tools[0].allowed_x_handles, ["prlnet", "komargodski"]);
  assert.equal(lastReqBody.tools[0].from_date, "2026-11-22"); // 30-day first backfill

  // Within 12 hours, no second xAI call.
  await refreshPearlNews(env, t + 6 * 3600);
  assert.equal(xaiCalls, 1);

  const feed = await call(env, "GET", "/v1/news");
  assert.equal(feed.status, 200);
  assert.ok(feed.body.items.some((i) => i.id === "x:2131428748830339106" && i.source === "X · @prlnet"));

  // After 12 hours, uses 3-day incremental window; if xAI returns 429, keeps cached X posts and backs off 2h.
  const t2 = t + 12 * 3600 + 300;
  setNow(t2);
  globalThis.fetch = async (url, init = {}) => {
    if (String(url) === XAI_RESPONSES_URL) {
      xaiCalls++;
      lastReqBody = JSON.parse(init.body);
      return new Response("quota", { status: 429 });
    }
    return new Response("skip", { status: 503 });
  };
  await refreshPearlNews(env, t2);
  assert.equal(xaiCalls, 2);
  assert.equal(lastReqBody.tools[0].from_date, "2026-12-19"); // 3-day incremental window
  const kept = JSON.parse((await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_X_KEY).first()).v);
  assert.equal(kept.items.length, 1);
  assert.equal(kept.retry, t2 + 2 * 3600);
});


