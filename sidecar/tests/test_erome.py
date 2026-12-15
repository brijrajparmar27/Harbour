import asyncio
import os
import sys
from pathlib import Path
from typing import Dict, List

import aiohttp
from aiohttp import web
import pytest

SIDECAR_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = SIDECAR_DIR.parents[1]
ERO_FIXTURE = REPO_ROOT / "Ero" / "tests" / "fixtures" / "album.html"

if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

import erome_service  # noqa: E402
import main as sidecar_main  # noqa: E402
from downloader.direct_file_engine import (  # noqa: E402
    DirectFileDownloadJob,
    resolve_direct_file_paths,
)
from downloader.telemetry import TelemetryHub  # noqa: E402
from http_pools import HostLimiter, bulk_pool, interactive_pool  # noqa: E402
from preview_proxy import PreviewProxyManager  # noqa: E402
from qos import bulk_qos  # noqa: E402
from sites import erome  # noqa: E402
from sites.crawler_utils import sanitize_filename  # noqa: E402


@pytest.fixture(autouse=True)
async def _cleanup_pools():
    bulk_qos.reset()
    yield
    bulk_qos.reset()
    await erome._erome_html_pool.close()
    await interactive_pool.close()
    await bulk_pool.close()


def test_parse_ero_fixture_album_html():
    html_text = ERO_FIXTURE.read_text(encoding="utf-8")
    album_url = "https://www.erome.com/a/test123"
    parsed = erome.parse_album_html(html_text, album_url)

    assert parsed["title"] == "Test Album"
    assert parsed["url"] == album_url
    assert parsed["sub_dir"] == "Test Album"
    assert parsed["video_count"] == 2
    assert parsed["image_count"] == 2

    items = parsed["items"]
    assert len(items) == 4
    assert [it["url"] for it in items] == [
        "https://cdn.erome.com/video1.mp4",
        "https://cdn.erome.com/video2.mp4",
        "https://cdn.erome.com/image1.jpg",
        "https://cdn.erome.com/image2.jpg",
    ]
    assert [it["kind"] for it in items] == ["video", "video", "image", "image"]
    assert all(it["referer"] == album_url for it in items)


def test_parse_album_edge_cases_order_and_dedup():
    html_doc = """
    <!DOCTYPE html>
    <html>
    <head><meta property="og:title" content="Mix: Folder/Name*Test.."></head>
    <body>
      <div id="user_name">Creator_A</div>
      <div class="media-group">
        <div class="img" data-src="https://cdn1.erome.com/path1/photo.png"></div>
        <video poster="https://cdn1.erome.com/thumb1.jpg">
          <source src="https://v1.erome.com/clip_a.mp4" type="video/mp4">
        </video>
        <div class="img" data-src="https://v2.erome.com/clip_b.mp4"></div>
        <img class="img-front" data-src="https://cdn2.erome.com/path2/photo.png" />
        <img class="img-front" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" />
        <div class="img" data-src="https://cdn1.erome.com/anim.webp"></div>
      </div>
    </body>
    </html>
    """
    album_url = "https://www.erome.com/a/edge99?foo=bar"
    parsed = erome.parse_album_html(html_doc, album_url)

    assert parsed["url"] == "https://www.erome.com/a/edge99"
    assert parsed["author"] == "Creator_A"
    assert parsed["video_count"] == 2
    assert parsed["image_count"] == 3

    items = parsed["items"]
    assert [it["kind"] for it in items] == ["image", "video", "video", "image", "image"]
    # Duplicate basename across different URLs gets deterministic _2 suffix
    assert [it["filename"] for it in items] == [
        "photo.png",
        "clip_a.mp4",
        "clip_b.mp4",
        "photo_2.png",
        "anim.webp",
    ]
    assert items[1]["thumbnail"] == "https://cdn1.erome.com/thumb1.jpg"
    assert all(it["referer"] == "https://www.erome.com/a/edge99" for it in items)


def test_host_limiter_erome_cap():
    limiter = HostLimiter()
    assert limiter._resolve_cap("www.erome.com", "erome") == 8
    assert limiter._resolve_cap("v12.erome.com", "") == 8
    assert limiter._resolve_cap("cdn.erome.com", "") == 8


@pytest.mark.asyncio
async def test_direct_file_engine_head_skip_and_extensions(tmp_path: Path):
    requests_log: List[Dict[str, str]] = []
    payloads = {
        "/pic.jpg": b"JPGDATA" * 1000,
        "/anim.gif": b"GIF89a" * 500,
        "/shot.webp": b"RIFFWEBP" * 400,
        "/raw.png": b"\x89PNG\r\n\x1a\n" * 300,
    }

    async def handle_cdn(request: web.Request) -> web.Response:
        requests_log.append({
            "method": request.method,
            "path": request.path,
            "referer": request.headers.get("Referer", ""),
        })
        data = payloads.get(request.path)
        if data is None:
            return web.Response(status=404)
        if request.method == "HEAD":
            return web.Response(status=200, headers={"Content-Length": str(len(data))})
        return web.Response(status=200, body=data, headers={"Content-Length": str(len(data))})

    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", handle_cdn)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]

    try:
        events: List[Dict[str, object]] = []

        async def emit(evt: Dict[str, object]) -> None:
            events.append(evt)

        hub = TelemetryHub(emit)
        album_dir = tmp_path / sanitize_filename("Album: One/Two")
        album_ref = "https://www.erome.com/a/abc123"

        # 1. Fresh downloads: must skip HEAD completely and preserve extensions
        for name in ("pic.jpg", "anim.gif", "shot.webp", "raw.png"):
            out_path, part_path = resolve_direct_file_paths(str(album_dir), name)
            job = DirectFileDownloadJob(
                job_id=f"job-{name}",
                page_url=f"http://127.0.0.1:{port}/{name}",
                site_key="erome",
                resolved_url=f"http://127.0.0.1:{port}/{name}",
                headers={"Referer": album_ref},
                resolved_at=1000,
                output_path=out_path,
                part_path=part_path,
                emit_fn=emit,
                telemetry_hub=hub,
            )
            res = await job.run()
            assert res["state"] == "completed"
            assert res["skipped"] is False
            assert Path(out_path).read_bytes() == payloads[f"/{name}"]
            assert not Path(part_path).exists()

        assert [r["method"] for r in requests_log] == ["GET", "GET", "GET", "GET"]
        assert all(r["referer"] == album_ref for r in requests_log)

        # 2. Existing file matching within 50 bytes: issues HEAD and skips GET
        requests_log.clear()
        out_path, part_path = resolve_direct_file_paths(str(album_dir), "pic.jpg")
        # Trim 10 bytes to test the <= 50 byte tolerance
        Path(out_path).write_bytes(payloads["/pic.jpg"][:-10])
        job_skip = DirectFileDownloadJob(
            job_id="job-skip",
            page_url=f"http://127.0.0.1:{port}/pic.jpg",
            site_key="erome",
            resolved_url=f"http://127.0.0.1:{port}/pic.jpg",
            headers={"Referer": album_ref},
            resolved_at=1000,
            output_path=out_path,
            part_path=part_path,
            emit_fn=emit,
            telemetry_hub=hub,
        )
        res_skip = await job_skip.run()
        assert res_skip["state"] == "completed"
        assert res_skip["skipped"] is True
        assert [r["method"] for r in requests_log] == ["HEAD"]
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_internal_media_and_preview_fastpath_zero_leak():
    big_image = b"\xff\xd8\xff\xe0" + (b"A" * (1_200_000))  # > 1.2 MB
    mp4_bytes = b"0123456789" * 50_000
    seen_referers: List[str] = []

    async def handle_cdn(request: web.Request) -> web.Response:
        seen_referers.append(request.headers.get("Referer", ""))
        if request.path == "/big.jpg":
            return web.Response(
                status=200,
                body=big_image,
                headers={"Content-Type": "image/jpeg", "Content-Length": str(len(big_image))},
            )
        if request.path in ("/v1.mp4", "/v2.mp4"):
            rng = request.headers.get("Range")
            if rng and rng.startswith("bytes="):
                start_s, end_s = rng[6:].split("-", 1)
                start = int(start_s or 0)
                end = int(end_s) if end_s else len(mp4_bytes) - 1
                chunk = mp4_bytes[start : end + 1]
                return web.Response(
                    status=206,
                    body=chunk,
                    headers={
                        "Content-Type": "video/mp4",
                        "Content-Range": f"bytes {start}-{end}/{len(mp4_bytes)}",
                        "Content-Length": str(len(chunk)),
                        "Accept-Ranges": "bytes",
                    },
                )
            return web.Response(
                status=200,
                body=mp4_bytes,
                headers={
                    "Content-Type": "video/mp4",
                    "Content-Length": str(len(mp4_bytes)),
                    "Accept-Ranges": "bytes",
                },
            )
        return web.Response(status=404)

    cdn_app = web.Application()
    cdn_app.router.add_route("GET", "/{tail:.*}", handle_cdn)
    cdn_runner = web.AppRunner(cdn_app)
    await cdn_runner.setup()
    cdn_site = web.TCPSite(cdn_runner, "127.0.0.1", 0)
    await cdn_site.start()
    cdn_port = cdn_site._server.sockets[0].getsockname()[1]

    proxy_mgr = PreviewProxyManager(idle_ttl_sec=60.0)
    old_token = sidecar_main.AUTH_TOKEN
    sidecar_main.AUTH_TOKEN = "test-secret-token"

    sidecar_app = web.Application()
    erome_service.register_routes(sidecar_app, sidecar_main._is_authorized)
    proxy_mgr.register_routes(sidecar_app)
    sidecar_runner = web.AppRunner(sidecar_app)
    await sidecar_runner.setup()
    sidecar_site = web.TCPSite(sidecar_runner, "127.0.0.1", 0)
    await sidecar_site.start()
    sidecar_port = sidecar_site._server.sockets[0].getsockname()[1]

    try:
        album_ref = "https://www.erome.com/a/mock99"
        async with aiohttp.ClientSession() as client:
            # 1. Unauthenticated /internal/media must fail with 401
            async with client.get(
                f"http://127.0.0.1:{sidecar_port}/internal/media",
                params={"url": f"http://127.0.0.1:{cdn_port}/big.jpg", "referer": album_ref},
            ) as unauth:
                assert unauth.status == 401

            # 2. Authenticated /internal/media streams >1MB image with Referer
            async with client.get(
                f"http://127.0.0.1:{sidecar_port}/internal/media",
                params={"url": f"http://127.0.0.1:{cdn_port}/big.jpg", "referer": album_ref},
                headers={"Authorization": "Bearer test-secret-token"},
            ) as ok_resp:
                assert ok_resp.status == 200
                assert ok_resp.headers.get("Cache-Control") == "no-store"
                body = await ok_resp.read()
                assert len(body) == len(big_image)
                assert body == big_image
                assert seen_referers[-1] == album_ref

            # 3. Direct preview fast-path must NOT invoke resolve_fn
            resolve_called = False

            async def fail_if_called(_u: str, _p: str) -> Dict[str, object]:
                nonlocal resolve_called
                resolve_called = True
                raise AssertionError("resolve_fn should not be called on direct_url fast-path")

            s1 = await proxy_mgr.start_session(
                page_url=f"http://127.0.0.1:{cdn_port}/v1.mp4",
                resolution_pref="best",
                resolve_fn=fail_if_called,
                direct_url=f"http://127.0.0.1:{cdn_port}/v1.mp4",
                referer=album_ref,
            )
            assert resolve_called is False
            assert s1["mode"] == "direct"

            # Rapid video-to-video switch: stream s1 range, then stop s1 & start s2
            async with client.get(
                f"http://127.0.0.1:{sidecar_port}{s1['path']}",
                headers={"Range": "bytes=0-1023"},
            ) as r1:
                assert r1.status == 206
                data1 = await r1.read()
                assert data1 == mp4_bytes[:1024]

            assert await proxy_mgr.stop_session(s1["token"]) is True
            assert bulk_qos.is_yielding is False
            assert bulk_qos._active_preview_fetches == 0

            s2 = await proxy_mgr.start_session(
                page_url=f"http://127.0.0.1:{cdn_port}/v2.mp4",
                resolution_pref="best",
                resolve_fn=fail_if_called,
                direct_url=f"http://127.0.0.1:{cdn_port}/v2.mp4",
                referer=album_ref,
            )
            # Simulate client aborting mid-stream on s2 then switching to image (stop_session)
            async with client.get(
                f"http://127.0.0.1:{sidecar_port}{s2['path']}",
                headers={"Range": "bytes=0-65535"},
            ) as r2:
                await r2.content.read(128)
            assert await proxy_mgr.stop_session(s2["token"]) is True
            assert bulk_qos.is_yielding is False
            assert bulk_qos._active_preview_fetches == 0
    finally:
        sidecar_main.AUTH_TOKEN = old_token
        await sidecar_runner.cleanup()
        await cdn_runner.cleanup()


def test_parse_feed_html_explore_search_and_urls():
    feed_html = """
    <html><body>
      <div class="album">
        <a class="album-link" href="/a/abc123">
          <img class="album-thumbnail" data-src="https://cdn.erome.com/thumb_a.jpg" alt="Alt Title" />
        </a>
        <a class="album-title" href="/a/abc123">First Album</a>
        <span class="album-user">creator_1</span>
        <span class="album-videos">4</span>
        <span class="album-images">12</span>
      </div>
      <div class="album">
        <a class="album-link" href="https://www.erome.com/a/abc123">Duplicate Link</a>
      </div>
      <div class="album">
        <a class="album-link" href="/a/xyz789">
          <img class="album-thumbnail" src="//cdn.erome.com/thumb_b.jpg" />
        </a>
        <a class="album-title" href="/a/xyz789">Second Album</a>
        <span class="album-user">creator_2</span>
        <span class="album-videos">0</span>
        <span class="album-images">7</span>
      </div>
      <div class="pagination"><a href="/search?q=test&page=2">2</a></div>
    </body></html>
    """
    parsed = erome.parse_feed_html(feed_html, "https://www.erome.com/search?q=test", page=1)
    assert parsed["page"] == 1
    assert parsed["has_more"] is True
    assert len(parsed["items"]) == 2
    assert parsed["items"][0] == {
        "id": "abc123",
        "url": "https://www.erome.com/a/abc123",
        "title": "First Album",
        "thumbnail": "https://cdn.erome.com/thumb_a.jpg",
        "author": "creator_1",
        "video_count": 4,
        "image_count": 12,
    }
    assert parsed["items"][1]["thumbnail"] == "https://cdn.erome.com/thumb_b.jpg"
    assert erome.build_search_url("hello world", 2) == "https://www.erome.com/search?q=hello+world&page=2"
    assert erome.build_browse_url("https://www.erome.com/creator_1", 2) == "https://www.erome.com/creator_1?t=posts&page=2"
    assert erome.build_browse_url("https://www.erome.com/explore", 1) == "https://www.erome.com/explore"


def test_erome_interstitial_detection():
    class FakeResp:
        status_code = 200
        headers: Dict[str, str] = {}
        content = b"<html><head><title>Please wait a few moments</title></head></html>"

    assert erome._is_erome_interstitial(FakeResp()) is True

