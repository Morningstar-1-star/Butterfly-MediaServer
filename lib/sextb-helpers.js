const PREVIEW_PATH_RE = /(?:^|[/._-])(?:trailer|preview|sample|teaser|thumb|thumbnail|sprite|storyboard|poster)(?:$|[/._-])/i;
const IMAGE_OR_SUB_EXT_RE = /\.(?:jpe?g|png|webp|gif|svg|ico|css|js|vtt|srt|ass)(?:$|[?#])/i;

const PACKER_SIGNATURE_RE = /eval\s*\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)/i;
const PACKER_ARGS_RE = /\}\s*\(\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])((?:\\.|(?!\5)[\s\S])*?)\5\s*\.\s*split\s*\(\s*['"]\|['"]\s*\)/g;

const BASE95_ALPHABET = Array.from({ length: 95 }, (_, i) => String.fromCharCode(i + 32)).join("");

function unbase(token, radix) {
  if (!Number.isInteger(radix) || radix < 2) return -1;
  if (radix <= 62) {
    let result = 0;
    for (let i = 0; i < token.length; i++) {
      const code = token.charCodeAt(i);
      let digit = -1;
      if (code >= 48 && code <= 57) digit = code - 48;
      else if (code >= 97 && code <= 122) digit = code - 87;
      else if (code >= 65 && code <= 90) digit = code - 29;
      if (digit < 0 || digit >= radix) return -1;
      result = result * radix + digit;
    }
    return result;
  }
  if (radix <= 95) {
    let result = 0;
    for (let i = 0; i < token.length; i++) {
      const digit = BASE95_ALPHABET.indexOf(token[i]);
      if (digit < 0 || digit >= radix) return -1;
      result = result * radix + digit;
    }
    return result;
  }
  return -1;
}

function unescapeJsStringLiteral(value, quote) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === quote || next === "\\" || next === "/" || next === "'" || next === '"') {
        out += next;
        i++;
        continue;
      }
      if (next === "n") { out += "\n"; i++; continue; }
      if (next === "r") { out += "\r"; i++; continue; }
      if (next === "t") { out += "\t"; i++; continue; }
    }
    out += ch;
  }
  return out;
}

export function unescapeEmbeddedUrl(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/\\u002[fF]/g, "/")
    .replace(/\\u0026/g, "&")
    .replace(/\\u003[dD]/g, "=")
    .replace(/\\u003[fF]/g, "?")
    .replace(/\\\//g, "/")
    .replace(/&amp;/gi, "&")
    .trim();
}

export function isSafePublicHttpUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const h = u.hostname.toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80")) return false;
  return true;
}

export function normalizePublicMediaUrl(raw, baseUrl, safeCheck = isSafePublicHttpUrl) {
  const cleaned = unescapeEmbeddedUrl(raw);
  if (!cleaned) return "";
  try {
    const resolved = new URL(cleaned, baseUrl);
    if ((resolved.protocol !== "http:" && resolved.protocol !== "https:") || !safeCheck(resolved.href)) {
      return "";
    }
    return resolved.href;
  } catch {
    return "";
  }
}

export function publicStreamType(url, declaredType = "") {
  const type = String(declaredType || "").toLowerCase();
  const cleanUrl = String(url || "");
  if (IMAGE_OR_SUB_EXT_RE.test(cleanUrl)) return "";
  if (
    type.includes("mpegurl") ||
    type.includes("hls") ||
    /\.m3u8(?:$|[?#])|playlist\.txt(?:$|[?#])|\/index\.txt(?:$|[?#])|\/master\.txt(?:$|[?#])/i.test(cleanUrl)
  ) {
    return "m3u8";
  }
  if (type.includes("dash+xml") || type === "dash" || /\.mpd(?:$|[?#])/i.test(cleanUrl)) {
    return "mpd";
  }
  if (type.includes("video/mp4") || type === "mp4" || /\.mp4(?:$|[?#])/i.test(cleanUrl)) {
    return "mp4";
  }
  return "";
}

export function qualityLabelFromHeight(height) {
  const h = Number(height);
  if (!Number.isFinite(h) || h <= 0) return "Auto";
  if (h >= 2000) return "4K";
  if (h >= 1350) return "1440p";
  if (h >= 1000) return "1080p";
  if (h >= 680) return "720p";
  if (h >= 440) return "480p";
  if (h >= 320) return "360p";
  return `${Math.round(h)}p`;
}

export function qualityLabelFromText(value) {
  const text = String(value || "").toLowerCase();
  if (!text) return "Auto";
  if (text.includes("2160") || text.includes("4k") || text.includes("uhd")) return "4K";
  if (text.includes("1440") || text.includes("2k")) return "1440p";
  if (text.includes("1080")) return "1080p";
  if (text.includes("720")) return "720p";
  if (text.includes("480")) return "480p";
  if (text.includes("360")) return "360p";
  const resMatch = text.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
  if (resMatch) return qualityLabelFromHeight(Number(resMatch[2]));
  return "Auto";
}

/**
 * Pure, eval-free Dean Edwards P.A.C.K.E.R. unpacker.
 * Unpacks all matching blocks inside a script or HTML string.
 */
export function unpackDeanEdwards(input) {
  if (typeof input !== "string" || !PACKER_SIGNATURE_RE.test(input)) return "";
  PACKER_ARGS_RE.lastIndex = 0;
  const unpacked = [];
  let match;
  while ((match = PACKER_ARGS_RE.exec(input)) !== null) {
    const payload = unescapeJsStringLiteral(match[2], match[1]);
    const radix = parseInt(match[3], 10);
    const count = parseInt(match[4], 10);
    const keywords = unescapeJsStringLiteral(match[6], match[5]).split("|");
    if (!Number.isFinite(radix) || !Number.isFinite(count) || radix < 2 || radix > 95) continue;

    const tokenRe = radix <= 62 ? /\b[0-9a-zA-Z]+\b/g : /[\x20-\x7e]+/g;
    if (radix <= 62) {
      const decoded = payload.replace(tokenRe, word => {
        const idx = unbase(word, radix);
        if (idx >= 0 && idx < count && idx < keywords.length && keywords[idx]) {
          return keywords[idx];
        }
        return word;
      });
      if (decoded) unpacked.push(decoded);
    } else {
      const decoded = payload.replace(/[^\s"'`:,;(){}\[\]=+.,<>?!|]+/g, word => {
        const idx = unbase(word, radix);
        if (idx >= 0 && idx < count && idx < keywords.length && keywords[idx]) {
          return keywords[idx];
        }
        return word;
      });
      if (decoded) unpacked.push(decoded);
    }
  }
  return unpacked.join("\n");
}

export function extractPackedBlocks(html) {
  if (typeof html !== "string" || !html) return "";
  const direct = unpackDeanEdwards(html);
  if (direct) return direct;
  return "";
}

export function normalizeVidHideEmbedUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return rawUrl;
  try {
    const u = new URL(rawUrl.trim());
    const nextPath = u.pathname
      .replace(/^\/download\//i, "/v/")
      .replace(/^\/file\//i, "/v/")
      .replace(/^\/d\//i, "/v/")
      .replace(/^\/f\//i, "/v/");
    if (nextPath !== u.pathname) u.pathname = nextPath;
    return u.href;
  } catch {
    return rawUrl;
  }
}

export function parseDurationSeconds(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  const iso = text.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) {
    const total =
      Number(iso[1] || 0) * 86400 +
      Number(iso[2] || 0) * 3600 +
      Number(iso[3] || 0) * 60 +
      Number(iso[4] || 0);
    return total > 0 ? total : null;
  }
  const parts = text.split(":").map(v => Number(v.trim()));
  if (parts.length === 3 && parts.every(Number.isFinite)) {
    const n = parts[0] * 3600 + parts[1] * 60 + parts[2];
    return n > 0 ? n : null;
  }
  if (parts.length === 2 && parts.every(Number.isFinite)) {
    const n = parts[0] * 60 + parts[1];
    return n > 0 ? n : null;
  }
  const h = Number(text.match(/(\d+)\s*h(?:ours?|r)?/i)?.[1] || 0);
  const m = Number(text.match(/(\d+)\s*m(?:in(?:utes?)?)?/i)?.[1] || 0);
  const s = Number(text.match(/(\d+)\s*s(?:ec(?:onds?)?)?/i)?.[1] || 0);
  const total = h * 3600 + m * 60 + s;
  return total > 0 ? total : null;
}

/**
 * Parses an HLS master playlist to select the highest-resolution playable video variant
 * and expose truthful quality/width/height metadata.
 */
export function parseMasterPlaylistQuality(manifestBody, baseUrl) {
  const lines = String(manifestBody || "").split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = line.slice("#EXT-X-STREAM-INF:".length);
    const uriLine = lines.slice(i + 1).map(l => l.trim()).find(l => l && !l.startsWith("#")) || "";
    if (!uriLine) continue;
    const resMatch = attrs.match(/RESOLUTION\s*=\s*(\d+)x(\d+)/i);
    const bwMatch = attrs.match(/BANDWIDTH\s*=\s*(\d+)/i);
    const width = resMatch ? Number(resMatch[1]) : null;
    const height = resMatch ? Number(resMatch[2]) : null;
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
    let url = uriLine;
    try { url = new URL(uriLine, baseUrl).href; } catch {}
    variants.push({ url, width, height, bandwidth });
  }
  variants.sort((a, b) => ((b.height || 0) - (a.height || 0)) || (b.bandwidth - a.bandwidth));
  const best = variants[0] || null;
  return {
    variants,
    bestVariantUrl: best?.url || "",
    maxWidth: best?.width || null,
    maxHeight: best?.height || null,
    quality: best?.height ? qualityLabelFromHeight(best.height) : "Auto"
  };
}

export function isLikelyPreviewUrl(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    return PREVIEW_PATH_RE.test(u.pathname);
  } catch {
    return PREVIEW_PATH_RE.test(String(url));
  }
}

/**
 * Extracts openly declared media sources from player HTML/JS (including unpacked scripts):
 * - VidHide / StreamHG / FileLions `hls4`, `hls2`, `hls3`, `hls` keys (absolute or relative)
 * - JWPlayer `sources: [{ file/src, label/quality, type }]`
 * - `file:` / `src:` string declarations
 * - Direct `.m3u8` / `playlist.txt` / `/index.txt` / `.mp4` / `/stream/...m3u8` URLs
 */
export function extractSourcesFromPlayerText(rawText, baseUrl, safeCheck = isSafePublicHttpUrl) {
  const text = String(rawText || "")
    .replace(/\\u002[fF]/g, "/")
    .replace(/\\u0026/g, "&")
    .replace(/\\\//g, "/");

  const candidates = [];
  const push = (raw, label = "", declaredType = "", priority = 5) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    candidates.push({ raw: raw.trim(), label, declaredType, priority });
  };

  // 1. VidHide / StreamHG / FileLions `links` map (`hls4` > `hls2` > `hls3` > `hls`).
  const hlsKeyPriorities = [
    ["hls4", 0],
    ["hls2", 1],
    ["hls3", 2],
    ["hls", 3]
  ];
  for (const [key, priority] of hlsKeyPriorities) {
    const re = new RegExp(`["']?${key}["']?\\s*[:=]\\s*["']([^"']+)["']`, "gi");
    let m;
    while ((m = re.exec(text)) !== null) {
      const value = m[1];
      if (!value || value === "null" || value === "undefined") continue;
      const declaredType = /\.mp4(?:$|[?#])/i.test(value) ? "mp4" :
        /\.mpd(?:$|[?#])/i.test(value) ? "dash" :
        (/\.m3u8|playlist\.txt|\/index\.txt|\/stream\//i.test(value) ? "hls" : "");
      push(value, "", declaredType, priority);
    }
  }

  // 2. JWPlayer/HTML5 `file` / `src` declarations (supports relative paths & label context).
  const filePattern = /["']?(?:file|src|source)["']?\s*[:=]\s*["']([^"']+)["']/gi;
  let match;
  while ((match = filePattern.exec(text)) !== null) {
    const context = text.slice(Math.max(0, match.index - 80), match.index + match[0].length + 180);
    const label = context.match(/["']?(?:label|quality|resolution)["']?\s*[:=]\s*["']([^"']+)["']/i)?.[1] || "";
    const declaredType = context.match(/["']?type["']?\s*[:=]\s*["']([^"']+)["']/i)?.[1] || "";
    push(match[1], label, declaredType, 4);
  }

  // 3. Fallback absolute or root-relative `/stream/...m3u8` URLs inside player script.
  const directRe = /((?:https?:\/\/|\/stream\/)[^"'\s<>\\]+(?:\.m3u8|playlist\.txt|\/index\.txt|\.mp4|\.mpd)(?:[^"'\s<>\\]*)?)/gi;
  while ((match = directRe.exec(text)) !== null) {
    push(match[1], "", "", 6);
  }

  const out = [];
  const seen = new Set();
  for (const cand of candidates) {
    const link = normalizePublicMediaUrl(cand.raw, baseUrl, safeCheck);
    if (!link || seen.has(link) || IMAGE_OR_SUB_EXT_RE.test(link) || isLikelyPreviewUrl(link)) continue;
    const type = publicStreamType(link, cand.declaredType);
    if (!type) continue;
    seen.add(link);
    out.push({
      link,
      type,
      quality: qualityLabelFromText(cand.label),
      _priority: cand.priority
    });
  }

  out.sort((a, b) => {
    const aHls = a.type === "m3u8" ? 0 : a.type === "mpd" ? 1 : 2;
    const bHls = b.type === "m3u8" ? 0 : b.type === "mpd" ? 1 : 2;
    return (aHls - bHls) || (a._priority - b._priority);
  });

  return out.map(({ _priority, ...rest }) => rest);
}

/**
 * Ranks Sextb player server buttons. Tolerates numbered suffixes like SW1, FL2, ST1, F4HD.
 */
export function rankSextbButton(label) {
  const s = String(label || "").trim().toLowerCase();
  const has = token => new RegExp(`(?:^|[^a-z])${token}(?:$|[^a-z])`, "i").test(s);
  if (/(?:trailer|preview|sample|teaser)/i.test(s)) return 99;
  if (/vip/i.test(s)) return 50;
  if (has("st") || has("stb") || has("streamtape") || has("streamtb")) return 0;
  if (has("sw") || has("streamwish") || has("wish")) return 1;
  if (has("dd") || has("dood") || has("doodstream")) return 2;
  if (has("fl") || has("flaswish") || has("filelions")) return 3;
  if (has("f4")) return 4;
  return 5;
}

export function isFreeFeatureButtonLabel(label) {
  const s = String(label || "");
  return !/(?:vip|trailer|preview|sample|teaser)/i.test(s);
}

export function classifyEmbedHost(embedUrl) {
  const lower = String(embedUrl || "").toLowerCase();
  if (/f4scdn|f4splay|f4stream|f4player/.test(lower)) return { kind: "f4", label: "F4" };
  if (/stbturbo|streamtb|stbcdn/.test(lower)) return { kind: "stbturbo", label: "Stbturbo" };
  if (/streamtape\./.test(lower)) return { kind: "streamtape", label: "StreamTape" };
  if (/dood|ds2play|d000d|d0000d/.test(lower)) return { kind: "dood", label: "DoodStream" };
  if (/voe\.sx|voe-unblock|audaciousdefaulthouse/.test(lower)) return { kind: "voe", label: "VOE" };
  if (/audinifer|vidhide|streamhg|hglink|hgcloud|ryderjet|playmogo|filelions|smoothpre|dhtpre|peytonepre|earnvids|minochinos|cybervynx|movearnpre/.test(lower)) {
    return { kind: "vidhide", label: "VidHide/StreamHG" };
  }
  if (/flaswish/.test(lower)) return { kind: "streamwish", label: "Flaswish" };
  if (/streamwish|wishembed|awish|dwish|embedwish|strwish|cdnwish|sfastwish|hlswish|playerwish|streamhls|wishfast|obeywish|jodwish|swhoi|asnwish|nekowish|mwish|swdyu|multimovies/.test(lower)) {
    return { kind: "streamwish", label: "StreamWish" };
  }
  if (publicStreamType(embedUrl)) return { kind: "direct", label: "Direct" };
  return { kind: "unknown", label: "Unknown" };
}

export function sanitizeUrlForLog(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl || "").split("?")[0].slice(0, 120);
  }
}

export function extractStreamTapePath(html) {
  const src = String(html || "");
  const concat = src.match(/document\.getElementById\(\s*['"](?:robotlink|videolink)['"]\s*\)\.innerHTML\s*=\s*['"]([^'"]+)['"]\s*\+\s*\(['"]([^'"]+)['"]\)\.substring\((\d+)\)/i);
  if (concat) {
    const start = Number(concat[3]) || 0;
    const suffix = start < concat[2].length ? concat[2].slice(start) : concat[2];
    let combined = `${concat[1]}${suffix}`;
    if (combined.startsWith("//")) combined = `https:${combined}`;
    if (!combined.includes("stream=1")) combined += `${combined.includes("?") ? "&" : "?"}stream=1`;
    return combined;
  }
  return "";
}
