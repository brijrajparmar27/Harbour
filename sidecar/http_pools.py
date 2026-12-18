import asyncio
import json
import random
import time
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Any, AsyncIterator, Dict, List, Optional
from urllib.parse import urlsplit

import certifi
from curl_cffi.requests import AsyncSession

from sites.manifest import (
    canonical_site_key,
    get_manifest,
    referer_for_site,
    site_key_from_host,
)

DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class RuntimeConfigStore:
    """Holds proxy and per-site Cloudflare session state synced from Electron Main."""

    def __init__(self) -> None:
        self.proxy: Dict[str, str] = {"mode": "none", "url": ""}
        self.sessions_by_key: Dict[str, Dict[str, Any]] = {}
        self.sessions_by_host: Dict[str, Dict[str, Any]] = {}

    def update(self, proxy: Optional[Dict[str, Any]], site_sessions: Optional[List[Dict[str, Any]]]) -> None:
        if isinstance(proxy, dict):
            self.proxy = {
                "mode": str(proxy.get("mode", "none") or "none"),
                "url": str(proxy.get("url", "") or ""),
            }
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

    def get_proxy_kwargs(self) -> Dict[str, Any]:
        mode = self.proxy.get("mode", "none")
        url = (self.proxy.get("url") or "").strip()
        if mode == "custom" and url:
            if "://" not in url:
                url = f"http://{url}"
            return {"proxies": {"http": url, "https": url}}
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


class InteractivePool:
    """Async curl_cffi pool (max_clients=32, timeout=5s) for browse/search/metadata/thumbs."""

    def __init__(self) -> None:
        self._session: Optional[AsyncSession] = None
        self._proxy_snapshot: Dict[str, str] = {}

    def get_session(self) -> AsyncSession:
        if self._session is None:
            self._proxy_snapshot = dict(runtime_config.proxy)
            self._session = AsyncSession(
                impersonate="chrome",
                max_clients=32,
                timeout=5,
                verify=certifi.where(),
                trust_env=False,
            )
        return self._session

    async def _ensure_session(self) -> AsyncSession:
        current_proxy = dict(runtime_config.proxy)
        if self._session is not None and current_proxy != self._proxy_snapshot:
            await self.reset()
        return self.get_session()

    async def reset(self) -> None:
        if self._session is not None:
            old = self._session
            self._session = None
            self._proxy_snapshot = {}
            try:
                await old.close()
            except Exception:
                pass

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
        session = await self._ensure_session()
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": stream,
            **runtime_config.get_proxy_kwargs(),
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        if http_version is not None:
            kwargs["http_version"] = http_version
        return await session.get(url, **kwargs)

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
        session = await self._ensure_session()
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            **runtime_config.get_proxy_kwargs(),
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
        return await session.post(url, **kwargs)

    async def close(self) -> None:
        await self.reset()


interactive_pool = InteractivePool()


class BulkPool:
    """Async curl_cffi pool (max_clients=96, timeout=20s) for bulk downloads only.
    Combined with InteractivePool (32) + aiohttp server sockets, stays well below Windows FD_SETSIZE=512.
    """

    def __init__(self) -> None:
        self._session: Optional[AsyncSession] = None
        self._proxy_snapshot: Dict[str, str] = {}

    def get_session(self) -> AsyncSession:
        if self._session is None:
            self._proxy_snapshot = dict(runtime_config.proxy)
            self._session = AsyncSession(
                impersonate="chrome",
                max_clients=96,
                timeout=20,
                verify=certifi.where(),
                trust_env=False,
            )
        return self._session

    async def _ensure_session(self) -> AsyncSession:
        current_proxy = dict(runtime_config.proxy)
        if self._session is not None and current_proxy != self._proxy_snapshot:
            await self.reset()
        return self.get_session()

    async def reset(self) -> None:
        if self._session is not None:
            old = self._session
            self._session = None
            self._proxy_snapshot = {}
            try:
                await old.close()
            except Exception:
                pass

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
        session = await self._ensure_session()
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            "stream": stream,
            **runtime_config.get_proxy_kwargs(),
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        return await session.get(url, **kwargs)

    async def head(
        self,
        url: str,
        *,
        headers: Optional[Dict[str, str]] = None,
        cookies: Optional[Dict[str, str]] = None,
        timeout: float = 15.0,
        allow_redirects: bool = True,
    ) -> Any:
        session = await self._ensure_session()
        kwargs: Dict[str, Any] = {
            "timeout": timeout,
            "allow_redirects": allow_redirects,
            **runtime_config.get_proxy_kwargs(),
        }
        if headers:
            kwargs["headers"] = headers
        if cookies:
            kwargs["cookies"] = cookies
        return await session.head(url, **kwargs)

    async def close(self) -> None:
        await self.reset()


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
