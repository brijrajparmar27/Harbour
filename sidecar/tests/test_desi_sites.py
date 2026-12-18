import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from sites import (
    desitales2,
    fsiblog,
    indiansexstories3,
    indiansexstories3_albums,
    masahub,
    mydesi2,
    registry,
    url_handlers,
)
from sites.crawler_utils import CfChallengeRequiredError
from sites.kvs_utils import extract_kt_player_flashvars, extract_kvs_list_videos, extract_kvs_sources
from sites.manifest import get_manifest, referer_for_site, site_key_from_url
from sites.wpscript_utils import extract_videojs_or_jsonld_mp4, extract_wpscript_videos, wpscript_page_url


def test_desi_phase2_manifest_and_registry() -> None:
    for key, ref in (
        ("indiansexstories3", "https://www.indiansexstories3.com/"),
        ("desitales2", "https://www.desitales2.com/"),
    ):
        manifest = get_manifest(key)
        assert manifest is not None
        assert manifest.kind == "video"
        assert manifest.category == "desi"
        assert manifest.supports_cf is True
        assert referer_for_site(key) == ref
        adapter = registry.get_adapter(key)
        assert adapter.SITE_KEY == key
        assert adapter.CATEGORIES[0]["url"].endswith("/videos/latest-updates/")

    assert site_key_from_url("https://www.indiansexstories3.com/videos/sample-clip/") == "indiansexstories3"
    assert site_key_from_url("https://www.desitales2.com/videos/sample-clip/") == "desitales2"


def test_kvs_container_scoping_and_browse_parsing() -> None:
    iss3_html = """
    <html><body>
      <div id="list_videos_latest_videos_list_items">
        <div class="item">
          <a href="/videos/demo-desi-clip-1/" title="Demo Desi Clip 1">
            <img data-original="https://cdn.indiansexstories3.com/thumbs/1.jpg" />
          </a>
          <strong class="title">Demo Desi Clip 1</strong>
          <div class="duration">12:34</div>
        </div>
      </div>
      <div id="list_videos_recommended_items">
        <div class="item">
          <a href="/videos/sidebar-ad-clip/" title="Sidebar Recommended">
            <img src="https://cdn.indiansexstories3.com/thumbs/rec.jpg" />
          </a>
          <strong class="title">Sidebar Recommended</strong>
        </div>
      </div>
    </body></html>
    """
    cards = indiansexstories3.parse_indiansexstories3_html(
        iss3_html, "https://www.indiansexstories3.com/videos/latest-updates/"
    )
    assert len(cards) == 1
    assert cards[0]["url"] == "https://www.indiansexstories3.com/videos/demo-desi-clip-1/"
    assert cards[0]["title"] == "Demo Desi Clip 1"
    assert cards[0]["thumbnail"] == "https://cdn.indiansexstories3.com/thumbs/1.jpg"
    assert cards[0]["duration"] == "12:34"

    # Search URL with only recommended grid (no search_result_items) must return []
    assert (
        indiansexstories3.parse_indiansexstories3_html(
            iss3_html, "https://www.indiansexstories3.com/videos/search/nope/"
        )
        == []
    )
    assert (
        extract_kvs_list_videos(
            iss3_html,
            site_name="Test",
            base_url="https://www.desitales2.com",
            container_id="nonexistent_container",
        )
        == []
    )


def test_kvs_search_and_browse_pagination() -> None:
    assert (
        indiansexstories3.page_url("https://www.indiansexstories3.com/videos/latest-updates/", 1)
        == "https://www.indiansexstories3.com/videos/latest-updates/"
    )
    assert (
        indiansexstories3.page_url("https://www.indiansexstories3.com/videos/latest-updates/", 3)
        == "https://www.indiansexstories3.com/videos/latest-updates/3/"
    )
    assert (
        desitales2.page_url(
            "https://www.desitales2.com/videos/search/bhabhi/?mode=async&function=get_block&block_id=list_videos_videos_list_search_result&from_videos=1",
            2,
        )
        == "https://www.desitales2.com/videos/search/bhabhi/?from_videos=2"
    )
    assert (
        indiansexstories3.page_url(indiansexstories3.search_url("desi couple"), 2)
        == "https://www.indiansexstories3.com/videos/search/desi%20couple/?from_videos=2"
    )


@pytest.mark.asyncio
async def test_desi_kvs_rejects_404_and_404_php_redirects(monkeypatch: pytest.MonkeyPatch) -> None:
    recommended_only_html = """
    <div id="list_videos_recommended_items">
      <div class="item">
        <a href="/videos/recommended-1/" title="Recommended 1">
          <img src="https://example.com/1.jpg" />
        </a>
      </div>
    </div>
    """

    async def fake_iss3_mirrors(url, site_key, validate, **kwargs):
        resp = SimpleNamespace(
            status_code=404,
            content=recommended_only_html.encode(),
            text=recommended_only_html,
            url=url,
        )
        ok = await validate(resp)
        assert ok is False
        return None, None, "empty"

    monkeypatch.setattr(indiansexstories3, "fetch_with_mirrors", fake_iss3_mirrors)
    assert await indiansexstories3.fetch_page("https://www.indiansexstories3.com/videos/search/missing/2/") == []

    async def fake_dt2_mirrors(url, site_key, validate, **kwargs):
        resp = SimpleNamespace(
            status_code=200,
            content=recommended_only_html.encode(),
            text=recommended_only_html,
            url="https://www.desitales2.com/videos/404.php",
        )
        ok = await validate(resp)
        assert ok is False
        return None, None, "empty"

    monkeypatch.setattr(desitales2, "fetch_with_mirrors", fake_dt2_mirrors)
    assert await desitales2.fetch_page("https://www.desitales2.com/videos/search/missing/2/") == []


def test_desi_watch_regex_exclusions() -> None:
    assert url_handlers.is_supported_url("https://www.indiansexstories3.com/videos/hot-video-123/")
    assert url_handlers.is_supported_url("https://desitales2.com/videos/another-video-456")

    excluded = [
        "https://www.indiansexstories3.com/videos/",
        "https://www.indiansexstories3.com/videos/latest-updates/",
        "https://www.indiansexstories3.com/videos/top-rated/",
        "https://www.indiansexstories3.com/videos/most-popular/",
        "https://www.indiansexstories3.com/videos/categories/",
        "https://www.indiansexstories3.com/videos/category/",
        "https://www.indiansexstories3.com/videos/search/",
        "https://www.indiansexstories3.com/videos/tags/",
        "https://www.desitales2.com/videos/404.php",
        "https://www.desitales2.com/videos/login.php?ref=1",
        "https://www.indiansexstories3.com/indian-sex-photos/my-album/",
    ]
    for u in excluded:
        assert not url_handlers.is_supported_url(u), f"Should not match: {u}"


def test_extract_kt_player_flashvars_and_inline_kt_player() -> None:
    # 1. Standard flashvars = { ... };
    iss3_watch = """
    <script>
      var flashvars = {
        video_id: '101',
        video_title: 'ISS3 Sample',
        video_url: 'https://cdn2.indiansexstories3.com/videos/101.mp4',
        video_url_text: '720p'
      };
    </script>
    """
    fv1 = extract_kt_player_flashvars(iss3_watch)
    assert fv1["video_url"] == "https://cdn2.indiansexstories3.com/videos/101.mp4"
    _hls1, mp4_1 = extract_kvs_sources(iss3_watch)
    assert mp4_1[0]["url"] == "https://cdn2.indiansexstories3.com/videos/101.mp4"

    # 2. Inline kt_player(...) with unrelated preceding script keys that must NOT shadow
    dt2_watch = """
    <script>
      var site_meta = { license_code: 'WRONG_LICENSE', video_url_text: '360p' };
      kt_player('kt_player', 'https://www.desitales2.com/kt_player/kt_player.swf', '100%', '100%', {
        video_id: '202',
        video_url: 'https://www.desitales2.com/videos/get_file/1/abc123/202/202.mp4/',
        video_url_text: '720p',
        license_code: '$123456789012345'
      });
    </script>
    """
    fv2 = extract_kt_player_flashvars(dt2_watch)
    assert fv2["video_url"] == "https://www.desitales2.com/videos/get_file/1/abc123/202/202.mp4/"
    assert fv2["license_code"] == "$123456789012345"
    assert fv2["video_url_text"] == "720p"


@pytest.mark.asyncio
async def test_resolve_indiansexstories3_and_desitales2(monkeypatch: pytest.MonkeyPatch) -> None:
    iss3_html = """
    <html>
      <head>
        <meta property="og:title" content="ISS3 Watch Title" />
        <meta property="og:image" content="https://cdn.indiansexstories3.com/thumb.jpg" />
      </head>
      <body>
        <script>
          var flashvars = {
            video_url: 'https://cdn2.indiansexstories3.com/get_file/1/sample.mp4',
            video_url_text: '720p'
          };
        </script>
      </body>
    </html>
    """
    dt2_jsonld_html = """
    <html>
      <head>
        <meta property="og:title" content="DesiTales2 JSON-LD Title" />
        <meta property="og:image" content="https://cdn.desitales2.com/thumb.jpg" />
        <script type="application/ld+json">
          {"@type": "VideoObject", "contentUrl": "https://cdn.desitales2.com/videos/fallback.mp4"}
        </script>
      </head>
      <body></body>
    </html>
    """

    async def fake_fetch(url, site_key, validate, **kwargs):
        html_body = iss3_html if site_key == "indiansexstories3" else dt2_jsonld_html
        host = "www.indiansexstories3.com" if site_key == "indiansexstories3" else "www.desitales2.com"
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        assert await validate(resp) is True if callable(validate) and False else validate(resp)
        return resp, host, "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))

    res_iss3 = await url_handlers.resolve_stream("https://www.indiansexstories3.com/videos/sample-1/")
    assert res_iss3["site_key"] == "indiansexstories3"
    assert res_iss3["direct_url"] == "https://cdn2.indiansexstories3.com/get_file/1/sample.mp4"
    assert res_iss3["headers"]["Referer"] == "https://www.indiansexstories3.com/"
    assert res_iss3["needs_fake_header_strip"] is False

    dt2_url = "https://www.desitales2.com/videos/sample-2/"
    res_dt2 = await url_handlers.resolve_stream(dt2_url)
    assert res_dt2["site_key"] == "desitales2"
    assert res_dt2["direct_url"] == "https://cdn.desitales2.com/videos/fallback.mp4"
    assert res_dt2["headers"]["Referer"] == dt2_url
    assert res_dt2["needs_fake_header_strip"] is False


def test_desi_phase3_manifest_registry_and_pagination() -> None:
    for key, ref in (
        ("masahub", "https://masahub.fyi/"),
        ("fsiblog", "https://fsiblog.post.in/"),
    ):
        manifest = get_manifest(key)
        assert manifest is not None
        assert manifest.kind == "video"
        assert manifest.category == "desi"
        assert manifest.supports_cf is True
        assert referer_for_site(key) == ref
        adapter = registry.get_adapter(key)
        assert adapter.SITE_KEY == key

    assert site_key_from_url("https://masahub.fyi/sample-video/") == "masahub"
    assert site_key_from_url("https://fsiblog.post.in/sample-video/") == "fsiblog"

    assert wpscript_page_url("https://masahub.fyi/", 1) == "https://masahub.fyi/"
    assert wpscript_page_url("https://masahub.fyi/", 2) == "https://masahub.fyi/page/2/"
    assert wpscript_page_url("https://masahub.fyi/page/3/", 1) == "https://masahub.fyi/"
    assert masahub.page_url(masahub.search_url("desi bhabhi"), 2) == "https://masahub.fyi/page/2/?s=desi%20bhabhi"
    assert fsiblog.page_url(fsiblog.search_url("indian"), 3) == "https://fsiblog.post.in/page/3/?s=indian"


def test_wpscript_parsing_and_zero_result_guards() -> None:
    browse_html = """
    <html><body>
      <div class="videos-list">
        <article class="loop-video">
          <a href="/sample-desi-clip/" title="Sample Desi Clip">
            <img data-src="https://cdn.example.com/thumb1.jpg" />
          </a>
          <header class="entry-header"><a href="/sample-desi-clip/">Sample Desi Clip</a></header>
          <span class="duration">08:45</span>
        </article>
      </div>
    </body></html>
    """
    cards = extract_wpscript_videos(browse_html, site_name="MasaHub", base_url="https://masahub.fyi/")
    assert len(cards) == 1
    assert cards[0]["url"] == "https://masahub.fyi/sample-desi-clip/"
    assert cards[0]["title"] == "Sample Desi Clip"
    assert cards[0]["thumbnail"] == "https://cdn.example.com/thumb1.jpg"
    assert cards[0]["duration"] == "08:45"

    # MasaHub zero-result trap: text marker inside div.archive-content + fallback cards
    masahub_zero = """
    <div class="archive-content">
      <p>Sorry, but nothing matched your search terms. Please try again with some different keywords.</p>
      <div class="videos-list">
        <article><a href="/fallback-1/" title="Fallback 1"><img src="https://x.test/1.jpg" /></a></article>
      </div>
    </div>
    """
    assert extract_wpscript_videos(masahub_zero, site_name="MasaHub", base_url="https://masahub.fyi/") == []

    # FSIBlog zero-result trap: .no-results + fallback cards
    fsiblog_zero = """
    <section class="no-results not-found"><p>Nothing found</p></section>
    <div class="videos-list">
      <article class="loop-video"><a href="/fallback-2/" title="Fallback 2"><img src="https://x.test/2.jpg" /></a></article>
    </div>
    """
    assert extract_wpscript_videos(fsiblog_zero, site_name="FSIBlog", base_url="https://fsiblog.post.in/") == []


def test_wpscript_watch_regex_and_mp4_extraction() -> None:
    assert url_handlers.is_supported_url("https://masahub.fyi/hot-desi-video/")
    assert url_handlers.is_supported_url("https://fsiblog.post.in/indian-couple-clip/")

    excluded = [
        "https://masahub.fyi/",
        "https://masahub.fyi/?s=bhabhi",
        "https://masahub.fyi/page/2/",
        "https://masahub.fyi/category/indian/",
        "https://fsiblog.post.in/",
        "https://fsiblog.post.in/page/2/?s=nope",
        "https://fsiblog.post.in/tag/desi/",
        "https://fsiblog.post.in/wp-login.php",
    ]
    for u in excluded:
        assert not url_handlers.is_supported_url(u), f"Should not match: {u}"

    video_html = '<video><source src="https://vdo.masafun.org/v/123.mp4" type="video/mp4"></video>'
    assert extract_videojs_or_jsonld_mp4(video_html) == "https://vdo.masafun.org/v/123.mp4"


@pytest.mark.asyncio
async def test_resolve_masahub_direct_mp4(monkeypatch: pytest.MonkeyPatch) -> None:
    masahub_html = """
    <html>
      <head>
        <meta property="og:title" content="MasaHub Sample Clip" />
        <meta property="og:image" content="https://masahub.fyi/thumb.jpg" />
      </head>
      <body>
        <video id="my-video"><source src="https://vdo.masafun.org/files/sample.mp4" type="video/mp4" /></video>
      </body>
    </html>
    """

    async def fake_fetch(url, site_key, validate, **kwargs):
        resp = SimpleNamespace(status_code=200, content=masahub_html.encode(), text=masahub_html, url=url)
        assert validate(resp) is True
        return resp, "masahub.fyi", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))
    watch_url = "https://masahub.fyi/sample-clip/"
    res = await url_handlers.resolve_stream(watch_url)
    assert res["site_key"] == "masahub"
    assert res["direct_url"] == "https://vdo.masafun.org/files/sample.mp4"
    assert res["m3u8_url"] is None
    assert res["headers"]["Referer"] == watch_url
    assert res["needs_fake_header_strip"] is False


@pytest.mark.asyncio
async def test_masahub_and_fsiblog_fetch_page_runs_cpu_kwargs(monkeypatch: pytest.MonkeyPatch) -> None:
    from sites import fsiblog, masahub

    wpscript_html = """
    <html><body>
      <div class="videos-list">
        <article class="loop-video">
          <a href="/sample-video/" title="Sample Video">
            <img data-src="/thumb.jpg" />
            <span class="duration">04:20</span>
          </a>
          <header class="entry-header"><a href="/sample-video/">Sample Video</a></header>
        </article>
      </div>
    </body></html>
    """

    for mod, host in ((masahub, "masahub.fyi"), (fsiblog, "fsiblog.post.in")):
        async def fake_fetch(url, site_key, validate, **kwargs):
            resp = SimpleNamespace(status_code=200, content=wpscript_html.encode(), url=url)
            assert await validate(resp) is True
            return resp, host, "ok"

        monkeypatch.setattr(mod, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))
        items = await mod.fetch_page(f"https://{host}/")
        assert len(items) == 1
        assert items[0]["site_name"] == mod.SITE_NAME
        assert items[0]["url"] == f"https://{host}/sample-video/"


@pytest.mark.asyncio
async def test_resolve_fsiblog_lulustream_fallback_cf_and_dead_hosts(monkeypatch: pytest.MonkeyPatch) -> None:
    packed_js = (
        "<script>eval(function(p,a,c,k,e,d){return p}"
        "('2 0=\"3://4.5.9/6/7.8\";',10,10,'src|var|const|https|cdn|luluvido|hls|master|m3u8|com'.split('|'),0,{}))</script>"
    )

    def make_fsiblog_post(iframe_src: str) -> str:
        return f"""
        <html>
          <head><meta property="og:title" content="FSIBlog Sample" /></head>
          <body><iframe src="{iframe_src}"></iframe></body>
        </html>
        """

    # 1. Dead luluvid.com falls back to luluvido.com and unpacks packed JS
    async def fake_fetch_luluvid(url, site_key, validate, **kwargs):
        html_body = make_fsiblog_post("https://luluvid.com/e/abc123")
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        return resp, "fsiblog.post.in", "ok"

    async def fake_pool_get_fallback(target, **kwargs):
        if "luluvid.com" in target:
            raise OSError("DNS lookup failed")
        return SimpleNamespace(status_code=200, text=packed_js, content=packed_js.encode(), headers={})

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch_luluvid))
    monkeypatch.setattr(url_handlers.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get_fallback))

    res = await url_handlers.resolve_stream("https://fsiblog.post.in/test-post/")
    assert res["site_key"] == "fsiblog"
    assert res["m3u8_url"] == "https://cdn.luluvido.com/hls/master.m3u8"
    assert res["direct_url"] is None
    assert res["headers"] == {"Referer": "https://luluvido.com/", "Origin": "https://luluvido.com"}
    assert res["needs_fake_header_strip"] is False

    # 2. CF interstitial on luluvido.com attributes CfChallengeRequiredError to luluvido.com
    async def fake_pool_get_cf(target, **kwargs):
        return SimpleNamespace(
            status_code=403,
            text="Just a moment...",
            content=b"Just a moment...",
            headers={"cf-mitigated": "challenge"},
        )

    async def fake_fetch_luluvido(url, site_key, validate, **kwargs):
        html_body = make_fsiblog_post("https://luluvido.com/e/xyz999")
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        return resp, "fsiblog.post.in", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch_luluvido))
    monkeypatch.setattr(url_handlers.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get_cf))

    with pytest.raises(CfChallengeRequiredError) as exc_info:
        await url_handlers.resolve_stream("https://fsiblog.post.in/cf-post/")
    assert exc_info.value.host == "luluvido.com"
    assert exc_info.value.url == "https://luluvido.com/e/xyz999"

    # 3. Unsupported host (frdl.io) raises ValueError, never CfChallengeRequiredError
    async def fake_fetch_frdl(url, site_key, validate, **kwargs):
        html_body = make_fsiblog_post("https://frdl.io/embed-123")
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        return resp, "fsiblog.post.in", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch_frdl))
    with pytest.raises(ValueError, match="Embed host unavailable or unsupported"):
        await url_handlers.resolve_stream("https://fsiblog.post.in/frdl-post/")

    # 4. streamfile.net XVS lazy-loaded player via POST /dl op=play
    async def fake_fetch_streamfile(url, site_key, validate, **kwargs):
        html_body = make_fsiblog_post("https://streamfile.net/e/b2wi0yy9tjov.html")
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        return resp, "fsiblog.post.in", "ok"

    async def fake_pool_get_streamfile(target, **kwargs):
        embed_html = "<div id='vplayer' class='xvs-ph'></div><script>var code = 'b2wi0yy9tjov', embed = '1';</script>"
        return SimpleNamespace(status_code=200, text=embed_html, content=embed_html.encode(), headers={})

    async def fake_pool_post_streamfile(target, **kwargs):
        assert target == "https://streamfile.net/dl"
        assert kwargs["data"]["op"] == "play"
        assert kwargs["data"]["file_code"] == "b2wi0yy9tjov"
        payload = {
            "status": "ok",
            "html": '<template id="plyrsrc"><source src="https://fs3.streamfiles.site/hls2/master.m3u8?t=abc" type="application/x-mpegURL"></template>',
            "js": "",
        }
        return SimpleNamespace(status_code=200, json=lambda: payload, headers={})

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch_streamfile))
    monkeypatch.setattr(url_handlers.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get_streamfile))
    monkeypatch.setattr(url_handlers.interactive_pool, "post", AsyncMock(side_effect=fake_pool_post_streamfile))

    sf_res = await url_handlers.resolve_stream("https://fsiblog.post.in/streamfile-post/")
    assert sf_res["site_key"] == "fsiblog"
    assert sf_res["m3u8_url"] == "https://fs3.streamfiles.site/hls2/master.m3u8?t=abc"
    assert sf_res["direct_url"] is None
    assert sf_res["headers"] == {"Referer": "https://streamfile.net/", "Origin": "https://streamfile.net"}


def test_masahub_srcdoc_iframe_mp4_extraction() -> None:
    from sites.wpscript_utils import extract_videojs_or_jsonld_mp4

    html_body = """
    <html><body>
      <iframe srcdoc="&lt;html&gt;&lt;body&gt;&lt;video id=&quot;video&quot;&gt;&lt;source src=&quot;https://masahub.fyi/go/?file=sample_clip.mp4&quot; type=&quot;video/mp4&quot;&gt;&lt;/video&gt;&lt;/body&gt;&lt;/html&gt;"></iframe>
    </body></html>
    """
    assert extract_videojs_or_jsonld_mp4(html_body, base_url="https://masahub.fyi/sample/") == (
        "https://masahub.fyi/go/?file=sample_clip.mp4"
    )


def test_desi_phase4_mydesi2_manifest_registry_and_html_scoping() -> None:
    manifest = get_manifest("mydesi2")
    assert manifest is not None
    assert manifest.kind == "video"
    assert manifest.category == "desi"
    assert manifest.supports_cf is True
    assert manifest.request_delay_ms == 250
    assert manifest.max_concurrent_requests == 2
    assert manifest.max_concurrent_jobs == 2
    assert referer_for_site("mydesi2") == "https://www.mydesi2.net/"
    assert registry.get_adapter("mydesi2").SITE_KEY == "mydesi2"
    assert site_key_from_url("https://www.mydesi2.net/sample-video/") == "mydesi2"

    html_body = """
    <html><body>
      <section class="row-sec">
        <div class="grid">
          <article class="card">
            <a href="/row-sec-featured/" title="Row Sec Featured">
              <img src="https://mydesi-static.b-cdn.net/row.webp" />
            </a>
          </article>
        </div>
      </section>
      <div class="grid">
        <article class="card">
          <a href="/desi-clip-1/">
            <img data-src="https://mydesi-static.b-cdn.net/1.webp" alt="Desi Clip 1" />
          </a>
        </article>
        <article class="card">
          <a href="/desi-clip-2/">
            <img src="https://mydesi-static.b-cdn.net/2.webp" />
          </a>
          <h3 class="card-title">Desi Clip 2</h3>
        </article>
      </div>
    </body></html>
    """
    cards = mydesi2.parse_mydesi2_html(html_body, "https://www.mydesi2.net/")
    assert len(cards) == 2
    assert cards[0] == {
        "title": "Desi Clip 1",
        "url": "https://www.mydesi2.net/desi-clip-1/",
        "thumbnail": "https://mydesi-static.b-cdn.net/1.webp",
        "duration": "",
        "site_name": "MyDesi2",
    }
    assert cards[1]["title"] == "Desi Clip 2"
    assert cards[1]["url"] == "https://www.mydesi2.net/desi-clip-2/"
    assert cards[1]["duration"] == ""


@pytest.mark.asyncio
async def test_mydesi2_search_index_ranking_and_non_caching_on_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(mydesi2, "_suggest_cache", None)
    monkeypatch.setattr(mydesi2, "_suggest_cache_ts", 0.0)

    index_payload = {
        "bhabhi": "tag/bhabhi",
        "bhabhi romance": "/tag/bhabhi-romance/",
        "actor bhabhi": "/actor/bhabhi-star/",
        "desi couple romance": "/tag/desi-couple-romance/",
    }
    calls = {"suggest": 0, "pages": []}

    async def fake_pool_get(url, **kwargs):
        calls["suggest"] += 1
        if calls["suggest"] == 1:
            return SimpleNamespace(status_code=500, content=b"error", text="error")
        if calls["suggest"] == 2:
            return SimpleNamespace(status_code=200, content=b"{invalid json", text="{invalid json")
        import json as _json

        raw = _json.dumps(index_payload).encode()
        return SimpleNamespace(status_code=200, content=raw, text=raw.decode())

    grid_html = """
    <div class="grid">
      <article class="card">
        <a href="/matched-video/" title="Matched Video">
          <img src="https://mydesi-static.b-cdn.net/matched.webp" />
        </a>
      </article>
    </div>
    """

    async def fake_fetch_with_mirrors(url, site_key, validate, **kwargs):
        calls["pages"].append(url)
        resp = SimpleNamespace(status_code=200, content=grid_html.encode(), text=grid_html, url=url)
        assert await validate(resp) is True
        return resp, "www.mydesi2.net", "ok"

    monkeypatch.setattr(mydesi2.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get))
    monkeypatch.setattr(mydesi2, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch_with_mirrors))

    # Failed 500 and invalid JSON must NOT be cached
    assert await mydesi2.search("bhabhi", page=1) == []
    assert mydesi2._suggest_cache is None
    assert await mydesi2.search("bhabhi", page=1) == []
    assert mydesi2._suggest_cache is None

    # 3rd call succeeds and caches
    res_exact = await mydesi2.search("bhabhi", page=2)
    assert len(res_exact) == 1
    assert calls["pages"][-1] == "https://www.mydesi2.net/tag/bhabhi/page/2/"
    assert calls["suggest"] == 3

    # 4th call (token match) uses cache without extra suggest HTTP fetch
    res_tokens = await mydesi2.search("romance desi", page=1)
    assert len(res_tokens) == 1
    assert calls["pages"][-1] == "https://www.mydesi2.net/tag/desi-couple-romance/"
    assert calls["suggest"] == 3

    # Unmatched query returns [] without fetching page
    prev_page_count = len(calls["pages"])
    assert await mydesi2.search("nonexistentxyz", page=1) == []
    assert len(calls["pages"]) == prev_page_count


@pytest.mark.asyncio
async def test_resolve_mydesi2_data_sources_and_data_src(monkeypatch: pytest.MonkeyPatch) -> None:
    assert url_handlers.is_supported_url("https://www.mydesi2.net/hot-desi-video/")
    assert not url_handlers.is_supported_url("https://www.mydesi2.net/")
    assert not url_handlers.is_supported_url("https://www.mydesi2.net/page/2/")
    assert not url_handlers.is_supported_url("https://www.mydesi2.net/tag/bhabhi/")
    assert not url_handlers.is_supported_url("https://www.mydesi2.net/wp-login.php")

    sources_html = """
    <html>
      <head>
        <meta property="og:title" content="MyDesi2 Sources Clip" />
        <meta property="og:image" content="https://mydesi-static.b-cdn.net/poster.webp" />
      </head>
      <body>
        <div id="player" data-sources='[{"src":"https://content.myd-cdn.com/360.mp4","label":"360p","size":360},{"src":"https://content.myd-cdn.com/720.mp4","label":"720p","size":720}]' data-src="https://content.myd-cdn.com/fallback.mp4"></div>
      </body>
    </html>
    """
    fallback_html = """
    <html>
      <head><meta property="og:title" content="MyDesi2 Fallback Clip" /></head>
      <body>
        <div id="player" data-src="https://content.myd-cdn.com/fallback-only.mp4"></div>
      </body>
    </html>
    """

    async def fake_fetch(url, site_key, validate, **kwargs):
        body = sources_html if "sources" in url else fallback_html
        resp = SimpleNamespace(status_code=200, content=body.encode(), text=body, url=url)
        assert validate(resp) is True
        return resp, "www.mydesi2.net", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))

    res_best = await url_handlers.resolve_stream("https://www.mydesi2.net/sources-clip/", resolution_pref="best")
    assert res_best["site_key"] == "mydesi2"
    assert res_best["direct_url"] == "https://content.myd-cdn.com/720.mp4"
    assert res_best["m3u8_url"] is None
    assert res_best["headers"] == {"Referer": "https://www.mydesi2.net/"}
    assert res_best["needs_fake_header_strip"] is False

    res_360 = await url_handlers.resolve_stream("https://www.mydesi2.net/sources-clip/", resolution_pref="360p")
    assert res_360["direct_url"] == "https://content.myd-cdn.com/360.mp4"

    res_fb = await url_handlers.resolve_stream("https://www.mydesi2.net/fallback-clip/")
    assert res_fb["direct_url"] == "https://content.myd-cdn.com/fallback-only.mp4"
    assert res_fb["headers"] == {"Referer": "https://www.mydesi2.net/"}


def test_desi_phase5_iss3_albums_manifest_and_feed_parsing() -> None:
    manifest = get_manifest("indiansexstories3_albums")
    assert manifest is not None
    assert manifest.kind == "album"
    assert manifest.category == "albums"
    assert manifest.supports_cf is True
    assert manifest.host_patterns == []
    # Video adapter stays ordered first so CF sessions share under indiansexstories3
    assert site_key_from_url("https://www.indiansexstories3.com/indian-sex-photos/sample-gallery/") == "indiansexstories3"

    assert (
        indiansexstories3_albums.build_browse_url("", 1)
        == "https://www.indiansexstories3.com/category/indian-sex-photos/"
    )
    assert (
        indiansexstories3_albums.build_browse_url("", 2)
        == "https://www.indiansexstories3.com/category/indian-sex-photos/page/2/"
    )
    assert (
        indiansexstories3_albums.build_search_url("desi bhabhi", 1)
        == "https://www.indiansexstories3.com/category/indian-sex-photos/?s=desi%20bhabhi"
    )
    assert (
        indiansexstories3_albums.build_search_url("desi bhabhi", 3)
        == "https://www.indiansexstories3.com/category/indian-sex-photos/page/3/?s=desi%20bhabhi"
    )

    feed_html = """
    <html><body>
      <article class="elementor-post format-gallery">
        <a href="/indian-sex-photos/gallery-one/">
          <img src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/g1.jpg" alt="Gallery One" />
        </a>
        <h3 class="elementor-post__title"><a href="/indian-sex-photos/gallery-one/">Gallery One Title</a></h3>
      </article>
      <article class="elementor-post format-standard">
        <a href="https://www.indiansexstories3.com/indian-sex-photos/gallery-two/">
          <img data-src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/g2.jpg" alt="Gallery Two" />
        </a>
      </article>
      <nav class="elementor-pagination">
        <a class="page-numbers next" href="https://www.indiansexstories3.com/category/indian-sex-photos/page/2/">Next</a>
      </nav>
    </body></html>
    """
    parsed = indiansexstories3_albums.parse_feed_html(
        feed_html,
        "https://www.indiansexstories3.com/category/indian-sex-photos/",
        page=1,
    )
    assert parsed["has_more"] is True
    assert len(parsed["items"]) == 2
    assert parsed["items"][0] == {
        "id": "gallery-one",
        "url": "https://www.indiansexstories3.com/indian-sex-photos/gallery-one/",
        "title": "Gallery One Title",
        "thumbnail": "https://www.indiansexstories3.com/wp-content/uploads/2026/06/g1.jpg",
        "author": "",
        "video_count": 0,
        "image_count": 0,
    }
    assert parsed["items"][1]["id"] == "gallery-two"
    assert parsed["items"][1]["title"] == "Gallery Two"

    empty_parsed = indiansexstories3_albums.parse_feed_html(
        "<html><body><div class='elementor-posts'></div></body></html>",
        "https://www.indiansexstories3.com/category/indian-sex-photos/?s=zzznothing",
        page=1,
    )
    assert empty_parsed["items"] == []
    assert empty_parsed["has_more"] is False


def test_desi_phase5_iss3_albums_gallery_parsing() -> None:
    album_html = """
    <html>
      <head><meta property="og:image" content="https://www.indiansexstories3.com/wp-content/uploads/2026/06/cover.jpg" /></head>
      <body>
        <h1>Hot Desi Gallery</h1>
        <div class="story-content">
          <img src="https://www.indiansexstories3.com/wp-content/themes/flavor/ad-banner.png" />
          <img src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-001.jpg"
               srcset="https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-001-224x300.jpg 224w, https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-001.jpg 600w" />
          <img src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-002-300x400.jpg"
               srcset="https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-002-300x400.jpg 300w, https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-002.jpg 900w" />
          <div class="page-links">
            <a href="https://www.indiansexstories3.com/indian-sex-photos/hot-desi-gallery/2/">2</a>
          </div>
        </div>
        <div class="related-posts">
          <img src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/related.jpg" />
        </div>
      </body>
    </html>
    """
    page2_html = """
    <html><body>
      <div class="story-content">
        <img src="https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-003.webp" />
      </div>
    </body></html>
    """
    album_url = "https://www.indiansexstories3.com/indian-sex-photos/hot-desi-gallery/"
    assert indiansexstories3_albums.extract_page_links(album_html, album_url) == [
        "https://www.indiansexstories3.com/indian-sex-photos/hot-desi-gallery/2/"
    ]

    parsed = indiansexstories3_albums.parse_album_html(album_html, album_url, extra_pages=[page2_html])
    assert parsed["site_key"] == "indiansexstories3_albums"
    assert parsed["site_name"] == "IndianSexStories3 Photos"
    assert parsed["url"] == album_url
    assert parsed["title"] == "Hot Desi Gallery"
    assert parsed["video_count"] == 0
    assert parsed["image_count"] == 3
    assert [it["url"] for it in parsed["items"]] == [
        "https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-001.jpg",
        "https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-002.jpg",
        "https://www.indiansexstories3.com/wp-content/uploads/2026/06/pic-003.webp",
    ]
    assert all(it["kind"] == "image" and it["referer"] == album_url for it in parsed["items"])


@pytest.mark.asyncio
async def test_desi_phase5_iss3_albums_search_uses_http_site_key(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[tuple[str, str]] = []

    async def fake_fetch(url, site_key, validate, **kwargs):
        seen.append((url, site_key))
        html_body = "<html><body></body></html>"
        resp = SimpleNamespace(status_code=200, content=html_body.encode(), text=html_body, url=url)
        assert await validate(resp) is True
        return resp, "www.indiansexstories3.com", "ok"

    monkeypatch.setattr(indiansexstories3_albums, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))
    res = await indiansexstories3_albums.search_albums("bhabhi", page=2)
    assert res["items"] == []
    assert res["query"] == "bhabhi"
    assert seen == [
        ("https://www.indiansexstories3.com/category/indian-sex-photos/page/2/?s=bhabhi", "indiansexstories3")
    ]
