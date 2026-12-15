import asyncio
import json
import random
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Dict, List, Optional
from urllib.parse import urlsplit

import certifi
from curl_cffi.requests import AsyncSession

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
            return {"proxies": {"http": url, "https": url}}
        return {}

    def get_cf_override(self, site_key: str, host: str) -> Optional[Dict[str, Any]]:
        host_l = (host or "").strip().lower()
        key_l = (site_key or "").strip().lower()
        sess = self.sessions_by_host.get(host_l) or self.sessions_by_key.get(key_l)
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

    def get_session(self) -> AsyncSession:
        if self._session is None:
            self._session = AsyncSession(
                impersonate="chrome",
                max_clients=32,
                timeout=5,
                verify=certifi.where(),
            )
        return self._session

    async def reset(self) -> None:
        if self._session is not None:
            old = self._session
            self._session = None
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
    ) -> Any:
        session = self.get_session()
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

    async def close(self) -> None:
        await self.reset()


interactive_pool = InteractivePool()


class BulkPool:
    """Async curl_cffi pool (max_clients=96, timeout=20s) for bulk downloads only.
    Combined with InteractivePool (32) + aiohttp server sockets, stays well below Windows FD_SETSIZE=512.
    """

    def __init__(self) -> None:
        self._session: Optional[AsyncSession] = None

    def get_session(self) -> AsyncSession:
        if self._session is None:
            self._session = AsyncSession(
                impersonate="chrome",
                max_clients=96,
                timeout=20,
                verify=certifi.where(),
            )
        return self._session

    async def reset(self) -> None:
        if self._session is not None:
            old = self._session
            self._session = None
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
        session = self.get_session()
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
        session = self.get_session()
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
    """Central per-host semaphore & shared cooldown registry across all async download jobs."""

    MISSAV_GLOBAL_CAP = 8
    EROME_GLOBAL_CAP = 8
    DEFAULT_HOST_CAP = 16

    def __init__(self) -> None:
        self._sems: Dict[str, asyncio.Semaphore] = {}
        self._caps: Dict[str, int] = {}
        self._cooldown_until: Dict[str, float] = {}
        self._strikes: Dict[str, int] = {}

    def _resolve_cap(self, host: str, site_key: str = "") -> int:
        h = (host or "").lower()
        s = (site_key or "").lower()
        if s == "missav" or "missav" in h or "surrit.com" in h:
            return self.MISSAV_GLOBAL_CAP
        if s == "erome" or "erome.com" in h:
            return self.EROME_GLOBAL_CAP
        return self.DEFAULT_HOST_CAP

    def get_semaphore(self, host: str, site_key: str = "", cap: Optional[int] = None) -> asyncio.Semaphore:
        key = (host or "default").lower()
        target_cap = cap if cap is not None else self._resolve_cap(key, site_key)
        if key not in self._sems or self._caps.get(key) != target_cap:
            self._sems[key] = asyncio.Semaphore(target_cap)
            self._caps[key] = target_cap
        return self._sems[key]

    @asynccontextmanager
    async def limit(self, url_or_host: str, site_key: str = "", cap: Optional[int] = None) -> AsyncIterator[None]:
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        sem = self.get_semaphore(host, site_key=site_key, cap=cap)
        while True:
            wait_for = self._cooldown_until.get(host, 0.0) - time.monotonic()
            if wait_for <= 0:
                break
            await asyncio.sleep(min(wait_for, 15.0))
        async with sem:
            yield

    def record_throttle(self, url_or_host: str, status_code: int = 429) -> float:
        """Record a 429/503 response and set a shared per-host jittered exponential backoff."""
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        strikes = min(6, self._strikes.get(host, 0) + 1)
        self._strikes[host] = strikes
        base = 1.5 if status_code == 429 else 1.0
        delay = min(16.0, base * (2 ** (strikes - 1))) + random.uniform(0.05, 0.45)
        until = time.monotonic() + delay
        if until > self._cooldown_until.get(host, 0.0):
            self._cooldown_until[host] = until
        return delay

    def record_success(self, url_or_host: str) -> None:
        host = urlsplit(url_or_host).netloc.lower() if "://" in url_or_host else url_or_host.lower()
        if self._strikes.get(host, 0) > 0:
            self._strikes[host] = max(0, self._strikes[host] - 1)


host_limiter = HostLimiter()


def referer_for_site(site: str, target_url: str) -> str:
    s = (site or "").strip().lower()
    if s == "jable":
        return "https://jable.tv/"
    if s == "missav":
        return "https://missav.ai/"
    if s == "supjav":
        return "https://supjav.com/"
    if s == "hanime1":
        return "https://hanime1.me/"
    if s == "hanimetv":
        return "https://hanime.tv/"
    if s == "tnaflix":
        return "https://www.tnaflix.com/"
    if s == "erome":
        return "https://www.erome.com/"
    parsed = urlsplit(target_url)
    if parsed.scheme and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}/"
    return ""
