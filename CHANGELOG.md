# Changelog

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
