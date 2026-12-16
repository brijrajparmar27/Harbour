import html
import re
from typing import Any, Dict, List
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)

SITE_KEY = "spankbang"
SITE_NAME = "SpankBang"
ROOT_URL = "https://spankbang.com"

_VIDEO_HREF_RE = re.compile(r"^/([a-zA-Z0-9]+)/video(?:/|$)|^/([a-zA-Z0-9]+)-[a-zA-Z0-9]+/playlist/")

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Trending", "url": f"{ROOT_URL}/trending_videos/"},
    {"name": "Upcoming", "url": f"{ROOT_URL}/upcoming/"},
    {"name": "Most Popular", "url": f"{ROOT_URL}/most_popular/"},
    {"name": "New Videos", "url": f"{ROOT_URL}/new_videos/"},
    {"name": "4K", "url": f"{ROOT_URL}/4k/"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any) -> str:
    if img is None:
        return ""
    for attr in ("data-src", "data-original", "data-lazy-src", "src"):
        val = str(img.get(attr) or "").strip()
        if not val or val.startswith("data:") or "blank" in val.lower() or "preload" in val.lower():
            continue
        return val
    return ""


def parse_spankbang_html(content: bytes, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse SpankBang browse/category/search HTML video grids into VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    container = soup.select_one(".video-list, .video-list-with-ads") or soup
    cards = container.select('div.video-item, [data-testid="video-item"]')

    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in cards:
        classes = " ".join(card.get("class") or []).lower()
        if "ad" in classes.split():
            continue

        href = ""
        vid_id = str(card.get("data-id") or "").strip()
        primary_anchor = card.select_one('a.n[href], a.thumb[href], a[href*="/video/"]')
        for cand in ([primary_anchor] if primary_anchor else []) + list(card.select("a[href]")):
            if cand is None:
                continue
            raw_h = str(cand.get("href") or "").strip()
            if not raw_h or raw_h.startswith("#") or raw_h.startswith("javascript:"):
                continue
            parsed_h = urlsplit(raw_h)
            m = _VIDEO_HREF_RE.match(parsed_h.path)
            if m:
                href = raw_h if not parsed_h.netloc else parsed_h.path
                if not vid_id:
                    vid_id = m.group(1) or m.group(2) or ""
                break

        if not href:
            continue
        video_url = urljoin(base, href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = card.select_one('a.n, .n, [data-testid="video-title"]')
        img = card.select_one("img")
        thumb_anchor = card.select_one("a.thumb")
        title = _clean_text(
            (title_el.get("title") or title_el.get_text(" ", strip=True) if title_el else "")
            or (thumb_anchor.get("title") if thumb_anchor else "")
            or (img.get("alt") if img else "")
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img)
        if thumbnail and not thumbnail.startswith("http"):
            thumbnail = urljoin(base, thumbnail)

        dur_el = card.select_one('.l, .duration, span.v_duration, [data-testid="video-duration"]')
        duration = _clean_text(dur_el.get_text(" ", strip=True) if dur_el else "")

        views_el = card.select_one(".v, .views")
        views = _clean_text(views_el.get_text(" ", strip=True) if views_el else "")

        date_el = card.select_one(".d, .date")
        date_text = _clean_text(date_el.get_text(" ", strip=True) if date_el else "")

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"SB-{vid_id}" if vid_id else "",
            "title": title,
            "thumbnail": thumbnail,
            "duration": str(duration),
        }
        if views:
            item["views"] = views
        if date_text:
            item["date"] = date_text
        videos.append(item)
    return videos


def _is_valid_spankbang_page(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(soup.select('div.video-item, [data-testid="video-item"], .video-list'))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "spankbang.com"
    parts = [seg for seg in (parsed.path or "/trending_videos/").split("/") if seg]
    if parts and parts[-1].isdigit():
        parts.pop()
    if p > 1:
        parts.append(str(p))
    new_path = "/" + "/".join(parts) + ("/" if parts else "")
    return urlunsplit((scheme, netloc, new_path, parsed.query, ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/s/{quote(q)}/"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_spankbang_page, resp.content)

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
    return await run_cpu(parse_spankbang_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
