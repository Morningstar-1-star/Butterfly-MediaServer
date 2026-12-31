import axios from "axios";
import * as cheerio from "cheerio";
import { createCache } from "./cache.js";

const BASE = "https://hstream.moe";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const feedCache = createCache({ ttlMs: 5 * 60 * 1000, max: 100 });

async function fetchListing(url) {
  const res = await axios.get(url, {
    headers: { "User-Agent": UA, Referer: `${BASE}/`, Accept: "text/html,*/*" },
    timeout: 15000,
    validateStatus: () => true,
  });
  if (res.status >= 400 || typeof res.data !== "string") return [];
  const $ = cheerio.load(res.data);
  const seen = new Set();
  const items = [];
  $("a[href*='/hentai/']").each((_, el) => {
    const a = $(el);
    const href = String(a.attr("href") || "").trim();
    if (!href) return;
    const fullUrl = href.startsWith("http") ? href : `${BASE}${href.startsWith("/") ? "" : "/"}${href}`;
    const slug = fullUrl.split("/hentai/")[1]?.split("?")[0]?.replace(/^\/+|\/+$/g, "");
    if (!slug || seen.has(slug)) return;
    seen.add(slug);
    const img = a.find("img").first();
    let thumb = String(img.attr("src") || img.attr("data-src") || "").trim();
    if (thumb.startsWith("//")) thumb = `https:${thumb}`;
    else if (thumb.startsWith("/")) thumb = `${BASE}${thumb}`;
    const title = String(img.attr("alt") || a.attr("title") || slug.replace(/-/g, " ")).trim();
    items.push({ id: slug, title, url: fullUrl, thumbnail: thumb || null, source: "hstream" });
  });
  return items;
}

export function registerHstream(app) {
  app.get("/hstream/feed", async (req, res) => {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const key = `feed:${page}`;
    const hit = feedCache.get(key);
    if (hit) return res.set("X-Cache", "HIT").json(hit);
    try {
      const items = await fetchListing(`${BASE}/search?order=recently-uploaded&page=${page}`);
      const payload = { success: items.length > 0, page, count: items.length, items };
      if (items.length) feedCache.set(key, payload);
      res.status(items.length ? 200 : 502).json(payload);
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e), items: [] });
    }
  });

  app.get("/hstream/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    if (!q) return res.status(400).json({ success: false, error: "Missing q", items: [] });
    const key = `search:${q.toLowerCase()}:${page}`;
    const hit = feedCache.get(key);
    if (hit) return res.set("X-Cache", "HIT").json(hit);
    try {
      const items = await fetchListing(`${BASE}/search?search=${encodeURIComponent(q)}&page=${page}`);
      const payload = { success: true, query: q, page, count: items.length, items };
      if (items.length) feedCache.set(key, payload);
      res.json(payload);
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e), items: [] });
    }
  });

  app.get("/hstream/resolve", async (req, res) => {
    const raw = String(req.query.slug || req.query.url || "").trim();
    const slug = raw.includes("/hentai/") ? raw.split("/hentai/")[1].split("?")[0].replace(/^\/+|\/+$/g, "") : raw.replace(/^\/+|\/+$/g, "");
    if (!slug) return res.status(400).json({ success: false, error: "Missing slug or url", streams: [] });
    const epUrl = `${BASE}/hentai/${slug}`;
    try {
      const page = await axios.get(epUrl, {
        headers: { "User-Agent": UA, Referer: `${BASE}/` },
        timeout: 15000,
        validateStatus: () => true,
      });
      if (page.status >= 400 || typeof page.data !== "string") {
        return res.status(502).json({ success: false, error: `Upstream HTTP ${page.status}`, streams: [] });
      }
      const $ = cheerio.load(page.data);
      const csrf = $("meta[name='csrf-token']").attr("content") || "";
      const epId = $("#e_id").attr("value") || page.data.match(/e_id["']?\s*[:=]\s*["']?(\d+)/)?.[1] || "";
      const cookie = (Array.isArray(page.headers["set-cookie"]) ? page.headers["set-cookie"] : [])
        .map(c => c.split(";")[0]).join("; ");
      if (!csrf || !epId) {
        return res.status(502).json({ success: false, error: "Missing CSRF or episode_id", streams: [] });
      }
      const api = await axios.post(
        `${BASE}/player/api`,
        { episode_id: Number(epId) || epId },
        {
          headers: {
            "User-Agent": UA,
            "Content-Type": "application/json",
            Accept: "application/json, */*",
            Origin: BASE,
            Referer: epUrl,
            "X-CSRF-TOKEN": csrf,
            "X-Requested-With": "XMLHttpRequest",
            ...(cookie ? { Cookie: cookie } : {}),
          },
          timeout: 15000,
        },
      );
      const data = api.data || {};
      const domains = [...(data.stream_domains || []), ...(data.asia_stream_domains || [])]
        .map(d => String(d).replace(/\/+$/, "")).filter(Boolean);
      const streamPath = String(data.stream_url || "").trim();
      if (!domains.length || !streamPath) {
        return res.status(502).json({ success: false, error: "No stream domains returned", streams: [] });
      }
      const headers = { "User-Agent": UA, Referer: `${BASE}/`, Origin: BASE };
      const primary = domains[0];
      const streams = [
        { server: "Hstream", url: `${primary}/${streamPath}/x264.1080p.mp4`, quality: "1080p", type: "mp4", headers },
        { server: "Hstream", url: `${primary}/${streamPath}/x264.720p.mp4`, quality: "720p", type: "mp4", headers },
        { server: "Hstream DASH", url: `${primary}/${streamPath}/720/manifest.mpd`, quality: "DASH", type: "mpd", headers },
      ];
      res.json({ success: true, title: data.title || slug, streams });
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e), streams: [] });
    }
  });
}
