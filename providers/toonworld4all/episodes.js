"use strict";

const BASE_URL = "https://toonworld4all.me";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function formatEpisodeTitle(href, fallbackText, index) {
  const m = href.match(/(\d+x\d+)/i);
  if (m) return `Episode ${m[1]}`;
  const clean = String(fallbackText || "")
    .replace(/watch\/download/gi, "")
    .trim();
  return clean || `Episode ${index + 1}`;
}

exports.getEpisodes = async function ({ url, signal, providerContext }) {
  const { axios, cheerio } = providerContext;
  const pageUrl = url.startsWith("http")
    ? url
    : new URL(url, `${BASE_URL}/`).href;

  const res = await axios.get(pageUrl, {
    headers: {
      "User-Agent": DEFAULT_UA,
      ...(providerContext?.commonHeaders || {}),
      Referer: `${BASE_URL}/`,
    },
    signal,
    timeout: 15000,
  });

  const $ = cheerio.load(res.data);
  const content = $(
    ".entry-content, .post-content, article, main"
  ).first();
  const scope = content.length ? content : $.root();

  const episodes = [];
  const seen = new Set();

  scope.find("a[href]").each((_, el) => {
    const href = $(el).attr("href") || "";
    if (!href || seen.has(href)) return;

    const isArchive = /archive\.toonworld4all/i.test(href);
    const isDirectHost = /(hubcloud|gdflix|gdtot|filepress|streamwish|vidhide)/i.test(
      href
    );
    if (!isArchive && !isDirectHost) return;

    seen.add(href);
    const label = $(el).closest("p, li, div").text().trim();
    episodes.push({
      title: formatEpisodeTitle(href, label || $(el).text(), episodes.length),
      link: href.startsWith("http") ? href : new URL(href, pageUrl).href,
    });
  });

  return episodes;
};
