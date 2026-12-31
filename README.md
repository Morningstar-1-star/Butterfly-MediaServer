# Butterfly MediaServer v2.4

Lightweight Node.js companion server for **[Butterfly](https://github.com/Morningstar-1-star/Butterfly-)**, trimmed to support Butterfly's 12 curated sources only.

## Render Settings
- **Build:** `npm install && npm run build`
- **Start:** `npm start`

## Key Features
- **Always-latest `yt-dlp`** downloaded automatically at build time (`setup-vega.js`) — supports Dailymotion, Bilibili, Pornhub, xHamster, Eporner, SpankBang, Archive.org, Tencent, and Beeg fallbacks.
- **Sextb routes:** `/sextb/feed`, `/sextb/search`, `/sextb/resolve`, `/sextb/hls-proxy`.
- **OlaMovies & MoviesMod:** OlaMovies proxy (`v8.olamovies.mov`, `OLA_PROXY_URL`/`OLA_PROXY_KEY`) plus Nuvio/Vega movie resolvers (`/nuvio/resolve`, `/search/:provider`, `/resolve/:provider`).
- **TMDB & Unified search:** `/tmdb/*`, `/unified`, `/providers`, `/meta/:provider`, `/episodes/:provider`, `/stream/:provider`.
- **Health & diagnostics:** `/health`, `/status`, `/ytdlp/health`.

## Environment Variables
| Name | Required | Purpose |
|---|---|---|
| `TMDB_API_KEY` | Yes (for TMDB) | TMDB v3 key or v4 token |
| `OLA_PROXY_URL` / `OLA_PROXY_KEY` | Optional | Cloudflare Worker proxy for `olamovies.*` / `ol-am.top` |
| `SEXT_PROXY_URL` / `SEXT_PROXY_KEY` | Optional | Cloudflare Worker fallback for `/sextb/*` |
| `APP_KEY` | Optional | Protects non-health routes with `x-app-key` header |
| `STREMIO_ADDONS` | Optional | Comma-separated direct-link addon manifests |
| `DEBUG_TOKEN` | Optional | Enables `/debug-ola?token=...` |

> **Note:** Removed legacy `hstream.js`, `toonworld4all`, and `noodlemagazine.py` to keep the server clean and focused on the active 12-source catalog.
