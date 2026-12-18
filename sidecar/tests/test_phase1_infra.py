import asyncio
import json
import sys
from pathlib import Path
from typing import Any, AsyncIterator, Dict, List, Optional
from unittest.mock import AsyncMock

import pytest
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import preview_proxy as preview_proxy_mod
from http_pools import RuntimeConfigStore
from preview_proxy import PreviewProxyManager


class _FakeUpstreamResponse:
    def __init__(
        self,
        status_code: int,
        headers: Dict[str, str],
        chunks: Optional[List[bytes]] = None,
    ) -> None:
        self.status_code = status_code
        self.headers = {k.lower(): v for k, v in headers.items()}
        self._chunks = chunks or []
        self.iterated = False
        self.closed = False

    async def aiter_content(self, chunk_size: int = 32768) -> AsyncIterator[bytes]:
        self.iterated = True
        for chunk in self._chunks:
            yield chunk

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_preview_direct_head_uses_range_get_without_streaming_and_conditional_accept_ranges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mgr = PreviewProxyManager(idle_ttl_sec=60.0)
    app = web.Application()
    mgr.register_routes(app)

    calls: List[Dict[str, Any]] = []
    upstreams: List[_FakeUpstreamResponse] = []

    async def fake_get(url: str, **kwargs: Any) -> _FakeUpstreamResponse:
        calls.append({"url": url, "headers": dict(kwargs.get("headers") or {})})
        if "no-range" in url:
            resp = _FakeUpstreamResponse(
                status_code=200,
                headers={"content-type": "video/mp4", "content-length": "98765"},
                chunks=[b"should-not-read"],
            )
        elif "explicit-bytes" in url:
            resp = _FakeUpstreamResponse(
                status_code=200,
                headers={
                    "content-type": "video/mp4",
                    "content-length": "54321",
                    "accept-ranges": "bytes",
                },
                chunks=[b"should-not-read"],
            )
        else:
            resp = _FakeUpstreamResponse(
                status_code=206,
                headers={
                    "content-type": "video/mp4",
                    "content-range": "bytes 0-0/123456",
                    "content-length": "1",
                },
                chunks=[b"x"],
            )
        upstreams.append(resp)
        return resp

    monkeypatch.setattr(preview_proxy_mod.interactive_pool, "get", AsyncMock(side_effect=fake_get))

    async def resolve_ok(page_url: str, _pref: str) -> Dict[str, Any]:
        return {"direct_url": page_url, "site_key": "erome", "title": "demo", "headers": {}}

    s_206 = await mgr.start_session("https://cdn.example/range.mp4", "best", resolve_ok)
    s_no_range = await mgr.start_session("https://cdn.example/no-range.mp4", "best", resolve_ok)
    s_explicit = await mgr.start_session("https://cdn.example/explicit-bytes.mp4", "best", resolve_ok)

    async with TestClient(TestServer(app)) as client:
        r1 = await client.head(s_206["path"])
        assert r1.status == 200
        assert r1.headers.get("Content-Length") == "123456"
        assert r1.headers.get("Accept-Ranges") == "bytes"
        assert r1.headers.get("Content-Type") == "video/mp4"

        r2 = await client.head(s_no_range["path"])
        assert r2.status == 200
        assert r2.headers.get("Content-Length") == "98765"
        assert "Accept-Ranges" not in r2.headers

        r3 = await client.head(s_explicit["path"])
        assert r3.status == 200
        assert r3.headers.get("Content-Length") == "54321"
        assert r3.headers.get("Accept-Ranges") == "bytes"

    assert len(calls) == 3
    assert all(c["headers"].get("Range") == "bytes=0-0" for c in calls)
    assert all(not u.iterated and u.closed for u in upstreams)


@pytest.mark.asyncio
async def test_preview_direct_single_flight_refresh_on_403_and_410(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    mgr = PreviewProxyManager(idle_ttl_sec=60.0)
    app = web.Application()
    mgr.register_routes(app)

    resolve_calls = 0

    async def resolve_fn(page_url: str, _pref: str) -> Dict[str, Any]:
        nonlocal resolve_calls
        resolve_calls += 1
        await asyncio.sleep(0.02)
        if resolve_calls == 1:
            return {
                "direct_url": "https://cdn.example/expired-v1.mp4",
                "site_key": "erome",
                "title": "demo",
                "headers": {"Referer": "https://www.erome.com/a/1"},
            }
        return {
            "direct_url": "https://cdn.example/fresh-v2.mp4",
            "site_key": "erome",
            "title": "demo",
            "headers": {"Referer": "https://www.erome.com/a/2"},
        }

    async def fake_get(url: str, **kwargs: Any) -> _FakeUpstreamResponse:
        hdrs = kwargs.get("headers") or {}
        if "expired-v1.mp4" in url:
            return _FakeUpstreamResponse(status_code=403, headers={"content-type": "text/plain"})
        if "expired-v2.mp4" in url:
            return _FakeUpstreamResponse(status_code=410, headers={"content-type": "text/plain"})
        assert hdrs.get("Referer") == "https://www.erome.com/a/2"
        return _FakeUpstreamResponse(
            status_code=206,
            headers={"content-type": "video/mp4", "content-range": "bytes 0-3/4", "content-length": "4"},
            chunks=[b"abcd"],
        )

    monkeypatch.setattr(preview_proxy_mod.interactive_pool, "get", AsyncMock(side_effect=fake_get))

    session_info = await mgr.start_session("https://www.erome.com/a/demo", "best", resolve_fn)
    assert resolve_calls == 1

    async with TestClient(TestServer(app)) as client:
        # Fire two concurrent GETs against the expired URL; resolve_fn should run only once more.
        r1, r2 = await asyncio.gather(
            client.get(session_info["path"], headers={"Range": "bytes=0-3"}),
            client.get(session_info["path"], headers={"Range": "bytes=0-3"}),
        )
        assert r1.status == 206
        assert r2.status == 206
        assert await r1.read() == b"abcd"
        assert await r2.read() == b"abcd"
        assert resolve_calls == 2

        # Also verify 410 triggers single-flight refresh.
        session = mgr.get_session(session_info["token"])
        assert session is not None
        session.direct_url = "https://cdn.example/expired-v2.mp4"
        r3 = await client.get(session_info["path"], headers={"Range": "bytes=0-3"})
        assert r3.status == 206
        assert await r3.read() == b"abcd"
        assert resolve_calls == 3


def test_runtime_config_cf_override_blocks_cross_domain_leaks_and_allows_mirrors() -> None:
    store = RuntimeConfigStore()
    store.update(
        proxy=None,
        site_sessions=[
            {
                "site_key": "missav",
                "active_host": "missav.ai",
                "cf_clearance": "missav-token",
                "user_agent": "UA-MissAV",
                "cookies_json": json.dumps({"session": "abc"}),
            },
            {
                "site_key": "erome",
                "active_host": "www.erome.com",
                "cf_clearance": "erome-token",
                "user_agent": "UA-Erome",
                "cookies_json": json.dumps({"erome_sess": "xyz"}),
            },
        ],
    )

    # Unrelated third-party embed host must NOT receive missav/erome cookies.
    assert store.get_cf_override("missav", "luluvido.com") is None
    assert store.get_cf_override("erome", "cdn.thirdparty.net") is None

    # Empty host still falls back to site_key.
    ov_empty = store.get_cf_override("missav", "")
    assert ov_empty is not None
    assert ov_empty["cf_clearance"] == "missav-token"

    # Manifest mirror & subdomain matches are allowed.
    ov_mirror = store.get_cf_override("missav", "missav.ws")
    assert ov_mirror is not None
    assert ov_mirror["cf_clearance"] == "missav-token"

    ov_sub = store.get_cf_override("erome", "v1.erome.com")
    assert ov_sub is not None
    assert ov_sub["cf_clearance"] == "erome-token"

    # Explicit host match in sessions_by_host works even for third-party embed hosts.
    store.update(
        proxy=None,
        site_sessions=[
            {
                "site_key": "luluvido.com",
                "active_host": "luluvido.com",
                "cf_clearance": "lulu-token",
                "user_agent": "UA-Lulu",
                "cookies_json": "{}",
            }
        ],
    )
    ov_lulu = store.get_cf_override("erome", "luluvido.com")
    assert ov_lulu is not None
    assert ov_lulu["cf_clearance"] == "lulu-token"
