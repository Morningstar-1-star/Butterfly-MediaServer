import axios from "axios";
import * as cheerio from "cheerio";
import { createCache } from "./cache.js";
import { isSafePublicUrl } from "./security.js";

const SEXT_BASE = "https://sextb.net";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const BROWSER_HEADERS = {
  "User-Agent": BROWSER_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Ch-Ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  "Sec-Ch-Ua-Mobile": "?0",
  "Sec-Ch-Ua-Platform": '"Windows"'
};

const feedCache = createCache({ ttlMs: 5 * 60 * 1000, max: 120 });
// Player URLs may be signed and short-lived; keep resolver results briefly only.
const resolveCache = createCache({ ttlMs: 30 * 1000, max: 100 });

async function fetchWithOptionalWorker(url, options = {}) {
  const res = await axios({ url, ...options, validateStatus: () => true });
  if (res.status < 400) return res;

  // If Cloudflare blocks Render's datacenter IP (403/503) and SEXT_PROXY_URL is configured, retry via Worker.
  const workerBase = (process.env.SEXT_PROXY_URL || "").trim().replace(/\/+$/, "");
  const workerKey = (process.env.SEXT_PROXY_KEY || process.env.OLA_PROXY_KEY || "").trim();
  if (workerBase && (res.status === 403 || res.status === 503) && (!options.method || options.method.toUpperCase() === "GET")) {
    try {
      const proxiedHeaders = { ...(options.headers || {}) };
      if (workerKey) proxiedHeaders["x-proxy-key"] = workerKey;
      const proxied = await axios.get(`${workerBase}/?url=${encodeURIComponent(url)}`, {
        headers: proxiedHeaders,
        timeout: options.timeout || 15000,
        validateStatus: () => true
      });
      if (proxied.status < 400) return proxied;
    } catch {}
  }
  return res;
}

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

  $(".tray-item, .movie-card, .item, article").each((_, el) => {
    const card = $(el);
    const link = card.find("a[href]").first();
    const rawHref = (link.attr("href") || "").trim();
    if (!rawHref || rawHref === "#" || seen.has(rawHref)) return;
    if (/^\/(tag|category|actress|actor|studio|director|genre|tv)\b/i.test(rawHref)) return;
    seen.add(rawHref);

    const url = rawHref.startsWith("http") ? rawHref : `${SEXT_BASE}${rawHref.startsWith("/") ? "" : "/"}${rawHref}`;
    const img = card.find(".tray-item-thumbnail, img").first();
    const title = (
      card.find(".tray-item-title, .title, h3, h4").first().text() ||
      link.attr("title") ||
      img.attr("alt") ||
      link.text()
    ).trim();
    if (!title) return;

    let thumbnail = (img.attr("data-src") || img.attr("src") || img.attr("data-original") || img.attr("data-webp") || "").trim();
    if (thumbnail.startsWith("//")) thumbnail = `https:${thumbnail}`;
    else if (thumbnail.startsWith("/")) thumbnail = `${SEXT_BASE}${thumbnail}`;

    const duration = (card.find(".tray-item-runtime, .duration, .time").first().text() || "HD").trim();
    const code = (card.find(".tray-item-code").first().text() || "").trim();
    const quality = (card.find(".tray-item-quality").first().text() || "").trim();
    const id = rawHref.replace(/\/+$/, "").split("/").pop() || url;

    videos.push({ id, title, url, thumbnail, duration, code, quality });
  });

  return videos;
}

async function resolveF4Embed(embedUrl, pageUrl, timeoutMs = 7500) {
  const resp = await fetchWithOptionalWorker(embedUrl, {
    headers: {
      ...BROWSER_HEADERS,
      Referer: pageUrl,
      Origin: SEXT_BASE
    },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];

  const workerBase = (process.env.SEXT_PROXY_URL || "").trim().replace(/\/+$/, "");
  const rawFinal = resp.request?.res?.responseUrl || "";
  const finalEmbedUrl = (rawFinal && (!workerBase || !rawFinal.startsWith(workerBase))) ? rawFinal : embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const $ = cheerio.load(resp.data);
  const dataApi = $("[data-api]").attr("data-api") ||
    (resp.data.match(/data-api=["']([^"']+)["']/i)?.[1] ?? "");

  if (!dataApi) return [];

  const apiUrl = new URL(dataApi, finalOrigin);
  apiUrl.searchParams.set("ab", "0");
  apiUrl.searchParams.set("r", `${SEXT_BASE}/`);
  apiUrl.searchParams.set("s", "0");

  const apiResp = await fetchWithOptionalWorker(apiUrl.href, {
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin,
      Accept: "application/json, */*"
    },
    timeout: timeoutMs
  });

  const data = apiResp.data;
  const src = data?.src || (data?.url ? new URL(data.url, finalOrigin).href : "");
  if (!src) return [];

  const isHls = String(data?.type || "").toLowerCase() === "hls" || /\.m3u8|playlist\.txt|\/index\.txt/i.test(src);
  return [{
    server: "F4",
    link: src,
    type: isHls ? "m3u8" : "mp4",
    quality: [data?.quality, data?.label, data?.resolution].find(v => typeof v === "string" && v.trim()) || "Auto",
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin
    }
  }];
}

async function resolveStbturboEmbed(embedUrl, pageUrl, timeoutMs = 7500) {
  const resp = await fetchWithOptionalWorker(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const workerBase = (process.env.SEXT_PROXY_URL || "").trim().replace(/\/+$/, "");
  const rawFinal = resp.request?.res?.responseUrl || "";
  const finalEmbedUrl = (rawFinal && (!workerBase || !rawFinal.startsWith(workerBase))) ? rawFinal : embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const $ = cheerio.load(resp.data);
  let hash = (
    $("#video_player").attr("data-hash") ||
    $("[data-hash]").attr("data-hash") ||
    $("#video_player").attr("data-src") ||
    $("video source[src]").attr("src") ||
    ""
  ).trim();
  if (!hash) {
    const m = resp.data.match(/https?:\/\/[^"'\s<>]+(?:\.m3u8|\.mp4)[^"'\s<>]*/i);
    if (m) hash = m[0];
  }
  if (!hash) return [];
  if (hash.startsWith("//")) hash = `https:${hash}`;
  return [{
    server: "Stbturbo",
    link: hash,
    type: /\.mp4/i.test(hash) ? "mp4" : "m3u8",
    quality: "Auto",
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin
    }
  }];
}

function normalizePublicMediaUrl(raw, baseUrl) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const url = new URL(raw.trim(), baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || !isSafePublicUrl(url.href)) return "";
    return url.href;
  } catch {
    return "";
  }
}

function publicStreamType(url, declaredType = "") {
  const type = String(declaredType || "").toLowerCase();
  if (type.includes("mpegurl") || type.includes("hls") ||
      /\.m3u8(?:$|[?#])|playlist\.txt(?:$|[?#])|\/index\.txt(?:$|[?#])/i.test(url)) return "m3u8";
  if (type.includes("mp4") || /\.mp4(?:$|[?#])/i.test(url)) return "mp4";
  return "";
}

function qualityLabelFromText(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("2160") || text.includes("4k")) return "4K";
  if (text.includes("1440")) return "1440p";
  if (text.includes("1080")) return "1080p";
  if (text.includes("720")) return "720p";
  if (text.includes("480")) return "480p";
  if (text.includes("360")) return "360p";
  return "Auto";
}

function parseDurationSeconds(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const parts = text.split(":").map(v => Number(v));
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    const n = parts[0] * 3600 + parts[1] * 60 + parts[2];
    return n > 0 ? n : null;
  }
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    const n = parts[0] * 60 + parts[1];
    return n > 0 ? n : null;
  }
  const h = Number(text.match(/(\d+)\s*h(?:ours?)?/i)?.[1] || 0);
  const m = Number(text.match(/(\d+)\s*m(?:in(?:utes?)?)?/i)?.[1] || 0);
  const s = Number(text.match(/(\d+)\s*s(?:ec(?:onds?)?)?/i)?.[1] || 0);
  const total = h * 3600 + m * 60 + s;
  return total > 0 ? total : null;
}

function getPageDurationSeconds($) {
  const meta = parseDurationSeconds($("meta[property='og:video:duration']").attr("content"));
  if (meta) return meta;
  const text = $(".tray-item-runtime, .duration, span[class*='duration']").first().text();
  return parseDurationSeconds(text);
}

async function probeHlsManifest(url, headers = {}) {
  const fetchText = async target => {
    try {
      const resp = await axios.get(target, {
        headers: { ...BROWSER_HEADERS, ...headers },
        timeout: 3000,
        responseType: "text",
        maxContentLength: 2 * 1024 * 1024,
        validateStatus: () => true
      });
      if (resp.status >= 400) return { invalid: true };
      const body = typeof resp.data === "string" ? resp.data : String(resp.data || "");
      if (!body.trimStart().startsWith("#EXTM3U")) return { invalid: true };
      return { body, finalUrl: resp.request?.res?.responseUrl || target };
    } catch {
      return { unknown: true };
    }
  };

  let result = await fetchText(url);
  if (result.invalid) return { invalid: true, durationSec: null };
  if (result.unknown || !result.body) return { invalid: false, durationSec: null };

  let body = result.body;
  if (body.includes("#EXT-X-STREAM-INF")) {
    const lines = body.split(/\r?\n/);
    let variant = "";
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes("#EXT-X-STREAM-INF")) {
        variant = lines.slice(i + 1).map(line => line.trim()).find(line => line && !line.startsWith("#")) || "";
        if (variant) break;
      }
    }
    if (!variant) return { invalid: false, durationSec: null };
    let childUrl;
    try { childUrl = new URL(variant, result.finalUrl || url).href; }
    catch { return { invalid: true, durationSec: null }; }
    result = await fetchText(childUrl);
    if (result.invalid) return { invalid: true, durationSec: null };
    if (result.unknown || !result.body) return { invalid: false, durationSec: null };
    body = result.body;
  }

  // A non-ENDLIST playlist may be a rolling live window, not the full VOD runtime.
  if (!body.includes("#EXT-X-ENDLIST")) return { invalid: false, durationSec: null };
  let total = 0;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("#EXTINF:")) continue;
    const sec = Number(line.slice(8).split(",")[0]);
    if (Number.isFinite(sec) && sec > 0) total += sec;
  }
  return { invalid: false, durationSec: total > 0 ? Math.round(total) : null };
}

/**
 * Resolve only openly exposed HTML5/JW-style media declarations from a selected player embed.
 * This deliberately does not decode DRM, access paid/VIP sources, or work around login/CAPTCHA gates.
 */
async function resolvePublicPlayerEmbed(embedUrl, pageUrl, serverLabel, timeoutMs = 7500) {
  const directUrl = normalizePublicMediaUrl(embedUrl, pageUrl);
  const directType = directUrl ? publicStreamType(directUrl) : "";
  if (directType) {
    return [{
      server: serverLabel,
      link: directUrl,
      type: directType,
      quality: "Auto",
      headers: { "User-Agent": BROWSER_UA, Referer: pageUrl, Origin: new URL(embedUrl).origin }
    }];
  }

  const resp = await axios.get(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5,
    validateStatus: () => true
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];

  const finalEmbedUrl = resp.request?.res?.responseUrl || embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const $ = cheerio.load(resp.data);
  const candidates = [];

  $("video[src], video source[src], source[src]").each((_, el) => {
    candidates.push({ raw: $(el).attr("src"), label: $(el).attr("label") || $(el).attr("title") || "" });
  });

  const scriptText = resp.data.replaceAll("\\/", "/");
  const filePattern = /(?:file|src)\s*[:=]\s*["']([^"']+)["']/gi;
  let match;
  while ((match = filePattern.exec(scriptText)) !== null) {
    const context = scriptText.slice(Math.max(0, match.index - 120), match.index + match[0].length + 160);
    const label = context.match(/(?:label|quality|resolution)\s*[:=]\s*["']([^"']+)["']/i)?.[1] || "";
    candidates.push({ raw: match[1], label });
  }

  const out = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const link = normalizePublicMediaUrl(candidate.raw, finalEmbedUrl);
    if (!link || seen.has(link)) continue;
    const type = publicStreamType(link);
    if (!type) continue;
    seen.add(link);
    out.push({
      server: serverLabel,
      link,
      type,
      quality: qualityLabelFromText(candidate.label),
      headers: { "User-Agent": BROWSER_UA, Referer: finalEmbedUrl, Origin: finalOrigin }
    });
  }
  return out;
}

function buildPublicProxyUrl(req, streamUrl, referer, origin) {
  const host = req.get("host");
  const prefix = host ? `${req.protocol}://${host}` : "";
  const appKey = req.query.k || req.get("x-app-key") || "";
  const qKey = appKey ? `&k=${encodeURIComponent(String(appKey))}` : "";
  return `${prefix}/sextb/hls-proxy?url=${encodeURIComponent(streamUrl)}&ref=${encodeURIComponent(referer || "")}&orig=${encodeURIComponent(origin || "")}${qKey}`;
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

    let lastStatus = 502;
    for (const url of targets) {
      try {
        const r = await fetchWithOptionalWorker(url, {
          headers: { ...BROWSER_HEADERS, Referer: `${SEXT_BASE}/` },
          timeout: 15000
        });
        lastStatus = r.status;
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
    res.status(502).json({ success: false, page, count: 0, videos: [], upstreamStatus: lastStatus, error: `No feed items returned (upstream HTTP ${lastStatus})` });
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
      const r = await fetchWithOptionalWorker(url, {
        headers: { ...BROWSER_HEADERS, Referer: `${SEXT_BASE}/` },
        timeout: 15000
      });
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
      const pageResp = await fetchWithOptionalWorker(targetUrl, {
        headers: { ...BROWSER_HEADERS, Referer: `${SEXT_BASE}/` },
        timeout: 8000
      });
      if (pageResp.status >= 400 || typeof pageResp.data !== "string") {
        return res.status(502).json({ success: false, error: `HTTP ${pageResp.status} loading page` });
      }

      const html = pageResp.data;
      let cookies = mergeCookies("", pageResp.headers["set-cookie"]);
      const $ = cheerio.load(html);
      const title = ($("meta[property='og:title']").attr("content") || $("h1").first().text() || "").replace(/\s*-\s*SEXTB\s*$/i, "").trim();
      const pageDurationSec = getPageDurationSeconds($);
      const resolutionDeadline = Date.now() + 18000;

      const filmId = html.match(/(?:var\s+)?filmId\s*=\s*['"]?(\d+)/)?.[1] ||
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

      if (!buttons.length && filmId && !$(".btn-player").length) {
        buttons.push({ episode: "0", filmId, label: "Default" });
      }

      // Prefer alternate free hosts before F4, which can expose a short preview on some titles.
      buttons.sort((a, b) => {
        const rank = l => /\b(?:st|stb|streamtape|streamtb)\b/i.test(l) ? 0 :
          /\b(?:sw|streamwish|wish)\b/i.test(l) ? 1 :
          /\bdd\b/i.test(l) ? 2 :
          /\b(?:fl|flaswish)\b/i.test(l) ? 3 :
          /\bf4\b/i.test(l) ? 4 : /vip/i.test(l) ? 10 : 5;
        return rank(a.label) - rank(b.label);
      });
      // Never attempt paid/VIP or explicitly labelled trailer/preview buttons.
      const freeFeatureButtons = buttons.filter(b =>
        !/vip|trailer|preview|sample/i.test(b.label)
      );
      const candidateButtons = freeFeatureButtons.slice(0, 4);

      const streams = [];
      const seen = new Set();

      for (const btn of candidateButtons) {
        if (!btn.filmId || Date.now() >= resolutionDeadline) break;
        const attemptTimeout = Math.max(1500, Math.min(5500, resolutionDeadline - Date.now()));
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
            timeout: attemptTimeout,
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
            extracted = await resolveF4Embed(embedUrl, targetUrl, attemptTimeout);
          } else if (/stbturbo|streamtb/i.test(embedUrl)) {
            extracted = await resolveStbturboEmbed(embedUrl, targetUrl, attemptTimeout);
          } else if (/audinifer|vidhide|streamhg/i.test(embedUrl)) {
            extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, "VidHide/StreamHG", attemptTimeout);
          } else if (/flaswish/i.test(embedUrl)) {
            extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, "Flaswish", attemptTimeout);
          } else if (/streamwish|wishembed|awish|dwish|cdnwish|sfastwish/i.test(embedUrl)) {
            extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, "StreamWish", attemptTimeout);
          } else if (/\.m3u8(?:$|[?#])|\.mp4(?:$|[?#])/i.test(embedUrl)) {
            extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, "Direct", attemptTimeout);
          }

          for (const st of extracted) {
            if (!seen.has(st.link)) {
              seen.add(st.link);
              streams.push({
                ...st,
                proxyUrl: buildPublicProxyUrl(req, st.link, st.headers.Referer, st.headers.Origin)
              });
            }
          }
          // Continue through all candidate free hosts within the bounded resolution deadline.
        } catch {}
      }

      // Validate HLS manifests and exclude obvious short preview playlists when page runtime is known.
      const probedStreams = await Promise.all(streams.map(async stream => {
        if (stream.type !== "m3u8") return stream;
        const probe = await probeHlsManifest(stream.link, stream.headers || {});
        if (probe.invalid) return null;
        return { ...stream, durationSec: probe.durationSec };
      }));
      const validStreams = probedStreams.filter(Boolean);
      const fullLengthStreams = pageDurationSec && pageDurationSec >= 1200
        ? validStreams.filter(stream => !stream.durationSec || stream.durationSec >= pageDurationSec * 0.55)
        : validStreams;
      fullLengthStreams.sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0));

      // Never scrape arbitrary media URLs from the detail page: preview/trailer assets
      // may appear before the selected player and must not be treated as the main stream.

      if (!fullLengthStreams.length) {
        return res.status(502).json({ success: false, title, durationSec: pageDurationSec, error: "No verified full-length stream resolved" });
      }
      const payload = { success: true, title, durationSec: pageDurationSec, count: fullLengthStreams.length, streams: fullLengthStreams };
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
    if (req.headers.range) headers.Range = String(req.headers.range);

    function rewriteM3u8Text(bodyStr, base) {
      return bodyStr
        .split(/\r?\n/)
        .map((line) => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.startsWith("#")) {
            return line.replace(/URI="([^"]+)"/g, (_, u) => {
              try {
                const abs = new URL(u, base).href;
                return `URI="${buildPublicProxyUrl(req, abs, referer, origin)}"`;
              } catch {
                return `URI="${u}"`;
              }
            });
          }
          try {
            const abs = new URL(trimmed, base).href;
            return buildPublicProxyUrl(req, abs, referer, origin);
          } catch {
            return line;
          }
        })
        .join("\n");
    }

    const mightBePlaylist = /\.m3u8|playlist\.txt|\/index\.txt/i.test(rawTarget);

    try {
      if (mightBePlaylist) {
        const r = await axios.get(rawTarget, {
          headers,
          responseType: "arraybuffer",
          timeout: 20000,
          validateStatus: () => true
        });
        if (r.status >= 400) {
          return res.status(r.status).send(`Upstream HTTP ${r.status}`);
        }
        const bodyStr = Buffer.from(r.data).toString("utf8");
        if (bodyStr.includes("#EXT")) {
          const base = r.request?.res?.responseUrl || rawTarget;
          res.set("Content-Type", "application/vnd.apple.mpegurl");
          res.set("Cache-Control", "no-store");
          return res.send(rewriteM3u8Text(bodyStr, base));
        }
        const ct = String(r.headers["content-type"] || "");
        if (ct) res.set("Content-Type", ct);
        return res.status(r.status).send(Buffer.from(r.data));
      }

      // Stream video chunks / MP4 directly without buffering full files into Render RAM
      const upstream = await axios.get(rawTarget, {
        headers,
        responseType: "stream",
        timeout: 25000,
        validateStatus: () => true
      });
      if (upstream.status >= 400) {
        upstream.data?.destroy?.();
        return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`);
      }
      const respCt = String(upstream.headers["content-type"] || "");
      if (/mpegurl/i.test(respCt)) {
        const chunks = [];
        let total = 0;
        for await (const chunk of upstream.data) {
          total += chunk.length;
          if (total > 2 * 1024 * 1024) {
            upstream.data?.destroy?.();
            return res.status(502).send("Playlist too large");
          }
          chunks.push(chunk);
        }
        const bodyStr = Buffer.concat(chunks).toString("utf8");
        if (bodyStr.includes("#EXT")) {
          const base = upstream.request?.res?.responseUrl || rawTarget;
          res.set("Content-Type", "application/vnd.apple.mpegurl");
          res.set("Cache-Control", "no-store");
          return res.send(rewriteM3u8Text(bodyStr, base));
        }
        res.set("Content-Type", respCt);
        return res.status(upstream.status).send(bodyStr);
      }
      ["content-type", "content-length", "content-range", "accept-ranges"].forEach((h) => {
        if (upstream.headers[h]) res.set(h, upstream.headers[h]);
      });
      res.status(upstream.status);
      upstream.data.on("error", () => { if (!res.headersSent) res.status(502); res.end(); });
      upstream.data.pipe(res);
    } catch (e) {
      if (!res.headersSent) {
        res.status(502).json({ success: false, error: e?.message || String(e) });
      }
    }
  });
}
