"use strict";

const { BASE_URL, fetchWithProxyFallback } = require("./http");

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

  const res = await fetchWithProxyFallback(pageUrl, {
    axios,
    signal,
    providerContext,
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
