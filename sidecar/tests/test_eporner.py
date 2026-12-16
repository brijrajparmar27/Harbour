import json
import sys
from pathlib import Path

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from sites import eporner, url_handlers

FIXTURES = Path(__file__).parent / "fixtures"


def test_eporner_base36_hash_derivation() -> None:
    # Verified live against www.eporner.com/xhr/video/MLzSE1mYmkS
    assert url_handlers.eporner_derive_hash("13d2999328f695af2f6f2ec280ac2f1d") == "5i03v7bd64kvd5t39ezp9vz1"
    assert url_handlers.eporner_derive_hash("00000000000000010000000a00000024") == "01a10"
    assert url_handlers.eporner_derive_hash("invalid") == ""
    assert url_handlers.eporner_derive_hash("") == ""


def test_eporner_search_json_normalization_and_duration_string() -> None:
    payload = json.loads((FIXTURES / "eporner_search.json").read_text(encoding="utf-8"))
    cards = eporner.parse_eporner_json(payload)
    assert len(cards) == 2

    c0 = cards[0]
    assert c0["url"] == "https://www.eporner.com/video-MLzSE1mYmkS/sample-asian-studio-scene/"
    assert c0["site_name"] == "Eporner"
    assert c0["code"] == "EP-MLzSE1mYmkS"
    assert c0["title"] == "Sample Asian Studio Scene"
    assert c0["duration"] == "12:50"
    assert isinstance(c0["duration"], str)
    assert c0["views"] == "2348658"
    assert c0["tags"] == ["Asian", "HD", "Studio", "Sample"]

    c1 = cards[1]
    assert c1["url"] == "https://www.eporner.com/video-AbC123xYz99/long-feature-demo/"
    assert c1["duration"] == "1:01:05"
    assert isinstance(c1["duration"], str)
    assert c1["thumbnail"] == "https://static-ca-cdn.eporner.com/thumbs/demo/1_360.jpg"

    assert eporner.format_duration(0, "9:01") == "09:01"
    assert eporner.format_duration(65) == "01:05"
    assert eporner.format_duration(0, "") == ""

    p2 = eporner.page_url(eporner.CATEGORIES[0]["url"], 3)
    assert "page=3" in p2
    assert "order=top-weekly" in p2
    assert "format=json" in p2

    su = eporner.search_url("asian studio")
    assert "/api/v2/video/search/" in su
    assert "query=asian+studio" in su


def test_eporner_xhr_source_parsing() -> None:
    xhr_payload = json.loads((FIXTURES / "eporner_xhr.json").read_text(encoding="utf-8"))
    hls_url, mp4_sources = url_handlers.parse_eporner_xhr_sources(xhr_payload)
    assert hls_url == "https://dash-s3-c50-fr-cdn.eporner.com/hls/v1/18927046-,480p,720p,1080p,.mp4.urlset/master.m3u8?hash=abc"
    assert [m["height"] for m in mp4_sources] == [1080, 720, 480]
