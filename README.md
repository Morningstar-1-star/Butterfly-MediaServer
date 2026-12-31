# Butterfly MediaServer v2.3

Lightweight Node.js companion server for **[Butterfly](https://github.com/Morningstar-1-star/Butterfly-)**.

## Render Settings
- **Build:** `npm install && npm run build`
- **Start:** `npm start`

## Key Features
- **Always-latest `yt-dlp`** downloaded automatically at build time (`setup-vega.js`), with local plugin loading (`./yt-dlp-plugins/`, including `noodlemagazine.py`).
- **Hstream hentai routes:** `/hstream/feed`, `/hstream/search?q=`, `/hstream/resolve?slug=`.
- **Sextb routes:** `/sextb/feed`, `/sextb/search`, `/sextb/resolve`, `/sextb/hls-proxy`.
- **OlaMovies proxy (`v8.olamovies.mov`):** set `OLA_PROXY_URL` and `OLA_PROXY_KEY` if Render's datacenter IP is blocked.
- **TMDB & Unified search:** `/tmdb/*`, `/unified`, `/providers`, `/search/:provider`, `/meta/:provider`, `/episodes/:provider`, `/stream/:provider`, `/resolve/:provider`.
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

> **Note:** If `*.onrender.com` fails to resolve (`0.0.0.0` / `::`), Butterfly automatically falls back to DNS-over-HTTPS (`SecureDnsManager`).
