import asyncio
import hmac
import json
import os
import subprocess
import sys
import threading
import time
from typing import Any, Dict, Set
from urllib.parse import urlsplit

import certifi
from aiohttp import WSMsgType, web
from curl_cffi.requests import AsyncSession

from cpu_pool import shutdown_cpu_pool
from downloader.manager import DownloadManager
from preview_proxy import preview_proxy
from http_pools import (
    DEFAULT_USER_AGENT,
    bulk_pool,
    host_limiter,
    interactive_pool,
    referer_for_site,
    runtime_config,
    set_vpn_error_callback,
    site_request_context,
)
import coomer_service
import erome_service
from sites import indiansexstories3_albums
from sites.crawler_utils import (
    CfChallengeRequiredError,
    GeoBlockedError,
    MirrorsBlockedError,
    site_key_from_url,
)
from sites.metadata_fetcher import fetch_metadata
from sites.registry import SITE_META, browse_site, get_categories, probe_site, search_site
from sites.suggested_fetcher import fetch_suggested

if sys.platform == "win32":
    asyncio.set_event_loop_policy(asyncio.WindowsSelectorEventLoopPolicy())

AUTH_TOKEN = os.environ.get("FETCHJAV_AUTH_TOKEN", "")

_subproc_lock = threading.Lock()
_active_subprocesses: Set[subprocess.Popen[Any]] = set()


def register_subprocess(proc: subprocess.Popen[Any]) -> None:
    with _subproc_lock:
        _active_subprocesses.add(proc)


def unregister_subprocess(proc: subprocess.Popen[Any]) -> None:
    with _subproc_lock:
        _active_subprocesses.discard(proc)


download_manager = DownloadManager(register_subprocess, unregister_subprocess)


def _terminate_active_subprocesses() -> None:
    with _subproc_lock:
        procs = list(_active_subprocesses)
    for proc in procs:
        try:
            proc.terminate()
        except Exception:
            pass
    for proc in procs:
        try:
            proc.wait(timeout=0.2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


def _stdin_eof_watchdog() -> None:
    """Exit immediately if Electron Main closes stdin (including SIGKILL)."""
    try:
        while True:
            chunk = sys.stdin.buffer.read(1)
            if not chunk:
                break
    except Exception:
        pass
    _terminate_active_subprocesses()
    shutdown_cpu_pool()
    os._exit(0)


def _is_authorized(request: web.Request) -> bool:
    if not AUTH_TOKEN:
        return False
    auth_header = request.headers.get("Authorization", "")
    if not auth_header.startswith("Bearer "):
        return False
    token = auth_header[7:]
    return hmac.compare_digest(token, AUTH_TOKEN)


_VPN_PROBES = (
    ("https://captive.apple.com/", lambda status, text: 200 <= status < 300 and "success" in text.lower()),
    ("http://connectivitycheck.gstatic.com/generate_204", lambda status, _text: 200 <= status < 300),
    ("http://detectportal.firefox.com/success.txt", lambda status, text: 200 <= status < 300 and text.strip().lower() == "success"),
)


async def _probe_vpn_proxy(proxy_url: str, timeout: float = 6.0) -> Dict[str, Any]:
    """Verify a candidate VPN proxy URL via curl_cffi using Section 2.7 connectivity checks."""
    parsed = urlsplit(proxy_url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return {"ok": False, "error": "Invalid proxyUrl"}

    proxy_label = f"{parsed.scheme}://{parsed.hostname}:{parsed.port or (443 if parsed.scheme == 'https' else 80)}"
    proxies = {"http": proxy_url, "https": proxy_url}
    session = AsyncSession(
        impersonate="chrome",
        verify=certifi.where(),
        trust_env=False,
        timeout=timeout,
        max_clients=4,
    )
    last_status = 0
    last_error = ""
    try:
        for probe_url, validator in _VPN_PROBES:
            started = time.monotonic()
            try:
                resp = await session.get(probe_url, proxies=proxies, timeout=timeout)
                status = int(getattr(resp, "status_code", 0))
                text = str(getattr(resp, "text", "") or "")
                last_status = status
                if status == 407:
                    print(
                        f"[vpn] probe {proxy_label} -> {probe_url} returned HTTP 407",
                        file=sys.stderr,
                        flush=True,
                    )
                    return {
                        "ok": False,
                        "status": 407,
                        "probe": probe_url,
                        "error": "Proxy authentication failed (HTTP 407)",
                    }
                if validator(status, text):
                    return {
                        "ok": True,
                        "probe": probe_url,
                        "status": status,
                        "latencyMs": int((time.monotonic() - started) * 1000),
                    }
                last_error = f"Probe {probe_url} returned HTTP {status}"
                print(
                    f"[vpn] probe {proxy_label} unexpected response: {last_error}",
                    file=sys.stderr,
                    flush=True,
                )
            except Exception as exc:
                last_error = f"Probe {probe_url} failed: {exc}"
                print(
                    f"[vpn] probe {proxy_label} error: {last_error}",
                    file=sys.stderr,
                    flush=True,
                )
        return {
            "ok": False,
            "status": last_status,
            "error": last_error or "All VPN connectivity probes failed",
        }
    finally:
        try:
            await session.close()
        except Exception:
            pass


async def _handle_ws_command(ws: web.WebSocketResponse, payload: Dict[str, Any]) -> None:
    cmd_id = str(payload.get("id") or "")
    cmd = str(payload.get("cmd") or "")

    async def _send_ok(data: Any) -> None:
        if not ws.closed:
            await ws.send_json({"type": "response", "id": cmd_id, "ok": True, "data": data})

    async def _send_err(error_code: str, message: str, host: str = "") -> None:
        if not ws.closed:
            res: Dict[str, Any] = {
                "type": "response",
                "id": cmd_id,
                "ok": False,
                "error_code": error_code,
                "message": message,
            }
            if host:
                res["host"] = host
            await ws.send_json(res)

    try:
        if cmd == "sync_config":
            prev_proxy = dict(runtime_config.proxy)
            prev_vpn_enabled = bool(runtime_config.vpn.get("enabled"))
            prev_vpn_url = str(runtime_config.vpn.get("proxy_url") or "")
            prev_vpn_sites = sorted(runtime_config.vpn.get("sites") or ())
            runtime_config.update(
                payload.get("proxy"),
                payload.get("site_sessions"),
                payload.get("vpn"),
            )
            if runtime_config.proxy != prev_proxy:
                await interactive_pool.reset_direct()
                await bulk_pool.reset_direct()
            cur_vpn_enabled = bool(runtime_config.vpn.get("enabled"))
            cur_vpn_url = str(runtime_config.vpn.get("proxy_url") or "")
            cur_vpn_sites = sorted(runtime_config.vpn.get("sites") or ())
            if cur_vpn_url != prev_vpn_url:
                await interactive_pool.reset_vpn()
                await bulk_pool.reset_vpn()
            if (
                cur_vpn_enabled != prev_vpn_enabled
                or cur_vpn_url != prev_vpn_url
                or cur_vpn_sites != prev_vpn_sites
            ):
                parsed_vpn = urlsplit(cur_vpn_url) if cur_vpn_url else None
                vpn_host = (
                    f"{parsed_vpn.scheme}://{parsed_vpn.hostname}:{parsed_vpn.port}"
                    if parsed_vpn and parsed_vpn.hostname
                    else "none"
                )
                print(
                    f"[vpn] sync_config enabled={cur_vpn_enabled} proxy={vpn_host} sites={cur_vpn_sites}",
                    file=sys.stderr,
                    flush=True,
                )
            await _send_ok(
                {
                    "synced": True,
                    "sessions": len(runtime_config.sessions_by_key),
                    "vpn_enabled": cur_vpn_enabled,
                    "vpn_sites": cur_vpn_sites,
                }
            )
        elif cmd == "ping":
            await _send_ok({"pong": True, "pid": os.getpid()})
        elif cmd == "sites.list":
            await _send_ok({"sites": SITE_META})
        elif cmd == "sites.categories":
            site = str(payload.get("site") or "")
            await _send_ok({"site": site, "categories": get_categories(site)})
        elif cmd == "sites.probe":
            site = str(payload.get("site") or "")
            timeout = float(payload.get("timeout") or 7.0)
            with site_request_context(site):
                data = await probe_site(site, timeout=timeout)
            await _send_ok(data)
        elif cmd == "browse":
            site = str(payload.get("site") or "")
            url = str(payload.get("url") or "")
            page = int(payload.get("page") or 1)
            with site_request_context(site or site_key_from_url(url)):
                data = await browse_site(site, url, page)
            await _send_ok(data)
        elif cmd == "search":
            site = str(payload.get("site") or "")
            query = str(payload.get("query") or "")
            page = int(payload.get("page") or 1)
            with site_request_context(site):
                data = await search_site(site, query, page)
            await _send_ok(data)
        elif cmd == "metadata":
            url = str(payload.get("url") or "")
            with site_request_context(site_key_from_url(url)):
                data = await fetch_metadata(url)
            await _send_ok(data)
        elif cmd == "suggested":
            url = str(payload.get("url") or "")
            force_refresh = bool(payload.get("force_refresh", False))
            with site_request_context(site_key_from_url(url)):
                data = await fetch_suggested(url, force_refresh=force_refresh)
            await _send_ok(data)
        elif cmd == "resolve":
            url = str(payload.get("url") or "")
            pref = str(payload.get("resolution_pref") or "best")
            with site_request_context(site_key_from_url(url)):
                data = await download_manager.resolve_url(url, pref)
            await _send_ok(data)
        elif cmd == "download.start":
            job = payload.get("job") or {}
            page_url = str(job.get("page_url") or "")
            with site_request_context(site_key_from_url(page_url)):
                await download_manager.start_job(job)
            await _send_ok({"started": True, "job_id": job.get("job_id")})
        elif cmd == "download.pause":
            job_id = str(payload.get("job_id") or "")
            await download_manager.pause_job(job_id)
            await _send_ok({"paused": True, "job_id": job_id})
        elif cmd == "download.cancel":
            job_id = str(payload.get("job_id") or "")
            delete_part = bool(payload.get("delete_part", True))
            part_path = str(payload.get("part_path") or "")
            await download_manager.cancel_job(job_id, delete_part=delete_part, part_path=part_path)
            await _send_ok({"cancelled": True, "job_id": job_id})
        elif cmd == "preview.start":
            page_url = str(payload.get("page_url") or "")
            pref = str(payload.get("resolution_pref") or "best")
            prefetch_count = int(payload.get("prefetch_count", 2))
            direct_url = str(payload.get("direct_url") or "")
            referer = str(payload.get("referer") or "")
            site_hint = site_key_from_url(page_url) or site_key_from_url(direct_url)
            with site_request_context(site_hint):
                data = await preview_proxy.start_session(
                    page_url,
                    pref,
                    download_manager.resolve_url,
                    prefetch_count=prefetch_count,
                    direct_url=direct_url,
                    referer=referer,
                )
            await _send_ok(data)
        elif await erome_service.handle_ws_command(cmd, payload, _send_ok):
            pass
        elif await coomer_service.handle_ws_command(cmd, payload, _send_ok):
            pass
        elif cmd == "iss3_albums.browse":
            url = str(payload.get("url") or "")
            page = int(payload.get("page") or 1)
            with site_request_context(indiansexstories3_albums.SITE_KEY):
                data = await indiansexstories3_albums.browse_feed(url, page)
            await _send_ok(data)
        elif cmd == "iss3_albums.search":
            query = str(payload.get("query") or "")
            page = int(payload.get("page") or 1)
            with site_request_context(indiansexstories3_albums.SITE_KEY):
                data = await indiansexstories3_albums.search_albums(query, page)
            await _send_ok(data)
        elif cmd == "iss3_albums.album":
            url = str(payload.get("url") or "")
            with site_request_context(indiansexstories3_albums.SITE_KEY):
                data = await indiansexstories3_albums.fetch_album(url)
            await _send_ok(data)
        elif cmd == "preview.stop":
            token = str(payload.get("token") or "")
            stopped = await preview_proxy.stop_session(token)
            await _send_ok({"stopped": stopped, "token": token})
        elif cmd == "preview.qos":
            token = str(payload.get("token") or "")
            paused = payload.get("paused")
            preview_proxy.set_qos_state(
                token,
                paused=(bool(paused) if paused is not None else None),
            )
            await _send_ok({"ok": True})
        elif cmd == "hanimetv.fetch":
            method = str(payload.get("method") or "GET").upper()
            url = str(payload.get("url") or "").strip()
            host = urlsplit(url).netloc.lower()
            if host not in ("ct.hanime.tv", "auth.hanime.tv"):
                raise KeyError(f"Unsupported hanimetv fetch host: {host}")
            headers = payload.get("headers") if isinstance(payload.get("headers"), dict) else None
            body = payload.get("body")
            with site_request_context("hanimetv"):
                async with host_limiter.acquire(url, site_key="hanimetv"):
                    if method == "POST":
                        resp = await interactive_pool.post(url, data=body, headers=headers, timeout=15.0)
                    else:
                        resp = await interactive_pool.get(url, headers=headers, timeout=15.0)
            resp_headers = {
                str(k).lower(): str(v) for k, v in (getattr(resp, "headers", None) or {}).items()
            }
            await _send_ok({
                "status": int(getattr(resp, "status_code", 0)),
                "headers": resp_headers,
                "body": getattr(resp, "text", "") or "",
            })
        elif cmd == "hanimetv.extract_result":
            download_manager.resolve_hanimetv_result(payload)
            if cmd_id:
                await _send_ok({"ack": True})
        elif cmd == "vpn.probe":
            proxy_url = str(payload.get("proxyUrl") or payload.get("proxy_url") or "").strip()
            timeout = min(max(float(payload.get("timeout") or 6.0), 1.0), 20.0)
            data = await _probe_vpn_proxy(proxy_url, timeout=timeout)
            await _send_ok(data)
        else:
            await _send_err("UNSUPPORTED_URL", f"Unknown command: {cmd}")
    except CfChallengeRequiredError as exc:
        await _send_err("CF_CHALLENGE_REQUIRED", str(exc), host=exc.host)
    except GeoBlockedError as exc:
        await _send_err("GEO_BLOCKED", str(exc), host=exc.host)
    except MirrorsBlockedError as exc:
        await _send_err("MIRRORS_BLOCKED", str(exc), host=exc.host)
    except KeyError as exc:
        await _send_err("UNSUPPORTED_URL", str(exc))
    except Exception as exc:
        await _send_err("NETWORK_ERROR", str(exc))


async def ws_handler(request: web.Request) -> web.StreamResponse:
    if not _is_authorized(request):
        return web.Response(status=401, text="Unauthorized")

    ws = web.WebSocketResponse(heartbeat=30.0)
    await ws.prepare(request)
    download_manager.set_ws(ws)

    async def _emit_vpn_proxy_error(status: int, message: str) -> None:
        await download_manager.emit({
            "type": "vpn.proxy_error",
            "status": status,
            "message": message,
        })

    set_vpn_error_callback(_emit_vpn_proxy_error)

    inflight: Set[asyncio.Task[Any]] = set()
    try:
        async for msg in ws:
            if msg.type == WSMsgType.TEXT:
                try:
                    payload = json.loads(msg.data)
                except json.JSONDecodeError:
                    continue
                if not isinstance(payload, dict):
                    continue
                task = asyncio.create_task(_handle_ws_command(ws, payload))
                inflight.add(task)
                task.add_done_callback(inflight.discard)
            elif msg.type == WSMsgType.ERROR:
                break
    finally:
        set_vpn_error_callback(None)
        await download_manager.clear_ws()
        for t in list(inflight):
            t.cancel()

    return ws


async def internal_thumb_handler(request: web.Request) -> web.StreamResponse:
    """Authenticated streaming thumbnail proxy with Referer injection and abort propagation."""
    if not _is_authorized(request):
        return web.Response(status=401, text="Unauthorized")

    target_url = (request.query.get("url") or "").strip()
    site = (request.query.get("site") or "").strip().lower()
    req_referer = (request.query.get("referer") or "").strip()
    if not target_url or not target_url.startswith(("http://", "https://")):
        return web.Response(status=400, text="Invalid url")

    if not site:
        site = site_key_from_url(target_url)

    referer = req_referer if req_referer.startswith(("http://", "https://")) else referer_for_site(site, target_url)
    host = urlsplit(target_url).netloc
    headers: Dict[str, str] = {
        "User-Agent": DEFAULT_USER_AGENT,
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }
    if referer:
        headers["Referer"] = referer

    cookies = None
    ov = runtime_config.get_cf_override(site, host)
    if ov:
        if ov.get("user_agent"):
            headers["User-Agent"] = ov["user_agent"]
        cookies = ov.get("cookies") or None

    upstream = None
    try:
        with site_request_context(site):
            async with host_limiter.acquire(target_url, site_key=site):
                upstream = await interactive_pool.get(
                    target_url,
                    headers=headers,
                    cookies=cookies,
                    timeout=10.0,
                    stream=True,
                )
                status = getattr(upstream, "status_code", 502)
                if status in (429, 503):
                    host_limiter.record_throttle(target_url, status, site_key=site)
                    return web.Response(status=status, text=f"Upstream HTTP {status}")
                if status >= 400:
                    return web.Response(status=status, text=f"Upstream HTTP {status}")

                content_type = upstream.headers.get("content-type", "image/jpeg")
                resp = web.StreamResponse(
                    status=200,
                    headers={
                        "Content-Type": content_type,
                        "Cache-Control": "no-store",
                    },
                )
                cl = upstream.headers.get("content-length")
                if cl and cl.isdigit():
                    resp.content_length = int(cl)

                await resp.prepare(request)
                async for chunk in upstream.aiter_content(chunk_size=16384):
                    if not chunk:
                        continue
                    await resp.write(chunk)
                await resp.write_eof()
                host_limiter.record_success(target_url, site_key=site)
                return resp
    except (asyncio.CancelledError, ConnectionResetError):
        raise
    except Exception as exc:
        return web.Response(status=502, text=str(exc))
    finally:
        if upstream is not None:
            try:
                await upstream.aclose()
            except Exception:
                pass


async def main() -> None:
    watchdog = threading.Thread(target=_stdin_eof_watchdog, name="stdin-eof-watchdog", daemon=True)
    watchdog.start()

    app = web.Application()
    app.router.add_get("/ws", ws_handler)
    app.router.add_get("/internal/thumb", internal_thumb_handler)
    erome_service.register_routes(app, _is_authorized)
    preview_proxy.register_routes(app)

    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, host="127.0.0.1", port=0)
    await site.start()

    sockets = site._server.sockets if site._server else []  # type: ignore[attr-defined]
    if not sockets:
        raise RuntimeError("Failed to bind sidecar HTTP/WS server")
    port = sockets[0].getsockname()[1]

    print(json.dumps({"ready": True, "port": port, "pid": os.getpid()}), flush=True)

    stop_event = asyncio.Event()
    try:
        await stop_event.wait()
    finally:
        await interactive_pool.close()
        await bulk_pool.close()
        shutdown_cpu_pool()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        _terminate_active_subprocesses()
        shutdown_cpu_pool()
        os._exit(0)
