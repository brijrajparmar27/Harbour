import asyncio
import html
import re
from typing import Any, Dict, List
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from sites.crawler_utils import (
    extract_video_code,
    fetch_with_mirrors,
    is_cf_interstitial,
    normalize_url_host,
    site_key_from_url,
)

_OG_TITLE_RE = re.compile(r'og:title"\s+content="([^"]+)"')
_OG_IMAGE_RE = re.compile(r'og:image"\s+content="([^"]+)"')

_cache: Dict[str, Dict[str, Any]] = {}
_cache_lock = asyncio.Lock()


def _norm_list(values: Any) -> List[str]:
    out: List[str] = []
    for v in values or []:
        s = str(v).strip()
        if s and s not in out:
            out.append(s)
    return out


def _fmt_duration(seconds: Any) -> str:
    try:
        secs = int(seconds)
    except (TypeError, ValueError):
        return ""
    if secs <= 0:
        return ""
    h, rem = divmod(secs, 3600)
    m, s = divmod(rem, 60)
    if h:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def _clean_tags(tags: List[str], meta: Dict[str, Any]) -> List[str]:
    exclude = set()
    for v in meta.get("actress") or []:
        exclude.add(str(v).strip().lower())
    for k in ("director", "studio", "series", "code"):
        val = meta.get(k)
        if val:
            exclude.add(str(val).strip().lower())
    out: List[str] = []
    for t in tags or []:
        s = str(t).strip()
        if not s or s.lower() in exclude or len(s) > 40:
            continue
        if s not in out:
            out.append(s)
    return out


def _parse_jable_meta(text: str) -> Dict[str, Any]:
    soup = BeautifulSoup(text, "lxml")
    meta: Dict[str, Any] = {}
    m = _OG_TITLE_RE.search(text)
    if m:
        meta["title"] = m.group(1)
    m = _OG_IMAGE_RE.search(text)
    if m:
        meta["thumbnail"] = m.group(1)
    models: List[str] = []
    for a in soup.select('.models a[href*="/models/"], a.model[href*="/models/"]'):
        href = (a.get("href") or "").rstrip("/")
        if href.endswith("/models"):
            continue
        name = (a.get("title") or "").strip()
        if not name:
            span = a.find("span")
            if span is not None:
                name = (span.get("title") or "").strip()
        if not name:
            name = a.get_text(" ", strip=True).strip()
        if name and len(name) > 1 and name not in models:
            models.append(name)
    meta["actress"] = models
    tags = _norm_list(
        [a.get_text(" ", strip=True) for a in soup.select('.tags a[href*="/tags/"]')]
    )
    meta["tags"] = _clean_tags(tags, meta)
    meta["code"] = extract_video_code(meta.get("title", ""))
    return meta


def _parse_missav_meta(text: str) -> Dict[str, Any]:
    soup = BeautifulSoup(text, "lxml")
    meta: Dict[str, Any] = {}
    m = _OG_TITLE_RE.search(text)
    if m:
        meta["title"] = m.group(1)
    m = _OG_IMAGE_RE.search(text)
    if m:
        meta["thumbnail"] = m.group(1)
    m = re.search(r'og:video:duration"\s+content="([^"]+)"', text)
    if m:
        meta["duration"] = _fmt_duration(m.group(1))
    m = re.search(r'og:video:release_date"\s+content="([^"]+)"', text)
    if m:
        meta["release_date"] = m.group(1)
    m = re.search(r'og:video:director"\s+content="([^"]+)"', text)
    if m:
        meta["director"] = m.group(1)
    actors = _norm_list(re.findall(r'og:video:actor"\s+content="([^"]+)"', text))
    for a in soup.select('a[href*="/actresses/"]'):
        href = (a.get("href") or "").strip()
        path = urlsplit(href).path.rstrip("/")
        if not path or not re.match(r"^/actresses/[^/]+$", path):
            continue
        seg = path.rsplit("/", 1)[-1].lower()
        if seg in ("ranking", "saved", "actresses"):
            continue
        name = a.get_text(" ", strip=True)
        if name and name not in actors:
            actors.append(name)
    meta["actress"] = actors
    rows: Dict[str, str] = {}
    for div in soup.select("div.text-secondary"):
        span = div.find("span")
        if not span:
            continue
        label = span.get_text(" ", strip=True).rstrip("：:").strip()
        if not label:
            continue
        val = div.get_text(" ", strip=True)
        val = re.sub(r"^\s*[^:：]*[：:]\s*", "", val).strip()
        if val:
            rows[label] = val
    if rows.get("番號"):
        meta["code"] = rows["番號"].strip().upper()
    if not meta.get("title") and rows.get("標題"):
        meta["title"] = rows["標題"]
    if not meta.get("actress") and rows.get("女優"):
        meta["actress"] = [x.strip() for x in rows["女優"].split(",") if x.strip()]
    if not meta.get("director") and rows.get("導演"):
        meta["director"] = rows["導演"]
    if rows.get("發行商"):
        meta["studio"] = rows["發行商"]
    if rows.get("發行日期"):
        meta["release_date"] = meta.get("release_date") or rows["發行日期"]
    if rows.get("系列"):
        meta["series"] = rows["系列"]
    genre_tags = [x.strip() for x in rows.get("類型", "").split(",") if x.strip()]
    tag_tags = [x.strip() for x in rows.get("標籤", "").split(",") if x.strip()]
    meta["tags"] = _clean_tags(genre_tags + tag_tags, meta)
    if not meta.get("code"):
        meta["code"] = extract_video_code(meta.get("title", ""))
    return meta


def _parse_supjav_meta(text: str) -> Dict[str, Any]:
    soup = BeautifulSoup(text, "lxml")
    meta: Dict[str, Any] = {}
    pm = soup.select_one("div.post-meta")
    if pm:
        h = pm.find("h2") or pm.find("h1")
        if h:
            meta["title"] = h.get_text(" ", strip=True)
        img = pm.find("img")
        if img:
            meta["thumbnail"] = img.get("src") or ""
    cast = [a.get_text(" ", strip=True) for a in soup.select('a[href*="/category/cast/"]')]
    makers = [a.get_text(" ", strip=True) for a in soup.select('a[href*="/category/maker/"]')]
    tags = [a.get_text(" ", strip=True) for a in soup.select('a[href*="/tag/"]')]
    meta["actress"] = _norm_list(cast)
    if makers:
        meta["studio"] = ", ".join(_norm_list(makers))
    if tags:
        meta["tags"] = _norm_list(tags)
    meta["code"] = extract_video_code(meta.get("title", ""))
    return meta


def _clean_generic_title(title: str, site_key: str = "") -> str:
    cleaned = " ".join(html.unescape(str(title or "")).replace("\xa0", " ").split())
    if not cleaned:
        return ""
    if site_key in ("", "forcedcinema"):
        cleaned = re.sub(r"\s+-\s+ForcedCinema\s*$", "", cleaned, flags=re.IGNORECASE).strip()
    if site_key in ("", "xhamster"):
        cleaned = re.sub(r"\s+\|\s+xHamster\s*$", "", cleaned, flags=re.IGNORECASE).strip()
    return cleaned


def _parse_generic_meta(text: str, site_key: str = "") -> Dict[str, Any]:
    meta: Dict[str, Any] = {}
    raw_title = ""
    raw_thumb = ""

    m = _OG_TITLE_RE.search(text)
    if m:
        raw_title = m.group(1)
    m = _OG_IMAGE_RE.search(text)
    if m:
        raw_thumb = m.group(1)

    if not raw_title or not raw_thumb:
        soup = BeautifulSoup(text, "lxml")
        if not raw_title:
            og_t = soup.select_one('meta[property="og:title"][content]')
            if og_t:
                raw_title = str(og_t.get("content") or "")
            elif soup.title:
                raw_title = soup.title.get_text(" ", strip=True)
        if not raw_thumb:
            og_i = soup.select_one('meta[property="og:image"][content]')
            if og_i:
                raw_thumb = str(og_i.get("content") or "").strip()

    cleaned_title = _clean_generic_title(raw_title, site_key=site_key)
    if cleaned_title:
        meta["title"] = cleaned_title
    if raw_thumb:
        meta["thumbnail"] = html.unescape(raw_thumb).strip()
    meta["code"] = extract_video_code(meta.get("title", ""))
    return meta


async def fetch_metadata(url: str) -> Dict[str, Any]:
    if not url:
        return {}
    async with _cache_lock:
        if url in _cache:
            return dict(_cache[url])

    site_key = site_key_from_url(url)
    if not site_key:
        return {}

    fetch_url = normalize_url_host(url, site_key)
    cookies_factory = (lambda _h: {"accessAgeDisclaimerPH": "1"}) if site_key == "pornhub" else None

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

    try:
        resp, _host, reason = await fetch_with_mirrors(
            fetch_url,
            site_key,
            _validate,
            timeout=15.0,
            headers_factory=lambda h: {"Referer": f"https://{h}/"},
            cookies_factory=cookies_factory,
        )
        if reason != "ok" or resp is None:
            return {}
        text = resp.text
        if site_key == "jable":
            meta = await run_cpu(_parse_jable_meta, text)
        elif site_key == "missav":
            meta = await run_cpu(_parse_missav_meta, text)
        elif site_key == "supjav":
            meta = await run_cpu(_parse_supjav_meta, text)
        else:
            meta = await run_cpu(_parse_generic_meta, text, site_key)
        meta["url"] = url
        meta["site_key"] = site_key
        async with _cache_lock:
            if len(_cache) > 200:
                for k in list(_cache)[:40]:
                    _cache.pop(k, None)
            _cache[url] = meta
        return dict(meta)
    except Exception:
        return {}
