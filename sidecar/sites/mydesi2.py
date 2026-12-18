import asyncio
import html
import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple, Union
from urllib.parse import urljoin

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from http_pools import interactive_pool
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
)
from sites.wpscript_utils import wpscript_page_url

SITE_KEY = "mydesi2"
SITE_NAME = "MyDesi2"
ROOT_URL = "https://www.mydesi2.net"
SUGGEST_INDEX_URL = "https://myd-cdn-dmca.filedownloadlink.xyz/searh_json_data.json"

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Latest", "url": f"{ROOT_URL}/"},
]

_SUGGEST_TTL_SECONDS = 1800.0
_suggest_lock = asyncio.Lock()
_suggest_cache: Optional[Dict[str, str]] = None
_suggest_cache_ts: float = 0.0

_ACTOR_ROUTE_RE = re.compile(r"^/?(?:actor|actors|pornstar|pornstars)/", re.IGNORECASE)


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def page_url(base_url: str, page: int) -> str:
    return wpscript_page_url(base_url or CATEGORIES[0]["url"], page)


def is_valid_mydesi2_page(content: Union[bytes, str]) -> bool:
    soup = BeautifulSoup(content, "lxml")
    return soup.select_one("div.grid") is not None


def parse_mydesi2_html(content: Union[bytes, str], base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Parse MyDesi2 video cards strictly from `div.grid article.card`, excluding `section.row-sec`."""
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for article in soup.select("div.grid article.card"):
        if article.find_parent("section", class_="row-sec") is not None:
            continue

        link_el = article.select_one("a[href]")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue
        video_url = urljoin(base_url, raw_href)
        if video_url in seen:
            continue
        seen.add(video_url)

        img_el = article.select_one("img")
        heading_el = article.select_one("h1, h2, h3, h4, .title, .card-title")
        title = _clean_text(
            (heading_el.get_text(" ", strip=True) if heading_el else "")
            or link_el.get("title")
            or link_el.get_text(" ", strip=True)
            or (img_el.get("alt") if img_el else "")
            or ""
        )
        if not title:
            continue

        thumb = ""
        if img_el is not None:
            for attr in ("data-src", "data-original", "data-lazy-src", "data-webp", "src"):
                val = (img_el.get(attr) or "").strip()
                if val and not val.startswith("data:"):
                    thumb = urljoin(base_url, val)
                    break

        videos.append(
            {
                "title": title,
                "url": video_url,
                "thumbnail": thumb,
                "duration": "",
                "site_name": SITE_NAME,
            }
        )

    return videos


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    async def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200 or is_cf_interstitial(resp):
            return False
        return await run_cpu(is_valid_mydesi2_page, resp.content)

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
    return await run_cpu(parse_mydesi2_html, resp.content, base)


async def _get_suggest_index() -> Dict[str, str]:
    global _suggest_cache, _suggest_cache_ts
    now = time.monotonic()
    if _suggest_cache is not None and (now - _suggest_cache_ts) < _SUGGEST_TTL_SECONDS:
        return _suggest_cache

    async with _suggest_lock:
        now = time.monotonic()
        if _suggest_cache is not None and (now - _suggest_cache_ts) < _SUGGEST_TTL_SECONDS:
            return _suggest_cache

        try:
            resp = await interactive_pool.get(
                SUGGEST_INDEX_URL,
                timeout=15.0,
                headers={
                    "Referer": f"{ROOT_URL}/",
                    "Accept": "application/json, text/plain, */*",
                },
            )
            if getattr(resp, "status_code", 0) != 200:
                return {}
            raw = getattr(resp, "content", None)
            text = getattr(resp, "text", None)
            payload = json.loads(raw if raw is not None else text)
            if not isinstance(payload, dict):
                return {}
            cleaned: Dict[str, str] = {}
            for k, v in payload.items():
                ks = _clean_text(str(k))
                vs = str(v or "").strip()
                if ks and vs:
                    cleaned[ks] = vs
            _suggest_cache = cleaned
            _suggest_cache_ts = time.monotonic()
            return _suggest_cache
        except Exception:
            return {}


def _match_suggest_route(index: Dict[str, str], query: str) -> Optional[str]:
    q_norm = _clean_text(query).lower()
    if not q_norm or not index:
        return None
    tokens = q_norm.split()

    best_score: Optional[Tuple[int, int, int, str]] = None
    best_path: Optional[str] = None

    for raw_key, raw_path in index.items():
        key_norm = _clean_text(raw_key).lower()
        if not key_norm:
            continue

        if key_norm == q_norm:
            tier = 0
        elif key_norm.startswith(q_norm):
            tier = 1
        elif all(tok in key_norm for tok in tokens):
            tier = 2
        elif q_norm in key_norm:
            tier = 3
        else:
            continue

        is_actor = 1 if _ACTOR_ROUTE_RE.match(raw_path.strip()) else 0
        score = (tier, is_actor, len(key_norm), key_norm)
        if best_score is None or score < best_score:
            best_score = score
            best_path = raw_path

    if not best_path:
        return None
    stripped = best_path.strip().strip("/")
    return f"/{stripped}/" if stripped else "/"


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = _clean_text(query)
    if not q:
        return []
    index = await _get_suggest_index()
    matched_path = _match_suggest_route(index, q)
    if not matched_path:
        return []
    target_url = page_url(urljoin(f"{ROOT_URL}/", matched_path.lstrip("/")), page)
    return await fetch_page(target_url)
