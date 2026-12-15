from html import unescape
from typing import Any, Dict, List
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import MirrorsBlockedError, fetch_with_mirrors

SITE_KEY = "tnaflix"
SITE_NAME = "TnaFlix"
ROOT_URL = "https://www.tnaflix.com"
HOME_URL = ROOT_URL + "/"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Featured", "url": f"{ROOT_URL}/featured"},
    {"name": "New", "url": f"{ROOT_URL}/new"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/toprated"},
    {"name": "HD Videos", "url": f"{ROOT_URL}/hd-videos"},
]


def _clean(value: str) -> str:
    return " ".join(unescape(str(value or "")).replace("\xa0", " ").split())


def _parse_tnaflix_html(content: bytes) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()
    for card in soup.select(
        "div.col-xs-6.col-md-4.col-lg-4.col-xl-3.mb-3, div.col-xs-6"
    ):
        a_tag = card.select_one("a[href]")
        if not a_tag:
            continue
        href = a_tag.get("href", "")
        if not href or "video" not in href:
            continue
        video_url = urljoin(ROOT_URL, href)
        if video_url in seen:
            continue
        seen.add(video_url)

        img = a_tag.find("img")
        thumbnail = ""
        if img:
            for attr in ("data-src", "data-original", "data-thumb", "src"):
                val = (img.get(attr) or "").strip()
                if (
                    val
                    and "placeholder" not in val.lower()
                    and not val.endswith(".svg")
                ):
                    thumbnail = val
                    break
            if thumbnail and not thumbnail.startswith("http"):
                thumbnail = urljoin(ROOT_URL, thumbnail)

        duration_el = card.select_one(
            "span.video-duration, div.video-duration, span.thumb-icon.video-duration, div.thumb-icon.video-duration, span.thumb-icon, div.thumb-icon"
        )
        duration = _clean(duration_el.get_text(strip=True) if duration_el else "")
        title = _clean(img["alt"]) if img and img.get("alt") else ""
        if not title:
            slug = href.rstrip("/").rsplit("/", 1)[-1] if "/" in href else ""
            title = slug.replace("-", " ").replace("_", " ").strip() or "TnaFlix Video"

        videos.append(
            {
                "url": video_url,
                "site_name": SITE_NAME,
                "code": "",
                "title": title,
                "thumbnail": thumbnail,
                "duration": duration,
            }
        )
    return videos


def page_url(base_url: str, page: int) -> str:
    if page <= 1:
        return base_url
    parsed = urlsplit(str(base_url or ""))
    if parsed.query or "search.php" in parsed.path:
        q_dict = dict(parse_qsl(parsed.query))
        q_dict["page"] = str(int(page))
        return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, urlencode(q_dict), ""))
    path = parsed.path.rstrip("/")
    parts = path.rsplit("/", 1)
    if len(parts) == 2 and parts[1].isdigit():
        path = parts[0]
    return urlunsplit((parsed.scheme, parsed.netloc, f"{path}/{int(page)}", "", ""))


def search_url(query: str) -> str:
    q = quote(str(query or "").strip())
    return f"{ROOT_URL}/search.php?what={q}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200

    resp, _host, reason = await fetch_with_mirrors(
        url,
        SITE_KEY,
        _validate,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept-Language": "en-US,en;q=0.9",
        },
    )
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    return await run_cpu(_parse_tnaflix_html, resp.content)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
