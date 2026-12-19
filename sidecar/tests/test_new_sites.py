import asyncio
import json
import re
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional
from unittest.mock import AsyncMock

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = SIDECAR_DIR.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from http_pools import RuntimeConfigStore
from sites import (
    aylo_utils,
    crawler_utils,
    forcedcinema,
    heavyr,
    leakvids,
    metadata_fetcher,
    pornhub,
    registry,
    url_handlers,
    xhamster,
)
from sites.crawler_utils import (
    CfChallengeRequiredError,
    _host_matches_mirrors,
    normalize_url_host,
)
from sites.manifest import (
    MIRRORS,
    SITE_MANIFESTS,
    canonical_site_key,
    get_manifest,
    site_key_from_url,
)

FIXTURES = Path(__file__).parent / "fixtures"
NEW_SITE_KEYS = ("leakvids", "pornhub", "xhamster", "heavyr", "forcedcinema")


def _parse_ts_default_sites() -> tuple[Dict[str, Dict[str, Any]], Dict[str, str]]:
    ts_path = REPO_ROOT / "src" / "main" / "sites" / "site-registry.ts"
    text = ts_path.read_text(encoding="utf-8")

    arr_match = re.search(
        r"export const DEFAULT_SITES:\s*SiteInfo\[\]\s*=\s*\[(.*?)\];",
        text,
        re.DOTALL,
    )
    assert arr_match is not None, "Could not locate DEFAULT_SITES in site-registry.ts"
    arr_body = arr_match.group(1)

    sites_by_key: Dict[str, Dict[str, Any]] = {}
    for obj_match in re.finditer(r"\{([^{}]+)\}", arr_body, re.DOTALL):
        block = obj_match.group(1)
        key_m = re.search(r"key:\s*'([^']+)'", block)
        if not key_m:
            continue
        key = key_m.group(1)
        cat_m = re.search(r"category:\s*'([^']+)'", block)
        cf_m = re.search(r"supportsCf:\s*(true|false)", block)
        url_m = re.search(r"defaultUrl:\s*'([^']+)'", block)
        jobs_m = re.search(r"maxConcurrentJobs:\s*(\d+)", block)
        sites_by_key[key] = {
            "key": key,
            "category": cat_m.group(1) if cat_m else None,
            "supportsCf": (cf_m.group(1) == "true") if cf_m else None,
            "defaultUrl": url_m.group(1) if url_m else None,
            "maxConcurrentJobs": int(jobs_m.group(1)) if jobs_m else None,
        }

    aliases_match = re.search(
        r"const SITE_ALIASES:\s*Record<string,\s*string>\s*=\s*\{(.*?)\};",
        text,
        re.DOTALL,
    )
    assert aliases_match is not None, "Could not locate SITE_ALIASES in site-registry.ts"
    aliases: Dict[str, str] = {}
    for m in re.finditer(r"['\"]?([^'\":\s]+)['\"]?\s*:\s*'([^']+)'", aliases_match.group(1)):
        aliases[m.group(1)] = m.group(2)

    return sites_by_key, aliases


# ---------------------------------------------------------------------------
# 1. Manifest, Registry & TS Parity
# ---------------------------------------------------------------------------


def test_new_sites_manifest_registry_and_ts_parity() -> None:
    ts_sites, ts_aliases = _parse_ts_default_sites()
    manifest_keys = {m.key for m in SITE_MANIFESTS}

    for key in NEW_SITE_KEYS:
        assert key in manifest_keys
        assert key in registry.ADAPTERS
        assert key in ts_sites

        m = get_manifest(key)
        assert m is not None
        ts_entry = ts_sites[key]
        assert m.category == ts_entry["category"]
        assert m.supports_cf is ts_entry["supportsCf"]
        assert m.default_url == ts_entry["defaultUrl"]
        assert m.max_concurrent_jobs == ts_entry["maxConcurrentJobs"]

        adapter = registry.get_adapter(key)
        cat0_url = adapter.CATEGORIES[0]["url"]
        assert _host_matches_mirrors(
            re.sub(r"^https?://([^/]+).*$", r"\1", cat0_url),
            m.mirrors,
        )

        if m.supports_cf:
            assert m.max_concurrent_requests <= 8
            assert m.request_delay_ms > 0

    assert ts_aliases.get("heavy-r") == "heavyr"
    assert canonical_site_key("heavy-r") == "heavyr"
    assert registry.get_adapter("heavy-r").SITE_KEY == "heavyr"


def test_disabled_sites_default_empty() -> None:
    repo_ts = (REPO_ROOT / "src" / "main" / "db" / "repositories.ts").read_text(encoding="utf-8")
    assert "disabledSites: []" in repo_ts


def test_url_host_acceptance_and_lookalike_rejection() -> None:
    accepted = [
        ("https://www.pornhub.org/view_video.php?viewkey=abc", "pornhub", "https://www.pornhub.org/view_video.php?viewkey=abc"),
        ("https://m.pornhub.com/view_video.php?viewkey=abc", "pornhub", "https://www.pornhub.com/view_video.php?viewkey=abc"),
        ("https://rt.pornhub.com/view_video.php?viewkey=abc", "pornhub", "https://www.pornhub.com/view_video.php?viewkey=abc"),
        ("https://xhamster.desi/videos/clip-xh1", "xhamster", "https://xhamster.desi/videos/clip-xh1"),
        ("https://xhamster19.com/videos/clip-xh1", "xhamster", "https://xhamster19.com/videos/clip-xh1"),
        ("https://m.xhamster.com/videos/clip-xh1", "xhamster", "https://xhamster.com/videos/clip-xh1"),
        ("https://heavy-r.com/video/454708/demo/", "heavyr", "https://heavy-r.com/video/454708/demo/"),
    ]
    for url, expected_key, expected_norm in accepted:
        assert site_key_from_url(url) == expected_key
        assert normalize_url_host(url, expected_key) == expected_norm
        host = url.split("://", 1)[1].split("/", 1)[0]
        assert _host_matches_mirrors(host, MIRRORS[expected_key]) is True

    # Lookalike / ISP block domains must be rejected by mirror matcher and never rewritten
    assert _host_matches_mirrors("blocked-xhamster.isp.net", MIRRORS["xhamster"]) is False
    assert _host_matches_mirrors("evilpornhub.com", MIRRORS["pornhub"]) is False
    assert (
        normalize_url_host("https://blocked-xhamster.isp.net/videos/clip-xh1", "xhamster")
        == "https://blocked-xhamster.isp.net/videos/clip-xh1"
    )
    assert (
        normalize_url_host("https://evilpornhub.com/view_video.php?viewkey=1", "pornhub")
        == "https://evilpornhub.com/view_video.php?viewkey=1"
    )


# ---------------------------------------------------------------------------
# 2. Card Parsing, Empty Search vs. Soft-Block & Pagination Idempotency
# ---------------------------------------------------------------------------


def test_pornhub_parsing_exclusions_and_dedupe() -> None:
    list_cards = pornhub.parse_pornhub_html((FIXTURES / "pornhub_list.html").read_bytes())
    assert [c["code"] for c in list_cards] == ["PH-phdemo001abc", "PH-phdemo002xyz"]
    assert list_cards[0]["title"] == "Morning Coffee Vlog"
    assert list_cards[0]["duration"] == "12:34"
    assert list_cards[0]["author"] == "Creator One"
    assert list_cards[0]["views"] == "125K"
    # data-src is preferred over base64 data: placeholder
    assert list_cards[1]["thumbnail"] == "https://pix-cdn77.phncdn.com/videos/1002/thumb.jpg"

    search_cards = pornhub.parse_pornhub_html((FIXTURES / "pornhub_search.html").read_bytes())
    assert len(search_cards) == 1
    assert search_cards[0]["code"] == "PH-phsearch001a"
    assert search_cards[0]["title"] == "Acoustic Guitar Jam"

    # Explicit duplicate viewkey in main grid deduplicates cleanly
    dup_html = """
    <ul id="videoCategory">
      <li class="pcVideoListItem" data-video-vkey="dup123">
        <a href="/view_video.php?viewkey=dup123" title="First Entry"><img src="https://x.test/1.jpg" /></a>
      </li>
      <li class="pcVideoListItem" data-video-vkey="dup123">
        <a href="/view_video.php?viewkey=dup123" title="Duplicate Entry"><img src="https://x.test/2.jpg" /></a>
      </li>
    </ul>
    """
    deduped = pornhub.parse_pornhub_html(dup_html)
    assert len(deduped) == 1
    assert deduped[0]["code"] == "PH-dup123"


def test_xhamster_parsing_and_shorts_promo_filtering() -> None:
    list_cards = xhamster.parse_xhamster_html((FIXTURES / "xhamster_list.html").read_bytes())
    assert [c["code"] for c in list_cards] == ["XH-26330693", "XH-28052930"]
    assert list_cards[0]["duration"] == "35:26"
    assert list_cards[0]["author"] == "Creator One"
    assert list_cards[1]["thumbnail"] == (
        "https://ic-vt-nss.xhmediacdn.com/a/tok2/s(w:1280,h:720),webp/028/052/930/1280x720.jpg"
    )

    search_cards = xhamster.parse_xhamster_html((FIXTURES / "xhamster_search.html").read_bytes())
    assert len(search_cards) == 1
    assert search_cards[0]["code"] == "XH-31000123"
    assert search_cards[0]["title"] == "Forest Trail Session"

    shorts_promo_html = """
    <div class="thumb-list thumb-list--sidebar">
      <div class="video-thumb" data-video-id="111" data-video-type="short">
        <a data-role="thumb-link" href="/videos/short-1-xh111" title="Short Type">Short Type</a>
      </div>
      <div class="video-thumb promo-card" data-video-id="222" data-video-type="video">
        <a data-role="thumb-link" href="/videos/promo-2-xh222" title="Promo Class">Promo Class</a>
      </div>
      <div class="video-thumb" data-video-id="333" data-video-type="video">
        <a data-role="thumb-link" href="/shorts/clip-333" title="Shorts URL">Shorts URL</a>
      </div>
      <div class="video-thumb" data-video-id="444" data-video-type="video">
        <a data-role="thumb-link" href="/videos/valid-clip-xh444"><img alt="Valid Clip" src="https://x.test/4.jpg" /></a>
        <a class="video-thumb-info__name" href="/videos/valid-clip-xh444" title="Valid Clip">Valid Clip</a>
      </div>
    </div>
    <div class="search-page-suggestions">
      <div class="thumb-list thumb-list--sidebar">
        <div class="video-thumb" data-video-id="555" data-video-type="video">
          <a data-role="thumb-link" href="/videos/suggested-5-xh555"><img alt="Suggested" src="https://x.test/5.jpg" /></a>
          <a class="video-thumb-info__name" href="/videos/suggested-5-xh555" title="Suggested">Suggested</a>
        </div>
      </div>
    </div>
    """
    filtered = xhamster.parse_xhamster_html(shorts_promo_html)
    assert [c["code"] for c in filtered] == ["XH-444"]

    empty_placeholder_search_html = """
    <main>
      <div data-role="main-search-content"></div>
      <div class="mixed-section index-videos">
        <div class="thumb-list">
          <div class="video-thumb" data-video-id="666" data-video-type="video">
            <a data-role="thumb-link" href="/videos/live-search-clip-xh666"><img alt="Live Search Clip" src="https://x.test/6.jpg" /></a>
            <a class="video-thumb-info__name" href="/videos/live-search-clip-xh666" title="Live Search Clip">Live Search Clip</a>
          </div>
        </div>
      </div>
    </main>
    """
    assert xhamster._is_valid_xhamster_page(empty_placeholder_search_html) is True
    placeholder_cards = xhamster.parse_xhamster_html(empty_placeholder_search_html)
    assert [c["code"] for c in placeholder_cards] == ["XH-666"]


def test_heavyr_parsing_and_search_urls() -> None:
    list_cards = heavyr.parse_heavyr_html((FIXTURES / "heavyr_list.html").read_bytes())
    assert [c["code"] for c in list_cards] == ["HR-454708", "HR-454707"]
    assert list_cards[0]["title"] == "Sample Outdoor Clip One"
    assert list_cards[0]["duration"] == "19:14"
    assert list_cards[1]["thumbnail"] == "https://static.heavy-r.com/scr/2e/a9/20/sample_2.jpg"

    search_cards = heavyr.parse_heavyr_html((FIXTURES / "heavyr_search.html").read_bytes())
    assert len(search_cards) == 1
    assert search_cards[0]["code"] == "HR-427967"

    # Separate h4.title a when a.image lacks href/title
    split_html = """
    <div class="video-item">
      <a class="image"><img data-src="https://static.heavy-r.com/scr/99.jpg" /></a>
      <h4 class="title"><a href="/video/999001/Split_Title/">Split Title</a></h4>
    </div>
    """
    split_cards = heavyr.parse_heavyr_html(split_html)
    assert len(split_cards) == 1
    assert split_cards[0]["code"] == "HR-999001"
    assert split_cards[0]["title"] == "Split Title"

    s1 = heavyr.search_url("outdoor trail")
    assert s1 == "https://www.heavy-r.com/search/outdoor-trail.html"
    assert heavyr.page_url(s1, 1) == "https://www.heavy-r.com/search/outdoor-trail.html"
    assert heavyr.page_url(s1, 2) == "https://www.heavy-r.com/search/outdoor-trail_1.html"
    assert heavyr.page_url(s1, 3) == "https://www.heavy-r.com/search/outdoor-trail_2.html"


def test_forcedcinema_and_leakvids_card_parsing() -> None:
    fc_list = forcedcinema.parse_forcedcinema_html((FIXTURES / "forcedcinema_list.html").read_bytes())
    assert len(fc_list) == 2
    assert fc_list[0]["title"] == "Classic Cinema Scene (1977)"
    assert fc_list[0]["duration"] == "16:49"
    assert fc_list[0]["views"] == "54K"
    assert fc_list[1]["thumbnail"] == (
        "https://forcedcinema.net/wp-content/uploads/2026/10/vintage-drama-380x214.jpg"
    )

    fc_search = forcedcinema.parse_forcedcinema_html((FIXTURES / "forcedcinema_search.html").read_bytes())
    assert len(fc_search) == 1
    assert fc_search[0]["title"] == "Drama Archive Scene"
    assert fc_search[0]["url"] == "https://forcedcinema.net/video/drama-archive-scene/"

    leakvids_html = """
    <html><body>
      <div class="ht_grid_1_4">
        <a class="thumbnail-link" href="/indian-couple-leaked-tape/" title="Indian Couple Leaked Tape">
          <img data-src="https://leakvids.me/wp-content/uploads/2026/01/thumb1.jpg" />
        </a>
        <h2 class="entry-title"><a href="/indian-couple-leaked-tape/">Indian Couple Leaked Tape</a></h2>
        <span class="duration">09:42</span>
        <span class="entry-views"><span class="view-count">24.5K</span></span>
      </div>
    </body></html>
    """
    lv_cards = leakvids.parse_leakvids_html(leakvids_html)
    assert len(lv_cards) == 1
    assert lv_cards[0] == {
        "url": "https://leakvids.me/indian-couple-leaked-tape/",
        "site_name": "LeakVids",
        "title": "Indian Couple Leaked Tape",
        "thumbnail": "https://leakvids.me/wp-content/uploads/2026/01/thumb1.jpg",
        "duration": "09:42",
        "views": "24.5K",
    }


@pytest.mark.asyncio
async def test_empty_search_validates_without_mirror_rotation(monkeypatch: pytest.MonkeyPatch) -> None:
    leakvids_empty_html = """
    <html><body>
      <div class="archive-content">
        <p>Nothing matched your search terms. Please try again with some different keywords.</p>
      </div>
      <div class="ht_grid_1_4">
        <a href="/popular-fallback/"><img src="https://leakvids.me/fb.jpg" /></a>
        <h2 class="entry-title"><a href="/popular-fallback/">Popular Fallback</a></h2>
      </div>
    </body></html>
    """

    cases = [
        (pornhub, "https://www.pornhub.com/video/search?search=nope", 404, (FIXTURES / "pornhub_empty.html").read_bytes()),
        (xhamster, "https://xhamster.com/search/nope", 200, (FIXTURES / "xhamster_empty.html").read_bytes()),
        (heavyr, "https://www.heavy-r.com/search/nope.html", 200, (FIXTURES / "heavyr_empty.html").read_bytes()),
        (forcedcinema, "https://forcedcinema.net/search/nope/", 200, (FIXTURES / "forcedcinema_empty.html").read_bytes()),
        (leakvids, "https://leakvids.me/?s=nope", 200, leakvids_empty_html.encode("utf-8")),
    ]

    for adapter, url, status, body in cases:
        crawler_utils._active_hosts.pop(adapter.SITE_KEY, None)
        calls: List[str] = []

        async def fake_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
            calls.append(target_url)
            return SimpleNamespace(
                status_code=status,
                headers={},
                content=body,
                text=body.decode("utf-8", errors="ignore"),
                url=target_url,
            )

        monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_get))
        monkeypatch.setattr(crawler_utils.host_limiter, "record_success", lambda *a, **kw: None)

        items = await adapter.fetch_page(url)
        assert items == [], f"Expected empty list for {adapter.SITE_KEY}"
        assert len(calls) == 1, f"Empty search must not rotate mirrors for {adapter.SITE_KEY}: {calls}"


@pytest.mark.asyncio
async def test_cf_interstitial_and_pornhub_age_gate_fail_validation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cf_body = b"<html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>"

    for adapter, url in (
        (xhamster, "https://xhamster.com/"),
        (heavyr, "https://www.heavy-r.com/videos/"),
        (forcedcinema, "https://forcedcinema.net/"),
        (leakvids, "https://leakvids.me/"),
    ):
        crawler_utils._active_hosts.pop(adapter.SITE_KEY, None)

        async def fake_cf(target_url: str, **kwargs: Any) -> SimpleNamespace:
            return SimpleNamespace(
                status_code=200,
                headers={},
                content=cf_body,
                text=cf_body.decode("utf-8"),
                url=target_url,
            )

        monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_cf))
        with pytest.raises(CfChallengeRequiredError):
            await adapter.fetch_page(url)

    # Pornhub age-gate HTML (HTTP 200) must fail validation and trigger mirror rotation to .org
    crawler_utils._active_hosts.pop("pornhub", None)
    age_gate_html = '<html><body><div id="age-verification-wrapper">Are you 18+?</div></body></html>'
    valid_html = (FIXTURES / "pornhub_list.html").read_text(encoding="utf-8")
    seen_hosts: List[str] = []

    async def fake_ph_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
        host = target_url.split("://", 1)[1].split("/", 1)[0]
        seen_hosts.append(host)
        body = age_gate_html if host == "www.pornhub.com" else valid_html
        return SimpleNamespace(
            status_code=200,
            headers={},
            content=body.encode("utf-8"),
            text=body,
            url=target_url,
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_ph_get))
    items = await pornhub.fetch_page("https://www.pornhub.com/video")
    assert len(items) == 2
    assert seen_hosts[:2] == ["www.pornhub.com", "www.pornhub.org"]


def test_page_url_idempotency_all_adapters() -> None:
    matrix = [
        (
            pornhub,
            [
                "https://www.pornhub.com/video",
                "https://www.pornhub.com/video?o=tr",
                pornhub.search_url("test query"),
            ],
        ),
        (
            xhamster,
            [
                "https://xhamster.com/",
                "https://xhamster.com/best/weekly",
                xhamster.search_url("test query"),
            ],
        ),
        (
            heavyr,
            [
                "https://www.heavy-r.com/videos/",
                "https://www.heavy-r.com/videos/top_rated/",
                heavyr.search_url("test query"),
            ],
        ),
        (
            forcedcinema,
            [
                "https://forcedcinema.net/",
                "https://forcedcinema.net/?filter=most-viewed",
                forcedcinema.search_url("test query"),
            ],
        ),
        (
            leakvids,
            [
                "https://leakvids.me/",
                "https://leakvids.me/category/desi/",
                leakvids.search_url("test query"),
            ],
        ),
    ]

    for adapter, bases in matrix:
        for base in bases:
            p1 = adapter.page_url(base, 1)
            p2 = adapter.page_url(base, 2)
            p3 = adapter.page_url(base, 3)
            assert adapter.page_url(p2, 3) == p3, f"{adapter.SITE_KEY} p2->p3 mismatch for {base}"
            assert adapter.page_url(p2, 1) == p1, f"{adapter.SITE_KEY} p2->p1 mismatch for {base}"
            assert p2 != p1

    # Explicit search pagination formats
    assert xhamster.page_url(xhamster.search_url("demo"), 2) == "https://xhamster.com/search/demo?page=2"
    assert xhamster.page_url("https://xhamster.com/search/demo/2?page=2", 1) == "https://xhamster.com/search/demo"
    assert heavyr.page_url("https://www.heavy-r.com/search/demo_1.html", 3) == "https://www.heavy-r.com/search/demo_2.html"
    assert heavyr.page_url("https://www.heavy-r.com/search/demo_2.html", 1) == "https://www.heavy-r.com/search/demo.html"


# ---------------------------------------------------------------------------
# 3. Watch-Page Resolvers, Metadata & Mirror Hardening
# ---------------------------------------------------------------------------


def test_is_supported_url_matrix() -> None:
    supported = [
        # Pornhub
        "https://www.pornhub.com/view_video.php?viewkey=phdemo001abc",
        "https://www.pornhub.org/view_video.php?viewkey=phdemo001abc",
        "https://m.pornhub.com/view_video.php?viewkey=phdemo001abc",
        "https://rt.pornhub.com/view_video.php?viewkey=phdemo001abc",
        # xHamster
        "https://xhamster.com/videos/sample-lake-sunrise-xh95Qkj",
        "https://xhamster.desi/videos/sample-lake-sunrise-xh95Qkj",
        "https://xhamster19.com/videos/sample-lake-sunrise-xh95Qkj",
        "https://m.xhamster.com/videos/sample-lake-sunrise-xh95Qkj",
        # ForcedCinema
        "https://forcedcinema.net/video/classic-cinema-scene-1977/",
        "https://www.forcedcinema.net/video/classic-cinema-scene-1977/",
        # Heavy-R
        "https://www.heavy-r.com/video/454708/Sample_Outdoor_Clip_One/",
        "https://heavy-r.com/video/454708/",
        # LeakVids
        "https://leakvids.me/indian-couple-leaked-tape/",
        "https://www.leakvids.me/indian-couple-leaked-tape/",
    ]
    for u in supported:
        assert url_handlers.is_supported_url(u), f"Expected supported: {u}"

    rejected = [
        # Pornhub
        "https://www.pornhub.com/video",
        "https://www.pornhub.com/video/search?search=test",
        # xHamster
        "https://xhamster.com/",
        "https://xhamster.com/categories/indian",
        "https://xhamster.com/search/test",
        # ForcedCinema
        "https://forcedcinema.net/",
        "https://forcedcinema.net/page/2/",
        "https://forcedcinema.net/search/drama/",
        # Heavy-R
        "https://www.heavy-r.com/videos/",
        "https://www.heavy-r.com/search/demo.html",
        # LeakVids browse/category/search/policy exclusions
        "https://leakvids.me/",
        "https://leakvids.me/page/2/",
        "https://leakvids.me/category/desi/",
        "https://leakvids.me/?s=desi",
        "https://leakvids.me/about-us/",
        "https://leakvids.me/dmca-policy/",
        "https://leakvids.me/privacy-policy/",
        "https://leakvids.me/contact-us/",
        "https://leakvids.me/content-removal/",
        "https://leakvids.me/wp-login.php",
    ]
    for u in rejected:
        assert not url_handlers.is_supported_url(u), f"Expected rejected: {u}"


@pytest.mark.asyncio
async def test_pornhub_resolver_mirror_rewrite_cookies_and_quality_shapes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    watch_html = (FIXTURES / "pornhub_watch.html").read_text(encoding="utf-8")
    crawler_utils._active_hosts.pop("pornhub", None)

    get_media_calls: List[Dict[str, Any]] = []
    watch_calls: List[Dict[str, Any]] = []

    async def fake_pool_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
        if "/video/get_media" in target_url:
            get_media_calls.append({"url": target_url, "headers": dict(kwargs.get("headers") or {}), "cookies": dict(kwargs.get("cookies") or {})})
            payload = [
                {"format": "mp4", "quality": "", "videoUrl": ""},
                {"format": "mp4", "quality": ["720", "1080"], "videoUrl": "https://ev.phncdn.com/multi.mp4"},
                {"format": "mp4", "quality": 720, "videoUrl": "https://ev.phncdn.com/720.mp4"},
                {"format": "mp4", "quality": "480", "videoUrl": "https://ev.phncdn.com/480.mp4"},
            ]
            return SimpleNamespace(status_code=200, json=lambda: payload)

        watch_calls.append({"url": target_url, "cookies": dict(kwargs.get("cookies") or {})})
        if "www.pornhub.com" in target_url:
            return SimpleNamespace(
                status_code=403,
                headers={"cf-mitigated": "challenge"},
                content=b"Just a moment",
                text="Just a moment",
                url=target_url,
            )
        return SimpleNamespace(
            status_code=200,
            headers={},
            content=watch_html.encode("utf-8"),
            text=watch_html,
            url=target_url,
            cookies={"bs": "sess-token-1"},
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get))
    monkeypatch.setattr(aylo_utils.interactive_pool, "get", AsyncMock(side_effect=fake_pool_get))

    res = await url_handlers.resolve_stream(
        "https://m.pornhub.com/view_video.php?viewkey=phdemo001abc",
        resolution_pref="1080p",
    )
    assert res["site_key"] == "pornhub"
    assert res["title"] == "Sample Pornhub Studio Session"
    # Watch request normalized m.pornhub.com -> www.pornhub.com, sent age cookie, rotated to .org
    assert watch_calls[0]["url"] == "https://www.pornhub.com/view_video.php?viewkey=phdemo001abc"
    assert watch_calls[0]["cookies"].get("accessAgeDisclaimerPH") == "1"
    assert watch_calls[1]["url"] == "https://www.pornhub.org/view_video.php?viewkey=phdemo001abc"

    # Secondary /video/get_media endpoint rewritten from .com -> .org with cookies & Referer
    assert len(get_media_calls) == 1
    assert get_media_calls[0]["url"].startswith("https://www.pornhub.org/video/get_media?")
    assert get_media_calls[0]["cookies"]["accessAgeDisclaimerPH"] == "1"
    assert get_media_calls[0]["cookies"]["bs"] == "sess-token-1"
    assert get_media_calls[0]["headers"]["Referer"] == "https://www.pornhub.org/view_video.php?viewkey=phdemo001abc"
    assert res["headers"] == {"Referer": "https://www.pornhub.org/"}
    assert res["m3u8_url"] == "https://hv-h.phncdn.com/hls/videos/1001/1080P_4000K_1001.mp4/master.m3u8?h=tok1080"

    # Direct check of aylo_utils quality variants (str | int | list) & empty videoUrl skipping
    assert aylo_utils.parse_quality_height("1080") == 1080
    assert aylo_utils.parse_quality_height(720) == 720
    assert aylo_utils.parse_quality_height(["480", "1080"]) == 1080
    hls_s, mp4_s = aylo_utils.normalize_media_items(
        [
            {"format": "mp4", "quality": "1080", "videoUrl": ""},
            {"format": "mp4", "quality": 480, "videoUrl": "https://ev.phncdn.com/480.mp4"},
            {"format": "mp4", "quality": "720", "videoUrl": "https://ev.phncdn.com/720.mp4"},
            {"format": "mp4", "quality": ["720", "1080"], "videoUrl": "https://ev.phncdn.com/1080.mp4"},
        ],
        base_url="https://www.pornhub.com/view_video.php?viewkey=x",
    )
    assert hls_s == []
    assert [s["height"] for s in mp4_s] == [480, 720, 1080]
    assert [s["url"] for s in mp4_s] == [
        "https://ev.phncdn.com/480.mp4",
        "https://ev.phncdn.com/720.mp4",
        "https://ev.phncdn.com/1080.mp4",
    ]


@pytest.mark.asyncio
async def test_xhamster_decode_and_selection_hierarchy(monkeypatch: pytest.MonkeyPatch) -> None:
    watch_html = (FIXTURES / "xhamster_watch.html").read_text(encoding="utf-8")
    initials = url_handlers._extract_xhamster_initials(watch_html)
    sources = initials["xplayerSettings"]["sources"]

    # Plaintext passes through unchanged
    assert url_handlers.decode_xhamster_url("https://example.com/plain.mp4") == "https://example.com/plain.mp4"

    # Ciphered fixture URLs decode to valid https URLs
    hls_h264_decoded = url_handlers.decode_xhamster_url(sources["hls"]["h264"]["url"])
    hls_av1_decoded = url_handlers.decode_xhamster_url(sources["hls"]["av1"]["url"])
    std_480_decoded = url_handlers.decode_xhamster_url(sources["standard"]["h264"][0]["url"])
    std_720_decoded = url_handlers.decode_xhamster_url(sources["standard"]["h264"][1]["url"])
    std_1080_decoded = url_handlers.decode_xhamster_url(sources["standard"]["h264"][2]["url"])
    assert hls_h264_decoded.startswith("https://") and ".m3u8" in hls_h264_decoded
    assert hls_av1_decoded.startswith("https://") and ".m3u8" in hls_av1_decoded
    assert std_480_decoded.startswith("https://") and ".mp4" in std_480_decoded
    assert std_720_decoded.startswith("https://") and ".mp4" in std_720_decoded
    assert std_1080_decoded.startswith("https://") and ".m3u8" in std_1080_decoded
    assert hls_h264_decoded != hls_av1_decoded

    async def fake_fetch_factory(html_body: str):
        async def _fake(url: str, site_key: str, validate: Any, **kwargs: Any):
            resp = SimpleNamespace(status_code=200, content=html_body.encode("utf-8"), text=html_body, url=url)
            assert validate(resp) is True
            return resp, "xhamster.com", "ok"
        return _fake

    # 1. hls.h264 wins over hls.av1 and standard.h264
    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=await fake_fetch_factory(watch_html)))
    res1 = await url_handlers.resolve_stream("https://m.xhamster.com/videos/sample-lake-sunrise-xh95Qkj")
    assert res1["m3u8_url"] == hls_h264_decoded
    assert res1["direct_url"] is None
    assert res1["headers"] == {"Referer": "https://xhamster.com/"}
    assert res1["title"] == "Sample Lake Sunrise"

    # 2. hls.av1 wins when hls.h264 is missing
    av1_only = json.loads(json.dumps(initials))
    del av1_only["xplayerSettings"]["sources"]["hls"]["h264"]
    av1_html = f'<script id="initials-script">window.initials = {json.dumps(av1_only)};</script>'
    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=await fake_fetch_factory(av1_html)))
    res2 = await url_handlers.resolve_stream("https://xhamster.com/videos/sample-lake-sunrise-xh95Qkj")
    assert res2["m3u8_url"] == hls_av1_decoded
    assert res2["headers"] == {"Referer": "https://xhamster.com/"}

    # 3. standard.h264 wins when hls is empty, respecting resolution_pref
    std_only = json.loads(json.dumps(initials))
    std_only["xplayerSettings"]["sources"]["hls"] = {}
    std_html = f'<script id="initials-script">window.initials = {json.dumps(std_only)};</script>'
    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=await fake_fetch_factory(std_html)))
    res_best = await url_handlers.resolve_stream("https://xhamster.com/videos/sample-lake-sunrise-xh95Qkj", "best")
    res_480 = await url_handlers.resolve_stream("https://xhamster.com/videos/sample-lake-sunrise-xh95Qkj", "480p")
    assert res_best["direct_url"] == std_720_decoded
    assert res_480["direct_url"] == std_480_decoded

    # 4. noscript fallback when window.initials has no sources
    noscript_html = """
    <html><head><title>Noscript Clip | xHamster</title></head><body>
      <video class="player-container__no-script-video" src="https://video5.xhmediacdn.com/fallback-480p.mp4"></video>
    </body></html>
    """
    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=await fake_fetch_factory(noscript_html)))
    res4 = await url_handlers.resolve_stream("https://xhamster.com/videos/noscript-xh1")
    assert res4["direct_url"] == "https://video5.xhmediacdn.com/fallback-480p.mp4"
    assert res4["title"] == "Noscript Clip"
    assert res4["headers"] == {"Referer": "https://xhamster.com/"}


@pytest.mark.asyncio
async def test_forcedcinema_heavyr_and_leakvids_resolvers(monkeypatch: pytest.MonkeyPatch) -> None:
    # ForcedCinema: skips /pr/ preroll, respects resolution_pref, supports m3u8
    fc_html = (FIXTURES / "forcedcinema_watch.html").read_text(encoding="utf-8")

    async def fake_fc_fetch(url: str, site_key: str, validate: Any, **kwargs: Any):
        resp = SimpleNamespace(status_code=200, content=fc_html.encode("utf-8"), text=fc_html, url=url)
        assert validate(resp) is True
        return resp, "forcedcinema.net", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fc_fetch))
    fc_best = await url_handlers.resolve_stream("https://forcedcinema.net/video/classic-cinema-scene-1977/", "best")
    assert fc_best["title"] == "Classic Cinema Scene (1977)"
    assert fc_best["direct_url"] == "https://vod.forcedcinema.net/classic-cinema-scene-1977.mp4"
    assert "/pr/" not in fc_best["direct_url"]

    fc_480 = await url_handlers.resolve_stream("https://forcedcinema.net/video/classic-cinema-scene-1977/", "480p")
    assert fc_480["direct_url"] == "https://vod.forcedcinema.net/classic-cinema-scene-1977-480p.mp4"

    fc_hls_html = """
    <html><head><title>HLS Clip - ForcedCinema</title></head><body>
      <a itemprop="video" data-item='{"sources":[{"src":"https://vod.forcedcinema.net/pr/ad.mp4","type":"video/mp4"},{"src":"https://vod.forcedcinema.net/hls/stream.m3u8","type":"application/x-mpegurl"}]}'></a>
    </body></html>
    """

    async def fake_fc_hls(url: str, site_key: str, validate: Any, **kwargs: Any):
        resp = SimpleNamespace(status_code=200, content=fc_hls_html.encode("utf-8"), text=fc_hls_html, url=url)
        assert validate(resp) is True
        return resp, "forcedcinema.net", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_fc_hls))
    fc_hls = await url_handlers.resolve_stream("https://forcedcinema.net/video/hls-clip/")
    assert fc_hls["m3u8_url"] == "https://vod.forcedcinema.net/hls/stream.m3u8"
    assert fc_hls["direct_url"] is None

    # Heavy-R direct MP4 extraction
    hr_html = (FIXTURES / "heavyr_watch.html").read_text(encoding="utf-8")

    async def fake_hr_fetch(url: str, site_key: str, validate: Any, **kwargs: Any):
        resp = SimpleNamespace(status_code=200, content=hr_html.encode("utf-8"), text=hr_html, url=url)
        assert validate(resp) is True
        return resp, "www.heavy-r.com", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_hr_fetch))
    hr_res = await url_handlers.resolve_stream("https://www.heavy-r.com/video/454708/Sample_Outdoor_Clip_One/")
    assert hr_res["site_key"] == "heavyr"
    assert hr_res["direct_url"] == "https://a-cdn.heavy-r.com/vid/cd/d1/d6/sample_video.mp4"

    # LeakVids direct MP4 + unsupported iframe embed error
    lv_mp4_html = """
    <html><head><meta property="og:title" content="LeakVids Direct" /></head><body>
      <video><source src="https://cdn.leakvids.me/videos/direct-clip.mp4" type="video/mp4" /></video>
    </body></html>
    """

    async def fake_lv_mp4(url: str, site_key: str, validate: Any, **kwargs: Any):
        resp = SimpleNamespace(status_code=200, content=lv_mp4_html.encode("utf-8"), text=lv_mp4_html, url=url)
        assert validate(resp) is True
        return resp, "leakvids.me", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_lv_mp4))
    lv_res = await url_handlers.resolve_stream("https://leakvids.me/direct-clip/")
    assert lv_res["site_key"] == "leakvids"
    assert lv_res["direct_url"] == "https://cdn.leakvids.me/videos/direct-clip.mp4"

    lv_iframe_html = """
    <html><head><meta property="og:title" content="LeakVids Embed" /></head><body>
      <iframe src="https://thirdparty-embed.example.net/e/abc123"></iframe>
    </body></html>
    """

    async def fake_lv_iframe(url: str, site_key: str, validate: Any, **kwargs: Any):
        resp = SimpleNamespace(status_code=200, content=lv_iframe_html.encode("utf-8"), text=lv_iframe_html, url=url)
        assert validate(resp) is True
        return resp, "leakvids.me", "ok"

    monkeypatch.setattr(url_handlers, "fetch_with_mirrors", AsyncMock(side_effect=fake_lv_iframe))
    with pytest.raises(ValueError, match="thirdparty-embed.example.net"):
        await url_handlers.resolve_stream("https://leakvids.me/embed-clip/")


@pytest.mark.asyncio
async def test_metadata_fetcher_normalization_cookies_and_suffix_stripping(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metadata_fetcher._cache.clear()
    calls: List[Dict[str, Any]] = []

    async def fake_fetch(url: str, site_key: str, validate: Any, **kwargs: Any):
        cookies = kwargs["cookies_factory"]("www.pornhub.com") if kwargs.get("cookies_factory") else {}
        calls.append({"url": url, "site_key": site_key, "cookies": cookies})
        if site_key == "pornhub":
            body = '<html><head><meta property="og:title" content="PH Meta Title" /><meta property="og:image" content="https://ph.test/1.jpg" /></head><body>' + ("x" * 1200) + "</body></html>"
        elif site_key == "forcedcinema":
            body = '<html><head><meta property="og:title" content="Cinema Title - ForcedCinema" /></head><body>' + ("x" * 1200) + "</body></html>"
        else:
            body = '<html><head><meta property="og:title" content="Hamster Title | xHamster" /></head><body>' + ("x" * 1200) + "</body></html>"
        resp = SimpleNamespace(status_code=200, content=body.encode("utf-8"), text=body, url=url)
        assert validate(resp) is True
        return resp, "host", "ok"

    monkeypatch.setattr(metadata_fetcher, "fetch_with_mirrors", AsyncMock(side_effect=fake_fetch))

    ph_meta = await metadata_fetcher.fetch_metadata("https://m.pornhub.com/view_video.php?viewkey=meta1")
    assert ph_meta["title"] == "PH Meta Title"
    assert calls[0]["url"] == "https://www.pornhub.com/view_video.php?viewkey=meta1"
    assert calls[0]["cookies"] == {"accessAgeDisclaimerPH": "1"}

    fc_meta = await metadata_fetcher.fetch_metadata("https://forcedcinema.net/video/meta-clip/")
    assert fc_meta["title"] == "Cinema Title"

    xh_meta = await metadata_fetcher.fetch_metadata("https://m.xhamster.com/videos/meta-clip-xh1")
    assert xh_meta["title"] == "Hamster Title"
    assert calls[2]["url"] == "https://xhamster.com/videos/meta-clip-xh1"


@pytest.mark.asyncio
async def test_mirror_priority_and_probe_site_timeout_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Verify _active_hosts and persisted active_host are tried before orig when orig in mirrors
    crawler_utils._active_hosts["pornhub"] = "www.pornhub.org"
    store = RuntimeConfigStore()
    store.update(
        proxy=None,
        site_sessions=[
            {
                "site_key": "xhamster",
                "active_host": "xhamster.desi",
                "cf_clearance": "tok",
                "user_agent": "UA",
                "cookies_json": "{}",
            }
        ],
    )
    monkeypatch.setattr(crawler_utils, "runtime_config", store)

    ph_order: List[str] = []

    async def fake_ph_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
        host = target_url.split("://", 1)[1].split("/", 1)[0]
        ph_order.append(host)
        return SimpleNamespace(status_code=200, headers={}, content=b"ok", text="ok", url=target_url)

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_ph_get))
    _, ph_host, ph_reason = await crawler_utils.fetch_with_mirrors(
        "https://www.pornhub.com/video", "pornhub", lambda _r: True
    )
    assert ph_reason == "ok"
    assert ph_host == "www.pornhub.org"
    assert ph_order == ["www.pornhub.org"]

    xh_order: List[str] = []
    crawler_utils._active_hosts.pop("xhamster", None)

    async def fake_xh_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
        host = target_url.split("://", 1)[1].split("/", 1)[0]
        xh_order.append(host)
        return SimpleNamespace(status_code=200, headers={}, content=b"ok", text="ok", url=target_url)

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_xh_get))
    _, xh_host, xh_reason = await crawler_utils.fetch_with_mirrors(
        "https://xhamster.com/", "xhamster", lambda _r: True
    )
    assert xh_reason == "ok"
    assert xh_host == "xhamster.desi"
    assert xh_order == ["xhamster.desi"]

    # 2. probe_site rotates past a slow/timing-out primary host using fetch_overrides_context
    crawler_utils._active_hosts.pop("pornhub", None)
    valid_ph_html = (FIXTURES / "pornhub_list.html").read_text(encoding="utf-8")
    probe_attempts: List[Dict[str, Any]] = []

    async def fake_probe_get(target_url: str, **kwargs: Any) -> SimpleNamespace:
        host = target_url.split("://", 1)[1].split("/", 1)[0]
        probe_attempts.append({"host": host, "timeout": kwargs.get("timeout")})
        if host == "www.pornhub.com":
            raise asyncio.TimeoutError("simulated primary timeout")
        return SimpleNamespace(
            status_code=200,
            headers={},
            content=valid_ph_html.encode("utf-8"),
            text=valid_ph_html,
            url=target_url,
        )

    monkeypatch.setattr(crawler_utils.interactive_pool, "get", AsyncMock(side_effect=fake_probe_get))
    t0 = time.monotonic()
    probe_res = await registry.probe_site("pornhub", timeout=7.0)
    elapsed = time.monotonic() - t0
    assert elapsed < 3.0
    assert probe_res["available"] is True
    assert probe_res["status"] == "ok"
    # fetch_overrides_context capped timeout=3.0 and max_retries_per_host=1 (single attempt on .com)
    assert probe_attempts == [
        {"host": "www.pornhub.com", "timeout": 3.0},
        {"host": "www.pornhub.org", "timeout": 3.0},
    ]
