"use strict";

const { BASE_URL, fetchWithProxyFallback } = require("./http");

exports.getMeta = async function ({ link, signal, providerContext }) {
  const { axios, cheerio } = providerContext;
  const url = link.startsWith("http") ? link : new URL(link, `${BASE_URL}/`).href;
  const res = await fetchWithProxyFallback(url, { axios, signal, providerContext });

  const $ = cheerio.load(res.data);
  const title =
    $("h1.entry-title, h1.post-title, h1").first().text().trim() ||
    $('meta[property="og:title"]').attr("content")?.trim() ||
    "ToonWorld4All";

  const image =
    $('meta[property="og:image"]').attr("content") ||
    $(".entry-content img, .post-content img").first().attr("src") ||
    "";

  const synopsis =
    $('meta[property="og:description"]').attr("content") ||
    $(".entry-content p").first().text().trim() ||
    "";

  const hasEpisodes =
    $('a[href*="archive.toonworld4all"]').length > 0 ||
    /season|episode|\bs\d+/i.test(title);

  const linkList = [
    {
      title: hasEpisodes ? "Episodes" : "Watch / Download",
      episodesLink: url,
      quality: title.match(/\b(480p|720p|1080p|2160p|4K)\b/i)?.[0] || "HD",
    },
  ];

  return {
    title,
    synopsis,
    image,
    imdbId: "",
    type: hasEpisodes ? "series" : "movie",
    linkList,
    webUrl: url,
  };
};
