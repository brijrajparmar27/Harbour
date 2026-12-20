import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from sites import eporner, hanimetv, missav, suggested_fetcher
from sites.crawler_utils import CfChallengeRequiredError


def test_finalize_items_excludes_self_and_deduplicates_mirrors() -> None:
    items = [
        {"url": "https://jable.tv/videos/abc-123/", "title": "Self Duplicate"},
        {"url": "https://fs1.app/videos/abc-123", "title": "Self Mirror"},
        {"url": "https://jable.tv/videos/xyz-999/", "title": "Suggested One"},
        {"url": "https://fs1.app/videos/xyz-999/", "title": "Suggested One Mirror"},
        {"url": "https://jable.tv/videos/empty-title/", "title": "   "},
        {"url": "https://jable.tv/videos/def-456/", "title": "Suggested Two"},
    ]
    out = suggested_fetcher._finalize_items(items, "https://jable.tv/videos/abc-123/")
    assert [x["title"] for x in out] == ["Suggested One", "Suggested Two"]


def test_parse_jable_watch_extracts_cards_and_meta() -> None:
    html_doc = """
    <html>
      <head>
        <meta property="og:title" content="SSIS-001 Demo Video" />
        <meta property="og:image" content="https://assets.jable.tv/cover.jpg" />
      </head>
      <body>
        <div class="models"><a href="https://jable.tv/models/yua/" title="Yua Mikami">Yua Mikami</a></div>
        <div class="tags"><a href="https://jable.tv/tags/uniform/">Uniform</a></div>
        <section class="pb-3">
          <div class="row">
            <div class="col-6 col-sm-4 col-xl-3">
              <div class="video-img-box mb-e-20">
                <div class="img-box cover-md">
                  <a href="https://jable.tv/videos/jul-354/">
                    <img data-src="https://assets.jable.tv/jul354.jpg" src="placeholder.jpg" />
                  </a>
                  <span class="label">1:58:10</span>
                </div>
                <div class="detail">
                  <h6><a href="https://jable.tv/videos/jul-354/">JUL-354 Sample Suggested</a></h6>
                </div>
              </div>
            </div>
          </div>
        </section>
      </body>
    </html>
    """.encode("utf-8")

    items, meta = suggested_fetcher._parse_jable_watch(html_doc, "https://jable.tv")
    assert len(items) == 1
    assert items[0]["url"] == "https://jable.tv/videos/jul-354/"
    assert items[0]["code"] == "JUL-354"
    assert items[0]["duration"] == "1:58:10"
    assert items[0]["thumbnail"] == "https://assets.jable.tv/jul354.jpg"
    assert meta["actress"] == ["Yua Mikami"]
    assert meta["tags"] == ["Uniform"]
    assert meta["code"] == "SSIS-001"


def test_parse_heavyr_and_hentaimama_and_kvs_and_pornhub_watch() -> None:
    heavyr_html = b"""
    <html><head><meta property="og:title" content="Current Clip" /></head><body>
      <div class="row">
        <div class="col-xs-6 col-sm-4 col-md-3">
          <a class="item" href="/video/124063/Demo_One/">
            <img alt="Demo One" src="https://static.heavy-r.com/1.jpg" />
            <span>Demo One</span>
          </a>
        </div>
      </div>
    </body></html>
    """
    hr_items, _ = suggested_fetcher._parse_heavyr_watch(heavyr_html, "https://www.heavy-r.com")
    assert len(hr_items) == 1
    assert hr_items[0]["url"] == "https://www.heavy-r.com/video/124063/Demo_One/"
    assert hr_items[0]["code"] == "HR-124063"

    hm_html = b"""
    <html><body>
      <div id="dtw_series_episodes-2_list" class="dt-se-list">
        <a class="dt-se-item current" href="https://hentaimama.io/episodes/ep-1/">
          <span class="dt-se-title">Episode 1</span>
        </a>
        <a class="dt-se-item" href="https://hentaimama.io/episodes/ep-2/">
          <img src="https://hentaimama.io/ep2.webp" alt="Episode 2" />
          <span class="dt-se-title">Show Episode 2</span>
        </a>
      </div>
      <div class="ep-similar">
        <a class="ep-sim-card" href="https://hentaimama.io/tvshows/other-show/">
          <img alt="Other Show" src="https://hentaimama.io/other.webp" />
        </a>
      </div>
    </body></html>
    """
    hm_items, _ = suggested_fetcher._parse_hentaimama_watch(hm_html, "https://hentaimama.io")
    assert [i["url"] for i in hm_items] == [
        "https://hentaimama.io/episodes/ep-2/",
        "https://hentaimama.io/tvshows/other-show/",
    ]

    kvs_html = b"""
    <html><body>
      <div id="list_videos_related_videos_items">
        <div class="video-item">
          <a class="thumb" href="https://www.indiansexstories3.com/videos/rel-1/">
            <img data-original="https://www.indiansexstories3.com/t1.jpg" alt="Related Desi" />
            <span class="duration">08:20</span>
          </a>
          <strong class="title">Related Desi</strong>
        </div>
      </div>
    </body></html>
    """
    kvs_items, _ = suggested_fetcher._parse_kvs_watch(
        kvs_html, site_name="IndianSexStories3", base_url="https://www.indiansexstories3.com"
    )
    assert len(kvs_items) == 1
    assert kvs_items[0]["title"] == "Related Desi"
    assert kvs_items[0]["duration"] == "08:20"

    ph_html = b"""
    <html><body>
      <div id="relatedVideosCenter">
        <li class="pcVideoListItem" data-video-vkey="ph999">
          <a class="linkVideoThumb" href="/view_video.php?viewkey=ph999" title="PH Related">
            <img data-src="https://pix.phncdn.com/ph999.jpg" />
            <var class="duration">12:00</var>
          </a>
        </li>
      </div>
    </body></html>
    """
    ph_items, _ = suggested_fetcher._parse_pornhub_watch(ph_html, "https://www.pornhub.com")
    assert len(ph_items) == 1
    assert ph_items[0]["code"] == "PH-ph999"


@pytest.mark.asyncio
async def test_missav_watch_falls_back_to_actress_page_and_caches(monkeypatch: pytest.MonkeyPatch) -> None:
    suggested_fetcher._cache.clear()

    watch_html = """
    <html>
      <head>
        <meta property="og:title" content="SNOS-525 Demo" />
        <meta property="og:image" content="https://missav.ai/cover.jpg" />
      </head>
      <body>
        <a href="https://missav.ai/en/actresses/ranking">Actress ranking</a>
        <a href="https://missav.ai/dm24/en/actresses/Seto%20Kanna">Seto Kanna</a>
      </body>
    </html>
    """
    fetch_calls = 0

    async def fake_fetch_mirrors(url, site_key, validate, **kwargs):
        nonlocal fetch_calls
        fetch_calls += 1
        return (
            SimpleNamespace(status_code=200, content=watch_html.encode(), text=watch_html, url=url),
            "missav.ai",
            "ok",
        )

    async def fake_missav_fetch_page(url: str):
        assert "Seto%20Kanna" in url
        return [
            {"url": "https://missav.ai/en/snos-525", "title": "SNOS-525 Self", "site_name": "MissAV", "thumbnail": "", "duration": ""},
            {"url": "https://missav.ai/en/oae-320", "title": "OAE-320 Kanna Seto", "site_name": "MissAV", "thumbnail": "t.jpg", "duration": "1:10:00"},
        ]

    monkeypatch.setattr(suggested_fetcher, "fetch_with_mirrors", fake_fetch_mirrors)
    monkeypatch.setattr(missav, "fetch_page", fake_missav_fetch_page)

    res1 = await suggested_fetcher.fetch_suggested("https://missav.ai/en/snos-525")
    assert res1["site_key"] == "missav"
    assert len(res1["items"]) == 1
    assert res1["items"][0]["url"] == "https://missav.ai/en/oae-320"
    assert res1["metadata"]["actress"] == ["Seto Kanna"]
    assert fetch_calls == 1

    # Second call should serve from cache
    res2 = await suggested_fetcher.fetch_suggested("https://missav.ai/en/snos-525")
    assert len(res2["items"]) == 1
    assert fetch_calls == 1

    # force_refresh=True bypasses cache
    await suggested_fetcher.fetch_suggested("https://missav.ai/en/snos-525", force_refresh=True)
    assert fetch_calls == 2


@pytest.mark.asyncio
async def test_pigav_hanimetv_and_eporner_suggested(monkeypatch: pytest.MonkeyPatch) -> None:
    suggested_fetcher._cache.clear()

    # PigAV
    async def fake_pigav_mirrors(url, site_key, validate, **kwargs):
        if "/api/v1/videos/abc123" in url:
            payload = {"name": "ABC-123 Demo", "category": {"id": 22}, "tags": ["tag1"], "views": 900}
        else:
            payload = {
                "data": [
                    {"shortUUID": "abc123", "name": "ABC-123 Demo", "duration": 100},
                    {"shortUUID": "rel456", "name": "REL-456 Related", "duration": 200},
                ]
            }
        return (
            SimpleNamespace(status_code=200, json=lambda p=payload: p, content=json.dumps(payload).encode()),
            "pigav.com",
            "ok",
        )

    monkeypatch.setattr(suggested_fetcher, "fetch_with_mirrors", fake_pigav_mirrors)
    pig_res = await suggested_fetcher.fetch_suggested("https://pigav.com/w/abc123")
    assert [x["title"] for x in pig_res["items"]] == ["REL-456 Related"]
    assert pig_res["metadata"]["views"] == "900"

    # HanimeTV
    fake_catalog = [
        {"slug": "cur-ep", "name": "Current", "tags": ["3d", "creampie"], "brand": "StudioA", "views": 100, "likes": 5},
        {"slug": "best-match", "name": "Best Match", "tags": ["3d", "creampie"], "brand": "StudioA", "views": 50, "likes": 2},
        {"slug": "weak-match", "name": "Weak Match", "tags": ["vanilla"], "brand": "StudioB", "views": 5000, "likes": 100},
    ]
    monkeypatch.setattr(hanimetv, "_load_catalog", AsyncMock(return_value=fake_catalog))
    htv_res = await suggested_fetcher.fetch_suggested("https://hanime.tv/videos/hentai/cur-ep")
    assert [x["code"] for x in htv_res["items"]] == ["best-match", "weak-match"]
    assert htv_res["metadata"]["author"] == "StudioA"

    # Eporner
    async def fake_eporner_mirrors(url, site_key, validate, **kwargs):
        payload = {"title": "Eporner Current", "keywords": "asian, hd", "views": 1200, "added": "2026-01-01"}
        return SimpleNamespace(status_code=200, json=lambda: payload), "www.eporner.com", "ok"

    monkeypatch.setattr(suggested_fetcher, "fetch_with_mirrors", fake_eporner_mirrors)
    monkeypatch.setattr(
        eporner,
        "search",
        AsyncMock(
            return_value=[
                {"url": "https://www.eporner.com/video-cur1/x/", "title": "Self", "site_name": "Eporner", "thumbnail": "", "duration": "05:00"},
                {"url": "https://www.eporner.com/video-rel2/y/", "title": "Related Eporner", "site_name": "Eporner", "thumbnail": "t.jpg", "duration": "10:00"},
            ]
        ),
    )
    ep_res = await suggested_fetcher.fetch_suggested("https://www.eporner.com/video-cur1/x/")
    assert [x["title"] for x in ep_res["items"]] == ["Related Eporner"]
    assert ep_res["metadata"]["tags"] == ["asian", "hd"]


@pytest.mark.asyncio
async def test_suggested_propagates_cf_challenge(monkeypatch: pytest.MonkeyPatch) -> None:
    suggested_fetcher._cache.clear()
    monkeypatch.setattr(
        suggested_fetcher,
        "fetch_with_mirrors",
        AsyncMock(side_effect=CfChallengeRequiredError("hanime1.me", "https://hanime1.me/watch?v=1")),
    )
    with pytest.raises(CfChallengeRequiredError):
        await suggested_fetcher.fetch_suggested("https://hanime1.me/watch?v=1")
