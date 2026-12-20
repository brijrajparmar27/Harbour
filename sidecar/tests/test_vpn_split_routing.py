import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import http_pools
import main as sidecar_main
from http_pools import (
    BulkPool,
    InteractivePool,
    RuntimeConfigStore,
    set_vpn_error_callback,
    site_request_context,
)
from sites import erome


def test_runtime_config_split_routing_and_backward_compat() -> None:
    store = RuntimeConfigStore()

    # Backward-compatible 2-arg update & 0-arg get_proxy_kwargs
    store.update({"mode": "custom", "url": "127.0.0.1:7890"}, [])
    assert store.get_proxy_kwargs() == {
        "proxies": {"http": "http://127.0.0.1:7890", "https": "http://127.0.0.1:7890"}
    }
    assert store.is_vpn_site("missav") is False

    # Enable VPN only for missav (via alias/canonical) and hanime.tv -> hanimetv
    store.update(
        {"mode": "custom", "url": "127.0.0.1:7890"},
        [],
        {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["missav", "hanime.tv"]},
    )

    assert store.is_vpn_site("missav") is True
    assert store.is_vpn_site("hanimetv") is True
    assert store.is_vpn_site("hanime1") is False
    assert store.is_vpn_site("jable") is False
    assert store.is_vpn_site(url="https://missav.ai/en/new") is True
    assert store.is_vpn_site(url="https://jable.tv/latest-updates/") is False

    # Third-party CDN URL inherits active site_request_context("missav")
    with site_request_context("missav"):
        assert store.get_proxy_kwargs(url="https://cdn.example.net/seg/0.ts") == {
            "proxies": {"http": "https://u:p@1.2.3.4:443", "https": "https://u:p@1.2.3.4:443"}
        }
        assert store.get_proxy_kwargs() == {
            "proxies": {"http": "https://u:p@1.2.3.4:443", "https": "https://u:p@1.2.3.4:443"}
        }

    # Non-VPN site falls back to custom proxy when configured, or stays direct when mode=none
    with site_request_context("jable"):
        assert store.get_proxy_kwargs(url="https://cdn.example.net/seg/0.ts") == {
            "proxies": {"http": "http://127.0.0.1:7890", "https": "http://127.0.0.1:7890"}
        }

    store.update(
        {"mode": "none", "url": ""},
        [],
        {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["missav"]},
    )
    with site_request_context("jable"):
        assert store.get_proxy_kwargs(url="https://cdn.example.net/seg/0.ts") == {}
    with site_request_context("missav"):
        assert store.get_proxy_kwargs(url="https://cdn.example.net/seg/0.ts") == {
            "proxies": {"http": "https://u:p@1.2.3.4:443", "https": "https://u:p@1.2.3.4:443"}
        }

    # 2-arg update clears VPN state
    store.update({"mode": "none", "url": ""}, [])
    assert store.is_vpn_site("missav") is False
    assert store.get_proxy_kwargs() == {}


@pytest.mark.asyncio
async def test_dual_session_isolation_socket_budgets_and_vpn_reset(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created_sessions = []

    class FakeSession:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.closed = False
            self.calls = []
            created_sessions.append(self)

        async def get(self, url: str, **kwargs):
            self.calls.append(("GET", url, kwargs))
            return SimpleNamespace(status_code=200, headers={}, text="ok")

        async def post(self, url: str, **kwargs):
            self.calls.append(("POST", url, kwargs))
            return SimpleNamespace(status_code=200, headers={}, text="ok")

        async def close(self):
            self.closed = True

    monkeypatch.setattr(http_pools, "AsyncSession", FakeSession)

    ipool = InteractivePool()
    bpool = BulkPool()
    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)

    try:
        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["missav"]},
        )

        # Direct site uses _direct_session with max_clients=32 (Interactive) / 96 (Bulk)
        with site_request_context("jable"):
            await ipool.get("https://jable.tv/")
            await ipool.post("https://jable.tv/api", data={"k": "v"})
            await bpool.get("https://cdn.example.com/a.ts")

        assert ipool._direct_session is not None
        assert ipool._vpn_session is None
        assert ipool._direct_session.kwargs["max_clients"] == 32
        assert bpool._direct_session.kwargs["max_clients"] == 96
        assert "proxies" not in ipool._direct_session.calls[-1][2]
        assert ipool._direct_session.calls[-1][0] == "POST"

        # VPN site uses isolated _vpn_session with capped max_clients=16 (Interactive) / 48 (Bulk)
        with site_request_context("missav"):
            await ipool.post("https://missav.ai/api", data={"a": 1})
            await bpool.get("https://cdn.example.com/seg.ts")

        assert ipool._vpn_session is not None
        assert ipool._vpn_session is not ipool._direct_session
        assert ipool._vpn_session.kwargs["max_clients"] == 16
        assert bpool._vpn_session.kwargs["max_clients"] == 48
        assert ipool._vpn_session.calls[-1][2]["proxies"] == {
            "http": "https://u:p@1.2.3.4:443",
            "https": "https://u:p@1.2.3.4:443",
        }

        # Changing VPN proxy_url resets _vpn_session without closing _direct_session
        first_direct = ipool._direct_session
        first_vpn = ipool._vpn_session
        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@5.6.7.8:443", "sites": ["missav"]},
        )
        with site_request_context("missav"):
            await ipool.get("https://missav.ai/")

        assert first_direct.closed is False
        assert first_vpn.closed is True
        assert ipool._vpn_session is not first_vpn
    finally:
        await ipool.close()
        await bpool.close()
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)


@pytest.mark.asyncio
async def test_erome_html_pool_splits_vpn_and_direct_sessions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    created = []

    class FakePlainSession:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.calls = []
            created.append(self)

        async def get(self, url: str, **kwargs):
            self.calls.append((url, kwargs))
            return SimpleNamespace(status_code=200)

        async def close(self):
            return None

    monkeypatch.setattr(http_pools, "AsyncSession", FakePlainSession)

    pool = erome._EromeHtmlPool()
    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)
    try:
        http_pools.runtime_config.update({"mode": "none", "url": ""}, [])
        await pool.get("https://www.erome.com/explore")
        assert pool._direct_session is not None
        assert "impersonate" not in pool._direct_session.kwargs
        assert pool._direct_session.kwargs["trust_env"] is False
        assert "proxies" not in pool._direct_session.calls[-1][1]

        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["erome"]},
        )
        await pool.get("https://www.erome.com/explore")
        assert pool._vpn_session is not None
        assert pool._vpn_session is not pool._direct_session
        assert pool._direct_session.kwargs["max_clients"] == 16
        assert pool._vpn_session.kwargs["max_clients"] == 8
        assert pool._vpn_session.calls[-1][1]["proxies"] == {
            "http": "https://u:p@1.2.3.4:443",
            "https": "https://u:p@1.2.3.4:443",
        }
    finally:
        await pool.close()
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)


@pytest.mark.asyncio
async def test_vpn_proxy_error_407_and_repeated_connect_drops(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    events = []

    async def capture_err(status: int, message: str) -> None:
        events.append((status, message))

    mode = {"behavior": "407"}

    class FakeErrSession:
        def __init__(self, **_kwargs):
            pass

        async def get(self, _url: str, **_kwargs):
            if mode["behavior"] == "407":
                return SimpleNamespace(status_code=407)
            raise ConnectionError("proxy tunnel failed")

        async def close(self):
            return None

    monkeypatch.setattr(http_pools, "AsyncSession", FakeErrSession)
    set_vpn_error_callback(capture_err)

    ipool = InteractivePool()
    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)
    try:
        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["missav"]},
        )
        with site_request_context("missav"):
            await ipool.get("https://missav.ai/")
            assert len(events) == 1
            assert events[0][0] == 407

            mode["behavior"] = "drop"
            for _ in range(3):
                with pytest.raises(ConnectionError):
                    await ipool.get("https://missav.ai/")
            assert len(events) == 2
            assert events[1][0] == 0
    finally:
        set_vpn_error_callback(None)
        await ipool.close()
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)


@pytest.mark.asyncio
async def test_ws_sync_config_and_hanimetv_fetch_context(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent = []

    class FakeWs:
        closed = False

        async def send_json(self, data):
            sent.append(data)

    observed = {}

    async def fake_post(url: str, **kwargs):
        observed["url"] = url
        observed["proxy"] = http_pools.runtime_config.get_proxy_kwargs(url=url)
        observed["data"] = kwargs.get("data")
        return SimpleNamespace(status_code=200, headers={"x-token": "abc"}, text="{}")

    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)
    monkeypatch.setattr(sidecar_main.interactive_pool, "post", AsyncMock(side_effect=fake_post))
    monkeypatch.setattr(sidecar_main.interactive_pool, "reset_direct", AsyncMock())
    monkeypatch.setattr(sidecar_main.interactive_pool, "reset_vpn", AsyncMock())
    monkeypatch.setattr(sidecar_main.bulk_pool, "reset_direct", AsyncMock())
    monkeypatch.setattr(sidecar_main.bulk_pool, "reset_vpn", AsyncMock())

    try:
        await sidecar_main._handle_ws_command(
            FakeWs(),
            {
                "id": "sync-1",
                "cmd": "sync_config",
                "proxy": {"mode": "none", "url": ""},
                "site_sessions": [],
                "vpn": {
                    "enabled": True,
                    "proxyUrl": "https://u:p@1.2.3.4:443",
                    "sites": ["hanimetv"],
                },
            },
        )
        assert sent[-1]["ok"] is True
        assert sent[-1]["data"]["vpn_enabled"] is True
        assert sent[-1]["data"]["vpn_sites"] == ["hanimetv"]

        await sidecar_main._handle_ws_command(
            FakeWs(),
            {
                "id": "htv-1",
                "cmd": "hanimetv.fetch",
                "method": "POST",
                "url": "https://auth.hanime.tv/api/v11/handshake",
                "headers": {"content-type": "application/json"},
                "body": '{"token":"t"}',
            },
        )
        assert sent[-1]["ok"] is True
        assert sent[-1]["data"]["status"] == 200
        assert sent[-1]["data"]["headers"]["x-token"] == "abc"
        assert observed["proxy"] == {
            "proxies": {"http": "https://u:p@1.2.3.4:443", "https": "https://u:p@1.2.3.4:443"}
        }
    finally:
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)


@pytest.mark.asyncio
async def test_ws_vpn_probe_command(monkeypatch: pytest.MonkeyPatch) -> None:
    sent = []
    sessions = []

    class FakeWs:
        closed = False

        async def send_json(self, data):
            sent.append(data)

    behavior = {"mode": "apple_ok"}

    class FakeProbeSession:
        def __init__(self, **kwargs):
            self.kwargs = kwargs
            self.closed = False
            self.calls = []
            sessions.append(self)

        async def get(self, url: str, **kwargs):
            self.calls.append((url, kwargs))
            mode = behavior["mode"]
            if mode == "apple_ok" and "captive.apple.com" in url:
                return SimpleNamespace(status_code=200, text="<HTML><BODY>Success</BODY></HTML>")
            if mode == "fallback_gstatic":
                if "captive.apple.com" in url:
                    raise ConnectionError("blocked")
                if "generate_204" in url:
                    return SimpleNamespace(status_code=204, text="")
            if mode == "auth_407":
                return SimpleNamespace(status_code=407, text="Proxy Auth Required")
            raise ConnectionError("unreachable")

        async def close(self):
            self.closed = True

    monkeypatch.setattr(sidecar_main, "AsyncSession", FakeProbeSession)

    # 1. Invalid proxyUrl returns ok=False without opening a session
    await sidecar_main._handle_ws_command(
        FakeWs(),
        {"id": "probe-bad", "cmd": "vpn.probe", "proxyUrl": "socks5://1.2.3.4:1080"},
    )
    assert sent[-1]["ok"] is True
    assert sent[-1]["data"]["ok"] is False
    assert len(sessions) == 0

    # 2. First probe passes (captive.apple.com)
    proxy_url = "https://u:p@1.2.3.4:443"
    await sidecar_main._handle_ws_command(
        FakeWs(),
        {"id": "probe-1", "cmd": "vpn.probe", "proxyUrl": proxy_url},
    )
    assert sent[-1]["ok"] is True
    assert sent[-1]["data"]["ok"] is True
    assert sent[-1]["data"]["probe"] == "https://captive.apple.com/"
    assert sessions[-1].kwargs["trust_env"] is False
    assert sessions[-1].kwargs["impersonate"] == "chrome"
    assert sessions[-1].calls[0][1]["proxies"] == {"http": proxy_url, "https": proxy_url}
    assert sessions[-1].closed is True

    # 3. Fallback to generate_204 when first probe fails
    behavior["mode"] = "fallback_gstatic"
    await sidecar_main._handle_ws_command(
        FakeWs(),
        {"id": "probe-2", "cmd": "vpn.probe", "proxyUrl": proxy_url},
    )
    assert sent[-1]["data"]["ok"] is True
    assert sent[-1]["data"]["status"] == 204
    assert sessions[-1].closed is True

    # 4. 407 aborts immediately
    behavior["mode"] = "auth_407"
    await sidecar_main._handle_ws_command(
        FakeWs(),
        {"id": "probe-3", "cmd": "vpn.probe", "proxyUrl": proxy_url},
    )
    assert sent[-1]["data"]["ok"] is False
    assert sent[-1]["data"]["status"] == 407
    assert len(sessions[-1].calls) == 1
    assert sessions[-1].closed is True

    # 5. All probes unreachable returns ok=False and closes session
    behavior["mode"] = "unreachable"
    await sidecar_main._handle_ws_command(
        FakeWs(),
        {"id": "probe-4", "cmd": "vpn.probe", "proxyUrl": proxy_url},
    )
    assert sent[-1]["ok"] is True
    assert sent[-1]["data"]["ok"] is False
    assert sessions[-1].closed is True


@pytest.mark.asyncio
async def test_ws_handler_emits_vpn_proxy_error_event_on_407(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from aiohttp import web
    from aiohttp.test_utils import TestClient, TestServer

    emitted = []

    async def fake_emit(payload):
        emitted.append(payload)

    class Fake407Session:
        def __init__(self, **_kwargs):
            pass

        async def get(self, _url: str, **_kwargs):
            return SimpleNamespace(status_code=407)

        async def close(self):
            return None

    monkeypatch.setattr(http_pools, "AsyncSession", Fake407Session)
    monkeypatch.setattr(sidecar_main.download_manager, "emit", fake_emit)
    monkeypatch.setattr(sidecar_main, "_is_authorized", lambda _req: True)

    app = web.Application()
    app.router.add_get("/ws", sidecar_main.ws_handler)

    ipool = InteractivePool()
    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)
    try:
        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["missav"]},
        )
        async with TestClient(TestServer(app)) as client:
            async with client.ws_connect("/ws") as _ws:
                with site_request_context("missav"):
                    await ipool.get("https://missav.ai/")
        assert any(
            ev.get("type") == "vpn.proxy_error" and ev.get("status") == 407
            for ev in emitted
        )
    finally:
        http_pools._vpn_error_callback = None
        await ipool.close()
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)


@pytest.mark.asyncio
async def test_vpn_transfer_timeout_does_not_trigger_proxy_error_and_retires_gracefully(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    events = []

    async def on_vpn_err(status: int, message: str) -> None:
        events.append((status, message))

    started = asyncio.Event()
    release = asyncio.Event()
    sessions = []

    class FakeSession:
        def __init__(self, **_kwargs):
            self.closed = False
            self.mode = "transfer_timeout"
            sessions.append(self)

        async def get(self, url: str, **_kwargs):
            if self.mode == "transfer_timeout":
                raise RuntimeError(
                    "Failed to perform, curl: (28) Operation timed out after 15001 milliseconds with 266405 out of 532792 bytes received."
                )
            if self.mode == "slow_transfer":
                raise RuntimeError(
                    "Failed to perform, curl: (28) Operation too slow. Less than 1 bytes/sec transferred the last 20 seconds."
                )
            if self.mode == "inflight":
                started.set()
                await release.wait()
                return SimpleNamespace(status_code=200, text="ok")
            return SimpleNamespace(status_code=200, text="ok")

        async def close(self):
            self.closed = True

    monkeypatch.setattr(http_pools, "AsyncSession", FakeSession)
    ipool = InteractivePool()
    old_proxy = dict(http_pools.runtime_config.proxy)
    old_vpn = dict(http_pools.runtime_config.vpn)
    set_vpn_error_callback(on_vpn_err)

    try:
        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@1.2.3.4:443", "sites": ["pornhub"]},
        )

        # Partial-byte curl (28) and low-speed curl (28) must NOT trigger vpn.proxy_error
        with site_request_context("pornhub"):
            for _ in range(4):
                with pytest.raises(RuntimeError):
                    await ipool.get("https://ev-h.phncdn.com/seg.ts")
            sessions[-1].mode = "slow_transfer"
            for _ in range(4):
                with pytest.raises(RuntimeError):
                    await ipool.get("https://hv-h.phncdn.com/seg.ts")
        assert events == []

        # Rotating VPN while a request is in flight must defer closing the old session until finished
        first_session = sessions[-1]
        first_session.mode = "inflight"

        async def _run_inflight():
            with site_request_context("pornhub"):
                return await ipool.get("https://ev-h.phncdn.com/seg2.ts")

        task = asyncio.create_task(_run_inflight())
        await started.wait()

        http_pools.runtime_config.update(
            {"mode": "none", "url": ""},
            [],
            {"enabled": True, "proxyUrl": "https://u:p@5.6.7.8:443", "sites": ["pornhub"]},
        )
        await ipool.reset_vpn()
        assert first_session.closed is False

        release.set()
        res = await task
        assert res.status_code == 200
        assert first_session.closed is True
    finally:
        set_vpn_error_callback(None)
        await ipool.close()
        http_pools.runtime_config.update(old_proxy, [], old_vpn or None)
