// Pearl Hub news & official milestones feed (/v1/news).
//
// Automatically discovers Pearl (PRL) news from five independent public sources
// inside the Cloudflare Worker cron (each failing independently without clearing
// cached entries from the others):
//   1. GitHub official releases: github.com/pearl-research-labs/pearl/releases.atom (every 2h)
//   2. Official website articles: pearlresearch.ai/sitemap.xml (every 2h)
//   3. English crypto/AI media: Google News RSS with strict Pearl-L1 query + filters (every 2h)
//   4. Chinese crypto/AI media: Google News RSS with strict Pearl-L1 query + filters (every 2h)
//   5. X (@prlnet) via xAI Responses API `x_search` when secret XAI_API_KEY is set (every 12h)
//
// Merged with curated milestones & announcements in news-data.json (optionally overridden
// via D1 kv `public:news-override:v1`, or pushed via POST /v1/ingest/news).
import { readCapped, UA } from "./pools.js";
import { json, now } from "./http.js";
import baseNews from "./news-data.json" with { type: "json" };

export const PEARL_REPO = "pearl-research-labs/pearl";
export const NEWS_RELEASES_KEY = "public:pearl-releases:v1";
export const NEWS_AUTO_KEY = "public:pearl-news-auto:v1";
export const NEWS_X_KEY = "public:pearl-news-x:v1";
export const NEWS_INGEST_KEY = "public:pearl-news-ingest:v1";
export const NEWS_OVERRIDE_KEY = "public:news-override:v1";

export const XAI_RESPONSES_URL = "https://api.x.ai/v1/responses";
export const DEFAULT_XAI_MODEL = "grok-4.20-0309-non-reasoning";
export const DEFAULT_X_HANDLES = ["prlnet", "WeinsteinOmri", "komargodski"];

const EVERY = 2 * 3600;          // GitHub / website / RSS refresh every 2 hours
const X_EVERY = 12 * 3600;       // xAI x_search refresh every 12 hours (overridable via XAI_EVERY_HOURS)
const RETRY = 1800;              // retry failed free sources after 30 minutes
const X_RETRY = 2 * 3600;        // back off 2 hours if xAI fails or hits quota
const FEED_BODY = 1_500_000;
const PAGE_BODY = 300_000;
const MAX_RELEASES = 8;
const MAX_SITE_NEW_PER_RUN = 2;  // cap metadata fetches per cron run
const MAX_MEDIA_PER_LANG = 12;
const MAX_X_ITEMS = 20;
const MAX_ITEMS = 45;
const MIN_DATE = "2026-04-01";   // Pearl mainnet launched 2026-04-27; drops pre-launch unrelated hits

const TAG_RE = /^[\w.+-]{1,64}$/;
const PRERELEASE_RE = /(?:^|[-_.])(rc|alpha|beta|pre)(?:[-_.]|\d|$)/i;
const PEARL_SITE_PATH_RE = /^https:\/\/pearlresearch\.ai\/(?:research\/blog|enterprise\/case-studies|blog|news)\/[^/?#]+$/;

// Filter out SEO price-ticker pages, signals spam, and unrelated "Pearl" projects/topics.
const SPAM_TITLE_RE = /(?:price\s+today|pearl\s+price|live\s+.*price|convert\s+.*to\s+|market\s*cap\s+and\s+chart|live\s+charts|price\s+prediction|buy\s+or\s+sell|signals:|how\s+to\s+buy|where\s+to\s+buy|to\s+usd\b|to\s+eur\b|币价|图表.*市值|今日价格|最新价格|实时汇率|买入、卖出与交易|交易所.*市场)/i;
const NOISE_TITLE_RE = /(?:\bpearl\s+jam\b|\bpearl\s+harbor\b|\boyster\s+protocol\b|\bperle\s+ai\b|\bperle\s+labs\b|\bpearl\s+finance\b|珍珠|海珠|珠宝|酒店)/i;
const BLOCKED_SOURCES = new Set(["coinmarketcap", "coingecko", "crypto.com", "traders union"]);

export const EN_NEWS_URL =
  "https://news.google.com/rss/search?q=" +
  encodeURIComponent(
    '("Pearl Research" OR "Pearl Network" OR "Omri Weinstein" OR ("PEARL" ("Proof of Useful Work" OR "PoUW" OR "Syncracy" OR "Lightspeed" OR "Together AI" OR "Coinbase" OR "Kraken" OR "lockup"))) -site:binance.com -site:coinmarketcap.com -site:coingecko.com -site:crypto.com'
  ) +
  "&hl=en-US&gl=US&ceid=US:en";

export const ZH_NEWS_URL =
  "https://news.google.com/rss/search?q=" +
  encodeURIComponent(
    '"Pearl Research" OR ("Pearl" ("PRL" OR "PEARL" OR "挖矿" OR "算力" OR "PoUW" OR "锁仓" OR "融资" OR "Syncracy" OR "Coinbase" OR "Kraken"))'
  ) +
  "&hl=zh-CN&gl=CN&ceid=CN:zh-Hans";

const charOf = (code, raw) => (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw);

const unescapeXml = (s) =>
  String(s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]{1,6});/gi, (raw, hex) => charOf(parseInt(hex, 16), raw))
    .replace(/&#(\d{1,7});/g, (raw, dec) => charOf(Number(dec), raw))
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");

const stripHtml = (s) =>
  unescapeXml(unescapeXml(String(s)).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();

const normKey = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .slice(0, 80);

const slugId = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
};

const safeHttpsUrl = (u) => {
  if (typeof u !== "string" || !u.trim()) return null;
  try {
    const parsed = new URL(u.trim());
    return parsed.protocol === "https:" && parsed.hostname ? parsed.toString() : null;
  } catch {
    return null;
  }
};

/// Parse release entries from github.com/pearl-research-labs/pearl/releases.atom.
/// Filters out pre-release tags (-rc, -alpha, -beta) so the user-facing timeline stays crisp.
export function parsePearlReleases(xml, limit = MAX_RELEASES) {
  const out = [];
  const prefix = `https://github.com/${PEARL_REPO}/releases/tag/`;
  for (const m of String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const block = m[1];
    const href = block.match(/<link rel="alternate" type="text\/html" href="([^"]+)"/)?.[1];
    if (!href) continue;
    const cleanHref = unescapeXml(href);
    if (!cleanHref.startsWith(prefix)) continue;
    let tag;
    try { tag = decodeURIComponent(cleanHref.slice(prefix.length)); } catch { continue; }
    if (!TAG_RE.test(tag) || PRERELEASE_RE.test(tag)) continue;

    const rawTitle = block.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1] ?? tag;
    const title = unescapeXml(rawTitle).trim() || tag;
    const updatedRaw = block.match(/<updated>([^<]+)<\/updated>/)?.[1] ?? "";
    const ms = Date.parse(updatedRaw);
    const ts = Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    const date = ts != null ? new Date(ts * 1000).toISOString().slice(0, 10) : null;
    const rawContent = block.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1] ?? "";
    const excerpt = stripHtml(rawContent).slice(0, 180);

    if (date && ts != null) {
      out.push({ tag, title, date, ts, excerpt, url: `${prefix}${encodeURIComponent(tag)}` });
    }
    if (out.length >= limit) break;
  }
  return out;
}

/// Parse official blog & case study URLs from pearlresearch.ai/sitemap.xml.
/// Its lastmod is the time of the last site build, the same on every URL: it says a page
/// may have changed, not when the article was published.
export function parseSiteSitemap(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const block = m[1];
    const loc = unescapeXml(block.match(/<loc>([^<]+)<\/loc>/)?.[1] ?? "").trim();
    if (!PEARL_SITE_PATH_RE.test(loc)) continue;
    const lastmod = unescapeXml(block.match(/<lastmod>([^<]+)<\/lastmod>/)?.[1] ?? "").trim();
    const ms = Date.parse(lastmod);
    const ts = Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    const date = ts != null ? new Date(ts * 1000).toISOString().slice(0, 10) : null;
    if (date && date >= MIN_DATE) out.push({ url: loc, date, ts });
  }
  return out.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
}

/// Extract clean title and description from an official pearlresearch.ai HTML page.
export function parseHtmlMeta(html, url) {
  const s = String(html);
  const rawTitle =
    s.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ??
    "";
  const rawDesc =
    s.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    s.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)?.[1] ??
    "";
  let title = unescapeXml(rawTitle).replace(/\s*[·|\-–]\s*Pearl Research(?:\s+Labs)?\s*$/i, "").trim();
  const desc = unescapeXml(rawDesc).trim();
  // Some marketing routes fall back to the generic "Network" title; synthesize from slug instead.
  if (!title || /^(network|pearl research(?: labs)?)$/i.test(title)) {
    const slug = (url.split("/").pop() || "").replace(/[-_]+/g, " ").trim();
    title = slug ? slug.replace(/\b\w/g, (c) => c.toUpperCase()) : "Pearl Research Update";
  }
  const genericDesc = /^the pearl network: a bitcoin-style layer 1/i.test(desc);
  return { title, summary: genericDesc ? "" : desc.slice(0, 200) };
}

/// Parse and strictly filter Google News RSS items for Pearl (PRL) relevance.
export function parseGoogleNewsRss(xml, lang, limit = MAX_MEDIA_PER_LANG) {
  const out = [];
  const seenTitles = new Set();
  for (const m of String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const rawTitle = unescapeXml(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? "").trim();
    const rawLink = unescapeXml(block.match(/<link>([\s\S]*?)<\/link>/)?.[1] ?? "").trim();
    const pubDate = unescapeXml(block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] ?? "").trim();
    const rawSource = unescapeXml(block.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1] ?? "").trim();

    const url = safeHttpsUrl(rawLink);
    if (!rawTitle || !url) continue;

    const source = rawSource.replace(/^https?:\/\/(?:www\.)?/i, "").replace(/\/.*$/, "").trim() || "News";
    if (BLOCKED_SOURCES.has(source.toLowerCase())) continue;

    // Strip Google News's trailing " - Source" suffix from the headline.
    let title = rawTitle;
    if (rawSource && title.endsWith(` - ${rawSource}`)) {
      title = title.slice(0, -(` - ${rawSource}`).length).trim();
    } else if (title.includes(" - ")) {
      const idx = title.lastIndexOf(" - ");
      if (idx > 12 && title.length - idx <= 42) title = title.slice(0, idx).trim();
    }

    if (!/(?:pearl|prl)/i.test(title)) continue;
    if (SPAM_TITLE_RE.test(title) || NOISE_TITLE_RE.test(title)) continue;

    const ms = Date.parse(pubDate);
    if (!Number.isFinite(ms)) continue;
    const ts = Math.floor(ms / 1000);
    const date = new Date(ms).toISOString().slice(0, 10);
    if (date < MIN_DATE) continue;

    const nk = normKey(title);
    if (!nk || seenTitles.has(nk)) continue;
    seenTitles.add(nk);

    out.push({
      id: `auto:${lang}:${slugId(`${date}|${nk}`)}`,
      lang,
      category: "market",
      date,
      ts,
      title: lang === "zh" ? { zh: title } : { en: title },
      summary: { zh: "", en: "" },
      source,
      url,
    });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => b.ts - a.ts);
}

const TRACKING_PARAMS = new Set([
  "s", "t", "ref", "ref_src", "ref_url", "oc", "fbclid", "gclid",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
]);

function normalizeUrlForMatch(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    u.protocol = "https:";
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    u.hostname = host === "twitter.com" || host === "mobile.twitter.com" || host === "mobile.x.com" ? "x.com" : host;
    for (const k of [...u.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(k.toLowerCase())) u.searchParams.delete(k);
    }
    u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    return u.toString();
  } catch {
    return null;
  }
}

export function tweetStatusId(raw) {
  const norm = normalizeUrlForMatch(raw);
  if (!norm) return null;
  const m = norm.match(/^https:\/\/x\.com\/[^/]+\/status\/(\d{10,25})(?:\/|$|\?)/i);
  return m ? m[1] : null;
}

export function extractXaiCitations(response) {
  const urls = new Set();
  const statusIds = new Set();
  const record = (u) => {
    const norm = normalizeUrlForMatch(u);
    if (!norm) return;
    urls.add(norm);
    const tid = tweetStatusId(norm);
    if (tid) statusIds.add(tid);
  };
  if (Array.isArray(response?.citations)) {
    for (const c of response.citations) record(typeof c === "string" ? c : c?.url);
  }
  for (const out of Array.isArray(response?.output) ? response.output : []) {
    if (typeof out?.url === "string") record(out.url);
    for (const c of Array.isArray(out?.content) ? out.content : []) {
      for (const ann of Array.isArray(c?.annotations) ? c.annotations : []) {
        if (typeof ann?.url === "string") record(ann.url);
      }
    }
    for (const r of Array.isArray(out?.results) ? out.results : []) {
      if (typeof r?.url === "string") record(r.url);
    }
  }
  return { urls, statusIds };
}

export function parseXaiNewsResponse(response, t = now()) {
  const chunks = [];
  if (typeof response?.output_text === "string" && response.output_text.trim()) {
    chunks.push(response.output_text);
  } else {
    for (const out of Array.isArray(response?.output) ? response.output : []) {
      if (out?.type !== "message") continue;
      for (const c of Array.isArray(out?.content) ? out.content : []) {
        if ((c?.type === "output_text" || c?.type === "text") && typeof c?.text === "string") {
          chunks.push(c.text);
        }
      }
    }
  }
  let text = chunks.join("\n").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return [];

  let parsed;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return []; }
  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];

  const citations = extractXaiCitations(response);
  const hasCitations = citations.urls.size > 0 || citations.statusIds.size > 0;
  const out = [];
  const seen = new Set();

  for (const raw of rawItems.slice(0, 12)) {
    const clean = sanitizeIngestedItem(
      {
        ...raw,
        category: VALID_CATEGORIES.has(raw?.category) ? raw.category : "official",
        source: typeof raw?.source === "string" && raw.source.trim() ? raw.source.trim() : "X · @prlnet",
      },
      t
    );
    if (!clean) continue;
    const normUrl = normalizeUrlForMatch(clean.url);
    if (!normUrl) continue;
    const tid = tweetStatusId(normUrl);
    if (hasCitations) {
      const ok = citations.urls.has(normUrl) || (tid != null && citations.statusIds.has(tid));
      if (!ok) continue;
    }
    const dedupKey = tid ? `x:${tid}` : normUrl;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      ...clean,
      id: tid ? `x:${tid}` : clean.id,
    });
  }
  return out;
}

export function buildXaiXSearchBody({ model, handles, fromDate, toDate }) {
  const handleList = handles.map((h) => `@${h}`).join(", ");
  const prompt = [
    `Search ${handleList} on X between ${fromDate} and ${toDate} for official announcements, FP8 upgrade progress, technical updates, benchmarks, releases, security/bug-bounty awards, lockup disclosures, or partnerships about Pearl (PEARL / PRL, Pearl Research Labs).`,
    "Include all substantive posts found (skip only casual replies, memes, or giveaways).",
    "For each post, set source to \"X · @<author_handle>\" and url to https://x.com/<author_handle>/status/<tweet_id> using the exact author handle and numeric tweet ID from x_search results (never guess or fabricate an ID).",
    "Return ONLY strict JSON (no markdown):",
    '{"items":[{"category":"fp8"|"official"|"release"|"market","date":"YYYY-MM-DD","source":"X · @<author_handle>","url":"https://x.com/<author_handle>/status/<id>","title":{"zh":"简洁中文标题(<=40字)","en":"Concise English headline"},"summary":{"zh":"1-2句中文要点摘要","en":"1-2 sentence factual summary"}}]}',
    'Include up to 6 highest-signal posts, newest first. If genuinely no substantive posts exist, return {"items":[]}.',
  ].join("\n");

  return {
    model,
    input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
    tools: [
      {
        type: "x_search",
        allowed_x_handles: handles.slice(0, 20),
        from_date: fromDate,
        to_date: toDate,
        enable_image_understanding: false,
        enable_video_understanding: false,
      },
    ],
    max_output_tokens: 2500,
    store: false,
  };
}

function readJsonObj(v) {
  let o = null;
  try { o = JSON.parse(v); } catch {}
  return o && typeof o === "object" && !Array.isArray(o) ? o : null;
}

async function fetchText(url, maxBytes, accept = "*/*") {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept },
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return readCapped(res, maxBytes);
}

/// Every five minutes (minute % 5 === 4, offset from miners' % 5 === 3): refresh
/// GitHub releases, official pearlresearch.ai blog/case studies, EN/ZH media RSS (every 2h),
/// and X (@prlnet) via xAI x_search when XAI_API_KEY is configured (every 12h by default).
export async function refreshPearlNews(env, t = now(), { force = false } = {}) {
  if (!force && Math.floor(t / 60) % 5 !== 4) return;
  const [relRow, autoRow, xRow] = await Promise.all([
    env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_RELEASES_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_AUTO_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_X_KEY).first().catch(() => null),
  ]);
  const keptRel = readJsonObj(relRow?.v ?? "");
  const keptAuto = readJsonObj(autoRow?.v ?? "") ?? {};
  const keptX = readJsonObj(xRow?.v ?? "") ?? {};

  const customXHours = Number(env.XAI_EVERY_HOURS);
  const xEvery = Number.isFinite(customXHours) && customXHours >= 1 ? Math.floor(customXHours * 3600) : X_EVERY;

  const relDue = force || ((keptRel?.checked ?? 0) <= t - EVERY && (keptRel?.retry ?? 0) <= t);
  const autoDue = force || ((keptAuto.checked ?? 0) <= t - EVERY && (keptAuto.retry ?? 0) <= t);
  const xDue = Boolean(env.XAI_API_KEY) && (force || ((keptX.checked ?? 0) <= t - xEvery && (keptX.retry ?? 0) <= t));
  if (!relDue && !autoDue && !xDue) return;

  const writes = [];

  if (relDue) {
    let nextRel;
    try {
      const xml = await fetchText(`https://github.com/${PEARL_REPO}/releases.atom`, FEED_BODY, "application/atom+xml");
      nextRel = { releases: parsePearlReleases(xml), checked: t };
    } catch {
      nextRel = {
        releases: Array.isArray(keptRel?.releases) ? keptRel.releases : [],
        checked: keptRel?.checked ?? 0,
        retry: t + RETRY,
      };
    }
    writes.push(
      env.DB.prepare(
        "INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts"
      ).bind(NEWS_RELEASES_KEY, JSON.stringify(nextRel), t)
    );
  }

  if (autoDue) {
    const prevOfficial = Array.isArray(keptAuto.official) ? keptAuto.official : [];
    const prevEn = Array.isArray(keptAuto.en) ? keptAuto.en : [];
    const prevZh = Array.isArray(keptAuto.zh) ? keptAuto.zh : [];

    const [siteRes, enRes, zhRes] = await Promise.allSettled([
      fetchText("https://pearlresearch.ai/sitemap.xml", PAGE_BODY, "application/xml,text/xml"),
      fetchText(EN_NEWS_URL, FEED_BODY, "application/rss+xml,application/xml"),
      fetchText(ZH_NEWS_URL, FEED_BODY, "application/rss+xml,application/xml"),
    ]);

    let official = prevOfficial;
    if (siteRes.status === "fulfilled") {
      const byUrl = new Map(prevOfficial.map((x) => [x.url, x]));
      const sitemapEntries = parseSiteSitemap(siteRes.value);
      let fetchedPages = 0;
      const mergedOfficial = [];
      for (const entry of sitemapEntries) {
        const cached = byUrl.get(entry.url);
        if (cached && (cached.lastmod ?? cached.ts) === entry.ts) {
          mergedOfficial.push(cached);
          continue;
        }
        if (fetchedPages < MAX_SITE_NEW_PER_RUN) {
          fetchedPages++;
          try {
            const html = await fetchText(entry.url, PAGE_BODY, "text/html");
            const meta = parseHtmlMeta(html, entry.url);
            mergedOfficial.push({
              id: `site:${slugId(entry.url)}`,
              category: "official",
              // An article keeps the date it was first seen with; a later site build
              // must not bring it back to the top as new.
              date: cached?.date ?? entry.date,
              ts: cached?.ts ?? entry.ts,
              lastmod: entry.ts,
              title: { en: meta.title },
              summary: { en: meta.summary },
              source: "pearlresearch.ai",
              url: entry.url,
            });
          } catch {
            if (cached) mergedOfficial.push(cached);
          }
        } else if (cached) {
          mergedOfficial.push(cached);
        }
      }
      official = mergedOfficial;
    }

    const en = enRes.status === "fulfilled" ? parseGoogleNewsRss(enRes.value, "en") : prevEn;
    const zh = zhRes.status === "fulfilled" ? parseGoogleNewsRss(zhRes.value, "zh") : prevZh;
    const anyOk = siteRes.status === "fulfilled" || enRes.status === "fulfilled" || zhRes.status === "fulfilled";

    const nextAuto = anyOk
      ? { official, en, zh, checked: t }
      : { official, en, zh, checked: keptAuto.checked ?? 0, retry: t + RETRY };

    writes.push(
      env.DB.prepare(
        "INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts"
      ).bind(NEWS_AUTO_KEY, JSON.stringify(nextAuto), t)
    );
  }

  if (xDue) {
    const prevItems = Array.isArray(keptX.items) ? keptX.items : [];
    const lookbackDays = prevItems.length === 0 ? 30 : 3;
    const toDate = new Date(t * 1000).toISOString().slice(0, 10);
    const fromDate = new Date((t - lookbackDays * 86_400) * 1000).toISOString().slice(0, 10);
    const handles = typeof env.XAI_X_HANDLES === "string" && env.XAI_X_HANDLES.trim()
      ? env.XAI_X_HANDLES.split(",").map((s) => s.replace(/^@/, "").trim()).filter(Boolean)
      : DEFAULT_X_HANDLES;
    const model = (typeof env.XAI_MODEL === "string" && env.XAI_MODEL.trim()) || DEFAULT_XAI_MODEL;

    let nextX;
    try {
      const res = await fetch(XAI_RESPONSES_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.XAI_API_KEY}`,
          "user-agent": UA,
        },
        body: JSON.stringify(buildXaiXSearchBody({ model, handles, fromDate, toDate })),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.status !== 200) throw new Error(`xAI HTTP ${res.status}`);
      const fresh = parseXaiNewsResponse(await res.json(), t);
      const byKey = new Map();
      for (const item of prevItems) {
        if (item?.id || item?.url) byKey.set(item.id || item.url, item);
      }
      for (const item of fresh) {
        byKey.set(item.id || item.url, item);
      }
      const mergedX = [...byKey.values()]
        .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || String(b.date).localeCompare(String(a.date)))
        .slice(0, MAX_X_ITEMS);
      nextX = { items: mergedX, checked: t };
    } catch {
      nextX = { items: prevItems, checked: keptX.checked ?? 0, retry: t + X_RETRY };
    }
    writes.push(
      env.DB.prepare(
        "INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts"
      ).bind(NEWS_X_KEY, JSON.stringify(nextX), t)
    );
  }

  if (writes.length) {
    await env.DB.batch(writes);
  }
}

function releaseToItem(r) {
  const zhSummary = r.excerpt
    ? `官方仓库发布 ${r.tag}：${r.excerpt}`
    : `官方核心仓库 ${PEARL_REPO} 发布 ${r.tag} 版本更新。`;
  const enSummary = r.excerpt
    ? `${r.excerpt}`
    : `Official ${PEARL_REPO} repository published ${r.title}.`;
  return {
    id: `gh:${r.tag}`,
    category: "release",
    date: r.date,
    ts: r.ts,
    title: { zh: `Pearl 节点发布 ${r.title}`, en: `Pearl Node ${r.title}` },
    summary: { zh: zhSummary, en: enSummary },
    source: `GitHub · ${PEARL_REPO}`,
    url: r.url,
  };
}

const VALID_CATEGORIES = new Set(["fp8", "official", "release", "market"]);
const FP8_TOPIC_RE = /\b(fp8|pearl-gemm|pearl-vllm-miner|pip-3)\b/i;

function classifyNewsCategory(item) {
  if (!item || typeof item !== "object") return item;
  if (item.category === "fp8") return item;
  const text = [
    typeof item.title === "string" ? item.title : `${item.title?.zh ?? ""} ${item.title?.en ?? ""}`,
    typeof item.summary === "string" ? item.summary : `${item.summary?.zh ?? ""} ${item.summary?.en ?? ""}`,
  ].join(" ");
  if (FP8_TOPIC_RE.test(text)) return { ...item, category: "fp8" };
  return item;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[\w:.-]{1,96}$/;

function sanitizeLocalized(raw, maxLen) {
  if (typeof raw === "string") {
    const s = raw.trim().slice(0, maxLen);
    return s ? { zh: s, en: s } : null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const zh = typeof raw.zh === "string" ? raw.zh.trim().slice(0, maxLen) : "";
  const en = typeof raw.en === "string" ? raw.en.trim().slice(0, maxLen) : "";
  if (!zh && !en) return null;
  const out = {};
  if (zh) out.zh = zh;
  if (en) out.en = en;
  return out;
}

/// Validate and normalize one ingested news item (e.g. from tools/news-ingest.mjs via xAI Grok).
export function sanitizeIngestedItem(raw, t = now()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const url = safeHttpsUrl(raw.url);
  if (!url) return null;
  const date = typeof raw.date === "string" ? raw.date.trim() : "";
  if (!DATE_RE.test(date) || date < MIN_DATE) return null;
  const dateMs = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(dateMs) || dateMs > (t + 2 * 86400) * 1000) return null;

  const title = sanitizeLocalized(raw.title, 200);
  if (!title) return null;
  const combinedTitle = `${title.zh ?? ""} ${title.en ?? ""}`;
  if (SPAM_TITLE_RE.test(combinedTitle) || NOISE_TITLE_RE.test(combinedTitle)) return null;

  const summary = sanitizeLocalized(raw.summary, 420) ?? { zh: "", en: "" };
  const category = VALID_CATEGORIES.has(raw.category) ? raw.category : "market";
  const source = typeof raw.source === "string" && raw.source.trim()
    ? raw.source.trim().slice(0, 80)
    : "News";
  if (BLOCKED_SOURCES.has(source.toLowerCase())) return null;

  const rawTs = Number(raw.ts);
  const ts = Number.isFinite(rawTs) && rawTs >= Date.parse(`${MIN_DATE}T00:00:00Z`) / 1000 && rawTs <= t + 2 * 86400
    ? Math.floor(rawTs)
    : Math.floor(dateMs / 1000);

  const id = typeof raw.id === "string" && ID_RE.test(raw.id.trim())
    ? raw.id.trim()
    : `llm:${slugId(`${date}|${url}`)}`;

  const lang = raw.lang === "zh" || raw.lang === "en" ? raw.lang : undefined;
  const milestoneId = typeof raw.milestoneId === "string" && ID_RE.test(raw.milestoneId.trim())
    ? raw.milestoneId.trim()
    : undefined;

  return {
    id,
    ...(lang ? { lang } : {}),
    category,
    date,
    ts,
    ...(milestoneId ? { milestoneId } : {}),
    title,
    summary,
    source,
    url,
  };
}

/// POST /v1/ingest/news — bearer INGEST_TOKEN (same secret as /v1/ingest/safetrade).
/// Accepts { items: [...], mode?: "merge" | "replace" } and persists validated bilingual
/// news items (including X/@prlnet posts discovered via xAI Grok) into D1 kv.
export async function ingestPearlNews(env, body, t = now()) {
  if (!body || typeof body !== "object" || !Array.isArray(body.items)) {
    return json({ error: "bad items" }, 400);
  }
  const incoming = [];
  for (const raw of body.items.slice(0, 40)) {
    const clean = sanitizeIngestedItem(raw, t);
    if (clean) incoming.push(clean);
  }
  if (!incoming.length && body.mode !== "replace") {
    return json({ error: "no valid items" }, 400);
  }

  const prevRow = await env.DB.prepare("SELECT v FROM kv WHERE k=?").bind(NEWS_INGEST_KEY).first().catch(() => null);
  const prev = readJsonObj(prevRow?.v ?? "");
  const existing = body.mode === "replace" ? [] : (Array.isArray(prev?.items) ? prev.items : []);

  // Incoming items override older ingested copies with the same id or url.
  const byKey = new Map();
  for (const item of existing) {
    if (item?.url || item?.id) byKey.set(item.url || item.id, item);
  }
  for (const item of incoming) {
    byKey.set(item.url || item.id, item);
  }
  const merged = [...byKey.values()]
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || String(b.date).localeCompare(String(a.date)))
    .slice(0, MAX_ITEMS);

  await env.DB.prepare(
    "INSERT INTO kv (k,v,ts) VALUES (?,?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v,ts=excluded.ts"
  ).bind(NEWS_INGEST_KEY, JSON.stringify({ items: merged, updatedAt: t }), t).run();

  return json({ ok: true, accepted: incoming.length, total: merged.length });
}

/// Merge curated milestones/items with ingested news, Worker xAI X (@prlnet) news,
/// live GitHub releases, official site articles, and auto-discovered media news.
/// Earlier layers win on matching id, URL, tweet status ID, or title.
export function buildNewsPayload(curated, liveReleases, updatedAt, autoSources = null, ingestedItems = null, xItems = null) {
  const milestones = Array.isArray(curated?.milestones) ? curated.milestones : [];
  const byId = new Map();
  const seenUrls = new Set();
  const seenTweets = new Set();
  const seenTitles = new Set();

  const titleSig = (item) => {
    const t = typeof item?.title === "string"
      ? item.title
      : (item?.title?.zh || item?.title?.en || "");
    return normKey(t);
  };

  const addIfNew = (item, { allowSharedUrl = false } = {}) => {
    if (!item?.id || !item?.date) return;
    if (byId.has(item.id)) return;
    const normUrl = item.url ? normalizeUrlForMatch(item.url) : null;
    if (!allowSharedUrl && normUrl && seenUrls.has(normUrl)) return;
    const tid = normUrl ? tweetStatusId(normUrl) : null;
    if (!allowSharedUrl && tid && seenTweets.has(tid)) return;
    const sig = titleSig(item);
    if (sig && seenTitles.has(sig)) return;
    const classified = classifyNewsCategory(item);
    byId.set(classified.id, classified);
    if (normUrl) seenUrls.add(normUrl);
    if (tid) seenTweets.add(tid);
    if (sig) seenTitles.add(sig);
  };

  // 1. Curated items (highest priority; multiple curated milestones may point to the same official hub URL)
  for (const item of Array.isArray(curated?.items) ? curated.items : []) addIfNew(item, { allowSharedUrl: true });

  // 2. Externally ingested items (POST /v1/ingest/news)
  for (const item of Array.isArray(ingestedItems) ? ingestedItems : []) addIfNew(item);

  // 3. Worker-side xAI x_search bilingual items (X @prlnet)
  for (const item of Array.isArray(xItems) ? xItems : []) addIfNew(item);

  // 4. Live GitHub releases
  for (const r of Array.isArray(liveReleases) ? liveReleases : []) {
    if (!r?.tag || !r?.date) continue;
    addIfNew(releaseToItem(r));
  }

  // 5. Auto-discovered official site articles & EN/ZH media RSS fallback
  const autoList = [
    ...(Array.isArray(autoSources?.official) ? autoSources.official : []),
    ...(Array.isArray(autoSources?.en) ? autoSources.en : []),
    ...(Array.isArray(autoSources?.zh) ? autoSources.zh : []),
  ];
  for (const item of autoList) addIfNew(item);

  const items = [...byId.values()]
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || String(b.date).localeCompare(String(a.date)))
    .slice(0, MAX_ITEMS);
  return { updatedAt, milestones, items };
}

/// GET /v1/news → { updatedAt, milestones, items }
export async function pearlNews(env, ctx = null) {
  const [relRow, autoRow, xRow, ingRow, ovRow] = await Promise.all([
    env.DB.prepare("SELECT v, ts FROM kv WHERE k=?").bind(NEWS_RELEASES_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v, ts FROM kv WHERE k=?").bind(NEWS_AUTO_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v, ts FROM kv WHERE k=?").bind(NEWS_X_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v, ts FROM kv WHERE k=?").bind(NEWS_INGEST_KEY).first().catch(() => null),
    env.DB.prepare("SELECT v, ts FROM kv WHERE k=?").bind(NEWS_OVERRIDE_KEY).first().catch(() => null),
  ]);
  const keptRel = readJsonObj(relRow?.v ?? "");
  const keptAuto = readJsonObj(autoRow?.v ?? "");
  const keptX = readJsonObj(xRow?.v ?? "");
  const keptIng = readJsonObj(ingRow?.v ?? "");
  const override = readJsonObj(ovRow?.v ?? "");

  // Cold start: if auto news (or configured X news) has never been populated yet, warm in the background.
  if ((!keptAuto?.checked || (env.XAI_API_KEY && !keptX?.checked)) && ctx?.waitUntil) {
    ctx.waitUntil(refreshPearlNews(env, now(), { force: true }).catch(() => {}));
  }

  const curated = override ? {
    milestones: Array.isArray(override.milestones) ? override.milestones : baseNews.milestones,
    items: Array.isArray(override.items) ? override.items : baseNews.items,
  } : baseNews;
  const updatedAt = Math.max(
    Number(keptRel?.checked) || 0,
    Number(keptAuto?.checked) || 0,
    Number(keptX?.checked) || 0,
    Number(keptIng?.updatedAt) || 0,
    Number(ovRow?.ts) || 0
  ) || now();
  const payload = buildNewsPayload(
    curated,
    keptRel?.releases ?? [],
    updatedAt,
    keptAuto,
    keptIng?.items ?? [],
    keptX?.items ?? []
  );
  return json(payload, 200, { "cache-control": "public, max-age=300" });
}
