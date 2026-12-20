# Changelog

## What's Changed in v0.5

### Custom Video Player & Mini Player
- **Custom HTML5/HLS Video Player**: Replaced the basic `<video>` player with `CustomVideoPlayer`, featuring buffered range visualization, remaining/elapsed time toggle, multi-level HLS quality selection (`Auto` and discrete resolutions), and automatic stall/media recovery.
- **Timeline Hover Frame Previews**: Added on-demand offscreen frame capture on timeline hover and scrubbing with quantized LRU caching so you can visually preview scenes while seeking.
- **Quick-Scrub Strip & Seek HUD**: Added one-click jump buttons (`-15m`, `-5m`, `-1m`, `-10s` / `+10s`, `+1m`, `+5m`, `+15m`), keyboard shortcuts, and a transient seek feedback HUD.
- **Theater Mode & Persistent Mini Player**: Added Theater Mode (`T`), Fullscreen (`F`), and a draggable in-app Mini Player (`I`) that stays alive while navigating across Home, category feeds, Albums, Downloads, and Settings.

### Watch Page Redesign & Up Next Rail
- **Two-Column Watch Layout**: Redesigned `VideoPlayerPage` with a primary player/info view, expandable description box (cast, studio, director, series, release date, views, code, and tags), live download progress/cancel/retry controls, and external player handoff.
- **Up Next Suggested Videos**: Added a suggested videos sidebar with skeleton loading, hover quick-bookmark and quick-download actions, persisted **Autoplay** toggle, **Previous** video navigation history, manual refresh, and inline VPN-block retry prompts.

### Sidecar Suggested Fetcher & Test Coverage
- **Watch-Page Suggested & Metadata API**: Added `sidecar/sites/suggested_fetcher.py`, the `suggested` sidecar WebSocket command, and the `videos:suggested` IPC handler with TTL caching, in-flight request deduplication, and mirror-aware canonicalization across supported platforms.
- **New Automated Tests**: Added `sidecar/tests/test_suggested_fetcher.py` covering mirror deduplication, self-exclusion, metadata extraction, and platform watch-page parsers.

---

## What's Changed in v0.4

### Per-Site Split-Routing VPN
- **Built-In Per-Site VPN**: Added opt-in split-routing VPN support (`VeePnClient` / `VpnManager`) so only selected blocked or geo-restricted platforms route through the VPN proxy while all other platforms stay direct.
- **Smart VPN Prompt Modal**: Added an interactive prompt modal (`VpnPromptModal`) when browsing, album loading, or playback encounters geo-blocked, unreachable, or timed-out sites, supporting single-site and multi-site activation with region selection and automatic retry.
- **Title Bar & Settings Controls**: Added a live VPN status indicator in the title bar and dedicated VPN management in **Settings** (region switcher, active tunneled site toggles, Disconnect All, and VPN log access).
- **Cloudflare Window Proxy Sync**: Routed the `persist:cf` Cloudflare challenge window through a site's active VPN proxy and cleared stale `cf_clearance` cookies when toggling VPN per site.

### Geo-Block Detection & Networking Reliability
- **Geo-Block Classification**: Added `GEO_BLOCKED` (`geo_blocked`) detection in mirror crawlers and site probes to distinguish regional blocks (such as HTTP 451 or geo-restriction pages) from Cloudflare challenges and mark `vpnEligible` platforms.
- **Dual-Session Sidecar Pools**: Isolated direct and VPN HTTP sessions in `http_pools.py` using `site_request_context` across video extractors, preview proxy streaming, downloads, Erome, Coomer, and HanimeTV fetches.
- **Automatic Recovery & Tuning**: Added `vpn.probe` server verification, `vpn.proxy_error` automatic proxy recovery on auth/connect failures, graceful retirement of in-flight sessions during VPN rotation, and VPN-aware timeout and retry budgets.

### UI & Test Coverage
- **Platform Availability & Browse Polish**: Updated inline platform cards, category browse, albums browse, video player, and dropdown `Select` components for smoother VPN recovery flows.
- **New Automated Tests**: Added `sidecar/tests/test_geo_block_detection.py` and `sidecar/tests/test_vpn_split_routing.py` covering geo-block detection, split-routing isolation, and proxy failover.

---

## What's Changed in v0.3

### New Sites & Categories
- **Extreme Category**: Added a dedicated **Extreme** category tab in the sidebar, browse view, and Settings.
- **5 New Video Platforms**: Added browsing, search, and playback/download support for **Pornhub**, **xHamster**, **LeakVids**, **Heavy-R**, and **ForcedCinema** (bringing total supported platforms to 26).

### Unified Albums & UI Improvements
- **Unified Albums Hub**: Redesigned the **Albums** view with an interleaved **All Sources** feed across **Erome**, **Coomer**, and **IndianSexStories3 Photos**, unified search, and direct URL/profile/post opening.
- **Non-Blocking Startup & Inline Checks**: Streamlined the startup splash screen and moved platform availability checks and Cloudflare verification prompts into inline category cards.
- **In-App Update Checker**: Added automatic GitHub release update notifications with an update banner and manual check controls in Settings.
- **Gallery & Theme Polish**: Added retryable error states in album galleries and refined light/dark theme contrast across cards, modals, and download rows.

### Playback, Extraction & Networking Fixes
- **xHamster & Pornhub Extractors**: Added `window.initials` / `xplayer` URL deciphering for xHamster, Aylo `mediaDefinitions` and age-gate handling for Pornhub, and mirror-aware stream resolution.
- **New Video Resolvers**: Added `data-item` JSON and pre-roll guards for ForcedCinema, MP4/JSON-LD extraction for Heavy-R, and WP-Script/iframe-guarded extraction for LeakVids.
- **Crawler & Metadata Reliability**: Improved mirror fallback, metadata fetching, and thumbnail protocol loading.

---

## What's Changed in v0.2

### New Sites & Features
- **Desi Sites Support**: Added browsing, search, and playback/download support for **DesiTales2**, **FSIBlog**, **IndianSexStories3**, **MasaHub**, and **MyDesi2**.
- **IndianSexStories3 Albums**: Added dedicated album browsing, detail views, and album downloads.

### Playback & Streaming Fixes
- **MasaHub**: Fixed video stream extraction for players wrapped inside `<iframe srcdoc="...">`.
- **FSIBlog (`streamfile.net`)**: Added support for `streamfile.net` embeds and lazy-loaded XVS players (`POST /dl`).
- **Preview Proxy & Networking**: Improved preview proxy handling, HTTP pool POST support, and Cloudflare challenge handling.
