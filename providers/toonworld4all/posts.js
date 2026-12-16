"use strict";

const BASE_URL = "https://toonworld4all.me";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function getHeaders(providerContext) {
  return {
    "User-Agent": DEFAULT_UA,
    ...(providerContext?.commonHeaders || {}),
    Referer: `${BASE_URL}/`,
  };
}

function parsePosts($) {
  const catalog = [];
  const seen = new Set();

  $("article").each((_, el) => {
    const a = $(el).find("a[href]").first();
    const titleEl = $(el).find("h1, h2, h3, h4").first();
    const href = a.attr("href");
    const title = titleEl.text().trim() || a.attr("title")?.trim() || "";

    if (!href || !title) return;
    if (
      seen.has(href) ||
      href.includes("how-to-download") ||
      href.includes("anime-shows-list")
    ) {
      return;
    }
    seen.add(href);

    const img = $(el).find("img").first();
    let image =
      img.attr("data-lazy-src") ||
      img.attr("data-src") ||
      (img.attr("data-srcset") || img.attr("srcset") || "")
        .split(",")[0]
        .trim()
        .split(/\s+/)[0] ||
      img.attr("src") ||
      "";

    if (image.startsWith("data:")) image = "";
    if (image) {
      try {
        image = new URL(image, `${BASE_URL}/`).href;
      } catch {}
    }

    catalog.push({
      title,
      link: href.startsWith("http") ? href : new URL(href, `${BASE_URL}/`).href,
      image,
    });
  });

  return catalog;
}

exports.getPosts = async function ({
  filter = "",
  page = 1,
  signal,
  providerContext,
}) {
  const { axios, cheerio } = providerContext;
  const cleanFilter = String(filter || "").replace(/\/+$/, "");
  const pagePath = page > 1 ? `/page/${page}/` : "/";
  const url = `${BASE_URL}${cleanFilter}${pagePath}`;
  const res = await axios.get(url, {
    headers: getHeaders(providerContext),
    signal,
    timeout: 15000,
  });
  return parsePosts(cheerio.load(res.data));
};

exports.getSearchPosts = async function ({
  searchQuery,
  page = 1,
  signal,
  providerContext,
}) {
  const { axios, cheerio } = providerContext;
  const q = encodeURIComponent(String(searchQuery || "").trim());
  const url =
    page > 1 ? `${BASE_URL}/page/${page}/?s=${q}` : `${BASE_URL}/?s=${q}`;
  const res = await axios.get(url, {
    headers: getHeaders(providerContext),
    signal,
    timeout: 15000,
  });
  return parsePosts(cheerio.load(res.data));
};
