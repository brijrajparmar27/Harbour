import asyncio
import time
from typing import Any, Dict, List

from sites import (
    coomer,
    desitales2,
    eporner,
    erome,
    forcedcinema,
    fsiblog,
    hanime1,
    hanimetv,
    heavyr,
    hentaimama,
    indiansexstories3,
    indiansexstories3_albums,
    jabletv,
    javbangers,
    leakvids,
    masahub,
    missav,
    mydesi2,
    pigav,
    pornhub,
    redtube,
    spankbang,
    supjav,
    tnaflix,
    xhamster,
    youporn,
)
from http_pools import runtime_config
from sites.crawler_utils import (
    CfChallengeRequiredError,
    GeoBlockedError,
    MirrorsBlockedError,
    fetch_overrides_context,
)
from sites.manifest import canonical_site_key, get_manifest, list_site_info

ADAPTERS: Dict[str, Any] = {
    "jable": jabletv,
    "missav": missav,
    "supjav": supjav,
    "pigav": pigav,
    "javbangers": javbangers,
    "hanime1": hanime1,
    "hanimetv": hanimetv,
    "hentaimama": hentaimama,
    "tnaflix": tnaflix,
    "redtube": redtube,
    "youporn": youporn,
    "eporner": eporner,
    "spankbang": spankbang,
    "pornhub": pornhub,
    "xhamster": xhamster,
    "indiansexstories3": indiansexstories3,
    "desitales2": desitales2,
    "masahub": masahub,
    "fsiblog": fsiblog,
    "mydesi2": mydesi2,
    "leakvids": leakvids,
    "heavyr": heavyr,
    "forcedcinema": forcedcinema,
}

SITE_META: List[Dict[str, Any]] = list_site_info()


def get_adapter(site: str) -> Any:
    resolved = canonical_site_key(site)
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


async def _probe_album_items(site_key: str) -> List[Dict[str, Any]]:
    if site_key == "erome":
        res = await erome.browse_feed("", 1)
        return res.get("items") or []
    if site_key == "coomer":
        res = await coomer.fetch_recent_posts(page=1)
        return res.get("items") or []
    if site_key == "indiansexstories3_albums":
        res = await indiansexstories3_albums.browse_feed("", 1)
        return res.get("items") or []
    raise KeyError(f"Unsupported site: {site_key}")


async def probe_site(site: str, timeout: float = 7.0) -> Dict[str, Any]:
    """Check whether a platform is reachable and returning content on page 1."""
    resolved = canonical_site_key(site)
    manifest = get_manifest(resolved)
    is_album = manifest is not None and manifest.kind == "album"
    if is_album:
        site_key = manifest.key
        site_name = manifest.name
    else:
        adapter = get_adapter(site)
        site_key = adapter.SITE_KEY
        site_name = adapter.SITE_NAME

    is_vpn_fn = getattr(runtime_config, "is_vpn_site", None)
    is_vpn = bool(is_vpn_fn(site_key)) if callable(is_vpn_fn) else False
    per_req_timeout = 8.0 if is_vpn else 3.0
    outer_timeout = max(timeout, 12.0) if is_vpn else timeout

    t0 = time.monotonic()
    try:
        with fetch_overrides_context(timeout=per_req_timeout, max_retries_per_host=1):
            if is_album:
                items = await asyncio.wait_for(_probe_album_items(site_key), timeout=outer_timeout)
                result = None
            else:
                result = await asyncio.wait_for(browse_site(site_key, "", 1), timeout=outer_timeout)
                items = result.get("items") or []
        latency_ms = int((time.monotonic() - t0) * 1000)
        if items:
            payload: Dict[str, Any] = {
                "site": site_key,
                "name": site_name,
                "available": True,
                "status": "ok",
                "latencyMs": latency_ms,
            }
            if result is not None:
                payload["browseResult"] = result
            return payload
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "empty",
            "reason": "No content returned",
            "latencyMs": latency_ms,
        }
    except CfChallengeRequiredError as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "cf_required",
            "reason": "Cloudflare check required",
            "host": exc.host,
            "latencyMs": latency_ms,
        }
    except GeoBlockedError as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "geo_blocked",
            "reason": "Geo-blocked in your region",
            "host": exc.host,
            "vpnEligible": True,
            "latencyMs": latency_ms,
        }
    except MirrorsBlockedError as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "blocked",
            "reason": "All mirrors unreachable",
            "host": exc.host,
            "vpnEligible": True,
            "latencyMs": latency_ms,
        }
    except asyncio.TimeoutError:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "timeout",
            "reason": "Timed out",
            "vpnEligible": True,
            "latencyMs": latency_ms,
        }
    except Exception as exc:
        latency_ms = int((time.monotonic() - t0) * 1000)
        return {
            "site": site_key,
            "name": site_name,
            "available": False,
            "status": "error",
            "reason": str(exc) or "Unavailable",
            "latencyMs": latency_ms,
        }
