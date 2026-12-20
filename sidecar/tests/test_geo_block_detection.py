import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import main as sidecar_main
from sites import crawler_utils, missav, registry
from sites.crawler_utils import (
    CfChallengeRequiredError,
    GeoBlockedError,
    MirrorsBlockedError,
    is_cf_interstitial,
    is_geo_blocked_response,
)


def test_is_geo_blocked_response_distinguishes_geo_from_cf() -> None:
    # 451 Unavailable For Legal Reasons
    r_451 = SimpleNamespace(status_code=451, headers={}, content=b"Unavailable For Legal Reasons")
    assert is_geo_blocked_response(r_451) is True

    # Non-CF 403 geo-block landing page
    r_403_geo = SimpleNamespace(
        status_code=403,
        headers={},
        content=b"<html><body><h1>Sorry, this service is unavailable in your region.</h1></body></html>",
    )
    assert is_geo_blocked_response(r_403_geo) is True

    # Non-CF 200 geo-block landing page
    r_200_geo = SimpleNamespace(
        status_code=200,
        headers={},
        content=b"<html><body><p>This website is not available in your country.</p></body></html>",
    )
    assert is_geo_blocked_response(r_200_geo) is True

    # Full 200 catalog page (>200 KB) must not false-positive even if text mentions a phrase
    r_200_large = SimpleNamespace(
        status_code=200,
        headers={},
        content=b"<html><body>" + (b"x" * 210_000) + b"not available in your country</body></html>",
    )
    assert is_geo_blocked_response(r_200_large) is False

    # CF Turnstile / challenge must never be classified as geo-block
    r_403_cf_hdr = SimpleNamespace(
        status_code=403,
        headers={"cf-mitigated": "challenge"},
        content=b"not available in your country",
    )
    assert is_geo_blocked_response(r_403_cf_hdr) is False
    assert is_cf_interstitial(r_403_cf_hdr) is True

    r_403_cf_body = SimpleNamespace(
        status_code=403,
        headers={},
        content=b"<html><title>Just a moment...</title></html>",
    )
    assert is_geo_blocked_response(r_403_cf_body) is False
    assert is_cf_interstitial(r_403_cf_body) is True

    # Minimal 403 without geo-block body and minimal 429 CF Turnstile pages -> CF, not geo-blocked
    r_403_minimal = SimpleNamespace(
        status_code=403,
        headers={},
        content=b"<html><body>Access denied</body></html>",
    )
    assert is_geo_blocked_response(r_403_minimal) is False
    assert is_cf_interstitial(r_403_minimal) is True

    r_429_cf = SimpleNamespace(
        status_code=429,
        headers={"cf-mitigated": "challenge"},
        content=b"<html><body><div id='cf-browser-verification'></div></body></html>",
    )
    assert is_geo_blocked_response(r_429_cf) is False
    assert is_cf_interstitial(r_429_cf) is True

    r_429_minimal = SimpleNamespace(status_code=429, headers={}, content=b"Too Many Requests")
    assert is_geo_blocked_response(r_429_minimal) is False
    assert is_cf_interstitial(r_429_minimal) is True


@pytest.mark.asyncio
async def test_fetch_with_mirrors_raises_geo_blocked_before_cf(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_get_403_geo(url: str, **kwargs):
        return SimpleNamespace(
            status_code=403,
            headers={},
            content=b"<html><body>Access from your country is restricted.</body></html>",
            text="<html><body>Access from your country is restricted.</body></html>",
            url=url,
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_get_403_geo))
    crawler_utils._active_hosts.pop("missav", None)

    with pytest.raises(GeoBlockedError) as exc_info:
        await crawler_utils.fetch_with_mirrors(
            "https://missav.ws/en/demo",
            "missav",
            lambda _r: True,
        )

    assert isinstance(exc_info.value, MirrorsBlockedError)
    assert exc_info.value.host == "missav.ai"

    # HTTP 451 also raises GeoBlockedError before CF classification
    async def fake_get_451(url: str, **kwargs):
        return SimpleNamespace(
            status_code=451,
            headers={},
            content=b"Unavailable For Legal Reasons",
            text="Unavailable For Legal Reasons",
            url=url,
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_get_451))
    with pytest.raises(GeoBlockedError):
        await crawler_utils.fetch_with_mirrors(
            "https://missav.ws/en/demo",
            "missav",
            lambda _r: True,
        )

    # Minimal 429 CF Turnstile page raises CfChallengeRequiredError (not GeoBlockedError)
    async def fake_get_429_cf(url: str, **kwargs):
        return SimpleNamespace(
            status_code=429,
            headers={},
            content=b"<html><title>Just a moment...</title></html>",
            text="<html><title>Just a moment...</title></html>",
            url=url,
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_get_429_cf))
    with pytest.raises(CfChallengeRequiredError):
        await crawler_utils.fetch_with_mirrors(
            "https://missav.ws/en/demo",
            "missav",
            lambda _r: True,
        )


@pytest.mark.asyncio
async def test_probe_site_geo_blocked_and_vpn_timeout_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        missav,
        "fetch_page",
        AsyncMock(side_effect=GeoBlockedError("https://missav.ai/en/new", host="missav.ai")),
    )
    res_geo = await registry.probe_site("missav")
    assert res_geo["available"] is False
    assert res_geo["status"] == "geo_blocked"
    assert res_geo["host"] == "missav.ai"
    assert res_geo["vpnEligible"] is True

    monkeypatch.setattr(
        missav,
        "fetch_page",
        AsyncMock(side_effect=MirrorsBlockedError("https://missav.ai/en/new", host="missav.ai")),
    )
    res_blk = await registry.probe_site("missav")
    assert res_blk["available"] is False
    assert res_blk["status"] == "blocked"
    assert res_blk["vpnEligible"] is True

    async def slow_page(_url: str):
        await asyncio.sleep(0.1)
        return []

    monkeypatch.setattr(missav, "fetch_page", slow_page)
    res_to = await registry.probe_site("missav", timeout=0.02)
    assert res_to["available"] is False
    assert res_to["status"] == "timeout"
    assert res_to["vpnEligible"] is True

    # Verify non-VPN site uses 3.0s fetch_overrides_context timeout and 7.0s wait_for budget,
    # while VPN-routed site bumps fetch_overrides_context timeout to 8.0s and wait_for budget >= 12.0s.
    observed: dict = {}
    wait_for_timeouts: list = []
    real_wait_for = asyncio.wait_for

    async def spy_wait_for(coro, timeout=None):
        wait_for_timeouts.append(timeout)
        return await real_wait_for(coro, timeout=timeout)

    async def inspect_context(_url: str):
        observed["ctx"] = dict(crawler_utils._fetch_overrides.get() or {})
        return [{"url": "https://missav.ai/en/v1", "title": "demo"}]

    monkeypatch.setattr(missav, "fetch_page", inspect_context)
    monkeypatch.setattr(registry.asyncio, "wait_for", spy_wait_for)
    monkeypatch.setattr(registry.runtime_config, "is_vpn_site", lambda _key: False, raising=False)
    res_direct = await registry.probe_site("missav", timeout=7.0)
    assert res_direct["available"] is True
    assert observed["ctx"]["timeout"] == 3.0
    assert wait_for_timeouts[-1] == 7.0

    monkeypatch.setattr(registry.runtime_config, "is_vpn_site", lambda key: key == "missav", raising=False)
    res_ok = await registry.probe_site("missav", timeout=7.0)
    assert res_ok["available"] is True
    assert observed["ctx"]["timeout"] == 8.0
    assert wait_for_timeouts[-1] >= 12.0


@pytest.mark.asyncio
async def test_ws_command_maps_geo_blocked_error_code(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sent = []

    class FakeWs:
        closed = False

        async def send_json(self, data):
            sent.append(data)

    monkeypatch.setattr(
        sidecar_main,
        "browse_site",
        AsyncMock(side_effect=GeoBlockedError("https://missav.ai/en/new", host="missav.ai")),
    )
    await sidecar_main._handle_ws_command(FakeWs(), {"id": "req-1", "cmd": "browse", "site": "missav"})
    assert len(sent) == 1
    assert sent[0]["ok"] is False
    assert sent[0]["error_code"] == "GEO_BLOCKED"
    assert sent[0]["host"] == "missav.ai"

    sent.clear()
    monkeypatch.setattr(
        sidecar_main,
        "browse_site",
        AsyncMock(side_effect=MirrorsBlockedError("https://missav.ai/en/new", host="missav.ai")),
    )
    await sidecar_main._handle_ws_command(FakeWs(), {"id": "req-2", "cmd": "browse", "site": "missav"})
    assert len(sent) == 1
    assert sent[0]["ok"] is False
    assert sent[0]["error_code"] == "MIRRORS_BLOCKED"
    assert sent[0]["host"] == "missav.ai"
