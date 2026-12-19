import html
from typing import Any, Dict, List, Optional, Union
from urllib.parse import parse_qs, parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)

SITE_KEY = "pornhub"
SITE_NAME = "Pornhub"
ROOT_URL = "https://www.pornhub.com"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Featured", "url": f"{ROOT_URL}/video"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/video?o=tr"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/video?o=mv"},
    {"name": "Hottest", "url": f"{ROOT_URL}/video?o=ht"},
    {"name": "HD", "url": f"{ROOT_URL}/video?hd=1"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_viewkey(card: Any, link_el: Any = None) -> str:
    vkey = str(card.get("data-video-vkey") or "").strip()
    if vkey:
        return vkey
    el = link_el or card.select_one('a[href*="view_video.php?viewkey="]')
    if el is None:
        return ""
    href = str(el.get("href") or "").strip()
    if not href:
        return ""
    qs = parse_qs(urlsplit(href).query)
    return str((qs.get("viewkey") or [""])[0]).strip()


def _find_main_grid(soup: BeautifulSoup) -> Optional[Any]:
    # Check #videoCategory and #videoSearchResult before falling back to ul.videos
    # because #hottestMenuSection is an earlier ul.videos navbar dropdown.
    grid = soup.select_one("#videoCategory, #videoSearchResult")
    if grid is not None:
        return grid
    return soup.select_one("ul.videos:not(#hottestMenuSection):not(.dropdownHottestVideos)")


def _extract_thumb(img: Any, base_url: str) -> str:
    if img is None:
        return ""
    for attr in ("data-image", "data-thumb_url", "data-src", "src", "data-mediumthumb"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:"):
            return urljoin(base_url, val)
    return ""


def parse_pornhub_html(content: Union[bytes, str], base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse Pornhub browse/category/search HTML grids into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    if soup.select_one(".noResultsWrapper") is not None:
        return []

    grid = _find_main_grid(soup)
    if grid is None:
        return []

    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in grid.select("li.pcVideoListItem, li.videoblock"):
        classes = {c.lower() for c in (card.get("class") or [])}
        if "shortspromo" in classes or "ad" in classes:
            continue

        link_el = card.select_one('a[href*="view_video.php?viewkey="]')
        if link_el is None:
            continue
        raw_href = str(link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue

        viewkey = _extract_viewkey(card, link_el)
        if not viewkey or viewkey in seen:
            continue
        seen.add(viewkey)

        video_url = urljoin(base, raw_href)
        title_el = card.select_one(".thumbnail-info .title a")
        thumb_anchor = card.select_one("a.linkVideoThumb")
        img_el = card.select_one("img")
        title = _clean_text(
            (title_el.get("title") or title_el.get_text(" ", strip=True) if title_el else "")
            or (thumb_anchor.get("title") if thumb_anchor else "")
            or (img_el.get("alt") if img_el else "")
            or (link_el.get("title") or link_el.get_text(" ", strip=True))
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img_el, base)
        dur_el = card.select_one("var.duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        author_el = card.select_one(".usernameWrap a")
        author = _clean_text(author_el.get_text(" ", strip=True)) if author_el else ""

        views_el = card.select_one(".views var") or card.select_one(".views")
        views = _clean_text(views_el.get_text(" ", strip=True)) if views_el else ""

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"PH-{viewkey}",
            "title": title,
            "thumbnail": thumbnail,
            "duration": duration,
        }
        if author:
            item["author"] = author
        if views:
            item["views"] = views
        videos.append(item)

    return videos


def _is_valid_pornhub_page(content: Union[bytes, str], status_code: int = 200) -> bool:
    soup = BeautifulSoup(content, "lxml")
    if soup.select_one(".noResultsWrapper") is not None:
        return status_code in (200, 404)
    if status_code != 200:
        return False
    grid = _find_main_grid(soup)
    if grid is None:
        return False
    for card in grid.select("li.pcVideoListItem, li.videoblock"):
        classes = {c.lower() for c in (card.get("class") or [])}
        if "shortspromo" in classes or "ad" in classes:
            continue
        if _extract_viewkey(card):
            return True
    return False


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    pairs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k != "page"
    ]
    if p > 1:
        pairs.append(("page", str(p)))
    return urlunsplit((
        parsed.scheme or "https",
        parsed.netloc or "www.pornhub.com",
        parsed.path or "/video",
        urlencode(pairs),
        "",
    ))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/video/search?{urlencode({'search': q})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        status = getattr(resp, "status_code", 0)
        if status not in (200, 404) or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_pornhub_page, resp.content, status)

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
            cookies_factory=lambda _h: {"accessAgeDisclaimerPH": "1"},
        )
    except CfChallengeRequiredError:
        raise
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    base = f"https://{host}" if host else ROOT_URL
    return await run_cpu(parse_pornhub_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
