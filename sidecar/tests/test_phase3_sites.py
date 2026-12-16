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

from downloader.hls_engine import HlsDownloadJob
from downloader.mp4_engine import Mp4DownloadJob
from downloader.telemetry import TelemetryHub
from sites import eporner, javbangers, registry, spankbang, url_handlers
from sites.crawler_utils import CfChallengeRequiredError

FIXTURES = Path(__file__).parent / "fixtures"


def test_phase3_adapters_registered_and_pagination() -> None:
    for key in ("javbangers", "eporner", "spankbang"):
        adapter = registry.get_adapter(key)
        assert adapter.SITE_KEY == key
        assert len(adapter.CATEGORIES) >= 5

    assert javbangers.page_url("https://www.javbangers.com/latest-updates/", 2) == "https://www.javbangers.com/latest-updates/2/"
    assert javbangers.page_url("https://www.javbangers.com/latest-updates/2/", 1) == "https://www.javbangers.com/latest-updates/"
    assert javbangers.search_url("stars 172") == "https://www.javbangers.com/search/stars%20172/"
    assert javbangers.page_url("https://www.javbangers.com/search/stars/", 2) == "https://www.javbangers.com/search/stars/?from_videos=2"

    assert spankbang.page_url("https://spankbang.com/trending_videos/", 2) == "https://spankbang.com/trending_videos/2/"
    assert spankbang.page_url("https://spankbang.com/trending_videos/2/", 1) == "https://spankbang.com/trending_videos/"
    assert spankbang.search_url("asian hd") == "https://spankbang.com/s/asian%20hd/"
    assert spankbang.page_url(spankbang.search_url("asian"), 3) == "https://spankbang.com/s/asian/3/"

    assert url_handlers.is_supported_url("https://www.javbangers.com/video/415620/stars-172-obedient-spa-trip")
    assert url_handlers.is_supported_url("https://www.eporner.com/video-MLzSE1mYmkS/demo/")
    assert url_handlers.is_supported_url("https://www.eporner.com/hd-porn/AbC123/demo/")
    assert url_handlers.is_supported_url("https://spankbang.com/8x9yz/video/sample-clip")
    assert url_handlers.is_supported_url("https://www.spankbang.com/8x9yz/embed/")


@pytest.mark.asyncio
async def test_javbangers_adapter_and_resolver_offline(monkeypatch: pytest.MonkeyPatch) -> None:
    jb_html = (FIXTURES / "javbangers_list.html").read_bytes()
    cards = javbangers.parse_javbangers_html(jb_html)
    assert len(cards) == 2
    assert all(isinstance(c["duration"], str) for c in cards)
    assert cards[0]["code"] == "STARS-172"

    watch_html = """
    <html>
      <head>
        <meta property="og:title" content="STARS-172 Obedient Spa Trip" />
        <meta property="og:image" content="https://jav.cdntrex.com/thumb.jpg" />
      </head>
      <body>
        <script>
          var flashvars = {
            license_code: '$603825119921245',
            video_url: 'https://www.javbangers.com/get_file/6/aaa/165000/165467/165467.mp4/',
            video_url_text: '480p',
            video_alt_url: 'https://www.javbangers.com/get_file/6/bbb/165000/165467/165467_720p.mp4/',
            video_alt_url_text: '720p',
            video_alt_url2: 'https://www.javbangers.com/get_file/6/ccc/165000/165467/165467_1080p.mp4/',
            video_alt_url2_text: '1080p'
          };
        </script>
      </body>
    </html>
    """

    async def fake_fetch_mirrors(url, site_key, validate, **kwargs):
        return SimpleNamespace(status_code=200, content=watch_html.encode(), text=watch_html, url=url), "www.javbangers.com", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", fake_fetch_mirrors)

    res_best = await url_handlers.resolve_stream("https://www.javbangers.com/video/165467/demo", "best")
    assert res_best["site_key"] == "javbangers"
    assert res_best["direct_url"].endswith("165467_1080p.mp4/")
    assert res_best["headers"]["Referer"] == "https://www.javbangers.com/"

    res_720 = await url_handlers.resolve_stream("https://www.javbangers.com/video/165467/demo", "720p")
    assert res_720["direct_url"].endswith("165467_720p.mp4/")


@pytest.mark.asyncio
async def test_eporner_resolver_offline(monkeypatch: pytest.MonkeyPatch) -> None:
    watch_html = """
    <html>
      <head>
        <meta property="og:title" content="Sample Asian Studio Scene" />
        <meta property="og:image" content="https://static-ca-cdn.eporner.com/thumb.jpg" />
      </head>
      <body>
        <script>
          EP.video.player.vid = 'MLzSE1mYmkS';
          EP.video.player.hash = '13d2999328f695af2f6f2ec280ac2f1d';
        </script>
      </body>
    </html>
    """
    xhr_payload = json.loads((FIXTURES / "eporner_xhr.json").read_text(encoding="utf-8"))

    async def fake_fetch_mirrors(url, site_key, validate, **kwargs):
        return SimpleNamespace(status_code=200, content=watch_html.encode(), text=watch_html, url=url), "www.eporner.com", "ok"

    async def fake_get(url, headers=None, timeout=15.0, **kwargs):
        assert "/xhr/video/MLzSE1mYmkS?hash=5i03v7bd64kvd5t39ezp9vz1" in url
        return SimpleNamespace(status_code=200, json=lambda: xhr_payload)

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", fake_fetch_mirrors)
    monkeypatch.setattr(url_handlers.interactive_pool, "get", AsyncMock(side_effect=fake_get))

    res = await url_handlers.resolve_stream("https://www.eporner.com/video-MLzSE1mYmkS/sample/", "720p")
    assert res["site_key"] == "eporner"
    assert res["direct_url"] == "https://vid-s23-n50-nl-cdn.eporner.com/v1/tok/18927046-720p.mp4"
    assert res["headers"]["Referer"] == "https://www.eporner.com/"


@pytest.mark.asyncio
async def test_spankbang_adapter_resolver_and_cf_propagation(monkeypatch: pytest.MonkeyPatch) -> None:
    sb_html = (FIXTURES / "spankbang_list.html").read_bytes()
    cards = spankbang.parse_spankbang_html(sb_html)
    assert len(cards) == 2
    assert cards[0]["url"] == "https://spankbang.com/8x9yz/video/sample-spankbang-clip"
    assert cards[0]["code"] == "SB-8x9yz"
    assert cards[0]["duration"] == "14:32"
    assert cards[0]["views"] == "180K"
    assert cards[1]["url"] == "https://spankbang.com/ab12cd/video/second-4k-demo"
    assert cards[1]["code"] == "SB-ab12cd"

    watch_html = (FIXTURES / "spankbang_watch.html").read_text(encoding="utf-8")

    async def fake_fetch_mirrors(url, site_key, validate, **kwargs):
        return SimpleNamespace(status_code=200, content=watch_html.encode(), text=watch_html, url=url), "spankbang.com", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", fake_fetch_mirrors)

    res_best = await url_handlers.resolve_stream("https://spankbang.com/8x9yz/video/sample-spankbang-clip", "best")
    assert res_best["site_key"] == "spankbang"
    assert res_best["direct_url"] == "https://vdownload-10.sb-cd.com/2/4/8x9yz-4k.mp4?tok=1"
    assert res_best["headers"]["Referer"] == "https://spankbang.com/"

    res_480 = await url_handlers.resolve_stream("https://spankbang.com/8x9yz/video/sample-spankbang-clip", "480p")
    assert res_480["direct_url"] == "https://vdownload-10.sb-cd.com/2/4/8x9yz-480p.mp4?tok=1"

    # When only m3u8 is present in stream_data, resolver returns m3u8_url for HLS engine
    hls_only_html = """
    <html><head><meta property="og:title" content="HLS Only Clip" /></head>
    <body><script>var stream_data = {'m3u8': ['https://vdownload-10.sb-cd.com/hls/8x9yz/master.m3u8?tok=2']};</script></body></html>
    """

    async def fake_fetch_hls(url, site_key, validate, **kwargs):
        return SimpleNamespace(status_code=200, content=hls_only_html.encode(), text=hls_only_html, url=url), "spankbang.com", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", fake_fetch_hls)
    res_hls = await url_handlers.resolve_stream("https://spankbang.com/8x9yz/video/sample-spankbang-clip", "best")
    assert res_hls["m3u8_url"] == "https://vdownload-10.sb-cd.com/hls/8x9yz/master.m3u8?tok=2"
    assert res_hls["direct_url"] is None

    # Cloudflare interstitial cleanly propagates CfChallengeRequiredError
    async def fake_cf_interstitial(*args, **kwargs):
        return SimpleNamespace(
            status_code=403,
            headers={"cf-mitigated": "challenge"},
            content=b"<html><title>Just a moment...</title></html>",
            text="<html><title>Just a moment...</title></html>",
            url="https://spankbang.com/trending_videos/",
        )

    from sites import crawler_utils
    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_cf_interstitial))
    with pytest.raises(CfChallengeRequiredError) as exc_info:
        await spankbang.fetch_page("https://spankbang.com/trending_videos/")
    assert exc_info.value.host == "spankbang.com"

    # Even if called via a fallback mirror URL, primary mirror spankbang.com is reported when it also CF-challenged.
    with pytest.raises(CfChallengeRequiredError) as exc_info_fallback:
        await spankbang.fetch_page("https://spankbang.party/trending_videos/")
    assert exc_info_fallback.value.host == "spankbang.com"


@pytest.mark.asyncio
async def test_spankbang_403_410_page_url_reresolution(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 1. Verify HlsDownloadJob re-resolves via page_url on 403/410 and selects variant via select_m3u8_variant
    async def noop_emit(_payload):
        return None

    telemetry = TelemetryHub(noop_emit)
    hls_resolve_calls = []

    async def fake_hls_resolve(page_url: str, pref: str):
        hls_resolve_calls.append((page_url, pref))
        return {
            "m3u8_url": "https://cdn.spankbang.com/hls/fresh/master.m3u8",
            "headers": {"Referer": "https://spankbang.com/"},
        }

    master_m3u8 = (
        "#EXTM3U\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=854x480\n"
        "480p.m3u8\n"
        "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720\n"
        "720p.m3u8\n"
    )
    variant_m3u8 = "#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n"

    async def fake_interactive_get(url, **kwargs):
        if "master.m3u8" in url:
            return SimpleNamespace(status_code=200, text=master_m3u8)
        if "720p.m3u8" in url:
            return SimpleNamespace(status_code=200, text=variant_m3u8)
        raise AssertionError(f"Unexpected playlist URL: {url}")

    seg_attempts = {"count": 0}

    class FakeBulkResp:
        def __init__(self, status_code: int, body: bytes = b"") -> None:
            self.status_code = status_code
            self._body = body

        async def aiter_content(self, chunk_size: int = 32768):
            if self._body:
                yield self._body

        async def aclose(self) -> None:
            return None

    async def fake_bulk_get(url, **kwargs):
        seg_attempts["count"] += 1
        if seg_attempts["count"] == 1:
            return FakeBulkResp(403)
        return FakeBulkResp(200, b"TSDATA")

    from downloader import hls_engine, mp4_engine

    monkeypatch.setattr(hls_engine.interactive_pool, "get", AsyncMock(side_effect=fake_interactive_get))
    monkeypatch.setattr(hls_engine.bulk_pool, "get", AsyncMock(side_effect=fake_bulk_get))

    hls_job = HlsDownloadJob(
        job_id="sb-hls-1",
        page_url="https://spankbang.com/8x9yz/video/sample-spankbang-clip",
        site_key="spankbang",
        resolved_url="https://cdn.spankbang.com/hls/stale/master.m3u8",
        headers={"Referer": "https://spankbang.com/"},
        resolved_at=9999999999999,
        output_path=str(tmp_path / "out.mp4"),
        part_path=str(tmp_path / "out.ts.part"),
        mode="hls_ts",
        workers=1,
        resolution_pref="720p",
        reorder_buffer_mb=8,
        faststart=False,
        needs_fake_header_strip=False,
        commit_seq=0,
        commit_byte_offset=0,
        total_segments=1,
        emit_fn=noop_emit,
        telemetry_hub=telemetry,
        resolve_fn=fake_hls_resolve,
        register_subproc=lambda _p: None,
        unregister_subproc=lambda _p: None,
    )
    hls_job._segments, hls_job._init_section_url, hls_job._media_sequence, hls_job._total_duration_sec = (
        await hls_job._load_playlist()
    )
    assert len(hls_job._segments) == 1
    assert "720p.m3u8" in hls_job.resolved_url

    seg_bytes = await hls_job._download_segment_bytes(hls_job._segments[0])
    assert seg_bytes == b"TSDATA"
    assert hls_resolve_calls == [("https://spankbang.com/8x9yz/video/sample-spankbang-clip", "720p")]

    # 2. Verify Mp4DownloadJob sequential mode re-resolves via page_url on 410
    mp4_resolve_calls = []

    async def fake_mp4_resolve(page_url: str, pref: str):
        mp4_resolve_calls.append((page_url, pref))
        return {
            "direct_url": "https://vdownload-10.sb-cd.com/2/4/8x9yz-720p.mp4?tok=fresh",
            "headers": {"Referer": "https://spankbang.com/"},
        }

    mp4_gets = []

    async def fake_mp4_bulk_get(url, **kwargs):
        mp4_gets.append(url)
        if "stale" in url:
            return FakeBulkResp(410)
        return FakeBulkResp(200, b"MP4BYTES")

    monkeypatch.setattr(mp4_engine.bulk_pool, "get", AsyncMock(side_effect=fake_mp4_bulk_get))

    mp4_out = tmp_path / "sb.mp4"
    mp4_part = tmp_path / "sb.mp4.part"
    mp4_job = Mp4DownloadJob(
        job_id="sb-mp4-1",
        page_url="https://spankbang.com/8x9yz/video/sample-spankbang-clip",
        site_key="spankbang",
        resolved_url="https://vdownload-10.sb-cd.com/2/4/8x9yz-720p.mp4?tok=stale",
        headers={"Referer": "https://spankbang.com/"},
        resolved_at=9999999999999,
        output_path=str(mp4_out),
        part_path=str(mp4_part),
        workers=1,
        resolution_pref="720p",
        total_bytes=0,
        chunk_bitmask_b64="",
        emit_fn=noop_emit,
        telemetry_hub=telemetry,
        resolve_fn=fake_mp4_resolve,
    )
    res = await mp4_job._run_sequential_mode()
    assert res["state"] == "completed"
    assert mp4_out.read_bytes() == b"MP4BYTES"
    assert mp4_resolve_calls == [("https://spankbang.com/8x9yz/video/sample-spankbang-clip", "720p")]
    assert len(mp4_gets) == 2
