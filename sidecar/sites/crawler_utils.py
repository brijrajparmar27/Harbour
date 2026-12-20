import asyncio
import contextvars
import html
import os
import re
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple
from urllib.parse import urlsplit, urlunsplit

from http_pools import DEFAULT_USER_AGENT, host_limiter, interactive_pool, runtime_config
from sites.manifest import MIRRORS, site_key_from_url

_active_hosts: Dict[str, str] = {}
_CODE_RE = re.compile(r"([a-zA-Z]{2,6}[ _\-]?\d{3,6})")
_XHAMSTER_NUMBERED_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)?xhamster\d+\.(?:com|desi)$")
_fetch_overrides: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "_fetch_overrides", default=None
)


@contextmanager
def fetch_overrides_context(
    *,
    timeout: Optional[float] = None,
    max_retries_per_host: Optional[int] = None,
) -> Iterator[None]:
    """Temporarily override `fetch_with_mirrors` timeout/retry budget for the current async context."""
    current = dict(_fetch_overrides.get() or {})
    if timeout is not None:
        current["timeout"] = float(timeout)
    if max_retries_per_host is not None:
        current["max_retries_per_host"] = max(1, int(max_retries_per_host))
    token = _fetch_overrides.set(current)
    try:
        yield
    finally:
        _fetch_overrides.reset(token)


class MirrorsBlockedError(Exception):
    def __init__(self, url: str, host: str = "") -> None:
        self.url = url
        self.host = host or urlsplit(url).netloc
        super().__init__(f"All mirrors blocked for {url}")


class GeoBlockedError(MirrorsBlockedError):
    """Raised when reachable mirrors explicitly reject access due to regional/geo restrictions."""

    def __init__(self, url: str, host: str = "") -> None:
        self.url = url
        self.host = host or urlsplit(url).netloc
        Exception.__init__(self, f"Geo-blocked or restricted in your region for {url}")


class CfChallengeRequiredError(Exception):
    def __init__(self, host: str, url: str = "") -> None:
        self.host = host
        self.url = url
        super().__init__(f"Cloudflare challenge required for {host}")


def extract_video_code(text: str) -> str:
    m = _CODE_RE.search(text or "")
    if not m:
        return ""
    return m.group(1).upper().replace(" ", "").replace("_", "-")


def swap_host(url: str, host: str) -> str:
    p = urlsplit(url)
    return urlunsplit((p.scheme or "https", host, p.path, p.query, p.fragment))


def _host_matches_mirrors(host: str, mirrors: List[str]) -> bool:
    """Return True when `host` equals or is a strict subdomain of an allowed mirror."""
    h = (host or "").strip().lower().split(":", 1)[0]
    if not h:
        return True
    for m in mirrors:
        ml = (m or "").strip().lower().split(":", 1)[0]
        if ml and (h == ml or h.endswith("." + ml)):
            return True
    return False


def normalize_url_host(url: str, site_key: str = "") -> str:
    """Map mobile/regional subdomains (e.g. `m.pornhub.com`, `m.xhamster.com`) to `mirrors[0]`."""
    raw = str(url or "").strip()
    if not raw:
        return raw
    parsed = urlsplit(raw)
    host = (parsed.netloc or "").strip().lower().split(":", 1)[0]
    if not host:
        return raw
    key = (site_key or site_key_from_url(raw)).strip().lower()
    mirrors = MIRRORS.get(key) or []
    if not mirrors:
        return raw
    mirror_set = {m.strip().lower() for m in mirrors if m}
    if host in mirror_set:
        return raw
    if _host_matches_mirrors(host, mirrors) or (
        key == "xhamster" and bool(_XHAMSTER_NUMBERED_HOST_RE.match(host))
    ):
        return swap_host(raw, mirrors[0])
    return raw


_GEO_BLOCK_PHRASES: Tuple[bytes, ...] = (
    b"not available in your country",
    b"not available in your region",
    b"unavailable in your country",
    b"unavailable in your region",
    b"service is unavailable in your region",
    b"service is not available in your region",
    b"service is not available in your country",
    b"blocked in your country",
    b"blocked in your region",
    b"access from your country is restricted",
    b"access from your region is restricted",
    b"restricted in your country",
    b"restricted in your region",
    b"geo-blocked",
    b"geoblocked",
    b"this website is not available in your",
    b"this site is not available in your",
    b"content is not available in your country",
    b"content is not available in your region",
)


def _has_cf_challenge_markers(resp: Any) -> bool:
    headers = getattr(resp, "headers", {}) or {}
    cf_mitigated = headers.get("cf-mitigated")
    if cf_mitigated is None and isinstance(headers, dict):
        for k, v in headers.items():
            if str(k).lower() == "cf-mitigated":
                cf_mitigated = v
                break
    if "challenge" in str(cf_mitigated or "").lower():
        return True
    content = getattr(resp, "content", b"") or b""
    if not content:
        text = getattr(resp, "text", "") or ""
        if isinstance(text, str) and text:
            content = text.encode("utf-8", "ignore")
    head = content[:8192].lower()
    return (
        b"just a moment" in head
        or b"cf-browser-verification" in head
        or b"cf_chl_" in head
    )


def is_geo_blocked_response(resp: Any) -> bool:
    """Return True for HTTP 451 or non-CF 403/200 landing pages with explicit geo-block notices."""
    if _has_cf_challenge_markers(resp):
        return False
    status = getattr(resp, "status_code", 0)
    if status == 451:
        return True
    if status not in (200, 403):
        return False
    content = getattr(resp, "content", b"") or b""
    if not content:
        text = getattr(resp, "text", "") or ""
        if isinstance(text, str) and text:
            content = text.encode("utf-8", "ignore")
    if not content:
        return False
    # Guard against false positives on full catalog 200 pages that happen to mention a phrase in a title.
    if status == 200 and len(content) > 200_000:
        return False
    head = content[:65536].lower()
    return any(phrase in head for phrase in _GEO_BLOCK_PHRASES)


def is_cf_interstitial(resp: Any) -> bool:
    status = getattr(resp, "status_code", 0)
    if status in (403, 429, 503):
        return True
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


async def fetch_with_mirrors(
    url: str,
    site_key: str,
    validate: Callable[[Any], Any],
    *,
    timeout: Optional[float] = None,
    max_retries_per_host: Optional[int] = None,
    headers_factory: Optional[Callable[[str], Dict[str, str]]] = None,
    cookies_factory: Optional[Callable[[str], Dict[str, str]]] = None,
    http_version: Optional[Any] = None,
) -> Tuple[Optional[Any], Optional[str], str]:
    """Async mirror-rotating GET using InteractivePool.

    Returns (resp, host, reason):
      'ok'      -> validated response (including validated non-200 pages such as 404 empty search)
      'empty'   -> at least one non-CF page returned but validate() returned False
      'blocked' -> every mirror was CF-interstitial or transport failure
    """
    ctx = _fetch_overrides.get() or {}
    ctx_timeout = ctx.get("timeout")
    if timeout is None:
        effective_timeout = float(ctx_timeout) if ctx_timeout is not None else 10.0
    elif ctx_timeout is not None:
        effective_timeout = min(float(timeout), float(ctx_timeout))
    else:
        effective_timeout = float(timeout)

    ctx_retries = ctx.get("max_retries_per_host")
    if max_retries_per_host is not None:
        retries = max(1, int(max_retries_per_host))
    elif ctx_retries is not None:
        retries = max(1, int(ctx_retries))
    else:
        retries = 2

    mirrors = MIRRORS.get(site_key) or [urlsplit(url).netloc]
    orig = urlsplit(url).netloc.lower().split(":", 1)[0]
    active = _active_hosts.get(site_key)
    ov_default = runtime_config.get_cf_override(site_key, orig)
    persisted_host = ov_default.get("active_host") if ov_default else ""

    if orig in mirrors and (active or persisted_host):
        raw_candidates = [active, persisted_host, orig, *mirrors]
    else:
        raw_candidates = [orig, active, persisted_host, *mirrors]

    order: List[str] = []
    for h in raw_candidates:
        if h and h in mirrors and h not in order:
            order.append(h)
    if not order:
        order = list(mirrors)

    saw_real = False
    cf_hosts: List[str] = []
    geo_blocked_hosts: List[str] = []

    for host in order:
        target = swap_host(url, host)
        base_hdrs = dict(headers_factory(host) or {}) if headers_factory else {}
        base_cookies = dict(cookies_factory(host) or {}) if cookies_factory else {}

        ov = runtime_config.get_cf_override(site_key, host)
        trials: List[Tuple[Dict[str, str], Optional[Dict[str, str]]]] = []
        if ov:
            h2 = dict(base_hdrs)
            if ov.get("user_agent"):
                h2["User-Agent"] = ov["user_agent"]
            elif "User-Agent" not in h2:
                h2["User-Agent"] = DEFAULT_USER_AGENT
            ck = dict(base_cookies)
            ck.update(ov.get("cookies") or {})
            trials.append((h2, ck or None))
        trials.append((base_hdrs, base_cookies or None))

        resp = None
        for hdrs, cookies in trials:
            r = None
            for _attempt in range(retries):
                try:
                    async with host_limiter.acquire(target, site_key=site_key):
                        get_kwargs: Dict[str, Any] = {
                            "headers": hdrs or None,
                            "cookies": cookies,
                            "timeout": effective_timeout,
                        }
                        if http_version is not None:
                            get_kwargs["http_version"] = http_version
                        r = await interactive_pool.get(target, **get_kwargs)
                    break
                except Exception:
                    r = None
            if r is None:
                continue
            status = getattr(r, "status_code", 0)
            if status in (429, 503):
                host_limiter.record_throttle(target, status, site_key=site_key)
            elif status and status < 400:
                host_limiter.record_success(target, site_key=site_key)
            if is_geo_blocked_response(r):
                resp = r
                break
            if is_cf_interstitial(r):
                if host not in cf_hosts:
                    cf_hosts.append(host)
                resp = r
                continue
            resp = r
            break

        if resp is None:
            continue
        if is_geo_blocked_response(resp):
            if host not in geo_blocked_hosts:
                geo_blocked_hosts.append(host)
            continue
        if is_cf_interstitial(resp):
            if host not in cf_hosts:
                cf_hosts.append(host)
            continue

        try:
            final_host = urlsplit(str(resp.url)).netloc
        except Exception:
            final_host = host
        if final_host and not _host_matches_mirrors(final_host, mirrors):
            continue

        saw_real = True
        try:
            res = validate(resp)
            ok = await res if asyncio.iscoroutine(res) else bool(res)
        except Exception:
            ok = False

        if ok:
            _active_hosts[site_key] = host
            return resp, host, "ok"

    if not saw_real and cf_hosts:
        primary_cf_host = mirrors[0] if mirrors and mirrors[0] in cf_hosts else cf_hosts[0]
        raise CfChallengeRequiredError(primary_cf_host, url)

    if not saw_real and geo_blocked_hosts:
        primary_geo_host = (
            mirrors[0] if mirrors and mirrors[0] in geo_blocked_hosts else geo_blocked_hosts[0]
        )
        raise GeoBlockedError(url, primary_geo_host)

    return None, None, ("empty" if saw_real else "blocked")


_WINDOWS_FILENAME_TRANSLATION = str.maketrans({
    "<": "＜",
    ">": "＞",
    ":": "：",
    '"': "＂",
    "/": "／",
    "\\": "＼",
    "|": "｜",
    "?": "？",
    "*": "＊",
})
_WINDOWS_RESERVED_NAMES = {
    "CON",
    "PRN",
    "AUX",
    "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


def sanitize_filename(value: str) -> str:
    """Make a title portable across Windows, macOS, and Linux filesystems."""
    name = html.unescape(str(value or ""))
    name = re.sub(r"[\x00-\x1f\x7f]", " ", name)
    name = name.translate(_WINDOWS_FILENAME_TRANSLATION).strip()
    name = re.sub(r"\s+", " ", name).strip()

    trailing_dots = len(name) - len(name.rstrip("."))
    if trailing_dots:
        name = name[:-trailing_dots] + "．" * trailing_dots

    stem = name.split(".", 1)[0].upper()
    if stem in _WINDOWS_RESERVED_NAMES:
        name = "_" + name

    if not name:
        name = "video"

    # Cap UTF-8 component length safely below 255 bytes (leaving room for .fmp4.part)
    encoded = name.encode("utf-8")
    if len(encoded) > 200:
        lo, hi = 0, len(name)
        best = "video"
        while lo <= hi:
            mid = (lo + hi) // 2
            cand = name[:mid].rstrip()
            if len(cand.encode("utf-8")) <= 200:
                best = cand
                lo = mid + 1
            else:
                hi = mid - 1
        name = best or "video"
    return name


def resolve_unique_output_paths(dest_dir: str, title: str, mode: str = "hls_ts") -> Tuple[str, str]:
    """Return non-colliding (output_path, part_path) in dest_dir."""
    os.makedirs(dest_dir, exist_ok=True)
    base = sanitize_filename(title)
    part_suffix = ".fmp4.part" if mode == "hls_fmp4" else (".mp4.part" if mode.startswith("mp4") else ".ts.part")

    candidate_base = base
    counter = 1
    while True:
        out_path = os.path.join(dest_dir, f"{candidate_base}.mp4")
        part_path = os.path.join(dest_dir, f"{candidate_base}{part_suffix}")
        if not os.path.exists(out_path):
            return out_path, part_path
        counter += 1
        candidate_base = f"{base} ({counter})"


def unpack_js_eval(script_text: str) -> Optional[str]:
    """Decode Dean Edwards p,a,c,k,e,d packer."""
    match = re.search(
        r"eval\(function\(p,a,c,k,e,d\)\{.*?\}\('(.*?)',\s*(\d+),\s*(\d+),\s*'([^']*)'\s*\.split\('\|'\)",
        script_text,
        re.DOTALL,
    )
    if not match:
        return None
    packed, a, c, keys_str = (
        match.group(1),
        int(match.group(2)),
        int(match.group(3)),
        match.group(4).split("|"),
    )
    if a <= 1 or c < 0 or c > 200000:
        return None

    def to_base(n: int, base: int) -> str:
        digits = "0123456789abcdefghijklmnopqrstuvwxyz"
        if n == 0:
            return "0"
        s = ""
        while n:
            s = digits[n % base] + s
            n //= base
        return s

    lookup = {
        to_base(i, a): (keys_str[i] if i < len(keys_str) and keys_str[i] else to_base(i, a))
        for i in range(c)
    }
    return re.sub(r"\b(\w+)\b", lambda m: lookup.get(m.group(0), m.group(0)), packed)


def select_m3u8_variant(playlists: List[Any], resolution_pref: str = "best") -> Any:
    """Pick the best matching m3u8 variant playlist for resolution_pref."""
    if not playlists:
        return None
    pref = str(resolution_pref or "best").strip().lower()

    def _height(pl: Any) -> int:
        res = getattr(getattr(pl, "stream_info", None), "resolution", None)
        if res and len(res) >= 2 and res[1]:
            return int(res[1])
        return 0

    def _bw(pl: Any) -> int:
        bw = getattr(getattr(pl, "stream_info", None), "bandwidth", 0)
        return int(bw or 0)

    res_map = {
        "4k": 2160, "2160": 2160, "2160p": 2160,
        "2k": 1440, "1440": 1440, "1440p": 1440,
        "1080": 1080, "1080p": 1080,
        "720": 720, "720p": 720,
        "480": 480, "480p": 480,
        "360": 360, "360p": 360,
        "240": 240, "240p": 240,
    }
    if pref in res_map:
        target = res_map[pref]
        exact = [p for p in playlists if _height(p) == target]
        if exact:
            return max(exact, key=_bw)
        below_or_eq = [p for p in playlists if 0 < _height(p) <= target]
        if below_or_eq:
            return max(below_or_eq, key=lambda p: (_height(p), _bw(p)))

    if pref == "lowest":
        return min(playlists, key=lambda p: (_height(p) or 999999, _bw(p)))

    return max(playlists, key=lambda p: (_height(p), _bw(p)))


def select_mp4_source(sources: List[Dict[str, Any]], resolution_pref: str = "best") -> Optional[Dict[str, Any]]:
    """Pick the best matching direct MP4 source dict {url, height, label}."""
    valid = [s for s in (sources or []) if s.get("url")]
    if not valid:
        return None
    pref = str(resolution_pref or "best").strip().lower()

    def _h(s: Dict[str, Any]) -> int:
        try:
            return int(s.get("height") or 0)
        except (TypeError, ValueError):
            return 0

    res_map = {
        "4k": 2160, "2160": 2160, "2160p": 2160,
        "2k": 1440, "1440": 1440, "1440p": 1440,
        "1080": 1080, "1080p": 1080,
        "720": 720, "720p": 720,
        "480": 480, "480p": 480,
        "360": 360, "360p": 360,
        "240": 240, "240p": 240,
    }
    if pref in res_map:
        target = res_map[pref]
        exact = [s for s in valid if _h(s) == target]
        if exact:
            return exact[0]
        below = [s for s in valid if 0 < _h(s) <= target]
        if below:
            return max(below, key=_h)

    if pref == "lowest":
        return min(valid, key=lambda s: (_h(s) or 999999))

    return max(valid, key=_h)
