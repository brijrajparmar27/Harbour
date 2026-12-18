from typing import Any, Dict, List
from urllib.parse import quote

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)
from sites.wpscript_utils import (
    extract_wpscript_videos,
    is_valid_wpscript_page,
    wpscript_page_url,
)

SITE_KEY = "fsiblog"
SITE_NAME = "FSIBlog"
ROOT_URL = "https://fsiblog.post.in"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest", "url": f"{ROOT_URL}/"},
]


def page_url(base_url: str, page: int) -> str:
    return wpscript_page_url(base_url or CATEGORIES[0]["url"], page)


def search_url(query: str) -> str:
    q = str(query or "").strip()
    if not q:
        return CATEGORIES[0]["url"]
    return f"{ROOT_URL}/?s={quote(q)}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(is_valid_wpscript_page, resp.content)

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
    return await run_cpu(
        extract_wpscript_videos,
        resp.content,
        site_name=SITE_NAME,
        base_url=base,
    )


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
