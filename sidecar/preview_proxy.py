import asyncio
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Optional, Set, Tuple
from urllib.parse import urljoin, urlsplit

import m3u8
from aiohttp import web

from cpu_pool import run_cpu, strip_fake_header_mv, strip_png_wrapper
from http_pools import (
    DEFAULT_USER_AGENT,
    host_limiter,
    interactive_pool,
    referer_for_site,
    runtime_config,
    site_request_context,
)
from qos import bulk_qos
from sites.crawler_utils import select_m3u8_variant, site_key_from_url

MAX_CACHE_BYTES = 64 * 1024 * 1024  # 64 MB LRU
IDLE_TTL_SECONDS = 180.0
PREFETCH_AHEAD = 4
LOOKAHEAD_TARGET_SEC = 8.0
LOOKAHEAD_MIN_SEGS = 2

CORS_HEADERS: Dict[str, str] = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
}

ResolveStreamFn = Callable[[str, str], Awaitable[Dict[str, Any]]]


class SegmentCache:
    """64 MB LRU in-memory segment cache keyed by (token, idx)."""

    def __init__(self, max_bytes: int = MAX_CACHE_BYTES) -> None:
        self._max_bytes = max(1024 * 1024, max_bytes)
        self._entries: "OrderedDict[Tuple[str, int], bytes]" = OrderedDict()
        self._total_bytes: int = 0

    @property
    def total_bytes(self) -> int:
        return self._total_bytes

    def get(self, token: str, idx: int) -> Optional[bytes]:
        key = (token, idx)
        val = self._entries.get(key)
        if val is not None:
            self._entries.move_to_end(key)
        return val

    def has(self, token: str, idx: int) -> bool:
        return (token, idx) in self._entries

    def put(self, token: str, idx: int, data: bytes) -> None:
        if not data:
            return
        size = len(data)
        if size > self._max_bytes:
            return
        key = (token, idx)
        old = self._entries.pop(key, None)
        if old is not None:
            self._total_bytes -= len(old)

        while self._total_bytes + size > self._max_bytes and self._entries:
            _k, evicted = self._entries.popitem(last=False)
            self._total_bytes -= len(evicted)

        self._entries[key] = data
        self._total_bytes += size

    def evict_session(self, token: str) -> int:
        removed = 0
        for key in list(self._entries.keys()):
            if key[0] == token:
                val = self._entries.pop(key)
                self._total_bytes -= len(val)
                removed += 1
        return removed

    def count_session(self, token: str) -> int:
        return sum(1 for k in self._entries if k[0] == token)

    def clear(self) -> None:
        self._entries.clear()
        self._total_bytes = 0


@dataclass
class PreviewSegment:
    idx: int
    url: str
    duration: float
    is_encrypted: bool = False
    key_idx: Optional[int] = None


@dataclass
class PreviewSession:
    token: str
    page_url: str
    site_key: str
    title: str
    mode: str  # 'hls' | 'direct'
    headers: Dict[str, str]
    needs_fake_header_strip: bool
    m3u8_url: str = ""
    direct_url: str = ""
    resolve_fn: Optional[ResolveStreamFn] = None
    resolution_pref: str = "best"
    refresh_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    playlist_text: str = ""
    segments: List[PreviewSegment] = field(default_factory=list)
    key_urls: List[str] = field(default_factory=list)
    key_cache: Dict[int, bytes] = field(default_factory=dict)
    init_url: str = ""
    init_bytes: Optional[bytes] = None
    last_requested_idx: int = -1
    last_access: float = field(default_factory=time.monotonic)
    ttl_task: Optional[asyncio.Task[Any]] = None
    inflight_tasks: Dict[int, asyncio.Task[bytes]] = field(default_factory=dict)
    background_tasks: Set[asyncio.Task[Any]] = field(default_factory=set)
    vpn_sem: asyncio.Semaphore = field(default_factory=lambda: asyncio.Semaphore(2))
    closed: bool = False


class PreviewProxyManager:
    """Stateless HLS & Direct MP4 localhost preview proxy with 64 MB LRU + 180s idle TTL."""

    def __init__(self, idle_ttl_sec: float = IDLE_TTL_SECONDS) -> None:
        self._idle_ttl_sec = idle_ttl_sec
        self._sessions: Dict[str, PreviewSession] = {}
        self.cache = SegmentCache(MAX_CACHE_BYTES)

    def _build_headers(self, session: PreviewSession, target_url: str) -> Tuple[Dict[str, str], Optional[Dict[str, str]]]:
        hdrs: Dict[str, str] = {
            "User-Agent": DEFAULT_USER_AGENT,
            **session.headers,
        }
        host = urlsplit(target_url).netloc
        ov = runtime_config.get_cf_override(session.site_key, host)
        cookies = None
        if ov:
            if ov.get("user_agent"):
                hdrs["User-Agent"] = ov["user_agent"]
            cookies = ov.get("cookies") or None
        return hdrs, cookies

    async def _fetch_bytes(self, session: PreviewSession, url: str, timeout: Optional[float] = None) -> bytes:
        hdrs, cookies = self._build_headers(session, url)
        if timeout is None:
            timeout = 45.0 if runtime_config.is_vpn_site(session.site_key, url) else 15.0
        resp = await interactive_pool.get(url, headers=hdrs, cookies=cookies, timeout=timeout)
        status = getattr(resp, "status_code", 0)
        if status >= 400:
            raise web.HTTPBadGateway(text=f"Upstream HTTP {status}", headers=CORS_HEADERS)
        return bytes(getattr(resp, "content", b"") or b"")

    async def _fetch_text(self, session: PreviewSession, url: str, timeout: Optional[float] = None) -> str:
        hdrs, cookies = self._build_headers(session, url)
        is_vpn = runtime_config.is_vpn_site(session.site_key, url)
        eff_timeout = timeout if timeout is not None else (30.0 if is_vpn else 15.0)
        last_exc: Optional[Exception] = None
        attempts = 2 if is_vpn else 1
        for attempt in range(attempts):
            try:
                resp = await interactive_pool.get(url, headers=hdrs, cookies=cookies, timeout=eff_timeout)
                status = getattr(resp, "status_code", 0)
                if status >= 400:
                    raise RuntimeError(f"Manifest HTTP {status}")
                return getattr(resp, "text", "") or ""
            except Exception as exc:
                last_exc = exc
                if attempt + 1 < attempts and "Manifest HTTP" not in str(exc):
                    continue
                raise
        raise last_exc or RuntimeError("Failed to fetch manifest")

    def _reset_ttl(self, session: PreviewSession) -> None:
        session.last_access = time.monotonic()
        if session.ttl_task is not None and not session.ttl_task.done():
            session.ttl_task.cancel()

        async def _ttl_waiter() -> None:
            try:
                await asyncio.sleep(self._idle_ttl_sec)
                if not session.closed:
                    await self.stop_session(session.token)
            except asyncio.CancelledError:
                pass

        session.ttl_task = asyncio.create_task(_ttl_waiter(), name=f"preview-ttl-{session.token[:8]}")

    def _update_lookahead_qos(self, session: PreviewSession) -> None:
        if session.closed or session.mode != "hls":
            return
        if not session.segments:
            bulk_qos.set_buffer_low(session.token, False)
            return

        start_idx = max(0, session.last_requested_idx + 1)
        end_idx = len(session.segments)
        if start_idx >= end_idx:
            # At end of stream; no further lookahead needed
            bulk_qos.set_buffer_low(session.token, False)
            return

        buffered_sec = 0.0
        buffered_segs = 0
        for idx in range(start_idx, min(end_idx, start_idx + PREFETCH_AHEAD + 2)):
            if self.cache.has(session.token, idx):
                buffered_segs += 1
                buffered_sec += max(0.0, session.segments[idx].duration or 4.0)
            else:
                break

        remaining_segs = end_idx - start_idx
        min_needed = min(LOOKAHEAD_MIN_SEGS, remaining_segs)
        is_low = buffered_segs < min_needed or (remaining_segs >= LOOKAHEAD_MIN_SEGS and buffered_sec < LOOKAHEAD_TARGET_SEC)
        bulk_qos.set_buffer_low(session.token, is_low)

    async def _load_and_rewrite_playlist(self, session: PreviewSession, m3u8_url: str) -> None:
        text = await self._fetch_text(session, m3u8_url)
        parsed = m3u8.loads(text, uri=m3u8_url)
        if parsed.is_variant and parsed.playlists:
            chosen = select_m3u8_variant(parsed.playlists, "best")
            if chosen is not None and chosen.uri:
                m3u8_url = urljoin(m3u8_url, chosen.uri)
                text = await self._fetch_text(session, m3u8_url)
                parsed = m3u8.loads(text, uri=m3u8_url)

        session.m3u8_url = m3u8_url
        session.segments.clear()
        session.key_urls.clear()
        session.init_url = ""

        key_map: Dict[str, int] = {}
        init_uri_abs = ""
        target_dur = int(round(float(parsed.target_duration or 6)))
        media_seq = int(parsed.media_sequence or 0)

        lines: List[str] = [
            "#EXTM3U",
            f"#EXT-X-VERSION:{parsed.version or 3}",
            f"#EXT-X-TARGETDURATION:{max(1, target_dur)}",
            f"#EXT-X-MEDIA-SEQUENCE:{media_seq}",
        ]
        if parsed.playlist_type:
            lines.append(f"#EXT-X-PLAYLIST-TYPE:{str(parsed.playlist_type).upper()}")

        last_key_signature: Optional[Tuple[str, str, str]] = None
        emitted_init = False

        for idx, seg in enumerate(parsed.segments):
            seg_url = urljoin(m3u8_url, seg.uri or "")
            dur = float(seg.duration or 4.0)

            # Handle EXT-X-MAP (fMP4 init section)
            if getattr(seg, "init_section", None) is not None and getattr(seg.init_section, "uri", None):
                abs_init = urljoin(m3u8_url, seg.init_section.uri)
                if not init_uri_abs:
                    init_uri_abs = abs_init
                    session.init_url = abs_init
                if not emitted_init:
                    lines.append(f'#EXT-X-MAP:URI="/preview/{session.token}/init"')
                    emitted_init = True

            # Handle EXT-X-KEY
            is_encrypted = False
            key_idx: Optional[int] = None
            if seg.key and seg.key.method and seg.key.method.upper() != "NONE" and seg.key.uri:
                method = seg.key.method.upper()
                abs_key = urljoin(m3u8_url, seg.key.uri)
                iv_str = seg.key.iv or ""
                sig = (method, abs_key, iv_str)
                if abs_key not in key_map:
                    key_map[abs_key] = len(session.key_urls)
                    session.key_urls.append(abs_key)
                key_idx = key_map[abs_key]
                is_encrypted = True

                if sig != last_key_signature:
                    key_path = f"/preview/{session.token}/key" if key_idx == 0 else f"/preview/{session.token}/key?idx={key_idx}"
                    key_line = f'#EXT-X-KEY:METHOD={method},URI="{key_path}"'
                    if iv_str:
                        key_line += f",IV={iv_str}"
                    lines.append(key_line)
                    last_key_signature = sig
            elif last_key_signature is not None and (not seg.key or not seg.key.method or seg.key.method.upper() == "NONE"):
                lines.append("#EXT-X-KEY:METHOD=NONE")
                last_key_signature = None

            session.segments.append(
                PreviewSegment(
                    idx=idx,
                    url=seg_url,
                    duration=dur,
                    is_encrypted=is_encrypted,
                    key_idx=key_idx,
                )
            )
            lines.append(f"#EXTINF:{dur:.3f},")
            seg_ext = ".m4s" if session.init_url else ".ts"
            lines.append(f"/preview/{session.token}/seg/{idx}{seg_ext}")

        lines.append("#EXT-X-ENDLIST")
        session.playlist_text = "\n".join(lines) + "\n"

    async def _fetch_and_cache_segment(self, session: PreviewSession, idx: int) -> bytes:
        cached = self.cache.get(session.token, idx)
        if cached is not None:
            return cached

        existing = session.inflight_tasks.get(idx)
        if existing is not None and not existing.done():
            return await existing

        async def _do_fetch() -> bytes:
            if session.closed or idx < 0 or idx >= len(session.segments):
                raise web.HTTPNotFound(text="Segment not found", headers=CORS_HEADERS)
            seg = session.segments[idx]
            with site_request_context(session.site_key):
                async with bulk_qos.preview_fetch():
                    if runtime_config.is_vpn_site(session.site_key, seg.url):
                        async with session.vpn_sem:
                            raw = await self._fetch_bytes(session, seg.url)
                    else:
                        raw = await self._fetch_bytes(session, seg.url)

            if seg.is_encrypted:
                # Strip any external PNG wrapper before serving ciphertext so hls.js/players decrypt cleanly
                processed = await run_cpu(strip_png_wrapper, raw)
            elif session.needs_fake_header_strip and not session.init_url:
                processed = await run_cpu(strip_fake_header_mv, raw)
                if not processed:
                    processed = raw
            else:
                processed = raw

            if not session.closed:
                self.cache.put(session.token, idx, processed)
                self._update_lookahead_qos(session)
            return processed

        task = asyncio.create_task(_do_fetch(), name=f"prev-seg-{session.token[:6]}-{idx}")
        session.inflight_tasks[idx] = task
        try:
            return await task
        finally:
            if session.inflight_tasks.get(idx) is task:
                session.inflight_tasks.pop(idx, None)

    def _schedule_prefetch(self, session: PreviewSession, start_idx: int, count: int = PREFETCH_AHEAD) -> None:
        if session.closed or session.mode != "hls":
            return
        eff_count = min(count, 2) if runtime_config.is_vpn_site(session.site_key) else count
        end_idx = min(len(session.segments), start_idx + eff_count)
        for idx in range(max(0, start_idx), end_idx):
            if self.cache.has(session.token, idx) or idx in session.inflight_tasks:
                continue

            async def _bg(seg_idx: int = idx) -> None:
                try:
                    with site_request_context(session.site_key):
                        await self._fetch_and_cache_segment(session, seg_idx)
                except Exception:
                    pass

            t = asyncio.create_task(_bg(), name=f"prev-prefetch-{session.token[:6]}-{idx}")
            session.background_tasks.add(t)
            t.add_done_callback(session.background_tasks.discard)

    async def start_session(
        self,
        page_url: str,
        resolution_pref: str,
        resolve_fn: ResolveStreamFn,
        prefetch_count: int = 2,
        direct_url: str = "",
        referer: str = "",
    ) -> Dict[str, Any]:
        direct_clean = (direct_url or "").strip()
        referer_clean = (referer or "").strip()
        if direct_clean:
            token = uuid.uuid4().hex
            site_key = (
                "erome"
                if "erome.com" in direct_clean.lower()
                else (site_key_from_url(direct_clean) or site_key_from_url(page_url) or "direct")
            )
            title = urlsplit(direct_clean).path.rsplit("/", 1)[-1] or page_url
            headers: Dict[str, str] = {}
            if referer_clean:
                headers["Referer"] = referer_clean
            elif site_key and site_key != "direct":
                ref = referer_for_site(site_key, direct_clean)
                if ref:
                    headers["Referer"] = ref
            session = PreviewSession(
                token=token,
                page_url=page_url or direct_clean,
                site_key=site_key,
                title=title,
                mode="direct",
                headers=headers,
                needs_fake_header_strip=False,
                direct_url=direct_clean,
            )
            self._sessions[token] = session
            self._reset_ttl(session)
            return {
                "token": token,
                "mode": "direct",
                "title": title,
                "site_key": site_key,
                "path": f"/preview/{token}/direct",
                "total_segments": 0,
            }

        with site_request_context(site_key_from_url(page_url)):
            info = await resolve_fn(page_url, resolution_pref)
        token = uuid.uuid4().hex
        m3u8_url = str(info.get("m3u8_url") or "")
        direct_url = str(info.get("direct_url") or "")
        site_key = str(info.get("site_key") or "")
        title = str(info.get("title") or page_url)
        headers = dict(info.get("headers") or {})
        needs_strip = bool(info.get("needs_fake_header_strip", False))

        if m3u8_url:
            session = PreviewSession(
                token=token,
                page_url=page_url,
                site_key=site_key,
                title=title,
                mode="hls",
                headers=headers,
                needs_fake_header_strip=needs_strip,
                m3u8_url=m3u8_url,
            )
            self._sessions[token] = session
            self._reset_ttl(session)
            try:
                with site_request_context(session.site_key):
                    await self._load_and_rewrite_playlist(session, m3u8_url)
            except Exception:
                await self.stop_session(token)
                raise

            # Pre-warm init/key + first N segments immediately
            if session.init_url:
                async def _warm_init() -> None:
                    try:
                        with site_request_context(session.site_key):
                            session.init_bytes = await self._fetch_bytes(session, session.init_url)
                    except Exception:
                        pass
                t_init = asyncio.create_task(_warm_init())
                session.background_tasks.add(t_init)
                t_init.add_done_callback(session.background_tasks.discard)

            if session.key_urls:
                async def _warm_key() -> None:
                    try:
                        with site_request_context(session.site_key):
                            session.key_cache[0] = await self._fetch_bytes(session, session.key_urls[0])
                    except Exception:
                        pass
                t_key = asyncio.create_task(_warm_key())
                session.background_tasks.add(t_key)
                t_key.add_done_callback(session.background_tasks.discard)

            self._update_lookahead_qos(session)
            self._schedule_prefetch(session, 0, max(0, prefetch_count))

            return {
                "token": token,
                "mode": "hls",
                "title": title,
                "site_key": site_key,
                "path": f"/preview/{token}/index.m3u8",
                "total_segments": len(session.segments),
            }

        if direct_url:
            session = PreviewSession(
                token=token,
                page_url=page_url,
                site_key=site_key,
                title=title,
                mode="direct",
                headers=headers,
                needs_fake_header_strip=False,
                direct_url=direct_url,
                resolve_fn=resolve_fn,
                resolution_pref=resolution_pref,
            )
            self._sessions[token] = session
            self._reset_ttl(session)
            return {
                "token": token,
                "mode": "direct",
                "title": title,
                "site_key": site_key,
                "path": f"/preview/{token}/direct",
                "total_segments": 0,
            }

        raise RuntimeError(f"No playable stream URL found for {page_url}")

    async def stop_session(self, token: str) -> bool:
        session = self._sessions.pop(token, None)
        if session is None:
            bulk_qos.release_token(token)
            self.cache.evict_session(token)
            return False

        session.closed = True
        if session.ttl_task is not None and not session.ttl_task.done():
            session.ttl_task.cancel()
        for t in list(session.inflight_tasks.values()):
            if not t.done():
                t.cancel()
        session.inflight_tasks.clear()
        for t in list(session.background_tasks):
            if not t.done():
                t.cancel()
        session.background_tasks.clear()

        self.cache.evict_session(token)
        bulk_qos.release_token(token)
        return True

    def set_qos_state(self, token: str, *, paused: Optional[bool] = None) -> None:
        if token not in self._sessions:
            return
        if paused is not None:
            bulk_qos.set_preview_paused(token, paused)

    def get_session(self, token: str) -> Optional[PreviewSession]:
        return self._sessions.get(token)

    async def handle_options(self, _request: web.Request) -> web.Response:
        return web.Response(status=204, headers=CORS_HEADERS)

    async def handle_manifest(self, request: web.Request) -> web.Response:
        token = request.match_info.get("token", "")
        session = self._sessions.get(token)
        if session is None or session.mode != "hls":
            return web.Response(status=404, text="Preview session not found", headers=CORS_HEADERS)
        with site_request_context(session.site_key):
            self._reset_ttl(session)
            return web.Response(
                status=200,
                text=session.playlist_text,
                headers={
                    **CORS_HEADERS,
                    "Content-Type": "application/vnd.apple.mpegurl",
                    "Cache-Control": "no-store",
                },
            )

    async def handle_segment(self, request: web.Request) -> web.Response:
        token = request.match_info.get("token", "")
        idx_raw = request.match_info.get("idx", "")
        session = self._sessions.get(token)
        if session is None or session.mode != "hls":
            return web.Response(status=404, text="Preview session not found", headers=CORS_HEADERS)
        try:
            idx = int(idx_raw.split(".", 1)[0])
        except ValueError:
            return web.Response(status=400, text="Invalid segment index", headers=CORS_HEADERS)
        if idx < 0 or idx >= len(session.segments):
            return web.Response(status=404, text="Segment out of range", headers=CORS_HEADERS)

        with site_request_context(session.site_key):
            self._reset_ttl(session)
            session.last_requested_idx = idx
            self._schedule_prefetch(session, idx + 1, PREFETCH_AHEAD)

            try:
                data = await self._fetch_and_cache_segment(session, idx)
            except web.HTTPException:
                raise
            except Exception as exc:
                return web.Response(
                    status=502,
                    text=f"Segment fetch failed: {exc}",
                    headers=CORS_HEADERS,
                )
            self._update_lookahead_qos(session)
            ctype = "video/mp4" if session.init_url else "video/mp2t"
            return web.Response(
                status=200,
                body=data,
                headers={
                    **CORS_HEADERS,
                    "Content-Type": ctype,
                    "Content-Length": str(len(data)),
                    "Cache-Control": "no-store",
                },
            )

    async def handle_key(self, request: web.Request) -> web.Response:
        token = request.match_info.get("token", "")
        session = self._sessions.get(token)
        if session is None or session.mode != "hls":
            return web.Response(status=404, text="Preview session not found", headers=CORS_HEADERS)
        with site_request_context(session.site_key):
            self._reset_ttl(session)

            try:
                key_idx = int(request.query.get("idx", "0"))
            except ValueError:
                key_idx = 0
            if key_idx < 0 or key_idx >= len(session.key_urls):
                return web.Response(status=404, text="Key not found", headers=CORS_HEADERS)

            data = session.key_cache.get(key_idx)
            if data is None:
                try:
                    data = await self._fetch_bytes(session, session.key_urls[key_idx])
                except web.HTTPException:
                    raise
                except Exception as exc:
                    return web.Response(
                        status=502,
                        text=f"Key fetch failed: {exc}",
                        headers=CORS_HEADERS,
                    )
                session.key_cache[key_idx] = data

            return web.Response(
                status=200,
                body=data,
                headers={
                    **CORS_HEADERS,
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(len(data)),
                    "Cache-Control": "no-store",
                },
            )

    async def handle_init(self, request: web.Request) -> web.Response:
        token = request.match_info.get("token", "")
        session = self._sessions.get(token)
        if session is None or session.mode != "hls" or not session.init_url:
            return web.Response(status=404, text="Init segment not found", headers=CORS_HEADERS)
        with site_request_context(session.site_key):
            self._reset_ttl(session)

            if session.init_bytes is None:
                try:
                    session.init_bytes = await self._fetch_bytes(session, session.init_url)
                except web.HTTPException:
                    raise
                except Exception as exc:
                    return web.Response(
                        status=502,
                        text=f"Init segment fetch failed: {exc}",
                        headers=CORS_HEADERS,
                    )

            return web.Response(
                status=200,
                body=session.init_bytes,
                headers={
                    **CORS_HEADERS,
                    "Content-Type": "video/mp4",
                    "Content-Length": str(len(session.init_bytes)),
                    "Cache-Control": "no-store",
                },
            )

    @staticmethod
    def _build_head_response_headers(upstream: Any, status: int) -> Dict[str, str]:
        resp_headers: Dict[str, str] = {
            **CORS_HEADERS,
            "Content-Type": upstream.headers.get("content-type", "video/mp4"),
            "Cache-Control": "no-store",
        }
        total_len = ""
        content_range = str(upstream.headers.get("content-range") or "")
        if "/" in content_range:
            candidate = content_range.rsplit("/", 1)[-1].strip()
            if candidate.isdigit():
                total_len = candidate
        if not total_len and status == 200:
            cl = str(upstream.headers.get("content-length") or "").strip()
            if cl.isdigit():
                total_len = cl
        if total_len:
            resp_headers["Content-Length"] = total_len

        accept_ranges = str(upstream.headers.get("accept-ranges") or "").strip().lower()
        if status == 206 or accept_ranges == "bytes":
            resp_headers["Accept-Ranges"] = "bytes"
        return resp_headers

    async def _refresh_direct_url(self, session: PreviewSession, failed_url: str) -> bool:
        if session.resolve_fn is None or not session.page_url:
            return False
        async with session.refresh_lock:
            if session.direct_url != failed_url:
                return True
            info = await session.resolve_fn(session.page_url, session.resolution_pref)
            new_url = str(info.get("direct_url") or "").strip()
            if not new_url:
                return False
            session.direct_url = new_url
            if isinstance(info.get("headers"), dict):
                session.headers = dict(info["headers"])
            return True

    async def handle_direct(self, request: web.Request) -> web.StreamResponse:
        token = request.match_info.get("token", "")
        session = self._sessions.get(token)
        if session is None or session.mode != "direct" or not session.direct_url:
            return web.Response(status=404, text="Direct preview session not found", headers=CORS_HEADERS)
        with site_request_context(session.site_key):
            self._reset_ttl(session)

            is_head = request.method == "HEAD"
            range_hdr = "bytes=0-0" if is_head else request.headers.get("Range")

            retried = False
            upstream = None
            try:
                while True:
                    target_url = session.direct_url
                    failed_url: Optional[str] = None
                    status = 502
                    async with bulk_qos.preview_fetch():
                        async with host_limiter.acquire(target_url, site_key=session.site_key):
                            hdrs, cookies = self._build_headers(session, target_url)
                            if range_hdr:
                                hdrs["Range"] = range_hdr
                            upstream = await interactive_pool.get(
                                target_url,
                                headers=hdrs,
                                cookies=cookies,
                                timeout=20.0,
                                stream=True,
                            )
                            status = getattr(upstream, "status_code", 502)
                            if (
                                status in (403, 410)
                                and not retried
                                and session.resolve_fn is not None
                                and session.page_url
                            ):
                                failed_url = target_url
                                await upstream.aclose()
                                upstream = None
                            else:
                                if status in (429, 503):
                                    host_limiter.record_throttle(target_url, status, site_key=session.site_key)
                                    return web.Response(status=status, text=f"Upstream HTTP {status}", headers=CORS_HEADERS)
                                if status >= 400:
                                    return web.Response(status=status, text=f"Upstream HTTP {status}", headers=CORS_HEADERS)

                                if is_head:
                                    resp_headers = self._build_head_response_headers(upstream, status)
                                    host_limiter.record_success(target_url, site_key=session.site_key)
                                    return web.Response(status=200, headers=resp_headers)

                                resp_headers = {
                                    **CORS_HEADERS,
                                    "Content-Type": upstream.headers.get("content-type", "video/mp4"),
                                    "Accept-Ranges": upstream.headers.get("accept-ranges", "bytes"),
                                    "Cache-Control": "no-store",
                                }
                                for h_key, h_out in (("content-range", "Content-Range"), ("content-length", "Content-Length")):
                                    val = upstream.headers.get(h_key)
                                    if val:
                                        resp_headers[h_out] = val

                                resp = web.StreamResponse(status=status, headers=resp_headers)
                                await resp.prepare(request)
                                async for chunk in upstream.aiter_content(chunk_size=32768):
                                    if session.closed:
                                        break
                                    if not chunk:
                                        continue
                                    self._reset_ttl(session)
                                    await resp.write(chunk)
                                if not session.closed:
                                    await resp.write_eof()
                                host_limiter.record_success(target_url, site_key=session.site_key)
                                return resp

                    if failed_url is not None:
                        retried = True
                        refreshed = await self._refresh_direct_url(session, failed_url)
                        if not refreshed:
                            return web.Response(status=status, text=f"Upstream HTTP {status}", headers=CORS_HEADERS)
                        continue
            except (asyncio.CancelledError, ConnectionResetError):
                raise
            except Exception as exc:
                return web.Response(status=502, text=str(exc), headers=CORS_HEADERS)
            finally:
                if upstream is not None:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass

    def register_routes(self, app: web.Application) -> None:
        app.router.add_route("OPTIONS", "/preview/{token}/{tail:.*}", self.handle_options)
        app.router.add_get("/preview/{token}/index.m3u8", self.handle_manifest)
        app.router.add_get("/preview/{token}/seg/{idx}", self.handle_segment)
        app.router.add_get("/preview/{token}/key", self.handle_key)
        app.router.add_get("/preview/{token}/init", self.handle_init)
        app.router.add_get("/preview/{token}/direct", self.handle_direct)


preview_proxy = PreviewProxyManager()
