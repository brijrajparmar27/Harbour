import html
import os
import re
from typing import Any, Dict, List, Optional, Set, Tuple, Union
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    fetch_with_mirrors,
    is_cf_interstitial,
    sanitize_filename,
)

SITE_KEY = "indiansexstories3_albums"
HTTP_SITE_KEY = "indiansexstories3"
SITE_NAME = "IndianSexStories3 Photos"
ROOT_URL = "https://www.indiansexstories3.com"
DEFAULT_FEED_URL = f"{ROOT_URL}/category/indian-sex-photos/"

_ALBUM_URL_RE = re.compile(
    r"^https?://(?:www\.)?indiansexstories3\.com/indian-sex-photos/([^/?#]+)(?:[/?#].*)?$",
    re.I,
)
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp"}
_WP_DIM_RE = re.compile(r"-\d+x\d+(?=\.[A-Za-z0-9]+(?:\?.*)?$)")


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def is_iss3_album_url(url: str) -> bool:
    return bool(_ALBUM_URL_RE.match(str(url or "").strip()))


def canonical_album_url(url: str) -> str:
    raw = str(url or "").strip()
    m = _ALBUM_URL_RE.match(raw)
    if m:
        return f"{ROOT_URL}/indian-sex-photos/{m.group(1)}/"
    return raw


def build_browse_url(base_url: str = "", page: int = 1) -> str:
    raw = (base_url or "").strip() or DEFAULT_FEED_URL
    if not raw.startswith(("http://", "https://")):
        raw = urljoin(ROOT_URL, raw)
    parsed = urlsplit(raw)
    if "indiansexstories3.com" not in (parsed.netloc or "").lower():
        raise KeyError(f"Unsupported IndianSexStories3 URL: {base_url}")

    path = parsed.path or "/category/indian-sex-photos/"
    parts = [seg for seg in path.split("/") if seg]
    if len(parts) >= 2 and parts[-2] == "page" and parts[-1].isdigit():
        parts = parts[:-2]
    p = max(1, int(page))
    if p > 1:
        parts.extend(["page", str(p)])
    new_path = "/" + "/".join(parts) + "/"
    return urlunsplit((
        parsed.scheme or "https",
        parsed.netloc or "www.indiansexstories3.com",
        new_path,
        parsed.query,
        "",
    ))


def build_search_url(query: str, page: int = 1) -> str:
    q = (query or "").strip()
    p = max(1, int(page))
    if p > 1:
        return f"{ROOT_URL}/category/indian-sex-photos/page/{p}/?s={quote(q)}"
    return f"{ROOT_URL}/category/indian-sex-photos/?s={quote(q)}"


def _pick_srcset_largest(srcset: str) -> str:
    best_url = ""
    best_w = -1
    for part in (srcset or "").split(","):
        tokens = part.strip().split()
        if not tokens:
            continue
        candidate = tokens[0].strip()
        if not candidate or candidate.startswith("data:"):
            continue
        width = 0
        if len(tokens) > 1 and tokens[1].lower().endswith("w"):
            try:
                width = int(tokens[1][:-1])
            except ValueError:
                width = 0
        if width > best_w or not best_url:
            best_w = width
            best_url = candidate
    return best_url


def _extract_image_url(img_el: Any, base_url: str) -> str:
    raw = ""
    for attr in ("data-src", "data-lazy-src", "data-original", "src"):
        val = (img_el.get(attr) or "").strip()
        if val and not val.startswith("data:"):
            raw = val
            break

    srcset = (img_el.get("srcset") or img_el.get("data-srcset") or "").strip()
    if srcset:
        largest = _pick_srcset_largest(srcset)
        if largest and (not raw or _WP_DIM_RE.search(raw)):
            raw = largest

    if not raw or raw.startswith("data:"):
        return ""
    return urljoin(base_url, raw)


def _make_unique_filename(media_url: str, idx: int, used_lower: Set[str]) -> str:
    path_name = os.path.basename(urlsplit(media_url).path.rstrip("/"))
    stem, ext = os.path.splitext(path_name)
    ext = ext.lower() if ext.lower() in _IMAGE_EXTS else ".jpg"
    clean_stem = sanitize_filename(stem) if stem else f"image_{idx + 1:03d}"
    if not clean_stem or clean_stem == "download":
        clean_stem = f"image_{idx + 1:03d}"

    candidate = f"{clean_stem[:100]}{ext}"
    if candidate.lower() not in used_lower:
        used_lower.add(candidate.lower())
        return candidate

    n = 2
    while True:
        numbered = f"{clean_stem[:90]}_{n}{ext}"
        if numbered.lower() not in used_lower:
            used_lower.add(numbered.lower())
            return numbered
        n += 1


def parse_feed_html(
    html_content: Union[bytes, str],
    page_url: str,
    page: int = 1,
) -> Dict[str, Any]:
    """Parse Elementor photo gallery archive/search HTML into album cards."""
    soup = BeautifulSoup(html_content, "lxml")
    items: List[Dict[str, Any]] = []
    seen_urls: Set[str] = set()

    for card in soup.select("article.elementor-post"):
        link_el = card.select_one("a[href*='/indian-sex-photos/']")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        abs_url = urljoin(ROOT_URL, raw_href)
        if not is_iss3_album_url(abs_url):
            continue
        album_url = canonical_album_url(abs_url)
        if album_url in seen_urls:
            continue
        seen_urls.add(album_url)

        title_el = card.select_one(".elementor-post__title a, h3 a, h2 a")
        img_el = card.select_one("img")

        title = _clean_text(title_el.get_text(" ", strip=True) if title_el else "")
        if not title and img_el is not None:
            title = _clean_text(img_el.get("alt") or "")
        if not title:
            title = _clean_text(link_el.get_text(" ", strip=True))
        slug = album_url.rstrip("/").rsplit("/", 1)[-1]
        if not title:
            title = slug

        thumbnail = _extract_image_url(img_el, ROOT_URL) if img_el is not None else ""

        items.append({
            "id": slug,
            "url": album_url,
            "title": title,
            "thumbnail": thumbnail,
            "author": "",
            "video_count": 0,
            "image_count": 0,
        })

    has_more = bool(soup.select_one(".elementor-pagination a.next"))
    return {
        "url": page_url,
        "page": max(1, int(page)),
        "items": items,
        "has_more": has_more,
    }


def extract_page_links(html_content: Union[bytes, str], album_url: str) -> List[str]:
    """Extract WordPress .page-links pagination URLs from an album post if present."""
    canonical = canonical_album_url(album_url)
    soup = BeautifulSoup(html_content, "lxml")
    container = soup.select_one(".story-content") or soup
    urls: List[str] = []
    seen: Set[str] = {canonical}
    for a in container.select(".page-links a[href]"):
        href = (a.get("href") or "").strip()
        if not href:
            continue
        abs_url = urljoin(canonical, href)
        if not is_iss3_album_url(abs_url):
            continue
        if abs_url not in seen:
            seen.add(abs_url)
            urls.append(abs_url)
    return urls


def parse_album_html(
    html_content: Union[bytes, str],
    album_url: str,
    extra_pages: Optional[List[Union[bytes, str]]] = None,
) -> Dict[str, Any]:
    """Parse an IndianSexStories3 photo gallery post into an EromeAlbum-compatible payload."""
    canonical = canonical_album_url(album_url)
    soup = BeautifulSoup(html_content, "lxml")

    h1 = soup.find("h1")
    raw_title = h1.get_text(" ", strip=True) if h1 else ""
    if not raw_title:
        og_title = soup.find("meta", attrs={"property": "og:title"})
        raw_title = og_title.get("content", "") if og_title else ""
    if not raw_title:
        raw_title = canonical.rstrip("/").rsplit("/", 1)[-1]
    title = _clean_text(raw_title) or "Photo Album"

    og_image = soup.find("meta", attrs={"property": "og:image"})
    raw_cover = (og_image.get("content") or "").strip() if og_image else ""
    cover = urljoin(canonical, raw_cover) if raw_cover else ""

    items: List[Dict[str, Any]] = []
    seen_urls: Set[str] = set()
    used_filenames: Set[str] = set()

    pages: List[BeautifulSoup] = [soup]
    for extra in extra_pages or []:
        pages.append(BeautifulSoup(extra, "lxml"))

    for page_soup in pages:
        container = (
            page_soup.select_one(".story-content")
            or page_soup.select_one(".elementor-widget-theme-post-content")
            or page_soup.select_one(".entry-content")
        )
        if container is None:
            continue
        for img_el in container.select("img"):
            media_url = _extract_image_url(img_el, canonical)
            if not media_url.startswith(("http://", "https://")):
                continue
            if "/wp-content/uploads/" not in media_url:
                continue
            ext = os.path.splitext(urlsplit(media_url).path)[1].lower()
            if ext and ext not in _IMAGE_EXTS:
                continue
            if media_url in seen_urls:
                continue
            seen_urls.add(media_url)

            idx = len(items)
            filename = _make_unique_filename(media_url, idx, used_filenames)
            items.append({
                "id": f"item:{idx}",
                "kind": "image",
                "url": media_url,
                "thumbnail": media_url,
                "filename": filename,
                "ext": os.path.splitext(filename)[1].lower(),
                "referer": canonical,
            })

    if not cover and items:
        cover = items[0]["thumbnail"]

    return {
        "site_key": SITE_KEY,
        "site_name": SITE_NAME,
        "url": canonical,
        "title": title,
        "sub_dir": sanitize_filename(title)[:100],
        "author": "",
        "cover": cover,
        "items": items,
        "video_count": 0,
        "image_count": len(items),
    }


async def _fetch_html(url: str) -> Tuple[bytes, str]:
    async def _validate(resp: Any) -> bool:
        return getattr(resp, "status_code", 0) == 200 and not is_cf_interstitial(resp)

    try:
        resp, host, reason = await fetch_with_mirrors(
            url,
            HTTP_SITE_KEY,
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
        raise RuntimeError(f"Failed to fetch {url} ({reason})")
    final_url = str(getattr(resp, "url", "") or "") or (f"https://{host}" if host else url)
    return resp.content, final_url


async def browse_feed(url: str = "", page: int = 1) -> Dict[str, Any]:
    """Fetch and parse an IndianSexStories3 photo gallery archive page."""
    p = max(1, int(page))
    target = build_browse_url(url, p)
    content, final_url = await _fetch_html(target)
    return await run_cpu(parse_feed_html, content, final_url, p)


async def search_albums(query: str, page: int = 1) -> Dict[str, Any]:
    """Search IndianSexStories3 photo galleries scoped to /category/indian-sex-photos/."""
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
    content, final_url = await _fetch_html(target)
    result = await run_cpu(parse_feed_html, content, final_url, p)
    result["query"] = q
    return result


async def fetch_album(url: str) -> Dict[str, Any]:
    """Fetch and parse an IndianSexStories3 photo gallery post."""
    target = canonical_album_url(url)
    if not is_iss3_album_url(target):
        raise KeyError(f"Unsupported IndianSexStories3 album URL: {url}")
    content, _ = await _fetch_html(target)
    extra_urls = await run_cpu(extract_page_links, content, target)
    extra_pages: List[bytes] = []
    for extra_url in extra_urls:
        try:
            extra_bytes, _ = await _fetch_html(extra_url)
            extra_pages.append(extra_bytes)
        except Exception:
            break
    return await run_cpu(parse_album_html, content, target, extra_pages)
