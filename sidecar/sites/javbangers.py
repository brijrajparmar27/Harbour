import html
from typing import Any, Dict, List
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)
from sites.kvs_utils import extract_kvs_list_videos

SITE_KEY = "javbangers"
SITE_NAME = "JavBangers"
ROOT_URL = "https://www.javbangers.com"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest Updates", "url": f"{ROOT_URL}/latest-updates/"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/top-rated/"},
    {"name": "Most Popular", "url": f"{ROOT_URL}/most-popular/"},
    {"name": "Hentai", "url": f"{ROOT_URL}/categories/hentai/"},
    {"name": "Busty", "url": f"{ROOT_URL}/categories/busty/"},
    {"name": "Bondage", "url": f"{ROOT_URL}/categories/bondage/"},
    {"name": "Milf", "url": f"{ROOT_URL}/categories/milf/"},
    {"name": "Threesome", "url": f"{ROOT_URL}/categories/threesome/"},
]


def parse_javbangers_html(content: bytes, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse JavBangers KVS `list_videos` HTML grid into normalized VideoCards."""
    return extract_kvs_list_videos(
        content,
        site_name=SITE_NAME,
        base_url=base_url or ROOT_URL,
        extract_code=True,
        skip_private=True,
    )


def _is_valid_javbangers_page(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    if soup.find("div", id=lambda x: isinstance(x, str) and x.startswith("list_videos")):
        return True
    return bool(soup.select("div.video-item"))


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "www.javbangers.com"
    path = parsed.path or "/latest-updates/"

    if "/search/" in path:
        pairs = [
            (k, v)
            for k, v in parse_qsl(parsed.query, keep_blank_values=True)
            if k not in ("from_videos", "mode", "function", "block_id")
        ]
        if p > 1:
            pairs.append(("from_videos", str(p)))
        if not path.endswith("/"):
            path = f"{path}/"
        return urlunsplit((scheme, netloc, path, urlencode(pairs), ""))

    parts = [seg for seg in path.split("/") if seg]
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
    return f"{ROOT_URL}/search/{quote(q)}/"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(_is_valid_javbangers_page, resp.content)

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
    return await run_cpu(parse_javbangers_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
