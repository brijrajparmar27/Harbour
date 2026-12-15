import re
from typing import Any, Dict, List
from urllib.parse import quote, urljoin

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    MirrorsBlockedError,
    extract_video_code,
    fetch_with_mirrors,
)

SITE_KEY = "missav"
SITE_NAME = "MissAV"
ROOT_URL = "https://missav.ai"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Today Hot", "url": "https://missav.ai/en/today-hot"},
    {"name": "Weekly Hot", "url": "https://missav.ai/en/weekly-hot"},
    {"name": "Monthly Hot", "url": "https://missav.ai/en/monthly-hot"},
    {"name": "Chinese Sub", "url": "https://missav.ai/en/chinese-subtitle"},
    {"name": "Recent Updates", "url": "https://missav.ai/en/new"},
    {"name": "New Releases", "url": "https://missav.ai/en/release"},
    {"name": "Uncensored Leak", "url": "https://missav.ai/en/uncensored-leak"},
    {"name": "SIRO", "url": "https://missav.ai/en/siro"},
    {"name": "FC2", "url": "https://missav.ai/en/fc2"},
]


def _has_missav_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(
        soup.select("div.thumbnail")
        or soup.select('div.group, article.video-item, div[class*="grid"] > div')
    )


def _parse_missav_html(content: bytes, base_url: str) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    cards = soup.select("div.thumbnail") or soup.select(
        'div.group, article.video-item, div[class*="grid"] > div'
    )
    videos: List[Dict[str, Any]] = []
    seen = set()
    for card in cards:
        link = card.select_one("a[href]")
        if not link:
            continue
        video_url = urljoin(base_url, link.get("href", ""))
        if "/search/" in video_url or video_url in seen:
            continue
        last_seg = video_url.rstrip("/").rsplit("/", 1)[-1].split("?")[0]
        if not re.search(r"\d", last_seg):
            continue
        seen.add(video_url)
        img = card.select_one("img")
        thumbnail = (img.get("data-src", "") or img.get("src", "")) if img else ""
        title_text = img.get("alt", "") if img else ""
        title_a = card.select_one("div.my-2 a, div.truncate a")
        if title_a:
            title_text = title_a.get_text(strip=True) or title_text
        dur_el = card.select_one("span.absolute.bottom-1.right-1")
        duration = dur_el.get_text(strip=True) if dur_el else ""
        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": extract_video_code(title_text) or extract_video_code(video_url),
                "title": title_text,
                "thumbnail": thumbnail,
                "duration": duration,
            }
        )
    return videos


def page_url(base_url: str, page: int) -> str:
    if page <= 1:
        return base_url
    sep = "&" if "?" in base_url else "?"
    return f"{base_url}{sep}page={int(page)}"


def search_url(query: str) -> str:
    q = quote(str(query or "").strip(), safe="")
    return f"{ROOT_URL}/en/search/{q}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        return await run_cpu(_has_missav_cards, resp.content)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        SITE_KEY,
        _validate,
        headers_factory=lambda h: {"Referer": f"https://{h}/", "Accept-Language": "en-US,en;q=0.9"},
    )
    if reason != "ok" or resp is None:
        if reason == "blocked":
            raise MirrorsBlockedError(url)
        return []
    return await run_cpu(_parse_missav_html, resp.content, str(resp.url))


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    url = page_url(search_url(query), page)
    return await fetch_page(url)
