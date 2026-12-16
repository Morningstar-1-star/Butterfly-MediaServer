"use strict";

const BASE_URL = "https://toonworld4all.me";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

exports.getMeta = async function ({ link, signal, providerContext }) {
  const { axios, cheerio } = providerContext;
  const url = link.startsWith("http") ? link : new URL(link, `${BASE_URL}/`).href;
  const res = await axios.get(url, {
    headers: {
      "User-Agent": DEFAULT_UA,
      ...(providerContext?.commonHeaders || {}),
      Referer: `${BASE_URL}/`,
    },
    signal,
    timeout: 15000,
  });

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
