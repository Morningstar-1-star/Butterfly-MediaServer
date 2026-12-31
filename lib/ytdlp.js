import fs from "fs";
import path from "path";
import { execFile } from "child_process";
import { createCache, singleFlight } from "./cache.js";
import { isSafePublicUrl } from "./security.js";

// yt-dlp backup extractor. Binary is downloaded at build time by setup-vega.js
// into ./bin/yt-dlp (standalone build, no Python needed). Falls back to a
// `yt-dlp` found on PATH.
const LOCAL_BIN = path.resolve("./bin/yt-dlp");
const cache = createCache({ ttlMs: 5 * 60 * 1000, max: 200 });
const failCache = createCache({ ttlMs: 30 * 1000, max: 100 });
const pending = new Map();
let running = 0;
const MAX_PARALLEL = 2; // Render free = 512 MB RAM

function binPath() {
  return fs.existsSync(LOCAL_BIN) ? LOCAL_BIN : "yt-dlp";
}

function run(args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(binPath(), args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = (stderr || err.message || "").toString().split("\n").filter(Boolean).slice(-2).join(" ");
        return reject(new Error(msg || "yt-dlp failed"));
      }
      resolve(stdout.toString());
    });
  });
}

function parseJsonOutput(out) {
  const trimmed = String(out || "").trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const line = trimmed.split(/\r?\n/).map(s => s.trim()).find(s => s.startsWith("{") && s.endsWith("}"));
  if (!line) throw new Error("yt-dlp returned non-JSON output");
  return JSON.parse(line);
}

function shape(info) {
  const formats = (info.formats || [])
    .filter(f => f.url && /^https?:/i.test(f.url) && (f.vcodec !== "none" || f.acodec !== "none"))
    .map(f => ({
      id: f.format_id,
      url: f.url,
      ext: f.ext,
      height: f.height || null,
      fps: f.fps || null,
      hasVideo: f.vcodec && f.vcodec !== "none",
      hasAudio: f.acodec && f.acodec !== "none",
      protocol: f.protocol,
      bitrate: f.tbr ? Math.round(f.tbr) : null,
      headers: f.http_headers || info.http_headers || {}
    }));
  const muxed = formats.filter(f => f.hasVideo && f.hasAudio).sort((a, b) => (b.height || 0) - (a.height || 0));
  const host = (() => { try { return new URL(info.webpage_url || "").hostname; } catch { return ""; } })();
  return {
    title: info.title,
    description: info.description || null,
    duration: info.duration || null,
    thumbnail: info.thumbnail || null,
    uploader: info.uploader || info.channel || null,
    uploaderUrl: info.uploader_url || info.channel_url || null,
    viewCount: info.view_count || null,
    likeCount: info.like_count || null,
    uploadDate: info.upload_date || null,
    tags: Array.isArray(info.tags) ? info.tags.slice(0, 12) : [],
    extractor: info.extractor_key,
    // YouTube/googlevideo URLs are bound to the IP that requested them (this server).
    // The phone usually can't play them directly: use only as metadata / for sites
    // that don't IP-lock, or fall back to the app's local NewPipe/yt-dlp.
    ipBound: /youtube|youtu\.be|googlevideo/i.test(host + (info.extractor_key || "")),
    best: muxed[0] || null,
    formats
  };
}

export function registerYtdlp(app) {
  app.get("/ytdlp/health", async (req, res) => {
    try {
      const v = (await run(["--version"], 10000)).trim();
      res.json({ status: "ok", version: v, binary: binPath() });
    } catch (e) {
      res.status(503).json({ status: "unavailable", error: e.message, hint: "Build step must download ./bin/yt-dlp (see setup-vega.js)" });
    }
  });

  // GET /ytdlp/extract?url=<page url>&audio=1(optional)
  app.get("/ytdlp/extract", async (req, res) => {
    const url = String(req.query.url || "").trim();
    if (!url) return res.status(400).json({ success: false, error: "Missing url" });
    if (!isSafePublicUrl(url)) return res.status(400).json({ success: false, error: "URL not allowed" });

    const hit = cache.get(url);
    if (hit) return res.set("X-Cache", "HIT").json(hit);
    const recentFail = failCache.get(url);
    if (recentFail) return res.status(502).set("X-Cache", "FAIL-HIT").json(recentFail);

    try {
      const body = await singleFlight(pending, `ext:${url}`, async () => {
        if (running >= MAX_PARALLEL) {
          const err = new Error("Busy, retry in a few seconds");
          err.statusCode = 429;
          throw err;
        }
        running++;
        try {
          const pluginDir = path.resolve("./yt-dlp-plugins");
          const args = [
            "-J", "--no-playlist", "--no-warnings", "--no-check-certificates",
            "--no-write-subs", "--no-write-auto-subs", "--socket-timeout", "10"
          ];
          if (fs.existsSync(pluginDir)) args.push("--plugin-dirs", pluginDir);
          if (/youtube\.com|youtu\.be/i.test(url)) {
            args.push("--extractor-args", "youtube:player_client=android,ios;skip=translated_subs");
          }
          args.push(url);
          const out = await run(args, 35000);
          const result = { success: true, ...shape(parseJsonOutput(out)) };
          cache.set(url, result);
          return result;
        } finally {
          running--;
        }
      });
      res.set("X-Cache", "MISS").json(body);
    } catch (e) {
      const status = e?.statusCode || 502;
      const errBody = { success: false, error: e?.message || String(e) };
      if (status !== 429) failCache.set(url, errBody);
      res.status(status).json(errBody);
    }
  });

  // GET /ytdlp/search?q=<query>&source=youtube|dailymotion&limit=15
  app.get("/ytdlp/search", async (req, res) => {
    const q = String(req.query.q || "").trim();
    const source = String(req.query.source || "youtube").toLowerCase();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 30);
    if (!q) return res.status(400).json({ success: false, error: "Missing q parameter" });

    const prefix = source === "dailymotion"
      ? `dmsearch${limit}`
      : source === "bilibili"
        ? `bilisearch${limit}`
        : `ytsearch${limit}`;
    const cacheKey = `search:${prefix}:${q.toLowerCase()}`;
    const hit = cache.get(cacheKey);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    try {
      const body = await singleFlight(pending, cacheKey, async () => {
        if (running >= MAX_PARALLEL) {
          const err = new Error("Busy, retry in a few seconds");
          err.statusCode = 429;
          throw err;
        }
        running++;
        try {
          const out = await run(["-J", "--flat-playlist", "--no-warnings", "--no-check-certificates", "--socket-timeout", "10", `${prefix}:${q}`], 25000);
          const raw = parseJsonOutput(out);
          const entries = (Array.isArray(raw.entries) ? raw.entries : []).map(e => ({
            id: e.id || "",
            title: e.title || "",
            url: e.webpage_url || e.url || "",
            duration: e.duration || null,
            thumbnail: (Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1]?.url : e.thumbnail) || null,
            uploader: e.uploader || e.channel || null
          })).filter(e => e.url);
          const result = { success: true, source, query: q, count: entries.length, results: entries };
          if (entries.length) cache.set(cacheKey, result);
          return result;
        } finally {
          running--;
        }
      });
      res.set("X-Cache", "MISS").json(body);
    } catch (e) {
      res.status(e?.statusCode || 502).json({ success: false, error: e?.message || String(e) });
    }
  });
}
