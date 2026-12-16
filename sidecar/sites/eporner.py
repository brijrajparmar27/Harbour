import html
from typing import Any, Dict, List
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from curl_cffi import CurlHttpVersion

from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
)

SITE_KEY = "eporner"
SITE_NAME = "Eporner"
ROOT_URL = "https://www.eporner.com"
PAGE_SIZE = 24

CATEGORIES: List[Dict[str, str]] = [
    {
        "name": "Top Weekly",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-weekly&format=json",
    },
    {
        "name": "Top Monthly",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-monthly&format=json",
    },
    {
        "name": "Top Rated",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-rated&format=json",
    },
    {
        "name": "Most Popular",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=most-popular&format=json",
    },
    {
        "name": "Latest",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=latest&format=json",
    },
    {
        "name": "Asian",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=asian&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-weekly&format=json",
    },
    {
        "name": "Japanese",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=japanese&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-weekly&format=json",
    },
    {
        "name": "4K UHD",
        "url": f"{ROOT_URL}/api/v2/video/search/?query=4k&per_page={PAGE_SIZE}&page=1&thumbsize=big&order=top-weekly&format=json",
    },
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def format_duration(seconds: Any, fallback_str: Any = "") -> str:
    """Format Eporner duration strictly as 'MM:SS' or 'H:MM:SS' string."""
    try:
        total = int(float(seconds))
    except (TypeError, ValueError):
        total = 0
    if total > 0:
        hours, rem = divmod(total, 3600)
        mins, secs = divmod(rem, 60)
        if hours > 0:
            return f"{hours}:{mins:02d}:{secs:02d}"
        return f"{mins:02d}:{secs:02d}"

    raw = str(fallback_str or "").strip()
    if raw and ":" in raw:
        parts = [p.strip() for p in raw.split(":")]
        if all(p.isdigit() for p in parts):
            nums = [int(p) for p in parts]
            if len(nums) == 2:
                return f"{nums[0]:02d}:{nums[1]:02d}"
            if len(nums) == 3:
                return f"{nums[0]}:{nums[1]:02d}:{nums[2]:02d}"
    return ""


def parse_eporner_json(payload: Any, base_url: str = ROOT_URL) -> List[Dict[str, Any]]:
    """Normalize Eporner /api/v2/video/search/ JSON payload into VideoCards."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("videos")
    if not isinstance(rows, list):
        return []

    base = base_url or ROOT_URL
    videos: List[Dict[str, Any]] = []
    seen = set()

    for item in rows:
        if not isinstance(item, dict):
            continue
        raw_url = str(item.get("url") or "").strip()
        vid = str(item.get("id") or "").strip()
        if not raw_url:
            if not vid:
                continue
            raw_url = f"/video-{vid}/"
        video_url = urljoin(base, raw_url)
        if video_url in seen:
            continue
        seen.add(video_url)

        title = _clean_text(item.get("title") or "")
        if not title:
            continue

        thumb = ""
        default_thumb = item.get("default_thumb")
        if isinstance(default_thumb, dict):
            thumb = str(default_thumb.get("src") or "").strip()
        if not thumb and isinstance(item.get("thumbs"), list):
            for t in item["thumbs"]:
                if isinstance(t, dict) and t.get("src"):
                    thumb = str(t["src"]).strip()
                    break
        if thumb:
            thumb = urljoin(base, thumb)

        duration = format_duration(item.get("length_sec"), item.get("length_min"))

        views_raw = item.get("views")
        views = str(int(views_raw)) if isinstance(views_raw, (int, float)) and views_raw >= 0 else ""

        date_str = _clean_text(item.get("added") or "")
        raw_keywords = str(item.get("keywords") or "")
        tags = [t.strip() for t in raw_keywords.split(",") if t.strip()][:8]

        card: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": f"EP-{vid}" if vid else "",
            "title": title,
            "thumbnail": thumb,
            "duration": str(duration),
        }
        if views:
            card["views"] = views
        if date_str:
            card["date"] = date_str
        if tags:
            card["tags"] = tags
        videos.append(card)
    return videos


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    qmap: Dict[str, str] = {}
    for k, v in parse_qsl(parsed.query, keep_blank_values=True):
        qmap[k] = v
    qmap.setdefault("query", "")
    qmap.setdefault("order", "top-weekly")
    qmap["per_page"] = str(PAGE_SIZE)
    qmap["page"] = str(p)
    qmap["thumbsize"] = qmap.get("thumbsize") or "big"
    qmap["format"] = "json"
    return urlunsplit(
        (
            parsed.scheme or "https",
            parsed.netloc or "www.eporner.com",
            parsed.path or "/api/v2/video/search/",
            urlencode(qmap),
            "",
        )
    )


def search_url(query: str) -> str:
    q = str(query or "").strip()
    params = {
        "query": q,
        "per_page": PAGE_SIZE,
        "page": 1,
        "thumbsize": "big",
        "order": "most-popular",
        "format": "json",
    }
    return f"{ROOT_URL}/api/v2/video/search/?{urlencode(params)}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        try:
            data = resp.json()
            return isinstance(data, dict) and isinstance(data.get("videos"), list)
        except Exception:
            return False

    try:
        resp, host, reason = await fetch_with_mirrors(
            url,
            SITE_KEY,
            _validate,
            timeout=15.0,
            headers_factory=lambda h: {
                "Referer": f"https://{h}/",
                "Accept": "application/json, text/plain, */*",
            },
            http_version=CurlHttpVersion.V1_1,
        )
    except CfChallengeRequiredError:
        raise
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    base = f"https://{host}" if host else ROOT_URL
    return parse_eporner_json(resp.json(), base_url=base)


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    q = str(query or "").strip()
    if not q:
        return []
    return await fetch_page(page_url(search_url(q), page))
