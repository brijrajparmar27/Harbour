from typing import Any, Dict, List
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    MirrorsBlockedError,
    extract_video_code,
    fetch_with_mirrors,
)

SITE_KEY = "jable"
SITE_NAME = "JableTV"
ROOT_URL = "https://jable.tv"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest Updates", "url": "https://jable.tv/latest-updates/"},
    {"name": "Hot", "url": "https://jable.tv/hot/"},
    {"name": "New Releases", "url": "https://jable.tv/new-release/"},
    {"name": "Chinese Sub", "url": "https://jable.tv/categories/chinese-subtitle/"},
    {"name": "Uncensored", "url": "https://jable.tv/categories/uncensored/"},
    {"name": "Uniform", "url": "https://jable.tv/categories/uniform/"},
    {"name": "Pantyhose", "url": "https://jable.tv/categories/pantyhose/"},
    {"name": "Big Tits", "url": "https://jable.tv/categories/big-tits/"},
]


def _parse_jable_html(content: bytes) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    divlist = soup.find("div", id=lambda x: x and x.startswith("list_videos"))
    if divlist is None:
        return []
    cards = divlist.select("div.video-img-box")
    videos: List[Dict[str, Any]] = []
    seen = set()
    for card in cards:
        detail = card.select_one("div.detail")
        if not detail or not detail.h6 or not detail.h6.a:
            continue
        tag_a = detail.h6.a
        video_url = (tag_a.get("href") or "").strip()
        if not video_url or video_url in seen:
            continue
        seen.add(video_url)
        title = tag_a.get_text(strip=True)
        img = card.select_one("img")
        thumb = ""
        if img:
            thumb = (img.get("data-src") or img.get("src") or "").strip()
        dur_el = card.select_one("span.label")
        duration = dur_el.get_text(strip=True) if dur_el else ""
        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": extract_video_code(title) or extract_video_code(video_url),
                "title": title,
                "thumbnail": thumb,
                "duration": duration,
            }
        )
    return videos


def _has_jable_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    dl = soup.find("div", id=lambda x: x and x.startswith("list_videos"))
    return bool(dl and dl.select("div.video-img-box"))


def page_url(base_url: str, page: int) -> str:
    if page <= 1:
        return base_url
    parsed = urlsplit(base_url)
    pairs = [(k, v) for k, v in parse_qsl(parsed.query, keep_blank_values=True) if k != "from"]
    pairs.append(("from", str(int(page))))
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = quote(str(query or "").strip(), safe="")
    return f"{ROOT_URL}/search/?q={q}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        return await run_cpu(_has_jable_cards, resp.content)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        SITE_KEY,
        _validate,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
        cookies_factory=lambda _h: {"kt_tcookie": "1"},
    )
    if reason != "ok" or resp is None:
        if reason == "blocked":
            raise MirrorsBlockedError(url)
        return []
    return await run_cpu(_parse_jable_html, resp.content)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    url = page_url(search_url(query), page)
    return await fetch_page(url)
