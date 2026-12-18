import html
import re
from typing import Any, Dict, List, Optional, Tuple, Union
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from sites.crawler_utils import extract_video_code

KVS_HASH_LENGTH = 32

_FLASHVAR_FIELD_RE = re.compile(
    r"([A-Za-z0-9_]+)\s*:\s*(['\"])((?:\\.|(?!\2).)*)\2"
)


def _clean_text(value: str) -> str:
    return " ".join(html.unescape(str(value or "")).replace("\xa0", " ").split())


def extract_kvs_list_videos(
    html_content: Union[bytes, str],
    *,
    site_name: str,
    base_url: str,
    extract_code: bool = False,
    skip_private: bool = False,
    container_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Extract normalized VideoCard dicts from standard KVS `list_videos` HTML grids."""
    soup = BeautifulSoup(html_content, "lxml")
    if container_id:
        container = soup.find("div", id=container_id)
        if container is None:
            return []
    else:
        container = (
            soup.find("div", id=lambda x: isinstance(x, str) and x.startswith("list_videos"))
            or soup.select_one(".list-videos")
            or soup
        )

    cards = container.select("div.video-img-box, div.video-item, div.item, article.item")
    videos: List[Dict[str, Any]] = []
    seen = set()

    for card in cards:
        if skip_private:
            classes = card.get("class") or []
            if "private" in classes or card.select_one(".ico-private, .line-private"):
                continue

        link_el = card.select_one("p.inf a[href], div.detail h6 a[href], a.thumb[href], a[href]")
        if link_el is None:
            continue
        raw_href = (link_el.get("href") or "").strip()
        if not raw_href or raw_href.startswith("#") or raw_href.startswith("javascript:"):
            continue
        video_url = urljoin(base_url, raw_href)
        if video_url in seen:
            continue
        seen.add(video_url)

        title_el = card.select_one("p.inf a, strong.title, .title, div.detail h6 a")
        title = _clean_text(
            (title_el.get_text(" ", strip=True) if title_el else "")
            or link_el.get("title")
            or link_el.get_text(" ", strip=True)
        )
        if not title:
            img_for_alt = card.select_one("img")
            title = _clean_text(img_for_alt.get("alt") or "") if img_for_alt else ""
        if not title:
            continue

        img_el = card.select_one("img")
        thumb = ""
        if img_el is not None:
            for attr in ("data-original", "data-src", "data-webp", "data-lazy-src", "src"):
                val = (img_el.get(attr) or "").strip()
                if val and not val.startswith("data:"):
                    thumb = urljoin(base_url, val)
                    break

        dur_el = card.select_one(".durations, .duration, span.label, .video-duration")
        duration = _clean_text(dur_el.get_text(" ", strip=True)) if dur_el else ""

        views_el = card.select_one(".viewsthumb, .views, .video-views")
        views = _clean_text(views_el.get_text(" ", strip=True)) if views_el else ""

        date_el = card.select_one(".added, .date, ul.list-unstyled li")
        date_text = _clean_text(date_el.get_text(" ", strip=True)) if date_el else ""

        item: Dict[str, Any] = {
            "url": video_url,
            "site_name": site_name,
            "title": title,
            "thumbnail": thumb,
            "duration": duration,
        }
        if extract_code:
            code = extract_video_code(title) or extract_video_code(video_url)
            if code:
                item["code"] = code
        if views:
            item["views"] = views
        if date_text:
            item["date"] = date_text
        videos.append(item)

    return videos


def extract_kt_player_flashvars(html_text: str) -> Dict[str, str]:
    """Parse `flashvars = { ... }` or inline `kt_player(...)` key/value pairs from a KVS watch page."""
    if not html_text:
        return {}
    block_m = re.search(r"flashvars\s*=\s*\{(.*?)\}\s*;", html_text, re.DOTALL)
    if block_m:
        scope = block_m.group(1)
    else:
        obj_m = re.search(
            r"kt_player\s*\(.*?\{([^{}]*video_url\s*:\s*['\"][^{}]*)\}",
            html_text,
            re.DOTALL,
        ) or re.search(
            r"\{([^{}]*video_url\s*:\s*['\"][^{}]*)\}",
            html_text,
            re.DOTALL,
        )
        scope = obj_m.group(1) if obj_m else html_text
    out: Dict[str, str] = {}
    for m in _FLASHVAR_FIELD_RE.finditer(scope):
        key = m.group(1).strip()
        val = m.group(3).replace("\\/", "/").strip()
        if key not in out:
            out[key] = val
    return out


def kvs_get_license_token(license_code: str) -> List[int]:
    """Derive the 16-digit KVS permutation token from `license_code`."""
    digits = "".join(ch for ch in str(license_code or "") if ch.isdigit())
    if len(digits) < 2:
        return []
    license_values = [int(ch) for ch in digits]
    modlicense = digits.replace("0", "1")
    center = len(modlicense) // 2
    fronthalf = int(modlicense[: center + 1])
    backhalf = int(modlicense[center:])
    mod_str = str(4 * abs(fronthalf - backhalf))[: center + 1]
    if not mod_str:
        return []

    token: List[int] = []
    # KVS 15-digit codes iterate index 0..center (inclusive) with offsets (0, center);
    # 16-digit codes iterate index 0..center-1 with offsets (0, center).
    span = center + 1 if len(digits) % 2 == 1 else center
    for offset in (0, center):
        for idx in range(span):
            val_idx = idx + offset
            if val_idx >= len(license_values):
                break
            mod_digit = int(mod_str[idx % len(mod_str)])
            token.append((license_values[val_idx] + mod_digit) % 10)
    return token


def descramble_kvs_url(video_url: str, license_code: str) -> str:
    """Decode KVS `function/0/` obfuscated video URLs using `license_code`."""
    raw = str(video_url or "").strip()
    if not raw.startswith("function/0/"):
        return raw

    real_url = raw[len("function/0/") :]
    if not license_code:
        return real_url

    token = kvs_get_license_token(license_code)
    if not token:
        return real_url

    url_parts = real_url.split("/")
    hash_idx = -1
    for i, part in enumerate(url_parts):
        if len(part) >= KVS_HASH_LENGTH and re.fullmatch(r"[0-9a-fA-F]+", part[:KVS_HASH_LENGTH]):
            hash_idx = i
            break
    if hash_idx == -1:
        return real_url

    segment = url_parts[hash_idx]
    chars = list(segment[:KVS_HASH_LENGTH])
    extra = segment[KVS_HASH_LENGTH:]

    for idx in range(KVS_HASH_LENGTH - 1, -1, -1):
        swap_pos = idx
        for sub_idx in range(idx, len(token)):
            swap_pos += token[sub_idx]
        swap_pos %= KVS_HASH_LENGTH
        chars[idx], chars[swap_pos] = chars[swap_pos], chars[idx]

    url_parts[hash_idx] = "".join(chars) + extra
    return "/".join(url_parts)


def extract_kvs_sources(
    html_text: str,
    base_url: str = "",
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Extract and descramble all KVS flashvars sources into (hls_sources, mp4_sources)."""
    fv = extract_kt_player_flashvars(html_text)
    license_code = fv.get("license_code", "")
    candidates = [
        ("video_url", "video_url_text"),
        ("video_alt_url", "video_alt_url_text"),
        ("video_alt_url2", "video_alt_url2_text"),
        ("video_alt_url3", "video_alt_url3_text"),
    ]
    hls_sources: List[Dict[str, Any]] = []
    mp4_sources: List[Dict[str, Any]] = []
    seen = set()
    for url_key, label_key in candidates:
        raw_url = fv.get(url_key, "")
        if not raw_url:
            continue
        descrambled = descramble_kvs_url(raw_url, license_code)
        full_url = urljoin(base_url, descrambled) if base_url else descrambled
        if not full_url.startswith(("http://", "https://")) or full_url in seen:
            continue
        seen.add(full_url)
        label = fv.get(label_key, "")
        label_low = label.lower()
        if "4k" in label_low:
            height = 2160
        elif "2k" in label_low:
            height = 1440
        else:
            m = re.search(r"(\d{3,4})", label or full_url)
            height = int(m.group(1)) if m else 0
        entry = {"url": full_url, "height": height, "label": label}
        if ".m3u8" in urlsplit(full_url).path.lower():
            hls_sources.append(entry)
        else:
            mp4_sources.append(entry)
    return hls_sources, mp4_sources


def extract_kvs_mp4_sources(html_text: str, base_url: str = "") -> List[Dict[str, Any]]:
    """Extract and descramble all `video_url` / `video_alt_url*` MP4 sources from KVS flashvars."""
    _hls, mp4_sources = extract_kvs_sources(html_text, base_url=base_url)
    return mp4_sources
