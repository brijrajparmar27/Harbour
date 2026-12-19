import html
import re
from typing import Any, Dict, List, Union
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)

SITE_KEY = "heavyr"
SITE_NAME = "Heavy-R"
ROOT_URL = "https://www.heavy-r.com"

_VIDEO_ID_RE = re.compile(r"/video/(\d+)")

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Most Recent", "url": f"{ROOT_URL}/videos/"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/videos/most_viewed/"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/videos/top_rated/"},
    {"name": "Recent Favorites", "url": f"{ROOT_URL}/videos/recent_favorites/"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _extract_thumb(img: Any, base_url: str) -> str:
    if img is None:
        return ""
    for attr in ("data-src", "src", "data-original"):
        val = str(img.get(attr) or "").strip()
        if val and not val.startswith("data:"):
            return urljoin(base_url, val)
    return ""


def _is_unmatched_search(soup: BeautifulSoup, base_url: str) -> bool:
    if soup.select_one(".no-results") is not None:
        return True
    h1 = soup.select_one("h1.page-title")
    h1_text = _clean_text(h1.get_text(" ", strip=True)).lower() if h1 else ""
    is_search_page = "/search/" in str(base_url or "").lower() or "free porn videos about" in h1_text
    if is_search_page and soup.select_one(".pagination") is None and soup.select_one(".sr") is None:
        return True
    return False


def parse_heavyr_html(content: Union[bytes, str], base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse Heavy-R browse/category/search HTML cards into normalized VideoCards."""
    soup = BeautifulSoup(content, "lxml")
    if _is_unmatched_search(soup, base_url):
        return []

    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in soup.select("div.video-item"):
        title_a = card.select_one("h4.title a[href]")
        img_a = card.select_one("a.image[href]")

        href = ""
        vid_id = ""
        for cand in [title_a, img_a, *card.select("a[href]")]:
            if cand is None:
                continue
            raw_h = str(cand.get("href") or "").strip()
            if not raw_h or raw_h.startswith("#") or raw_h.startswith("javascript:"):
                continue
            m = _VIDEO_ID_RE.search(raw_h)
            if m:
                href = raw_h
                vid_id = m.group(1)
                break

        if not href:
            continue
        video_url = urljoin(base, href)
        dedupe_key = vid_id or video_url
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        img_el = card.select_one("a.image img") or card.select_one("img")
        title = _clean_text(
            (title_a.get_text(" ", strip=True) if title_a else "")
            or (title_a.get("title") if title_a else "")
            or (img_el.get("alt") if img_el else "")
            or (img_a.get("title") if img_a else "")
        )
        if not title:
            continue

        thumbnail = _extract_thumb(img_el, base)
        dur_el = card.select_one("a.image span.duration") or card.select_one("span.duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": f"HR-{vid_id}" if vid_id else "",
                "title": title,
                "thumbnail": thumbnail,
                "duration": duration,
            }
        )

    return videos


def _is_valid_heavyr_page(content: Union[bytes, str]) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return soup.select_one(".no-results") is not None or bool(soup.select("div.video-item"))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "www.heavy-r.com"
    path = parsed.path or "/videos/"

    if path.startswith("/search/") and path.endswith(".html"):
        stem = path[len("/search/"):-len(".html")]
        stem = re.sub(r"_\d+$", "", stem)
        new_path = f"/search/{stem}.html" if p <= 1 else f"/search/{stem}_{p - 1}.html"
        return urlunsplit((scheme, netloc, new_path, parsed.query, ""))

    parts = [seg for seg in path.split("/") if seg]
    if parts and parts[-1].isdigit():
        parts.pop()
    if parts == ["videos", "recent"]:
        parts.pop()
    if not parts:
        parts = ["videos"]
    if p > 1:
        if parts == ["videos"]:
            parts.extend(["recent", str(p)])
        else:
            parts.append(str(p))
    new_path = "/" + "/".join(parts) + "/"
    return urlunsplit((scheme, netloc, new_path, parsed.query, ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    slug = quote(re.sub(r"\s+", "-", q), safe="-_")
    if not slug:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/search/{slug}.html"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_heavyr_page, resp.content)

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
    return await run_cpu(parse_heavyr_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
