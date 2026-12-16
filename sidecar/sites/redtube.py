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

SITE_KEY = "redtube"
SITE_NAME = "RedTube"
ROOT_URL = "https://www.redtube.net"
_VIDEO_HREF_RE = re.compile(r"^/(\d+)(?:[/?#]|$)")

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Recommended", "url": f"{ROOT_URL}/"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/top"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/mostviewed"},
    {"name": "Newest", "url": f"{ROOT_URL}/newest"},
    {"name": "HD", "url": f"{ROOT_URL}/redtube/hd"},
    {"name": "Asian", "url": f"{ROOT_URL}/redtube/asian"},
    {"name": "Japanese", "url": f"{ROOT_URL}/redtube/japanese"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any) -> str:
    if img is None:
        return ""
    for attr in ("data-src", "data-o_thumb", "data-original", "src"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:image/"):
            return val
    srcset = str(img.get("data-srcset") or img.get("srcset") or "").strip()
    if srcset:
        first = srcset.split(",")[0].strip().split(" ")[0].strip()
        if first and not first.startswith("data:image/"):
            return first
    return ""


def parse_redtube_html(content: bytes, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse RedTube browse/category/search HTML cards into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for box in soup.select('[data-testid="video-box"], li.videoblock_list'):
        anchor = box.select_one('a.tm_video_title[href], a.tm_video_link[href], a[href]')
        href = ""
        vid_id = ""
        for cand in box.select("a[href]"):
            h = str(cand.get("href") or "").strip()
            m = _VIDEO_HREF_RE.match(h)
            if m:
                href = h
                vid_id = m.group(1)
                break
            parsed_h = urlsplit(h)
            m2 = _VIDEO_HREF_RE.match(parsed_h.path)
            if m2 and ("redtube" in parsed_h.netloc or not parsed_h.netloc):
                href = parsed_h.path
                vid_id = m2.group(1)
                break

        if not href:
            continue
        video_url = urljoin(base_url or ROOT_URL, href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = box.select_one("a.tm_video_title, a.video_title_text")
        img = box.select_one("img")
        title = _clean_text(
            (title_el.get("title") or title_el.get_text(" ", strip=True) if title_el else "")
            or (img.get("alt") if img else "")
            or (anchor.get("title") if anchor else "")
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img)
        if thumbnail and not thumbnail.startswith("http"):
            thumbnail = urljoin(base_url or ROOT_URL, thumbnail)

        dur_el = box.select_one(".tm_video_duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True) if dur_el else "")

        author_el = box.select_one(".author-title-text")
        author = _clean_text(author_el.get_text(" ", strip=True) if author_el else "")

        views_el = box.select_one(".view-rating-container .info-views")
        views = _clean_text(views_el.get_text(" ", strip=True) if views_el else "")

        card: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"RT-{vid_id}" if vid_id else "",
            "title": title,
            "thumbnail": thumbnail,
            "duration": duration,
        }
        if author:
            card["author"] = author
        if views:
            card["views"] = views
        videos.append(card)
    return videos


def _has_redtube_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(soup.select('[data-testid="video-box"], li.videoblock_list'))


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
    return urlunsplit((parsed.scheme or "https", parsed.netloc or "www.redtube.net", parsed.path or "/", urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    return f"{ROOT_URL}/?{urlencode({'search': q})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        return await run_cpu(_has_redtube_cards, resp.content)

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
    return await run_cpu(parse_redtube_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
