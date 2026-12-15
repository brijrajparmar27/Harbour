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
    is_cf_interstitial,
)

SITE_KEY = "hanime1"
SITE_NAME = "Hanime1"
ROOT_URL = "https://hanime1.me"
HOME_URL = ROOT_URL + "/"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "New Releases", "url": "https://hanime1.me/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%B8%82"},
    {"name": "Latest Uploads", "url": "https://hanime1.me/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%82%B3"},
    {"name": "Daily Top", "url": "https://hanime1.me/search?sort=%E6%9C%AC%E6%97%A5%E6%8E%92%E8%A1%8C"},
    {"name": "Weekly Top", "url": "https://hanime1.me/search?sort=%E6%9C%AC%E9%80%B1%E6%8E%92%E8%A1%8C"},
    {"name": "Monthly Top", "url": "https://hanime1.me/search?sort=%E6%9C%AC%E6%9C%88%E6%8E%92%E8%A1%8C"},
    {"name": "Hentai", "url": "https://hanime1.me/search?genre=%E8%A3%8F%E7%95%AA"},
    {"name": "Short Anime", "url": "https://hanime1.me/search?genre=%E6%B3%A1%E9%BA%B5%E7%95%AA"},
    {"name": "3DCG", "url": "https://hanime1.me/search?genre=3DCG"},
]


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_video_id(raw_url: str) -> str:
    m = re.search(r"hanime1\.me/watch\?v=(\d+)", str(raw_url or ""))
    return m.group(1) if m else ""


def _parse_hanime1_html(content: bytes) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in soup.select(".video-item-container"):
        anchor = card.select_one("a.video-link[href]")
        if not anchor:
            continue
        raw_url = urljoin(HOME_URL, anchor.get("href", ""))
        video_id = _extract_video_id(raw_url)
        if not video_id:
            continue
        video_url = f"{ROOT_URL}/watch?v={video_id}"
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = card.select_one(".title")
        title = _clean_text(
            title_el.get_text(" ", strip=True) if title_el else card.get("title", "")
        )
        image = card.select_one("img.main-thumb, img[data-src], img[src]")
        thumbnail = ""
        if image:
            thumbnail = urljoin(
                HOME_URL, image.get("data-src") or image.get("src") or ""
            )
        duration_el = card.select_one(".duration")
        time_el = card.select_one(".subtitle-time")
        date_text = _clean_text(time_el.get_text(" ", strip=True) if time_el else "")
        date_text = re.sub(r"^[•·\-]\s*", "", date_text)
        author_el = card.select_one(".subtitle a[href]")
        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": f"H1-{video_id}",
                "title": title,
                "thumbnail": thumbnail,
                "duration": _clean_text(
                    duration_el.get_text(" ", strip=True) if duration_el else ""
                ),
                "date": date_text,
                "author": _clean_text(
                    author_el.get_text(" ", strip=True) if author_el else ""
                ),
            }
        )

    for anchor in soup.select("a[href]"):
        card = anchor.select_one(".home-rows-videos-div.search-videos")
        if card is None:
            continue
        raw_url = urljoin(HOME_URL, anchor.get("href", ""))
        video_id = _extract_video_id(raw_url)
        if not video_id:
            continue
        video_url = f"{ROOT_URL}/watch?v={video_id}"
        if video_url in seen:
            continue
        title_el = card.select_one(".home-rows-videos-title")
        title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")
        if not title:
            continue
        image = card.select_one("img[src], img[data-src]")
        thumbnail = ""
        if image:
            thumbnail = urljoin(
                HOME_URL, image.get("data-src") or image.get("src") or ""
            )
        seen.add(video_url)
        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": f"H1-{video_id}",
                "title": title,
                "thumbnail": thumbnail,
                "duration": "",
            }
        )

    return videos


def page_url(base_url: str, page: int) -> str:
    if page <= 1:
        return base_url
    parsed = urlsplit(str(base_url or ""))
    pairs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k != "page"
    ]
    pairs.append(("page", str(int(page))))
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    return f"{ROOT_URL}/search?{urlencode({'query': q})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    try:
        resp, _host, reason = await fetch_with_mirrors(
            url,
            SITE_KEY,
            _validate,
            headers_factory=lambda h: {
                "Referer": f"https://{h}/",
                "Accept-Language": "zh-TW,zh;q=0.9,en;q=0.8",
            },
        )
    except CfChallengeRequiredError:
        raise
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    return await run_cpu(_parse_hanime1_html, resp.content)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    url = page_url(search_url(query), page)
    return await fetch_page(url)
