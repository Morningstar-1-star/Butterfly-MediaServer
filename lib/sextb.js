import axios from "axios";
import * as cheerio from "cheerio";
import { createCache } from "./cache.js";
import { isSafePublicUrl } from "./security.js";

const SEXT_BASE = "https://sextb.net";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const feedCache = createCache({ ttlMs: 5 * 60 * 1000, max: 120 });
const resolveCache = createCache({ ttlMs: 2 * 60 * 1000, max: 100 });

function xorDecryptBase64(encoded, key) {
  if (!encoded || !key) return "";
  try {
    const raw = Buffer.from(String(encoded).trim(), "base64");
    const keyBuf = Buffer.from(String(key), "utf8");
    if (!keyBuf.length) return "";
    const out = Buffer.alloc(raw.length);
    for (let i = 0; i < raw.length; i++) {
      out[i] = raw[i] ^ keyBuf[i % keyBuf.length];
    }
    return out.toString("utf8");
  } catch {
    return "";
  }
}

function mergeCookies(existing, setCookieHeaders) {
  const jar = new Map();
  if (existing) {
    for (const pair of existing.split(";")) {
      const idx = pair.indexOf("=");
      if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  const arr = Array.isArray(setCookieHeaders) ? setCookieHeaders : setCookieHeaders ? [setCookieHeaders] : [];
  for (const raw of arr) {
    const first = String(raw).split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) jar.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function parseGrid(html) {
  const $ = cheerio.load(html);
  const videos = [];
  const seen = new Set();

  $(".tray-item, .movie-card").each((_, el) => {
    const card = $(el);
    const link = card.find("a[href]").first();
    const rawHref = (link.attr("href") || "").trim();
    if (!rawHref || rawHref === "#" || seen.has(rawHref)) return;
    if (/^\/(tag|category|actress|actor|studio|director|genre)\//i.test(rawHref)) return;
    seen.add(rawHref);

    const url = rawHref.startsWith("http") ? rawHref : `${SEXT_BASE}${rawHref.startsWith("/") ? "" : "/"}${rawHref}`;
    const title = (
      card.find(".tray-item-title").text() ||
      link.attr("title") ||
      link.text()
    ).trim();
    if (!title) return;

    const img = card.find(".tray-item-thumbnail, img").first();
    let thumbnail = (img.attr("data-src") || img.attr("data-original") || img.attr("src") || "").trim();
    if (thumbnail.startsWith("//")) thumbnail = `https:${thumbnail}`;
    else if (thumbnail.startsWith("/")) thumbnail = `${SEXT_BASE}${thumbnail}`;

    const duration = (card.find(".tray-item-runtime, .tray-film-views, .duration").first().text() || "").trim();
    const code = (card.find(".tray-item-code").first().text() || "").trim();
    const quality = (card.find(".tray-item-quality").first().text() || "").trim();
    const id = rawHref.replace(/\/+$/, "").split("/").pop() || url;

    videos.push({ id, title, url, thumbnail, duration, code, quality });
  });

  return videos;
}

async function resolveF4Embed(embedUrl, pageUrl) {
  const resp = await axios.get(embedUrl, {
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: pageUrl,
      Origin: SEXT_BASE
    },
    timeout: 15000,
    maxRedirects: 5,
    validateStatus: () => true
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];

  const finalEmbedUrl = resp.request?.res?.responseUrl || embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const $ = cheerio.load(resp.data);
  const dataApi = $("[data-api]").attr("data-api") ||
    (resp.data.match(/data-api=["']([^"']+)["']/i)?.[1] ?? "");

  if (!dataApi) return [];

  const apiUrl = new URL(dataApi, finalOrigin);
  apiUrl.searchParams.set("ab", "0");
  apiUrl.searchParams.set("r", `${SEXT_BASE}/`);
  apiUrl.searchParams.set("s", "0");

  const apiResp = await axios.get(apiUrl.href, {
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin,
      Accept: "application/json, */*"
    },
    timeout: 15000,
    validateStatus: () => true
  });

  const data = apiResp.data;
  const src = data?.src || (data?.url ? new URL(data.url, finalOrigin).href : "");
  if (!src) return [];

  const isHls = String(data?.type || "").toLowerCase() === "hls" || /\.m3u8|playlist\.txt|\/index\.txt/i.test(src);
  return [{
    server: "F4",
    link: src,
    type: isHls ? "m3u8" : "mp4",
    quality: "1080p",
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin
    }
  }];
}

async function resolveStbturboEmbed(embedUrl, pageUrl) {
  const resp = await axios.get(embedUrl, {
    headers: { "User-Agent": BROWSER_UA, Referer: pageUrl },
    timeout: 15000,
    validateStatus: () => true
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const $ = cheerio.load(resp.data);
  let hash = ($("#video_player").attr("data-hash") || $("[data-hash]").attr("data-hash") || "").trim();
  if (!hash) {
    const m = resp.data.match(/https?:\/\/[^"'\s<>]+(?:\.m3u8|\.mp4)[^"'\s<>]*/i);
    if (m) hash = m[0];
  }
  if (!hash) return [];
  if (hash.startsWith("//")) hash = `https:${hash}`;
  const origin = new URL(embedUrl).origin;
  return [{
    server: "Stbturbo",
    link: hash,
    type: /\.mp4/i.test(hash) ? "mp4" : "m3u8",
    quality: "1080p",
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: embedUrl,
      Origin: origin
    }
  }];
}

export function registerSextb(app) {
  app.get("/sextb/feed", async (req, res) => {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const cacheKey = `feed:${page}`;
    const hit = feedCache.get(cacheKey);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    const targets = page === 1
      ? [`${SEXT_BASE}/`, `${SEXT_BASE}/uncensored/pg-1`]
      : [`${SEXT_BASE}/uncensored/pg-${page}`, `${SEXT_BASE}/censored/pg-${page}`];

    for (const url of targets) {
      try {
        const r = await axios.get(url, { headers: { "User-Agent": BROWSER_UA }, timeout: 15000, validateStatus: () => true });
        if (r.status === 200 && typeof r.data === "string") {
          const videos = parseGrid(r.data);
          if (videos.length) {
            const payload = { success: true, page, count: videos.length, videos };
            feedCache.set(cacheKey, payload);
            return res.json(payload);
          }
        }
      } catch {}
    }
    res.status(502).json({ success: false, page, count: 0, videos: [], error: "No feed items returned" });
  });

  app.get("/sextb/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    if (!q) return res.status(400).json({ success: false, error: "Missing q parameter" });

    const slug = encodeURIComponent(q.replace(/\s+/g, "-"));
    const cacheKey = `search:${slug}:${page}`;
    const hit = feedCache.get(cacheKey);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    try {
      const url = `${SEXT_BASE}/search/${slug}/pg-${page}`;
      const r = await axios.get(url, { headers: { "User-Agent": BROWSER_UA, Referer: `${SEXT_BASE}/` }, timeout: 15000, validateStatus: () => true });
      const videos = r.status === 200 && typeof r.data === "string" ? parseGrid(r.data) : [];
      const payload = { success: videos.length > 0, query: q, page, count: videos.length, videos };
      if (videos.length) feedCache.set(cacheKey, payload);
      res.status(videos.length ? 200 : 404).json(payload);
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.get("/sextb/resolve", async (req, res) => {
    const rawUrl = String(req.query.url || req.query.id || "").trim();
    if (!rawUrl) return res.status(400).json({ success: false, error: "Missing url or id parameter" });

    const targetUrl = rawUrl.startsWith("http")
      ? rawUrl
      : `${SEXT_BASE}/${rawUrl.replace(/^\/+/, "")}`;

    const hit = resolveCache.get(targetUrl);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    try {
      const pageResp = await axios.get(targetUrl, {
        headers: { "User-Agent": BROWSER_UA, Referer: `${SEXT_BASE}/` },
        timeout: 15000,
        validateStatus: () => true
      });
      if (pageResp.status >= 400 || typeof pageResp.data !== "string") {
        return res.status(502).json({ success: false, error: `HTTP ${pageResp.status} loading page` });
      }

      const html = pageResp.data;
      let cookies = mergeCookies("", pageResp.headers["set-cookie"]);
      const $ = cheerio.load(html);
      const title = ($("meta[property='og:title']").attr("content") || $("h1").first().text() || "").replace(/\s*-\s*SEXTB\s*$/i, "").trim();

      const filmId = html.match(/var\s+filmId\s*=\s*['"]?(\d+)/)?.[1] ||
        $(".btn-player").first().attr("data-source") || "";
      let currentPt = html.match(/window\.__pt\s*=\s*['"]([^'"]+)['"]/)?.[1] || "";
      let currentPk = html.match(/window\.__pk\s*=\s*['"]([^'"]+)['"]/)?.[1] || "";

      const buttons = [];
      $(".btn-player").each((_, el) => {
        const b = $(el);
        const ep = (b.attr("data-id") || "").trim();
        if (!ep || Number(ep) <= 0) return;
        buttons.push({
          episode: ep,
          filmId: (b.attr("data-source") || filmId || "").trim(),
          label: b.text().trim()
        });
      });

      // Prefer F4 first, skip VIP buttons last
      buttons.sort((a, b) => {
        const rank = l => /f4/i.test(l) ? 0 : /sw/i.test(l) ? 1 : /dd/i.test(l) ? 2 : /vip/i.test(l) ? 10 : 5;
        return rank(a.label) - rank(b.label);
      });

      const streams = [];
      const seen = new Set();

      for (const btn of buttons) {
        if (!btn.filmId) continue;
        try {
          const body = new URLSearchParams({
            episode: btn.episode,
            filmId: btn.filmId,
            ...(currentPt ? { pt: currentPt } : {})
          }).toString();

          const ajaxResp = await axios.post(`${SEXT_BASE}/ajax/player`, body, {
            headers: {
              "User-Agent": BROWSER_UA,
              Referer: targetUrl,
              Origin: SEXT_BASE,
              "X-Requested-With": "XMLHttpRequest",
              "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
              ...(cookies ? { Cookie: cookies } : {})
            },
            timeout: 15000,
            validateStatus: () => true
          });

          cookies = mergeCookies(cookies, ajaxResp.headers["set-cookie"]);
          if (ajaxResp.status !== 200 || !ajaxResp.data) continue;

          const data = ajaxResp.data;
          let iframeSnippet = "";
          if (typeof data === "object") {
            if (data.player_enc && currentPk) {
              iframeSnippet = xorDecryptBase64(data.player_enc, currentPk);
            } else {
              iframeSnippet = data.html || data.iframe || "";
            }
            if (data.next_pt) currentPt = data.next_pt;
            if (data.next_pk) currentPk = data.next_pk;
          } else {
            iframeSnippet = String(data);
          }

          const $$ = cheerio.load(iframeSnippet);
          let embedUrl = ($$("iframe").attr("src") || $$("iframe").attr("data-src") || "").trim();
          if (!embedUrl) continue;
          if (embedUrl.startsWith("//")) embedUrl = `https:${embedUrl}`;

          let extracted = [];
          if (/f4scdn|f4splay|f4stream/i.test(embedUrl)) {
            extracted = await resolveF4Embed(embedUrl, targetUrl);
          } else if (/stbturbo|streamtb/i.test(embedUrl)) {
            extracted = await resolveStbturboEmbed(embedUrl, targetUrl);
          }

          for (const st of extracted) {
            if (!seen.has(st.link)) {
              seen.add(st.link);
              const qKey = req.query.k ? `&k=${encodeURIComponent(String(req.query.k))}` : "";
              streams.push({
                ...st,
                proxyUrl: `/sextb/hls-proxy?url=${encodeURIComponent(st.link)}&ref=${encodeURIComponent(st.headers.Referer || "")}&orig=${encodeURIComponent(st.headers.Origin || "")}${qKey}`
              });
            }
          }
          if (streams.length) break;
        } catch {}
      }

      if (!streams.length) {
        return res.status(502).json({ success: false, title, error: "No playable Sextb stream resolved" });
      }
      const payload = { success: true, title, count: streams.length, streams };
      resolveCache.set(targetUrl, payload);
      res.json(payload);
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e) });
    }
  });

  app.get("/sextb/hls-proxy", async (req, res) => {
    const rawTarget = String(req.query.url || "").trim();
    const referer = String(req.query.ref || `${SEXT_BASE}/`).trim();
    const origin = String(req.query.orig || "").trim();
    if (!isSafePublicUrl(rawTarget)) {
      return res.status(400).json({ success: false, error: "Invalid or disallowed target URL" });
    }

    const headers = { "User-Agent": BROWSER_UA };
    if (referer) headers.Referer = referer;
    if (origin) headers.Origin = origin;

    try {
      const r = await axios.get(rawTarget, {
        headers,
        responseType: "arraybuffer",
        timeout: 20000,
        validateStatus: () => true
      });
      if (r.status >= 400) {
        return res.status(r.status).send(`Upstream HTTP ${r.status}`);
      }

      const contentType = String(r.headers["content-type"] || "");
      const bodyStr = Buffer.from(r.data).toString("utf8");
      const isPlaylist =
        /mpegurl/i.test(contentType) ||
        /\.m3u8|playlist\.txt|index\.txt/i.test(rawTarget) ||
        bodyStr.trimStart().startsWith("#EXTM3U");

      if (isPlaylist && bodyStr.includes("#EXT")) {
        const base = rawTarget;
        const qKey = req.query.k ? `&k=${encodeURIComponent(String(req.query.k))}` : "";
        const rewritten = bodyStr
          .split(/\r?\n/)
          .map((line) => {
            const trimmed = line.trim();
            if (!trimmed) return line;
            if (trimmed.startsWith("#")) {
              return line.replace(/URI="([^"]+)"/g, (_, u) => {
                try {
                  const abs = new URL(u, base).href;
                  return `URI="/sextb/hls-proxy?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(referer)}&orig=${encodeURIComponent(origin)}${qKey}"`;
                } catch {
                  return `URI="${u}"`;
                }
              });
            }
            try {
              const abs = new URL(trimmed, base).href;
              return `/sextb/hls-proxy?url=${encodeURIComponent(abs)}&ref=${encodeURIComponent(referer)}&orig=${encodeURIComponent(origin)}${qKey}`;
            } catch {
              return line;
            }
          })
          .join("\n");
        res.set("Content-Type", "application/vnd.apple.mpegurl");
        return res.send(rewritten);
      }

      if (contentType) res.set("Content-Type", contentType);
      res.send(Buffer.from(r.data));
    } catch (e) {
      res.status(502).json({ success: false, error: e?.message || String(e) });
    }
  });
}
