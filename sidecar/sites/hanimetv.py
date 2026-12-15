import asyncio
import time
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit, urlunsplit

from http_pools import DEFAULT_USER_AGENT, interactive_pool

SITE_KEY = "hanimetv"
SITE_NAME = "HanimeTV"
ROOT_URL = "https://hanime.tv"
SEARCH_HVS_API = "https://auth.hanime.tv/api/v11/search_hvs"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Newest", "url": "https://hanime.tv/browse/newest"},
    {"name": "Recent", "url": "https://hanime.tv/browse/recent"},
    {"name": "Trending", "url": "https://hanime.tv/browse/trending"},
    {"name": "Most Viewed", "url": "https://hanime.tv/browse/views"},
    {"name": "Most Liked", "url": "https://hanime.tv/browse/likes"},
    {"name": "Uncensored", "url": "https://hanime.tv/browse/tags/uncensored"},
    {"name": "Creampie", "url": "https://hanime.tv/browse/tags/creampie"},
    {"name": "3D", "url": "https://hanime.tv/browse/tags/3d"},
]

_CATALOG_TTL = 3600.0
_catalog_cache: Optional[List[Dict[str, Any]]] = None
_catalog_ts = 0.0
_catalog_lock = asyncio.Lock()


async def _load_catalog() -> List[Dict[str, Any]]:
    global _catalog_cache, _catalog_ts
    now = time.time()
    if _catalog_cache is not None and (now - _catalog_ts) < _CATALOG_TTL:
        return _catalog_cache

    async with _catalog_lock:
        now = time.time()
        if _catalog_cache is not None and (now - _catalog_ts) < _CATALOG_TTL:
            return _catalog_cache
        try:
            resp = await interactive_pool.get(
                SEARCH_HVS_API,
                headers={
                    "User-Agent": DEFAULT_USER_AGENT,
                    "Referer": f"{ROOT_URL}/",
                },
                timeout=15.0,
            )
            if getattr(resp, "status_code", 0) == 200:
                data = resp.json()
                if isinstance(data, dict):
                    data = data.get("data")
                if isinstance(data, list):
                    _catalog_cache = data
                    _catalog_ts = now
                    return data
        except Exception:
            pass
    return _catalog_cache or []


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
    q = quote(str(query or "").strip())
    return f"{ROOT_URL}/search?q={q}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    catalog = await _load_catalog()
    if not catalog:
        return []

    parsed = urlsplit(str(url or ""))
    path = parsed.path.rstrip("/")
    qs = dict(parse_qsl(parsed.query))
    page = max(1, int(qs.get("page", 1) or 1))
    page_size = 24

    filtered = list(catalog)
    if "q" in qs or path == "/search":
        query = qs.get("q", "").strip().lower()
        if query:
            terms = query.split()
            filtered = [
                v
                for v in filtered
                if all(
                    t in (v.get("name") or "").lower()
                    or t in (v.get("search_titles") or "").lower()
                    or t in (v.get("brand") or "").lower()
                    or t in (v.get("slug") or "").lower()
                    or any(t in str(tag).lower() for tag in (v.get("tags") or []))
                    for t in terms
                )
            ]
        filtered.sort(
            key=lambda x: max(
                x.get("released_at_unix", 0) or 0, x.get("created_at_unix", 0) or 0
            ),
            reverse=True,
        )
    elif "/browse/tags/" in path:
        tag = unquote(path.split("/browse/tags/")[-1]).lower()
        filtered = [
            v for v in filtered if any(tag in str(t).lower() for t in (v.get("tags") or []))
        ]
        filtered.sort(
            key=lambda x: max(
                x.get("released_at_unix", 0) or 0, x.get("created_at_unix", 0) or 0
            ),
            reverse=True,
        )
    elif "/browse/brands/" in path:
        brand = unquote(path.split("/browse/brands/")[-1]).lower()
        filtered = [v for v in filtered if (v.get("brand") or "").lower() == brand]
        filtered.sort(
            key=lambda x: max(
                x.get("released_at_unix", 0) or 0, x.get("created_at_unix", 0) or 0
            ),
            reverse=True,
        )
    else:
        order = qs.get("order", "")
        if path == "/browse/trending" or order == "trending":
            filtered.sort(
                key=lambda x: (x.get("likes", 0) * 10 + x.get("views", 0) / 100),
                reverse=True,
            )
        elif path == "/browse/recent" or order in ("recent", "created_at_desc"):
            filtered.sort(key=lambda x: x.get("created_at_unix", 0), reverse=True)
        elif path == "/browse/views" or order == "views_desc":
            filtered.sort(key=lambda x: x.get("views", 0), reverse=True)
        elif path == "/browse/likes" or order == "likes_desc":
            filtered.sort(key=lambda x: x.get("likes", 0), reverse=True)
        else:
            filtered.sort(
                key=lambda x: max(
                    x.get("released_at_unix", 0) or 0, x.get("created_at_unix", 0) or 0
                ),
                reverse=True,
            )

    start = (page - 1) * page_size
    page_items = filtered[start : start + page_size]

    videos: List[Dict[str, Any]] = []
    for item in page_items:
        slug = item.get("slug")
        if not slug:
            continue
        thumb_url = item.get("poster_url") or item.get("cover_url") or ""
        views = item.get("views")
        videos.append(
            {
                "url": f"{ROOT_URL}/videos/hentai/{slug}",
                "site_name": SITE_NAME,
                "code": slug,
                "title": item.get("name") or slug,
                "thumbnail": thumb_url,
                "duration": "",
                "views": f"{views:,}" if isinstance(views, int) else str(views or ""),
                "author": item.get("brand") or "",
                "tags": item.get("tags") or [],
            }
        )
    return videos


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
