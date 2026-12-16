import json
import re
from typing import Any, Awaitable, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlsplit

from http_pools import DEFAULT_USER_AGENT, host_limiter, interactive_pool
from sites.crawler_utils import select_mp4_source
from sites.manifest import site_key_from_url

FetchJsonFn = Callable[[str, Dict[str, str]], Awaitable[Any]]

_MEDIA_DEF_KEY_RE = re.compile(r'(?:\\?"|)?mediaDefinition(?:\\?"|)?\s*[:=]\s*\[')


def _extract_balanced_json_array(text: str, start_bracket_idx: int) -> Optional[str]:
    """Return the balanced `[...]` JSON slice starting at start_bracket_idx."""
    depth = 0
    in_string = False
    escaped = False
    for idx in range(start_bracket_idx, len(text)):
        ch = text[idx]
        if in_string:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_string = False
            continue
        if ch == '"':
            in_string = True
        elif ch == "[":
            depth += 1
        elif ch == "]":
            depth -= 1
            if depth == 0:
                return text[start_bracket_idx : idx + 1]
    return None


def _parse_json_array_candidate(raw_slice: str) -> Optional[List[Dict[str, Any]]]:
    for candidate in (
        raw_slice,
        raw_slice.replace('\\"', '"').replace("\\/", "/"),
    ):
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)]
        except Exception:
            continue
    return None


def extract_media_definitions(html_text: str) -> List[Dict[str, Any]]:
    """Extract mediaDefinition JSON entries from an Aylo (RedTube/YouPorn) watch page."""
    if not html_text:
        return []
    results: List[Dict[str, Any]] = []
    for match in _MEDIA_DEF_KEY_RE.finditer(html_text):
        bracket_idx = html_text.find("[", match.start())
        if bracket_idx == -1:
            continue
        raw_slice = _extract_balanced_json_array(html_text, bracket_idx)
        if not raw_slice:
            continue
        parsed = _parse_json_array_candidate(raw_slice)
        if parsed:
            results.extend(parsed)
    return results


def parse_quality_height(quality: Any) -> int:
    """Parse a quality field (e.g. '1080', '720p', 480, '4k') into integer pixel height."""
    if isinstance(quality, (int, float)):
        return int(quality)
    raw = str(quality or "").strip().lower()
    if not raw:
        return 0
    if raw == "4k":
        return 2160
    if raw == "2k":
        return 1440
    m = re.search(r"(\d{3,4})", raw)
    return int(m.group(1)) if m else 0


def _is_secondary_endpoint(item: Dict[str, Any], resolved_url: str) -> bool:
    if bool(item.get("remote")):
        return True
    if isinstance(item.get("quality"), list):
        return True
    path_lower = urlsplit(resolved_url).path.lower()
    if any(path_lower.endswith(ext) for ext in (".m3u8", ".mp4", ".webm")):
        return False
    return "/media/" in path_lower or "media_definition" in path_lower or path_lower.endswith(".json")


def normalize_media_items(
    items: List[Dict[str, Any]],
    base_url: str = "",
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Normalize mediaDefinition items into (hls_sources, mp4_sources)."""
    hls_sources: List[Dict[str, Any]] = []
    mp4_sources: List[Dict[str, Any]] = []
    seen_hls = set()
    seen_mp4 = set()

    for item in items:
        if not isinstance(item, dict):
            continue
        raw_url = str(item.get("videoUrl") or item.get("url") or "").strip().replace("\\/", "/")
        if not raw_url:
            continue
        full_url = urljoin(base_url, raw_url) if base_url else raw_url
        if not full_url.startswith(("http://", "https://")):
            continue

        fmt = str(item.get("format") or "").strip().lower()
        path_lower = urlsplit(full_url).path.lower()
        if not fmt:
            if ".m3u8" in path_lower:
                fmt = "hls"
            elif ".mp4" in path_lower:
                fmt = "mp4"

        height = parse_quality_height(item.get("quality"))
        label = str(item.get("quality") or (f"{height}p" if height else "")).strip()
        entry = {
            "url": full_url,
            "height": height,
            "label": label,
            "format": fmt,
            "default": bool(item.get("defaultQuality")),
        }

        if fmt == "hls" or ".m3u8" in path_lower:
            if full_url not in seen_hls:
                seen_hls.add(full_url)
                hls_sources.append(entry)
        elif fmt == "mp4" or ".mp4" in path_lower:
            if full_url not in seen_mp4:
                seen_mp4.add(full_url)
                mp4_sources.append(entry)

    return hls_sources, mp4_sources


async def _default_fetch_json(url: str, headers: Dict[str, str]) -> Any:
    site_key = site_key_from_url(url)
    async with host_limiter.acquire(url, site_key=site_key):
        resp = await interactive_pool.get(url, headers=headers, timeout=15.0)
    status = getattr(resp, "status_code", 0)
    if status >= 400:
        raise RuntimeError(f"HTTP {status} fetching Aylo media JSON {url}")
    return resp.json()


def select_hls_source(
    hls_sources: List[Dict[str, Any]],
    resolution_pref: str = "best",
) -> Optional[Dict[str, Any]]:
    """Pick the best HLS candidate (prefers master playlist or matches resolution_pref)."""
    if not hls_sources:
        return None
    if len(hls_sources) == 1:
        return hls_sources[0]
    heighted = [s for s in hls_sources if int(s.get("height") or 0) > 0]
    if heighted and len(heighted) == len(hls_sources):
        return select_mp4_source(hls_sources, resolution_pref)
    defaults = [s for s in hls_sources if s.get("default")]
    if defaults:
        return defaults[0]
    return select_mp4_source(hls_sources, resolution_pref) or hls_sources[0]


async def resolve_aylo_media(
    html_text: str,
    page_url: str,
    *,
    resolution_pref: str = "best",
    headers: Optional[Dict[str, str]] = None,
    fetch_json_fn: Optional[FetchJsonFn] = None,
) -> Dict[str, Any]:
    """Parse watch-page mediaDefinition blocks, follow secondary JSON URLs, and select stream."""
    raw_defs = extract_media_definitions(html_text)
    if not raw_defs:
        raise ValueError(f"No mediaDefinition block found on {page_url}")

    req_headers: Dict[str, str] = {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "application/json, text/plain, */*",
        "Referer": page_url,
    }
    if headers:
        req_headers.update(headers)

    fetcher = fetch_json_fn or _default_fetch_json
    expanded_items: List[Dict[str, Any]] = []

    for item in raw_defs:
        raw_url = str(item.get("videoUrl") or item.get("url") or "").strip().replace("\\/", "/")
        if not raw_url:
            continue
        full_url = urljoin(page_url, raw_url)
        if _is_secondary_endpoint(item, full_url):
            try:
                payload = await fetcher(full_url, req_headers)
                if isinstance(payload, list):
                    expanded_items.extend(x for x in payload if isinstance(x, dict))
                    continue
                if isinstance(payload, dict):
                    nested = payload.get("mediaDefinition") or payload.get("sources") or payload.get("items")
                    if isinstance(nested, list):
                        expanded_items.extend(x for x in nested if isinstance(x, dict))
                        continue
                    if payload.get("videoUrl") or payload.get("url"):
                        expanded_items.append(payload)
                        continue
            except Exception:
                pass
        expanded_items.append(item)

    hls_sources, mp4_sources = normalize_media_items(expanded_items, base_url=page_url)
    best_hls = select_hls_source(hls_sources, resolution_pref)
    best_mp4 = select_mp4_source(mp4_sources, resolution_pref)

    return {
        "hls_sources": hls_sources,
        "mp4_sources": mp4_sources,
        "m3u8_url": best_hls["url"] if best_hls else None,
        "direct_url": best_mp4["url"] if best_mp4 else None,
    }
