"use strict";

const BASE_URL = "https://toonworld4all.me";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function getHeaders(providerContext, referer = `${BASE_URL}/`) {
  return {
    "User-Agent": DEFAULT_UA,
    ...(providerContext?.commonHeaders || {}),
    Referer: referer,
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

async function fetchWithProxyFallback(
  url,
  { axios, signal, providerContext, referer = `${BASE_URL}/`, timeout = 10000 }
) {
  const headers = getHeaders(providerContext, referer);
  try {
    return await axios.get(url, { headers, signal, timeout });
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
      });
    }
    throw err;
  }
}

module.exports = {
  BASE_URL,
  DEFAULT_UA,
  getHeaders,
  fetchWithProxyFallback,
};
