import html
from typing import Any, Dict, List, Union
from urllib.parse import quote, urljoin

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)
from sites.wpscript_utils import is_valid_wpscript_page, wpscript_page_url

SITE_KEY = "forcedcinema"
SITE_NAME = "ForcedCinema"
ROOT_URL = "https://forcedcinema.net"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest", "url": f"{ROOT_URL}/"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/?filter=most-viewed"},
    {"name": "Longest", "url": f"{ROOT_URL}/?filter=longest"},
    {"name": "Popular", "url": f"{ROOT_URL}/?filter=popular"},
]

_EMPTY_SEARCH_MARKERS = (
    "nothing found",
    "it looks like nothing was found for this search",
    "nothing matched your search terms",
    "no videos found",
)


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any, base_url: str) -> str:
    if img is None:
        return ""
    for attr in ("data-lazy-src", "data-src", "data-original", "src"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:"):
            return urljoin(base_url, val)
    srcset = str(img.get("data-srcset") or img.get("srcset") or "").strip()
    if srcset:
        for part in srcset.split(","):
            cand = part.strip().split(" ")[0].strip()
            if cand and not cand.startswith("data:"):
                return urljoin(base_url, cand)
    return ""


def _has_empty_search_marker(soup: BeautifulSoup) -> bool:
    if soup.select_one(".no-results") is not None:
        return True
    for h1 in soup.select("h1.widget-title"):
        if "nothing found" in _clean_text(h1.get_text(" ", strip=True)).lower():
            return True
    for sel in (".page-content", "div.archive-content", "main"):
        el = soup.select_one(sel)
        if el is not None:
            txt = _clean_text(el.get_text(" ", strip=True)).lower()
            if any(marker in txt for marker in _EMPTY_SEARCH_MARKERS):
                return True
    return False


def parse_forcedcinema_html(content: Union[bytes, str], base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse ForcedCinema browse/category/search HTML cards into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    if _has_empty_search_marker(soup):
        return []

    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for article in soup.select("div.videos-list article, article.loop-video"):
        link_el = article.select_one("header.entry-header a[href], a.thumb[href], a[href]")
        if link_el is None:
            continue
        raw_href = str(link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue
        video_url = urljoin(base, raw_href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = article.select_one("header.entry-header, .entry-title, span.title, .title")
        img_el = article.select_one("img")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or (link_el.get("title") or "")
            or (img_el.get("alt") if img_el else "")
            or link_el.get_text(" ", strip=True)
        )
        if not title:
            continue

        thumb = _extract_thumb(img_el, base)
        dur_el = article.select_one(".duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        views_el = article.select_one(".views")
        views = _clean_text(views_el.get_text(" ", strip=True)) if views_el else ""

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "title": title,
            "thumbnail": thumb,
            "duration": duration,
        }
        if views:
            item["views"] = views
        videos.append(item)

    return videos


def _is_valid_forcedcinema_page(content: Union[bytes, str]) -> bool:
    if is_valid_wpscript_page(content):
        return True
    soup = BeautifulSoup(content, "lxml")
    return _has_empty_search_marker(soup) or soup.select_one("article.loop-video") is not None


def page_url(base_url: str, page: int) -> str:
    return wpscript_page_url(base_url or CATEGORIES[0]["url"], page)


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/search/{quote(q)}/"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_forcedcinema_page, resp.content)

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
    if reason != "ok" or resp is None:
        return []
    base = str(getattr(resp, "url", "") or "") or (f"https://{host}" if host else ROOT_URL)
    return await run_cpu(parse_forcedcinema_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
