import html
from typing import Any, Dict, List
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    extract_video_code,
    fetch_with_mirrors,
)

SITE_KEY = "pigav"
SITE_NAME = "PigAV"
ROOT_URL = "https://pigav.com"
PAGE_SIZE = 24

CATEGORIES: List[Dict[str, str]] = [
    {"name": "Hot", "url": f"{ROOT_URL}/api/v1/videos?sort=-hot"},
    {"name": "Latest", "url": f"{ROOT_URL}/api/v1/videos?sort=-publishedAt"},
    {"name": "Trending", "url": f"{ROOT_URL}/api/v1/videos?sort=-trending"},
    {"name": "Most Viewed", "url": f"{ROOT_URL}/api/v1/videos?sort=-views"},
    {"name": "Japan & Korea", "url": f"{ROOT_URL}/api/v1/videos?categoryOneOf=20&sort=-publishedAt"},
    {"name": "Uncensored", "url": f"{ROOT_URL}/api/v1/videos?categoryOneOf=26&sort=-publishedAt"},
    {"name": "Asia", "url": f"{ROOT_URL}/api/v1/videos?categoryOneOf=21&sort=-publishedAt"},
    {"name": "Amateur", "url": f"{ROOT_URL}/api/v1/videos?categoryOneOf=22&sort=-publishedAt"},
]


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def format_duration(seconds: Any) -> str:
    """Format integer/numeric seconds into 'MM:SS' or 'H:MM:SS' string."""
    try:
        total = int(float(seconds))
    except (TypeError, ValueError):
        return ""
    if total <= 0:
        return ""
    hours, rem = divmod(total, 3600)
    mins, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def parse_pigav_json(payload: Any) -> List[Dict[str, Any]]:
    """Parse PeerTube /api/v1/videos or /api/v1/search/videos JSON into VideoCards."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("data")
    if not isinstance(rows, list):
        return []

    videos: List[Dict[str, Any]] = []
    seen = set()
    for item in rows:
        if not isinstance(item, dict):
            continue
        short_uuid = str(item.get("shortUUID") or "").strip()
        uuid_val = str(item.get("uuid") or "").strip()
        if short_uuid:
            video_url = f"{ROOT_URL}/w/{short_uuid}"
        elif uuid_val:
            video_url = f"{ROOT_URL}/videos/watch/{uuid_val}"
        else:
            raw_url = str(item.get("url") or "").strip()
            if not raw_url:
                continue
            video_url = urljoin(ROOT_URL, raw_url)

        if video_url in seen:
            continue
        seen.add(video_url)

        title = _clean_text(item.get("name") or "")
        if not title:
            continue

        raw_thumb = str(item.get("thumbnailPath") or item.get("previewPath") or "").strip()
        thumbnail = urljoin(ROOT_URL, raw_thumb) if raw_thumb else ""
        channel = item.get("channel") if isinstance(item.get("channel"), dict) else {}
        account = item.get("account") if isinstance(item.get("account"), dict) else {}
        author = _clean_text(
            channel.get("displayName")
            or channel.get("name")
            or account.get("displayName")
            or account.get("name")
            or ""
        )
        views_raw = item.get("views")
        views = str(views_raw) if isinstance(views_raw, (int, float)) and views_raw >= 0 else ""

        card: Dict[str, Any] = {
            "url": video_url,
            "site_name": SITE_NAME,
            "code": extract_video_code(title),
            "title": title,
            "thumbnail": thumbnail,
            "duration": format_duration(item.get("duration")),
        }
        if author:
            card["author"] = author
        if views:
            card["views"] = views
        videos.append(card)
    return videos


def page_url(base_url: str, page: int) -> str:
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or CATEGORIES[0]["url"]))
    pairs = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if k not in ("start", "count")
    ]
    pairs.append(("count", str(PAGE_SIZE)))
    pairs.append(("start", str((p - 1) * PAGE_SIZE)))
    return urlunsplit((parsed.scheme or "https", parsed.netloc or "pigav.com", parsed.path, urlencode(pairs), ""))


def search_url(query: str) -> str:
    q = str(query or "").strip()
    return f"{ROOT_URL}/api/v1/search/videos?{urlencode({'search': q, 'sort': '-match'})}"


async def fetch_page(url: str) -> List[Dict[str, Any]]:
    def _validate(resp: Any) -> bool:
        if getattr(resp, "status_code", 0) != 200:
            return False
        try:
            data = resp.json()
            return isinstance(data, dict) and isinstance(data.get("data"), list)
        except Exception:
            return False

    try:
        resp, _host, reason = await fetch_with_mirrors(
            url,
            SITE_KEY,
            _validate,
            timeout=15.0,
            headers_factory=lambda h: {
                "Referer": f"https://{h}/",
                "Accept": "application/json, text/plain, */*",
            },
        )
    except CfChallengeRequiredError:
        raise
    if reason == "blocked":
        raise MirrorsBlockedError(url)
    if reason != "ok" or resp is None:
        return []
    return parse_pigav_json(resp.json())


async def search(query: str, page: int = 1) -> List[Dict[str, Any]]:
    return await fetch_page(page_url(search_url(query), page))
