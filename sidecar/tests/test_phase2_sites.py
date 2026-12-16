import asyncio
import json
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from http_pools import HostLimiter
from sites import hentaimama, pigav, redtube, registry, url_handlers, youporn
from sites.manifest import get_manifest, referer_for_site, site_key_from_url

FIXTURES = Path(__file__).parent / "fixtures"


def test_phase2_manifest_and_registry() -> None:
    expected = {
        "pigav": ("video", "jav", "https://pigav.com/"),
        "redtube": ("video", "classic", "https://www.redtube.net/"),
        "youporn": ("video", "classic", "https://www.you-porn.com/"),
        "hentaimama": ("video", "hentai", "https://hentaimama.io/"),
    }
    for key, (kind, category, ref) in expected.items():
        m = get_manifest(key)
        assert m is not None
        assert m.kind == kind
        assert m.category == category
        assert referer_for_site(key) == ref
        adapter = registry.get_adapter(key)
        assert adapter.SITE_KEY == key
        assert len(adapter.CATEGORIES) >= 4

    assert site_key_from_url("https://pigav.com/w/8bwcxnB71pW2aue7PqhGz6") == "pigav"
    assert site_key_from_url("https://www.redtube.com/103869401") == "redtube"
    assert site_key_from_url("https://www.redtube.net/103869401") == "redtube"
    assert site_key_from_url("https://www.youporn.com/watch/16793644/demo/") == "youporn"
    assert site_key_from_url("https://www.you-porn.com/watch/16793644/demo/") == "youporn"
    assert site_key_from_url("https://hentaimama.io/episodes/otome-dori-episode-1/") == "hentaimama"


@pytest.mark.asyncio
async def test_host_limiter_releases_semaphores_across_cooldown_and_no_double_sleep() -> None:
    limiter = HostLimiter()
    limiter.record_throttle("https://coomer.st/api/v1/posts", status_code=429, site_key="coomer")
    # Shorten cooldown to deterministic 0.12s for test speed
    limiter._cooldown_until["coomer.st"] = time.monotonic() + 0.12
    limiter._cooldown_until["site:coomer"] = time.monotonic() + 0.12

    t0 = time.monotonic()
    async with limiter.acquire("https://coomer.st/api/v1/posts", site_key="coomer", cap=1):
        # Semaphores should not have blocked themselves or double-slept (0.12s, not 0.24s+)
        elapsed = time.monotonic() - t0
        assert 0.10 <= elapsed < 0.22

    # Ensure if cooldown triggers while waiting on semaphore, wait happens outside semaphore
    missav_sem = limiter._get_site_semaphore("missav", cap=1)
    await missav_sem.acquire()

    async def waiter() -> float:
        async with limiter.acquire("https://missav.ai/test", site_key="missav", cap=1):
            return time.monotonic()

    task = asyncio.create_task(waiter())
    await asyncio.sleep(0.02)
    limiter._cooldown_until["site:missav"] = time.monotonic() + 0.12
    missav_sem.release()

    # While waiter sleeps out its 0.12s cooldown, semaphore MUST NOT be held
    await asyncio.sleep(0.03)
    assert not missav_sem.locked()
    await task


def test_pigav_adapter_and_resolver_offline() -> None:
    list_payload = json.loads((FIXTURES / "pigav_list.json").read_text(encoding="utf-8"))
    cards = pigav.parse_pigav_json(list_payload)
    assert len(cards) == 2
    assert cards[0]["url"] == "https://pigav.com/w/9LYLcLMMiWZexdx1tabcjh"
    assert cards[0]["code"] == "FPRE-249"
    assert cards[0]["duration"] == "2:44:21"
    assert isinstance(cards[0]["duration"], str)
    assert cards[1]["duration"] == "02:05"
    assert cards[1]["thumbnail"] == "https://pigav.com/lazy-static/thumbnails/sample-short.jpg"

    assert pigav.page_url("https://pigav.com/api/v1/videos?sort=-hot", 1) == "https://pigav.com/api/v1/videos?sort=-hot&count=24&start=0"
    assert pigav.page_url("https://pigav.com/api/v1/videos?sort=-hot", 3) == "https://pigav.com/api/v1/videos?sort=-hot&count=24&start=48"
    assert pigav.search_url("fc2") == "https://pigav.com/api/v1/search/videos?search=fc2&sort=-match"

    vid_payload = json.loads((FIXTURES / "pigav_video.json").read_text(encoding="utf-8"))
    title, thumb, m3u8_url, direct_url = url_handlers.parse_pigav_video_payload(vid_payload)
    assert title == "FPRE-249 - Midnight Guest"
    assert thumb == "https://img.pigav.com/lazy-static/thumbnails/b88c6d85.jpg"
    assert m3u8_url == "https://peertube-playlists.example.com/hls/4710d0e9/master.m3u8"
    assert direct_url is None

    assert url_handlers.is_supported_url("https://pigav.com/w/9LYLcLMMiWZexdx1tabcjh")
    assert url_handlers.is_supported_url("https://pigav.com/videos/watch/4710d0e9-43ff-43e9-9bf0-7f383e920b30")


def test_redtube_and_youporn_adapters_offline() -> None:
    rt_html = (FIXTURES / "redtube_list.html").read_bytes()
    rt_cards = redtube.parse_redtube_html(rt_html)
    assert len(rt_cards) == 1
    assert rt_cards[0]["url"] == "https://www.redtube.net/103869401"
    assert rt_cards[0]["title"] == "Pleasant Stay Full Scene"
    assert rt_cards[0]["duration"] == "15:39"
    assert rt_cards[0]["code"] == "RT-103869401"
    assert rt_cards[0]["author"] == "CreatorOne"
    assert rt_cards[0]["views"] == "44.7K"
    assert redtube.page_url("https://www.redtube.net/top", 2) == "https://www.redtube.net/top?page=2"
    assert redtube.search_url("asian") == "https://www.redtube.net/?search=asian"

    yp_html = (FIXTURES / "youporn_list.html").read_bytes()
    yp_cards = youporn.parse_youporn_html(yp_html)
    assert len(yp_cards) == 1
    assert yp_cards[0]["url"] == "https://www.you-porn.com/watch/16793644/evening-walk-full-video/"
    assert yp_cards[0]["title"] == "Evening Walk Full Video"
    assert yp_cards[0]["duration"] == "11:01"
    assert yp_cards[0]["code"] == "YP-16793644"
    assert yp_cards[0]["author"] == "StudioDemo"
    assert youporn.page_url("https://www.you-porn.com/top_rated/", 2) == "https://www.you-porn.com/top_rated/?page=2"
    assert youporn.search_url("asian") == "https://www.you-porn.com/search/?query=asian"

    assert url_handlers.is_supported_url("https://www.redtube.com/103869401")
    assert url_handlers.is_supported_url("https://www.redtube.net/103869401")
    assert url_handlers.is_supported_url("https://www.youporn.com/watch/16793644/demo/")
    assert url_handlers.is_supported_url("https://www.you-porn.com/watch/16793644/demo/")


def test_hentaimama_adapter_and_embed_parsers() -> None:
    hm_html = (FIXTURES / "hentaimama_list.html").read_bytes()
    cards = hentaimama.parse_hentaimama_html(hm_html)
    assert len(cards) == 2
    assert cards[0]["url"] == "https://hentaimama.io/episodes/sample-hentai-episode-8/"
    assert cards[0]["title"] == "Sample Hentai Episode 8"
    assert cards[0]["code"] == "HM-84633"
    assert cards[0]["duration"] == ""
    assert cards[1]["url"] == "https://hentaimama.io/tvshows/sample-series/"
    assert cards[1]["title"] == "Sample Series"
    assert cards[1]["code"] == "HM-383"

    assert hentaimama.page_url("https://hentaimama.io/episodes/", 2) == "https://hentaimama.io/episodes/page/2/"
    assert hentaimama.page_url("https://hentaimama.io/?s=otome", 2) == "https://hentaimama.io/page/2/?s=otome"

    mp4_embed = (FIXTURES / "hentaimama_embed_mp4.html").read_text(encoding="utf-8")
    hls_u, mp4s = url_handlers.extract_hentaimama_embed_sources(mp4_embed)
    assert hls_u is None
    assert [m["height"] for m in mp4s] == [1080, 720]
    assert mp4s[0]["url"] == "https://gdvid.info/hls/output/S/sample/1/mp4/1080p/sample-1080p.mp4"

    hls_embed = (FIXTURES / "hentaimama_embed_hls.html").read_text(encoding="utf-8")
    hls_u2, mp4s2 = url_handlers.extract_hentaimama_embed_sources(hls_embed)
    assert hls_u2 == "https://hentaidoge.org/s/1797415517/tok/output/S/sample/1/hls/master.m3u8"
    assert mp4s2 == []
    assert url_handlers.is_supported_url("https://hentaimama.io/episodes/otome-dori-episode-1/")
    assert url_handlers.is_supported_url("https://hentaimama.io/tvshows/otome-dori/")


@pytest.mark.asyncio
async def test_hentaimama_resolver_fallback_and_headers(monkeypatch: pytest.MonkeyPatch) -> None:
    ep_html = """
    <html>
      <head>
        <meta property="og:title" content="Sample Episode 1" />
        <meta property="og:image" content="https://hentaimama.io/thumb.webp" />
      </head>
      <body>
        <div id="dt-dl-modal" data-post="3132"></div>
        <a class="options selected" href="#option-5">mi-1</a>
        <a class="options" href="#option-3">mi-2</a>
      </body>
    </html>
    """
    hls_embed = (FIXTURES / "hentaimama_embed_hls.html").read_text(encoding="utf-8")

    async def fake_fetch_mirrors(url, site_key, validate, **kwargs):
        return SimpleNamespace(status_code=200, content=ep_html.encode(), text=ep_html, url=url), "hentaimama.io", "ok"

    class FakeSession:
        async def post(self, url, data=None, headers=None, timeout=15.0):
            if data["i"] == "5":
                return SimpleNamespace(status_code=200, json=lambda: ["", "", "", "", '<iframe src="https://hentaimama.io/?dt_embed=r2-mp4&p=1"></iframe>'])
            return SimpleNamespace(status_code=200, json=lambda: ["", "", '<iframe src="https://hentaimama.io/?dt_embed=hls&p=2"></iframe>'])

    async def fake_get(url, headers=None, timeout=15.0, **kwargs):
        if "dt_embed=r2-mp4" in url:
            return SimpleNamespace(status_code=404, text="")
        if "dt_embed=hls" in url:
            return SimpleNamespace(status_code=200, text=hls_embed)
        raise AssertionError(f"Unexpected GET {url}")

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", fake_fetch_mirrors)
    monkeypatch.setattr(url_handlers.interactive_pool, "get_session", lambda: FakeSession())
    monkeypatch.setattr(url_handlers.interactive_pool, "get", AsyncMock(side_effect=fake_get))

    res = await url_handlers.resolve_stream("https://hentaimama.io/episodes/sample-1/")
    assert res["site_key"] == "hentaimama"
    assert res["m3u8_url"] == "https://hentaidoge.org/s/1797415517/tok/output/S/sample/1/hls/master.m3u8"
    assert res["headers"]["Referer"] == "https://hentaimama.io/"
    assert res["headers"]["Origin"] == "https://hentaimama.io"
