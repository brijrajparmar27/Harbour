import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import aiohttp
from aiohttp import web
import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import erome_service  # noqa: E402
import main as sidecar_main  # noqa: E402
from downloader.direct_file_engine import DirectFileDownloadJob  # noqa: E402
from downloader.telemetry import TelemetryHub  # noqa: E402
from http_pools import bulk_pool, interactive_pool, runtime_config  # noqa: E402
from sites import coomer, erome  # noqa: E402
from sites.manifest import get_manifest, referer_for_site, site_key_from_url  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(autouse=True)
def _reset_coomer(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(
        coomer,
        "_CREATORS_DISK_CACHE_PATH",
        str(tmp_path / "coomer_creators_cache.json.gz"),
    )
    runtime_config.update({"mode": "none", "url": ""}, [])
    coomer.reset_cache()
    yield
    runtime_config.update({"mode": "none", "url": ""}, [])
    coomer.reset_cache()


def test_coomer_manifest_and_url_helpers() -> None:
    m = get_manifest("coomer")
    assert m is not None
    assert m.kind == "album"
    assert m.category == "albums"
    assert m.mirrors == ["coomer.st"]
    assert "coomer.su" not in m.mirrors
    assert "coomer.su" in m.host_patterns
    assert m.max_concurrent_jobs == 2
    assert m.max_concurrent_requests == 3
    assert m.request_delay_ms == 400
    assert referer_for_site("coomer") == "https://coomer.st/"
    assert site_key_from_url("https://n2.coomer.st/data/aa/bb/clip.mp4") == "coomer"
    assert site_key_from_url("https://coomer.su/fansly/user/123") == "coomer"

    parsed_post = coomer.parse_coomer_url("https://coomer.st/onlyfans/user/hotcurvyjasmine/post/2037748208")
    assert parsed_post == {
        "kind": "post",
        "service": "onlyfans",
        "user": "hotcurvyjasmine",
        "post_id": "2037748208",
    }
    parsed_creator = coomer.parse_coomer_url("https://coomer.su/fansly/user/800702847065796609")
    assert parsed_creator == {
        "kind": "creator",
        "service": "fansly",
        "user": "800702847065796609",
    }


def test_coomer_post_detail_normalization_native_vs_external_and_flat_folder() -> None:
    payload = json.loads((FIXTURES / "coomer_post_detail.json").read_text(encoding="utf-8"))
    detail = coomer.normalize_post_detail(payload, host="coomer.st", creator_name="Hot Curvy Jasmine")

    assert detail["site_key"] == "coomer"
    assert detail["site_name"] == "Coomer"
    assert detail["creator_name"] == "Hot Curvy Jasmine"
    assert detail["title"] == "Beach: Day/1 *Special*"

    # Flat single-level directory name (no slashes or Windows-illegal chars)
    sub_dir = detail["sub_dir"]
    assert "/" not in sub_dir and "\\" not in sub_dir
    assert sub_dir.startswith("Hot Curvy Jasmine - Beach")

    # Native media deduplicated across file/attachments/previews/videos
    items = detail["items"]
    assert len(items) == 3
    assert [it["kind"] for it in items] == ["image", "image", "video"]
    assert items[0]["url"] == "https://n3.coomer.st/data/56/0b/560b7d65dc462caebf9a1530d95bd47374a0fdf2e40a585c83f3046b4ab1ba1e.jpg"
    assert items[0]["thumbnail"].startswith("https://img.coomer.st/thumbnail/data/56/0b/")
    # Second item had name "shot.jpg" but .png path; extension preserved & collision suffix applied
    assert items[1]["url"] == "https://n3.coomer.st/data/aa/bb/aabbccddeeff00112233445566778899.png"
    assert items[1]["filename"] == "shot.png"
    assert items[2]["url"] == "https://n2.coomer.st/data/d0/92/d092ca4cf523d11c1d62132cf6aba49f64f9a3f0fa9e735f3e31c337a0dd5c89.mp4"
    assert items[2]["thumbnail"] == ""
    assert detail["image_count"] == 2
    assert detail["video_count"] == 1

    # External third-party links separated cleanly; Coomer internal URL excluded
    ext_urls = [l["url"] for l in detail["external_links"]]
    assert ext_urls == [
        "https://mega.nz/file/abc#key",
        "https://pixeldrain.com/u/xyz999",
        "https://bunkr.si/a/sample123",
    ]
    assert all("coomer.st" not in u for u in ext_urls)
    # No external URL appears in native items
    assert all("mega.nz" not in it["url"] and "pixeldrain" not in it["url"] for it in items)

    # Fallback post folder uses post_id when title is empty
    assert coomer.build_post_folder_name("TinyMiracle", "", "811018011556196352") == "TinyMiracle - 811018011556196352"


@pytest.mark.asyncio
async def test_coomer_creator_search_ttl_cache_and_mirror_rotation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    creators_json = json.loads((FIXTURES / "coomer_creators.json").read_text(encoding="utf-8"))
    monkeypatch.setitem(coomer.MIRRORS, "coomer", ["coomer.st", "coomer.alt"])
    calls = []

    async def fake_get(url: str, headers=None, timeout=20.0, **kwargs):
        calls.append((url, dict(headers or {})))
        if "coomer.st" in url:
            raise ConnectionError("coomer.st unreachable")
        return SimpleNamespace(status_code=200, json=lambda: creators_json)

    monkeypatch.setattr(coomer.interactive_pool, "get", AsyncMock(side_effect=fake_get))

    res1 = await coomer.search_creators(query="jasmine", service="onlyfans", sort="favorited", page=1)
    assert res1["total"] == 1
    assert res1["items"][0]["id"] == "hotcurvyjasmine"
    assert res1["items"][0]["avatar"] == "https://img.coomer.alt/icons/onlyfans/hotcurvyjasmine"
    assert any("coomer.alt/api/v1/creators" in u for u, _ in calls)
    assert all(hdrs.get("Accept") == "text/css" for _, hdrs in calls)

    # Second call within 30-min TTL must hit in-memory cache with zero new HTTP requests
    call_count_after_first = len(calls)
    res2 = await coomer.search_creators(query="", service="", sort="updated", page=1)
    assert len(calls) == call_count_after_first
    assert res2["total"] == 3
    assert res2["items"][0]["id"] == "800702847065796609"


@pytest.mark.asyncio
async def test_coomer_compact_creator_storage_lock_dedup_and_disk_cache(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    raw_creators = [
        {
            "id": "alpha_creator",
            "name": "Alpha Creator",
            "service": "onlyfans",
            "indexed": 1750000000,
            "updated": 1759000000,
            "favorited": 500,
            "unused_blob": "discard_me_" * 20,
            "extra_meta": {"nested": True},
        },
        {
            "id": "beta_creator",
            "name": "Beta Creator",
            "service": "fansly",
            "indexed": 1750000100,
            "updated": 1758000000,
            "favorited": 900,
            "unused_blob": "discard_me_2",
        },
    ]
    fetch_count = 0

    async def slow_get(url: str, headers=None, timeout=20.0, **kwargs):
        nonlocal fetch_count
        fetch_count += 1
        await asyncio.sleep(0.05)
        return SimpleNamespace(status_code=200, json=lambda: raw_creators)

    monkeypatch.setattr(coomer.interactive_pool, "get", AsyncMock(side_effect=slow_get))

    # Fire 5 concurrent creator searches: asyncio.Lock must deduplicate to 1 HTTP fetch
    results = await asyncio.gather(
        coomer.search_creators(query="alpha"),
        coomer.search_creators(query="beta"),
        coomer.search_creators(query=""),
        coomer.search_creators(service="fansly"),
        coomer.search_creators(sort="updated"),
    )
    assert fetch_count == 1
    assert results[0]["items"][0]["id"] == "alpha_creator"
    assert results[1]["items"][0]["id"] == "beta_creator"

    # Verify slotted CompactCreator storage discards unused JSON keys
    cached = coomer._creators_cache
    assert cached is not None and len(cached) == 2
    rec = cached[0]
    assert isinstance(rec, coomer.CompactCreator)
    assert not hasattr(rec, "__dict__")
    assert set(rec.__slots__) == {"id", "name", "service", "favorited", "updated", "name_lower"}
    assert rec.name_lower == "alpha creator"
    assert not hasattr(rec, "unused_blob")
    assert not hasattr(rec, "extra_meta")
    assert not hasattr(rec, "indexed")

    # Simulate restart by clearing in-memory cache: must load from gzipped disk cache without HTTP
    coomer.reset_cache()
    res_disk = await coomer.search_creators(query="beta")
    assert fetch_count == 1
    assert res_disk["items"][0]["id"] == "beta_creator"

    # Corrupt disk cache and clear memory: must fall back cleanly to HTTP fetch
    Path(coomer._CREATORS_DISK_CACHE_PATH).write_bytes(b"corrupt-gzip-payload")
    coomer.reset_cache()
    res_fallback = await coomer.search_creators(query="alpha")
    assert fetch_count == 2
    assert res_fallback["items"][0]["id"] == "alpha_creator"


def test_coomer_external_links_exclude_non_http_schemes() -> None:
    raw_html = (
        '<p>Check <a href="javascript:alert(1)">js</a> '
        '<a href="file:///etc/passwd">file</a> '
        '<a href="smb://10.0.0.1/share">smb</a> '
        '<a href="data:text/html,hi">data</a> '
        '<a href="javascript:open(\'https://should-not-leak.example\')">nested</a> '
        '<a href="https://mega.nz/file/ok">mega</a> '
        'and http://example.org/test.</p>'
    )
    body, links = coomer.extract_external_links_and_text(
        raw_html,
        embed={"url": "javascript:void(0)"},
    )
    assert "Check" in body
    urls = [item["url"] for item in links]
    assert urls == ["https://mega.nz/file/ok", "http://example.org/test"]


@pytest.mark.asyncio
async def test_proxy_config_propagates_to_http_pools(monkeypatch: pytest.MonkeyPatch) -> None:
    runtime_config.update({"mode": "custom", "url": "127.0.0.1:7890"}, [])
    assert runtime_config.get_proxy_kwargs() == {
        "proxies": {"http": "http://127.0.0.1:7890", "https": "http://127.0.0.1:7890"}
    }

    seen_kwargs = []

    class DummySession:
        async def get(self, url: str, **kwargs):
            seen_kwargs.append((url, kwargs))
            return SimpleNamespace(status_code=200)

        async def close(self):
            return None

    dummy = DummySession()
    monkeypatch.setattr(interactive_pool, "_session", dummy)
    monkeypatch.setattr(interactive_pool, "_proxy_snapshot", {"mode": "custom", "url": "127.0.0.1:7890"})

    await interactive_pool.get("https://n1.coomer.st/data/test.jpg")
    assert seen_kwargs[-1][1]["proxies"] == {
        "http": "http://127.0.0.1:7890",
        "https": "http://127.0.0.1:7890",
    }


@pytest.mark.asyncio
async def test_coomer_recent_posts_normalization_and_429_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    posts_json = json.loads((FIXTURES / "coomer_posts.json").read_text(encoding="utf-8"))
    attempts = 0

    async def fake_get(url: str, headers=None, timeout=20.0, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return SimpleNamespace(status_code=429, headers={}, content=b"rate limited")
        return SimpleNamespace(status_code=200, json=lambda: posts_json)

    monkeypatch.setattr(coomer.interactive_pool, "get", AsyncMock(side_effect=fake_get))
    # Shorten HostLimiter cooldown for fast deterministic test
    orig_record_throttle = coomer.host_limiter.record_throttle

    def fast_throttle(url_or_host: str, status_code: int = 429, site_key: str = "") -> float:
        d = orig_record_throttle(url_or_host, status_code, site_key=site_key)
        coomer.host_limiter._cooldown_until["coomer.st"] = 0.0
        coomer.host_limiter._cooldown_until["site:coomer"] = 0.0
        return d

    monkeypatch.setattr(coomer.host_limiter, "record_throttle", fast_throttle)

    res = await coomer.fetch_recent_posts(page=1)
    assert attempts == 2
    assert len(res["items"]) == 2
    assert res["has_more"] is True
    p0 = res["items"][0]
    assert p0["image_count"] == 1
    assert p0["video_count"] == 1
    assert p0["thumbnail"].startswith("https://img.coomer.st/thumbnail/data/")
    assert len(p0["external_links"]) == 1
    assert p0["external_links"][0]["url"] == "https://mega.nz/file/demo123"


@pytest.mark.asyncio
async def test_direct_file_engine_coomer_429_does_not_call_erome_refresh(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    erome_called = False

    async def fail_erome(_url: str):
        nonlocal erome_called
        erome_called = True
        raise AssertionError("erome.fetch_album must never be called for coomer")

    monkeypatch.setattr(erome, "fetch_album", fail_erome)

    async def fake_get(url: str, headers=None, timeout=30.0, stream=True, **kwargs):
        return SimpleNamespace(status_code=429, headers={}, aclose=AsyncMock())

    monkeypatch.setattr(bulk_pool, "get", AsyncMock(side_effect=fake_get))
    monkeypatch.setattr("downloader.direct_file_engine.asyncio.sleep", AsyncMock())

    events = []

    async def emit(evt):
        events.append(evt)

    hub = TelemetryHub(emit)
    out_path = str(tmp_path / "photo.jpg")
    job = DirectFileDownloadJob(
        job_id="coomer-429-test",
        page_url="https://n1.coomer.st/data/aa/bb/photo.jpg",
        site_key="coomer",
        resolved_url="https://n1.coomer.st/data/aa/bb/photo.jpg",
        headers={"Referer": "https://coomer.st/onlyfans/user/demo/post/1"},
        resolved_at=1000,
        output_path=out_path,
        part_path=f"{out_path}.part",
        emit_fn=emit,
        telemetry_hub=hub,
    )

    with pytest.raises(RuntimeError, match="HTTP 429"):
        await job.run()
    assert erome_called is False


@pytest.mark.asyncio
async def test_internal_media_proxy_accepts_coomer_site_param() -> None:
    seen = []

    async def handle_cdn(request: web.Request) -> web.Response:
        seen.append(dict(request.headers))
        return web.Response(status=200, body=b"IMGDATA", headers={"Content-Type": "image/jpeg"})

    cdn_app = web.Application()
    cdn_app.router.add_route("GET", "/{tail:.*}", handle_cdn)
    cdn_runner = web.AppRunner(cdn_app)
    await cdn_runner.setup()
    cdn_site = web.TCPSite(cdn_runner, "127.0.0.1", 0)
    await cdn_site.start()
    cdn_port = cdn_site._server.sockets[0].getsockname()[1]

    old_token = sidecar_main.AUTH_TOKEN
    sidecar_main.AUTH_TOKEN = "coomer-token"
    app = web.Application()
    erome_service.register_routes(app, sidecar_main._is_authorized)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]

    try:
        async with aiohttp.ClientSession() as client:
            async with client.get(
                f"http://127.0.0.1:{port}/internal/media",
                params={"site": "coomer", "url": f"http://127.0.0.1:{cdn_port}/data/test.jpg"},
                headers={"Authorization": "Bearer coomer-token"},
            ) as resp:
                assert resp.status == 200
                assert await resp.read() == b"IMGDATA"
        assert seen[-1]["Referer"] == "https://coomer.st/"
    finally:
        sidecar_main.AUTH_TOKEN = old_token
        await runner.cleanup()
        await cdn_runner.cleanup()
        await interactive_pool.close()
