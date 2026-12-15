import asyncio
import time
from typing import Any, Dict, List

from sites import hanime1, hanimetv, jabletv, missav, supjav, tnaflix
from sites.crawler_utils import CfChallengeRequiredError, MirrorsBlockedError

ADAPTERS: Dict[str, Any] = {
    "jable": jabletv,
    "missav": missav,
    "supjav": supjav,
    "hanime1": hanime1,
    "hanimetv": hanimetv,
    "tnaflix": tnaflix,
}

SITE_META: List[Dict[str, str]] = [
    {"key": "jable", "name": "JableTV", "defaultUrl": jabletv.CATEGORIES[0]["url"]},
    {"key": "missav", "name": "MissAV", "defaultUrl": missav.CATEGORIES[0]["url"]},
    {"key": "supjav", "name": "SupJav", "defaultUrl": supjav.CATEGORIES[0]["url"]},
    {"key": "hanime1", "name": "Hanime1", "defaultUrl": hanime1.CATEGORIES[0]["url"]},
    {"key": "hanimetv", "name": "HanimeTV", "defaultUrl": hanimetv.CATEGORIES[0]["url"]},
    {"key": "tnaflix", "name": "TnaFlix", "defaultUrl": tnaflix.CATEGORIES[0]["url"]},
]


def get_adapter(site: str) -> Any:
    key = (site or "").strip().lower()
    aliases = {
        "jabletv": "jable",
        "jable": "jable",
        "missav": "missav",
        "supjav": "supjav",
        "hanime1": "hanime1",
        "hanimetv": "hanimetv",
        "hanime.tv": "hanimetv",
        "tnaflix": "tnaflix",
    }
    resolved = aliases.get(key, key)
    adapter = ADAPTERS.get(resolved)
    if adapter is None:
        raise KeyError(f"Unsupported site: {site}")
    return adapter


def get_categories(site: str) -> List[Dict[str, str]]:
    adapter = get_adapter(site)
    return list(adapter.CATEGORIES)


async def browse_site(site: str, url: str = "", page: int = 1) -> Dict[str, Any]:
    adapter = get_adapter(site)
    base_url = url.strip() if url and url.strip() else adapter.CATEGORIES[0]["url"]
    target_url = adapter.page_url(base_url, max(1, int(page)))
    items = await adapter.fetch_page(target_url)
    return {
        "site": adapter.SITE_KEY,
        "site_name": adapter.SITE_NAME,
        "url": target_url,
        "page": max(1, int(page)),
        "items": items,
        "has_more": len(items) > 0,
    }


async def search_site(site: str, query: str, page: int = 1) -> Dict[str, Any]:
    adapter = get_adapter(site)
    q = (query or "").strip()
    if not q:
        return {
            "site": adapter.SITE_KEY,
            "site_name": adapter.SITE_NAME,
            "query": q,
            "page": max(1, int(page)),
            "items": [],
            "has_more": False,
        }
    items = await adapter.search(q, max(1, int(page)))
    return {
        "site": adapter.SITE_KEY,
        "site_name": adapter.SITE_NAME,
        "query": q,
        "page": max(1, int(page)),
        "items": items,
        "has_more": len(items) > 0,
    }


async def probe_site(site: str, timeout: float = 7.0) -> Dict[str, Any]:
    """Check whether a platform is reachable and returning content on page 1."""
    adapter = get_adapter(site)
    t0 = time.monotonic()
    try:
        result = await asyncio.wait_for(browse_site(adapter.SITE_KEY, "", 1), timeout=timeout)
        latency_ms = int((time.monotonic() - t0) * 1000)
        items = result.get("items") or []
        if items:
            return {
                "site": adapter.SITE_KEY,
                "name": adapter.SITE_NAME,
                "available": True,
                "status": "ok",
                "latencyMs": latency_ms,
                "browseResult": result,
            }
        return {
            "site": adapter.SITE_KEY,
            "name": adapter.SITE_NAME,
            "available": False,
            "status": "empty",
            "reason": "No content returned",
            "latencyMs": latency_ms,
        }
    except CfChallengeRequiredError as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": adapter.SITE_KEY,
            "name": adapter.SITE_NAME,
            "available": False,
            "status": "cf_required",
            "reason": "Cloudflare check required",
            "host": exc.host,
            "latencyMs": latency_ms,
        }
    except MirrorsBlockedError:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": adapter.SITE_KEY,
            "name": adapter.SITE_NAME,
            "available": False,
            "status": "blocked",
            "reason": "All mirrors unreachable",
            "latencyMs": latency_ms,
        }
    except asyncio.TimeoutError:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": adapter.SITE_KEY,
            "name": adapter.SITE_NAME,
            "available": False,
            "status": "timeout",
            "reason": "Timed out",
            "latencyMs": latency_ms,
        }
    except Exception as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": adapter.SITE_KEY,
            "name": adapter.SITE_NAME,
            "available": False,
            "status": "error",
            "reason": str(exc) or "Unavailable",
            "latencyMs": latency_ms,
        }
