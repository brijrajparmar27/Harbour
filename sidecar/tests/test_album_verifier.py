import asyncio
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from scripts import canary_probe
from sites import coomer, erome, indiansexstories3_albums, registry
from sites.crawler_utils import CfChallengeRequiredError, MirrorsBlockedError
from sites.manifest import get_manifest


@pytest.mark.asyncio
async def test_probe_site_supports_album_sites(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        erome,
        "browse_feed",
        AsyncMock(return_value={"items": [{"id": "a1", "url": "https://www.erome.com/a/a1"}]}),
    )
    monkeypatch.setattr(
        coomer,
        "fetch_recent_posts",
        AsyncMock(return_value={"items": [{"id": "p1", "service": "onlyfans", "user": "u1"}]}),
    )
    monkeypatch.setattr(
        indiansexstories3_albums,
        "browse_feed",
        AsyncMock(return_value={"items": [{"id": "g1", "url": "https://www.indiansexstories3.com/indian-sex-photos/g1/"}]}),
    )

    erome_res = await registry.probe_site("erome")
    assert erome_res["available"] is True
    assert erome_res["status"] == "ok"
    assert erome_res["site"] == "erome"
    assert erome_res["name"] == "Erome"
    assert "browseResult" not in erome_res

    coomer_res = await registry.probe_site("coomer")
    assert coomer_res["available"] is True
    assert coomer_res["status"] == "ok"
    assert coomer_res["site"] == "coomer"
    assert coomer_res["name"] == "Coomer"

    iss3_res = await registry.probe_site("indiansexstories3_albums")
    assert iss3_res["available"] is True
    assert iss3_res["status"] == "ok"
    assert iss3_res["site"] == "indiansexstories3_albums"
    assert iss3_res["name"] == "IndianSexStories3 Photos"


@pytest.mark.asyncio
async def test_probe_site_album_error_states(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        erome,
        "browse_feed",
        AsyncMock(side_effect=CfChallengeRequiredError("www.erome.com", "https://www.erome.com/explore")),
    )
    res_cf = await registry.probe_site("erome")
    assert res_cf["available"] is False
    assert res_cf["status"] == "cf_required"
    assert res_cf["host"] == "www.erome.com"

    monkeypatch.setattr(
        indiansexstories3_albums,
        "browse_feed",
        AsyncMock(side_effect=MirrorsBlockedError("https://www.indiansexstories3.com/category/indian-sex-photos/")),
    )
    res_blocked = await registry.probe_site("indiansexstories3_albums")
    assert res_blocked["available"] is False
    assert res_blocked["status"] == "blocked"

    monkeypatch.setattr(coomer, "fetch_recent_posts", AsyncMock(return_value={"items": []}))
    res_empty = await registry.probe_site("coomer")
    assert res_empty["available"] is False
    assert res_empty["status"] == "empty"

    async def slow_feed(*_args, **_kwargs):
        await asyncio.sleep(0.2)
        return {"items": []}

    monkeypatch.setattr(erome, "browse_feed", slow_feed)
    res_timeout = await registry.probe_site("erome", timeout=0.02)
    assert res_timeout["available"] is False
    assert res_timeout["status"] == "timeout"


@pytest.mark.asyncio
async def test_canary_probe_handles_iss3_albums(monkeypatch: pytest.MonkeyPatch) -> None:
    manifest = get_manifest("indiansexstories3_albums")
    assert manifest is not None

    monkeypatch.setattr(
        indiansexstories3_albums,
        "browse_feed",
        AsyncMock(return_value={"items": [{"url": "https://www.indiansexstories3.com/indian-sex-photos/demo/"}]}),
    )
    monkeypatch.setattr(
        indiansexstories3_albums,
        "fetch_album",
        AsyncMock(
            return_value={
                "url": "https://www.indiansexstories3.com/indian-sex-photos/demo/",
                "items": [
                    {
                        "url": "https://www.indiansexstories3.com/wp-content/uploads/2026/01/demo.jpg",
                        "referer": "https://www.indiansexstories3.com/indian-sex-photos/demo/",
                    }
                ],
            }
        ),
    )
    monkeypatch.setattr(canary_probe, "_probe_stream_url", AsyncMock(return_value="HTTP 200"))

    outcomes = await canary_probe.run_probes([manifest], timeout=5.0)
    assert len(outcomes) == 1
    assert outcomes[0].site == "indiansexstories3_albums"
    assert outcomes[0].status == "PASS"
    assert "albums=1, items=1, media=HTTP 200" in outcomes[0].details
