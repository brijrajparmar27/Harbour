### 1. Do First: Cheap Fixes, Big Impact, Zero Visual Change

#### React Re-render Traps (Biggest bang for the buck)
* **Isolate `sidebarHovered` out of `App.tsx`:** Right now, hovering the sidebar re-renders the entire app tree. Extracting the sidebar into a `React.memo` component (or handling hover purely in CSS) is a tiny refactor and eliminates full-app frame drops on hover.
* **Replace `hoveredItemId` state with CSS `:hover` in `EromePage` & `CoomerPage`:** Storing hover state at the page level re-renders every item on the page every time the cursor moves across cards. Toggling the download button's `opacity` via CSS `:hover` looks identical and does zero JS work.
* **Scope Zustand selectors in `AlbumDownloadRow` & album controls:** Subscribing to the whole `s.jobs` dictionary forces every album row/control to re-render 10 times a second whenever *any* download is running. Narrowing the selector to only that album's job IDs (via `useShallow` or a derived selector) stops constant background CPU churn.
* **Fix broken `useMemo` in `CategoryBrowseView` + batch `probeSiteList`:** `useQueries` returns a new array every render, so `useMemo(..., [activeQueries])` never actually memoizes—key it off query data/timestamps instead. Coalescing `setProbeResults` calls at startup also cuts a burst of root re-renders right on launch.

#### Scroll Jitter & Animation Hygiene
* **Compute deterministic `rowHeight` in `VideoGrid` (drop `measureElement`):** Cards have a fixed `16/9` aspect ratio derived from container width and column count. Calculating row height mathematically—plus rAF-throttling `ResizeObserver` and bumping `overscan` to `3–4`—directly kills mid-scroll jumps without changing layout.
* **Stop blanking cached thumbnails in `VideoCard` + hoist `RegExp`:** Only fade in when an image isn't already loaded (`!img.complete`) so recycled rows don't flash empty during fast scrolling. Move the `RegExp` in `stripCodeFromTitle` outside the component so it isn't recompiled on every render.
* **Swap progress-bar `width` transitions for `transform: scaleX(...)`:** In `VideoCard`, `DownloadRow`, and `AlbumDownloadRow`, animating `scaleX` with `transform-origin: left` looks pixel-for-pixel identical but moves 10 Hz download bar updates off the layout thread onto the GPU compositor.
* **Add `decoding="async"` to `<img>` tags + `contain: layout style` on cards:** One-line additions that prevent image decoding from blocking scroll frames. *(Avoid `contain: paint` if your cards have outer hover shadows that bleed past their bounding box.)*

#### Caching & Startup Snappiness
* **Add `Cache-Control: public, max-age=31536000, immutable` to `thumb://`:** A single header in `thumb-protocol.ts` lets Chromium serve repeat thumbnails straight from its renderer cache instead of bouncing over IPC and calling `fs.access` every time you scroll back up.
* **Cap startup probe concurrency & defer `page + 1` prefetch:** Limiting site probes to 3–4 at a time and waiting until scroll/hover to prefetch the next page stops startup CPU/network contention with zero UI difference.
* **Bundle Google Fonts locally (WOFF2):** Replaces the remote `@import` with the exact same typeface bundled in the app—eliminates startup text flash/reflow on slow connections.

---

### 2. One High-Impact Fix to Test Carefully

* **Replace `backdrop-filter: url(#vibrancy-safe-blur)` with simple opacity on colored card:** on card duration badges and media overlay buttons. do not touch the sidebar and splash screen. This is likely the single biggest GPU win in the whole audit and is a 5-line CSS change targeting the exact same blur radius. The only reason it needs a quick visual check is the name `vibrancy-safe-blur`—if that SVG filter was originally added to work around an older Chromium/macOS vibrancy edge artifact, verify that Electron 35's native `blur(16px)` doesn't reintroduce that artifact before committing it.