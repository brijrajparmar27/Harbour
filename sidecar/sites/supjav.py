import html
import re
from typing import Any, Dict, List
from urllib.parse import quote

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    MirrorsBlockedError,
    extract_video_code,
    fetch_with_mirrors,
)

SITE_KEY = "supjav"
SITE_NAME = "SupJav"
ROOT_URL = "https://supjav.com"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest Updates", "url": "https://supjav.com/"},
    {"name": "Popular", "url": "https://supjav.com/popular"},
    {"name": "Weekly Hot", "url": "https://supjav.com/popular?sort=week"},
    {"name": "Monthly Hot", "url": "https://supjav.com/popular?sort=month"},
    {"name": "Uncensored", "url": "https://supjav.com/category/uncensored-jav"},
    {"name": "Censored", "url": "https://supjav.com/category/censored-jav"},
    {"name": "Amateur", "url": "https://supjav.com/category/amateur"},
    {"name": "Chinese Sub", "url": "https://supjav.com/category/chinese-subtitles"},
]


def _has_supjav_cards(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return bool(soup.select('div.post a[href*=".html"]'))


def _parse_supjav_html(content: bytes) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()
    for post in soup.select("div.post"):
        a = post.select_one('a[href*=".html"]')
        if not a:
            continue
        video_url = (a.get("href") or "").strip()
        if not video_url or video_url in seen:
            continue
        seen.add(video_url)
        title = html.unescape(a.get("title") or a.get_text(strip=True))
        img = post.find("img")
        thumbnail = (img.get("data-original") or img.get("data-src") or "") if img else ""
        if img and not thumbnail:
            src = img.get("src") or ""
            if not src.startswith("data:"):
                thumbnail = src
        meta = post.select_one("div.meta")
        date_match = re.search(
            r"(?<!\d)(20\d{2}/\d{1,2}/\d{1,2})(?!\d)",
            meta.get_text(" ", strip=True) if meta else "",
        )
        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": extract_video_code(title) or extract_video_code(video_url),
                "title": title,
                "thumbnail": thumbnail,
                "duration": "",
                "date": date_match.group(1) if date_match else "",
            }
        )
    return videos


def page_url(base_url: str, page: int) -> str:
    if page <= 1:
        return base_url
    if "?s=" in base_url or "&s=" in base_url:
        root, _, qs = base_url.partition("?")
        return f"{root.rstrip('/')}/page/{page}/?{qs}"
    if "?" in base_url:
        return f"{base_url}&page={page}"
    return f"{base_url.rstrip('/')}/page/{page}"


def search_url(query: str) -> str:
    return f"{ROOT_URL}/?s={quote(str(query or '').strip(), safe='')}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        return await run_cpu(_has_supjav_cards, resp.content)

    resp, _host, reason = await fetch_with_mirrors(
        url,
        SITE_KEY,
        _validate,
        headers_factory=lambda h: {"Referer": f"https://{h}/"},
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    return await run_cpu(_parse_supjav_html, resp.content)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    url = page_url(search_url(query), page)
    return await fetch_page(url)
