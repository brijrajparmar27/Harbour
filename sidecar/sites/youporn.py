import html
import re
from typing import Any, Dict, List
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
)

SITE_KEY = "youporn"
SITE_NAME = "YouPorn"
ROOT_URL = "https://www.you-porn.com"
_WATCH_HREF_RE = re.compile(r"/watch/(\d+)")

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Recommended", "url": f"{ROOT_URL}/"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/top_rated/"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/most_viewed/"},
    {"name": "Newest", "url": f"{ROOT_URL}/browse/time/"},
    {"name": "HD", "url": f"{ROOT_URL}/category/hd/"},
    {"name": "Asian", "url": f"{ROOT_URL}/category/asian/"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any) -> str:
    if img is None:
        return ""
    for attr in ("data-src", "data-poster", "data-original", "src"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:image/"):
            return val
    return ""


def parse_youporn_html(content: bytes, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse YouPorn browse/category/search HTML cards into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for box in soup.select('article[data-testid="video-box"], article.video-box, [data-testid="video-box"]'):
        anchor = box.select_one('a[href*="/watch/"]')
        if not anchor:
            continue
        href = str(anchor.get("href") or "").strip()
        if not href:
            continue
        video_url = urljoin(base_url or ROOT_URL, href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = box.select_one("a.tm_video_title, a.video-title-text")
        img = box.select_one("img")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or box.get("aria-label", "")
            or (img.get("alt") if img else "")
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img)
        if thumbnail and not thumbnail.startswith("http"):
            thumbnail = urljoin(base_url or ROOT_URL, thumbnail)

        dur_el = box.select_one(".tm_video_duration, .video-duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True) if dur_el else "")

        author_el = box.select_one(".author-title-container a, .author-title-text")
        author = _clean_text(author_el.get_text(" ", strip=True) if author_el else "")

        m_id = _WATCH_HREF_RE.search(href)
        vid_id = m_id.group(1) if m_id else str(box.get("data-video-id") or "").strip()

        card: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"YP-{vid_id}" if vid_id else "",
            "title": title,
            "thumbnail": thumbnail,
            "duration": duration,
        }
        if author:
            card["author"] = author
        videos.append(card)
    return videos


def _has_youporn_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(soup.select('article[data-testid="video-box"], article.video-box, [data-testid="video-box"]'))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or ROOT_URL + "/"))
    pairs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k != "page"
    ]
    if p > 1:
        pairs.append(("page", str(p)))
    return urlunsplit((parsed.scheme or "https", parsed.netloc or "www.you-porn.com", parsed.path or "/", urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    return f"{ROOT_URL}/search/?{urlencode({'query': q})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        return await run_cpu(_has_youporn_cards, resp.content)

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
    return await run_cpu(parse_youporn_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
