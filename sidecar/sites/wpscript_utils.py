import html
import json
import re
from typing import Any, Dict, List, Optional, Union
from urllib.parse import urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

_MP4_URL_RE = re.compile(r"""https?://[^\s'"\\<>]+\.mp4(?:[^\s'"\\<>]*)?""", re.IGNORECASE)
_NO_RESULT_MARKERS = (
    "nothing matched your search terms",
    "no videos found",
)


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def wpscript_page_url(base_url: str, page: int) -> str:
    """Build WP-Script paginated URL (`/page/{n}/` or `/page/{n}/?s={q}`)."""
    p = max(1, int(page))
    parsed = urlsplit(str(base_url or ""))
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc
    path = parsed.path or "/"

    parts = [seg for seg in path.split("/") if seg]
    if len(parts) >= 2 and parts[-2].lower() == "page" and parts[-1].isdigit():
        parts = parts[:-2]
    if p > 1:
        parts.extend(["page", str(p)])
    new_path = "/" + "/".join(parts) + ("/" if parts else "")
    return urlunsplit((scheme, netloc, new_path, parsed.query, ""))


def is_valid_wpscript_page(content: Union[bytes, str]) -> bool:
    """Return True when HTML contains a WP-Script video grid or explicit empty-search state."""
    soup = BeautifulSoup(content, "lxml")
    if soup.select_one("div.videos-list, .no-results") is not None:
        return True
    archive = soup.select_one("div.archive-content")
    if archive is not None:
        text = archive.get_text(" ", strip=True).lower()
        return any(marker in text for marker in _NO_RESULT_MARKERS)
    return False


def extract_wpscript_videos(
    html_content: Union[bytes, str],
    *,
    site_name: str,
    base_url: str,
) -> List[Dict[str, Any]]:
    """Extract normalized VideoCard dicts from WP-Script `div.videos-list article` grids."""
    soup = BeautifulSoup(html_content, "lxml")

    if soup.select_one(".no-results") is not None:
        return []
    archive = soup.select_one("div.archive-content")
    if archive is not None:
        archive_text = archive.get_text(" ", strip=True).lower()
        if any(marker in archive_text for marker in _NO_RESULT_MARKERS):
            return []

    articles = soup.select("div.videos-list article")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for article in articles:
        link_el = article.select_one("header.entry-header a[href], a.thumb[href], a[href]")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue
        video_url = urljoin(base_url, raw_href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = article.select_one("header.entry-header a, .entry-title, span.title, .title")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or link_el.get("title")
            or link_el.get_text(" ", strip=True)
        )
        if not title:
            img_for_alt = article.select_one("img")
            title = _clean_text(img_for_alt.get("alt") or "") if img_for_alt else ""
        if not title:
            continue

        img_el = article.select_one("img")
        thumb = ""
        if img_el is not None:
            for attr in ("data-src", "data-original", "data-lazy-src", "data-webp", "src"):
                val = (img_el.get(attr) or "").strip()
                if val and not val.startswith("data:"):
                    thumb = urljoin(base_url, val)
                    break

        dur_el = article.select_one(".duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        views_el = article.select_one(".views")
        views = _clean_text(views_el.get_text(" ", strip=True)) if views_el else ""

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": site_name,
            "title": title,
            "thumbnail": thumb,
            "duration": duration,
        }
        if views:
            item["views"] = views
        videos.append(item)

    return videos


def extract_videojs_or_jsonld_mp4(html_text: str, base_url: str = "", _depth: int = 0) -> Optional[str]:
    """Extract a direct `.mp4` URL from `<video>/<source>`, JSON-LD `contentUrl`, inline `<script>`, or `<iframe srcdoc>`."""
    if not html_text:
        return None
    soup = BeautifulSoup(html_text, "lxml")

    for el in soup.select(
        "video source[src], video source[data-src], source[src], source[data-src], video[src], video[data-src]"
    ):
        raw = (el.get("src") or el.get("data-src") or "").strip()
        if not raw or raw.startswith("data:"):
            continue
        mime = (el.get("type") or "").lower()
        if ".mp4" in raw.lower() or "mp4" in mime:
            return urljoin(base_url, raw) if base_url else raw

    for script in soup.select('script[type="application/ld+json"]'):
        raw = script.string or script.get_text() or ""
        if not raw.strip():
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        objs = data if isinstance(data, list) else [data]
        for obj in objs:
            if not isinstance(obj, dict):
                continue
            candidates = [obj]
            if isinstance(obj.get("@graph"), list):
                candidates.extend(x for x in obj["@graph"] if isinstance(x, dict))
            for item in candidates:
                cu = str(item.get("contentUrl") or "").strip()
                if cu and ".mp4" in cu.lower():
                    return urljoin(base_url, cu) if base_url else cu

    for script in soup.find_all("script"):
        if (script.get("type") or "").lower() == "application/ld+json":
            continue
        raw = script.string or script.get_text() or ""
        if ".mp4" not in raw.lower():
            continue
        normalized = raw.replace("\\/", "/")
        m = _MP4_URL_RE.search(normalized)
        if m:
            return m.group(0)

    if _depth < 2:
        for iframe in soup.select("iframe[srcdoc]"):
            srcdoc = iframe.get("srcdoc") or ""
            if srcdoc.strip():
                found = extract_videojs_or_jsonld_mp4(srcdoc, base_url=base_url, _depth=_depth + 1)
                if found:
                    return found

    return None
