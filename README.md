<div align="center">
  <img src="./resources/icon.png" alt="Harbour icon" width="112" />
  <h1>Harbour</h1>
  <p><strong>Your all-in-one desktop hub to discover, stream, and download videos and photo albums — fast, private, and ad-free.</strong></p>

  <p>
    <a href="https://github.com/brijrajparmar27/Harbour/releases/latest">
      <img src="https://img.shields.io/badge/Download_Harbour-v0.3.0-2563eb?style=for-the-badge" alt="Download Harbour" height="36" />
    </a>
  </p>

  <p>
    <a href="https://github.com/brijrajparmar27/Harbour/releases">
      <img src="https://img.shields.io/badge/version-0.3.0-blue?style=for-the-badge" alt="Version 0.3.0" />
    </a>
    <a href="https://github.com/brijrajparmar27/Harbour/releases">
      <img src="https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-lightgrey?style=for-the-badge" alt="macOS and Windows" />
    </a>
    <a href="https://github.com/brijrajparmar27/Harbour/stargazers">
      <img src="https://img.shields.io/github/stars/brijrajparmar27/Harbour?style=for-the-badge&color=f59e0b" alt="GitHub Stars" />
    </a>
  </p>

  <p>
    <a href="#why-harbour">Why Harbour</a> •
    <a href="#supported-platforms">Supported Platforms</a> •
    <a href="#key-features">Key Features</a> •
    <a href="#installation">Download & Install</a> •
    <a href="#building-from-source">Build from Source</a>
  </p>
</div>

---

## Why Harbour?

Tired of juggling dozens of browser tabs, pop-up ads, slow players, and broken downloaders?

**Harbour** brings **26 video and gallery platforms** together into one clean, native desktop app. Browse trending feeds, search across multiple sites at once, preview streams instantly inside the app or in your favorite media player, and save full videos or entire photo albums for offline viewing — all stored locally on your machine.

---

## Key Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🧭 Multi-Site Browse & Search</h3>
      <p>Explore <strong>All Sources</strong> at once or filter by individual site across 6 organized categories — <strong>JAV</strong>, <strong>Hentai</strong>, <strong>Classic</strong>, <strong>Desi</strong>, <strong>Extreme</strong>, and <strong>Albums</strong>. Toggle platforms on or off anytime in Settings.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🎬 Instant Streaming & External Players</h3>
      <p>Watch videos right inside Harbour with smooth seek-ahead buffering, or send playback directly to <strong>mpv</strong>, <strong>IINA</strong> (macOS), <strong>VLC</strong>, or any custom player you prefer.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>⚡ Fast Concurrent Download Queue</h3>
      <p>Download multiple videos and albums in parallel with live speed and progress tracking, pause/resume support, and automatic recovery if the app restarts.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🖼️ Unified Albums & Creator Galleries</h3>
      <p>Browse <strong>Erome</strong>, <strong>Coomer</strong>, and <strong>IndianSexStories3 Photos</strong> in one unified Albums hub. Open creator profiles, inspect full-resolution galleries in a lightbox, or download entire albums in one click.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🛡️ Built-In Cloudflare & Mirror Handling</h3>
      <p>Automatic mirror fallback keeps feeds working when a domain changes. If a site asks for Cloudflare verification, Harbour opens a clean built-in check window and syncs access automatically.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔖 Bookmarks, History & Auto-Yield</h3>
      <p>Save favorites, search your local library by title, code, actress, or tag, and track watch history. Bulk downloads automatically throttle while you preview a stream so playback stays smooth.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 Proxy Support & Themes</h3>
      <p>Route traffic directly, through your system proxy, or via custom HTTP/HTTPS/SOCKS5 proxies. Switch between polished light and dark themes.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔔 Built-In Update Alerts</h3>
      <p>Stay up to date with automatic GitHub release checks, release notes links, and one-click installer downloads right from the app.</p>
    </td>
  </tr>
</table>

---

## Supported Platforms

Harbour currently supports **26 platforms** out of the box (23 video sites + 3 album/gallery platforms), each with individual enable/disable toggles:

| Category | Platforms |
| :--- | :--- |
| **JAV** | JableTV, MissAV, SupJav, PigAV, JavBangers |
| **Hentai** | Hanime1, HanimeTV, HentaiMama |
| **Classic** | Pornhub, xHamster, SpankBang, Eporner, RedTube, YouPorn, TnaFlix |
| **Desi** | IndianSexStories3, DesiTales2, MasaHub, FSIBlog, MyDesi2, LeakVids |
| **Extreme** | Heavy-R, ForcedCinema |
| **Albums** | Erome, Coomer, IndianSexStories3 Photos |

> **Paste & Go:** Have a direct video, album, or creator URL? Paste it into the search bar or queue to open or download it immediately.

---

## Installation

<p>
  <a href="https://github.com/brijrajparmar27/Harbour/releases/latest">
    <img src="https://img.shields.io/badge/Download_Latest_Release-v0.3.0-2563eb?style=for-the-badge" alt="Download Latest Release" />
  </a>
  &nbsp;
  <a href="https://github.com/brijrajparmar27/Harbour/releases">
    <img src="https://img.shields.io/badge/All_Releases-Changelog-1f2937?style=for-the-badge" alt="All Releases" />
  </a>
</p>

1. Click **Download Latest Release** above (or visit the [**Releases**](https://github.com/brijrajparmar27/Harbour/releases) page).
2. Download the installer for your system (`.dmg` / `.zip` on macOS, `.exe` on Windows).
3. Launch **Harbour**, choose your download folder in **Settings**, and start browsing.

> **macOS note:** If macOS reports that the app is from an unidentified developer, right-click **Harbour.app** and choose **Open** (or allow it in *System Settings → Privacy & Security*).

---

## Building from Source

<details>
<summary>Developer setup & packaging instructions (macOS / Windows / Linux)</summary>

### Prerequisites

- **Node.js** (v20+ recommended) and **npm**
- **Python 3.9+**
- **FFmpeg** available in `PATH`

### Run in Development

```bash
# 1. Install Node dependencies
npm install

# 2. Create the Python virtual environment
python3 -m venv .venv

# 3. Install Python sidecar dependencies
.venv/bin/pip install -r sidecar/requirements.txt

# 4. Start Harbour in dev mode
npm run dev
```

On Windows, replace `.venv/bin/...` with `.venv\Scripts\...`.

### Run Tests & Typecheck

```bash
npm run typecheck
.venv/bin/python -m pytest sidecar/tests
```

### Package Release Build

```bash
npm run build:sidecar
npm run build
npx electron-builder
```

</details>
