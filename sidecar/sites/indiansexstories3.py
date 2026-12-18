from typing import Any, Dict, List, Optional, Union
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

SITE_KEY = "indiansexstories3"
SITE_NAME = "IndianSexStories3"
ROOT_URL = "https://www.indiansexstories3.com"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest Updates", "url": f"{ROOT_URL}/videos/latest-updates/"},
    {"name": "Top Rated", "url": f"{ROOT_URL}/videos/top-rated/"},
    {"name": "Most Popular", "url": f"{ROOT_URL}/videos/most-popular/"},
]


def _pick_container_id(html_content: Union[bytes, str], base_url: str) -> Optional[str]:
    if "/search/" in (base_url or ""):
        return "list_videos_videos_list_search_result_items"
    soup = BeautifulSoup(html_content, "lxml")
    for candidate in (
        "list_videos_videos_list_search_result_items",
        "list_videos_latest_videos_list_items",
    ):
        if soup.find("div", id=candidate) is not None:
            return candidate
    el = soup.find("div", id=lambda x: isinstance(x, str) and x.startswith("list_videos") and x.endswith("_items"))
    return el.get("id") if el is not None else None


def parse_indiansexstories3_html(
    content: Union[bytes, str], base_url: str = ROOT_URL
) -> List[Dict[str, Any]]:
    """Parse IndianSexStories3 KVS `list_videos` HTML grid into normalized VideoCards."""
    target_base = base_url or ROOT_URL
    container_id = _pick_container_id(content, target_base)
    return extract_kvs_list_videos(
        content,
        site_name=SITE_NAME,
        base_url=target_base,
        container_id=container_id,
    )


def _is_valid_iss3_page(content: bytes) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return soup.find("div", id=lambda x: isinstance(x, str) and x.startswith("list_videos")) is not None


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "www.indiansexstories3.com"
    path = parsed.path or "/videos/latest-updates/"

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
    return f"{ROOT_URL}/videos/search/{quote(q)}/"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        final_url = str(getattr(resp, "url", "") or "").lower()
        if "/404.php" in final_url:
            return False
        return await run_cpu(_is_valid_iss3_page, resp.content)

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
    return await run_cpu(parse_indiansexstories3_html, resp.content, base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
