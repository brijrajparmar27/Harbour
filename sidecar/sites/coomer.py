import asyncio
import gzip
import html
import json
import os
import re
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional, Set, Tuple
from urllib.parse import quote, urlencode, urlsplit

from bs4 import BeautifulSoup

from cpu_pool import run_cpu
from http_pools import DEFAULT_USER_AGENT, host_limiter, interactive_pool
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    sanitize_filename,
)
from sites.manifest import MIRRORS

SITE_KEY = "coomer"
SITE_NAME = "Coomer"
DEFAULT_HOST = "coomer.st"
CREATORS_TTL_SEC = 1800.0  # 30 minutes
POSTS_PAGE_SIZE = 50
CREATORS_PAGE_SIZE = 40
COOMER_ACCEPT_HEADER = "text/css"
_CREATORS_DISK_CACHE_PATH = os.path.join(
    tempfile.gettempdir(), "harbour_coomer_creators_v1.json.gz"
)

_VIDEO_EXTS = {".mp4", ".webm", ".mov", ".m4v"}
_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp"}
_URL_RE = re.compile(r"https?://[^\s<>\"'\)\]\},]+", re.I)
_COOMER_HOST_RE = re.compile(r"(?:^|\.)coomer\.(?:st|su)$", re.I)


class CompactCreator:
    """Compact slotted creator record retaining only search/sort fields."""

    __slots__ = ("id", "name", "service", "favorited", "updated", "name_lower")

    def __init__(
        self,
        *,
        id: str,
        name: str,
        service: str,
        favorited: int,
        updated: int,
        name_lower: str,
    ) -> None:
        self.id = id
        self.name = name
        self.service = service
        self.favorited = favorited
        self.updated = updated
        self.name_lower = name_lower


_active_host: str = DEFAULT_HOST
_creators_cache: Optional[List[CompactCreator]] = None
_creators_ts: float = 0.0
_creators_host: str = DEFAULT_HOST
_creator_name_index: Dict[Tuple[str, str], str] = {}
_creators_lock: Optional[asyncio.Lock] = None
_creators_lock_loop: Optional[asyncio.AbstractEventLoop] = None


def _get_creators_lock() -> asyncio.Lock:
    global _creators_lock, _creators_lock_loop
    loop = asyncio.get_running_loop()
    if _creators_lock is None or _creators_lock_loop is not loop:
        _creators_lock = asyncio.Lock()
        _creators_lock_loop = loop
    return _creators_lock


def reset_cache() -> None:
    """Clear in-memory Coomer creator cache (useful for unit tests)."""
    global _creators_cache, _creators_ts, _creators_host, _active_host, _creators_lock, _creators_lock_loop
    _creators_cache = None
    _creators_ts = 0.0
    _creators_host = DEFAULT_HOST
    _active_host = DEFAULT_HOST
    _creators_lock = None
    _creators_lock_loop = None
    _creator_name_index.clear()


def _clean_text(value: Any) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def _is_coomer_host(host: str) -> bool:
    h = (host or "").strip().lower().split(":", 1)[0]
    return bool(_COOMER_HOST_RE.match(h))


def _classify_media_path(path: str) -> Tuple[Optional[str], str]:
    ext = os.path.splitext(urlsplit(path).path or path)[1].lower()
    if ext in _VIDEO_EXTS:
        return "video", ext
    if ext in _IMAGE_EXTS:
        return "image", ext
    return None, ext


def _make_unique_filename(
    raw_name: str,
    path: str,
    kind: str,
    ext: str,
    index: int,
    used_lower: Set[str],
) -> str:
    candidate_raw = (raw_name or "").strip() or (path.rstrip("/").rsplit("/", 1)[-1] if "/" in path else "")
    stem, parsed_ext = os.path.splitext(candidate_raw)
    final_ext = (ext or parsed_ext or (".mp4" if kind == "video" else ".jpg")).lower()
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


def build_post_folder_name(creator_name: str, title: str, post_id: str) -> str:
    """Build a flat sanitized directory name `<creator> - <post_title_or_id>`."""
    creator_clean = _clean_text(creator_name) or "Creator"
    title_clean = _clean_text(title) or str(post_id or "").strip() or "post"
    return sanitize_filename(f"{creator_clean} - {title_clean}")[:100].strip() or "coomer_post"


def extract_external_links_and_text(
    raw_content: str,
    embed: Optional[Dict[str, Any]] = None,
) -> Tuple[str, List[Dict[str, str]]]:
    """Sanitize Coomer post body text and separate third-party external URLs."""
    raw = str(raw_content or "")
    found_urls: List[str] = []

    if "<" in raw and ">" in raw:
        soup = BeautifulSoup(raw, "lxml")
        for a in soup.find_all("a", href=True):
            href = str(a.get("href") or "").strip()
            if href.lower().startswith(("http://", "https://")):
                found_urls.append(href)
        for br in soup.find_all("br"):
            br.replace_with("\n")
        for block in soup.find_all(["p", "div", "li"]):
            block.append("\n")
        text = soup.get_text()
    else:
        text = raw

    clean_lines = [html.unescape(line).strip() for line in text.replace("\r\n", "\n").split("\n")]
    body_text = "\n".join(line for line in clean_lines if line)

    for match in _URL_RE.findall(body_text):
        found_urls.append(match)

    if isinstance(embed, dict):
        embed_url = str(embed.get("url") or "").strip()
        if embed_url.lower().startswith(("http://", "https://")):
            found_urls.append(embed_url)

    external_links: List[Dict[str, str]] = []
    seen: Set[str] = set()
    for raw_url in found_urls:
        cleaned = raw_url.rstrip(".,;:!?)")
        if not cleaned.lower().startswith(("http://", "https://")):
            continue
        try:
            parsed = urlsplit(cleaned)
        except ValueError:
            continue
        if parsed.scheme.lower() not in ("http", "https"):
            continue
        host = (parsed.netloc or "").lower()
        if not host or _is_coomer_host(host):
            continue
        if cleaned in seen:
            continue
        seen.add(cleaned)
        label = host[4:] if host.startswith("www.") else host
        external_links.append({
            "url": cleaned,
            "host": host,
            "label": label,
        })

    return body_text, external_links


def parse_coomer_url(raw_url: str) -> Optional[Dict[str, str]]:
    """Parse a Coomer creator or post URL if valid."""
    text = str(raw_url or "").strip()
    if not text.startswith(("http://", "https://")):
        return None
    parsed = urlsplit(text)
    if not _is_coomer_host(parsed.netloc):
        return None
    parts = [p for p in parsed.path.strip("/").split("/") if p]
    # /<service>/user/<id>/post/<post_id>
    if len(parts) >= 5 and parts[1] == "user" and parts[3] == "post":
        return {
            "kind": "post",
            "service": parts[0],
            "user": parts[2],
            "post_id": parts[4],
        }
    # /<service>/user/<id>
    if len(parts) >= 3 and parts[1] == "user":
        return {
            "kind": "creator",
            "service": parts[0],
            "user": parts[2],
        }
    return None


def _media_thumb_url(path: str, host: str) -> str:
    norm = path if path.startswith("/") else f"/{path}"
    return f"https://img.{host}/thumbnail/data{norm}"


def _creator_avatar_url(service: str, user_id: str, host: str) -> str:
    return f"https://img.{host}/icons/{quote(service, safe='')}/{quote(user_id, safe='')}"


def _to_compact_creator(raw: Dict[str, Any]) -> Optional[CompactCreator]:
    service = str(raw.get("service") or "").strip()
    user_id = str(raw.get("id") or "").strip()
    if not user_id or not service:
        return None
    name = _clean_text(raw.get("name") or user_id) or user_id
    name_lower = name.lower()
    if name_lower == name:
        name_lower = name
    return CompactCreator(
        id=user_id,
        name=name,
        service=sys.intern(service),
        favorited=int(raw.get("favorited") or 0),
        updated=int(raw.get("updated") or 0),
        name_lower=name_lower,
    )


def _hydrate_creator(c: CompactCreator, host: str = DEFAULT_HOST) -> Dict[str, Any]:
    return {
        "id": c.id,
        "name": c.name,
        "service": c.service,
        "indexed": 0,
        "updated": c.updated,
        "favorited": c.favorited,
        "avatar": _creator_avatar_url(c.service, c.id, host),
        "url": f"https://{host}/{c.service}/user/{c.id}",
    }


def normalize_creator(raw: Dict[str, Any], host: str = DEFAULT_HOST) -> Dict[str, Any]:
    service = str(raw.get("service") or "").strip()
    user_id = str(raw.get("id") or "").strip()
    name = _clean_text(raw.get("name") or user_id) or user_id
    return {
        "id": user_id,
        "name": name,
        "service": service,
        "indexed": int(raw.get("indexed") or 0),
        "updated": int(raw.get("updated") or 0),
        "favorited": int(raw.get("favorited") or 0),
        "avatar": _creator_avatar_url(service, user_id, host) if service and user_id else "",
        "url": f"https://{host}/{service}/user/{user_id}" if service and user_id else "",
    }


def normalize_post_summary(
    raw: Dict[str, Any],
    host: str = DEFAULT_HOST,
    creator_name_lookup: Optional[Dict[Tuple[str, str], str]] = None,
) -> Dict[str, Any]:
    post_id = str(raw.get("id") or "").strip()
    user_id = str(raw.get("user") or "").strip()
    service = str(raw.get("service") or "").strip()
    title = _clean_text(raw.get("title") or "")
    raw_body = str(raw.get("content") or raw.get("substring") or "")
    body_text, external_links = extract_external_links_and_text(raw_body, raw.get("embed"))

    lookup = creator_name_lookup if creator_name_lookup is not None else _creator_name_index
    creator_name = lookup.get((service.lower(), user_id.lower()), "") or user_id

    paths: List[str] = []
    seen_paths: Set[str] = set()
    file_obj = raw.get("file")
    if isinstance(file_obj, dict) and file_obj.get("path"):
        p = str(file_obj["path"])
        seen_paths.add(p)
        paths.append(p)
    for att in raw.get("attachments") or []:
        if isinstance(att, dict) and att.get("path"):
            p = str(att["path"])
            if p not in seen_paths:
                seen_paths.add(p)
                paths.append(p)

    image_count = 0
    video_count = 0
    thumbnail = ""
    for p in paths:
        kind, _ext = _classify_media_path(p)
        if kind == "image":
            image_count += 1
            if not thumbnail:
                thumbnail = _media_thumb_url(p, host)
        elif kind == "video":
            video_count += 1

    excerpt = body_text[:180] + ("…" if len(body_text) > 180 else "")
    return {
        "id": post_id,
        "user": user_id,
        "service": service,
        "creator_name": creator_name,
        "title": title,
        "excerpt": excerpt,
        "published": str(raw.get("published") or ""),
        "thumbnail": thumbnail,
        "url": f"https://{host}/{service}/user/{user_id}/post/{post_id}",
        "image_count": image_count,
        "video_count": video_count,
        "attachment_count": image_count + video_count,
        "external_links": external_links,
    }


def normalize_post_detail(
    payload: Dict[str, Any],
    host: str = DEFAULT_HOST,
    creator_name: str = "",
) -> Dict[str, Any]:
    post = payload.get("post") if isinstance(payload.get("post"), dict) else payload
    if not isinstance(post, dict):
        post = {}

    post_id = str(post.get("id") or "").strip()
    user_id = str(post.get("user") or "").strip()
    service = str(post.get("service") or "").strip()
    title = _clean_text(post.get("title") or "")
    raw_content = str(post.get("content") or post.get("substring") or "")
    body_text, external_links = extract_external_links_and_text(raw_content, post.get("embed"))

    resolved_creator = (
        _clean_text(creator_name)
        or _creator_name_index.get((service.lower(), user_id.lower()), "")
        or user_id
    )

    # Map path -> {server, name} from top-level previews/videos/attachments
    meta_by_path: Dict[str, Dict[str, str]] = {}
    for list_key in ("attachments", "previews", "videos"):
        entries = payload.get(list_key)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            p = str(entry.get("path") or "").strip()
            if not p:
                continue
            existing = meta_by_path.setdefault(p, {"server": "", "name": ""})
            if not existing["server"] and entry.get("server"):
                existing["server"] = str(entry["server"]).rstrip("/")
            if not existing["name"] and entry.get("name"):
                existing["name"] = str(entry["name"])

    ordered_candidates: List[Tuple[str, str]] = []
    file_obj = post.get("file")
    if isinstance(file_obj, dict) and file_obj.get("path"):
        ordered_candidates.append((str(file_obj["path"]).strip(), str(file_obj.get("name") or "")))
    for att in post.get("attachments") or []:
        if isinstance(att, dict) and att.get("path"):
            ordered_candidates.append((str(att["path"]).strip(), str(att.get("name") or "")))
    for list_key in ("attachments", "previews", "videos"):
        for entry in payload.get(list_key) or []:
            if isinstance(entry, dict) and entry.get("path"):
                ordered_candidates.append((str(entry["path"]).strip(), str(entry.get("name") or "")))

    post_url = f"https://{host}/{service}/user/{user_id}/post/{post_id}"
    items: List[Dict[str, Any]] = []
    seen_paths: Set[str] = set()
    used_filenames: Set[str] = set()

    for raw_path, raw_name in ordered_candidates:
        if not raw_path or raw_path in seen_paths:
            continue
        seen_paths.add(raw_path)

        kind, ext = _classify_media_path(raw_path)
        if kind is None:
            continue

        meta = meta_by_path.get(raw_path, {})
        server = meta.get("server") or f"https://{host}"
        norm_path = raw_path if raw_path.startswith("/") else f"/{raw_path}"
        media_url = f"{server}/data{norm_path}"
        name_choice = raw_name or meta.get("name") or ""
        idx = len(items)
        filename = _make_unique_filename(name_choice, norm_path, kind, ext, idx, used_filenames)
        thumb_url = _media_thumb_url(norm_path, host) if kind == "image" else ""

        items.append({
            "id": f"item:{idx}",
            "kind": kind,
            "url": media_url,
            "thumbnail": thumb_url,
            "filename": filename,
            "ext": os.path.splitext(filename)[1].lower(),
            "referer": post_url,
        })

    image_count = sum(1 for it in items if it["kind"] == "image")
    video_count = sum(1 for it in items if it["kind"] == "video")
    sub_dir = build_post_folder_name(resolved_creator, title, post_id)

    return {
        "site_key": SITE_KEY,
        "site_name": SITE_NAME,
        "id": post_id,
        "user": user_id,
        "service": service,
        "creator_name": resolved_creator,
        "title": title,
        "body_text": body_text,
        "published": str(post.get("published") or ""),
        "url": post_url,
        "sub_dir": sub_dir,
        "items": items,
        "external_links": external_links,
        "image_count": image_count,
        "video_count": video_count,
    }


def _is_cf_html_interstitial(resp: Any) -> bool:
    headers = getattr(resp, "headers", {}) or {}
    if "challenge" in str(headers.get("cf-mitigated", "")).lower():
        return True
    content = getattr(resp, "content", b"") or b""
    head = content[:3000].lower()
    return (
        b"just a moment" in head
        or b"cf-browser-verification" in head
        or b"cf_chl_" in head
    )


async def _fetch_coomer_json(path_and_query: str, timeout: float = 20.0) -> Tuple[Any, str]:
    """Fetch JSON from Coomer REST API with mirror rotation and HostLimiter throttle handling."""
    global _active_host
    mirrors = MIRRORS.get(SITE_KEY) or [DEFAULT_HOST]
    order: List[str] = []
    for h in [_active_host, *mirrors]:
        if h and h in mirrors and h not in order:
            order.append(h)
    if not order:
        order = list(mirrors)

    cf_hosts: List[str] = []
    last_error: Optional[Exception] = None

    for host in order:
        target = f"https://{host}{path_and_query}"
        headers = {
            "User-Agent": DEFAULT_USER_AGENT,
            "Accept": COOMER_ACCEPT_HEADER,
            "Referer": f"https://{host}/",
        }
        for attempt in range(3):
            resp = None
            try:
                async with host_limiter.acquire(target, site_key=SITE_KEY):
                    resp = await interactive_pool.get(target, headers=headers, timeout=timeout)
            except Exception as exc:
                last_error = exc
                if attempt < 2:
                    await asyncio.sleep(0.3 * (attempt + 1))
                continue

            status = getattr(resp, "status_code", 0)
            if status in (429, 503):
                host_limiter.record_throttle(target, status, site_key=SITE_KEY)
                last_error = RuntimeError(f"Coomer HTTP {status} for {target}")
                continue
            if _is_cf_html_interstitial(resp):
                if host not in cf_hosts:
                    cf_hosts.append(host)
                break
            if status == 404:
                raise KeyError(f"Coomer resource not found: {path_and_query}")
            if status >= 400:
                last_error = RuntimeError(f"Coomer HTTP {status} for {target}")
                break

            try:
                data = resp.json()
            except Exception as exc:
                last_error = exc
                break

            host_limiter.record_success(target, site_key=SITE_KEY)
            _active_host = host
            return data, host

    if cf_hosts:
        primary_cf = mirrors[0] if mirrors and mirrors[0] in cf_hosts else cf_hosts[0]
        raise CfChallengeRequiredError(primary_cf, f"https://{primary_cf}{path_and_query}")

    if last_error is not None:
        raise MirrorsBlockedError(f"https://{order[0]}{path_and_query}", host=order[0]) from last_error
    raise MirrorsBlockedError(f"https://{order[0]}{path_and_query}", host=order[0])


def _try_load_creators_from_disk() -> Optional[Tuple[List[CompactCreator], Dict[Tuple[str, str], str], str, float]]:
    cache_path = _CREATORS_DISK_CACHE_PATH
    if not cache_path or not os.path.exists(cache_path):
        return None
    try:
        with gzip.open(cache_path, "rt", encoding="utf-8") as fh:
            payload = json.load(fh)
        if not isinstance(payload, dict):
            return None
        ts = float(payload.get("ts") or 0.0)
        age = time.time() - ts
        if age < 0.0 or age >= CREATORS_TTL_SEC:
            return None
        raw_items = payload.get("items")
        if not isinstance(raw_items, list):
            return None

        mirrors = MIRRORS.get(SITE_KEY) or [DEFAULT_HOST]
        host = str(payload.get("host") or DEFAULT_HOST).strip()
        if host not in mirrors:
            host = mirrors[0]

        items: List[CompactCreator] = []
        idx: Dict[Tuple[str, str], str] = {}
        for row in raw_items:
            if not isinstance(row, (list, tuple)) or len(row) < 5:
                continue
            cid = str(row[0] or "").strip()
            cname = str(row[1] or cid).strip() or cid
            csvc = str(row[2] or "").strip()
            if not cid or not csvc:
                continue
            cfav = int(row[3] or 0)
            cupd = int(row[4] or 0)
            name_lower = cname.lower()
            if name_lower == cname:
                name_lower = cname
            compact = CompactCreator(
                id=cid,
                name=cname,
                service=sys.intern(csvc),
                favorited=cfav,
                updated=cupd,
                name_lower=name_lower,
            )
            items.append(compact)
            idx[(sys.intern(csvc.lower()), cid.lower())] = cname
        if raw_items and not items:
            return None
        return items, idx, host, age
    except Exception:
        return None


def _save_creators_to_disk(items: List[CompactCreator], host: str) -> None:
    cache_path = _CREATORS_DISK_CACHE_PATH
    if not cache_path:
        return
    parent = os.path.dirname(cache_path) or "."
    tmp_path = f"{cache_path}.{os.getpid()}.tmp"
    try:
        os.makedirs(parent, exist_ok=True)
        payload = {
            "ts": time.time(),
            "host": host,
            "items": [[c.id, c.name, c.service, c.favorited, c.updated] for c in items],
        }
        with gzip.open(tmp_path, "wt", encoding="utf-8", compresslevel=5) as fh:
            json.dump(payload, fh, separators=(",", ":"))
        os.replace(tmp_path, cache_path)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
        except OSError:
            pass


async def _load_creators() -> Tuple[List[CompactCreator], str]:
    global _creators_cache, _creators_ts, _creators_host
    now = time.monotonic()
    if _creators_cache is not None and (now - _creators_ts) < CREATORS_TTL_SEC:
        return _creators_cache, _creators_host

    async with _get_creators_lock():
        now = time.monotonic()
        if _creators_cache is not None and (now - _creators_ts) < CREATORS_TTL_SEC:
            return _creators_cache, _creators_host

        disk_hit = await run_cpu(_try_load_creators_from_disk)
        if disk_hit is not None:
            items, idx, host, age = disk_hit
            _creators_cache = items
            _creators_ts = time.monotonic() - age
            _creators_host = host
            _creator_name_index.clear()
            _creator_name_index.update(idx)
            return _creators_cache, _creators_host

        raw_list, host = await _fetch_coomer_json("/api/v1/creators", timeout=35.0)
        if not isinstance(raw_list, list):
            raise RuntimeError("Unexpected Coomer creators payload")

        def _build() -> Tuple[List[CompactCreator], Dict[Tuple[str, str], str]]:
            items: List[CompactCreator] = []
            idx: Dict[Tuple[str, str], str] = {}
            for row in raw_list:
                if not isinstance(row, dict):
                    continue
                compact = _to_compact_creator(row)
                if compact is None:
                    continue
                items.append(compact)
                idx[(sys.intern(compact.service.lower()), compact.id.lower())] = compact.name
            return items, idx

        items, idx = await run_cpu(_build)
        del raw_list
        _creators_cache = items
        _creators_ts = time.monotonic()
        _creators_host = host
        _creator_name_index.clear()
        _creator_name_index.update(idx)
        await run_cpu(_save_creators_to_disk, items, host)
        return _creators_cache, _creators_host


async def search_creators(
    query: str = "",
    service: str = "",
    sort: str = "favorited",
    page: int = 1,
    limit: int = CREATORS_PAGE_SIZE,
) -> Dict[str, Any]:
    """Search and paginate the TTL-cached Coomer creator directory."""
    creators, host = await _load_creators()
    q = (query or "").strip().lower()
    svc = (service or "").strip().lower()
    if svc == "all":
        svc = ""
    sort_key = (sort or "favorited").strip().lower()
    p = max(1, int(page))
    page_size = max(1, min(100, int(limit)))

    def _filter_and_slice() -> Tuple[List[Dict[str, Any]], int]:
        filtered = creators
        if svc:
            filtered = [c for c in filtered if c.service.lower() == svc]
        if q:
            terms = q.split()
            matched: List[Tuple[int, CompactCreator]] = []
            for c in filtered:
                name_l = c.name_lower
                id_l = c.id.lower()
                if all(t in name_l or t in id_l for t in terms):
                    if name_l == q or id_l == q:
                        rank = 0
                    elif name_l.startswith(q) or id_l.startswith(q):
                        rank = 1
                    else:
                        rank = 2
                    matched.append((rank, c))
            if sort_key == "updated":
                matched.sort(key=lambda pair: (pair[0], -pair[1].updated, -pair[1].favorited))
            else:
                matched.sort(key=lambda pair: (pair[0], -pair[1].favorited, -pair[1].updated))
            ordered = [pair[1] for pair in matched]
        else:
            if sort_key == "updated":
                ordered = sorted(filtered, key=lambda c: (-c.updated, -c.favorited))
            else:
                ordered = sorted(filtered, key=lambda c: (-c.favorited, -c.updated))

        offset = (p - 1) * page_size
        page_slice = ordered[offset : offset + page_size]
        return [_hydrate_creator(c, host=host) for c in page_slice], len(ordered)

    page_items, total = await run_cpu(_filter_and_slice)
    offset = (p - 1) * page_size
    return {
        "query": (query or "").strip(),
        "service": svc,
        "sort": sort_key,
        "page": p,
        "total": total,
        "items": page_items,
        "has_more": (offset + len(page_items)) < total,
    }


async def fetch_recent_posts(query: str = "", page: int = 1) -> Dict[str, Any]:
    """Fetch paginated recent posts (or global post search) from Coomer JSON API."""
    p = max(1, int(page))
    q = (query or "").strip()
    offset = (p - 1) * POSTS_PAGE_SIZE
    params: Dict[str, str] = {"o": str(offset)}
    if q:
        params["q"] = q
    data, host = await _fetch_coomer_json(f"/api/v1/posts?{urlencode(params)}")
    raw_posts = data.get("posts") if isinstance(data, dict) else data
    if not isinstance(raw_posts, list):
        raw_posts = []

    items = [normalize_post_summary(row, host=host) for row in raw_posts if isinstance(row, dict)]
    true_count = int(data.get("true_count") or 0) if isinstance(data, dict) else 0
    has_more = (offset + len(raw_posts)) < true_count if true_count > 0 else len(raw_posts) >= POSTS_PAGE_SIZE
    return {
        "page": p,
        "query": q,
        "items": items,
        "has_more": has_more,
    }


async def _resolve_creator_profile(
    service: str,
    user_id: str,
    host: str,
) -> Dict[str, Any]:
    cached_name = _creator_name_index.get((service.lower(), user_id.lower()), "")
    try:
        prof, _h = await _fetch_coomer_json(
            f"/api/v1/{quote(service, safe='')}/user/{quote(user_id, safe='')}/profile",
            timeout=15.0,
        )
        if isinstance(prof, dict):
            name = _clean_text(prof.get("name") or cached_name or user_id) or user_id
            _creator_name_index[(service.lower(), user_id.lower())] = name
            return {
                "id": str(prof.get("id") or user_id),
                "name": name,
                "service": str(prof.get("service") or service),
                "indexed": 0,
                "updated": 0,
                "favorited": 0,
                "post_count": int(prof.get("post_count") or 0),
                "avatar": _creator_avatar_url(service, user_id, host),
                "url": f"https://{host}/{service}/user/{user_id}",
            }
    except Exception:
        pass
    return {
        "id": user_id,
        "name": cached_name or user_id,
        "service": service,
        "indexed": 0,
        "updated": 0,
        "favorited": 0,
        "post_count": 0,
        "avatar": _creator_avatar_url(service, user_id, host),
        "url": f"https://{host}/{service}/user/{user_id}",
    }


async def fetch_creator_posts(
    service: str,
    user_id: str,
    query: str = "",
    page: int = 1,
) -> Dict[str, Any]:
    """Fetch creator profile and paginated posts list."""
    svc = (service or "").strip()
    uid = (user_id or "").strip()
    if not svc or not uid:
        raise KeyError("Missing Coomer service or user id")

    p = max(1, int(page))
    q = (query or "").strip()
    offset = (p - 1) * POSTS_PAGE_SIZE
    params: Dict[str, str] = {"o": str(offset)}
    if q:
        params["q"] = q

    posts_path = f"/api/v1/{quote(svc, safe='')}/user/{quote(uid, safe='')}/posts?{urlencode(params)}"
    raw_posts, host = await _fetch_coomer_json(posts_path)
    creator = await _resolve_creator_profile(svc, uid, host)

    if not isinstance(raw_posts, list):
        raw_posts = raw_posts.get("posts", []) if isinstance(raw_posts, dict) else []

    _creator_name_index.setdefault((svc.lower(), uid.lower()), creator["name"])
    items = [
        normalize_post_summary(row, host=host, creator_name_lookup=_creator_name_index)
        for row in raw_posts
        if isinstance(row, dict)
    ]
    total_posts = int(creator.get("post_count") or 0)
    has_more = (offset + len(raw_posts)) < total_posts if (total_posts > 0 and not q) else len(raw_posts) >= POSTS_PAGE_SIZE
    return {
        "creator": creator,
        "page": p,
        "query": q,
        "items": items,
        "has_more": has_more,
    }


async def fetch_post_detail(service: str, user_id: str, post_id: str) -> Dict[str, Any]:
    """Fetch and normalize a single Coomer post with native media + external links."""
    svc = (service or "").strip()
    uid = (user_id or "").strip()
    pid = (post_id or "").strip()
    if not svc or not uid or not pid:
        raise KeyError("Missing Coomer service, user id, or post id")

    payload, host = await _fetch_coomer_json(
        f"/api/v1/{quote(svc, safe='')}/user/{quote(uid, safe='')}/post/{quote(pid, safe='')}"
    )
    if not isinstance(payload, dict):
        raise RuntimeError("Unexpected Coomer post detail payload")

    creator_name = _creator_name_index.get((svc.lower(), uid.lower()), "")
    if not creator_name:
        prof = await _resolve_creator_profile(svc, uid, host)
        creator_name = prof.get("name") or uid

    return await run_cpu(normalize_post_detail, payload, host, creator_name)
