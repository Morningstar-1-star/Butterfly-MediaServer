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

function getProxyConfig() {
  const proxyUrl = (
    process.env.TW4A_PROXY_URL ||
    process.env.OLA_PROXY_URL ||
    process.env.SEXT_PROXY_URL ||
    ""
  )
    .trim()
    .replace(/\/+$/, "");
  const proxyKey = (
    process.env.TW4A_PROXY_KEY ||
    process.env.OLA_PROXY_KEY ||
    process.env.SEXT_PROXY_KEY ||
    ""
  ).trim();
  return { proxyUrl, proxyKey };
}

async function fetchWithProxyFallback(url, { axios, signal, providerContext, responseType }) {
  const headers = getHeaders(providerContext);
  try {
    return await axios.get(url, {
      headers,
      signal,
      timeout: 8000,
      ...(responseType ? { responseType } : {}),
    });
  } catch (err) {
    const status = err?.response?.status;
    const { proxyUrl, proxyKey } = getProxyConfig();
    if (proxyUrl && (!status || status === 403 || status === 429 || status >= 500)) {
      const proxied = `${proxyUrl}/?url=${encodeURIComponent(url)}`;
      return await axios.get(proxied, {
        headers: {
          ...headers,
          ...(proxyKey ? { "x-proxy-key": proxyKey } : {}),
        },
        signal,
        timeout: 12000,
        ...(responseType ? { responseType } : {}),
      });
    }
    throw err;
  }
}

function decodeEntities(str, cheerio) {
  if (!str) return "";
  try {
    return cheerio.load(`<span>${str}</span>`)("span").text().trim();
  } catch {
    return String(str).replace(/&#038;/g, "&").replace(/&amp;/g, "&").trim();
  }
}

function parseWpJsonPosts(data, cheerio) {
  if (!Array.isArray(data)) return [];
  const catalog = [];
  const seen = new Set();

  for (const item of data) {
    const href = item?.link;
    const rawTitle = item?.title?.rendered || "";
    const title = decodeEntities(rawTitle, cheerio);
    if (!href || !title || seen.has(href)) continue;
    if (href.includes("how-to-download") || href.includes("anime-shows-list")) continue;
    seen.add(href);

    const html = item?.content?.rendered || "";
    let image = "";
    const imgMatch = html.match(/<img[^>]+(?:data-lazy-src|data-src|src)="([^"]+)"/i);
    if (imgMatch && imgMatch[1] && !imgMatch[1].startsWith("data:")) {
      try {
        image = new URL(imgMatch[1], `${BASE_URL}/`).href;
      } catch {
        image = imgMatch[1];
      }
    }

    catalog.push({ title, link: href, image });
  }
  return catalog;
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

  if (!cleanFilter) {
    try {
      const wpUrl = `${BASE_URL}/wp-json/wp/v2/posts?page=${page}&per_page=15&_fields=id,title,link,content`;
      const wpRes = await fetchWithProxyFallback(wpUrl, { axios, signal, providerContext });
      const parsed = parseWpJsonPosts(wpRes.data, cheerio);
      if (parsed.length) return parsed;
    } catch {}
  }

  const pagePath = page > 1 ? `/page/${page}/` : "/";
  const url = `${BASE_URL}${cleanFilter}${pagePath}`;
  const res = await fetchWithProxyFallback(url, { axios, signal, providerContext });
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

  // Fast path: WP REST JSON (usually ~1s and often bypasses HTML-only challenges)
  try {
    const wpUrl = `${BASE_URL}/wp-json/wp/v2/posts?search=${q}&page=${page}&per_page=15&_fields=id,title,link,content`;
    const wpRes = await fetchWithProxyFallback(wpUrl, { axios, signal, providerContext });
    const parsed = parseWpJsonPosts(wpRes.data, cheerio);
    if (parsed.length) return parsed;
  } catch {}

  const url =
    page > 1 ? `${BASE_URL}/page/${page}/?s=${q}` : `${BASE_URL}/?s=${q}`;
  const res = await fetchWithProxyFallback(url, { axios, signal, providerContext });
  return parsePosts(cheerio.load(res.data));
};
