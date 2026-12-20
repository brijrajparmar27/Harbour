import asyncio
import json
import random
import sys
import time
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager
from contextvars import ContextVar
from typing import Any, AsyncIterator, Awaitable, Callable, Dict, Iterator, List, Optional, Tuple
from urllib.parse import urlsplit

import certifi
from curl_cffi.requests import AsyncSession

from sites.manifest import (
    canonical_site_key,
    get_manifest,
    referer_for_site,
    site_key_from_host,
    site_key_from_url,
)

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_current_site_key: ContextVar[str] = ContextVar("_current_site_key", default="")

VpnErrorCallback = Callable[[int, str], Awaitable[None]]
_vpn_error_callback: Optional[VpnErrorCallback] = None


def set_vpn_error_callback(cb: Optional[VpnErrorCallback]) -> None:
    """Register callback for sidecar-to-main vpn.proxy_error event emission."""
    global _vpn_error_callback
    _vpn_error_callback = cb


async def emit_vpn_proxy_error(status: int, message: str) -> None:
    """Notify Electron Main when a VPN-routed request fails proxy auth or drops repeatedly."""
    print(f"[vpn] emit_vpn_proxy_error status={status} message={message}", file=sys.stderr, flush=True)
    cb = _vpn_error_callback
    if cb is None:
        return
    try:
        await cb(status, message)
    except Exception:
        pass


@contextmanager
def site_request_context(site_key: str) -> Iterator[None]:
    """Bind the active canonical site_key for per-site split-routing in HTTP pools."""
    resolved = canonical_site_key(site_key) if site_key else ""
    token = _current_site_key.set(resolved)
    try:
        yield
    finally:
        _current_site_key.reset(token)


class RuntimeConfigStore:
    """Holds proxy, VPN split-routing, and per-site Cloudflare session state synced from Electron Main."""

    def __init__(self) -> None:
        self.proxy: Dict[str, str] = {"mode": "none", "url": ""}
        self.vpn: Dict[str, Any] = {"enabled": False, "proxy_url": "", "sites": set()}
        self.sessions_by_key: Dict[str, Dict[str, Any]] = {}
        self.sessions_by_host: Dict[str, Dict[str, Any]] = {}

    def update(
        self,
        proxy: Optional[Dict[str, Any]],
        site_sessions: Optional[List[Dict[str, Any]]],
        vpn: Optional[Dict[str, Any]] = None,
    ) -> None:
        if isinstance(proxy, dict):
            self.proxy = {
                "mode": str(proxy.get("mode", "none") or "none"),
                "url": str(proxy.get("url", "") or ""),
            }
        if isinstance(vpn, dict):
            enabled = bool(vpn.get("enabled", False))
            raw_url = str(vpn.get("proxyUrl") or vpn.get("proxy_url") or "").strip()
            raw_sites = vpn.get("sites") or []
            sites = {
                canonical_site_key(str(s))
                for s in raw_sites
                if s and canonical_site_key(str(s))
            }
            if enabled and raw_url:
                if "://" not in raw_url:
                    raw_url = f"https://{raw_url}"
                self.vpn = {
                    "enabled": True,
                    "proxy_url": raw_url,
                    "sites": sites,
                }
            else:
                self.vpn = {"enabled": False, "proxy_url": "", "sites": set()}
        else:
            self.vpn = {"enabled": False, "proxy_url": "", "sites": set()}

        self.sessions_by_key.clear()
        self.sessions_by_host.clear()
        for sess in site_sessions or []:
            if not isinstance(sess, dict):
                continue
            key = str(sess.get("site_key") or "").strip().lower()
            host = str(sess.get("active_host") or "").strip().lower()
            if key:
                self.sessions_by_key[key] = sess
            if host:
                self.sessions_by_host[host] = sess

    def _effective_site_key(self, site_key: str = "", url: str = "") -> str:
        raw = site_key or _current_site_key.get("") or (site_key_from_url(url) if url else "")
        return canonical_site_key(raw) if raw else ""

    def is_vpn_site(self, site_key: str = "", url: str = "") -> bool:
        if not self.vpn.get("enabled") or not self.vpn.get("proxy_url"):
            return False
        effective = self._effective_site_key(site_key=site_key, url=url)
        return bool(effective and effective in self.vpn.get("sites", set()))

    def get_proxy_kwargs(self, site_key: str = "", url: str = "") -> Dict[str, Any]:
        if self.is_vpn_site(site_key=site_key, url=url):
            vpn_url = str(self.vpn.get("proxy_url") or "").strip()
            if vpn_url:
                return {"proxies": {"http": vpn_url, "https": vpn_url}}
        mode = self.proxy.get("mode", "none")
        url_cfg = (self.proxy.get("url") or "").strip()
        if mode == "custom" and url_cfg:
            if "://" not in url_cfg:
                url_cfg = f"http://{url_cfg}"
            return {"proxies": {"http": url_cfg, "https": url_cfg}}
        return {}

    def _host_allows_site_fallback(self, key_l: str, host_l: str) -> bool:
        if not host_l:
            return True
        if not key_l:
            return False
        if site_key_from_host(host_l) == key_l:
            return True
        host_no_port = host_l.split(":", 1)[0]
        manifest = get_manifest(key_l)
        if manifest is not None:
            for mirror in manifest.mirrors:
                m_l = mirror.strip().lower()
                if m_l and (host_no_port == m_l or host_no_port.endswith(f".{m_l}")):
                    return True
        return False

    def get_cf_override(self, site_key: str, host: str) -> Optional[Dict[str, Any]]:
        host_l = (host or "").strip().lower()
        key_l = (site_key or "").strip().lower()
        sess = self.sessions_by_host.get(host_l)
        if sess is None and self._host_allows_site_fallback(key_l, host_l):
            sess = self.sessions_by_key.get(key_l)
        if not sess:
            return None
        cf_clearance = str(sess.get("cf_clearance") or "").strip()
        user_agent = str(sess.get("user_agent") or "").strip()
        raw_cookies = sess.get("cookies_json") or "{}"
        cookies: Dict[str, str] = {}
        try:
            parsed = json.loads(raw_cookies) if isinstance(raw_cookies, str) else raw_cookies
            if isinstance(parsed, dict):
                for k, v in parsed.items():
                    if k and v is not None:
                        cookies[str(k)] = str(v)
        except Exception:
            pass
        if cf_clearance:
            cookies["cf_clearance"] = cf_clearance
        if not cookies and not user_agent:
            return None
        return {
            "user_agent": user_agent,
            "cf_clearance": cf_clearance,
            "cookies": cookies,
            "active_host": str(sess.get("active_host") or "").strip(),
        }


runtime_config = RuntimeConfigStore()


def _is_vpn_transfer_timeout(exc: Exception) -> bool:
    """Return True for upstream slow/partial transfer timeouts after the proxy tunnel connected."""
    msg = str(exc)
    low = msg.lower()
    is_curl_28 = getattr(exc, "code", None) == 28 or "curl: (28)" in low or "timed out" in low
    if not is_curl_28:
        return False
    if "operation too slow" in low:
        return True
    if "bytes received" in low and "with 0 bytes received" not in low:
        return True
    return False


class _DualSessionPool:
    """Base curl_cffi pool keeping direct/user-proxy and VPN sessions strictly isolated."""

    _VPN_CONNECT_ERROR_THRESHOLD = 3

    def __init__(
        self,
        *,
        direct_max_clients: int,
        vpn_max_clients: int,
        default_timeout: float,
        impersonate: Optional[str] = "chrome",
        default_site_key: str = "",
    ) -> None:
        self._direct_max_clients = direct_max_clients
        self._vpn_max_clients = vpn_max_clients
        self._default_timeout = default_timeout
        self._impersonate = impersonate
        self._default_site_key = default_site_key
        self._direct_session: Optional[AsyncSession] = None
        self._vpn_session: Optional[AsyncSession] = None
        self._proxy_snapshot: Dict[str, str] = {}
        self._vpn_proxy_snapshot: str = ""
        self._vpn_connect_failures: int = 0
        self._inflight_counts: Dict[int, int] = {}
        self._retired_sessions: Dict[int, AsyncSession] = {}

    @property
    def _session(self) -> Optional[AsyncSession]:
        return self._direct_session

    @_session.setter
    def _session(self, value: Optional[AsyncSession]) -> None:
        self._direct_session = value

    def _build_session(self, max_clients: int) -> AsyncSession:
        kwargs: Dict[str, Any] = {
            "max_clients": max_clients,
            "timeout": self._default_timeout,
            "verify": certifi.where(),
            "trust_env": False,
        }
        if self._impersonate:
            kwargs["impersonate"] = self._impersonate
        return AsyncSession(**kwargs)

    def get_session(self, site_key: str = "", url: str = "") -> AsyncSession:
        effective_site = site_key or self._default_site_key
        if runtime_config.is_vpn_site(site_key=effective_site, url=url):
            if self._vpn_session is None:
                self._vpn_proxy_snapshot = str(runtime_config.vpn.get("proxy_url") or "")
                self._vpn_session = self._build_session(self._vpn_max_clients)
            return self._vpn_session
        if self._direct_session is None:
            self._proxy_snapshot = dict(runtime_config.proxy)
            self._direct_session = self._build_session(self._direct_max_clients)
        return self._direct_session

    async def _ensure_session(self, site_key: str = "", url: str = "") -> Tuple[AsyncSession, bool]:
        effective_site = site_key or self._default_site_key
        use_vpn = runtime_config.is_vpn_site(site_key=effective_site, url=url)
        if use_vpn:
            current_vpn_url = str(runtime_config.vpn.get("proxy_url") or "")
            if self._vpn_session is not None and current_vpn_url != self._vpn_proxy_snapshot:
                await self.reset_vpn()
            return self.get_session(site_key=effective_site, url=url), True
        current_proxy = dict(runtime_config.proxy)
        if self._direct_session is not None and current_proxy != self._proxy_snapshot:
            await self.reset_direct()
        return self.get_session(site_key=effective_site, url=url), False

    async def _retire_session(self, old: Optional[AsyncSession]) -> None:
        if old is None:
            return
        sid = id(old)
        if self._inflight_counts.get(sid, 0) > 0:
            self._retired_sessions[sid] = old
            return
        try:
            await old.close()
        except Exception:
            pass

    async def reset_direct(self) -> None:
        if self._direct_session is not None:
            old = self._direct_session
            self._direct_session = None
            self._proxy_snapshot = {}
            await self._retire_session(old)

    async def reset_vpn(self) -> None:
        self._vpn_connect_failures = 0
        if self._vpn_session is not None:
            old = self._vpn_session
            self._vpn_session = None
            self._vpn_proxy_snapshot = ""
            await self._retire_session(old)

    async def reset(self) -> None:
        await self.reset_direct()
        await self.reset_vpn()

    async def close(self) -> None:
        await self.reset()
        for sid, old in list(self._retired_sessions.items()):
            self._retired_sessions.pop(sid, None)
            try:
                await old.close()
            except Exception:
                pass

    async def _execute(self, method: str, url: str, **req_kwargs: Any) -> Any:
        effective_site = self._default_site_key
        session, use_vpn = await self._ensure_session(site_key=effective_site, url=url)
        proxy_kwargs = runtime_config.get_proxy_kwargs(site_key=effective_site, url=url)
        call_kwargs: Dict[str, Any] = {**req_kwargs, **proxy_kwargs}
        sid = id(session)
        self._inflight_counts[sid] = self._inflight_counts.get(sid, 0) + 1
        try:
            try:
                resp = await getattr(session, method)(url, **call_kwargs)
            except Exception as exc:
                if use_vpn and session is self._vpn_session and sid not in self._retired_sessions:
                    msg = str(exc)
                    target_host = urlsplit(url).netloc or url
                    site_label = effective_site or _current_site_key.get()
                    if "407" in msg:
                        self._vpn_connect_failures = 0
                        print(
                            f"[vpn] HTTP 407 exception on {method.upper()} {target_host}: {msg}",
                            file=sys.stderr,
                            flush=True,
                        )
                        await emit_vpn_proxy_error(407, msg or "Proxy authentication required (HTTP 407)")
                    elif _is_vpn_transfer_timeout(exc):
                        print(
                            f"[vpn] upstream transfer timeout (proxy alive) on {method.upper()} {target_host} "
                            f"site={site_label}: {msg}",
                            file=sys.stderr,
                            flush=True,
                        )
                    else:
                        self._vpn_connect_failures += 1
                        print(
                            f"[vpn] proxy request error ({self._vpn_connect_failures}/{self._VPN_CONNECT_ERROR_THRESHOLD}) "
                            f"on {method.upper()} {target_host} site={site_label}: {msg}",
                            file=sys.stderr,
                            flush=True,
                        )
                        if self._vpn_connect_failures >= self._VPN_CONNECT_ERROR_THRESHOLD:
                            self._vpn_connect_failures = 0
                            await emit_vpn_proxy_error(0, msg or "VPN proxy connection failed")
                raise
            if use_vpn and session is self._vpn_session:
                self._vpn_connect_failures = 0
                if getattr(resp, "status_code", 0) == 407:
                    target_host = urlsplit(url).netloc or url
                    print(
                        f"[vpn] HTTP 407 response on {method.upper()} {target_host} site={effective_site or _current_site_key.get()}",
                        file=sys.stderr,
                        flush=True,
                    )
                    await emit_vpn_proxy_error(407, "Proxy authentication required (HTTP 407)")
            return resp
        finally:
            remaining = self._inflight_counts.get(sid, 1) - 1
            if remaining <= 0:
                self._inflight_counts.pop(sid, None)
                retired = self._retired_sessions.pop(sid, None)
                if retired is not None:
                    try:
                        await retired.close()
                    except Exception:
                        pass
            else:
                self._inflight_counts[sid] = remaining


class InteractivePool(_DualSessionPool):
    """Async curl_cffi pool (direct=32, vpn=16, timeout=5s) for browse/search/metadata/thumbs."""

    def __init__(self) -> None:
        super().__init__(direct_max_clients=32, vpn_max_clients=16, default_timeout=5.0)

    async def get(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 5.0,
        allow_redirects: bool = True,
        stream: bool = False,
        http_version: Optional[Any] = None,
    ) -> Any:
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": stream,
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        if http_version is not None:
            kwargs["http_version"] = http_version
        return await self._execute("get", url, **kwargs)

    async def post(
        self,
        url: str,
        *,
        data: Optional[Any] = None,
        json: Optional[Any] = None,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 5.0,
        allow_redirects: bool = True,
        http_version: Optional[Any] = None,
    ) -> Any:
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
        }
        if data is not None:
            kwargs["data"] = data
        if json is not None:
            kwargs["json"] = json
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        if http_version is not None:
            kwargs["http_version"] = http_version
        return await self._execute("post", url, **kwargs)


interactive_pool = InteractivePool()


class BulkPool(_DualSessionPool):
    """Async curl_cffi pool (direct=96, vpn=48, timeout=20s) for bulk downloads only.
    Combined with InteractivePool (32/16) + aiohttp server sockets, stays well below Windows FD_SETSIZE=512.
    """

    def __init__(self) -> None:
        super().__init__(direct_max_clients=96, vpn_max_clients=48, default_timeout=20.0)

    async def get(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 20.0,
        allow_redirects: bool = True,
        stream: bool = False,
    ) -> Any:
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": stream,
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        return await self._execute("get", url, **kwargs)

    async def head(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 15.0,
        allow_redirects: bool = True,
    ) -> Any:
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        return await self._execute("head", url, **kwargs)


bulk_pool = BulkPool()


class HostLimiter:
    """Central per-site + per-host semaphore, request pacing & shared cooldown registry."""

    MISSAV_GLOBAL_CAP = 8
    EROME_GLOBAL_CAP = 8
    DEFAULT_HOST_CAP = 16

    def __init__(self) -> None:
        self._sems: Dict[str, asyncio.Semaphore] = {}
        self._caps: Dict[str, int] = {}
        self._site_sems: Dict[str, asyncio.Semaphore] = {}
        self._site_caps: Dict[str, int] = {}
        self._cooldown_until: Dict[str, float] = {}
        self._strikes: Dict[str, int] = {}
        self._last_site_request_ts: Dict[str, float] = {}
        self._site_pace_locks: Dict[str, asyncio.Lock] = {}

    def _effective_site(self, host: str, site_key: str = "") -> str:
        resolved = canonical_site_key(site_key) if site_key else ""
        if resolved:
            return resolved
        return site_key_from_host(host)

    def _resolve_cap(self, host: str, site_key: str = "") -> int:
        effective = self._effective_site(host, site_key)
        manifest = get_manifest(effective) if effective else None
        if manifest is not None:
            return manifest.max_concurrent_requests
        return self.DEFAULT_HOST_CAP

    def get_semaphore(self, host: str, site_key: str = "", cap: Optional[int] = None) -> asyncio.Semaphore:
        key = (host or "default").lower()
        target_cap = cap if cap is not None else self._resolve_cap(key, site_key)
        if key not in self._sems or self._caps.get(key) != target_cap:
            self._sems[key] = asyncio.Semaphore(target_cap)
            self._caps[key] = target_cap
        return self._sems[key]

    def _get_site_semaphore(self, site_key: str, cap: Optional[int] = None) -> asyncio.Semaphore:
        target_cap = cap if cap is not None else self._resolve_cap("", site_key)
        if site_key not in self._site_sems or self._site_caps.get(site_key) != target_cap:
            self._site_sems[site_key] = asyncio.Semaphore(target_cap)
            self._site_caps[site_key] = target_cap
        return self._site_sems[site_key]

    async def _wait_cooldown(self, host: str, site_key: str = "") -> None:
        site_bucket = f"site:{site_key}" if site_key else ""
        while True:
            now = time.monotonic()
            host_wait = self._cooldown_until.get(host, 0.0) - now
            site_wait = (self._cooldown_until.get(site_bucket, 0.0) - now) if site_bucket else 0.0
            wait_for = max(host_wait, site_wait)
            if wait_for <= 0:
                break
            await asyncio.sleep(min(wait_for, 15.0))

    async def _pace_site(self, site_key: str) -> None:
        manifest = get_manifest(site_key) if site_key else None
        delay_ms = manifest.request_delay_ms if manifest is not None else 0
        if delay_ms <= 0:
            return
        lock = self._site_pace_locks.get(site_key)
        if lock is None:
            lock = asyncio.Lock()
            self._site_pace_locks[site_key] = lock
        delay_sec = delay_ms / 1000.0
        async with lock:
            last_ts = self._last_site_request_ts.get(site_key, 0.0)
            now = time.monotonic()
            remaining = delay_sec - (now - last_ts)
            if remaining > 0:
                await asyncio.sleep(remaining)
            self._last_site_request_ts[site_key] = time.monotonic()

    def _has_active_cooldown(self, host: str, site_key: str = "") -> bool:
        now = time.monotonic()
        if self._cooldown_until.get(host, 0.0) > now:
            return True
        if site_key and self._cooldown_until.get(f"site:{site_key}", 0.0) > now:
            return True
        return False

    @asynccontextmanager
    async def acquire(
        self,
        url_or_host: str,
        site_key: str = "",
        cap: Optional[int] = None,
    ) -> AsyncIterator[None]:
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        effective_site = self._effective_site(host, site_key)

        while True:
            await self._wait_cooldown(host, effective_site)
            async with AsyncExitStack() as stack:
                if effective_site:
                    site_sem = self._get_site_semaphore(effective_site, cap=cap)
                    await stack.enter_async_context(site_sem)
                    await self._pace_site(effective_site)
                if self._has_active_cooldown(host, effective_site):
                    continue
                host_sem = self.get_semaphore(host, site_key=effective_site, cap=cap)
                await stack.enter_async_context(host_sem)
                if self._has_active_cooldown(host, effective_site):
                    continue
                yield
                return

    @asynccontextmanager
    async def limit(self, url_or_host: str, site_key: str = "", cap: Optional[int] = None) -> AsyncIterator[None]:
        async with self.acquire(url_or_host, site_key=site_key, cap=cap):
            yield

    def record_throttle(self, url_or_host: str, status_code: int = 429, site_key: str = "") -> float:
        """Record a 429/503 response and set a shared per-host + per-site jittered backoff."""
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        effective_site = self._effective_site(host, site_key)
        strikes_key = f"site:{effective_site}" if effective_site else host
        strikes = min(6, self._strikes.get(strikes_key, 0) + 1)
        self._strikes[strikes_key] = strikes
        self._strikes[host] = strikes
        base = 1.5 if status_code == 429 else 1.0
        delay = min(16.0, base * (2 ** (strikes - 1))) + random.uniform(0.05, 0.45)
        until = time.monotonic() + delay
        if until > self._cooldown_until.get(host, 0.0):
            self._cooldown_until[host] = until
        if effective_site:
            site_bucket = f"site:{effective_site}"
            if until > self._cooldown_until.get(site_bucket, 0.0):
                self._cooldown_until[site_bucket] = until
        return delay

    def record_success(self, url_or_host: str, site_key: str = "") -> None:
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        effective_site = self._effective_site(host, site_key)
        if self._strikes.get(host, 0) > 0:
            self._strikes[host] = max(0, self._strikes[host] - 1)
        if effective_site:
            site_bucket = f"site:{effective_site}"
            if self._strikes.get(site_bucket, 0) > 0:
                self._strikes[site_bucket] = max(0, self._strikes[site_bucket] - 1)


host_limiter = HostLimiter()
