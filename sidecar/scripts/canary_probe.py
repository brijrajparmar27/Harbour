#!/usr/bin/env python3
"""Live canary probe across registered Harbour sites.

Usage:
    .venv/bin/python sidecar/scripts/canary_probe.py --all
    .venv/bin/python sidecar/scripts/canary_probe.py --site redtube --site coomer
"""

import argparse
import asyncio
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, List, Optional

SIDECAR_DIR = Path(__file__).resolve().parents[1]
if str(SIDECAR_DIR) not in sys.path:
    sys.path.insert(0, str(SIDECAR_DIR))

from http_pools import DEFAULT_USER_AGENT, bulk_pool, interactive_pool  # noqa: E402
from sites import coomer, erome, indiansexstories3_albums, registry, url_handlers  # noqa: E402
from sites.crawler_utils import CfChallengeRequiredError, MirrorsBlockedError  # noqa: E402
from sites.manifest import SITE_MANIFESTS, SiteManifest, canonical_site_key, get_manifest  # noqa: E402

SEARCH_QUERIES: Dict[str, str] = {
    "jable": "fc2",
    "missav": "tokyo",
    "supjav": "tokyo",
    "pigav": "fc2",
    "javbangers": "stars",
    "hanime1": "3d",
    "hanimetv": "3d",
    "hentaimama": "otome",
    "tnaflix": "asian",
    "redtube": "asian",
    "youporn": "asian",
    "eporner": "asian",
    "spankbang": "asian",
}


@dataclass
class ProbeOutcome:
    site: str
    kind: str
    status: str  # PASS | WARN | SKIP | FAIL
    latency_ms: int
    details: str


async def _probe_stream_url(url: str, headers: Dict[str, str], timeout: float) -> str:
    req_headers = {"User-Agent": DEFAULT_USER_AGENT, **headers, "Range": "bytes=0-0"}
    resp = await interactive_pool.get(url, headers=req_headers, timeout=timeout, stream=True)
    try:
        status = getattr(resp, "status_code", 0)
        if status in (200, 206):
            return f"HTTP {status}"
        if status in (405, 416, 501):
            head_headers = {"User-Agent": DEFAULT_USER_AGENT, **headers}
            head_resp = await bulk_pool.head(url, headers=head_headers, timeout=timeout)
            h_status = getattr(head_resp, "status_code", 0)
            if 200 <= h_status < 400:
                return f"HEAD HTTP {h_status}"
            raise RuntimeError(f"Stream probe returned HTTP {status} / HEAD {h_status}")
        raise RuntimeError(f"Stream probe returned HTTP {status}")
    finally:
        aclose = getattr(resp, "aclose", None)
        if callable(aclose):
            try:
                await aclose()
            except Exception:
                pass


async def probe_video_site(manifest: SiteManifest, timeout: float) -> ProbeOutcome:
    key = manifest.key
    t0 = time.monotonic()

    if key == "hanimetv":
        try:
            browse_res = await asyncio.wait_for(registry.browse_site(key, "", 1), timeout=timeout)
            count = len(browse_res.get("items") or [])
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="SKIP",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details=f"Browse ok ({count} items); stream resolve requires Electron JS VM worker",
            )
        except Exception as exc:
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="SKIP",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details=f"Requires Electron JS VM worker ({exc})",
            )

    try:
        browse_res = await asyncio.wait_for(registry.browse_site(key, "", 1), timeout=timeout)
        cards = browse_res.get("items") or []
        if not cards:
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="browse(page=1) returned 0 VideoCards",
            )

        first = cards[0]
        if not first.get("url") or not first.get("title") or not first.get("thumbnail"):
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="VideoCard missing required url/title/thumbnail",
            )
        if not isinstance(first.get("duration"), str):
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details=f"VideoCard duration is {type(first.get('duration')).__name__}, expected str",
            )

        q = SEARCH_QUERIES.get(key, "asian")
        search_res = await asyncio.wait_for(registry.search_site(key, q, 1), timeout=timeout)
        search_count = len(search_res.get("items") or [])

        resolved = await asyncio.wait_for(
            url_handlers.resolve_stream(first["url"], "best"), timeout=timeout
        )
        stream_url = str(resolved.get("m3u8_url") or resolved.get("direct_url") or "")
        if not stream_url:
            return ProbeOutcome(
                site=key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="resolve_stream() returned empty stream URL",
            )

        probe_note = await _probe_stream_url(
            stream_url, dict(resolved.get("headers") or {}), timeout=timeout
        )
        return ProbeOutcome(
            site=key,
            kind=manifest.kind,
            status="PASS",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"browse={len(cards)}, search({q})={search_count}, stream={probe_note}",
        )
    except CfChallengeRequiredError as exc:
        return ProbeOutcome(
            site=key,
            kind=manifest.kind,
            status="WARN",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"CF_CHALLENGE_REQUIRED ({exc.host})",
        )
    except MirrorsBlockedError as exc:
        return ProbeOutcome(
            site=key,
            kind=manifest.kind,
            status="FAIL",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"MIRRORS_BLOCKED ({exc})",
        )
    except Exception as exc:
        return ProbeOutcome(
            site=key,
            kind=manifest.kind,
            status="FAIL",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"{type(exc).__name__}: {exc}",
        )


async def _probe_gallery_album_site(
    manifest: SiteManifest,
    browse_fn: Callable[[str, int], Awaitable[Dict[str, Any]]],
    fetch_album_fn: Callable[[str], Awaitable[Dict[str, Any]]],
    timeout: float,
) -> ProbeOutcome:
    t0 = time.monotonic()
    try:
        feed = await asyncio.wait_for(browse_fn("", 1), timeout=timeout)
        albums = feed.get("items") or []
        if not albums:
            return ProbeOutcome(
                site=manifest.key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="browse_feed(page=1) returned 0 albums",
            )
        detail = await asyncio.wait_for(fetch_album_fn(albums[0]["url"]), timeout=timeout)
        items = detail.get("items") or []
        if not items:
            return ProbeOutcome(
                site=manifest.key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="fetch_album() returned 0 items",
            )
        probe_note = await _probe_stream_url(
            items[0]["url"], {"Referer": items[0].get("referer") or detail["url"]}, timeout=timeout
        )
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="PASS",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"albums={len(albums)}, items={len(items)}, media={probe_note}",
        )
    except CfChallengeRequiredError as exc:
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="WARN",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"CF_CHALLENGE_REQUIRED ({exc.host})",
        )
    except MirrorsBlockedError as exc:
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="FAIL",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"MIRRORS_BLOCKED ({exc})",
        )
    except Exception as exc:
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="FAIL",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"{type(exc).__name__}: {exc}",
        )


async def probe_erome(manifest: SiteManifest, timeout: float) -> ProbeOutcome:
    return await _probe_gallery_album_site(
        manifest, erome.browse_feed, erome.fetch_album, timeout
    )


async def probe_iss3_albums(manifest: SiteManifest, timeout: float) -> ProbeOutcome:
    return await _probe_gallery_album_site(
        manifest,
        indiansexstories3_albums.browse_feed,
        indiansexstories3_albums.fetch_album,
        timeout,
    )


async def probe_coomer(manifest: SiteManifest, timeout: float) -> ProbeOutcome:
    t0 = time.monotonic()
    try:
        posts_res = await asyncio.wait_for(coomer.fetch_recent_posts(page=1), timeout=timeout)
        posts = posts_res.get("items") or []
        if not posts:
            return ProbeOutcome(
                site=manifest.key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="fetch_recent_posts(page=1) returned 0 posts",
            )

        chosen = next((p for p in posts if p.get("attachment_count", 0) > 0), posts[0])
        detail = await asyncio.wait_for(
            coomer.fetch_post_detail(chosen["service"], chosen["user"], chosen["id"]),
            timeout=timeout,
        )
        items = detail.get("items") or []
        if not items:
            return ProbeOutcome(
                site=manifest.key,
                kind=manifest.kind,
                status="FAIL",
                latency_ms=int((time.monotonic() - t0) * 1000),
                details="fetch_post_detail() returned 0 native items",
            )

        media_item = items[0]
        probe_note = await _probe_stream_url(
            media_item["url"],
            {"Referer": media_item.get("referer") or detail["url"]},
            timeout=timeout,
        )
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="PASS",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"posts={len(posts)}, post_items={len(items)}, media={probe_note}",
        )
    except CfChallengeRequiredError as exc:
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="WARN",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"CF_CHALLENGE_REQUIRED ({exc.host})",
        )
    except Exception as exc:
        return ProbeOutcome(
            site=manifest.key,
            kind=manifest.kind,
            status="FAIL",
            latency_ms=int((time.monotonic() - t0) * 1000),
            details=f"{type(exc).__name__}: {exc}",
        )


async def run_probes(manifests: List[SiteManifest], timeout: float) -> List[ProbeOutcome]:
    sem = asyncio.Semaphore(4)

    async def _run_one(m: SiteManifest) -> ProbeOutcome:
        async with sem:
            site_deadline = max(timeout * 2.5, timeout + 5.0)
            try:
                if m.kind == "album":
                    if m.key == "erome":
                        return await asyncio.wait_for(probe_erome(m, timeout), timeout=site_deadline)
                    if m.key == "coomer":
                        return await asyncio.wait_for(probe_coomer(m, timeout), timeout=site_deadline)
                    if m.key == "indiansexstories3_albums":
                        return await asyncio.wait_for(probe_iss3_albums(m, timeout), timeout=site_deadline)
                    return ProbeOutcome(m.key, m.kind, "SKIP", 0, "No album canary handler")
                return await asyncio.wait_for(probe_video_site(m, timeout), timeout=site_deadline)
            except asyncio.TimeoutError:
                return ProbeOutcome(
                    site=m.key,
                    kind=m.kind,
                    status="FAIL",
                    latency_ms=int(site_deadline * 1000),
                    details=f"Site probe exceeded {site_deadline:.0f}s overall deadline",
                )

    try:
        return list(await asyncio.gather(*(_run_one(m) for m in manifests)))
    finally:
        await erome._erome_html_pool.close()
        await interactive_pool.close()
        await bulk_pool.close()


def print_summary(outcomes: List[ProbeOutcome]) -> None:
    site_w = max(8, *(len(o.site) for o in outcomes))
    kind_w = max(6, *(len(o.kind) for o in outcomes))
    stat_w = max(6, *(len(o.status) for o in outcomes))
    header = f"{'SITE':<{site_w}}  {'KIND':<{kind_w}}  {'STATUS':<{stat_w}}  {'MS':>6}  DETAILS"
    print(header)
    print("-" * len(header))
    for o in outcomes:
        print(f"{o.site:<{site_w}}  {o.kind:<{kind_w}}  {o.status:<{stat_w}}  {o.latency_ms:>6}  {o.details}")


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Live canary probe for Harbour sites")
    parser.add_argument(
        "--site",
        action="append",
        default=[],
        help="Site key to probe (repeatable, e.g. --site redtube --site coomer)",
    )
    parser.add_argument("--all", action="store_true", help="Probe all registered sites")
    parser.add_argument("--timeout", type=float, default=15.0, help="Per-step timeout in seconds")
    args = parser.parse_args(argv)

    if args.all:
        targets = list(SITE_MANIFESTS)
    elif args.site:
        targets = []
        for raw in args.site:
            for part in raw.split(","):
                key = canonical_site_key(part)
                m = get_manifest(key)
                if m is None:
                    print(f"Unknown site key: {part}", file=sys.stderr)
                    return 2
                if m not in targets:
                    targets.append(m)
    else:
        parser.print_help()
        return 2

    outcomes = asyncio.run(run_probes(targets, timeout=args.timeout))
    print_summary(outcomes)
    has_fail = any(o.status == "FAIL" for o in outcomes)
    return 1 if has_fail else 0


if __name__ == "__main__":
    raise SystemExit(main())
