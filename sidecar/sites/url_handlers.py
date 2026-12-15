import html
import re
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from http_pools import DEFAULT_USER_AGENT, interactive_pool
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
    select_mp4_source,
    site_key_from_url,
    unpack_js_eval,
)
from sites.hanimetv import _load_catalog as load_hanimetv_catalog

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
    session = interactive_pool.get_session()
    resp = await session.post(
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
