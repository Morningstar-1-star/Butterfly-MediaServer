"use strict";

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function loadExtractor(name) {
  try {
    return require(`../extractors/${name}`);
  } catch {
    return null;
  }
}

async function unpackArchiveLinks(archiveUrl, signal, axios, cheerio) {
  const res = await axios.get(archiveUrl, {
    headers: {
      "User-Agent": DEFAULT_UA,
      Referer: "https://toonworld4all.me/",
    },
    signal,
    timeout: 15000,
  });

  const $ = cheerio.load(res.data);
  const redirPaths = [];
  const seen = new Set();

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (!href.includes("/redirect/")) return;
    const full = new URL(href, archiveUrl).href;
    if (!seen.has(full)) {
      seen.add(full);
      redirPaths.push(full);
    }
  });

  const settled = await Promise.allSettled(
    redirPaths.slice(0, 6).map(async (redirUrl) => {
      const r = await axios.get(redirUrl, {
        headers: {
          "User-Agent": DEFAULT_UA,
          Referer: archiveUrl,
        },
        signal,
        timeout: 12000,
      });
      const m = String(r.data).match(
        /window\.__PROPS__\s*=\s*(\{.*?\});/
      );
      if (!m) return null;
      const props = JSON.parse(m[1]);
      const linkInfo = props?.link || {};
      if (linkInfo.domain && linkInfo.hidden) {
        return (
          String(linkInfo.domain).replace(/\/+$/, "") +
          "/" +
          String(linkInfo.hidden).replace(/^\/+/, "")
        );
      }
      return props?.destination || null;
    })
  );

  return settled
    .filter((r) => r.status === "fulfilled" && r.value)
    .map((r) => r.value);
}

async function resolveHostUrl(targetUrl, signal, providerContext, isDownload) {
  const { axios, cheerio, commonHeaders } = providerContext;
  const lower = targetUrl.toLowerCase();

  if (lower.includes("hubcloud")) {
    const mod = loadExtractor("hubcloud");
    if (mod?.hubcloudExtractor) {
      return await mod.hubcloudExtractor(
        targetUrl,
        signal,
        axios,
        cheerio,
        commonHeaders || {},
        providerContext,
        isDownload,
        "ToonWorld4All"
      );
    }
  }

  if (lower.includes("gdflix")) {
    const mod = loadExtractor("gdflix");
    if (mod?.gdflixExtractor) {
      return await mod.gdflixExtractor(
        targetUrl,
        signal,
        axios,
        cheerio,
        commonHeaders || {},
        providerContext
      );
    }
  }

  if (/\.(mp4|m3u8|mkv)(\?|$)/i.test(targetUrl)) {
    return [
      {
        server: "ToonWorld4All",
        link: targetUrl,
        type: /\.m3u8/i.test(targetUrl) ? "m3u8" : /\.mkv/i.test(targetUrl) ? "mkv" : "mp4",
      },
    ];
  }

  return [];
}

exports.getStream = async function ({
  link,
  signal,
  providerContext,
  isDownload = false,
}) {
  const { axios, cheerio } = providerContext;
  let hostUrls = [];

  if (/archive\.toonworld4all/i.test(link)) {
    hostUrls = await unpackArchiveLinks(link, signal, axios, cheerio);
  } else {
    hostUrls = [link];
  }

  const settled = await Promise.allSettled(
    hostUrls.map((u) => resolveHostUrl(u, signal, providerContext, isDownload))
  );

  const streams = [];
  const seen = new Set();
  for (const r of settled) {
    if (r.status !== "fulfilled" || !Array.isArray(r.value)) continue;
    for (const s of r.value) {
      const streamUrl = s?.link || s?.url;
      if (!streamUrl || seen.has(streamUrl)) continue;
      seen.add(streamUrl);
      streams.push(s);
    }
  }

  return streams;
};
