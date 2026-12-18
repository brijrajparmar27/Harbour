# Harbour — Desi Tab Activation, 5-Site Integration & IndianSexStories3 Albums Plan

## 1. Objective

Activate the existing `desi` category tab in Harbour and integrate five regional video platforms end-to-end (probe, browse, category filter, search, thumbnail proxy, preview playback, and download), plus integrate the `indiansexstories3` photo gallery section into the `albums` tab:

1. `indiansexstories3` — `https://www.indiansexstories3.com/videos/` (`desi` videos) + `https://www.indiansexstories3.com/category/indian-sex-photos/` (`albums` photo galleries)
2. `desitales2` — `https://www.desitales2.com/videos/` (`desi` videos)
3. `masahub` — `https://masahub.fyi/` (`desi` videos)
4. `fsiblog` — `https://fsiblog.post.in` (`desi` videos)
5. `mydesi2` — `https://www.mydesi2.net/` (`desi` videos)

---

## 2. Phase Roadmap (One Fresh Tab per Phase)

| Phase | Scope | Primary Files Touched | Deliverable |
| :--- | :--- | :--- | :--- |
| **Phase 1** | Shared Infra Hardening | `preview_proxy.py`, `challenge-window.ts`, `http_pools.py` | Safe `HEAD`/Range direct preview, single-flight URL refresh, and isolated CF challenge/cookie scoping |
| **Phase 2** | `Desi` Tab UI + KVS Sites (`indiansexstories3`, `desitales2`) | `CategoryBrowseView.tsx`, `App.tsx`, `SettingsPage.tsx`, `kvs_utils.py`, `indiansexstories3.py`, `desitales2.py`, `url_handlers.py`, manifests/registries | Live `Desi` tab + Settings group with 2 working KVS sites end-to-end |
| **Phase 3** | WP-Script Sites & Embed Resolver (`masahub`, `fsiblog`) | `wpscript_utils.py`, `masahub.py`, `fsiblog.py`, `embed_utils.py` (or `url_handlers.py`), manifests/registries | Shared WP-Script parser + direct MP4 (`masahub`) + Lulustream embed/HLS (`fsiblog`) |
| **Phase 4** | Custom WP Site (`mydesi2`) | `mydesi2.py`, `url_handlers.py`, manifests/registries | All 5 `Desi` video sites complete (custom `div.grid` parser + cached JSON search index) |
| **Phase 5** | `indiansexstories3_albums` (`Albums` Vertical) | `indiansexstories3_albums.py`, `main.py`, IPC/preload, `Iss3AlbumsPage.tsx`, `App.tsx`, manifests/registries | Standalone photo gallery experience inside the `Albums` tab |

---

## 3. Verified Site Profiles & Edge Cases

| Site Key | Stack / Theme | Browse & Pagination | Search Mechanism & Verified Traps | Stream Format & CDN Behavior |
| :--- | :--- | :--- | :--- | :--- |
| `indiansexstories3` (`desi`) | KVS (`kt_player`, `list_videos`) | `/videos/` uses `#more` AJAX; `/videos/latest-updates/` and `/videos/latest-updates/{page}/` return clean HTML (`20` cards). Container: `#list_videos_latest_videos_list_items`. | `/videos/search/{q}/` (`20` cards); page 2+ uses KVS `from_videos={page}` (`#list_videos_videos_list_search_result_items`). **Trap:** Out-of-range `/2/` returns HTTP `404` while still rendering 10 recommended cards. | Direct MP4 via `flashvars = {...}` (`video_url`, unscrambled). `cdn2.indiansexstories3.com` returns `200 video/mp4`. |
| `desitales2` (`desi`) | KVS (`kt_player`, `list_videos`) | `/videos/latest-updates/` and `/videos/latest-updates/{page}/` (`25`–`36` cards). Container: `#list_videos_latest_videos_list_items`. | `/videos/search/{q}/` (`25` cards); page 2+ uses KVS `from_videos={page}` (`#list_videos_videos_list_search_result_items`). **Trap:** Out-of-range `/2/` redirects to `/videos/404.php` (`200`) with 13 recommended cards. | Direct MP4 via inline `kt_player(...)` `video_url: '.../videos/get_file/...'` (no `flashvars = {...}` block). **Trap:** `HEAD` returns `403`, while `GET` with `Range` + `Referer` redirects to `cdn.desitales2.com` (`206 video/mp4`, no cookies required). |
| `masahub` (`desi`) | WordPress + WP-Script (`div.videos-list article`) | `/page/{page}/` (`25` cards). | `/?s={q}` and `/page/{page}/?s={q}`. **Trap:** Zero-result queries return HTTP `200` with 25 fallback cards inside `div.archive-content > div.videos-list`, preceded by `"Sorry, but nothing matched your search terms..."`. | Direct MP4 (`masahub.fyi` → 302 → `vdo.masafun.org`, `206 video/mp4` on `Range` GET). |
| `fsiblog` (`desi`) | WordPress + WP-Script RetroTube (`div.videos-list article.loop-video`) | `/page/{page}/` (`32` cards). | `/?s={q}` and `/page/{page}/?s={q}`. **Trap:** Zero-result queries return HTTP `200` with `.no-results` plus fallback cards. | Third-party `<iframe>` embeds (`luluvido.com`, older dead `luluvid.com` NXDOMAIN) + occasional `frdl.io` links. `luluvido.com` returns `200` with `eval(function(p,a,c,k,e,d))` packed JS containing `.m3u8`/`.mp4`. |
| `mydesi2` (`desi`) | Custom WordPress (`article.card`, `/static/assets/player/player.js`) | `/page/{page}/` (`28` cards inside `div.grid`; `section.row-sec` holds 4 separate cards). `article.card` has no duration badge (`duration: ""`). | **Trap:** `/?s=...` is ignored by cache and returns the homepage (`28` cards). `<form class="site-search">` reads `data-suggest="https://myd-cdn-dmca.filedownloadlink.xyz/searh_json_data.json"` (`13,309` `keyword -> path` archive/taxonomy entries). | Direct MP4 on `#player[data-src]` / `data-sources` JSON (`content.myd-cdn.com`). **Trap:** `HEAD` causes `Connection reset by peer`; `GET` (`Range` or full) returns `206`/`200 video/mp4`. Thumbnails on `mydesi-static.b-cdn.net` (`200 image/webp`). Occasional connection resets on rapid requests. |
| `indiansexstories3_albums` (`albums`) | WordPress + Elementor (`article.elementor-post.format-gallery`) | `/category/indian-sex-photos/` and `/category/indian-sex-photos/page/{page}/` (`10` cards/page). | `/category/indian-sex-photos/?s={q}` and `/category/indian-sex-photos/page/{page}/?s={q}` (`10` cards/page). Zero-result queries return `200` with `0` `article.elementor-post` elements. | Gallery post `/indian-sex-photos/<slug>/`: full-resolution images in `.story-content img` (`src`, `wp-content/uploads/...`). Proxied via `/internal/media` and downloaded with `bucket="albums"`, `mode="direct_file"`. |

---

## 4. Phase Specifications

### Phase 1 — Shared Infrastructure Hardening (Zero Site / Zero UI Changes)

Fix the three core proxy and Cloudflare scoping issues once so all subsequent phases inherit clean behavior.

1. **Preview Proxy Direct MP4 Hardening (`sidecar/preview_proxy.py`):**
   * Add `resolve_fn: Optional[ResolveStreamFn] = None`, `refresh_lock: asyncio.Lock`, and `resolution_pref: str` on `PreviewSession`.
   * In `handle_direct()`:
     * **Safe `HEAD` handling:** When `request.method == "HEAD"`, issue an upstream `GET` with `Range: bytes=0-0` (never upstream `HEAD`), extract total size from `Content-Range: bytes 0-0/<total>` (or `Content-Length` on `200`), close `upstream` immediately inside `finally` without iterating body chunks, and respond `200` with `Content-Type`, `Content-Length`, and `Accept-Ranges: bytes` **only when** upstream returns `206` or `accept-ranges: bytes`.
     * **Single-flight `403`/`410` URL refresh:** On upstream `403`/`410` during `GET`/`HEAD` (when `session.resolve_fn` and `session.page_url` are set), capture `failed_url = session.direct_url`, acquire `session.refresh_lock`, call `resolve_fn(session.page_url, session.resolution_pref)` **only if `session.direct_url == failed_url`**, update `session.direct_url` and `session.headers`, and retry upstream once.
2. **Cloudflare Challenge URL Isolation (`src/main/cf/challenge-window.ts`):**
   * In `buildLoadUrl(host, targetUrl)`: only preserve `targetUrl`'s path if `siteRegistry.siteKeyFromHost(new URL(targetUrl).hostname) === siteRegistry.siteKeyFromHost(host)` or `new URL(targetUrl).hostname === host`; otherwise load `https://${host}/` (prevents turning `fsiblog.post.in/<slug>/` + `luluvido.com` into a 404).
   * Optionally support `challenge_url` on `CfChallengeRequiredError` (`main.py` → `ws-protocol.ts` → `runWithCfRetry` / `QueueManager`) if an exact embed URL is passed.
3. **Cloudflare Cookie Scoping (`sidecar/http_pools.py`):**
   * In `RuntimeConfigStore.get_cf_override(site_key, host)`: only apply the `sessions_by_key` fallback when `host` is empty, `site_key_from_host(host) == key_l`, or `host` matches an entry in `get_manifest(key_l).mirrors` (exact or subdomain match). Prevents leaking first-party cookies to unrelated third-party embed hosts while keeping shared-domain manifests working.
4. **Phase 1 Tests:**
   * Add unit tests covering `preview_proxy.py` (`HEAD` via `Range: bytes=0-0` without streaming body, conditional `Accept-Ranges`, single-flight `failed_url` `403`/`410` refresh) and `http_pools.py` (`get_cf_override` blocking cross-domain leaks while allowing manifest mirrors).
   * Run `.venv/bin/pytest sidecar/tests`, `npm run typecheck`, `npm run build`.

---

### Phase 2 — `Desi` Tab Activation + Both KVS Sites (`indiansexstories3`, `desitales2`)

Activate the `Desi` tab and bring both KVS sites live together, touching `kvs_utils.py` and the `Desi` UI once.

1. **`Desi` Tab & Settings UI (`src/renderer/`):**
   * `src/renderer/components/CategoryBrowseView.tsx`: expand `VideoCategoryTab` to `'jav' | 'hentai' | 'classic' | 'desi'`.
   * `src/renderer/App.tsx`: add `desi: 'Desi'` to `VIDEO_CATEGORY_LABELS`, `desi: createDefaultCategoryTabState()` to `tabStates`, include `tab === 'desi'` in the `CategoryBrowseView` render condition, and remove the `desi` placeholder block. *(Do NOT modify `albumSite` yet—that belongs to Phase 5.)*
   * `src/renderer/pages/SettingsPage.tsx`: add `{ key: 'desi', label: 'Desi' }` to `SITE_CATEGORY_GROUPS` between `'albums'` and `'classic'`. (`disabledSites` is opt-out, so new sites auto-enable with no DB migration.)
2. **KVS Shared Utility Update (`sidecar/sites/kvs_utils.py`):**
   * In `extract_kt_player_flashvars(html_text)`: add a middle scope tier between the existing `flashvars = {...};` match and the existing full-`html_text` fallback that narrows to `kt_player(...)` or script object literals containing `video_url\s*:\s*['"]`, preventing unrelated script keys from shadowing `video_url` without regressing existing adapters.
   * Add an optional `container_id: Optional[str] = None` parameter (defaulting to `None` to preserve existing `div[id^="list_videos"]` behavior) to `extract_kvs_list_videos` so KVS adapters never ingest sidebar or 404 recommendation grids.
3. **Site Adapters (`sidecar/sites/indiansexstories3.py`, `sidecar/sites/desitales2.py`):**
   * Both use `/videos/latest-updates/` as `CATEGORIES[0]` (plus Top Rated, Most Popular; never `/videos/` root on `indiansexstories3`).
   * Browse/category pagination: `/videos/latest-updates/{page}/`. Search pagination: `/videos/search/{quote(query)}/` with `from_videos={page}` (matching `javbangers.py`, stripping stale KVS async params).
   * Reject `resp.status_code == 404`, `/404.php` final URLs, and CF interstitials in `_validate`.
   * Scope parsing strictly to `#list_videos_videos_list_search_result_items` (search) or `#list_videos_latest_videos_list_items` / primary `#list_videos_*_items` container.
4. **Stream Resolvers (`sidecar/sites/url_handlers.py`):**
   * Add `_ISS3_WATCH_RE` and `_DESITALES2_WATCH_RE` matching `/videos/[^/]+/?$` while excluding non-video slugs (`latest-updates`, `top-rated`, `most-popular`, `categories`, `category`, `search`, `tags`) and any `*.php` / `404.php` paths.
   * `_resolve_indiansexstories3`: `fetch_with_mirrors` + `extract_kvs_sources` + `select_mp4_source`, returning `direct_url`, `headers={"Referer": f"https://{host}/"}`, `needs_fake_header_strip=False`.
   * `_resolve_desitales2`: `extract_kvs_sources` first, fallback to JSON-LD `contentUrl`, returning `direct_url`, `headers={"Referer": item_url}`, `needs_fake_header_strip=False`.
   * Register both in `is_supported_url()` and `resolve_stream()`.
5. **Manifests & Registries:**
   * Register `indiansexstories3` and `desitales2` (`category="desi"`, `supports_cf=True`) in `sidecar/sites/manifest.py`, `sidecar/sites/registry.py`, and `src/main/sites/site-registry.ts`.
6. **Phase 2 Tests & Smoke Check:**
   * Add unit tests in `sidecar/tests/test_desi_sites.py` (with sanitized fixtures) covering browse parsing, `from_videos` search pagination, `404`/`/404.php` rejection, `*.php` watch-regex exclusion, `flashvars`, and inline `kt_player(...)` extraction.
   * Run `.venv/bin/pytest sidecar/tests` (confirming existing `test_kvs_utils.py` + `test_phase2_sites.py` stay green), `npm run typecheck`, `npm run build`.

---

### Phase 3 — WP-Script Video Sites & Embed Resolver (`masahub`, `fsiblog`)

Build the shared WP-Script helper once and validate it immediately against both WP-Script consumers (`masahub` direct MP4 and `fsiblog` Lulustream embeds).

1. **Shared WP-Script Helper (`sidecar/sites/wpscript_utils.py`):**
   * `wpscript_page_url(base_url, page)`: `/page/{n}/` for category paths and `/page/{n}/?s={q}` for search.
   * `extract_wpscript_videos(html_content, *, site_name, base_url)`: parses `div.videos-list article` (`url`, `title`, lazy-loaded `thumbnail`, `.duration`).
     * **Zero-result guard:** If `.no-results` exists OR `div.archive-content` contains `"nothing matched your search terms"` / `"no videos found"` (case-insensitive), return `[]` immediately before parsing fallback cards.
   * `extract_videojs_or_jsonld_mp4(html_text, base_url)`: extracts direct `.mp4` from `<video>`/`<source>`, JSON-LD `contentUrl`, or inline `<script>` `.mp4` URLs.
2. **Site Adapters (`sidecar/sites/masahub.py`, `sidecar/sites/fsiblog.py`):**
   * `masahub`: `SITE_KEY = "masahub"`, `SITE_NAME = "MasaHub"`, `ROOT_URL = "https://masahub.fyi"`.
   * `fsiblog`: `SITE_KEY = "fsiblog"`, `SITE_NAME = "FSIBlog"`, `ROOT_URL = "https://fsiblog.post.in"`.
   * Both reuse `wpscript_utils` for `CATEGORIES`, `page_url`, `fetch_page`, and `search`.
3. **Stream Resolvers (`sidecar/sites/url_handlers.py` + optional `sidecar/sites/embed_utils.py`):**
   * `_MASAHUB_WATCH_RE` + `_resolve_masahub`: direct MP4 via `extract_videojs_or_jsonld_mp4`, returning `direct_url`, `headers={"Referer": item_url}`, `needs_fake_header_strip=False`.
   * `_FSIBLOG_WATCH_RE` + `_resolve_fsiblog`:
     * Extract `<iframe>` (`src`/`data-src`), `<video>/<source>`, and JSON-LD `contentUrl`/`embedUrl`.
     * **Lulustream (`luluvido.com`, `luluvid.com`, sibling mirrors):** if an embed host fails DNS/transport (e.g., dead `luluvid.com`), retry the same path against `luluvido.com` before failing. Fetch with `Referer: <fsiblog_post_url>`. If the embed host returns a CF interstitial, raise `CfChallengeRequiredError(embed_host, embed_url)` (never blaming `fsiblog.post.in`). Unpack `eval(function(p,a,c,k,e,d))` via `unpack_js_eval`, extract `.m3u8` (preferred) or `.mp4`, return `headers={"Referer": f"https://{embed_host}/", "Origin": f"https://{embed_host}"}`, and `needs_fake_header_strip=False` by default unless masked headers are observed.
     * If a post embeds a direct `.mp4` / `<video>` source, resolve directly; if only dead/unsupported hosters exist (`frdl.io`, etc.), raise a clear `ValueError("Embed host unavailable or unsupported")` (never a false `CfChallengeRequiredError`).
4. **Manifests & Registries:**
   * Register `masahub` and `fsiblog` (`category="desi"`, `supports_cf=True`) in `manifest.py`, `registry.py`, and `site-registry.ts`.
5. **Phase 3 Tests:**
   * Extend `sidecar/tests/test_desi_sites.py` with WP-Script browse/search pagination, zero-result empty-state detection (`masahub` text marker + `fsiblog` `.no-results`), `masahub` direct MP4 resolution, `luluvido.com` packed JS unpacking, `luluvid.com` → `luluvido.com` fallback, dead-host `ValueError`, and CF attribution to `luluvido.com`.
   * Run `.venv/bin/pytest sidecar/tests`, `npm run typecheck`, `npm run build`.

---

### Phase 4 — Custom WP Video Site (`mydesi2`)

Finish the 5th and final `Desi` video site with its custom markup, external JSON search index, and conservative rate-limit tuning.

1. **Site Adapter (`sidecar/sites/mydesi2.py`):**
   * `SITE_KEY = "mydesi2"`, `SITE_NAME = "MyDesi2"`, `ROOT_URL = "https://www.mydesi2.net"`.
   * `SUGGEST_INDEX_URL = "https://myd-cdn-dmca.filedownloadlink.xyz/searh_json_data.json"`.
   * `parse_mydesi2_html(content, base_url)`: scope strictly to `div.grid article.card` (excluding `section.row-sec`), extracting `url`, `title` (heading/anchor/`img[alt]`), `thumbnail` (`mydesi-static.b-cdn.net`), `duration: ""`.
   * `search(query, page)`:
     * Fetch and TTL-cache `SUGGEST_INDEX_URL` under an `asyncio.Lock` (30-min TTL), **updating the cache only on HTTP `200` + valid JSON parse** (never caching failed fetches).
     * Match `query` to the **single best-matching key** in `searh_json_data.json` (ranked: exact → prefix → all-tokens → substring; tie-break: non-actor route first, then shortest key). Return `[]` if unmatched; otherwise normalize slashes and paginate that single route via `page_url(urljoin(ROOT_URL, matched_path), page)`.
2. **Stream Resolver (`sidecar/sites/url_handlers.py`):**
   * Add `_MYDESI2_WATCH_RE` + `_resolve_mydesi2`: parse `#player[data-sources]` JSON array (honoring `resolution_pref` via `select_mp4_source`) with fallback to `#player[data-src]`; return `direct_url`, `headers={"Referer": f"https://{host}/"}`, `needs_fake_header_strip=False`.
3. **Manifest & Registries:**
   * Register `mydesi2` in `manifest.py` (with `category="desi"`, `supports_cf=True`, `request_delay_ms=250`, `max_concurrent_requests=2`, `max_concurrent_jobs=2`), `registry.py`, and `site-registry.ts`.
4. **Phase 4 Tests:**
   * Extend `sidecar/tests/test_desi_sites.py` with `div.grid` scoping (ignoring `section.row-sec`), `searh_json_data.json` exact/token lookup, unmatched query returning `[]`, failed-fetch non-caching, and `#player[data-sources]` / `data-src` resolution.
   * Run `.venv/bin/pytest sidecar/tests`, `npm run typecheck`, `npm run build`.

---

### Phase 5 — `indiansexstories3_albums` (Standalone `Albums` Vertical)

Completely decoupled photo gallery integration inside the `Albums` tab, sharing `www.indiansexstories3.com` CF clearance cleanly with the video adapter.

1. **Live HTML Pre-Check (Before Writing Parser):**
   * Inspect a live `/indian-sex-photos/<slug>/` page to confirm `.story-content img` filtering (`wp-content/uploads/`, `srcset` vs. `-WxH` thumbnails, excluding icons/ads/related posts) and whether WordPress `.page-links` multi-page gallery pagination is present.
2. **Manifest & Registry:**
   * Add `SiteManifest(key="indiansexstories3_albums", name="IndianSexStories3 Photos", kind="album", category="albums", default_url="https://www.indiansexstories3.com/category/indian-sex-photos/", mirrors=["www.indiansexstories3.com", "indiansexstories3.com"], host_patterns=[], supports_cf=True)` in `manifest.py` and matching entry in `src/main/sites/site-registry.ts`.
   * Keep video `indiansexstories3` ordered **before** `indiansexstories3_albums` so `site_key_from_host("www.indiansexstories3.com")` resolves to `"indiansexstories3"` and CF sessions are shared seamlessly.
   * Pass `site_key="indiansexstories3"` for HTTP (`fetch_with_mirrors`) and `/internal/media` (`site=indiansexstories3`) calls, while keeping `site_key="indiansexstories3_albums"` in UI/album payloads. (`disabledSites` is renderer-only, so disabling videos will not block albums.)
3. **Backend Adapter & IPC Wiring:**
   * Create `sidecar/sites/indiansexstories3_albums.py`:
     * `browse_feed(url, page)`: `/category/indian-sex-photos/` and `/category/indian-sex-photos/page/{page}/`, parsing `article.elementor-post.format-gallery` cards and `.elementor-pagination a.next` (`has_more`).
     * `search_albums(query, page)`: `/category/indian-sex-photos/?s={quote(query)}` and `/category/indian-sex-photos/page/{page}/?s={quote(query)}`, returning `[]` when zero `article.elementor-post` items exist.
     * `fetch_album(url)`: parses `/indian-sex-photos/<slug>/` (plus `.page-links` if present) and returns an `EromeAlbum`-compatible payload (`site_key="indiansexstories3_albums"`, `site_name="IndianSexStories3 Photos"`, `sub_dir`, `items` with `kind="image"`, `referer=url`, `ext`, `filename`).
   * Wire WS commands (`iss3_albums.browse`, `iss3_albums.search`, `iss3_albums.album`) in `sidecar/main.py`, Electron IPC (`src/main/ipc/` + `src/main/index.ts`, wrapped in `runWithCfRetry`), and `src/preload/index.ts`. Reuse `/internal/media` in `sidecar/erome_service.py`.
4. **Frontend (`src/renderer/`):**
   * Create a standalone, self-contained `src/renderer/pages/Iss3AlbumsPage.tsx` (browse, search, URL-paste detection for `/indian-sex-photos/<slug>/` in the search bar matching `EromePage`/`CoomerPage`, gallery grid, lightbox, and downloads via `bucket: 'albums'`, `mode: 'direct_file'`, `sub_dir: album.sub_dir`, `headers: { Referer: album.url }`) without modifying `EromePage.tsx`.
   * In `src/renderer/App.tsx`: expand `albumSite` from `'erome' | 'coomer'` to `'erome' | 'coomer' | 'indiansexstories3_albums'` and render `Iss3AlbumsPage` when active (falling back to the first enabled album site if disabled in Settings).
5. **Phase 5 Tests:**
   * Extend `sidecar/tests/test_desi_sites.py` with Elementor `.format-gallery` card parsing, `/category/indian-sex-photos/page/{n}/?s={q}` search pagination + zero-result check, and `.story-content img` full-res gallery parsing.
   * Run `.venv/bin/pytest sidecar/tests`, `npm run typecheck`, `npm run build`.

---

## 5. Final End-to-End Smoke Verification (`npm run dev`)

* **Settings:** All 5 `Desi` video sites appear under `Desi`, and `IndianSexStories3 Photos` appears under `Albums`; toggling any site hides/shows it immediately.
* **Desi Probe & Browse:** `Desi` tab loads without placeholder, probes succeed, thumbnails proxy via `/internal/thumb`, and Page 2+ returns distinct next-page items.
* **Desi Search:** Matching queries return relevant results on Page 1 & Page 2; nonsense queries return `[]` on all 5 sites without fallback recommendation grids.
* **Playback & Seeking:** `VideoPlayerPage` plays and seeks smoothly via `preview_proxy` (direct MP4 + `fsiblog` HLS), and external player handoff (`HEAD` + `Range`) works cleanly.
* **Downloads:** Enqueueing from each video site completes via `Mp4DownloadJob` (4 MB Range chunks) or `HlsDownloadJob` + FFmpeg remux, with pause/resume intact.
* **Albums (`indiansexstories3_albums`):** `Albums` tab renders the `IndianSexStories3 Photos` switcher alongside `Erome` and `Coomer`; browsing, category-scoped `?s=` search, URL paste, `/internal/media` rendering, and `bucket="albums"` (`direct_file`) downloads all succeed.
