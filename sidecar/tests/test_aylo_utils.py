import sys
from pathlib import Path

import pytest

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from sites.aylo_utils import (
    extract_media_definitions,
    normalize_media_items,
    parse_quality_height,
    resolve_aylo_media,
)


def test_extract_media_definitions_inline_and_escaped() -> None:
    html_inline = """
    <script>
      var flashvars = {
        mediaDefinition: [
          {"defaultQuality": false, "format": "mp4", "quality": "480", "videoUrl": "https://cdn.example.com/480.mp4"},
          {"defaultQuality": true, "format": "mp4", "quality": "720", "videoUrl": "https:\\/\\/cdn.example.com\\/720.mp4"}
        ]
      };
    </script>
    """
    defs = extract_media_definitions(html_inline)
    assert len(defs) == 2
    hls, mp4 = normalize_media_items(defs, base_url="https://www.redtube.net/12345")
    assert hls == []
    assert [m["height"] for m in mp4] == [480, 720]
    assert mp4[1]["url"] == "https://cdn.example.com/720.mp4"


def test_parse_quality_height_variants() -> None:
    assert parse_quality_height("1080p") == 1080
    assert parse_quality_height(720) == 720
    assert parse_quality_height("4K") == 2160
    assert parse_quality_height("2k") == 1440
    assert parse_quality_height("") == 0


@pytest.mark.asyncio
async def test_resolve_aylo_media_follows_secondary_endpoints() -> None:
    html_remote = """
    <script>
      var page_params = {
        mediaDefinition: [
          {"format": "hls", "videoUrl": "\\/media\\/hls?s=abc", "remote": true},
          {"format": "mp4", "videoUrl": "\\/media\\/mp4?s=abc", "remote": true}
        ]
      };
    </script>
    """

    async def fake_fetch(url: str, headers: dict):
        assert headers["Referer"] == "https://www.redtube.net/103869401"
        if "/media/hls" in url:
            return [
                {"defaultQuality": True, "format": "hls", "quality": "720", "videoUrl": "https://iv.rdtcdn.com/720/master.m3u8"},
                {"defaultQuality": False, "format": "hls", "quality": "1080", "videoUrl": "https://iv.rdtcdn.com/1080/master.m3u8"},
            ]
        if "/media/mp4" in url:
            return [
                {"defaultQuality": False, "format": "mp4", "quality": "1080", "videoUrl": "https://ev.rdtcdn.com/1080.mp4"},
                {"defaultQuality": True, "format": "mp4", "quality": "720", "videoUrl": "https://ev.rdtcdn.com/720.mp4"},
                {"defaultQuality": False, "format": "mp4", "quality": "480", "videoUrl": "https://ev.rdtcdn.com/480.mp4"},
            ]
        raise AssertionError(f"Unexpected secondary URL: {url}")

    best = await resolve_aylo_media(
        html_remote,
        "https://www.redtube.net/103869401",
        resolution_pref="best",
        fetch_json_fn=fake_fetch,
    )
    assert best["m3u8_url"] == "https://iv.rdtcdn.com/1080/master.m3u8"
    assert best["direct_url"] == "https://ev.rdtcdn.com/1080.mp4"

    p720 = await resolve_aylo_media(
        html_remote,
        "https://www.redtube.net/103869401",
        resolution_pref="720p",
        fetch_json_fn=fake_fetch,
    )
    assert p720["m3u8_url"] == "https://iv.rdtcdn.com/720/master.m3u8"
    assert p720["direct_url"] == "https://ev.rdtcdn.com/720.mp4"
