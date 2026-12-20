import asyncio
import html
import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, quote, urljoin, urlsplit

from bs4 import BeautifulSoup
from curl_cffi import CurlHttpVersion

from cpu_pool import run_cpu
from sites import (
    desitales2,
    eporner,
    forcedcinema,
    fsiblog,
    hanime1,
    hanimetv,
    heavyr,
    hentaimama,
    indiansexstories3,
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
from sites.crawler_utils import (
    CfChallengeRequiredError,
    GeoBlockedError,
    MirrorsBlockedError,
    extract_video_code,
    fetch_with_mirrors,
    is_cf_interstitial,
    normalize_url_host,
    site_key_from_url,
)
from sites.kvs_utils import extract_kvs_list_videos
from sites.manifest import get_manifest
from sites.metadata_fetcher import (
    _clean_tags,
    _norm_list,
    _parse_generic_meta,
    _parse_jable_meta,
    _parse_missav_meta,
    _parse_supjav_meta,
)
from sites.wpscript_utils import extract_wpscript_videos

MAX_SUGGESTED = 24
_CACHE_TTL_SECONDS = 600.0
_CACHE_MAX_ENTRIES = 100

_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_cache_lock = asyncio.Lock()
_inflight: Dict[str, asyncio.Future[Dict[str, Any]]] = {}

_PIGAV_WATCH_RE = re.compile(r"/(?:w|videos/watch)/([a-zA-Z0-9\-_]+)")
_EPORNER_ID_RE = re.compile(r"/(?:video-|hd-porn/)([a-zA-Z0-9]+)")
_HEAVYR_ID_RE = re.compile(r"/video/(\d+)")


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _canonical_video_identity(url: str) -> str:
    """Normalize a watch URL for self-exclusion and deduplication across mirrors."""
    raw = str(url or "").strip()
    if not raw:
        return ""
    parsed = urlsplit(raw)
    path = (parsed.path or "/").rstrip("/").lower() or "/"
    qs = parse_qs(parsed.query)
    for key in ("v", "viewkey", "id"):
        if key in qs and qs[key]:
            return f"{path}?{key}={qs[key][0].strip().lower()}"
    return path


def _finalize_items(
    items: List[Dict[str, Any]],
    current_url: str,
    limit: int = MAX_SUGGESTED,
) -> List[Dict[str, Any]]:
    current_id = _canonical_video_identity(current_url)
    seen = set()
    if current_id:
        seen.add(current_id)

    out: List[Dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        item_url = str(item.get("url") or "").strip()
        title = _clean_text(item.get("title") or "")
        if not item_url or not title:
            continue
        ident = _canonical_video_identity(item_url)
        if not ident or ident in seen:
            continue
        seen.add(ident)
        cleaned = dict(item)
        cleaned["url"] = item_url
        cleaned["title"] = title
        out.append(cleaned)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------------------
# Watch-page HTML parsers (CPU-bound, run via run_cpu)
# ---------------------------------------------------------------------------


def _parse_jable_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    text = content.decode("utf-8", errors="replace")
    meta = _parse_jable_meta(text)
    soup = BeautifulSoup(content, "lxml")

    videos: List[Dict[str, Any]] = []
    seen = set()
    for card in soup.select("div.video-img-box"):
        detail = card.select_one("div.detail")
        link_el = (detail.select_one("h6 a[href], a[href]") if detail else None) or card.select_one("a[href]")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue
        video_url = urljoin(base_url, raw_href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title = _clean_text(link_el.get_text(" ", strip=True) or link_el.get("title") or "")
        if not title:
            continue
        img = card.select_one("img")
        thumb = ""
        if img is not None:
            for attr in ("data-src", "data-original", "src"):
                val = (img.get(attr) or "").strip()
                if val and not val.startswith("data:") and "placeholder" not in val.lower():
                    thumb = urljoin(base_url, val)
                    break
        dur_el = card.select_one("span.label")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""
        videos.append(
            {
                "url": video_url,
                "site_name": "JableTV",
                "code": extract_video_code(title) or extract_video_code(video_url),
                "title": title,
                "thumbnail": thumb,
                "duration": duration,
            }
        )
    return videos, meta


def _parse_missav_watch(
    content: bytes, base_url: str
) -> Tuple[List[Dict[str, Any]], Dict[str, Any], Optional[str]]:
    text = content.decode("utf-8", errors="replace")
    meta = _parse_missav_meta(text)
    videos = missav._parse_missav_html(content, base_url)

    soup = BeautifulSoup(content, "lxml")
    if not meta.get("actress"):
        actresses: List[str] = []
        for a in soup.select('a[href*="/actresses/"]'):
            full = urljoin(base_url, (a.get("href") or "").strip())
            path = urlsplit(full).path.rstrip("/").lower()
            if path.endswith(("/actresses", "/actresses/ranking")):
                continue
            name = _clean_text(a.get_text(" ", strip=True))
            if name and name not in actresses:
                actresses.append(name)
        if actresses:
            meta["actress"] = actresses

    fallback_url: Optional[str] = None
    if not videos:
        for sel in ('a[href*="/actresses/"]', 'a[href*="/genres/"]', 'a[href*="/makers/"]', 'a[href*="/tags/"]'):
            for a in soup.select(sel):
                href = (a.get("href") or "").strip()
                if not href:
                    continue
                full = urljoin(base_url, href)
                path = urlsplit(full).path.rstrip("/").lower()
                if path.endswith(("/actresses", "/actresses/ranking", "/genres", "/makers", "/tags")):
                    continue
                fallback_url = full
                break
            if fallback_url:
                break

    return videos, meta, fallback_url


def _parse_supjav_watch(
    content: bytes, base_url: str
) -> Tuple[List[Dict[str, Any]], Dict[str, Any], Optional[str]]:
    text = content.decode("utf-8", errors="replace")
    meta = _parse_supjav_meta(text)
    videos = supjav._parse_supjav_html(content)

    fallback_url: Optional[str] = None
    if not videos:
        soup = BeautifulSoup(content, "lxml")
        for sel in ('a[href*="/category/cast/"]', 'a[href*="/category/maker/"]', 'a[href*="/tag/"]'):
            a = soup.select_one(sel)
            if a and a.get("href"):
                fallback_url = urljoin(base_url, str(a["href"]).strip())
                break
    return videos, meta, fallback_url


def _parse_hanime1_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    videos = hanime1._parse_hanime1_html(content)
    soup = BeautifulSoup(content, "lxml")
    seen = {v["url"] for v in videos}

    # On Hanime1 watch pages, related cards may omit `.search-videos` on `.home-rows-videos-div`
    for anchor in soup.select('a[href*="/watch?v="]'):
        card = anchor.select_one(".home-rows-videos-div") or anchor
        raw_url = urljoin(base_url, anchor.get("href", ""))
        vid = hanime1._extract_video_id(raw_url)
        if not vid:
            continue
        video_url = f"{hanime1.ROOT_URL}/watch?v={vid}"
        if video_url in seen:
            continue
        title_el = card.select_one(".home-rows-videos-title, .title")
        img = card.select_one("img[src], img[data-src]")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or anchor.get("title", "")
            or (img.get("alt") if img else "")
        )
        if not title:
            continue
        thumb = ""
        if img:
            thumb = urljoin(base_url, img.get("data-src") or img.get("src") or "")
        seen.add(video_url)
        videos.append(
            {
                "url": video_url,
                "site_name": hanime1.SITE_NAME,
                "code": f"H1-{vid}",
                "title": title,
                "thumbnail": thumb,
                "duration": "",
            }
        )

    meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "hanime1")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.single-video-tag a, a[href*="tags%5B%5D="]')])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    author_el = soup.select_one('#video-artist-name, a[href*="/search?query="] .video-artist-name')
    if author_el:
        meta["author"] = _clean_text(author_el.get_text(" ", strip=True))
    return videos, meta


def _parse_hentaimama_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    # 1. Other episodes in the same series
    for ep in soup.select('#dtw_series_episodes-2_list a.dt-se-item[href], .dt-se-list a.dt-se-item[href]'):
        classes = set(ep.get("class") or [])
        if "current" in classes:
            continue
        href = str(ep.get("href") or "").strip()
        if not href:
            continue
        video_url = urljoin(base_url, href)
        if video_url in seen:
            continue
        seen.add(video_url)
        img = ep.select_one("img")
        title_el = ep.select_one(".dt-se-title, .ep-title")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or (img.get("alt") if img else "")
            or ep.get_text(" ", strip=True)
        )
        if not title:
            continue
        thumb = hentaimama._extract_thumb(img, base_url)
        videos.append(
            {
                "url": video_url,
                "site_name": hentaimama.SITE_NAME,
                "title": title,
                "thumbnail": thumb,
                "duration": "",
            }
        )

    # 2. DooPlay article.item / article.series-card grids
    for card in hentaimama.parse_hentaimama_html(content, base_url=base_url):
        if card["url"] not in seen:
            seen.add(card["url"])
            videos.append(card)

    # 3. Similar titles (`.ep-similar .ep-sim-card`, links to /tvshows/... which _resolve_hentaimama handles)
    for sim in soup.select(".ep-similar a.ep-sim-card[href]"):
        href = str(sim.get("href") or "").strip()
        if not href:
            continue
        video_url = urljoin(base_url, href)
        if video_url in seen:
            continue
        seen.add(video_url)
        img = sim.select_one("img")
        title_el = sim.select_one(".ep-sim-title, .title, h3, span:not(.ep-sim-poster)")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or (img.get("alt") if img else "")
            or sim.get("title", "")
        )
        if not title:
            continue
        thumb = hentaimama._extract_thumb(img, base_url)
        videos.append(
            {
                "url": video_url,
                "site_name": hentaimama.SITE_NAME,
                "title": title,
                "thumbnail": thumb,
                "duration": "",
            }
        )

    text = content.decode("utf-8", errors="replace")
    meta = _parse_generic_meta(text, "hentaimama")
    genres = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.sgeneros a, a[href*="/genre/"]')])
    if genres:
        meta["tags"] = _clean_tags(genres[:12], meta)
    return videos, meta


def _parse_kvs_watch(
    content: bytes,
    *,
    site_name: str,
    base_url: str,
    extract_code: bool = False,
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    for cid in ("list_videos_related_videos_items", "list_videos_recommended_videos_items"):
        if soup.find("div", id=cid) is not None:
            videos.extend(
                extract_kvs_list_videos(
                    content,
                    site_name=site_name,
                    base_url=base_url,
                    extract_code=extract_code,
                    skip_private=True,
                    container_id=cid,
                )
            )
    if not videos:
        videos = extract_kvs_list_videos(
            content,
            site_name=site_name,
            base_url=base_url,
            extract_code=extract_code,
            skip_private=True,
        )
    text = content.decode("utf-8", errors="replace")
    meta = _parse_generic_meta(text, "")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.info a[href*="/tags/"], .tags a[href*="/tags/"]')])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    return videos, meta


def _parse_wpscript_watch(
    content: bytes, *, site_key: str, site_name: str, base_url: str
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    videos = extract_wpscript_videos(content, site_name=site_name, base_url=base_url)
    if not videos:
        soup = BeautifulSoup(content, "lxml")
        seen = set()
        for article in soup.select("article.loop-video, div.videos-list article"):
            link_el = article.select_one("header.entry-header a[href], a.thumb[href], a[href]")
            if link_el is None:
                continue
            raw_href = str(link_el.get("href") or "").strip()
            if not raw_href or raw_href.startswith(("#", "javascript:")):
                continue
            video_url = urljoin(base_url, raw_href)
            if video_url in seen:
                continue
            seen.add(video_url)
            title_el = article.select_one("header.entry-header, .entry-title, span.title, .title")
            img_el = article.select_one("img")
            title = _clean_text(
                (title_el.get_text(" ", strip=True) if title_el else "")
                or link_el.get("title")
                or (img_el.get("alt") if img_el else "")
                or link_el.get_text(" ", strip=True)
            )
            if not title:
                continue
            thumb = ""
            if img_el is not None:
                for attr in ("data-src", "data-original", "data-lazy-src", "src"):
                    val = str(img_el.get(attr) or "").strip()
                    if val and not val.startswith("data:"):
                        thumb = urljoin(base_url, val)
                        break
            dur_el = article.select_one(".duration")
            duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""
            videos.append(
                {
                    "url": video_url,
                    "site_name": site_name,
                    "title": title,
                    "thumbnail": thumb,
                    "duration": duration,
                }
            )
    text = content.decode("utf-8", errors="replace")
    meta = _parse_generic_meta(text, site_key)
    soup = BeautifulSoup(content, "lxml")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.tags-list a, a[rel="tag"], .video-tags a')])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    return videos, meta


def _parse_heavyr_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    videos = heavyr.parse_heavyr_html(content, base_url=base_url)
    soup = BeautifulSoup(content, "lxml")
    seen = {v["url"] for v in videos}

    # Heavy-R watch pages render related videos as `<div class="col-xs-6 ..."><a class="item" href="/video/...">`
    for a in soup.select('div.col-xs-6 a.item[href*="/video/"], a.item[href*="/video/"]'):
        href = str(a.get("href") or "").strip()
        m = _HEAVYR_ID_RE.search(href)
        if not m:
            continue
        vid_id = m.group(1)
        video_url = urljoin(base_url, href)
        if video_url in seen:
            continue
        seen.add(video_url)
        img = a.select_one("img")
        span = a.select_one("span:not(.duration)")
        title = _clean_text(
            (span.get_text(" ", strip=True) if span else "")
            or (img.get("alt") if img else "")
            or a.get("title", "")
        )
        if not title:
            continue
        thumb = heavyr._extract_thumb(img, base_url)
        dur_el = a.select_one(".duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""
        videos.append(
            {
                "url": video_url,
                "site_name": heavyr.SITE_NAME,
                "code": f"HR-{vid_id}",
                "title": title,
                "thumbnail": thumb,
                "duration": duration,
            }
        )

    meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "heavyr")
    return videos, meta


def _parse_pornhub_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    videos = pornhub.parse_pornhub_html(content, base_url=base_url)
    soup = BeautifulSoup(content, "lxml")
    if not videos:
        # Explicit watch-page container fallback if _find_main_grid missed it
        rel = soup.select_one("#relatedVideosCenter, #relatedVideosVPage, ul.relatedVideos")
        if rel is not None:
            fake_html = f'<ul class="videos">{rel.decode_contents()}</ul>'
            videos = pornhub.parse_pornhub_html(fake_html, base_url=base_url)

    meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "pornhub")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select(".tagsWrapper a, .categoriesWrapper a")])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    author_el = soup.select_one(".video-detailed-info .usernameWrap a, .userInfo .usernameWrap a")
    if author_el:
        meta["author"] = _clean_text(author_el.get_text(" ", strip=True))
    views_el = soup.select_one(".views .count")
    if views_el:
        meta["views"] = _clean_text(views_el.get_text(" ", strip=True))
    return videos, meta


def _parse_xhamster_watch(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    videos = xhamster.parse_xhamster_html(content, base_url=base_url)
    soup = BeautifulSoup(content, "lxml")
    text = content.decode("utf-8", errors="replace")
    meta = _parse_generic_meta(text, "xhamster")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.categories-container a, a[data-role="category-link"]')])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    return videos, meta


def _parse_eporner_watch_html(content: bytes, base_url: str) -> Tuple[List[Dict[str, Any]], Dict[str, Any], str]:
    soup = BeautifulSoup(content, "lxml")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in soup.select("div.mb, div.mbunder"):
        anchor = card.select_one('p.mbtit a[href], a[href*="/video-"], a[href*="/hd-porn/"]')
        if anchor is None:
            continue
        href = str(anchor.get("href") or "").strip()
        if not href or href.startswith(("#", "javascript:")):
            continue
        video_url = urljoin(base_url, href)
        if video_url in seen:
            continue
        seen.add(video_url)
        img = card.select_one("img")
        title = _clean_text(
            anchor.get_text(" ", strip=True)
            or anchor.get("title", "")
            or (img.get("alt") if img else "")
        )
        if not title:
            continue
        thumb = ""
        if img is not None:
            for attr in ("data-src", "data-original", "src"):
                val = str(img.get(attr) or "").strip()
                if val and not val.startswith("data:"):
                    thumb = urljoin(base_url, val)
                    break
        dur_el = card.select_one(".mbtim")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""
        m_id = _EPORNER_ID_RE.search(href)
        videos.append(
            {
                "url": video_url,
                "site_name": eporner.SITE_NAME,
                "code": f"EP-{m_id.group(1)}" if m_id else "",
                "title": title,
                "thumbnail": thumb,
                "duration": duration,
            }
        )

    text = content.decode("utf-8", errors="replace")
    meta = _parse_generic_meta(text, "eporner")
    tags = _norm_list([a.get_text(" ", strip=True) for a in soup.select('.vit-category a, a[href*="/cat/"], a[href*="/tag/"]')])
    if tags:
        meta["tags"] = _clean_tags(tags[:12], meta)
    search_q = tags[0] if tags else meta.get("title", "")
    return videos, meta, search_q


def _parse_standard_watch(
    content: bytes, site_key: str, base_url: str
) -> Tuple[List[Dict[str, Any]], Dict[str, Any], Optional[str]]:
    """Dispatch CPU-bound watch page parsing across all HTML sites."""
    if site_key == "jable":
        videos, meta = _parse_jable_watch(content, base_url)
        return videos, meta, None
    if site_key == "missav":
        return _parse_missav_watch(content, base_url)
    if site_key == "supjav":
        return _parse_supjav_watch(content, base_url)
    if site_key == "hanime1":
        videos, meta = _parse_hanime1_watch(content, base_url)
        return videos, meta, None
    if site_key == "hentaimama":
        videos, meta = _parse_hentaimama_watch(content, base_url)
        return videos, meta, None
    if site_key == "javbangers":
        videos, meta = _parse_kvs_watch(
            content, site_name=javbangers.SITE_NAME, base_url=base_url, extract_code=True
        )
        return videos, meta, None
    if site_key == "indiansexstories3":
        videos, meta = _parse_kvs_watch(
            content, site_name=indiansexstories3.SITE_NAME, base_url=base_url
        )
        return videos, meta, None
    if site_key == "desitales2":
        videos, meta = _parse_kvs_watch(
            content, site_name=desitales2.SITE_NAME, base_url=base_url
        )
        return videos, meta, None
    if site_key == "masahub":
        videos, meta = _parse_wpscript_watch(
            content, site_key="masahub", site_name=masahub.SITE_NAME, base_url=base_url
        )
        return videos, meta, None
    if site_key == "fsiblog":
        videos, meta = _parse_wpscript_watch(
            content, site_key="fsiblog", site_name=fsiblog.SITE_NAME, base_url=base_url
        )
        return videos, meta, None
    if site_key == "forcedcinema":
        videos = forcedcinema.parse_forcedcinema_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "forcedcinema")
        return videos, meta, None
    if site_key == "mydesi2":
        videos = mydesi2.parse_mydesi2_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "mydesi2")
        return videos, meta, None
    if site_key == "leakvids":
        videos = leakvids.parse_leakvids_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "leakvids")
        return videos, meta, None
    if site_key == "heavyr":
        videos, meta = _parse_heavyr_watch(content, base_url)
        return videos, meta, None
    if site_key == "tnaflix":
        videos = tnaflix._parse_tnaflix_html(content)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "tnaflix")
        return videos, meta, None
    if site_key == "redtube":
        videos = redtube.parse_redtube_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "redtube")
        return videos, meta, None
    if site_key == "youporn":
        videos = youporn.parse_youporn_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "youporn")
        return videos, meta, None
    if site_key == "spankbang":
        videos = spankbang.parse_spankbang_html(content, base_url=base_url)
        meta = _parse_generic_meta(content.decode("utf-8", errors="replace"), "spankbang")
        return videos, meta, None
    if site_key == "pornhub":
        return (*_parse_pornhub_watch(content, base_url), None)
    if site_key == "xhamster":
        return (*_parse_xhamster_watch(content, base_url), None)
    if site_key == "eporner":
        return _parse_eporner_watch_html(content, base_url)
    return [], {}, None


# ---------------------------------------------------------------------------
# API / Catalog site handlers
# ---------------------------------------------------------------------------


async def _fetch_pigav_suggested(url: str) -> Dict[str, Any]:
    m = _PIGAV_WATCH_RE.search(urlsplit(url).path)
    vid = m.group(1) if m else ""
    meta: Dict[str, Any] = {}
    cat_id: Optional[Any] = None
    first_tag = ""
    base = pigav.ROOT_URL

    if vid:
        api_url = f"{pigav.ROOT_URL}/api/v1/videos/{vid}"
        resp, host, reason = await fetch_with_mirrors(
            api_url,
            "pigav",
            lambda r: getattr(r, "status_code", 0) == 200,
            timeout=12.0,
            headers_factory=lambda h: {"Referer": f"https://{h}/", "Accept": "application/json"},
        )
        if reason == "ok" and resp is not None:
            if host:
                base = f"https://{host}"
            try:
                data = resp.json()
                if isinstance(data, dict):
                    cat_obj = data.get("category")
                    if isinstance(cat_obj, dict) and cat_obj.get("id") is not None:
                        cat_id = cat_obj["id"]
                    tags = [str(t).strip() for t in (data.get("tags") or []) if str(t).strip()]
                    if tags:
                        first_tag = tags[0]
                        meta["tags"] = tags[:12]
                    ch = data.get("channel") if isinstance(data.get("channel"), dict) else {}
                    acc = data.get("account") if isinstance(data.get("account"), dict) else {}
                    author = _clean_text(
                        ch.get("displayName") or ch.get("name") or acc.get("displayName") or acc.get("name") or ""
                    )
                    if author:
                        meta["author"] = author
                    views_raw = data.get("views")
                    if isinstance(views_raw, (int, float)) and views_raw >= 0:
                        meta["views"] = str(int(views_raw))
                    title_raw = _clean_text(data.get("name") or "")
                    if title_raw:
                        meta["title"] = title_raw
                        code = extract_video_code(title_raw)
                        if code:
                            meta["code"] = code
            except Exception:
                pass

    if cat_id is not None:
        list_url = f"{base}/api/v1/videos?categoryOneOf={cat_id}&count=24&sort=-hot"
    elif first_tag:
        list_url = f"{base}/api/v1/videos?tagsOneOf={quote(first_tag)}&count=24&sort=-hot"
    else:
        list_url = f"{base}/api/v1/videos?sort=-hot&count=24&start=0"

    list_resp, _host, list_reason = await fetch_with_mirrors(
        list_url,
        "pigav",
        lambda r: getattr(r, "status_code", 0) == 200,
        timeout=12.0,
        headers_factory=lambda h: {"Referer": f"https://{h}/", "Accept": "application/json"},
    )
    items: List[Dict[str, Any]] = []
    if list_reason == "ok" and list_resp is not None:
        try:
            items = pigav.parse_pigav_json(list_resp.json())
        except Exception:
            items = []
    elif list_reason == "blocked":
        raise MirrorsBlockedError(url)

    return {
        "url": url,
        "site_key": "pigav",
        "items": _finalize_items(items, url),
        "metadata": meta,
    }


async def _fetch_hanimetv_suggested(url: str) -> Dict[str, Any]:
    catalog = await hanimetv._load_catalog()
    if not catalog:
        return {"url": url, "site_key": "hanimetv", "items": [], "metadata": {}}

    slug = urlsplit(url).path.rstrip("/").rsplit("/", 1)[-1].strip().lower()
    current = next((v for v in catalog if str(v.get("slug") or "").strip().lower() == slug), None)

    target_tags = {str(t).strip().lower() for t in (current.get("tags") or [])} if current else set()
    target_brand = str(current.get("brand") or "").strip().lower() if current else ""

    meta: Dict[str, Any] = {}
    if current:
        if current.get("tags"):
            meta["tags"] = [str(t) for t in current["tags"][:12]]
        if current.get("brand"):
            meta["author"] = str(current["brand"])
        if isinstance(current.get("views"), int):
            meta["views"] = f"{current['views']:,}"

    scored: List[Tuple[int, int, int, Dict[str, Any]]] = []
    for entry in catalog:
        entry_slug = str(entry.get("slug") or "").strip()
        if not entry_slug or entry_slug.lower() == slug:
            continue
        entry_tags = {str(t).strip().lower() for t in (entry.get("tags") or [])}
        overlap = len(target_tags & entry_tags) if target_tags else 0
        same_brand = 1 if (target_brand and str(entry.get("brand") or "").strip().lower() == target_brand) else 0
        score = overlap * 3 + same_brand * 4
        views = int(entry.get("views") or 0)
        likes = int(entry.get("likes") or 0)
        scored.append((score, likes, views, entry))

    scored.sort(key=lambda row: (row[0], row[1], row[2]), reverse=True)
    items: List[Dict[str, Any]] = []
    for _sc, _lk, _vw, entry in scored[:MAX_SUGGESTED]:
        s = entry.get("slug")
        if not s:
            continue
        views = entry.get("views")
        items.append(
            {
                "url": f"{hanimetv.ROOT_URL}/videos/hentai/{s}",
                "site_name": hanimetv.SITE_NAME,
                "code": s,
                "title": entry.get("name") or s,
                "thumbnail": entry.get("poster_url") or entry.get("cover_url") or "",
                "duration": "",
                "views": f"{views:,}" if isinstance(views, int) else str(views or ""),
                "author": entry.get("brand") or "",
                "tags": entry.get("tags") or [],
            }
        )

    return {
        "url": url,
        "site_key": "hanimetv",
        "items": _finalize_items(items, url),
        "metadata": meta,
    }


async def _fetch_eporner_suggested(url: str) -> Dict[str, Any]:
    m = _EPORNER_ID_RE.search(urlsplit(url).path)
    vid = m.group(1) if m else ""
    meta: Dict[str, Any] = {}
    search_q = ""

    if vid:
        api_url = f"{eporner.ROOT_URL}/api/v2/video/id/?id={vid}&thumbsize=big&format=json"
        resp, _host, reason = await fetch_with_mirrors(
            api_url,
            "eporner",
            lambda r: getattr(r, "status_code", 0) == 200,
            timeout=12.0,
            headers_factory=lambda h: {"Referer": f"https://{h}/", "Accept": "application/json"},
            http_version=CurlHttpVersion.V1_1,
        )
        if reason == "ok" and resp is not None:
            try:
                data = resp.json()
                if isinstance(data, dict):
                    raw_kw = str(data.get("keywords") or "")
                    tags = [t.strip() for t in raw_kw.split(",") if t.strip()][:12]
                    if tags:
                        meta["tags"] = tags
                        search_q = tags[0]
                    if data.get("title"):
                        meta["title"] = _clean_text(data["title"])
                        if not search_q:
                            search_q = meta["title"].split()[0]
                    views_raw = data.get("views")
                    if isinstance(views_raw, (int, float)) and views_raw >= 0:
                        meta["views"] = str(int(views_raw))
                    if data.get("added"):
                        meta["release_date"] = _clean_text(data["added"])
            except Exception:
                pass

    items: List[Dict[str, Any]] = []
    if search_q:
        try:
            items = await eporner.search(search_q, 1)
        except (CfChallengeRequiredError, GeoBlockedError, MirrorsBlockedError):
            raise
        except Exception:
            items = []

    if not items:
        try:
            items = await eporner.fetch_page(eporner.CATEGORIES[0]["url"])
        except (CfChallengeRequiredError, GeoBlockedError, MirrorsBlockedError):
            raise
        except Exception:
            items = []

    return {
        "url": url,
        "site_key": "eporner",
        "items": _finalize_items(items, url),
        "metadata": meta,
    }


# ---------------------------------------------------------------------------
# Public entry point with TTL cache & in-flight deduplication
# ---------------------------------------------------------------------------


async def _fetch_suggested_uncached(url: str) -> Dict[str, Any]:
    site_key = site_key_from_url(url)
    if not site_key:
        return {"url": url, "site_key": "", "items": [], "metadata": {}}

    if site_key == "pigav":
        return await _fetch_pigav_suggested(url)
    if site_key == "hanimetv":
        return await _fetch_hanimetv_suggested(url)
    if site_key == "eporner":
        return await _fetch_eporner_suggested(url)

    fetch_url = normalize_url_host(url, site_key)
    cookies_factory = (lambda _h: {"accessAgeDisclaimerPH": "1"}) if site_key == "pornhub" else None
    manifest = get_manifest(site_key)
    use_v1 = site_key == "eporner"

    def _validate(r: Any) -> bool:
        if getattr(r, "status_code", 0) != 200 or len(getattr(r, "content", b"")) <= 1000:
            return False
        if is_cf_interstitial(r):
            return False
        if site_key == "pornhub":
            low = (getattr(r, "text", "") or "").lower()
            if 'id="age-verification' in low or "id='age-verification" in low:
                return False
        return True

    resp, host, reason = await fetch_with_mirrors(
        fetch_url,
        site_key,
        _validate,
        timeout=15.0,
        headers_factory=lambda h: {
            "Referer": f"https://{h}/",
            "Accept-Language": "en-US,en;q=0.9",
        },
        cookies_factory=cookies_factory,
        http_version=CurlHttpVersion.V1_1 if use_v1 else None,
    )
    if reason != "ok" or resp is None:
        if reason == "blocked":
            raise MirrorsBlockedError(url)
        return {"url": url, "site_key": site_key, "items": [], "metadata": {}}

    final_url = str(getattr(resp, "url", "") or fetch_url)
    parsed_final = urlsplit(final_url)
    base_url = (
        f"{parsed_final.scheme or 'https'}://{parsed_final.netloc}"
        if parsed_final.netloc
        else (f"https://{host}" if host else (manifest.default_referer.rstrip("/") if manifest else ""))
    )

    items, meta, fallback_url = await run_cpu(_parse_standard_watch, resp.content, site_key, base_url)

    # Sites whose recommendations are loaded client-side (e.g. MissAV Recombee) or missing on watch page
    if not items and fallback_url:
        try:
            if site_key == "missav":
                items = await missav.fetch_page(fallback_url)
            elif site_key == "supjav":
                items = await supjav.fetch_page(fallback_url)
        except (CfChallengeRequiredError, GeoBlockedError, MirrorsBlockedError):
            raise
        except Exception:
            items = []

    if not items and site_key in ("missav", "supjav"):
        try:
            if site_key == "missav":
                items = await missav.fetch_page(missav.CATEGORIES[0]["url"])
            elif site_key == "supjav":
                items = await supjav.fetch_page(supjav.CATEGORIES[0]["url"])
        except (CfChallengeRequiredError, GeoBlockedError, MirrorsBlockedError):
            raise
        except Exception:
            items = []

    return {
        "url": url,
        "site_key": site_key,
        "items": _finalize_items(items, url),
        "metadata": meta,
    }


async def fetch_suggested(url: str, force_refresh: bool = False) -> Dict[str, Any]:
    """Fetch suggested/related videos and watch-page metadata for a video URL."""
    target = str(url or "").strip()
    if not target:
        return {"url": "", "site_key": "", "items": [], "metadata": {}}

    now = time.monotonic()
    loop = asyncio.get_running_loop()
    created_future: Optional[asyncio.Future[Dict[str, Any]]] = None

    async with _cache_lock:
        if not force_refresh and target in _cache:
            ts, cached = _cache[target]
            if (now - ts) < _CACHE_TTL_SECONDS:
                return {**cached, "items": list(cached.get("items") or [])}
            _cache.pop(target, None)

        existing = _inflight.get(target)
        if existing is None:
            created_future = loop.create_future()
            _inflight[target] = created_future

    if existing is not None:
        res = await asyncio.shield(existing)
        return {**res, "items": list(res.get("items") or [])}

    assert created_future is not None
    try:
        result = await _fetch_suggested_uncached(target)
        async with _cache_lock:
            if len(_cache) >= _CACHE_MAX_ENTRIES:
                oldest_key = next(iter(_cache))
                _cache.pop(oldest_key, None)
            _cache[target] = (time.monotonic(), result)
        if not created_future.done():
            created_future.set_result(result)
        return {**result, "items": list(result.get("items") or [])}
    except BaseException as exc:
        if not created_future.done():
            created_future.set_exception(exc)
            # Mark exception as retrieved so asyncio doesn't warn when no sibling waiter existed
            created_future.exception()
        raise
    finally:
        async with _cache_lock:
            if _inflight.get(target) is created_future:
                _inflight.pop(target, None)
