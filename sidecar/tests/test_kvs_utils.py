import sys
from pathlib import Path

SIDECAR_DIR = Path(__file__).resolve().parent.parent
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from sites.kvs_utils import (
    descramble_kvs_url,
    extract_kt_player_flashvars,
    extract_kvs_list_videos,
    extract_kvs_mp4_sources,
    extract_kvs_sources,
    kvs_get_license_token,
)

FIXTURES = Path(__file__).parent / "fixtures"


def test_kvs_license_token_and_descramble() -> None:
    # Plain URL passthrough
    plain = "https://www.javbangers.com/get_file/6/abcdef0123456789abcdef0123456789/415000/415620/415620.mp4/"
    assert descramble_kvs_url(plain, "$603825119921245") == plain

    # Verify 15-digit and 16-digit license codes produce valid 16-digit tokens and round-trip deterministically
    tok15 = kvs_get_license_token("$603825119921245")
    assert len(tok15) == 16
    assert all(0 <= d <= 9 for d in tok15)

    tok16 = kvs_get_license_token("$1234567890123456")
    assert len(tok16) == 16
    assert all(0 <= d <= 9 for d in tok16)

    # Known KVS scrambling vector: scramble forward, descramble backward with descramble_kvs_url
    license_code = "$603825119921245"
    expected_hash = "0123456789abcdef0123456789abcdef"
    chars = list(expected_hash)
    for idx in range(32):
        swap_pos = (idx + sum(tok15[idx:])) % 32
        chars[idx], chars[swap_pos] = chars[swap_pos], chars[idx]
    scrambled_url = f"function/0/https://cdn.example.com/get_file/1/{''.join(chars)}/100/100_720p.mp4/"

    decoded = descramble_kvs_url(scrambled_url, license_code)
    assert decoded == f"https://cdn.example.com/get_file/1/{expected_hash}/100/100_720p.mp4/"


def test_kvs_extract_flashvars_and_sources() -> None:
    license_code = "$603825119921245"
    tok = kvs_get_license_token(license_code)
    target_hash = "a5f9e58161b9b78d8a97eb9bf8ddb002"
    chars = list(target_hash)
    for idx in range(32):
        swap_pos = (idx + sum(tok[idx:])) % 32
        chars[idx], chars[swap_pos] = chars[swap_pos], chars[idx]

    watch_html = f"""
    <script>
      var flashvars = {{
        video_id: '165467',
        video_title: 'STARS-172 Demo',
        license_code: '{license_code}',
        video_url: 'function/0/https://www.javbangers.com/get_file/6/{"".join(chars)}/165000/165467/165467.mp4/',
        video_url_text: '480p',
        video_alt_url: 'https://www.javbangers.com/get_file/6/c3907c25120cd3fcaa5385ffb94537bc/165000/165467/165467_720p.mp4/',
        video_alt_url_text: '720p',
        video_alt_url2: 'https://cdn.javbangers.com/hls/165467/master.m3u8',
        video_alt_url2_text: '1080p'
      }};
    </script>
    """
    fv = extract_kt_player_flashvars(watch_html)
    assert fv["license_code"] == license_code
    hls_sources, mp4_sources = extract_kvs_sources(watch_html)
    assert len(hls_sources) == 1
    assert hls_sources[0]["url"] == "https://cdn.javbangers.com/hls/165467/master.m3u8"
    assert [m["height"] for m in mp4_sources] == [480, 720]
    assert target_hash in mp4_sources[0]["url"]

    only_mp4 = extract_kvs_mp4_sources(watch_html)
    assert len(only_mp4) == 2


def test_kvs_list_videos_classic_and_javbangers() -> None:
    jb_html = (FIXTURES / "javbangers_list.html").read_bytes()
    cards = extract_kvs_list_videos(
        jb_html,
        site_name="JavBangers",
        base_url="https://www.javbangers.com",
        extract_code=True,
        skip_private=True,
    )
    assert len(cards) == 2
    assert cards[0]["url"] == "https://www.javbangers.com/video/415620/stars-172-obedient-spa-trip"
    assert cards[0]["code"] == "STARS-172"
    assert cards[0]["duration"] == "240:22"
    assert cards[0]["views"] == "19 views"
    assert cards[0]["date"] == "57 minutes ago"
    assert cards[1]["url"] == "https://www.javbangers.com/video/165467/ssni-001-sample-title"
    assert cards[1]["code"] == "SSNI-001"
    assert cards[1]["thumbnail"] == "https://www.javbangers.com/contents/videos_screenshots/165000/165467/300x168/1.jpg"

    classic_html = """
    <div id="list_videos_common_videos_list">
      <div class="item">
        <a href="/videos/99/midv-123-demo/" title="MIDV-123 Demo">
          <img data-src="https://img.example.com/99.jpg" />
        </a>
        <div class="detail"><h6><a href="/videos/99/midv-123-demo/">MIDV-123 Demo</a></h6></div>
        <span class="duration">18:45</span>
      </div>
    </div>
    """
    classic_cards = extract_kvs_list_videos(
        classic_html,
        site_name="ClassicKVS",
        base_url="https://example.com",
        extract_code=True,
    )
    assert len(classic_cards) == 1
    assert classic_cards[0]["code"] == "MIDV-123"
    assert classic_cards[0]["duration"] == "18:45"
