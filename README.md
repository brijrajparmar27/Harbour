<div align="center">
  <img src="./resources/icon.png" alt="Harbour icon" width="112" />
  <h1>Harbour</h1>
  <p>Cross-platform desktop media discovery, streaming preview, and download manager built with <strong>Electron</strong>, <strong>React</strong>, and <strong>TypeScript</strong>, powered by an asynchronous <strong>Python</strong> sidecar engine.</p>
</div>

---

## Features

- **Multi-Platform Browse & Search** — Discover and search across JableTV, MissAV, SupJav, Hanime1, HanimeTV, and TnaFlix from a unified interface with automatic mirror fallback and startup availability checks.
- **Erome Albums & Bulk Media** — Browse trending feeds, search albums or creator profiles, inspect album media (videos and images), and batch-download entire albums into organized folders (`<Download Dir>/albums/<album>/`).
- **Built-In Preview Proxy & External Players** — Stream HLS and direct MP4 media inside the app via `hls.js` backed by a local sidecar preview proxy (with a 64 MB LRU segment cache and lookahead prefetching), or hand off playback to **mpv**, **IINA** (macOS), **VLC**, or a custom executable.
- **Dual-Lane Download Manager** — Concurrent downloads separated into video and direct-file lanes with per-job speed/progress telemetry, pause/resume/cancel, checkpoint recovery across restarts, AES-128-CBC TS decryption, fake PNG/TS header stripping, and FFmpeg remuxing with optional `-movflags +faststart`.
- **Preview Auto-Yield QoS** — Automatically throttles bulk download concurrency while a live preview stream is buffering or fetching segments, then restores full throughput once buffered or paused.
- **Bookmarks & Watch History** — Local SQLite library with FTS5 trigram full-text search across titles, codes, actresses, and tags, plus recent viewing history.
- **Cloudflare Challenge Support** — Opens an isolated `persist:cf` verification window when a site requires a Cloudflare clearance check and syncs the resulting session cookies and user agent to the sidecar.
- **Proxy & Legacy Migration** — Supports direct, system, or custom HTTP/HTTPS/SOCKS5 proxies, light and dark themes, and non-destructive import of legacy FetchJAV data (`~/FetchJAV` or `%APPDATA%/FetchJAV`) as well as older `harbor.db` / `surfer.db` databases.

---

## Architecture

Harbour splits UI, OS integration, and network/media processing across two runtimes:

1. **Electron Main & Preload (`src/main`, `src/preload`)**
   - Manages the frameless/vibrancy desktop window, SQLite database (`harbour.db` via `better-sqlite3`), thumbnail disk cache (`thumb://`), and media streaming protocol (`media://`).
   - Supervises the Python sidecar lifecycle (`SidecarSupervisor`) with exponential backoff restarts and authenticates over a local WebSocket using a per-launch random Bearer token.
   - Coordinates download queues (`QueueManager`), Cloudflare verification windows (`persist:cf`), and a sandboxed HanimeTV extractor worker (`hanimetv-worker`).

2. **React Renderer (`src/renderer`)**
   - Built with React 19, TanStack Query, TanStack Virtual, Zustand, Lucide icons, and `hls.js`.
   - Communicates exclusively through the typed `window.api` bridge (`HarbourApi`) exposed in `src/preload/index.ts`.

3. **Python Sidecar (`sidecar/`)**
   - `aiohttp` WebSocket + HTTP server using `curl_cffi` (browser TLS impersonation), `BeautifulSoup` + `lxml`, `m3u8`, and `pycryptodome`.
   - Exposes site adapters (`sidecar/sites/`), an HLS/MP4/direct-file download engine (`sidecar/downloader/`), a local preview proxy (`sidecar/preview_proxy.py`), and a QoS governor (`sidecar/qos.py`).

---

## Prerequisites

- **Node.js** (v20+ recommended) and **npm**
- **Python 3.9+** (for the sidecar virtual environment)
- **FFmpeg** available in `PATH` (or placed in `resources/ffmpeg/` for packaged builds)

---

## Development Setup

```bash
# 1. Install Node dependencies (also rebuilds native better-sqlite3 for Electron)
npm install

# 2. Create the Python virtual environment expected by the sidecar supervisor
python3 -m venv .venv

# 3. Install Python sidecar dependencies
.venv/bin/pip install -r sidecar/requirements.txt

# 4. Start the app in development mode
npm run dev
```

On Windows, replace `.venv/bin/...` with `.venv\Scripts\...`.

---

## Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start Electron + Vite in development mode with hot reload |
| `npm run build` | Build main, preload, and renderer bundles into `out/` |
| `npm run preview` | Preview the built Electron app |
| `npm run typecheck` | Run TypeScript typechecking (`tsc --noEmit`) |
| `npm run rebuild` | Rebuild `better-sqlite3` against the current Electron ABI |
| `npm run build:sidecar` | Bundle the Python sidecar into `resources/sidecar/` with PyInstaller and copy `ffmpeg` into `resources/ffmpeg/` |
| `npm run pack:dir` | Build the app and package an unpacked distribution directory into `dist/` via `electron-builder` |

---

## Testing

### Python Sidecar Tests

```bash
.venv/bin/python -m pytest sidecar/tests/test_erome.py
```

### Main Process Verification

Run `tests/erome-main-verify.ts` with a TypeScript runner such as `tsx` or `ts-node` (requires Node native modules built for the host Node ABI if invoking `better-sqlite3` outside Electron).

---

## Packaging

1. Ensure `pyinstaller` is installed inside `.venv` (`pip install pyinstaller`) and `ffmpeg` is available on `PATH`.
2. Build the standalone sidecar bundle and package the application:

```bash
npm run build:sidecar
npm run pack:dir
```

`electron-builder.yml` packages `out/**/*` together with `resources/sidecar`, `resources/ffmpeg`, `resources/hanimetv_vendor.js`, and platform icons (`icon.icns`, `icon.ico`, `icon.png`).

---

## Project Structure

```text
harbour/
├── electron-builder.yml      # electron-builder packaging configuration
├── electron.vite.config.ts   # electron-vite build entrypoints
├── package.json              # Scripts and JS dependencies
├── tsconfig.json             # TypeScript compiler configuration
├── resources/                # App icons, vendor scripts, bundled sidecar & ffmpeg
├── sidecar/                  # Python aiohttp + curl_cffi sidecar
│   ├── main.py               # WebSocket/HTTP server and command dispatcher
│   ├── preview_proxy.py      # Local HLS/MP4 proxy with 64 MB LRU segment cache
│   ├── qos.py                # Preview auto-yield QoS governor
│   ├── http_pools.py         # Interactive & bulk curl_cffi HTTP pools + proxy config
│   ├── cpu_pool.py           # ThreadPoolExecutor for AES decryption & HTML/TS parsing
│   ├── erome_service.py      # Erome feed/album handlers & /internal/media proxy
│   ├── build_sidecar.py      # PyInstaller --onedir build script
│   ├── downloader/           # HLS, MP4 range, direct-file engines & telemetry hub
│   ├── sites/                # Site adapters, mirror handling, metadata fetcher
│   └── tests/                # Pytest suite
├── src/
│   ├── main/                 # Electron main process (DB, queue, sidecar supervisor, CF, protocols)
│   ├── preload/              # Context-isolated window.api bridge (HarbourApi)
│   ├── renderer/             # React UI (pages, components, Zustand stores, CSS)
│   └── shared/               # Shared IPC and WebSocket protocol TypeScript types
└── tests/                    # Main-process verification script
```
