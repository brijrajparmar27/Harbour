# Harbour — System Architecture & Site Integration Proposal

## 1. Executive Summary

Harbour is designed with a clean separation between **site-specific discovery/extraction** and **site-agnostic media playback, caching, QoS, and downloading**. Because the Electron UI, SQLite persistence, thumbnail proxy, preview proxy, Cloudflare clearance solver, and HLS/MP4/direct-file download engines already operate on normalized metadata and stream descriptors, integrating a new site requires **no changes to the downloader, player, database schema, or React browse UI**.

Most compatible websites only require a ~80–150 line Python site adapter, a stream resolver entry, and a handful of static registry/host mappings.

---

## 2. How the Current System Works

Harbour splits responsibilities across two runtimes connected over an authenticated local WebSocket and HTTP channel:

### 2.1 Electron Main, Preload & React Renderer (`src/`)
* **Renderer (`src/renderer/`)**: React 19 UI (`App.tsx`, `VideoGrid.tsx`, `VideoPlayerPage.tsx`, `EromePage.tsx`, `DownloadsPage.tsx`) using TanStack Query/Virtual, Zustand, and `hls.js`. It communicates with Main strictly through the context-isolated `window.api` bridge (`HarbourApi` in `src/preload/index.ts`).
* **Main Process (`src/main/index.ts`)**:
  * Registers custom protocols: `thumb://` (`src/main/media/thumb-protocol.ts`) for disk-cached thumbnails with per-site `Referer` headers, and `media://` (`src/main/media/media-protocol.ts`) for local file playback.
  * Manages SQLite (`harbour.db` via `better-sqlite3`) for browse cache, bookmarks (with FTS5 trigram search), watch history, download checkpoints, settings, and per-site Cloudflare sessions.
  * Supervises the Python sidecar (`SidecarSupervisor`) and orchestrates dual-lane download queues (`QueueManager` in `src/main/jobs/queue-manager.ts`).
  * Runs an isolated `persist:cf` `BrowserWindow` (`src/main/cf/challenge-window.ts`) whenever the sidecar returns `CF_CHALLENGE_REQUIRED`. Once `cf_clearance` is obtained, cookies and `User-Agent` are persisted to SQLite and replayed to the sidecar via `sync_config`.

### 2.2 Python Sidecar (`sidecar/`)
* **Server & Dispatcher (`sidecar/main.py`)**: `aiohttp` WebSocket + HTTP server handling commands (`sites.list`, `sites.categories`, `sites.probe`, `browse`, `search`, `metadata`, `resolve`, `download.start/pause/cancel`, `preview.start/stop/qos`, `erome.*`) defined in `src/shared/ws-protocol.ts`.
* **HTTP Pools & Anti-Bot Layer (`sidecar/http_pools.py`, `sidecar/sites/crawler_utils.py`)**:
  * `InteractivePool` (32 connections, short timeout) and `BulkPool` use `curl_cffi.requests.AsyncSession(impersonate="chrome")` for browser-accurate TLS/HTTP2 fingerprints.
  * `RuntimeConfigStore` stores proxy settings and per-site Cloudflare cookies/UA synced from Electron Main.
  * `fetch_with_mirrors()` rotates through `MIRRORS[site_key]`, detects Cloudflare interstitials (`is_cf_interstitial()`), retries with harvested `cf_clearance` overrides, and raises `CfChallengeRequiredError` or `MirrorsBlockedError` if all mirrors fail.
* **Site Adapter Layer (`sidecar/sites/`)**:
  * `registry.py` exposes `ADAPTERS`, `SITE_META`, `get_categories()`, `browse_site()`, `search_site()`, and `probe_site()`.
  * Each adapter (`jabletv.py`, `missav.py`, `supjav.py`, `hanime1.py`, `hanimetv.py`, `tnaflix.py`) outputs normalized `VideoCard` dictionaries (`url`, `site_name`, `code`, `title`, `thumbnail`, `duration`).
  * `metadata_fetcher.py` fetches rich watch-page metadata (actresses, studio, tags, release date, duration, code) with an in-memory cache.
* **Stream Resolution Layer (`sidecar/sites/url_handlers.py`)**:
  * `is_supported_url()` and `resolve_stream()` take any video page URL and `resolution_pref`, returning a normalized stream payload:
    ```python
    {
        "site_key": str,
        "site_name": str,
        "title": str,
        "thumbnail": str,
        "m3u8_url": Optional[str],
        "direct_url": Optional[str],
        "headers": Dict[str, str],          # e.g., Referer / Origin
        "needs_fake_header_strip": bool,    # PNG/fake-header TS wrapper stripping
    }
    ```
  * Shared utilities in `crawler_utils.py` and `url_handlers.py` already solve common obfuscations: `unpack_js_eval()` (Dean Edwards `eval(function(p,a,c,k,e,d)...)`), `select_m3u8_variant()`, `select_mp4_source()`, and `_streamtape_direct_url()`.
  * *Special cases already handled*: `hanimetv` delegates obfuscated stream extraction to a sandboxed JS worker in Main (`src/main/extractors/hanimetv-worker.ts` / `hanimetv-vm.ts`); `erome` uses `erome_service.py` + `sites/erome.py` for multi-item image/video albums.
* **Preview Proxy & QoS (`sidecar/preview_proxy.py`, `sidecar/qos.py`)**:
  * Streams HLS and direct MP4 to `hls.js` / `<video>` via localhost HTTP with a 64 MB LRU `SegmentCache`, lookahead prefetching, on-the-fly fake header/PNG wrapper stripping, and automatic `BulkQosGovernor` throttling during buffering.
* **Download Engines (`sidecar/downloader/`)**:
  * `HlsDownloadJob` (`hls_engine.py`): Concurrent sliding-window `.ts` / `.fmp4` segment downloads, AES-128-CBC decryption, fake-header stripping, periodic SQLite checkpointing, and FFmpeg remuxing (`-movflags +faststart`).
  * `Mp4DownloadJob` (`mp4_engine.py`): Multi-worker HTTP `Range` chunk downloading (4 MB chunks + bitmask checkpointing) with sequential fallback.
  * `DirectFileDownloadJob` (`direct_file_engine.py`): Single-GET streaming for album images/videos with `Content-Length` skip checks.

---

## 3. Why Certain Sites Can Be Integrated With Minimal Work

Because every downstream subsystem (`PreviewProxy`, `HlsDownloadJob`, `Mp4DownloadJob`, `DirectFileDownloadJob`, `thumb://`, bookmarks, history, and `VideoGrid`) only depends on the normalized card and resolved stream payload, **a site is "low-effort" if it meets four criteria**:

1. **No DRM (Widevine / FairPlay)**: Streams are standard HLS (`.m3u8`, optionally AES-128) or progressive `.mp4` / image files.
2. **Server-rendered HTML or embedded JSON/REST API**: Browse/search listings and watch pages can be parsed with `BeautifulSoup` (`lxml`), regex, or `resp.json()` without running a headless browser or a custom JS VM per request.
3. **Standard anti-bot profile**: Either unprotected, TLS-fingerprint checked (handled by `curl_cffi` `impersonate="chrome"`), or Cloudflare-protected (handled by Harbour's existing `persist:cf` challenge window).
4. **Static or simple-token stream URLs**: Stream URLs appear directly in HTML/JSON, in `eval(function(p,a,c,k,e,d)...)` packed JS (`unpack_js_eval`), or via an already-supported embed host (e.g., Streamtape).

### Minimal Integration Footprint Per New Video Site

Adding a full Browse + Search + Preview + Download site typically touches only:

| Layer | File | Change Required |
| --- | --- | --- |
| Site Adapter | `sidecar/sites/<site>.py` | Define `CATEGORIES`, `page_url()`, `search()`, and `fetch_page()` (~80–130 lines) |
| Stream Resolver | `sidecar/sites/url_handlers.py` | Add `_resolve_<site>()`, URL regex in `is_supported_url()`, and dispatch in `resolve_stream()` |
| Site Registry | `sidecar/sites/registry.py` | Register in `ADAPTERS`, `SITE_META`, and `aliases` |
| Mirror & Key Map | `sidecar/sites/crawler_utils.py` | Add host list to `MIRRORS` and matching branch in `site_key_from_url()` |
| Metadata *(optional)* | `sidecar/sites/metadata_fetcher.py` | Add site-specific tag/cast parser (otherwise `_parse_generic_meta` handles `og:title`/`og:image`) |
| Electron Main Maps | `src/main/index.ts`, `src/main/cf/challenge-window.ts` | Add entry to `DEFAULT_SITES`, `siteKeyFromName()`, and `siteKeyFromHost()` |

---

## 4. Recommended Well-Known Sites & Technical Reasoning

### Group A — Mainstream Tube Sites (Lowest Effort, Closest to `tnaflix.py`)

| Site | Why It Is Easy in Harbour | Expected Extraction Mechanism |
| --- | --- | --- |
| **XVideos / XNXX** | Both share the same lightweight static HTML template with no Cloudflare gate. Browse/search cards have clean titles, thumbs, and durations, and watch pages embed stream URLs as plain JS string literals (`html5player.setVideoUrlHigh`, `html5player.setVideoHLS`). | `BeautifulSoup` for cards; 2–3 regexes on the watch page HTML yielding both HLS (`.m3u8`) and direct MP4. |
| **xHamster** | Rather than fragile DOM scraping, both browse and watch pages embed a structured `window.initials = {...};` JSON payload inside a `<script>` tag containing video lists, thumbnails, durations, tags, and HLS/MP4 URLs. | Extract JSON via regex + `json.loads()`, then map directly to `VideoCard` and `resolve_stream()` dicts. |
| **Eporner** | Exposes a **public JSON search/listing API** (`/api/v2/video/search/`) returning paginated videos with titles, thumbnails, durations, and URLs, eliminating HTML parsing for browse/search. Watch pages expose clean MP4/HLS sources. | `interactive_pool.get()` on `/api/v2/video/search/` for browse/search; HTML/JSON extraction on watch page for MP4/HLS. |
| **SpankBang** | Watch pages embed a `stream_data` JS/JSON dictionary containing `m3u8` and multi-resolution MP4s (`240p`, `480p`, `720p`, `1080p`, `4k`). Cloudflare protection is already solved by `fetch_with_mirrors()` + `solveCloudflareChallenge()`. | `BeautifulSoup` for cards + regex/JSON extraction of `stream_data`, fed directly into `select_mp4_source()`. |
| **RedTube / YouPorn** | Both share the MindGeek/Aylo `mediaDefinition` JSON structure in watch-page HTML, exposing multi-quality MP4/HLS endpoints. Browse/search pages are standard server-rendered HTML grids. | One shared `mediaDefinition` helper can power both sites with minimal site-specific card selectors. |
| **Pornhub** | Browse/search are server-rendered HTML, and watch pages embed a `flashvars_*` JSON object containing `mediaDefinitions` (HLS + MP4). Requires only `curl_cffi` + an age/cookie header and occasional CDN URL refresh (already supported by `HlsDownloadJob`/`Mp4DownloadJob` re-resolution on `403`/`410`). | `BeautifulSoup` card parser + `flashvars` JSON extraction. |

---

### Group B — JAV / AV Sites (Closest to `jable.tv`, `missav.py`, `supjav.py`)

| Site | Why It Is Easy in Harbour | Expected Extraction Mechanism |
| --- | --- | --- |
| **Promoting Existing `url_handlers.py` Sites** (`ThisAV`, `PigAV`, `85Tube`, `91Porn`, `JavdbLive`, `PornTW`, `PornHK`, `MIEN321`, `Seselah`) | **Stream resolution is already implemented and tested** in `sidecar/sites/url_handlers.py` (`_CCCDN_PATTERNS`, `_JAVDB_MIRROR_PATTERNS`, `_resolve_mien321`, `_resolve_seselah`). Only browse/search card parsing is missing. | Add a ~60–80 line listing/search adapter per site and register it in `registry.py` and `DEFAULT_SITES`. |
| **JavBangers / CableAV** | Built on the same Kernel Video Sharing (KVS) template family used by JableTV/TnaFlix (`list_videos` grids, `kt_player` flashvars/MP4/m3u8 config). | Nearly identical card selectors and URL pagination (`from` / numeric path) to `jabletv.py`. |
| **123AV / JavGuru / Netflav** | Standard server-rendered HTML listings + video codes in titles (`extract_video_code()` works out of the box). Streams use either direct `.m3u8`, Dean Edwards `p,a,c,k,e,d` packing, or Streamtape embeds. | Reuse `unpack_js_eval()` from `crawler_utils.py` and extract `_streamtape_direct_url()` from `url_handlers.py` into a shared helper. |

---

### Group C — Hentai / Anime Sites (Closest to `hanime1.py`)

| Site | Why It Is Easy in Harbour | Expected Extraction Mechanism |
| --- | --- | --- |
| **Rule34Video** | Uses the KVS tube layout (matching `jabletv.py`/`tnaflix.py`) with direct `<video><source>` / `kt_player` multi-resolution MP4 URLs and no custom JS-VM obfuscation. | `BeautifulSoup` grid parser + `select_mp4_source()`. |
| **HentaiMama / AnimeIDHentai** | WordPress-based HTML grids with predictable category/search URLs and embedded players serving plain `.m3u8` or `.mp4` streams. | `BeautifulSoup` parser + iframe/player `.m3u8` regex extraction. |

---

### Group D — Album & Creator Dump Sites (Closest to `erome.py` + `DirectFileDownloadJob`)

Because Harbour already implements album browsing, media previews, and folder-organized batch downloads (`<Download Dir>/albums/<album>/`) for Erome:

| Site | Why It Is Easy in Harbour | Expected Extraction Mechanism |
| --- | --- | --- |
| **Kemono / Coomer** | Provides an official, unauthenticated JSON REST API (`/api/v1/posts`, `/api/v1/<service>/user/<id>`) returning post titles, thumbnails, image attachments, and MP4/WebM files. Zero HTML scraping required. | Thin `aiohttp`/`curl_cffi` JSON client mapping posts into album items for `DirectFileDownloadJob`. |
| **Bunkr / CyberDrop** | Album pages list direct image and MP4 assets cleanly in HTML/JSON; matches Harbour’s `DirectFileDownloadJob` model (`output_path` per media file, `Content-Length` skip-if-exists). | `BeautifulSoup` album parser + `DirectFileDownloadJob` (plus a small token/XOR decrypt helper for Bunkr CDN URLs). |
| **Pixeldrain** | Offers clean `/api/list/<id>` and `/api/file/<id>/info` JSON APIs returning direct file download URLs (`https://pixeldrain.com/api/file/<id>?download`). | Ideal as a lightweight URL-paste resolver in `url_handlers.py`. |

---

## 5. Sites That Are *Not* Low-Effort (Scope Boundary)

To keep maintenance predictable, avoid sites with:
* **Widevine / FairPlay DRM or encrypted DASH/CMAF** — Incompatible with `HlsDownloadJob` (`m3u8` + AES-128-CBC + FFmpeg) and `hls.js` without CDM decryption.
* **Custom obfuscated JS runtimes** — Sites requiring per-request JS execution (similar to why `hanime.tv` needed a dedicated Node `vm` worker in `src/main/extractors/hanimetv-vm.ts`).
* **Per-video interactive CAPTCHA/Turnstile gates** — Unlike domain-level `cf_clearance` (which `persist:cf` caches once per host), per-API-call Turnstile tokens interrupt batch downloads.
* **Fast-churn mainstream platforms (YouTube, Twitch, TikTok, Instagram)** — Better handled by optionally bundling `yt-dlp` as a fallback resolver in `url_handlers.py` rather than maintaining custom `curl_cffi` extractors.

---

## 6. Suggested Implementation Order

1. **Quickest immediate wins**: Promote 2–3 already-resolved `url_handlers.py` sites (`ThisAV`, `PigAV`, `JavdbLive`) and add **XVideos** + **xHamster** (cleanest HTML/JSON patterns, zero new dependencies).
2. **Next wave**: **Eporner** (JSON search API) + **SpankBang** (exercises existing Cloudflare solver + multi-res MP4) + **Rule34Video** (KVS template).
3. **Album expansion**: **Kemono / Coomer** JSON API adapter reusing the `EromePage` / `DirectFileDownloadJob` pipeline (with a generic album provider interface abstracted from `erome_service.py`).
