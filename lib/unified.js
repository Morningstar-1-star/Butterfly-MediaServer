import axios from "axios";
import { createCache, withTimeout, singleFlight } from "./cache.js";
import { addonList, fetchAddonStreams } from "./addons.js";

// One call for the app:
//   /unified?tmdbId=27205&type=movie&title=Inception[&imdbId=tt1375666][&vega=hdhub4u,drive]
//   /unified?tmdbId=1399&type=tv&season=1&episode=2&title=Game%20of%20Thrones
// Runs Nuvio + (optional) Vega + (optional) Stremio addons in parallel, merges,
// ranks by quality and caches 10 min. It reuses the existing routes via loopback,
// so no provider logic is duplicated.
const cache = createCache({ ttlMs: 10 * 60 * 1000, max: 300 });
const pending = new Map();

const qNum = q => {
  const s = String(q || "");
  const m = s.match(/(\d{3,4})\s*p?/);
  if (m) return parseInt(m[1], 10);
  if (/4k|uhd/i.test(s)) return 2160;
  if (/fhd/i.test(s)) return 1080;
  if (/\bhd\b/i.test(s)) return 720;
  return 0;
};

const typeScore = t => (t === "m3u8" ? 3 : t === "mp4" ? 2 : t === "mkv" ? 0 : 1);

function pickBestSearchMatch(list, rawTitle) {
  if (!Array.isArray(list) || !list.length) return null;
  const cleanYear = s => String(s || "").replace(/\(\s*\d{4}(?:\s*[-–]\s*\d{4})?\s*\)/g, " ").trim();
  const norm = x => cleanYear(x).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const want = norm(rawTitle);
  if (!want) return list[0];
  const exact = list.find(x => norm(x?.title).includes(want));
  if (exact) return exact;
  const wantWords = want.split(" ").filter(w => w.length > 2);
  if (!wantWords.length) return list[0];
  let best = null;
  let bestScore = 0;
  for (const item of list) {
    const hay = norm(item?.title);
    const hits = wantWords.filter(w => hay.includes(w)).length;
    const score = hits / wantWords.length;
    if (score >= 0.7 && score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

export function registerUnified(app, { port }) {
  const self = axios.create({ baseURL: `http://127.0.0.1:${port}`, timeout: 22000, validateStatus: () => true,
    headers: process.env.APP_KEY ? { "x-app-key": process.env.APP_KEY } : {} });

  app.get("/unified", async (req, res) => {
    const tmdbId = String(req.query.tmdbId || "").trim();
    const type = String(req.query.type || "movie").toLowerCase();
    const isTv = ["tv", "show", "series"].includes(type);
    const season = parseInt(req.query.season, 10) || 1;
    const episode = parseInt(req.query.episode, 10) || 1;
    const title = String(req.query.title || "").trim();
    const imdbId = String(req.query.imdbId || "").trim();
    const vegaList = String(req.query.vega || process.env.UNIFIED_VEGA || "").split(",").map(s => s.trim()).filter(Boolean).slice(0, 4);

    if (!tmdbId && !(title && vegaList.length)) {
      return res.status(400).json({ success: false, error: "Need tmdbId (Nuvio) and/or title + vega providers" });
    }

    const key = JSON.stringify([tmdbId, isTv, season, episode, title, imdbId, vegaList]);
    const hit = cache.get(key);
    if (hit) return res.set("X-Cache", "HIT").json(hit);

    const body = await singleFlight(pending, key, async () => {
      const tasks = [];

      if (tmdbId) {
        tasks.push(["nuvio", async () => {
          const r = await self.get("/nuvio/resolve", { params: { tmdbId, type: isTv ? "tv" : "movie", season, episode, all: req.query.all === "1" ? "1" : undefined } });
          if (!r.data?.streams?.length && r.data?.error) throw new Error(r.data.error);
          return (r.data?.streams || []).map(s => ({ ...s, source: "nuvio" }));
        }]);
      }

      for (const p of vegaList) {
        tasks.push(["vega:" + p, async () => {
          const cleanQuery = title.replace(/\(\s*\d{4}.*$/, "").trim() || title;
          const s = await self.get(`/search/${encodeURIComponent(p)}`, { params: { q: cleanQuery } });
          if (s.data?.error) throw new Error(s.data.error);
          const list = Array.isArray(s.data?.results) ? s.data.results : [];
          const first = pickBestSearchMatch(list, cleanQuery);
          if (!first?.link) return [];
          const r = await self.get(`/resolve/${encodeURIComponent(p)}`, { params: { link: first.link, type: isTv ? "series" : "movie", episodeIndex: Math.max(episode - 1, 0) } });
          return (r.data?.streams || []).map(x => ({
            server: x.server || p, link: x.link || x.url, headers: x.headers || {}, quality: x.quality || r.data?.quality || "",
            type: x.type || (/\.m3u8/i.test(x.link || x.url || "") ? "m3u8" : /\.mkv/i.test(x.link || x.url || "") ? "mkv" : "mp4"), provider: p, source: "vega"
          })).filter(x => x.link);
        }]);
      }

      if (imdbId && addonList().length) {
        tasks.push(["addons", async () => {
          const id = isTv ? `${imdbId}:${season}:${episode}` : imdbId;
          return (await fetchAddonStreams({ type: isTv ? "series" : "movie", id })).map(s => ({ ...s, source: "addon" }));
        }]);
      }

      const settled = await Promise.allSettled(tasks.map(([, fn]) => withTimeout(fn(), 20000, "timeout")));
      const report = [];
      const streams = [];
      settled.forEach((r, i) => {
        const name = tasks[i][0];
        if (r.status === "fulfilled") { report.push({ source: name, streams: r.value.length }); streams.push(...r.value); }
        else report.push({ source: name, error: r.reason?.message || String(r.reason) });
      });

      // de-dupe by URL, rank: higher quality first, direct m3u8/mp4 ahead of mkv
      const seen = new Set();
      const ranked = streams
        .filter(s => s.link && !seen.has(s.link) && seen.add(s.link))
        .sort((a, b) => (qNum(b.quality || b.server) - qNum(a.quality || a.server)) || (typeScore(b.type) - typeScore(a.type)));

      const result = { success: ranked.length > 0, count: ranked.length, streams: ranked, sources: report };
      if (ranked.length) cache.set(key, result);
      return result;
    });

    res.status(body.count ? 200 : 502).set("X-Cache", "MISS").json(body);
  });
}
