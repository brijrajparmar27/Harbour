import html
import re
from typing import Any, Dict, List
from urllib.parse import urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
)

SITE_KEY = "hentaimama"
SITE_NAME = "HentaiMama"
ROOT_URL = "https://hentaimama.io"
_POST_ID_RE = re.compile(r"post-(\d+)")
_PAGE_PATH_RE = re.compile(r"/page/\d+/?$")

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest Episodes", "url": f"{ROOT_URL}/episodes/"},
    {"name": "Series", "url": f"{ROOT_URL}/hentai-series/"},
    {"name": "Uncensored", "url": f"{ROOT_URL}/genre/uncensored/"},
    {"name": "3D", "url": f"{ROOT_URL}/genre/3d/"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any, base_url: str) -> str:
    if img is None:
        return ""
    for attr in ("data-src", "data-lazy-src", "data-original", "src"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:image/"):
            return urljoin(base_url, val)
    return ""


def parse_hentaimama_html(content: bytes, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse HentaiMama DooPlay episode/series/search HTML into VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for art in soup.select("article.item, article.series-card"):
        classes = set(art.get("class") or [])
        if "dt-ad-native" in classes or "dt-rat-spare" in classes:
            continue

        anchor = (
            art.select_one('a[href*="/episodes/"]')
            or art.select_one('a[href*="/tvshows/"]')
            or art.select_one("a.sc-poster[href]")
            or art.select_one("a[href]")
        )
        if not anchor:
            continue
        href = str(anchor.get("href") or "").strip()
        if not href or href.startswith(("javascript:", "#")):
            continue
        video_url = urljoin(base_url or ROOT_URL, href)
        if video_url in seen:
            continue
        seen.add(video_url)

        season_m = art.select_one(".season_m")
        title = ""
        if season_m:
            series_part = _clean_text(season_m.select_one(".b").get_text(" ", strip=True)) if season_m.select_one(".b") else ""
            ep_part = _clean_text(season_m.select_one(".c").get_text(" ", strip=True)) if season_m.select_one(".c") else ""
            title = " ".join(p for p in (series_part, ep_part) if p).strip()

        img = art.select_one("img")
        if not title:
            title_el = art.select_one("h3.title, .data h3, .sc-title, .title")
            title = _clean_text(
                (title_el.get_text(" ", strip=True) if title_el else "")
                or (img.get("alt") if img else "")
                or anchor.get("aria-label", "")
                or anchor.get("title", "")
            )
        if not title:
            continue

        thumbnail = _extract_thumb(img, base_url or ROOT_URL)
        post_id = ""
        m_pid = _POST_ID_RE.search(str(art.get("id") or ""))
        if m_pid:
            post_id = m_pid.group(1)
        elif art.get("rel"):
            rel_val = art.get("rel")
            post_id = str(rel_val[0] if isinstance(rel_val, list) else rel_val).strip()
        else:
            fav = art.select_one("[data-post-id]")
            if fav:
                post_id = str(fav.get("data-post-id") or "").strip()

        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": f"HM-{post_id}" if post_id else "",
                "title": title,
                "thumbnail": thumbnail,
                "duration": "",
            }
        )
    return videos


def _has_hentaimama_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(soup.select("article.item, article.series-card"))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    clean_path = _PAGE_PATH_RE.sub("/", parsed.path or "/").rstrip("/")
    if p <= 1:
        new_path = f"{clean_path}/" if clean_path else "/"
    else:
        new_path = f"{clean_path}/page/{p}/" if clean_path else f"/page/{p}/"
    return urlunsplit((parsed.scheme or "https", parsed.netloc or "hentaimama.io", new_path, parsed.query, ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    return f"{ROOT_URL}/?{urlencode({'s': q})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        status = getattr(resp, "status_code", 0)
        if status == 404:
            # WordPress returns 404 past the last page; treat as non-blocked empty page.
            return True
        if status != 200:
            return False
        return await run_cpu(_has_hentaimama_cards, resp.content)

    try:
        resp, host, reason = await fetch_with_mirrors(
            url,
            SITE_KEY,
            _validate,
            timeout=15.0,
            headers_factory=lambda h: {
                "Referer": f"https://{h}/",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
    except CfChallengeRequiredError:
        raise
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None or getattr(resp, "status_code", 0) == 404:
        return []
    base = f"https://{host}" if host else ROOT_URL
    return await run_cpu(parse_hentaimama_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
