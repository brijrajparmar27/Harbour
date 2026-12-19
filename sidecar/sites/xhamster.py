import html
from typing import Any, Dict, List, Union
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)

SITE_KEY = "xhamster"
SITE_NAME = "xHamster"
ROOT_URL = "https://xhamster.com"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Trending", "url": f"{ROOT_URL}/"},
    {"name": "Best Weekly", "url": f"{ROOT_URL}/best/weekly"},
    {"name": "Indian", "url": f"{ROOT_URL}/categories/indian"},
    {"name": "Amateur", "url": f"{ROOT_URL}/categories/amateur"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any, base_url: str) -> str:
    if img is None:
        return ""
    for attr in ("src", "data-src", "data-original", "data-lazy-src"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:"):
            return urljoin(base_url, val)
    return ""


def _has_empty_search(soup: BeautifulSoup) -> bool:
    return soup.select_one('[data-role="main-search-content"] .no-results, .no-results') is not None


def _select_results_container(soup: BeautifulSoup) -> BeautifulSoup:
    main_search = soup.select_one('[data-role="main-search-content"]')
    if (
        main_search is not None
        and main_search.select_one("div.video-thumb[data-video-id], div[data-video-id]") is not None
    ):
        return main_search
    return soup


def parse_xhamster_html(content: Union[bytes, str], base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse xHamster browse/category/search HTML grids into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    if _has_empty_search(soup):
        return []

    container = _select_results_container(soup)
    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in container.select("div.video-thumb[data-video-id], div[data-video-id]"):
        if card.find_parent(class_="search-page-suggestions") is not None:
            continue

        video_type = str(card.get("data-video-type") or "").strip().lower()
        if video_type and video_type != "video":
            continue
        classes = " ".join(card.get("class") or []).lower()
        if "short" in classes or "promo" in classes:
            continue

        vid_id = str(card.get("data-video-id") or "").strip()
        link_el = card.select_one('a[data-role="thumb-link"][href], a.video-thumb-info__name[href]')
        if link_el is None:
            continue
        raw_href = str(link_el.get("href") or "").strip()
        if (
            not raw_href
            or raw_href.startswith("#")
            or raw_href.startswith("javascript:")
            or "/shorts/" in raw_href
            or "/moments/" in raw_href
        ):
            continue

        video_url = urljoin(base, raw_href)
        dedupe_key = vid_id or video_url
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        title_el = card.select_one("a.video-thumb-info__name")
        img_el = card.select_one('img[data-role="thumb-preview-img"]') or card.select_one("img")
        title = _clean_text(
            (title_el.get("title") or title_el.get_text(" ", strip=True) if title_el else "")
            or (img_el.get("alt") if img_el else "")
            or (link_el.get("title") or "")
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img_el, base)
        dur_el = card.select_one('[data-role="video-duration"]')
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        author_el = card.select_one("a.video-uploader__name")
        author = _clean_text(author_el.get_text(" ", strip=True)) if author_el else ""

        views_el = card.select_one(".video-thumb-views")
        views = _clean_text(views_el.get_text(" ", strip=True)) if views_el else ""

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"XH-{vid_id}" if vid_id else "",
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


def _is_valid_xhamster_page(content: Union[bytes, str]) -> bool:
    soup = BeautifulSoup(content, "lxml")
    if _has_empty_search(soup):
        return True
    container = _select_results_container(soup)
    return bool(container.select("div.video-thumb[data-video-id], div[data-video-id]"))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "xhamster.com"
    parts = [seg for seg in (parsed.path or "/").split("/") if seg]
    pairs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k != "page"
    ]

    if parts and parts[0].lower() == "search":
        if len(parts) > 2 and parts[-1].isdigit():
            parts.pop()
        if p > 1:
            pairs.append(("page", str(p)))
        new_path = "/" + "/".join(parts)
        return urlunsplit((scheme, netloc, new_path, urlencode(pairs), ""))

    if parts and parts[-1].isdigit():
        parts.pop()
    if p > 1:
        parts.append(str(p))
    new_path = "/" + "/".join(parts) if parts else "/"
    return urlunsplit((scheme, netloc, new_path, urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/search/{quote(q)}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_xhamster_page, resp.content)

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
    base = f"https://{host}" if host else ROOT_URL
    return await run_cpu(parse_xhamster_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
