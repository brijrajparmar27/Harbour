# Harbour — Architecture Refactor, Navigation Redesign & 9-Site Integration Spec

You are working in `/Users/brijraj/streamer/harbour` (Electron + React 19 + TypeScript + SQLite `better-sqlite3`, paired with an async Python `aiohttp` + `curl_cffi` sidecar).

Execute this work cleanly across **5 verified phases**:
* **Phase 0:** Single-source-of-truth Python manifest, startup sync race fix, per-site concurrency/rate-limit guardrails, sequential MP4 refresh fix, generic `/internal/media?site=...` proxy, shared extractors, and fixing the broken `test_erome.py` fixture.
* **Phase 1:** Navigation & Home redesign (5 content tabs: `Jav`, `Hentai`, `Albums`, `Desi`, `Classic`; unified `Home` grid; per-site enable/disable toggles in `SettingsPage.tsx`).
* **Phase 2:** Video Sites Wave 1 (`PigAV` on `pigav.com`, `RedTube`, `YouPorn`, `HentaiMama`, `AnimeIDHentai`).
* **Phase 3:** Video Sites Wave 2 (`JavBangers`, `Eporner`, `SpankBang`).
* **Phase 4:** Generalized Album downloads + `Coomer` (`Creator → Posts → Attachments` inside the combined `Albums` tab) + Verification & Live Canary Suite.

---

## Strict Guardrails & Codebase Contracts

* **In-scope sites ONLY (16 total across app):**
  * **Jav:** `jable` *(existing)*, `missav` *(existing)*, `supjav` *(existing)*, **`pigav`** (`pigav.com`), **`javbangers`**
  * **Hentai:** `hanime1` *(existing)*, `hanimetv` *(existing)*, **`hentaimama`**, **`animeidhentai`**
  * **Classic:** `tnaflix` *(existing)*, **`redtube`**, **`youporn`**, **`eporner`**, **`spankbang`**
  * **Albums:** `erome` *(existing)*, **`coomer`**
  * **Desi:** *(no sites yet — Coming Soon view)*
* **Exact Data Contracts (DO NOT BREAK):**
  * `VideoCard` (`src/shared/ipc.ts`): `{ url, site_name, title, thumbnail, duration, code?, date?, author?, views?, tags? }`. **`duration` MUST be a formatted string** (e.g. `"12:34"` or `""`), never integer seconds.
  * SQLite (`harbour.db` in `src/main/db/sqlite.ts`): Do NOT add schema migrations; `site_name`, `site_key`, and `settings` are already unconstrained `TEXT`, and `downloads` already stores `page_url`, `resolved_url`, `resolved_headers`, and `resolved_at`.
  * `thumb://` (`src/main/media/thumb-protocol.ts`): Already proxies cache misses to Python `/internal/thumb`, which already applies `runtime_config.get_cf_override(site, host)` + `referer_for_site()`. Do **not** rewrite `thumb-protocol.ts` to read SQLite or `persist:cf`.
  * `metadata_fetcher.py`: Currently has zero callers in `src/`. Do not invent unused metadata UI flows.
* **No heavyweight dependencies:** Use only existing stack (`curl_cffi`, `BeautifulSoup` + `lxml`, `aiohttp`, stdlib). Do NOT add Playwright, `yt-dlp`, ESLint, Vitest, or JS VMs.
* **No blind selectors:** Inspect live responses from every target site (especially `https://pigav.com/`, `RedTube`, `YouPorn`, `HentaiMama`, `AnimeIDHentai`, `JavBangers`, `Eporner`, `SpankBang`, `Coomer`) before writing parsers. If a live site differs from an expected pattern (e.g., if `pigav.com` uses a different player than CCCDN), adapt to the real live structure and report the discrepancy.
* **Verification commands:**
  * TypeScript: `npm run typecheck` (`tsc --noEmit`) and `npm run build` (`electron-vite build`).
  * Python: `.venv/bin/python -m pytest sidecar/tests/ -v` (must exit `0` with zero failures after Phase 0).

---

## Phase 0: Manifest Unification, Startup Sync Fix, Concurrency & Test Baseline

### 0.1 Fix Existing Broken `test_erome.py` Baseline
* `sidecar/tests/test_erome.py:13` currently fails with `FileNotFoundError` because `ERO_FIXTURE` points to external path `/Users/brijraj/streamer/Ero/tests/fixtures/album.html`.
* Create `sidecar/tests/fixtures/erome_album.html` containing a valid minimal Erome album HTML fixture matching what the test asserts, and point `ERO_FIXTURE` in `sidecar/tests/test_erome.py` to `Path(__file__).parent / "fixtures" / "erome_album.html"`.
* Verify `.venv/bin/python -m pytest sidecar/tests/ -v` passes 100% before proceeding.

### 0.2 Single-Source-of-Truth Python Site Manifest
Eliminate duplicated site metadata across `src/main/index.ts`, `src/main/cf/challenge-window.ts`, `src/main/jobs/queue-manager.ts`, `sidecar/sites/registry.py`, `sidecar/sites/crawler_utils.py`, and `sidecar/http_pools.py`.

1. **Python (`sidecar/sites/manifest.py` + `registry.py`):**
   * Define a typed `SiteManifest` dataclass for every registered site (including `erome`, `coomer`, and all video sites):
     * `key: str` (keep `"jable"` canonical with `"jabletv"` alias)
     * `name: str`
     * `kind: Literal["video", "album"]`
     * `category: Literal["jav", "hentai", "classic", "albums", "desi"]`
     * `default_url: str`
     * `mirrors: list[str]`
     * `host_patterns: list[str]` (used for `site_key_from_url`, CF attribution, and `inferSiteName`)
     * `default_referer: str`
     * `supports_cf: bool`
     * `max_concurrent_jobs: int` (Electron `QueueManager` cap: `2` for SpankBang/Coomer, `3` default video, `6` for Erome)
     * `max_concurrent_requests: int` (Python `HostLimiter` cap: `3` Coomer, `4` SpankBang, `8` MissAV/Erome, `16` default)
     * `request_delay_ms: int` (`0` default; `400` Coomer; `500` SpankBang)
   * Update `crawler_utils.py` (`MIRRORS`, `site_key_from_url`) and `http_pools.py` (`referer_for_site`) to read directly from the unified manifest registry.
   * Extend `sites.list` response (`SiteInfo` in `src/shared/ipc.ts` & `src/shared/ws-protocol.ts`) with backward-compatible fields: `kind`, `category`, `mirrors`, `hostPatterns`, `supportsCf`, `maxConcurrentJobs`. Include both `"video"` and `"album"` sites in the manifest payload so Main and Renderer share one truth.

2. **Fix the Startup & Sidecar-Restart Sync Race:**
   * Add `src/main/sites/site-registry.ts` (`SiteRegistryCache`) initialized from `DEFAULT_SITES` as a cold-boot fallback only.
   * In `SidecarSupervisor.start()` (`src/main/sidecar/supervisor.ts`), immediately after `await this.replaySyncConfig()` and **before** emitting `'ready'`, request `sites.list` over WS and hydrate `SiteRegistryCache`. This ensures hydration runs on initial boot and every crash respawn.
   * Update `src/main/index.ts` (`siteKeyFromName`, fallback URLs), `src/main/cf/challenge-window.ts` (`siteKeyFromHost`), and `src/main/jobs/queue-manager.ts` (`inferSiteName`, and `bucket = registry.getKind(siteKey) === 'album' ? 'albums' : 'videos'`) to read from `SiteRegistryCache`.
   * In `src/renderer/App.tsx`: when `sidecarReady` transitions to `true`, invalidate the `['sites']` TanStack Query key so the UI immediately replaces the cold-boot `DEFAULT_SITES` snapshot with live sidecar manifests.

### 0.3 Two-Layer Concurrency, MP4 Refresh & Media Proxy Generalization
1. **Electron `QueueManager` (`src/main/jobs/queue-manager.ts`):**
   * In `tick()`, count active jobs per `site_key` and skip queued candidates whose site is at `manifest.maxConcurrentJobs`, advancing to queued jobs from other sites so one site (e.g., SpankBang or Coomer) cannot monopolize a lane and starve others.
2. **Python `HostLimiter` (`sidecar/http_pools.py`):**
   * Extend `HostLimiter.acquire(url, site_key=...)` to enforce **both** a per-`site_key` semaphore + `request_delay_ms` pacing and the existing per-`netloc` semaphore + shared 429/503 cooldown. This prevents multi-subdomain CDNs (Coomer `n1`–`n4`, SpankBang CDNs) from bypassing throttling.
   * Pass `site_key` from `HlsDownloadJob`, `Mp4DownloadJob`, `DirectFileDownloadJob`, and `fetch_with_mirrors()`.
3. **Sequential MP4 Refresh Fix (`sidecar/downloader/mp4_engine.py`):**
   * Add `403`/`410` URL re-resolution via `self._refresh_url()` inside `_run_sequential_mode()` (matching ranged mode and `HlsDownloadJob`).
4. **Generic `/internal/media` Proxy (`sidecar/erome_service.py` / `sidecar/main.py`):**
   * Parameterize `/internal/media` with `?site=<site_key>` (default `"erome"` for backward compatibility), using `referer_for_site(site, url)` and `runtime_config.get_cf_override(site, host)` for any album site.

### 0.4 Shared Extractor Helpers (`sidecar/sites/`)
* **`aylo_utils.py`**: Extracts and parses `mediaDefinition` JSON blocks from watch-page HTML (RedTube & YouPorn), follows secondary JSON `videoUrl` endpoints when returned, and outputs normalized HLS/MP4 candidates for `select_m3u8_variant()` / `select_mp4_source()`.
* **`kvs_utils.py`**: Shared KVS helpers for `list_videos` HTML grid extraction and `kt_player` URL descrambling (`function/0/` obfuscated `video_url` / `video_alt_url` values decoded using `license_code`).

**Phase 0 Gate:** Run `npm run typecheck`, `npm run build`, and `.venv/bin/python -m pytest sidecar/tests/ -v`. All must pass cleanly before Phase 1.

---

## Phase 1: Navigation Redesign, Unified Home Grid & Settings Site Toggles

Inspect `src/renderer/App.tsx`, `src/renderer/pages/SettingsPage.tsx`, and `src/main/db/repositories.ts` first so changes fit existing styling, routing, and state conventions cleanly.

### 1.1 Five Category Tabs (Replacing `Browse` and `Erome` Tabs)
* Remove the standalone `browse` and `erome` sidebar navigation tabs and replace them with **five category tabs**:
  1. **`Jav`** — Video browse view scoped to enabled sites where `category === 'jav'` (`jable`, `missav`, `supjav`, `pigav`, `javbangers`).
  2. **`Hentai`** — Video browse view scoped to enabled sites where `category === 'hentai'` (`hanime1`, `hanimetv`, `hentaimama`, `animeidhentai`).
  3. **`Albums`** — Combined albums view with a clean top switcher (`Erome | Coomer`, respecting enabled sites in Settings). Renders existing `<EromePage />` when `Erome` is selected and `<CoomerPage />` (placeholder shell in Phase 1, full implementation in Phase 4) when `Coomer` is selected.
  4. **`Desi`** — Clean styled **"Coming Soon"** placeholder view matching Harbour's visual language.
  5. **`Classic`** — Video browse view scoped to enabled sites where `category === 'classic'` (`tnaflix`, `redtube`, `youporn`, `eporner`, `spankbang`).
* Keep utility routes (`Home`, `Downloads`, `Settings`, and player view) intact.
* Within `Jav`, `Hentai`, and `Classic`, preserve per-tab active site selection and category/search state cleanly; if a site is disabled in Settings, fall back automatically to the first enabled site in that tab (or show a helpful empty state linking to Settings if all sites in that tab are disabled).

### 1.2 Unified `Home` Route (Bookmarked + Recently Watched Single Grid)
* Update the `Home` view to merge **Bookmarked** and **Recently Watched** items into a **single unified `VideoGrid`** (not separated into distinct sections).
* Deduplicate by `url` (if an item is both bookmarked and in watch history, show it once and preserve its bookmarked state/metadata).
* Sort by most recent activity timestamp (`Math.max(viewed_at ?? 0, created_at ?? 0)` descending).
* Preserve existing search/filtering (such as FTS5 bookmark search or filter pills if currently present on Home/Bookmarks) without regressing bookmark toggle, play, or download actions on cards.

### 1.3 Per-Site Enable / Disable Toggles in `SettingsPage.tsx`
* Persist `disabledSites: string[]` in SQLite `settings` table (via existing settings get/set IPC & repository).
* Add a **"Sites & Sources"** section in `SettingsPage.tsx` grouping all registered sites by category (`Jav`, `Hentai`, `Classic`, `Albums`) with toggle switches.
* Disabled sites are hidden from their category tab's site switcher (and excluded from default landing selection) immediately upon toggling, while still allowing direct URL paste resolution if desired.

**Phase 1 Gate:** Run `npm run typecheck` and `npm run build` — verify zero errors and confirm all existing 7 sites render cleanly under the new tabs.

---

## Phase 2: Video Sites — Wave 1

Follow the existing adapter module contract (`SITE_KEY`, `SITE_NAME`, `CATEGORIES`, `page_url()`, `search_url()`, `fetch_page()`, `search()`, plus `SiteManifest`), wire `sidecar/sites/url_handlers.py`, and add offline fixture tests under `sidecar/tests/fixtures/`.

### 2.1 PigAV (`pigav`, category: `jav`, domain: `pigav.com`)
* Inspect live HTML from `https://pigav.com/` (categories, pagination, search, and a watch page).
* Update `MIRRORS["pigav"]` and URL patterns to `pigav.com` (keeping `www.pigav.com`).
* Check whether `pigav.com` still matches `_resolve_cccdn()` (`p.<node>.cccdn.xyz` / `v.m3u8`). Reuse `_resolve_cccdn()` if it matches; if `pigav.com` uses a different player/HLS extraction pattern, implement `_resolve_pigav()` cleanly against the live markup.
* Build `sidecar/sites/pigav.py` returning normalized `VideoCard`s with `extract_video_code()`.

### 2.2 RedTube (`redtube`, category: `classic`) & 2.3 YouPorn (`youporn`, category: `classic`)
* Build `sidecar/sites/redtube.py` and `sidecar/sites/youporn.py` from verified live HTML grids (categories, pagination, search).
* Resolve streams in `url_handlers.py` using `aylo_utils.py` (`mediaDefinition` JSON → HLS `.m3u8` / multi-res MP4 via `select_m3u8_variant()` / `select_mp4_source()`).

### 2.4 HentaiMama (`hentaimama`, category: `hentai`) & 2.5 AnimeIDHentai (`animeidhentai`, category: `hentai`)
* Build `sidecar/sites/hentaimama.py` and `sidecar/sites/animeidhentai.py` from verified live WordPress-style HTML grids (categories/genres, pagination, search).
* In `url_handlers.py`, inspect watch-page player iframes/tabs and extract `.m3u8` or `.mp4` streams, falling back across available non-DRM mirror tabs if the primary embed fails.
* Return exact `Referer` and `Origin` headers required by the embed host so `PreviewProxy`, `HlsDownloadJob`, and `Mp4DownloadJob` never hit hotlink `403`s.

**Phase 2 Gate:** Run unit tests (`pytest`) + `npm run typecheck` + `npm run build`.

---

## Phase 3: Video Sites — Wave 2

### 3.1 JavBangers (`javbangers`, category: `jav`)
* Build `sidecar/sites/javbangers.py` on `kvs_utils.py` (`list_videos` grid, standard KVS pagination, categories, search, `extract_video_code()`).
* In `url_handlers.py`, extract `kt_player` flashvars (`video_url`, `video_alt_url`, `video_alt_url2`, `license_code`), descramble `function/0/` URLs via `kvs_utils.py`, and select resolution via `select_mp4_source()` / `select_m3u8_variant()` with required `Referer`.

### 3.2 Eporner (`eporner`, category: `classic`)
* **Browse & Search:** Use Eporner's public JSON API (`/api/v2/video/search/`) for categories, sorting, pagination, and search (no HTML scraping for listings). Format `duration` as `"MM:SS"` / `"H:MM:SS"` string.
* **Stream Resolution:** Parse watch page for video ID and embedded hash string, implement Eporner's base-36 chunk transformation in pure Python, query `/xhr/video/<id>?hash=...`, and map returned MP4/HLS sources via `select_mp4_source()` / `select_m3u8_variant()`.

### 3.3 SpankBang (`spankbang`, category: `classic`)
* Configure manifest with `supports_cf=True`, `max_concurrent_jobs=2`, `max_concurrent_requests=4`, `request_delay_ms=500`. Route requests through `fetch_with_mirrors()` (`curl_cffi` `impersonate="chrome"`) so Cloudflare triggers Harbour's `persist:cf` challenge window automatically.
* Parse live HTML browse, category, and search cards with `BeautifulSoup`.
* Extract embedded `stream_data` JS/JSON (`m3u8` + `240p`/`480p`/`720p`/`1080p`/`4k` MP4s) and resolve via `select_m3u8_variant()` / `select_mp4_source()`. Verify `403`/`410` mid-download re-resolution works via `page_url`.

**Phase 3 Gate:** Run unit tests (`pytest`) + `npm run typecheck` + `npm run build`.

---

## Phase 4: Generalized Album Downloads, Coomer & Verification Suite

### 4.1 Generalize Album Download Grouping (Flat Folder Layout)
Keep `EromePage.tsx` stable while removing hardcoded `'erome'` checks from shared download components:
* **Flat on-disk layout:** Both Erome and Coomer save batch downloads into flat single-level directories directly under `<destDir>/albums/<sanitized_folder_name>/` (for Coomer: `<destDir>/albums/<creator> - <post_title_or_id>/`), preserving compatibility with `DownloadsPage.tsx`'s `/[/\\]albums[/\\]([^/\\]+)$/` grouping.
* `src/main/jobs/queue-manager.ts`: Route `dest_dir` to `'albums'` bucket for any site with `manifest.kind === 'album'`.
* `src/renderer/pages/DownloadsPage.tsx`: Group multi-file `/albums/<folder>` jobs for **any** album site (check `site_name` against album sites from manifest rather than `=== 'erome'`).
* `src/renderer/components/AlbumDownloadRow.tsx`: Replace hardcoded `"Erome Album"` pill text with `${siteName} Album`.
* `sidecar/downloader/direct_file_engine.py`: Keep Erome's `erome.fetch_album(referer)` 403/410 refresh strictly guarded by `site_key == "erome"`, and ensure Coomer `429`/`503` responses back off cleanly via `HostLimiter`.

### 4.2 Coomer (`coomer`, kind: `album`, category: `albums`)
Build a dedicated two-level **Creator → Posts → Attachments** vertical (browse + preview + download for v1, matching Erome without modifying bookmarks):
* **Python (`sidecar/sites/coomer.py` + `sidecar/coomer_service.py`):**
  * Manifest: rotating mirrors (`coomer.st`, `coomer.su`), `kind="album"`, `category="albums"`, `max_concurrent_jobs=2`, `max_concurrent_requests=3`, `request_delay_ms=400`.
  * Zero HTML scraping — call Coomer JSON REST API (`/api/v1/creators.txt` cached with TTL for instant creator search, `/api/v1/posts`, `/api/v1/<service>/user/<id>/posts`, `/api/v1/<service>/user/<id>/post/<post_id>`, sending required headers such as `Accept: text/css` if enforced by live API).
  * Normalize into typed `CoomerCreator`, `CoomerPost`, and `CoomerAttachment` models separating **native media** (images, MP4/WebM on Coomer data servers) from **external links** parsed from post content (e.g., Mega/Bunkr/Pixeldrain). Never fail a post due to external links — surface them as informational link badges without enqueueing broken jobs.
* **IPC & WS (`src/shared/ws-protocol.ts`, `src/shared/ipc.ts`, `src/main/coomer/coomer-ipc.ts`, `src/preload/index.ts`):**
  * Add `coomer.creators`, `coomer.posts`, and `coomer.post`.
  * Serve thumbnails via `thumb://` and full image/video previews via `/internal/media?site=coomer&url=...`.
  * Queue native attachments via existing `QueueManager` (`direct_file` for images, `mp4_range` for videos) into flat `<destDir>/albums/<sanitized creator - post_title_or_id>/`.
* **Renderer (`src/renderer/pages/CoomerPage.tsx` mounted inside `Albums` tab switcher):**
  * **Creator Search / Recent Posts** → **Creator Profile** (creator name, service badge, paginated posts grid) → **Post Detail** (body text, publish date, `All / Images / Videos` filter, lightbox, download all native media / per-item download buttons, and external-link badges).

### 4.3 Offline Unit Tests & Live Canary Suite
1. **Offline Unit Tests (`sidecar/tests/` + `sidecar/tests/fixtures/`):**
   * `test_erome.py` (fixed fixture, passing).
   * `test_manifest_and_limiter.py`: Manifest registry lookups, `category`/`kind`, `site_key_from_url`, `referer_for_site`, and `HostLimiter` per-site concurrency + multi-subdomain backoff.
   * `test_aylo_utils.py`: `mediaDefinition` inline + secondary JSON endpoint parsing and quality selection.
   * `test_kvs_utils.py`: `function/0/` + `license_code` descrambling and `list_videos` parsing.
   * `test_eporner.py`: Base-36 hash derivation + `/api/v2/video/search/` normalization (asserting formatted string `duration`).
   * `test_coomer.py`: Creator/post/attachment JSON normalization, native media vs. external links separation, flat folder naming, and mirror rotation.
   * Run `.venv/bin/python -m pytest sidecar/tests/ -v` — **100% pass, exit code 0**.
2. **TypeScript & Build Gate:**
   * `npm run typecheck` — zero errors.
   * `npm run build` — clean build.
3. **Live Canary Script (`sidecar/scripts/canary_probe.py`):**
   * Supports `--site <key>` and `--all` across all 9 new sites + `erome` regression.
   * Video sites: `browse(page=1)` → assert `>= 1` `VideoCard` with non-empty `url`/`title`/`thumbnail` and string `duration` → `search()` → `resolve_stream()` on 1 item → 1-byte `Range` or `HEAD` request with returned headers → output `PASS`, `WARN (CF_CHALLENGE_REQUIRED)`, or `FAIL` with exact HTTP status/error.
   * Coomer: creator search + recent posts + 1 post detail + `HEAD` check on 1 native attachment.
   * Print a concise summary table.

---

## Execution Protocol

1. Begin by auditing the relevant files for **Phase 0** and outputting a concise **Phase 0 file-by-file plan**.
2. Execute **one phase at a time**, running the verification gate (`pytest`, `npm run typecheck`, `npm run build`) at the end of each phase before starting the next.
3. Before writing each site adapter in Phases 2–4, inspect live responses from that site to verify actual DOM/JSON structures and report any mismatch against expectations immediately.
