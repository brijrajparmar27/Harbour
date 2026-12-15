import html
import os
import re
from typing import Any, Dict, List, Optional, Set, Tuple, Union
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup
import certifi
from curl_cffi.requests import AsyncSession

from cpu_pool import run_cpu
from http_pools import DEFAULT_USER_AGENT, runtime_config
from sites.crawler_utils import (
    CfChallengeRequiredError,
    is_cf_interstitial,
    sanitize_filename,
)

SITE_KEY = "erome"
SITE_NAME = "Erome"
ROOT_URL = "https://www.erome.com"

EROME_CATEGORIES: List[Dict[str, str]] = [
    {"name": "Explore", "url": f"{ROOT_URL}/explore"},
    {"name": "New", "url": f"{ROOT_URL}/explore/new"},
]

_ALBUM_URL_RE = re.compile(
    r"^https?://(?:www\.)?erome\.com/a/([A-Za-z0-9_-]+)(?:[/?#].*)?$",
    re.I,
)
_ALBUM_PATH_RE = re.compile(r"(?:https?://(?:www\.)?erome\.com)?/a/([A-Za-z0-9_-]+)", re.I)
_PROFILE_URL_RE = re.compile(
    r"^https?://(?:www\.)?erome\.com/(?!a/|explore(?:/|$)|search(?:/|\?|$)|assets/|static/)([A-Za-z0-9._-]+)(?:[/?#].*)?$",
    re.I,
)
_VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp"}


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _parse_count(text: str) -> int:
    m = re.search(r"\d+", str(text or ""))
    return int(m.group(0)) if m else 0


def is_erome_album_url(url: str) -> bool:
    return bool(_ALBUM_URL_RE.match(str(url or "").strip()))


def is_erome_profile_url(url: str) -> bool:
    return bool(_PROFILE_URL_RE.match(str(url or "").strip()))


def canonical_album_url(url: str) -> str:
    raw = str(url or "").strip()
    m = _ALBUM_URL_RE.match(raw)
    if m:
        return f"{ROOT_URL}/a/{m.group(1)}"
    m_path = _ALBUM_PATH_RE.search(raw)
    if m_path:
        return f"{ROOT_URL}/a/{m_path.group(1)}"
    return raw


def _is_erome_interstitial(resp: Any) -> bool:
    if is_cf_interstitial(resp):
        return True
    content = getattr(resp, "content", b"") or b""
    head = content[:2000].lower()
    return b"<title>please wait a few moments</title>" in head


class _EromeHtmlPool:
    """Dedicated plain-TLS AsyncSession for www.erome.com HTML pages (avoids Chrome-JA3 resets)."""

    def __init__(self) -> None:
        self._session: Optional[AsyncSession] = None
        self._proxy_snapshot: Dict[str, str] = {}

    async def get(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 15.0,
    ) -> Any:
        current_proxy = dict(runtime_config.proxy)
        if self._session is not None and current_proxy != self._proxy_snapshot:
            old = self._session
            self._session = None
            try:
                await old.close()
            except Exception:
                pass

        if self._session is None:
            self._proxy_snapshot = current_proxy
            self._session = AsyncSession(
                max_clients=16,
                timeout=15,
                verify=certifi.where(),
            )

        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": True,
            **runtime_config.get_proxy_kwargs(),
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        return await self._session.get(url, **kwargs)

    async def close(self) -> None:
        if self._session is not None:
            old = self._session
            self._session = None
            try:
                await old.close()
            except Exception:
                pass


_erome_html_pool = _EromeHtmlPool()


async def _fetch_erome_html(target: str) -> bytes:
    parsed = urlsplit(target)
    host = parsed.netloc or "www.erome.com"
    if "erome.com" not in host.lower():
        raise KeyError(f"Unsupported Erome host: {host}")

    headers: Dict[str, str] = {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": f"{ROOT_URL}/",
    }
    cookies: Optional[Dict[str, str]] = None
    ov = runtime_config.get_cf_override(SITE_KEY, host)
    if ov:
        if ov.get("user_agent"):
            headers["User-Agent"] = ov["user_agent"]
        cookies = ov.get("cookies") or None

    try:
        resp = await _erome_html_pool.get(
            target,
            headers=headers,
            cookies=cookies,
            timeout=15.0,
        )
    except Exception as exc:
        msg = str(exc)
        low = msg.lower()
        if "timed out" in low or "timeout" in low or "connect" in low or "resolve" in low:
            raise RuntimeError(
                "Connection to www.erome.com timed out or was blocked. "
                "If Erome is blocked on your network, enable a VPN or set a Custom/System Proxy in Settings."
            ) from exc
        raise RuntimeError(f"Failed to fetch Erome page: {msg}") from exc

    if _is_erome_interstitial(resp):
        raise CfChallengeRequiredError(host, target)

    status = getattr(resp, "status_code", 0)
    if status >= 400:
        raise RuntimeError(f"Erome returned HTTP {status} for {target}")

    return getattr(resp, "content", b"") or b""


def _classify_media_url(media_url: str, fallback_kind: str) -> Tuple[str, str]:
    path = urlsplit(media_url).path
    ext = os.path.splitext(path)[1].lower()
    if ext in _VIDEO_EXTS:
        return "video", ext
    if ext in _IMAGE_EXTS:
        return "image", ext
    if fallback_kind == "video":
        return "video", ext or ".mp4"
    return "image", ext or ".jpg"


def _make_unique_filename(
    media_url: str,
    kind: str,
    ext: str,
    index: int,
    used_lower: Set[str],
) -> str:
    path = urlsplit(media_url).path.rstrip("/")
    raw_name = path.rsplit("/", 1)[-1] if "/" in path else ""
    stem, parsed_ext = os.path.splitext(raw_name)
    final_ext = (parsed_ext or ext or (".mp4" if kind == "video" else ".jpg")).lower()
    if not final_ext.startswith("."):
        final_ext = "." + final_ext

    safe_stem = sanitize_filename(stem) if stem else f"media_{index + 1}"
    if safe_stem == "video" and not stem:
        safe_stem = f"media_{index + 1}"

    if len(safe_stem.encode("utf-8")) > 140:
        safe_stem = safe_stem[:100].rstrip() or f"media_{index + 1}"

    candidate = f"{safe_stem}{final_ext}"
    if candidate.lower() not in used_lower:
        used_lower.add(candidate.lower())
        return candidate

    suffix_num = 2
    while True:
        numbered = f"{safe_stem}_{suffix_num}{final_ext}"
        if numbered.lower() not in used_lower:
            used_lower.add(numbered.lower())
            return numbered
        suffix_num += 1


def parse_album_html(html_content: Union[bytes, str], album_url: str) -> Dict[str, Any]:
    """Parse an Erome album HTML page into ordered video/image playlist items."""
    canonical = canonical_album_url(album_url)
    soup = BeautifulSoup(html_content, "lxml")

    og_title = soup.find("meta", attrs={"property": "og:title"})
    raw_title = og_title.get("content", "") if og_title else ""
    if not raw_title:
        h1 = soup.find("h1")
        raw_title = h1.get_text(" ", strip=True) if h1 else ""
    if not raw_title:
        m = _ALBUM_URL_RE.match(canonical)
        raw_title = f"Erome Album {m.group(1)}" if m else "Erome Album"
    title = _clean_text(raw_title) or "Erome Album"

    og_image = soup.find("meta", attrs={"property": "og:image"})
    raw_cover = (og_image.get("content") or "").strip() if og_image else ""
    cover = urljoin(canonical, raw_cover) if raw_cover else ""

    author = ""
    user_el = soup.select_one("#user_name, .user-info a, .album-user")
    if user_el is not None:
        author = _clean_text(user_el.get_text(" ", strip=True))

    items: List[Dict[str, Any]] = []
    seen_urls: Set[str] = set()
    used_filenames: Set[str] = set()

    for el in soup.select("video, div.img[data-src], img.img-front, img.img-back"):
        tag_name = (el.name or "").lower()
        candidates: List[Tuple[str, str, str]] = []

        if tag_name == "video":
            poster_raw = (el.get("poster") or "").strip()
            poster = urljoin(canonical, poster_raw) if poster_raw else ""
            sources = el.find_all("source")
            if sources:
                for src_el in sources:
                    raw = (src_el.get("src") or "").strip()
                    if raw:
                        candidates.append((raw, "video", poster))
            else:
                raw = (el.get("src") or "").strip()
                if raw:
                    candidates.append((raw, "video", poster))
        elif tag_name == "div":
            raw = (el.get("data-src") or "").strip()
            if raw:
                candidates.append((raw, "image", ""))
        else:
            if el.find_parent("div", class_="img", attrs={"data-src": True}) is not None:
                continue
            raw = (el.get("data-src") or el.get("src") or "").strip()
            if raw:
                candidates.append((raw, "image", ""))

        for raw_url, fallback_kind, poster in candidates:
            if not raw_url or raw_url.startswith("data:"):
                continue
            media_url = urljoin(canonical, raw_url)
            if not media_url.startswith(("http://", "https://")):
                continue
            if media_url in seen_urls:
                continue
            seen_urls.add(media_url)

            kind, ext = _classify_media_url(media_url, fallback_kind)
            idx = len(items)
            filename = _make_unique_filename(media_url, kind, ext, idx, used_filenames)
            thumb_url = poster if kind == "video" else media_url

            items.append({
                "id": f"item:{idx}",
                "kind": kind,
                "url": media_url,
                "thumbnail": thumb_url,
                "filename": filename,
                "ext": os.path.splitext(filename)[1].lower(),
                "referer": canonical,
            })

    video_count = sum(1 for it in items if it["kind"] == "video")
    image_count = sum(1 for it in items if it["kind"] == "image")
    if not cover:
        for it in items:
            if it["thumbnail"]:
                cover = it["thumbnail"]
                break

    return {
        "site_key": SITE_KEY,
        "site_name": SITE_NAME,
        "url": canonical,
        "title": title,
        "sub_dir": sanitize_filename(title)[:100],
        "author": author,
        "cover": cover,
        "items": items,
        "video_count": video_count,
        "image_count": image_count,
    }


def parse_feed_html(
    html_content: Union[bytes, str],
    page_url: str,
    page: int = 1,
) -> Dict[str, Any]:
    """Parse an Erome explore, search, or user profile HTML page into album cards."""
    soup = BeautifulSoup(html_content, "lxml")
    items: List[Dict[str, Any]] = []
    seen_urls: Set[str] = set()

    for card in soup.select(".album"):
        link_el = card.select_one("a.album-link[href], a[href*='/a/']")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        abs_url = urljoin(ROOT_URL, raw_href)
        if not is_erome_album_url(abs_url):
            continue
        album_url = canonical_album_url(abs_url)
        if album_url in seen_urls:
            continue
        seen_urls.add(album_url)

        title_el = card.select_one("a.album-title, .album-title")
        img_el = card.select_one("img.album-thumbnail, img")

        title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")
        if not title and img_el is not None:
            title = _clean_text(img_el.get("alt") or "")
        if not title:
            title = _clean_text(link_el.get_text(" ", strip=True))
        if not title:
            title = album_url.rsplit("/", 1)[-1]

        thumbnail = ""
        if img_el is not None:
            for attr in ("data-src", "data-original", "data-lazy-src", "src"):
                val = (img_el.get(attr) or "").strip()
                if val and not val.startswith("data:"):
                    thumbnail = urljoin(ROOT_URL, val)
                    break

        user_el = card.select_one(".album-user, a[href*='/'] .user-name")
        author = _clean_text(user_el.get_text(" ", strip=True) if user_el else "")
        vid_el = card.select_one(".album-videos")
        img_cnt_el = card.select_one(".album-images")

        items.append({
            "id": album_url.rsplit("/", 1)[-1],
            "url": album_url,
            "title": title,
            "thumbnail": thumbnail,
            "author": author,
            "video_count": _parse_count(vid_el.get_text(" ", strip=True) if vid_el else ""),
            "image_count": _parse_count(img_cnt_el.get_text(" ", strip=True) if img_cnt_el else ""),
        })

    if not items:
        for link_el in soup.select("a[href*='/a/']"):
            raw_href = (link_el.get("href") or "").strip()
            abs_url = urljoin(ROOT_URL, raw_href)
            if not is_erome_album_url(abs_url):
                continue
            album_url = canonical_album_url(abs_url)
            if album_url in seen_urls:
                continue
            seen_urls.add(album_url)

            img_el = link_el.find("img")
            thumbnail = ""
            if img_el is not None:
                for attr in ("data-src", "data-original", "data-lazy-src", "src"):
                    val = (img_el.get(attr) or "").strip()
                    if val and not val.startswith("data:"):
                        thumbnail = urljoin(ROOT_URL, val)
                        break

            title = _clean_text(link_el.get_text(" ", strip=True))
            if not title and img_el is not None:
                title = _clean_text(img_el.get("alt") or "")
            if not title:
                title = album_url.rsplit("/", 1)[-1]

            items.append({
                "id": album_url.rsplit("/", 1)[-1],
                "url": album_url,
                "title": title,
                "thumbnail": thumbnail,
                "author": "",
                "video_count": 0,
                "image_count": 0,
            })

    next_page_str = f"page={page + 1}"
    has_next_link = bool(
        soup.select_one("a[rel='next']")
        or any(next_page_str in (a.get("href") or "") for a in soup.select(".pagination a[href]"))
    )
    has_more = has_next_link or len(items) >= 24

    return {
        "url": page_url,
        "page": max(1, int(page)),
        "items": items,
        "has_more": has_more,
    }


def build_browse_url(base_url: str, page: int = 1) -> str:
    raw = (base_url or "").strip() or EROME_CATEGORIES[0]["url"]
    if not raw.startswith(("http://", "https://")):
        if raw.startswith("/"):
            raw = ROOT_URL + raw
        else:
            raw = f"{ROOT_URL}/{raw.lstrip('/')}"
    parsed = urlsplit(raw)
    if "erome.com" not in (parsed.netloc or "").lower():
        raise KeyError(f"Unsupported Erome URL: {base_url}")

    params = dict(parse_qsl(parsed.query))
    if is_erome_profile_url(raw) and "t" not in params:
        params["t"] = "posts"
    p = max(1, int(page))
    if p > 1:
        params["page"] = str(p)
    elif "page" in params and params["page"] == "1":
        params.pop("page", None)

    return urlunsplit((
        parsed.scheme or "https",
        parsed.netloc or "www.erome.com",
        parsed.path or "/explore",
        urlencode(params),
        "",
    ))


def build_search_url(query: str, page: int = 1) -> str:
    q = (query or "").strip()
    params: Dict[str, str] = {"q": q}
    p = max(1, int(page))
    if p > 1:
        params["page"] = str(p)
    return f"{ROOT_URL}/search?{urlencode(params)}"


async def fetch_album(url: str) -> Dict[str, Any]:
    """Fetch and parse an Erome album page into an ordered playlist DTO."""
    target = canonical_album_url(url)
    if not is_erome_album_url(target):
        raise KeyError(f"Unsupported Erome album URL: {url}")
    content = await _fetch_erome_html(target)
    return await run_cpu(parse_album_html, content, target)


async def browse_feed(url: str = "", page: int = 1) -> Dict[str, Any]:
    """Fetch and parse an Erome explore or user profile page."""
    p = max(1, int(page))
    target = build_browse_url(url, p)
    content = await _fetch_erome_html(target)
    return await run_cpu(parse_feed_html, content, target, p)


async def search_albums(query: str, page: int = 1) -> Dict[str, Any]:
    """Search Erome albums by text query."""
    q = (query or "").strip()
    p = max(1, int(page))
    if not q:
        return {
            "url": "",
            "page": p,
            "query": "",
            "items": [],
            "has_more": False,
        }
    target = build_search_url(q, p)
    content = await _fetch_erome_html(target)
    result = await run_cpu(parse_feed_html, content, target, p)
    result["query"] = q
    return result


def infer_mime_type(url: str, content_type: str = "") -> str:
    ct = (content_type or "").split(";", 1)[0].strip().lower()
    if ct:
        return ct
    ext = os.path.splitext(urlsplit(url).path)[1].lower()
    return {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".gif": "image/gif",
        ".avif": "image/avif",
        ".mp4": "video/mp4",
        ".webm": "video/webm",
    }.get(ext, "application/octet-stream")
