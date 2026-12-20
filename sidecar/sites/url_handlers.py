import ast
import html
import json
import re
import sys
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup
from curl_cffi import CurlHttpVersion

from cpu_pool import run_cpu
from http_pools import DEFAULT_USER_AGENT, host_limiter, interactive_pool, runtime_config
from sites.aylo_utils import parse_quality_height, resolve_aylo_media
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
    normalize_url_host,
    select_mp4_source,
    site_key_from_url,
    swap_host,
    unpack_js_eval,
)
from sites.hanimetv import _load_catalog as load_hanimetv_catalog
from sites.kvs_utils import extract_kt_player_flashvars, extract_kvs_sources
from sites.wpscript_utils import extract_videojs_or_jsonld_mp4

HanimeTvRequester = Callable[[str], Awaitable[List[Dict[str, Any]]]]


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


# ---------------------------------------------------------------------------
# 1. JableTV (jable.tv, fs1.app)
# ---------------------------------------------------------------------------

def _parse_jable_video(text: str) -> Optional[Tuple[str, str, str]]:
    title = re.search(r'og:title"\s+content="([^"]+)"', text)
    image = re.search(r'og:image"\s+content="([^"]+)"', text)
    m3u8_m = re.search(r'https://[^\s"\']+\.m3u8[^\s"\']*', text)
    if not (title and m3u8_m):
        return None
    return html.unescape(title.group(1)), (image.group(1) if image else ""), m3u8_m.group(0)


async def _resolve_jable(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return ("og:title" in resp.text) and ("m3u8" in resp.text)

    resp, host, reason = await fetch_with_mirrors(url, "jable", _validate, timeout=20.0)
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to parse JableTV page: {url}")
    parsed = _parse_jable_video(resp.text)
    if not parsed:
        raise ValueError(f"Failed to extract m3u8 from JableTV: {url}")
    title, thumb, m3u8_url = parsed
    return {
        "site_key": "jable",
        "site_name": "JableTV",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": None,
        "headers": {"Referer": f"https://{host}/"},
        "needs_fake_header_strip": True,
    }


# ---------------------------------------------------------------------------
# 2. MissAV (missav.ai, missav.ws, missav123.com, missav.live)
# ---------------------------------------------------------------------------

_MISSAV_NON_VIDEO_SLUGS = {
    "chinese-subtitle", "chinese-subtitles", "uncensored-leak", "uncensored",
    "today-hot", "weekly-hot", "monthly-hot", "new", "release",
    "siro", "luxu", "gana", "maan", "fc2", "madou", "tokyohot",
    "1pondo", "caribbeancom", "caribbeancompr", "heyzo", "vr",
    "reducing-mosaic", "mosaic-removed", "best", "ranking", "top",
    "schedule", "download", "login", "register", "user", "playlist",
    "history", "saved", "about", "terms", "privacy", "contact", "dmca",
}
_MISSAV_NON_VIDEO_SECTIONS = {
    "genres", "tags", "actresses", "makers", "directors", "labels",
    "series", "search", "api", "static", "css", "js", "images", "img",
}


def is_missav_video_url(url: str) -> bool:
    try:
        parsed = urlsplit(str(url or "").strip())
    except Exception:
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    host = (parsed.hostname or "").lower()
    if not (re.search(r"(?:^|\.)missav(?:123)?\.[a-z0-9]+$", host) or "missav" in host):
        return False
    parts = [p for p in parsed.path.strip("/").split("/") if p]
    if not parts or parts[0].lower() in _MISSAV_NON_VIDEO_SECTIONS:
        return False
    if len(parts) > 1 and re.match(r"^dm\d+$", parts[0], re.I):
        parts.pop(0)
    if len(parts) > 1 and re.match(r"^(?:cn|en|ja|ko|ms|th|zh|tw|hk|vi|id|de|es|fr|ru|pt|it)$", parts[0], re.I):
        parts.pop(0)
    if len(parts) != 1:
        return False
    slug = parts[0]
    if slug.lower() in _MISSAV_NON_VIDEO_SLUGS:
        return False
    return bool(re.match(r"^[a-zA-Z0-9][a-zA-Z0-9\-_]*$", slug) and (re.search(r"\d", slug) or "-" in slug or "_" in slug))


def _parse_missav_video(text: str) -> Tuple[str, str, Optional[str]]:
    og_title = re.search(r'og:title"\s+content="([^"]+)"', text)
    title = html.unescape(og_title.group(1)) if og_title else ""
    og_image = re.search(r'og:image"\s+content="([^"]+)"', text)
    thumb = og_image.group(1) if og_image else ""

    m3u8_url: Optional[str] = None
    for script in re.findall(r"<script[^>]*>(.*?)</script>", text, re.DOTALL):
        if "eval(function" not in script or "m3u8" not in script:
            continue
        unpacked = unpack_js_eval(script)
        if unpacked:
            main_m = re.search(r"source\s*=\s*[\\']*(https?://[^'\\;\s]+\.m3u8[^'\\;\s]*)", unpacked)
            if main_m:
                m3u8_url = main_m.group(1)
                break
            any_m = re.search(r"https?://[^'\\;\s]+\.m3u8[^'\\;\s]*", unpacked)
            if any_m:
                m3u8_url = any_m.group(0)
                break

    if not m3u8_url:
        direct_m = re.search(r"https?://[^\s'\"\\]+\.m3u8[^\s'\"\\]*", text)
        if direct_m:
            m3u8_url = direct_m.group(0)

    return title, thumb, m3u8_url


async def _resolve_missav(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return ("og:title" in resp.text) and (("m3u8" in resp.text) or ("eval(function(p,a,c,k,e,d)" in resp.text))

    resp, host, reason = await fetch_with_mirrors(
        url,
        "missav",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/", "Origin": f"https://{h}"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to parse MissAV page: {url}")

    title, thumb, m3u8_url = await run_cpu(_parse_missav_video, resp.text)
    if not m3u8_url:
        raise ValueError(f"Failed to unpack MissAV m3u8: {url}")
    return {
        "site_key": "missav",
        "site_name": "MissAV",
        "title": title or "MissAV Video",
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": None,
        "headers": {"Referer": f"https://{host}/", "Origin": f"https://{host}"},
        "needs_fake_header_strip": True,
    }


# ---------------------------------------------------------------------------
# 3. SupJav (supjav.com) — FST packed, TV m3u8, Streamtape direct MP4
# ---------------------------------------------------------------------------

def _supjav_server_links(html_text: str) -> Dict[str, str]:
    soup = BeautifulSoup(html_text, "lxml")
    out: Dict[str, str] = {}
    for a in soup.select("a.btn-server[data-link]"):
        name = a.get_text(strip=True).upper()
        link = a.get("data-link", "")
        if name and link and name not in out:
            out[name] = link
    return out


def _supjav_extract_m3u8(body: str) -> Optional[str]:
    body = body.replace("\\/", "/")
    m = re.search(r'urlPlay[\s=:\'"]+(?P<u>https?://[^\s\'"\\]+\.m3u8[^\s\'"\\]*)', body)
    if m:
        return m.group("u")
    m = re.search(r'https?://[^\s\'"\\]+\.m3u8[^\s\'"\\]*', body)
    return m.group(0) if m else None


def _supjav_extract_packed_m3u8(html_text: str) -> Optional[str]:
    if not html_text:
        return None
    m_direct = re.search(r"https?://[^'\"\\;\s\n\r]+\.m3u8[^'\"\\;\s\n\r]*", html_text)
    if m_direct:
        return m_direct.group(0)
    for script in re.findall(r"<script[^>]*>(.*?)</script>", html_text, re.DOTALL):
        if "eval(function" in script or "p,a,c,k,e,d" in script:
            unpacked = unpack_js_eval(script)
            if unpacked:
                m = re.search(r"https?://[^'\"\\;\s\n\r]+\.m3u8[^'\"\\;\s\n\r]*", unpacked)
                if m:
                    return m.group(0)
    return _supjav_extract_m3u8(html_text)


def _streamtape_direct_url(html_text: str) -> Optional[str]:
    m = re.search(
        r"getElementById\(\s*['\"]robotlink['\"]\s*\)\.innerHTML\s*=\s*"
        r"['\"]([^'\"]*)['\"]\s*\+\s*(?:['\"]{2}\s*\+\s*)?"
        r"\(\s*['\"]([^'\"]*)['\"]\s*\)((?:\.substring\(\s*\d+\s*\))+)",
        html_text,
    )
    if not m:
        return None
    prefix, suffix, subs = m.group(1), m.group(2), m.group(3)
    s = suffix
    for off in re.findall(r"substring\(\s*(\d+)\s*\)", subs):
        s = s[int(off) :]
    link = (prefix + s).lstrip("/")
    if "get_video" not in link:
        return None
    return "https://" + link


async def _fetch_supjav_gateway(server_token: str) -> Optional[Any]:
    token = str(server_token or "").strip()
    if not token:
        return None
    rev = token[::-1]
    urls = [
        f"https://lk1.supremejav.com/supjav.php?c={rev}",
        f"https://lk2.supremejav.com/supjav.php?c={rev}",
        f"https://supremejav.com/supjav.php?c={rev}",
        f"https://lk1.supremejav.com/supjav.php?l={token}",
        f"https://lk2.supremejav.com/supjav.php?l={token}",
        f"https://supremejav.com/supjav.php?l={token}",
    ]
    for target in urls:
        try:
            resp = await interactive_pool.get(
                target,
                headers={"Referer": "https://supjav.com/", "User-Agent": DEFAULT_USER_AGENT},
                timeout=15.0,
            )
            if getattr(resp, "status_code", 0) == 200 and getattr(resp, "text", ""):
                return resp
        except Exception:
            continue
    return None


async def _resolve_supjav(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return "data-link" in resp.text

    resp, _host, reason = await fetch_with_mirrors(url, "supjav", _validate, timeout=20.0)
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to parse SupJav page: {url}")

    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    h1 = soup.find("h1")
    title = _clean_text(h1.get_text(strip=True) if h1 else (soup.title.get_text(strip=True) if soup.title else "SupJav"))
    og_img = soup.select_one('meta[property="og:image"][content]')
    thumb = og_img.get("content", "") if og_img else ""

    servers = _supjav_server_links(resp.text)
    if not servers:
        raise ValueError(f"No server sources found on SupJav: {url}")

    fst_key = next((k for k in servers if k in ("FST", "FAST", "FPLAYER", "FC2STREAM")), None)
    st_key = next((k for k in servers if k in ("ST", "STREAMTAPE", "STPLAYER")), None)
    tv_key = next((k for k in servers if k in ("TV", "FAV", "FAVJAV")), None)

    m3u8_url: Optional[str] = None
    headers: Dict[str, str] = {"Referer": "https://supjav.com/"}
    direct_url: Optional[str] = None

    if fst_key:
        fst = await _fetch_supjav_gateway(servers[fst_key])
        if fst is not None:
            cand = _supjav_extract_packed_m3u8(fst.text)
            if cand:
                try:
                    probe = await interactive_pool.get(cand, headers={"Referer": str(fst.url)}, timeout=6.0)
                    if getattr(probe, "status_code", 0) == 200 and "#EXTM3U" in getattr(probe, "text", ""):
                        m3u8_url = cand
                        parts = urlsplit(str(getattr(fst, "url", "") or ""))
                        headers = {"Referer": str(fst.url)}
                        if parts.scheme and parts.netloc:
                            headers["Origin"] = f"{parts.scheme}://{parts.netloc}"
                except Exception:
                    pass

    if not m3u8_url and tv_key:
        tv = await _fetch_supjav_gateway(servers[tv_key])
        if tv is not None:
            cand = _supjav_extract_m3u8(tv.text)
            if cand:
                m3u8_url = cand
                headers = {"Referer": "https://supjav.com/"}

    if not m3u8_url and st_key:
        emb = await _fetch_supjav_gateway(servers[st_key])
        if emb is not None:
            direct_url = _streamtape_direct_url(emb.text)
            if direct_url:
                headers = {"Referer": str(getattr(emb, "url", "") or "https://streamtape.com/")}

    if not m3u8_url and not direct_url:
        raise ValueError(f"No playable HLS or Streamtape MP4 source on SupJav: {url}")

    return {
        "site_key": "supjav",
        "site_name": "SupJav",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": direct_url,
        "headers": headers,
        "needs_fake_header_strip": True,
    }


# ---------------------------------------------------------------------------
# 4. Hanime1 (hanime1.me/watch?v=...)
# ---------------------------------------------------------------------------

def _extract_hanime1_sources(soup: BeautifulSoup) -> List[Dict[str, Any]]:
    sources: List[Dict[str, Any]] = []
    seen = set()
    for el in soup.select("video source[src], source[src]"):
        src = (el.get("src") or "").strip()
        if not src or src in seen:
            continue
        seen.add(src)
        size_raw = str(el.get("size") or el.get("label") or "")
        m = re.search(r"(\d{3,4})", size_raw)
        height = int(m.group(1)) if m else 0
        sources.append({"url": src, "height": height, "label": size_raw})
    for a in soup.select('a[href*=".mp4"], a[data-url*=".mp4"]'):
        src = (a.get("data-url") or a.get("href") or "").strip()
        if not src or src in seen or ".mp4" not in src:
            continue
        seen.add(src)
        m = re.search(r"(\d{3,4})p?", a.get_text(" ", strip=True))
        sources.append({"url": src, "height": int(m.group(1)) if m else 0, "label": ""})
    return sources


async def _resolve_hanime1(url: str, resolution_pref: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        "hanime1",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/", "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load Hanime1 watch page: {url}")

    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    sources = _extract_hanime1_sources(soup)
    if not sources:
        m_id = re.search(r"watch\?v=(\d+)", url)
        if m_id:
            dl_resp = await interactive_pool.get(
                f"https://hanime1.me/download?v={m_id.group(1)}",
                headers={"Referer": url, "User-Agent": DEFAULT_USER_AGENT},
                timeout=15.0,
            )
            if getattr(dl_resp, "status_code", 0) == 200:
                dl_soup = await run_cpu(BeautifulSoup, dl_resp.content, "lxml")
                sources = _extract_hanime1_sources(dl_soup)

    selected = select_mp4_source(sources, resolution_pref)
    if not selected:
        raise ValueError(f"No MP4 sources found on Hanime1: {url}")

    title_el = soup.select_one("#shareBtn-title, h3.title, h1, title")
    title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "Hanime1 Video")
    og_img = soup.select_one('meta[property="og:image"][content]')
    thumb = og_img.get("content", "") if og_img else ""

    return {
        "site_key": "hanime1",
        "site_name": "Hanime1",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": selected["url"],
        "headers": {"Referer": url},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 5. HanimeTV (hanime.tv/videos/hentai/<slug>) via Main VM Worker WS roundtrip
# ---------------------------------------------------------------------------

async def _resolve_hanimetv(
    url: str,
    resolution_pref: str,
    hanimetv_requester: Optional[HanimeTvRequester],
) -> Dict[str, Any]:
    m = re.search(r"/videos/hentai/([a-zA-Z0-9\-_]+)", urlsplit(url).path)
    if not m:
        raise ValueError(f"Invalid HanimeTV URL: {url}")
    raw_slug = m.group(1)

    title = raw_slug
    thumb = ""
    slug = raw_slug
    try:
        catalog = await load_hanimetv_catalog()
        norm = re.sub(r"[^a-zA-Z0-9]", "", raw_slug.lower())
        for item in catalog:
            s = item.get("slug", "")
            if s == raw_slug or re.sub(r"[^a-zA-Z0-9]", "", s.lower()) == norm:
                slug = s
                title = item.get("name") or s
                thumb = item.get("poster_url") or item.get("cover_url") or ""
                break
    except Exception:
        pass

    if hanimetv_requester is None:
        raise ValueError("HanimeTV VM extractor is unavailable")

    sources = await hanimetv_requester(slug)
    selected = select_mp4_source(sources, resolution_pref)
    if not selected:
        raise ValueError(f"No HanimeTV stream sources returned for {slug}")

    return {
        "site_key": "hanimetv",
        "site_name": "HanimeTV",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": selected["url"],
        "direct_url": None,
        "headers": {
            "Referer": f"https://hanime.tv/videos/hentai/{slug}",
            "Origin": "https://hanime.tv",
        },
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6. TnaFlix (tnaflix.com/...video<id>)
# ---------------------------------------------------------------------------

def _extract_tnaflix_sources(soup: BeautifulSoup) -> List[Dict[str, Any]]:
    sources: List[Dict[str, Any]] = []
    seen = set()
    for el in soup.select("video source[src], source[src]"):
        src = (el.get("src") or "").strip()
        if not src or src in seen:
            continue
        seen.add(src)
        res_raw = str(el.get("size") or el.get("res") or el.get("label") or "")
        m = re.search(r"(\d{3,4})", res_raw)
        sources.append({"url": urljoin("https://www.tnaflix.com/", src), "height": int(m.group(1)) if m else 0, "label": res_raw})
    return sources


async def _resolve_tnaflix(url: str, resolution_pref: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(
        url,
        headers={"Referer": "https://www.tnaflix.com/", "User-Agent": DEFAULT_USER_AGENT},
        timeout=20.0,
    )
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"Failed to load TnaFlix page (HTTP {getattr(resp, 'status_code', 0)})")
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    sources = _extract_tnaflix_sources(soup)
    selected = select_mp4_source(sources, resolution_pref)
    if not selected:
        raise ValueError(f"No MP4 sources found on TnaFlix: {url}")
    meta = soup.select_one('meta[property="og:title"][content]')
    h1 = soup.select_one("h1")
    title = _clean_text(meta.get("content", "") if meta else (h1.get_text(strip=True) if h1 else "TnaFlix Video"))
    og_img = soup.select_one('meta[property="og:image"][content]')
    thumb = og_img.get("content", "") if og_img else ""
    return {
        "site_key": "tnaflix",
        "site_name": "TnaFlix",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": selected["url"],
        "headers": {"Referer": url},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6b. PigAV (pigav.com PeerTube API)
# ---------------------------------------------------------------------------

_PIGAV_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?pigav\.com/(?:w|videos/watch|videos/embed)/([a-zA-Z0-9\-_]+)"
)


def parse_pigav_video_payload(
    payload: Dict[str, Any],
    base_url: str = "https://pigav.com",
    resolution_pref: str = "best",
) -> Tuple[str, str, Optional[str], Optional[str]]:
    """Extract (title, thumbnail, m3u8_url, direct_url) from PigAV PeerTube video JSON."""
    title = _clean_text(payload.get("name") or "PigAV Video")
    raw_thumb = str(payload.get("thumbnailPath") or payload.get("previewPath") or "").strip()
    thumb = urljoin(base_url, raw_thumb) if raw_thumb else ""

    m3u8_url: Optional[str] = None
    for pl in payload.get("streamingPlaylists") or []:
        if isinstance(pl, dict):
            pu = str(pl.get("playlistUrl") or "").strip()
            if pu:
                m3u8_url = urljoin(base_url, pu)
                break

    direct_url: Optional[str] = None
    if not m3u8_url:
        mp4_sources: List[Dict[str, Any]] = []
        for f in payload.get("files") or []:
            if not isinstance(f, dict):
                continue
            furl = str(f.get("fileUrl") or "").strip()
            if not furl:
                continue
            res = f.get("resolution") if isinstance(f.get("resolution"), dict) else {}
            height = int(res.get("id") or 0)
            label = str(res.get("label") or (f"{height}p" if height else "")).strip()
            mp4_sources.append({"url": urljoin(base_url, furl), "height": height, "label": label})
        selected = select_mp4_source(mp4_sources, resolution_pref)
        if selected:
            direct_url = selected["url"]

    return title, thumb, m3u8_url, direct_url


async def _resolve_pigav(url: str, resolution_pref: str) -> Dict[str, Any]:
    m = _PIGAV_WATCH_RE.match(url)
    if not m:
        raise ValueError(f"Invalid PigAV URL: {url}")
    vid = m.group(1)
    api_url = f"https://pigav.com/api/v1/videos/{vid}"

    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        try:
            data = resp.json()
            return isinstance(data, dict) and bool(data.get("uuid") or data.get("shortUUID") or data.get("name"))
        except Exception:
            return False

    resp, host, reason = await fetch_with_mirrors(
        api_url,
        "pigav",
        _validate,
        timeout=15.0,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept": "application/json, text/plain, */*",
        },
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load PigAV video metadata: {url}")

    base = f"https://{host}" if host else "https://pigav.com"
    payload = resp.json()
    title, thumb, m3u8_url, direct_url = parse_pigav_video_payload(
        payload, base_url=base, resolution_pref=resolution_pref
    )
    if not m3u8_url and not direct_url:
        raise ValueError(f"No stream sources found on PigAV: {url}")

    return {
        "site_key": "pigav",
        "site_name": "PigAV",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": direct_url,
        "headers": {"Referer": f"{base}/", "Origin": base},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6c. RedTube, YouPorn & Pornhub (Aylo mediaDefinition / mediaDefinitions)
# ---------------------------------------------------------------------------

_REDTUBE_WATCH_RE = re.compile(r"^https?://(?:www\.)?redtube\.(?:com|net)/\d+(?:[/?#]|$)")
_YOUPORN_WATCH_RE = re.compile(r"^https?://(?:www\.)?you-?porn\.com/(?:watch|embed)/\d+")
_PORNHUB_WATCH_RE = re.compile(
    r"^https?://(?:[a-z0-9-]+\.)?pornhub\.(?:com|org)/view_video\.php\?.*viewkey=[a-zA-Z0-9_-]+"
)


def _is_pornhub_age_gate(text: str) -> bool:
    low = (text or "").lower()
    if 'id="age-verification' in low or "id='age-verification" in low:
        return True
    if "ageverificationwrapper" in low:
        return True
    if "age verification" in low and "mediadefinition" not in low:
        return True
    return False


def _extract_html_title_thumb(soup: BeautifulSoup, fallback_title: str) -> Tuple[str, str]:
    og_title = soup.select_one('meta[property="og:title"][content]')
    h1 = soup.select_one("h1")
    title = _clean_text(
        (og_title.get("content", "") if og_title else "")
        or (h1.get_text(" ", strip=True) if h1 else "")
        or (soup.title.get_text(" ", strip=True) if soup.title else fallback_title)
    )
    og_img = soup.select_one('meta[property="og:image"][content]')
    thumb = str(og_img.get("content") or "").strip() if og_img else ""
    return title or fallback_title, thumb


async def _resolve_aylo_site(
    url: str,
    site_key: str,
    site_name: str,
    resolution_pref: str,
) -> Dict[str, Any]:
    fetch_url = normalize_url_host(url, site_key)

    def _validate(resp: Any) -> bool:
        status = getattr(resp, "status_code", 0)
        if status != 200 or is_cf_interstitial(resp):
            print(
                f"[aylo] {site_key} watch rejected: status={status} url={getattr(resp, 'url', fetch_url)}",
                file=sys.stderr,
                flush=True,
            )
            return False
        text = getattr(resp, "text", "") or ""
        if site_key == "pornhub" and _is_pornhub_age_gate(text):
            print(
                f"[aylo] {site_key} watch hit age gate: url={getattr(resp, 'url', fetch_url)}",
                file=sys.stderr,
                flush=True,
            )
            return False
        has_media = "mediaDefinition" in text or "mediaDefinitions" in text
        if not has_media:
            title_m = re.search(r"<title[^>]*>(.*?)</title>", text, re.I | re.S)
            page_title = _clean_text(title_m.group(1)) if title_m else ""
            print(
                f"[aylo] {site_key} watch missing mediaDefinition: url={getattr(resp, 'url', fetch_url)} "
                f"len={len(text)} title={page_title!r}",
                file=sys.stderr,
                flush=True,
            )
        return has_media

    is_vpn = runtime_config.is_vpn_site(site_key)
    cookies_factory = (lambda _h: {"accessAgeDisclaimerPH": "1"}) if site_key == "pornhub" else None
    resp, host, reason = await fetch_with_mirrors(
        fetch_url,
        site_key,
        _validate,
        timeout=20.0 if is_vpn else 8.0,
        max_retries_per_host=2 if is_vpn else 1,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept-Language": "en-US,en;q=0.9",
        },
        cookies_factory=cookies_factory,
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load {site_name} watch page: {url}")

    final_url = str(getattr(resp, "url", "") or fetch_url)
    final_host = urlsplit(final_url).netloc or host or ""
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, f"{site_name} Video")

    resp_cookies: Dict[str, str] = {}
    raw_cookies = getattr(resp, "cookies", None)
    if raw_cookies is not None:
        try:
            resp_cookies = {
                str(k): str(v) for k, v in dict(raw_cookies).items() if k and v is not None
            }
        except Exception:
            resp_cookies = {}
    if site_key == "pornhub":
        resp_cookies["accessAgeDisclaimerPH"] = "1"

    media = await resolve_aylo_media(
        resp.text,
        final_url,
        resolution_pref=resolution_pref,
        headers={"Referer": final_url},
        mirror_host=final_host or None,
        cookies=resp_cookies or None,
    )
    m3u8_url = media.get("m3u8_url")
    direct_url = None if m3u8_url else media.get("direct_url")
    if not m3u8_url and not direct_url:
        raise ValueError(f"No playable HLS or MP4 source found on {site_name}: {url}")

    referer = f"https://{final_host}/" if final_host else final_url
    return {
        "site_key": site_key,
        "site_name": site_name,
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": direct_url,
        "headers": {"Referer": referer},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6d. HentaiMama (hentaimama.io DooPlay AJAX + dt_embed JWPlayer)
# ---------------------------------------------------------------------------

_HENTAIMAMA_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?hentaimama\.io/(?:episodes|tvshows)/[a-zA-Z0-9\-_]+"
)


def extract_hentaimama_embed_sources(embed_html: str) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Extract (hls_url, mp4_sources) from a HentaiMama dt_embed JWPlayer page."""
    if not embed_html:
        return None, []
    m_sources = re.search(r"sources\s*:\s*(\[.*?\])", embed_html, re.DOTALL)
    mp4_sources: List[Dict[str, Any]] = []
    hls_url: Optional[str] = None

    if m_sources:
        raw_arr = m_sources.group(1).replace("\\/", "/")
        try:
            items = json.loads(raw_arr)
        except Exception:
            items = []
        if isinstance(items, list):
            for entry in items:
                if not isinstance(entry, dict):
                    continue
                src = str(entry.get("file") or entry.get("src") or "").strip()
                if not src.startswith(("http://", "https://")):
                    continue
                etype = str(entry.get("type") or "").strip().lower()
                label = str(entry.get("label") or "").strip()
                if etype == "hls" or ".m3u8" in urlsplit(src).path.lower():
                    if not hls_url:
                        hls_url = src
                else:
                    m_h = re.search(r"(\d{3,4})", label or src)
                    height = int(m_h.group(1)) if m_h else 0
                    mp4_sources.append({"url": src, "height": height, "label": label})

    if not hls_url and not mp4_sources:
        m_m3u8 = re.search(r"https?:\\/\\/[^\"'\s]+\.m3u8[^\"'\s]*|https?://[^\"'\s]+\.m3u8[^\"'\s]*", embed_html)
        if m_m3u8:
            hls_url = m_m3u8.group(0).replace("\\/", "/")
        else:
            for m_mp4 in re.finditer(r"https?:\\/\\/[^\"'\s]+\.mp4[^\"'\s]*|https?://[^\"'\s]+\.mp4[^\"'\s]*", embed_html):
                u = m_mp4.group(0).replace("\\/", "/")
                m_h = re.search(r"(\d{3,4})p", u)
                mp4_sources.append({"url": u, "height": int(m_h.group(1)) if m_h else 0, "label": ""})

    return hls_url, mp4_sources


def _extract_hentaimama_post_and_options(soup: BeautifulSoup, html_text: str) -> Tuple[str, List[str]]:
    post_id = ""
    dl_modal = soup.select_one("#dt-dl-modal[data-post], [data-post]")
    if dl_modal:
        post_id = str(dl_modal.get("data-post") or "").strip()
    if not post_id:
        m_pid = re.search(r'"postId"\s*:\s*(\d+)|postid-(\d+)|data-post=["\'](\d+)', html_text)
        if m_pid:
            post_id = next((g for g in m_pid.groups() if g), "")

    opts: List[str] = []
    for a in soup.select('a.options[href^="#option-"]'):
        num = str(a.get("href") or "").replace("#option-", "").strip()
        if num.isdigit() and num not in opts:
            opts.append(num)
    if not opts:
        opts = ["5", "3", "1"]
    return post_id, opts


async def _resolve_hentaimama(url: str, resolution_pref: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    target_url = url
    resp, host, reason = await fetch_with_mirrors(
        target_url,
        "hentaimama",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load HentaiMama page: {url}")

    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")

    # Series pages (/tvshows/...) link to episode pages (/episodes/...)
    if "/tvshows/" in urlsplit(str(getattr(resp, "url", "") or target_url)).path:
        ep_link = soup.select_one('a[href*="/episodes/"]')
        if not ep_link or not ep_link.get("href"):
            raise ValueError(f"No episodes found on HentaiMama series page: {url}")
        target_url = urljoin(f"https://{host or 'hentaimama.io'}/", ep_link["href"])
        resp, host, reason = await fetch_with_mirrors(
            target_url,
            "hentaimama",
            _validate,
            timeout=20.0,
            headers_factory=lambda h: {"Referer": f"https://{h}/"},
        )
        if reason != "ok" or resp is None:
            raise ValueError(f"Failed to load HentaiMama episode page: {target_url}")
        soup = await run_cpu(BeautifulSoup, resp.content, "lxml")

    base = f"https://{host}" if host else "https://hentaimama.io"
    title, thumb = _extract_html_title_thumb(soup, "HentaiMama Video")
    post_id, option_nums = _extract_hentaimama_post_and_options(soup, resp.text)

    embed_urls: List[str] = []
    for ifr in soup.select(".playex iframe[src], .player_sist iframe[src]"):
        src = html.unescape(str(ifr.get("src") or "").strip())
        if src and src not in embed_urls:
            embed_urls.append(urljoin(base, src))

    if post_id:
        ajax_url = f"{base}/wp-admin/admin-ajax.php"
        for opt in option_nums:
            try:
                async with host_limiter.acquire(ajax_url, site_key="hentaimama"):
                    ajax_resp = await interactive_pool.post(
                        ajax_url,
                        data={"action": "get_player_contents", "a": post_id, "i": opt},
                        headers={
                            "Referer": target_url,
                            "Origin": base,
                            "User-Agent": DEFAULT_USER_AGENT,
                            "X-Requested-With": "XMLHttpRequest",
                        },
                        timeout=15.0,
                    )
                if getattr(ajax_resp, "status_code", 0) != 200:
                    continue
                arr = ajax_resp.json()
                if isinstance(arr, list):
                    for snippet in arr:
                        if not isinstance(snippet, str) or not snippet:
                            continue
                        m_src = re.search(r'src=["\']([^"\']+)["\']', snippet)
                        if m_src:
                            eu = urljoin(base, html.unescape(m_src.group(1)))
                            if eu not in embed_urls:
                                embed_urls.append(eu)
            except Exception:
                continue

    for embed_url in embed_urls:
        try:
            async with host_limiter.acquire(embed_url, site_key="hentaimama"):
                emb_resp = await interactive_pool.get(
                    embed_url,
                    headers={"Referer": target_url, "User-Agent": DEFAULT_USER_AGENT},
                    timeout=15.0,
                )
            if getattr(emb_resp, "status_code", 0) != 200:
                continue
            hls_url, mp4_sources = extract_hentaimama_embed_sources(emb_resp.text)
            selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
            if selected_mp4 or hls_url:
                return {
                    "site_key": "hentaimama",
                    "site_name": "HentaiMama",
                    "title": title,
                    "thumbnail": thumb,
                    "m3u8_url": hls_url if not selected_mp4 else None,
                    "direct_url": selected_mp4["url"] if selected_mp4 else None,
                    "headers": {"Referer": f"{base}/", "Origin": base},
                    "needs_fake_header_strip": False,
                }
        except Exception:
            continue

    raise ValueError(f"No playable stream found across HentaiMama mirrors: {url}")


# ---------------------------------------------------------------------------
# 6e. JavBangers (javbangers.com KVS kt_player flashvars)
# ---------------------------------------------------------------------------

_JAVBANGERS_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?javbangers\.com/video/\d+(?:/[^/?#]*)?/?(?:[?#].*)?$"
)


async def _resolve_javbangers(url: str, resolution_pref: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, host, reason = await fetch_with_mirrors(
        url,
        "javbangers",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load JavBangers watch page: {url}")

    base = f"https://{host}" if host else "https://www.javbangers.com"
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "JavBangers Video")
    fv = extract_kt_player_flashvars(resp.text)
    if not title or title == "JavBangers Video":
        title = _clean_text(fv.get("video_title") or "JavBangers Video")
    if not thumb:
        thumb = str(fv.get("preview_url") or "").strip()

    hls_sources, mp4_sources = extract_kvs_sources(resp.text, base_url=base)
    selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
    hls_url = hls_sources[0]["url"] if hls_sources else None
    if not selected_mp4 and not hls_url:
        raise ValueError(f"No playable stream found on JavBangers: {url}")

    return {
        "site_key": "javbangers",
        "site_name": "JavBangers",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": hls_url if not selected_mp4 else None,
        "direct_url": selected_mp4["url"] if selected_mp4 else None,
        "headers": {"Referer": f"{base}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6e-bis. IndianSexStories3 & DesiTales2 (Desi KVS sites)
# ---------------------------------------------------------------------------

_ISS3_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?indiansexstories3\.com/videos/"
    r"(?!(?:latest-updates|top-rated|most-popular|categories|category|search|tags)/?(?:[?#].*)?$)"
    r"(?![^/?#]+\.php(?:[/?#]|$))"
    r"[^/?#]+/?(?:[?#].*)?$",
    re.IGNORECASE,
)

_DESITALES2_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?desitales2\.com/videos/"
    r"(?!(?:latest-updates|top-rated|most-popular|categories|category|search|tags)/?(?:[?#].*)?$)"
    r"(?![^/?#]+\.php(?:[/?#]|$))"
    r"[^/?#]+/?(?:[?#].*)?$",
    re.IGNORECASE,
)


def _extract_jsonld_content_url(soup: BeautifulSoup) -> Optional[str]:
    for script in soup.select('script[type="application/ld+json"]'):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        items = data if isinstance(data, list) else [data]
        for obj in items:
            if isinstance(obj, dict):
                cu = str(obj.get("contentUrl") or "").strip()
                if cu.startswith(("http://", "https://")):
                    return cu
    return None


async def _resolve_desi_kvs(
    url: str,
    *,
    site_key: str,
    site_name: str,
    default_host: str,
    resolution_pref: str,
    referer_from_item: bool = False,
    jsonld_fallback: bool = False,
) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return "/404.php" not in str(getattr(resp, "url", "") or "").lower()

    resp, host, reason = await fetch_with_mirrors(
        url,
        site_key,
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load {site_name} watch page: {url}")

    resolved_host = host or default_host
    base = f"https://{resolved_host}"
    item_url = str(getattr(resp, "url", "") or url)
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, f"{site_name} Video")
    fv = extract_kt_player_flashvars(resp.text)
    if not title or title == f"{site_name} Video":
        title = _clean_text(fv.get("video_title") or f"{site_name} Video")
    if not thumb:
        thumb = str(fv.get("preview_url") or "").strip()

    hls_sources, mp4_sources = extract_kvs_sources(resp.text, base_url=base)
    selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
    hls_url = hls_sources[0]["url"] if hls_sources else None
    direct_url = selected_mp4["url"] if selected_mp4 else None

    if not direct_url and not hls_url and jsonld_fallback:
        direct_url = _extract_jsonld_content_url(soup)

    if not direct_url and not hls_url:
        raise ValueError(f"No playable stream found on {site_name}: {url}")

    return {
        "site_key": site_key,
        "site_name": site_name,
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": hls_url if not direct_url else None,
        "direct_url": direct_url,
        "headers": {"Referer": item_url if referer_from_item else f"https://{resolved_host}/"},
        "needs_fake_header_strip": False,
    }


async def _resolve_indiansexstories3(url: str, resolution_pref: str) -> Dict[str, Any]:
    return await _resolve_desi_kvs(
        url,
        site_key="indiansexstories3",
        site_name="IndianSexStories3",
        default_host="www.indiansexstories3.com",
        resolution_pref=resolution_pref,
        referer_from_item=False,
        jsonld_fallback=False,
    )


async def _resolve_desitales2(url: str, resolution_pref: str) -> Dict[str, Any]:
    return await _resolve_desi_kvs(
        url,
        site_key="desitales2",
        site_name="DesiTales2",
        default_host="www.desitales2.com",
        resolution_pref=resolution_pref,
        referer_from_item=True,
        jsonld_fallback=True,
    )


# ---------------------------------------------------------------------------
# 6e-ter. MasaHub & FSIBlog (Desi WP-Script sites)
# ---------------------------------------------------------------------------

_MASAHUB_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?masahub\.fyi/"
    r"(?!$|page/|category/|tag/|tags/|actor/|actors/|pornstar/|pornstars/|wp-|feed/|\?)"
    r"(?![^?#]*\.php(?:[/?#]|$))"
    r"[^?#]+/?(?:[?#].*)?$",
    re.IGNORECASE,
)

_FSIBLOG_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?fsiblog\.post\.in/"
    r"(?!$|page/|category/|tag/|tags/|actor/|actors/|pornstar/|pornstars/|wp-|feed/|\?)"
    r"(?![^?#]*\.php(?:[/?#]|$))"
    r"[^?#]+/?(?:[?#].*)?$",
    re.IGNORECASE,
)

_LULUSTREAM_HOST_RE = re.compile(r"(?:^|\.)lulu(?:vido|vid|stream|vdo)\.[a-z0-9]+$", re.IGNORECASE)
_STREAMFILE_HOST_RE = re.compile(r"(?:^|\.)streamfile\.[a-z0-9]+$", re.IGNORECASE)
_XVS_CODE_RE = re.compile(r"""var\s+code\s*=\s*['"]([a-z0-9]+)['"]""", re.IGNORECASE)
_EMBED_M3U8_RE = re.compile(r"""https?://[^\s'"\\<>]+\.m3u8(?:[^\s'"\\<>]*)?""", re.IGNORECASE)
_EMBED_MP4_RE = re.compile(r"""https?://[^\s'"\\<>]+\.mp4(?:[^\s'"\\<>]*)?""", re.IGNORECASE)


def _extract_jsonld_embed_urls(soup: BeautifulSoup, base_url: str) -> List[str]:
    urls: List[str] = []
    for script in soup.select('script[type="application/ld+json"]'):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        objs = data if isinstance(data, list) else [data]
        for obj in objs:
            if not isinstance(obj, dict):
                continue
            candidates = [obj]
            if isinstance(obj.get("@graph"), list):
                candidates.extend(x for x in obj["@graph"] if isinstance(x, dict))
            for item in candidates:
                for key in ("embedUrl", "contentUrl"):
                    val = str(item.get(key) or "").strip()
                    if val and not val.startswith(("data:", "#", "javascript:")):
                        urls.append(urljoin(base_url, val))
    return urls


def _extract_lulustream_media(html_text: str) -> Tuple[Optional[str], Optional[str]]:
    if not html_text:
        return None, None
    candidates: List[str] = []
    for script in re.findall(r"<script[^>]*>(.*?)</script>", html_text, re.DOTALL | re.IGNORECASE):
        if "eval(function(p,a,c,k,e,d)" in script:
            unpacked = unpack_js_eval(script)
            if unpacked:
                candidates.append(unpacked)
        candidates.append(script)
    candidates.append(html_text)

    m3u8_url: Optional[str] = None
    mp4_url: Optional[str] = None
    for blob in candidates:
        normalized = blob.replace("\\/", "/")
        if not m3u8_url:
            m = _EMBED_M3U8_RE.search(normalized)
            if m:
                m3u8_url = m.group(0)
        if not mp4_url:
            m = _EMBED_MP4_RE.search(normalized)
            if m:
                mp4_url = m.group(0)
        if m3u8_url:
            break
    return m3u8_url, mp4_url


async def _resolve_masahub(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        "masahub",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load MasaHub watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "MasaHub Video")
    direct_url = extract_videojs_or_jsonld_mp4(resp.text, base_url=item_url)
    if not direct_url:
        raise ValueError(f"No playable stream found on MasaHub: {url}")

    return {
        "site_key": "masahub",
        "site_name": "MasaHub",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": direct_url,
        "headers": {"Referer": item_url},
        "needs_fake_header_strip": False,
    }


async def _resolve_fsiblog(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        "fsiblog",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load FSIBlog watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "FSIBlog Video")

    direct_mp4 = extract_videojs_or_jsonld_mp4(resp.text, base_url=item_url)
    if direct_mp4:
        return {
            "site_key": "fsiblog",
            "site_name": "FSIBlog",
            "title": title,
            "thumbnail": thumb,
            "m3u8_url": None,
            "direct_url": direct_mp4,
            "headers": {"Referer": item_url},
            "needs_fake_header_strip": False,
        }

    embed_urls: List[str] = []
    seen_embeds = set()
    for iframe in soup.select("iframe"):
        raw = (iframe.get("src") or iframe.get("data-src") or "").strip()
        if not raw or raw.startswith(("about:", "data:", "#", "javascript:")):
            continue
        full = urljoin(item_url, raw)
        if full not in seen_embeds:
            seen_embeds.add(full)
            embed_urls.append(full)
    for extra in _extract_jsonld_embed_urls(soup, item_url):
        if extra not in seen_embeds:
            seen_embeds.add(extra)
            embed_urls.append(extra)

    for embed_url in embed_urls:
        host = (urlsplit(embed_url).hostname or "").lower()
        is_lulu = bool(_LULUSTREAM_HOST_RE.search(host))
        is_streamfile = bool(_STREAMFILE_HOST_RE.search(host))
        if not (is_lulu or is_streamfile):
            continue

        candidates = [embed_url]
        if is_lulu and host != "luluvido.com":
            candidates.append(swap_host(embed_url, "luluvido.com"))

        for target_embed in candidates:
            embed_host = (urlsplit(target_embed).hostname or "").lower()
            hdrs: Dict[str, str] = {
                "Referer": item_url,
                "User-Agent": DEFAULT_USER_AGENT,
            }
            cookies: Optional[Dict[str, str]] = None
            ov = runtime_config.get_cf_override("fsiblog", embed_host)
            if ov:
                if ov.get("user_agent"):
                    hdrs["User-Agent"] = ov["user_agent"]
                cookies = ov.get("cookies") or None

            try:
                async with host_limiter.acquire(target_embed):
                    emb_resp = await interactive_pool.get(
                        target_embed,
                        headers=hdrs,
                        cookies=cookies,
                        timeout=15.0,
                    )
            except Exception:
                continue

            if is_cf_interstitial(emb_resp):
                raise CfChallengeRequiredError(embed_host, target_embed)
            if getattr(emb_resp, "status_code", 0) != 200:
                continue

            emb_html = getattr(emb_resp, "text", "") or ""
            m3u8_url, mp4_url = _extract_lulustream_media(emb_html)

            if not (m3u8_url or mp4_url) and is_streamfile:
                code_match = _XVS_CODE_RE.search(emb_html)
                if not code_match:
                    path_seg = urlsplit(target_embed).path.rstrip("/").split("/")[-1]
                    file_code = path_seg.split(".")[0] if path_seg else ""
                else:
                    file_code = code_match.group(1)

                if file_code:
                    dl_url = f"https://{embed_host}/dl"
                    dl_hdrs = {
                        **hdrs,
                        "Referer": target_embed,
                        "Origin": f"https://{embed_host}",
                        "X-Requested-With": "XMLHttpRequest",
                    }
                    try:
                        async with host_limiter.acquire(dl_url):
                            dl_resp = await interactive_pool.post(
                                dl_url,
                                data={
                                    "op": "play",
                                    "file_code": file_code,
                                    "embed": "1",
                                    "u": urlsplit(target_embed).path or "/",
                                    "ref": item_url,
                                },
                                headers=dl_hdrs,
                                cookies=cookies,
                                timeout=15.0,
                            )
                        if getattr(dl_resp, "status_code", 0) == 200:
                            payload = dl_resp.json()
                            if isinstance(payload, dict) and payload.get("status") == "ok":
                                combined = f"{payload.get('html') or ''}\n{payload.get('js') or ''}"
                                m3u8_url, mp4_url = _extract_lulustream_media(combined)
                    except Exception:
                        pass

            if m3u8_url or mp4_url:
                return {
                    "site_key": "fsiblog",
                    "site_name": "FSIBlog",
                    "title": title,
                    "thumbnail": thumb,
                    "m3u8_url": m3u8_url,
                    "direct_url": None if m3u8_url else mp4_url,
                    "headers": {
                        "Referer": f"https://{embed_host}/",
                        "Origin": f"https://{embed_host}",
                    },
                    "needs_fake_header_strip": False,
                }

    raise ValueError("Embed host unavailable or unsupported")


# ---------------------------------------------------------------------------
# 6e-quater. MyDesi2 (Custom WordPress video site)
# ---------------------------------------------------------------------------

_MYDESI2_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?mydesi2\.net/"
    r"(?!$|page/|category/|tag/|tags/|actor/|actors/|pornstar/|pornstars/|wp-|feed/|\?)"
    r"(?![^?#]*\.php(?:[/?#]|$))"
    r"[^?#]+/?(?:[?#].*)?$",
    re.IGNORECASE,
)


def _extract_mydesi2_player_url(
    soup: BeautifulSoup,
    base_url: str,
    resolution_pref: str = "best",
) -> Optional[str]:
    player = soup.select_one("#player")
    if player is None:
        return None

    raw_sources = str(player.get("data-sources") or "").strip()
    if raw_sources:
        try:
            parsed = json.loads(raw_sources)
        except Exception:
            parsed = None
        if isinstance(parsed, list):
            normalized: List[Dict[str, Any]] = []
            for item in parsed:
                if isinstance(item, str) and item.strip():
                    normalized.append({"url": urljoin(base_url, item.strip()), "height": 0, "label": ""})
                elif isinstance(item, dict):
                    raw_url = str(item.get("src") or item.get("url") or item.get("file") or "").strip()
                    if not raw_url:
                        continue
                    label = str(item.get("label") or item.get("res") or item.get("quality") or "").strip()
                    height = 0
                    for cand in (item.get("height"), item.get("size"), item.get("res"), label):
                        m = re.search(r"(\d{3,4})", str(cand or ""))
                        if m:
                            height = int(m.group(1))
                            break
                    normalized.append(
                        {
                            "url": urljoin(base_url, raw_url),
                            "height": height,
                            "label": label or (f"{height}p" if height else ""),
                        }
                    )
            picked = select_mp4_source(normalized, resolution_pref)
            if picked and picked.get("url"):
                return str(picked["url"])

    raw_src = str(player.get("data-src") or "").strip()
    if raw_src and not raw_src.startswith(("data:", "#", "javascript:")):
        return urljoin(base_url, raw_src)
    return None


async def _resolve_mydesi2(url: str, resolution_pref: str = "best") -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, host, reason = await fetch_with_mirrors(
        url,
        "mydesi2",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load MyDesi2 watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "MyDesi2 Video")
    direct_url = _extract_mydesi2_player_url(soup, item_url, resolution_pref)
    if not direct_url:
        raise ValueError(f"No playable stream found on MyDesi2: {url}")

    ref_host = host or (urlsplit(item_url).hostname or "www.mydesi2.net")
    return {
        "site_key": "mydesi2",
        "site_name": "MyDesi2",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": direct_url,
        "headers": {"Referer": f"https://{ref_host}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6f. Eporner (eporner.com base-36 chunk hash + /xhr/video/<id>)
# ---------------------------------------------------------------------------

_EPORNER_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?eporner\.com/(?:video-([A-Za-z0-9]+)|hd-porn/([A-Za-z0-9]+)|embed/([A-Za-z0-9]+))(?:/|$)"
)


def eporner_derive_hash(hex_hash: str) -> str:
    """Convert Eporner's 32-char hex player hash into base-36 8-hex-char chunks."""
    raw = str(hex_hash or "").strip().lower()
    if len(raw) < 8 or len(raw) % 8 != 0 or not re.fullmatch(r"[0-9a-f]+", raw):
        return ""
    chars = "0123456789abcdefghijklmnopqrstuvwxyz"
    out_parts: List[str] = []
    for i in range(0, len(raw), 8):
        val = int(raw[i : i + 8], 16)
        if val == 0:
            out_parts.append("0")
            continue
        digits: List[str] = []
        while val:
            digits.append(chars[val % 36])
            val //= 36
        out_parts.append("".join(reversed(digits)))
    return "".join(out_parts)


def extract_eporner_vid_and_hash(html_text: str, fallback_vid: str = "") -> Tuple[str, str]:
    """Extract Eporner video ID and hex hash from watch-page HTML."""
    vid = ""
    hex_hash = ""
    m_vid = re.search(r"EP\.video\.player\.vid\s*=\s*['\"]([^'\"]+)['\"]", html_text or "")
    if m_vid:
        vid = m_vid.group(1).strip()
    if not vid:
        m_vid2 = re.search(r"\bvid\s*[:=]\s*['\"]([A-Za-z0-9]+)['\"]", html_text or "")
        if m_vid2:
            vid = m_vid2.group(1).strip()
    if not vid:
        vid = fallback_vid.strip()

    m_hash = re.search(r"EP\.video\.player\.hash\s*=\s*['\"]([0-9a-fA-F]+)['\"]", html_text or "")
    if m_hash:
        hex_hash = m_hash.group(1).strip()
    if not hex_hash:
        m_hash2 = re.search(r"\bhash\s*[:=]\s*['\"]([0-9a-fA-F]{32})['\"]", html_text or "")
        if m_hash2:
            hex_hash = m_hash2.group(1).strip()
    return vid, hex_hash


def parse_eporner_xhr_sources(payload: Any) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Parse Eporner `/xhr/video/<id>` JSON into (hls_url, mp4_sources)."""
    if not isinstance(payload, dict):
        return None, []
    sources = payload.get("sources")
    if not isinstance(sources, dict):
        return None, []

    mp4_sources: List[Dict[str, Any]] = []
    seen_mp4 = set()
    mp4_map = sources.get("mp4")
    if isinstance(mp4_map, dict):
        for key, entry in mp4_map.items():
            if not isinstance(entry, dict):
                continue
            src = str(entry.get("src") or "").strip()
            if not src.startswith(("http://", "https://")) or src in seen_mp4:
                continue
            seen_mp4.add(src)
            label = str(entry.get("labelShort") or key or "").strip()
            low = label.lower()
            if "4k" in low:
                height = 2160
            elif "2k" in low:
                height = 1440
            else:
                mh = re.search(r"(\d{3,4})", label or src)
                height = int(mh.group(1)) if mh else 0
            mp4_sources.append({"url": src, "height": height, "label": label})

    hls_url: Optional[str] = None
    hls_map = sources.get("hls")
    if isinstance(hls_map, dict):
        auto = hls_map.get("auto")
        if isinstance(auto, dict) and auto.get("src"):
            hls_url = str(auto["src"]).strip()
        if not hls_url:
            for entry in hls_map.values():
                if isinstance(entry, dict) and entry.get("src"):
                    hls_url = str(entry["src"]).strip()
                    break

    return hls_url, mp4_sources


async def _resolve_eporner(url: str, resolution_pref: str) -> Dict[str, Any]:
    m_url = _EPORNER_WATCH_RE.match(url)
    fallback_vid = next((g for g in (m_url.groups() if m_url else ()) if g), "")

    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, host, reason = await fetch_with_mirrors(
        url,
        "eporner",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
        http_version=CurlHttpVersion.V1_1,
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load Eporner watch page: {url}")

    final_host = urlsplit(str(getattr(resp, "url", "") or url)).netloc or host or "www.eporner.com"
    base = f"https://{final_host}"
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "Eporner Video")

    vid, hex_hash = extract_eporner_vid_and_hash(resp.text, fallback_vid=fallback_vid)
    derived_hash = eporner_derive_hash(hex_hash)
    if not vid or not derived_hash:
        raise ValueError(f"Missing Eporner video id or player hash: {url}")

    xhr_url = (
        f"{base}/xhr/video/{vid}?hash={derived_hash}"
        f"&domain={final_host}&fallback=false&embed=false&supportedFormats=hls,dash,mp4"
    )
    async with host_limiter.acquire(xhr_url, site_key="eporner"):
        xhr_resp = await interactive_pool.get(
            xhr_url,
            headers={
                "Referer": str(getattr(resp, "url", "") or url),
                "Accept": "application/json, text/plain, */*",
                "User-Agent": DEFAULT_USER_AGENT,
            },
            timeout=15.0,
            http_version=CurlHttpVersion.V1_1,
        )
    if getattr(xhr_resp, "status_code", 0) >= 400:
        raise ValueError(f"Eporner XHR returned HTTP {getattr(xhr_resp, 'status_code', 0)}")

    hls_url, mp4_sources = parse_eporner_xhr_sources(xhr_resp.json())
    selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
    if not selected_mp4 and not hls_url:
        raise ValueError(f"No playable stream found on Eporner: {url}")

    return {
        "site_key": "eporner",
        "site_name": "Eporner",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": hls_url if not selected_mp4 else None,
        "direct_url": selected_mp4["url"] if selected_mp4 else None,
        "headers": {"Referer": f"{base}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6g. SpankBang (spankbang.com stream_data JS/JSON + CF challenge)
# ---------------------------------------------------------------------------

_SPANKBANG_WATCH_RE = re.compile(
    r"^https?://(?:[a-z0-9-]+\.)?spankbang\.(?:com|party)/"
    r"(?:[a-zA-Z0-9]+/video(?:/[^?#]*)?|[a-zA-Z0-9-]+/playlist/[^?#]+|[a-zA-Z0-9]+/embed/?)"
    r"(?:[?#].*)?$"
)


def _extract_balanced_brace_object(text: str, start_brace_idx: int) -> Optional[str]:
    depth = 0
    in_quote: Optional[str] = None
    escaped = False
    for idx in range(start_brace_idx, len(text)):
        ch = text[idx]
        if in_quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == in_quote:
                in_quote = None
            continue
        if ch in ('"', "'"):
            in_quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start_brace_idx : idx + 1]
    return None


def extract_spankbang_stream_data(html_text: str) -> Dict[str, Any]:
    """Extract `stream_data = { ... }` JS/JSON object from a SpankBang watch page."""
    if not html_text:
        return {}
    m = re.search(r"stream_data\s*=\s*\{", html_text)
    if m:
        raw_obj = _extract_balanced_brace_object(html_text, m.end() - 1)
        if raw_obj:
            for candidate in (raw_obj, raw_obj.replace("\\/", "/")):
                try:
                    parsed = json.loads(candidate)
                    if isinstance(parsed, dict):
                        return parsed
                except Exception:
                    pass
            py_like = re.sub(r"\btrue\b", "True", raw_obj)
            py_like = re.sub(r"\bfalse\b", "False", py_like)
            py_like = re.sub(r"\bnull\b", "None", py_like)
            try:
                parsed = ast.literal_eval(py_like)
                if isinstance(parsed, dict):
                    return parsed
            except Exception:
                pass

    # Regex fallback for common keys
    out: Dict[str, Any] = {}
    for key in ("m3u8", "4k", "2160p", "1080p", "720p", "480p", "360p", "240p"):
        km = re.search(rf"['\"]{re.escape(key)}['\"]\s*:\s*\[([^\]]+)\]", html_text)
        if km:
            urls = re.findall(r"['\"](https?://[^'\"]+)['\"]", km.group(1).replace("\\/", "/"))
            if urls:
                out[key] = urls
    return out


def parse_spankbang_stream_data(stream_data: Dict[str, Any]) -> Tuple[Optional[str], List[Dict[str, Any]]]:
    """Normalize SpankBang `stream_data` into (hls_url, mp4_sources)."""
    if not isinstance(stream_data, dict):
        return None, []

    def _first_url(val: Any) -> str:
        if isinstance(val, list):
            for item in val:
                u = str(item or "").strip().replace("\\/", "/")
                if u.startswith(("http://", "https://")):
                    return u
            return ""
        u = str(val or "").strip().replace("\\/", "/")
        return u if u.startswith(("http://", "https://")) else ""

    hls_url: Optional[str] = None
    raw_m3u8 = _first_url(stream_data.get("m3u8"))
    if raw_m3u8:
        hls_url = raw_m3u8

    height_map = {
        "4k": 2160,
        "2160p": 2160,
        "2k": 1440,
        "1440p": 1440,
        "1080p": 1080,
        "720p": 720,
        "480p": 480,
        "360p": 360,
        "240p": 240,
    }
    mp4_sources: List[Dict[str, Any]] = []
    seen = set()
    for key, val in stream_data.items():
        k_low = str(key or "").strip().lower()
        if k_low in ("m3u8", "cover_image", "thumbnail"):
            continue
        u = _first_url(val)
        if not u or u in seen:
            continue
        if ".m3u8" in urlsplit(u).path.lower():
            if not hls_url:
                hls_url = u
            continue
        if k_low not in height_map and ".mp4" not in urlsplit(u).path.lower():
            continue
        seen.add(u)
        height = height_map.get(k_low, 0)
        if not height:
            mh = re.search(r"(\d{3,4})", k_low)
            height = int(mh.group(1)) if mh else 0
        mp4_sources.append({"url": u, "height": height, "label": k_low})

    return hls_url, mp4_sources


async def _resolve_spankbang(url: str, resolution_pref: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    resp, host, reason = await fetch_with_mirrors(
        url,
        "spankbang",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load SpankBang watch page: {url}")

    base = f"https://{host}" if host else "https://spankbang.com"
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "SpankBang Video")

    stream_data = extract_spankbang_stream_data(resp.text)
    if not thumb:
        cover = str(stream_data.get("cover_image") or stream_data.get("thumbnail") or "").strip()
        if cover.startswith(("http://", "https://")):
            thumb = cover

    hls_url, mp4_sources = parse_spankbang_stream_data(stream_data)
    selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
    if not selected_mp4 and not hls_url:
        raise ValueError(f"No stream_data sources found on SpankBang: {url}")

    return {
        "site_key": "spankbang",
        "site_name": "SpankBang",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": hls_url if not selected_mp4 else None,
        "direct_url": selected_mp4["url"] if selected_mp4 else None,
        "headers": {"Referer": f"{base}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6h. xHamster (window.initials + xplayer.js URL deciphering)
# ---------------------------------------------------------------------------

_XHAMSTER_WATCH_RE = re.compile(
    r"^https?://(?:[a-z0-9-]+\.)?xhamster(?:\d+)?\.(?:com|desi)/videos/[^/?#]+"
)

_XH_CIPHER_KEY = 1237489019
_XH_CIPHER_TABLE = "mK5kEwoGMevnTQcqLdYz-jt394J6xy_10hSIPAROBW8lCUrZiHVDp2gNufsbX7aF"
_XH_CIPHER_MAP = {ch: idx for idx, ch in enumerate(_XH_CIPHER_TABLE)}
_XH_CIPHER_ORDER = (4, 5, 1, 0, 2, 3)


def _xh_rotl32(val: int, shift: int) -> int:
    n = shift & 31
    v = val & 0xFFFFFFFF
    if n == 0:
        return v
    return ((v << n) | (v >> (32 - n))) & 0xFFFFFFFF


def _xh_prng_step(algo: int, state: int) -> Tuple[int, int]:
    t = state & 0xFFFFFFFF
    if algo == 0:
        e = (t + 0x8164D35D) & 0xFFFFFFFF
        n = ((e ^ (e >> 15)) * 0x37C82373) & 0xFFFFFFFF
        o = ((n ^ (n >> 13)) * 0x0A4955D1) & 0xFFFFFFFF
        return e, (o ^ (o >> 16)) & 0xFF
    if algo == 1:
        e = ((t * 0xC2569A5D) + 0x0299B133) & 0xFFFFFFFF
        return e, ((e ^ (e >> 17)) >> ((e >> 28) + 8)) & 0xFF
    if algo == 2:
        e = (t + 0x697D0BB7) & 0xFFFFFFFF
        n = (e ^ (e << 7)) & 0xFFFFFFFF
        o = ((n ^ (n >> 11)) * 0xFB43A483) & 0xFFFFFFFF
        return e, (o >> 19) & 0xFF
    if algo == 3:
        e = (t + 0xE5939839) & 0xFFFFFFFF
        n = ((_xh_rotl32(e, 11) ^ e) + 0x2965C351) & 0xFFFFFFFF
        o = ((n ^ (n >> 12)) * 0x0228CE65) & 0xFFFFFFFF
        return e, (o >> 21) & 0xFF
    if algo == 4:
        e = ((t * 0xAADAD1E9) + 0xEC5E86A1) & 0xFFFFFFFF
        out = _xh_rotl32((e ^ (e >> 13)) & 0xFFFFFFFF, 32 - (e >> 27))
        return e, out & 0xFF
    e = (t + 0xA645B893) & 0xFFFFFFFF
    n = (e * 0x6A077C9D) & 0xFFFFFFFF
    o = ((n ^ (n >> 16)) * 0xD6EA4269) & 0xFFFFFFFF
    return e, (((o ^ (o >> 12)) + (e >> 7)) & 0xFFFFFFFF) >> 8 & 0xFF


def decode_xhamster_url(value: Any) -> str:
    """Decode xHamster's xplayerSettings ciphered URL; pass plaintext http(s) URLs through."""
    s = str(value or "").strip()
    if not s or s.startswith(("http://", "https://")):
        return s
    if len(s) % 4 == 1:
        return s

    raw = bytearray()
    for i in range(0, len(s), 4):
        chunk = s[i : i + 4]
        acc = 0
        for j in range(4):
            idx = _XH_CIPHER_MAP.get(chunk[j], -1) if j < len(chunk) else 0
            if idx < 0:
                return s
            acc = (acc << 6) | idx
        for j in range(len(chunk) - 1):
            raw.append((acc >> (16 - 8 * j)) & 0xFF)

    if len(raw) <= 5:
        return s

    r = len(raw) - 4
    seed = ((raw[r] | (raw[r + 1] << 8) | (raw[r + 2] << 16) | (raw[r + 3] << 24)) ^ _XH_CIPHER_KEY) & 0xFFFFFFFF
    algo = _XH_CIPHER_ORDER[(((seed * 0xE8980BA3) & 0xFFFFFFFF) >> 16) % 6]
    u = (seed + _XH_CIPHER_KEY) & 0xFFFFFFFF
    decoded: List[int] = []
    for i in range(r):
        u, k = _xh_prng_step(algo, u)
        decoded.append(raw[i] ^ k)

    payload = decoded[:-1]
    if not payload or not all(32 <= b <= 126 for b in payload):
        return s

    chk = _XH_CIPHER_KEY
    for b in payload:
        chk = ((chk ^ b) * 0x7B18FB91) & 0xFFFFFFFF
    if (chk >> 24) != decoded[-1]:
        return s
    return "".join(chr(b) for b in payload)


def _extract_xhamster_initials(html_text: str, soup: Optional[BeautifulSoup] = None) -> Dict[str, Any]:
    candidates: List[str] = []
    if soup is not None:
        script_el = soup.select_one("#initials-script")
        if script_el is not None:
            script_txt = script_el.string or script_el.get_text() or ""
            if script_txt.strip():
                candidates.append(script_txt)
    if html_text:
        candidates.append(html_text)

    for text in candidates:
        m = re.search(r"window\.initials\s*=\s*\{", text)
        if not m:
            continue
        raw_obj = _extract_balanced_brace_object(text, m.end() - 1)
        if not raw_obj:
            continue
        for cand in (raw_obj, raw_obj.replace("\\/", "/")):
            try:
                parsed = json.loads(cand)
                if isinstance(parsed, dict):
                    return parsed
            except Exception:
                continue
    return {}


def _pick_xhamster_decoded_url(entry: Any) -> Optional[str]:
    if isinstance(entry, str):
        u = decode_xhamster_url(entry)
        return u if u.startswith(("http://", "https://")) else None
    if isinstance(entry, list):
        for item in entry:
            u = _pick_xhamster_decoded_url(item)
            if u:
                return u
        return None
    if isinstance(entry, dict):
        for key in ("url", "fallback"):
            raw = entry.get(key)
            if raw:
                u = decode_xhamster_url(raw)
                if u.startswith(("http://", "https://")):
                    return u
    return None


def _parse_xhamster_watch_page(
    content: bytes,
    html_text: str,
    resolution_pref: str,
) -> Dict[str, Any]:
    soup = BeautifulSoup(content, "lxml")
    initials = _extract_xhamster_initials(html_text, soup)

    title, thumb = _extract_html_title_thumb(soup, "")
    title = re.sub(r"\s+\|\s+xHamster\s*$", "", title, flags=re.IGNORECASE).strip()

    vm = initials.get("videoModel") if isinstance(initials.get("videoModel"), dict) else {}
    if not title:
        title = _clean_text(vm.get("title") or "")
    if not title:
        title = "xHamster Video"
    if not thumb:
        thumb = str(vm.get("thumbURL") or vm.get("thumb") or vm.get("previewThumbURL") or "").strip()

    xplayer = initials.get("xplayerSettings") if isinstance(initials.get("xplayerSettings"), dict) else {}
    sources = xplayer.get("sources") if isinstance(xplayer.get("sources"), dict) else {}
    hls = sources.get("hls") if isinstance(sources.get("hls"), dict) else {}
    standard = sources.get("standard") if isinstance(sources.get("standard"), dict) else {}

    m3u8_url = _pick_xhamster_decoded_url(hls.get("h264")) or _pick_xhamster_decoded_url(hls.get("av1"))
    direct_url: Optional[str] = None

    if not m3u8_url:
        std_h264 = standard.get("h264")
        std_items = std_h264 if isinstance(std_h264, list) else ([std_h264] if isinstance(std_h264, dict) else [])
        mp4_candidates: List[Dict[str, Any]] = []
        m3u8_candidates: List[str] = []
        seen = set()

        for item in std_items:
            if not isinstance(item, dict):
                continue
            decoded_urls: List[str] = []
            for key in ("url", "fallback"):
                raw = item.get(key)
                if raw:
                    u = decode_xhamster_url(raw)
                    if u.startswith(("http://", "https://")) and u not in decoded_urls:
                        decoded_urls.append(u)
            if not decoded_urls:
                continue

            q_raw = item.get("quality") or item.get("label") or ""
            mp4_u = next((u for u in decoded_urls if ".m3u8" not in urlsplit(u).path.lower()), None)
            if mp4_u and mp4_u not in seen:
                seen.add(mp4_u)
                height = parse_quality_height(q_raw) or parse_quality_height(mp4_u)
                mp4_candidates.append(
                    {"url": mp4_u, "height": height, "label": str(q_raw or (f"{height}p" if height else ""))}
                )
            else:
                for u in decoded_urls:
                    if ".m3u8" in urlsplit(u).path.lower() and u not in m3u8_candidates:
                        m3u8_candidates.append(u)

        selected_mp4 = select_mp4_source(mp4_candidates, resolution_pref) if mp4_candidates else None
        if selected_mp4:
            direct_url = selected_mp4["url"]
        elif m3u8_candidates:
            m3u8_url = m3u8_candidates[0]

    if not m3u8_url and not direct_url:
        noscript_el = soup.select_one(
            "video.player-container__no-script-video[src], video.player-container__no-script-video source[src]"
        )
        if noscript_el is not None:
            ns_url = decode_xhamster_url(noscript_el.get("src") or "")
            if ns_url.startswith(("http://", "https://")):
                if ".m3u8" in urlsplit(ns_url).path.lower():
                    m3u8_url = ns_url
                else:
                    direct_url = ns_url

    return {
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": direct_url,
    }


async def _resolve_xhamster(url: str, resolution_pref: str) -> Dict[str, Any]:
    fetch_url = normalize_url_host(url, "xhamster")

    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        text = getattr(resp, "text", "") or ""
        return (
            "xplayerSettings" in text
            or "window.initials" in text
            or "player-container__no-script-video" in text
        )

    resp, _host, reason = await fetch_with_mirrors(
        fetch_url,
        "xhamster",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load xHamster watch page: {url}")

    parsed = await run_cpu(_parse_xhamster_watch_page, resp.content, resp.text, resolution_pref)
    if not parsed.get("m3u8_url") and not parsed.get("direct_url"):
        raise ValueError(f"No playable stream found on xHamster: {url}")

    return {
        "site_key": "xhamster",
        "site_name": "xHamster",
        "title": parsed["title"],
        "thumbnail": parsed["thumbnail"],
        "m3u8_url": parsed["m3u8_url"],
        "direct_url": parsed["direct_url"],
        "headers": {"Referer": "https://xhamster.com/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6i. ForcedCinema (data-item JSON + pre-roll guard)
# ---------------------------------------------------------------------------

_FORCEDCINEMA_WATCH_RE = re.compile(r"^https?://(?:www\.)?forcedcinema\.net/video/[^/?#]+")


def _parse_forcedcinema_watch_page(
    content: bytes,
    base_url: str,
    resolution_pref: str,
) -> Dict[str, Any]:
    soup = BeautifulSoup(content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "ForcedCinema Video")
    title = re.sub(r"\s+-\s+ForcedCinema\s*$", "", title, flags=re.IGNORECASE).strip() or "ForcedCinema Video"

    primary_els = soup.select('a[itemprop="video"][data-item], [itemprop="video"][data-item]')
    fallback_els = [el for el in soup.select("[data-item]") if el not in primary_els]

    mp4_sources: List[Dict[str, Any]] = []
    m3u8_candidates: List[str] = []
    seen_urls = set()

    def _collect_from_elements(elements: List[Any]) -> None:
        nonlocal thumb
        for el in elements:
            raw_item = str(el.get("data-item") or "").strip()
            if not raw_item:
                continue
            try:
                payload = json.loads(raw_item)
            except Exception:
                continue
            if not isinstance(payload, dict):
                continue

            sources = payload.get("sources")
            if not isinstance(sources, list):
                continue

            item_mp4s: List[Dict[str, Any]] = []
            item_m3u8s: List[str] = []
            for src_obj in sources:
                if not isinstance(src_obj, dict):
                    continue
                raw_src = str(src_obj.get("src") or src_obj.get("file") or "").strip()
                if not raw_src:
                    continue
                full_src = urljoin(base_url, raw_src)
                if not full_src.startswith(("http://", "https://")):
                    continue
                src_low = full_src.lower()
                if "/pr/" in src_low or "preroll" in src_low:
                    continue
                if full_src in seen_urls:
                    continue

                stype = str(src_obj.get("type") or "").strip().lower()
                path_low = urlsplit(full_src).path.lower()
                if stype == "application/x-mpegurl" or ".m3u8" in path_low:
                    seen_urls.add(full_src)
                    item_m3u8s.append(full_src)
                else:
                    seen_urls.add(full_src)
                    height = (
                        parse_quality_height(src_obj.get("height"))
                        or parse_quality_height(src_obj.get("label"))
                        or parse_quality_height(full_src)
                    )
                    label = str(src_obj.get("label") or (f"{height}p" if height else "")).strip()
                    item_mp4s.append({"url": full_src, "height": height, "label": label})

            if item_mp4s or item_m3u8s:
                mp4_sources.extend(item_mp4s)
                m3u8_candidates.extend(item_m3u8s)
                if not thumb and payload.get("splash"):
                    thumb = urljoin(base_url, str(payload["splash"]).strip())

    _collect_from_elements(primary_els)
    if not mp4_sources and not m3u8_candidates:
        _collect_from_elements(fallback_els)

    selected_mp4 = select_mp4_source(mp4_sources, resolution_pref) if mp4_sources else None
    return {
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": m3u8_candidates[0] if (not selected_mp4 and m3u8_candidates) else None,
        "direct_url": selected_mp4["url"] if selected_mp4 else None,
    }


async def _resolve_forcedcinema(url: str, resolution_pref: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        text = getattr(resp, "text", "") or ""
        return "data-item" in text or "<video" in text.lower() or ".mp4" in text.lower() or ".m3u8" in text.lower()

    resp, host, reason = await fetch_with_mirrors(
        url,
        "forcedcinema",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load ForcedCinema watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    final_host = urlsplit(item_url).netloc or host or "forcedcinema.net"
    parsed = await run_cpu(_parse_forcedcinema_watch_page, resp.content, item_url, resolution_pref)
    if not parsed.get("m3u8_url") and not parsed.get("direct_url"):
        raise ValueError(f"No playable stream found on ForcedCinema: {url}")

    return {
        "site_key": "forcedcinema",
        "site_name": "ForcedCinema",
        "title": parsed["title"],
        "thumbnail": parsed["thumbnail"],
        "m3u8_url": parsed["m3u8_url"],
        "direct_url": parsed["direct_url"],
        "headers": {"Referer": f"https://{final_host}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6j. Heavy-R (<video><source> / JSON-LD MP4)
# ---------------------------------------------------------------------------

_HEAVYR_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?heavy-r\.com/video/\d+(?:/[^?#]*)?(?:[?#].*)?$"
)


def _parse_heavyr_watch_page(
    content: bytes,
    html_text: str,
    base_url: str,
) -> Tuple[str, str, Optional[str]]:
    soup = BeautifulSoup(content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "Heavy-R Video")
    direct_url = extract_videojs_or_jsonld_mp4(html_text, base_url=base_url)
    return title, thumb, direct_url


async def _resolve_heavyr(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        low = (getattr(resp, "text", "") or "").lower()
        return ".mp4" in low or "<video" in low

    resp, host, reason = await fetch_with_mirrors(
        url,
        "heavyr",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load Heavy-R watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    final_host = urlsplit(item_url).netloc or host or "www.heavy-r.com"
    title, thumb, direct_url = await run_cpu(_parse_heavyr_watch_page, resp.content, resp.text, item_url)
    if not direct_url:
        raise ValueError(f"No MP4 source found on Heavy-R: {url}")

    return {
        "site_key": "heavyr",
        "site_name": "Heavy-R",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": direct_url,
        "headers": {"Referer": f"https://{final_host}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 6k. LeakVids (WP-Script <video>/<source> / JSON-LD MP4 + iframe guard)
# ---------------------------------------------------------------------------

_LEAKVIDS_WATCH_RE = re.compile(
    r"^https?://(?:www\.)?leakvids\.me/"
    r"(?!$|page/|category/|tag/|author/|search/|feed/|comments/|wp-|"
    r"about-us/|privacy-policy/|contact-us/|content-removal/|dmca-policy/|\?)"
    r"[^?#]+/?(?:[?#].*)?$"
)


def _parse_leakvids_watch_page(
    content: bytes,
    html_text: str,
    base_url: str,
) -> Tuple[str, str, Optional[str], str]:
    soup = BeautifulSoup(content, "lxml")
    title, thumb = _extract_html_title_thumb(soup, "LeakVids Video")
    direct_url = extract_videojs_or_jsonld_mp4(html_text, base_url=base_url)
    embed_host = ""
    if not direct_url:
        for iframe in soup.select("iframe[src]"):
            src = str(iframe.get("src") or "").strip()
            if not src or src.startswith(("about:", "javascript:", "data:")):
                continue
            embed_url = urljoin(base_url, src)
            embed_host = urlsplit(embed_url).netloc or embed_url
            break
    return title, thumb, direct_url, embed_host


async def _resolve_leakvids(url: str) -> Dict[str, Any]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        low = (getattr(resp, "text", "") or "").lower()
        return ".mp4" in low or "<video" in low or "<iframe" in low or "og:title" in low

    resp, host, reason = await fetch_with_mirrors(
        url,
        "leakvids",
        _validate,
        timeout=20.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        raise ValueError(f"Failed to load LeakVids watch page: {url}")

    item_url = str(getattr(resp, "url", "") or url)
    final_host = urlsplit(item_url).netloc or host or "leakvids.me"
    title, thumb, direct_url, embed_host = await run_cpu(
        _parse_leakvids_watch_page, resp.content, resp.text, item_url
    )
    if not direct_url:
        if embed_host:
            raise ValueError(f"Unsupported third-party embed on LeakVids ({embed_host}): {url}")
        raise ValueError(f"No MP4 source found on LeakVids: {url}")

    return {
        "site_key": "leakvids",
        "site_name": "LeakVids",
        "title": title,
        "thumbnail": thumb,
        "m3u8_url": None,
        "direct_url": direct_url,
        "headers": {"Referer": f"https://{final_host}/"},
        "needs_fake_header_strip": False,
    }


# ---------------------------------------------------------------------------
# 7. Site91Porn / SiteCCCDNXYZ mirrors (7 hosts) & SiteJavDB mirrors (13 hosts)
# ---------------------------------------------------------------------------

_CCCDN_PATTERNS = [
    ("JableOrg", r"^https?://(?:www\.)?jable\.org/\d+\.html"),
    ("ThisAV", r"^https?://(?:www\.)?thisav\.org/\d+\.html"),
    ("PigAV", r"^https?://(?:www\.)?pigav\.org/\d+\.html"),
    ("Porn5F", r"^https?://(?:www\.)?porn5f\.org/\d+\.html"),
    ("85Tube", r"^https?://(?:www\.)?85tube\.org/\d+\.html"),
    ("91Porn", r"^https?://(?:www\.)?91porn\.best/\d+\.html"),
    ("PornBest", r"^https?://(?:www\.)?pornbest\.org/\d+"),
]

_JAVDB_MIRROR_PATTERNS = [
    ("JavdbLive", r"^https?://(?:www\.)?javdb\.live/\d+\.html"),
    ("HAnimeXYZ", r"^https?://(?:www\.)?hanime\.xyz/\d+\.html"),
    ("PornTW", r"^https?://(?:www\.)?porntw\.com/\d+\.html"),
    ("PornJP", r"^https?://(?:www\.)?pornjp\.org/\d+\.html"),
    ("PornHK", r"^https?://(?:www\.)?pornhk\.org/\d+\.html"),
    ("PornHoHo", r"^https?://(?:www\.)?pornhoho\.com/\d+\.html"),
    ("PornNVR", r"^https?://(?:www\.)?pornnvr\.me/\d+\.html"),
    ("Video01", r"^https?://(?:www\.)?video01\.org/mp4/.+"),
    ("PornLuLu", r"^https?://(?:www\.)?pornlulu\.com/v/.+"),
]


async def _resolve_cccdn(url: str, site_name: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(url, headers={"User-Agent": DEFAULT_USER_AGENT}, timeout=15.0)
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    text = resp.text
    kw = re.search(r'meta name="keywords" content="([^"]+)"', text)
    title = kw.group(1).split(",")[0].strip() if kw else site_name
    th = re.search(r'thumbnail[^"]*"([^"]+)"', text)
    thumb_path = re.sub(r"\\", "", th.group(1)) if th else ""
    port_m = re.search(r"://p\.([^./]+)\.", text)
    if not (thumb_path and port_m):
        raise ValueError(f"Failed to parse {site_name} stream info: {url}")
    image_url = f"https://p.{port_m.group(1)}.cccdn.xyz{thumb_path}"
    m3u8_url = re.sub(r"t\.jpg$", "v.m3u8", image_url)
    return {
        "site_key": site_name.lower(),
        "site_name": site_name,
        "title": _clean_text(title),
        "thumbnail": image_url,
        "m3u8_url": m3u8_url,
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


async def _resolve_javdb_mirror(url: str, site_name: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(url, headers={"User-Agent": DEFAULT_USER_AGENT}, timeout=15.0)
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    text = resp.text
    kw = re.search(r'meta name="keywords" content="([^"]+)"', text)
    title = kw.group(1).split(",")[0].strip() if kw else site_name
    th = re.search(r'thumbnail[^"]*"([^"]+)"', text)
    thumb = re.sub(r"\\", "", th.group(1)) if th else ""
    m = re.search(r"m3u8\|.+\|src", text, flags=re.I)
    if not m:
        raise ValueError(f"Failed to parse {site_name} packed m3u8: {url}")
    uu = m.group(0).split("|")
    m3u8_url = f"https://{uu[-2]}.{uu[-3]}.{uu[-4]}"
    uu = uu[:-4]
    while len(uu) > 1:
        m3u8_url += "/" + uu.pop(-1)
    m3u8_url += ".m3u8"
    return {
        "site_key": site_name.lower(),
        "site_name": site_name,
        "title": _clean_text(title),
        "thumbnail": thumb,
        "m3u8_url": m3u8_url,
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


async def _resolve_mien321(url: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(url, headers={"User-Agent": DEFAULT_USER_AGENT}, timeout=15.0)
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    titles = soup.find_all("p", class_="group-title")
    title = _clean_text(titles[2].get_text(strip=True)) if len(titles) > 2 else "MIEN321"
    m = re.search(r',"url":"([^"]+)"', resp.text)
    if not m:
        raise ValueError(f"No player url on {url}")
    addon = await interactive_pool.get(
        "https://www.mien321.cc/addons/dplayer/?url=" + m.group(1),
        headers={"Referer": url, "User-Agent": DEFAULT_USER_AGENT},
        timeout=15.0,
    )
    m3u8_m = re.search(r"https://[^\s'\"]+\.m3u8", addon.text, flags=re.I)
    if not m3u8_m:
        raise ValueError(f"No m3u8 in MIEN321 addon: {url}")
    return {
        "site_key": "mien321",
        "site_name": "MIEN321",
        "title": title,
        "thumbnail": "",
        "m3u8_url": m3u8_m.group(0),
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


async def _resolve_aapp11(url: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(url, headers={"User-Agent": DEFAULT_USER_AGENT}, timeout=15.0)
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    soup = await run_cpu(BeautifulSoup, resp.content, "lxml")
    divs = soup.find_all("div", class_="title")
    title = _clean_text(divs[2].h1.get_text(strip=True)) if len(divs) > 2 and divs[2].h1 else "AApp11"
    m = re.search(r'url":"(%[^"]+)"', resp.text)
    if not m:
        raise ValueError(f"No encoded url on {url}")
    decoded = bytes.fromhex(m.group(1).replace("%", "")).decode("ascii")
    addon = await interactive_pool.get(
        "https://www.aapp11.life/addons/dplayer/?url=" + decoded,
        headers={"Referer": url, "User-Agent": DEFAULT_USER_AGENT},
        timeout=15.0,
    )
    m3u8_m = re.search(r"https://[^\s'\"]+\.m3u8", addon.text, flags=re.I)
    if not m3u8_m:
        raise ValueError(f"No m3u8 in AApp11 addon: {url}")
    return {
        "site_key": "aapp11",
        "site_name": "AApp11",
        "title": title,
        "thumbnail": "",
        "m3u8_url": m3u8_m.group(0),
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


async def _resolve_seselah(url: str) -> Dict[str, Any]:
    resp = await interactive_pool.get(url, headers={"User-Agent": DEFAULT_USER_AGENT}, timeout=15.0)
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    t_m = re.search(r'og:title"\s+content="([^"]+)"', resp.text)
    i_m = re.search(r'og:image"\s+content="([^"]+)"', resp.text)
    u_m = re.search(r"unescape\('([^']+)'\)", resp.text)
    if not u_m:
        raise ValueError(f"No unescape block on {url}")
    decoded = bytes.fromhex(u_m.group(1).replace("%", "")).decode("ascii")
    return {
        "site_key": "seselah",
        "site_name": "Seselah",
        "title": _clean_text(t_m.group(1)) if t_m else "Seselah",
        "thumbnail": i_m.group(1) if i_m else "",
        "m3u8_url": "https://www.seselah.com/" + decoded.lstrip("/"),
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


async def _resolve_xjishi(url: str) -> Dict[str, Any]:
    m = re.search(r"id=(\d+)", url)
    if not m:
        raise ValueError(f"Invalid XJISHI URL: {url}")
    vid = m.group(1)
    resp = await interactive_pool.post(
        f"https://forum.xjishi.site/sixvideo/video/relatePage?id={vid}",
        json={"id": vid},
        headers={"User-Agent": DEFAULT_USER_AGENT, "Referer": url},
        timeout=15.0,
    )
    if getattr(resp, "status_code", 0) != 200:
        raise ValueError(f"HTTP {getattr(resp, 'status_code', 0)} for {url}")
    data = resp.json()
    main_obj = data.get("main") if isinstance(data, dict) else None
    if not isinstance(main_obj, dict):
        raise ValueError(f"No main video payload on XJISHI: {url}")
    local_path = f"https://www.xvideoy.xyz/videos/{main_obj.get('localPath', '')}/"
    return {
        "site_key": "xjishi",
        "site_name": "XJISHI",
        "title": _clean_text(main_obj.get("videoTitle") or "XJISHI"),
        "thumbnail": local_path + str(main_obj.get("localImageFile") or ""),
        "m3u8_url": local_path + "hls/" + str(main_obj.get("localVideoFileHigh") or ""),
        "direct_url": None,
        "headers": {"Referer": url},
        "needs_fake_header_strip": True,
    }


# ---------------------------------------------------------------------------
# Unified URL Validator & Stream Resolver
# ---------------------------------------------------------------------------

def is_supported_url(url: str) -> bool:
    u = str(url or "").strip()
    if not u.startswith(("http://", "https://")):
        return False
    if re.match(r"^https?://(?:jable\.tv|fs1\.app)/videos/.+/", u):
        return True
    if is_missav_video_url(u):
        return True
    if re.match(r"^https?://supjav\.com/(?:(?:zh|ja)/)?\d+\.html$", u):
        return True
    if re.match(r"^https?://(?:www\.)?hanime1\.me/watch\?v=\d+", u):
        return True
    if re.match(r"^https?://(?:[a-zA-Z0-9-]+\.)?hanime\.tv/videos/hentai/[a-zA-Z0-9\-_]+", u):
        return True
    if re.match(r"^https?://(?:www\.)?tnaflix\.com/.+video\d+", u, re.I):
        return True
    if _PIGAV_WATCH_RE.match(u):
        return True
    if _REDTUBE_WATCH_RE.match(u):
        return True
    if _YOUPORN_WATCH_RE.match(u):
        return True
    if _HENTAIMAMA_WATCH_RE.match(u):
        return True
    if _JAVBANGERS_WATCH_RE.match(u):
        return True
    if _ISS3_WATCH_RE.match(u):
        return True
    if _DESITALES2_WATCH_RE.match(u):
        return True
    if _MASAHUB_WATCH_RE.match(u):
        return True
    if _FSIBLOG_WATCH_RE.match(u):
        return True
    if _MYDESI2_WATCH_RE.match(u):
        return True
    if _EPORNER_WATCH_RE.match(u):
        return True
    if _SPANKBANG_WATCH_RE.match(u):
        return True
    if _PORNHUB_WATCH_RE.match(u):
        return True
    if _XHAMSTER_WATCH_RE.match(u):
        return True
    if _FORCEDCINEMA_WATCH_RE.match(u):
        return True
    if _HEAVYR_WATCH_RE.match(u):
        return True
    if _LEAKVIDS_WATCH_RE.match(u):
        return True
    for _, pat in _CCCDN_PATTERNS + _JAVDB_MIRROR_PATTERNS:
        if re.match(pat, u):
            return True
    if re.match(r"^https?://www\.mien321\.cc/index\.php/vodplay/.+\.html", u):
        return True
    if re.match(r"^https?://www\.aapp11\.life/index\.php/vod/play/id/\d+/.+\.html", u):
        return True
    if re.match(r"^https?://www\.seselah\.com/v/\d+/.+", u):
        return True
    if re.match(r"^https?://forum\.xjishi\.site/detail\.html\?id=\d+", u):
        return True
    if u.lower().endswith(".m3u8") or ".m3u8?" in u.lower() or u.lower().endswith(".mp4") or ".mp4?" in u.lower():
        return True
    return False


async def resolve_stream(
    url: str,
    resolution_pref: str = "best",
    hanimetv_requester: Optional[HanimeTvRequester] = None,
) -> Dict[str, Any]:
    u = str(url or "").strip()
    if not u:
        raise KeyError("Empty URL")

    if re.match(r"^https?://(?:jable\.tv|fs1\.app)/videos/.+/", u):
        return await _resolve_jable(u)
    if is_missav_video_url(u):
        return await _resolve_missav(u)
    if re.match(r"^https?://supjav\.com/(?:(?:zh|ja)/)?\d+\.html$", u):
        return await _resolve_supjav(u)
    if re.match(r"^https?://(?:www\.)?hanime1\.me/watch\?v=\d+", u):
        return await _resolve_hanime1(u, resolution_pref)
    if re.match(r"^https?://(?:[a-zA-Z0-9-]+\.)?hanime\.tv/videos/hentai/[a-zA-Z0-9\-_]+", u):
        return await _resolve_hanimetv(u, resolution_pref, hanimetv_requester)
    if re.match(r"^https?://(?:www\.)?tnaflix\.com/.+video\d+", u, re.I):
        return await _resolve_tnaflix(u, resolution_pref)
    if _PIGAV_WATCH_RE.match(u):
        return await _resolve_pigav(u, resolution_pref)
    if _REDTUBE_WATCH_RE.match(u):
        return await _resolve_aylo_site(u, "redtube", "RedTube", resolution_pref)
    if _YOUPORN_WATCH_RE.match(u):
        return await _resolve_aylo_site(u, "youporn", "YouPorn", resolution_pref)
    if _HENTAIMAMA_WATCH_RE.match(u):
        return await _resolve_hentaimama(u, resolution_pref)
    if _JAVBANGERS_WATCH_RE.match(u):
        return await _resolve_javbangers(u, resolution_pref)
    if _ISS3_WATCH_RE.match(u):
        return await _resolve_indiansexstories3(u, resolution_pref)
    if _DESITALES2_WATCH_RE.match(u):
        return await _resolve_desitales2(u, resolution_pref)
    if _MASAHUB_WATCH_RE.match(u):
        return await _resolve_masahub(u)
    if _FSIBLOG_WATCH_RE.match(u):
        return await _resolve_fsiblog(u)
    if _MYDESI2_WATCH_RE.match(u):
        return await _resolve_mydesi2(u, resolution_pref)
    if _EPORNER_WATCH_RE.match(u):
        return await _resolve_eporner(u, resolution_pref)
    if _SPANKBANG_WATCH_RE.match(u):
        return await _resolve_spankbang(u, resolution_pref)
    if _PORNHUB_WATCH_RE.match(u):
        return await _resolve_aylo_site(u, "pornhub", "Pornhub", resolution_pref)
    if _XHAMSTER_WATCH_RE.match(u):
        return await _resolve_xhamster(u, resolution_pref)
    if _FORCEDCINEMA_WATCH_RE.match(u):
        return await _resolve_forcedcinema(u, resolution_pref)
    if _HEAVYR_WATCH_RE.match(u):
        return await _resolve_heavyr(u)
    if _LEAKVIDS_WATCH_RE.match(u):
        return await _resolve_leakvids(u)

    for site_name, pat in _CCCDN_PATTERNS:
        if re.match(pat, u):
            return await _resolve_cccdn(u, site_name)
    for site_name, pat in _JAVDB_MIRROR_PATTERNS:
        if re.match(pat, u):
            return await _resolve_javdb_mirror(u, site_name)

    if re.match(r"^https?://www\.mien321\.cc/index\.php/vodplay/.+\.html", u):
        return await _resolve_mien321(u)
    if re.match(r"^https?://www\.aapp11\.life/index\.php/vod/play/id/\d+/.+\.html", u):
        return await _resolve_aapp11(u)
    if re.match(r"^https?://www\.seselah\.com/v/\d+/.+", u):
        return await _resolve_seselah(u)
    if re.match(r"^https?://forum\.xjishi\.site/detail\.html\?id=\d+", u):
        return await _resolve_xjishi(u)

    # Raw direct m3u8 / mp4 stream URLs (used for local mock-CDN tests or direct links)
    path_lower = urlsplit(u).path.lower()
    if path_lower.endswith(".m3u8"):
        return {
            "site_key": site_key_from_url(u) or "direct",
            "site_name": "DirectHLS",
            "title": urlsplit(u).path.rsplit("/", 1)[-1].replace(".m3u8", "") or "HLS Stream",
            "thumbnail": "",
            "m3u8_url": u,
            "direct_url": None,
            "headers": {},
            "needs_fake_header_strip": True,
        }
    if path_lower.endswith(".mp4"):
        return {
            "site_key": site_key_from_url(u) or "direct",
            "site_name": "DirectMP4",
            "title": urlsplit(u).path.rsplit("/", 1)[-1].replace(".mp4", "") or "MP4 Stream",
            "thumbnail": "",
            "m3u8_url": None,
            "direct_url": u,
            "headers": {},
            "needs_fake_header_strip": False,
        }

    raise KeyError(f"Unsupported URL: {u}")
