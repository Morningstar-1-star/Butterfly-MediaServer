import axios from "axios";
import * as cheerio from "cheerio";
import { createCache } from "./cache.js";
import { isSafePublicUrl } from "./security.js";
import {
  classifyEmbedHost,
  extractPackedBlocks,
  extractSourcesFromPlayerText,
  extractStreamTapePath,
  isFreeFeatureButtonLabel,
  normalizePublicMediaUrl,
  normalizeVidHideEmbedUrl,
  parseDurationSeconds,
  parseMasterPlaylistQuality,
  publicStreamType,
  qualityLabelFromText,
  rankSextbButton,
  sanitizeUrlForLog
} from "./sextb-helpers.js";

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
  if (!isSafePublicUrl(apiUrl.href)) return [];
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
  const rawSrc = (typeof data?.src === "string" && data.src.trim()) ||
    (typeof data?.url === "string" && data.url.trim()) || "";
  const src = normalizePublicMediaUrl(rawSrc, finalOrigin, isSafePublicUrl);
  if (!src) return [];

  const type = publicStreamType(src, data?.type);
  if (!type) return [];
  const rawQuality = [data?.quality, data?.label, data?.resolution].find(v => typeof v === "string" && v.trim()) || "";
  return [{
    server: "F4",
    link: src,
    type,
    quality: qualityLabelFromText(rawQuality),
    headers: {
      "User-Agent": BROWSER_UA,
      Referer: finalEmbedUrl,
      Origin: finalOrigin
    }
  }];
}

async function resolveStbturboEmbed(embedUrl, pageUrl, timeoutMs = 7500) {
  let resp = await fetchWithOptionalWorker(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const workerBase = (process.env.SEXT_PROXY_URL || "").trim().replace(/\/+$/, "");
  const getFinal = r => {
    const rawFinal = r?.request?.res?.responseUrl || "";
    return (rawFinal && (!workerBase || !rawFinal.startsWith(workerBase))) ? rawFinal : embedUrl;
  };
  let finalEmbedUrl = getFinal(resp);
  let html = resp.data;

  // Handle JS challenge redirect: window.location.replace('...')
  const redirMatch = html.match(/window\.location\.replace\(\s*['"]([^'"]+)['"]\s*\)/i);
  if (redirMatch?.[1]) {
    const redirUrl = normalizePublicMediaUrl(redirMatch[1], finalEmbedUrl, isSafePublicUrl);
    if (redirUrl) {
      const redirResp = await fetchWithOptionalWorker(redirUrl, {
        headers: { ...BROWSER_HEADERS, Referer: finalEmbedUrl },
        timeout: Math.max(1500, Math.floor(timeoutMs * 0.6)),
        maxRedirects: 5
      });
      if (redirResp.status < 400 && typeof redirResp.data === "string") {
        html = redirResp.data;
        finalEmbedUrl = getFinal(redirResp);
      }
    }
  }

  const finalOrigin = new URL(finalEmbedUrl).origin;
  const $ = cheerio.load(html);
  const rawHash = (
    $("#video_player").attr("data-hash") ||
    $("[data-hash]").attr("data-hash") ||
    $("#video_player").attr("data-src") ||
    $("video source[src], video[src]").first().attr("src") ||
    ""
  ).trim();

  const headers = {
    "User-Agent": BROWSER_UA,
    Referer: finalEmbedUrl,
    Origin: finalOrigin
  };

  if (rawHash) {
    const normalized = normalizePublicMediaUrl(rawHash, finalEmbedUrl, isSafePublicUrl);
    const type = normalized ? publicStreamType(normalized) : "";
    if (normalized && type) {
      return [{
        server: "Stbturbo",
        link: normalized,
        type,
        quality: "Auto",
        headers
      }];
    }
  }

  const unpacked = extractPackedBlocks(html);
  const extracted = extractSourcesFromPlayerText(`${html}\n${unpacked}`, finalEmbedUrl, isSafePublicUrl);
  return extracted.map(st => ({ server: "Stbturbo", ...st, headers }));
}

async function resolveStreamTapeEmbed(embedUrl, pageUrl, timeoutMs = 5000) {
  const resp = await fetchWithOptionalWorker(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const finalEmbedUrl = resp.request?.res?.responseUrl || embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  let streamUrl = extractStreamTapePath(resp.data);
  if (!streamUrl) {
    const $ = cheerio.load(resp.data);
    const text = $("#robotlink, #videolink").first().text().trim();
    if (text) streamUrl = text.startsWith("//") ? `https:${text}` : text;
  }
  const normalized = normalizePublicMediaUrl(streamUrl, finalEmbedUrl, isSafePublicUrl);
  if (!normalized) return [];
  return [{
    server: "StreamTape",
    link: normalized,
    type: publicStreamType(normalized, "video/mp4") || "mp4",
    quality: "Auto",
    headers: { "User-Agent": BROWSER_UA, Referer: finalEmbedUrl, Origin: finalOrigin }
  }];
}

async function resolveDoodEmbed(embedUrl, pageUrl, timeoutMs = 5500) {
  const resp = await fetchWithOptionalWorker(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const finalEmbedUrl = resp.request?.res?.responseUrl || embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const passMatch = resp.data.match(/\/pass_md5\/([a-zA-Z0-9_\-/]+)/);
  if (!passMatch?.[1]) return [];
  const passUrl = `${finalOrigin}/pass_md5/${passMatch[1]}`;
  if (!isSafePublicUrl(passUrl)) return [];
  const passResp = await fetchWithOptionalWorker(passUrl, {
    headers: { ...BROWSER_HEADERS, Referer: finalEmbedUrl },
    timeout: Math.max(1500, Math.floor(timeoutMs * 0.6))
  });
  if (passResp.status >= 400 || typeof passResp.data !== "string" || !passResp.data.trim()) return [];
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let rand = "";
  for (let i = 0; i < 10; i++) rand += chars[Math.floor(Math.random() * chars.length)];
  const token = passMatch[1].split("/").pop() || "";
  const full = `${passResp.data.trim()}${rand}?token=${encodeURIComponent(token)}&expiry=${Date.now()}`;
  const normalized = normalizePublicMediaUrl(full, finalEmbedUrl, isSafePublicUrl);
  if (!normalized) return [];
  return [{
    server: "DoodStream",
    link: normalized,
    type: "mp4",
    quality: "Auto",
    headers: { "User-Agent": BROWSER_UA, Referer: finalEmbedUrl, Origin: finalOrigin }
  }];
}

async function resolveVoeEmbed(embedUrl, pageUrl, timeoutMs = 5000) {
  const resp = await fetchWithOptionalWorker(embedUrl, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];
  const finalEmbedUrl = resp.request?.res?.responseUrl || embedUrl;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const headers = { "User-Agent": BROWSER_UA, Referer: finalEmbedUrl, Origin: finalOrigin };
  const html = resp.data;
  const hlsMatch = html.match(/['"]hls['"]\s*:\s*['"](https?:\/\/[^'"]+)['"]/i);
  if (hlsMatch?.[1]) {
    const link = normalizePublicMediaUrl(hlsMatch[1], finalEmbedUrl, isSafePublicUrl);
    if (link) return [{ server: "VOE", link, type: publicStreamType(link, "hls") || "m3u8", quality: "Auto", headers }];
  }
  const b64Match = html.match(/(?:sources|mp4|source)\s*=\s*\[?['"]([A-Za-z0-9+/=]{20,})['"]\]?/i);
  if (b64Match?.[1]) {
    try {
      const decoded = Buffer.from(b64Match[1], "base64").toString("utf8");
      const link = normalizePublicMediaUrl(decoded, finalEmbedUrl, isSafePublicUrl);
      const type = link ? publicStreamType(link) : "";
      if (link && type) return [{ server: "VOE", link, type, quality: "Auto", headers }];
    } catch {}
  }
  const unpacked = extractPackedBlocks(html);
  return extractSourcesFromPlayerText(`${html}\n${unpacked}`, finalEmbedUrl, isSafePublicUrl)
    .map(st => ({ server: "VOE", ...st, headers }));
}

function getPageDurationSeconds($) {
  const meta = parseDurationSeconds(
    $("meta[property='og:video:duration']").attr("content") ||
    $("meta[itemprop='duration']").attr("content")
  );
  if (meta) return meta;
  const text = $(".tray-item-runtime, .duration, span[class*='duration']").first().text();
  const parsed = parseDurationSeconds(text);
  if (parsed) return parsed;
  const labelText = $("li, p, div, tr").filter((_, el) => {
    const t = $(el).text();
    return /\b(?:duration|runtime|length)\s*[:\-]/i.test(t) && t.length < 120;
  }).first().text();
  return parseDurationSeconds(labelText.replace(/^.*?(?:duration|runtime|length)\s*[:\-]\s*/i, ""));
}

async function probeHlsManifest(url, headers = {}) {
  const fetchText = async target => {
    if (!isSafePublicUrl(target)) return { invalid: true, status: 400 };
    try {
      const resp = await fetchWithOptionalWorker(target, {
        headers: { ...BROWSER_HEADERS, ...headers },
        timeout: 2800,
        responseType: "text",
        maxContentLength: 2 * 1024 * 1024
      });
      if (resp.status >= 400) return { invalid: true, status: resp.status };
      const body = typeof resp.data === "string" ? resp.data : String(resp.data || "");
      if (!body.trimStart().startsWith("#EXTM3U")) return { invalid: true, status: resp.status };
      return { body, finalUrl: resp.request?.res?.responseUrl || target, status: resp.status };
    } catch {
      return { unknown: true };
    }
  };

  let result = await fetchText(url);
  if (result.invalid) return { invalid: true, status: result.status || null, durationSec: null, quality: "Auto", maxWidth: null, maxHeight: null };
  if (result.unknown || !result.body) return { invalid: false, status: null, durationSec: null, quality: "Auto", maxWidth: null, maxHeight: null };

  let body = result.body;
  let masterMeta = { quality: "Auto", maxWidth: null, maxHeight: null };
  if (body.includes("#EXT-X-STREAM-INF")) {
    const parsed = parseMasterPlaylistQuality(body, result.finalUrl || url);
    masterMeta = {
      quality: parsed.quality,
      maxWidth: parsed.maxWidth,
      maxHeight: parsed.maxHeight
    };
    if (!parsed.bestVariantUrl || !isSafePublicUrl(parsed.bestVariantUrl)) {
      return { invalid: false, status: result.status || null, durationSec: null, ...masterMeta };
    }
    result = await fetchText(parsed.bestVariantUrl);
    if (result.invalid) return { invalid: true, status: result.status || null, durationSec: null, ...masterMeta };
    if (result.unknown || !result.body) return { invalid: false, status: null, durationSec: null, ...masterMeta };
    body = result.body;
  }

  // A non-ENDLIST playlist may be a rolling live window, not the full VOD runtime.
  if (!body.includes("#EXT-X-ENDLIST")) {
    return { invalid: false, status: result.status || null, durationSec: null, ...masterMeta };
  }
  let total = 0;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("#EXTINF:")) continue;
    const sec = Number(line.slice(8).split(",")[0]);
    if (Number.isFinite(sec) && sec > 0) total += sec;
  }
  return {
    invalid: false,
    status: result.status || null,
    durationSec: total > 0 ? Math.round(total) : null,
    ...masterMeta
  };
}

/**
 * Resolve openly exposed HTML5/JW/VidHide/StreamWish/FileLions media declarations from a selected embed.
 * Unpacks Dean Edwards packer scripts without eval(), follows at most one nested player iframe,
 * and never accesses paid/VIP sources or bypasses login/CAPTCHA/DRM gates.
 */
async function resolvePublicPlayerEmbed(embedUrl, pageUrl, serverLabel, timeoutMs = 6000, depth = 0) {
  const directUrl = normalizePublicMediaUrl(embedUrl, pageUrl, isSafePublicUrl);
  const directType = directUrl ? publicStreamType(directUrl) : "";
  if (directType) {
    return [{
      server: serverLabel,
      link: directUrl,
      type: directType,
      quality: "Auto",
      headers: { "User-Agent": BROWSER_UA, Referer: pageUrl, Origin: new URL(directUrl).origin }
    }];
  }

  const targetEmbed = serverLabel === "VidHide/StreamHG" ? normalizeVidHideEmbedUrl(embedUrl) : embedUrl;
  if (!isSafePublicUrl(targetEmbed)) return [];

  const resp = await fetchWithOptionalWorker(targetEmbed, {
    headers: { ...BROWSER_HEADERS, Referer: pageUrl },
    timeout: timeoutMs,
    maxRedirects: 5
  });
  if (resp.status >= 400 || typeof resp.data !== "string") return [];

  const workerBase = (process.env.SEXT_PROXY_URL || "").trim().replace(/\/+$/, "");
  const rawFinal = resp.request?.res?.responseUrl || "";
  const finalEmbedUrl = (rawFinal && (!workerBase || !rawFinal.startsWith(workerBase))) ? rawFinal : targetEmbed;
  const finalOrigin = new URL(finalEmbedUrl).origin;
  const html = resp.data;
  const $ = cheerio.load(html);

  const domCandidates = [];
  $("video[src], video source[src], source[src]").each((_, el) => {
    const raw = $(el).attr("src");
    const link = normalizePublicMediaUrl(raw, finalEmbedUrl, isSafePublicUrl);
    const type = link ? publicStreamType(link, $(el).attr("type")) : "";
    if (link && type) {
      domCandidates.push({
        link,
        type,
        quality: qualityLabelFromText($(el).attr("label") || $(el).attr("title") || "")
      });
    }
  });

  const unpacked = extractPackedBlocks(html);
  const scriptCandidates = extractSourcesFromPlayerText(`${html}\n${unpacked}`, finalEmbedUrl, isSafePublicUrl);

  const combined = [...scriptCandidates, ...domCandidates];
  const out = [];
  const seen = new Set();
  for (const st of combined) {
    if (seen.has(st.link)) continue;
    seen.add(st.link);
    out.push({
      server: serverLabel,
      link: st.link,
      type: st.type,
      quality: st.quality || "Auto",
      headers: { "User-Agent": BROWSER_UA, Referer: finalEmbedUrl, Origin: finalOrigin }
    });
  }

  // Follow one nested iframe (common on StreamWish/FileLions mirrors).
  if (!out.length && depth < 1) {
    const nestedSrc = ($("iframe[src], iframe[data-src]").first().attr("src") ||
      $("iframe[src], iframe[data-src]").first().attr("data-src") || "").trim();
    const nestedUrl = normalizePublicMediaUrl(nestedSrc, finalEmbedUrl, isSafePublicUrl);
    if (nestedUrl && nestedUrl !== finalEmbedUrl) {
      return resolvePublicPlayerEmbed(nestedUrl, finalEmbedUrl, serverLabel, Math.max(1500, Math.floor(timeoutMs * 0.7)), depth + 1);
    }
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

    if (!isSafePublicUrl(targetUrl)) {
      return res.status(400).json({ success: false, errorCode: "INVALID_URL", error: "Invalid or disallowed target URL" });
    }

    const hit = resolveCache.get(targetUrl);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    try {
      const pageResp = await fetchWithOptionalWorker(targetUrl, {
        headers: { ...BROWSER_HEADERS, Referer: `${SEXT_BASE}/` },
        timeout: 7000
      });
      if (pageResp.status >= 400 || typeof pageResp.data !== "string") {
        const proxyConfigured = Boolean((process.env.SEXT_PROXY_URL || "").trim());
        const isBlocked = pageResp.status === 403 || pageResp.status === 503;
        return res.status(502).json({
          success: false,
          errorCode: isBlocked ? "UPSTREAM_BLOCKED" : "UPSTREAM_ERROR",
          upstreamStatus: pageResp.status,
          proxyConfigured,
          error: isBlocked
            ? `HTTP ${pageResp.status} loading page (upstream blocked server IP${proxyConfigured ? "; SEXT_PROXY_URL also blocked" : "; SEXT_PROXY_URL not set"})`
            : `HTTP ${pageResp.status} loading page`
        });
      }

      const html = pageResp.data;
      let cookies = mergeCookies("", pageResp.headers["set-cookie"]);
      const $ = cheerio.load(html);
      const title = ($("meta[property='og:title']").attr("content") || $("h1").first().text() || "").replace(/\s*-\s*SEXTB\s*$/i, "").trim();
      const pageDurationSec = getPageDurationSeconds($);
      const resolutionDeadline = Date.now() + 20000;

      const filmId = html.match(/(?:var\s+)?filmId\s*=\s*['"]?(\d+)/)?.[1] ||
        $(".btn-player").first().attr("data-source") || "";
      let currentPt = html.match(/window\.__pt\s*=\s*['"]([^'"]+)['"]/)?.[1] || "";
      let currentPk = html.match(/window\.__pk\s*=\s*['"]([^'"]+)['"]/)?.[1] || "";

      const btnSelector = ".episode-list .btn-player, .btn-player, .list-server [data-id], .player-servers [data-id], .server-item[data-id], .play-btn[data-id], .btn-play[data-id]";
      const buttons = [];
      const seenEp = new Set();
      $(btnSelector).each((_, el) => {
        const b = $(el);
        const ep = (b.attr("data-id") || b.attr("data-episode") || b.attr("data-ep") || "").trim();
        if (!ep || Number(ep) <= 0 || seenEp.has(ep)) return;
        seenEp.add(ep);
        const label = [b.text(), b.attr("data-type"), b.attr("data-server"), b.attr("title")]
          .map(v => String(v || "").trim())
          .filter(Boolean)
          .join(" ");
        buttons.push({
          episode: ep,
          filmId: (b.attr("data-source") || b.attr("data-film") || b.attr("data-film-id") || filmId || "").trim(),
          label: label || `Server ${ep}`
        });
      });

      if (!buttons.length && filmId && !$(btnSelector).length) {
        buttons.push({ episode: "0", filmId, label: "Default" });
      }

      // Prefer alternate free hosts before F4, which can expose a short preview on some titles.
      buttons.sort((a, b) => rankSextbButton(a.label) - rankSextbButton(b.label));
      // Never attempt paid/VIP or explicitly labelled trailer/preview buttons.
      const freeFeatureButtons = buttons.filter(b => isFreeFeatureButtonLabel(b.label));
      const candidateButtons = freeFeatureButtons.slice(0, 6);

      const streams = [];
      const seen = new Set();
      const attempts = [];

      for (const btn of candidateButtons) {
        if (!btn.filmId || Date.now() >= resolutionDeadline) break;
        const remaining = resolutionDeadline - Date.now();
        const ajaxTimeout = Math.max(1200, Math.min(3500, remaining));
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
            timeout: ajaxTimeout,
            validateStatus: () => true
          });

          cookies = mergeCookies(cookies, ajaxResp.headers["set-cookie"]);
          if (ajaxResp.status !== 200 || !ajaxResp.data) {
            attempts.push({ server: btn.label, stage: "ajax_player", status: ajaxResp.status, result: "failed" });
            continue;
          }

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
          const rawEmbed = ($$("iframe").attr("src") || $$("iframe").attr("data-src") || "").trim();
          const embedUrl = normalizePublicMediaUrl(rawEmbed, targetUrl, isSafePublicUrl);
          if (!embedUrl) {
            attempts.push({ server: btn.label, stage: "iframe_discovery", result: "empty" });
            continue;
          }

          const embedTimeout = Math.max(1500, Math.min(4500, resolutionDeadline - Date.now()));
          const hostInfo = classifyEmbedHost(embedUrl);
          let extracted = [];
          switch (hostInfo.kind) {
            case "f4":
              extracted = await resolveF4Embed(embedUrl, targetUrl, embedTimeout);
              break;
            case "stbturbo":
              extracted = await resolveStbturboEmbed(embedUrl, targetUrl, embedTimeout);
              break;
            case "streamtape":
              extracted = await resolveStreamTapeEmbed(embedUrl, targetUrl, embedTimeout);
              break;
            case "dood":
              extracted = await resolveDoodEmbed(embedUrl, targetUrl, embedTimeout);
              break;
            case "voe":
              extracted = await resolveVoeEmbed(embedUrl, targetUrl, embedTimeout);
              break;
            case "vidhide":
            case "streamwish":
            case "direct":
              extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, hostInfo.label, embedTimeout);
              break;
            default:
              extracted = await resolvePublicPlayerEmbed(embedUrl, targetUrl, hostInfo.label, embedTimeout);
              if (!extracted.length) {
                attempts.push({ server: btn.label, host: sanitizeUrlForLog(embedUrl), stage: "embed_resolution", result: "unsupported" });
                continue;
              }
          }

          if (!extracted.length) {
            attempts.push({ server: btn.label, host: sanitizeUrlForLog(embedUrl), stage: "embed_resolution", result: "empty" });
            continue;
          }

          attempts.push({ server: btn.label, host: sanitizeUrlForLog(embedUrl), stage: "embed_resolution", result: "ok", count: extracted.length });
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
        } catch (err) {
          attempts.push({ server: btn.label, stage: "exception", result: err?.code || "error" });
        }
      }

      // Validate HLS manifests, extract real resolution metadata, and exclude short previews.
      const probedStreams = await Promise.all(streams.map(async stream => {
        if (stream.type !== "m3u8") return stream;
        const probe = await probeHlsManifest(stream.link, stream.headers || {});
        if (probe.invalid) return null;
        return {
          ...stream,
          durationSec: probe.durationSec,
          quality: stream.quality && stream.quality !== "Auto" ? stream.quality : (probe.quality || "Auto"),
          width: probe.maxWidth,
          height: probe.maxHeight
        };
      }));
      const validStreams = probedStreams.filter(Boolean);
      const fullLengthStreams = pageDurationSec && pageDurationSec >= 1200
        ? validStreams.filter(stream => !stream.durationSec || stream.durationSec >= pageDurationSec * 0.55)
        : validStreams;
      fullLengthStreams.sort((a, b) => (b.durationSec || 0) - (a.durationSec || 0) || ((b.height || 0) - (a.height || 0)));

      // Never scrape arbitrary media URLs from the detail page: preview/trailer assets
      // may appear before the selected player and must not be treated as the main stream.

      if (!fullLengthStreams.length) {
        const errorCode = !candidateButtons.length ? "NO_PLAYER_BUTTONS"
          : validStreams.length > 0 ? "ONLY_PREVIEW_AVAILABLE"
          : attempts.some(a => a.result === "unsupported") ? "UNSUPPORTED_PLAYER"
          : "NO_VALID_STREAM";
        return res.status(502).json({
          success: false,
          errorCode,
          title,
          durationSec: pageDurationSec,
          attempts,
          error: errorCode === "ONLY_PREVIEW_AVAILABLE"
            ? "Only short preview clips were returned for this title"
            : "No verified full-length stream resolved"
        });
      }
      const payload = {
        success: true,
        title,
        durationSec: pageDurationSec,
        count: fullLengthStreams.length,
        streams: fullLengthStreams,
        attempts
      };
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
              const abs = normalizePublicMediaUrl(u, base, isSafePublicUrl);
              return abs ? `URI="${buildPublicProxyUrl(req, abs, referer, origin)}"` : `URI="${u}"`;
            });
          }
          const abs = normalizePublicMediaUrl(trimmed, base, isSafePublicUrl);
          return abs ? buildPublicProxyUrl(req, abs, referer, origin) : line;
        })
        .join("\n");
    }

    const mightBePlaylist = /\.m3u8|playlist\.txt|\/index\.txt|\/master\.txt/i.test(rawTarget);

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
