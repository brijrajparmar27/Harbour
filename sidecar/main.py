import asyncio
import hmac
import json
import os
import subprocess
import sys
import threading
from typing import Any, Dict, Set
from urllib.parse import urlsplit

from aiohttp import WSMsgType, web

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
)
import coomer_service
import erome_service
from sites import indiansexstories3_albums
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    site_key_from_url,
)
from sites.metadata_fetcher import fetch_metadata
from sites.registry import SITE_META, browse_site, get_categories, probe_site, search_site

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
            runtime_config.update(
                payload.get("proxy"),
                payload.get("site_sessions"),
            )
            if runtime_config.proxy != prev_proxy:
                await interactive_pool.reset()
                await bulk_pool.reset()
            await _send_ok(
                {
                    "synced": True,
                    "sessions": len(runtime_config.sessions_by_key),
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
            data = await probe_site(site, timeout=timeout)
            await _send_ok(data)
        elif cmd == "browse":
            site = str(payload.get("site") or "")
            url = str(payload.get("url") or "")
            page = int(payload.get("page") or 1)
            data = await browse_site(site, url, page)
            await _send_ok(data)
        elif cmd == "search":
            site = str(payload.get("site") or "")
            query = str(payload.get("query") or "")
            page = int(payload.get("page") or 1)
            data = await search_site(site, query, page)
            await _send_ok(data)
        elif cmd == "metadata":
            url = str(payload.get("url") or "")
            data = await fetch_metadata(url)
            await _send_ok(data)
        elif cmd == "resolve":
            url = str(payload.get("url") or "")
            pref = str(payload.get("resolution_pref") or "best")
            data = await download_manager.resolve_url(url, pref)
            await _send_ok(data)
        elif cmd == "download.start":
            job = payload.get("job") or {}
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
            data = await indiansexstories3_albums.browse_feed(url, page)
            await _send_ok(data)
        elif cmd == "iss3_albums.search":
            query = str(payload.get("query") or "")
            page = int(payload.get("page") or 1)
            data = await indiansexstories3_albums.search_albums(query, page)
            await _send_ok(data)
        elif cmd == "iss3_albums.album":
            url = str(payload.get("url") or "")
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
        elif cmd == "hanimetv.extract_result":
            download_manager.resolve_hanimetv_result(payload)
            if cmd_id:
                await _send_ok({"ack": True})
        else:
            await _send_err("UNSUPPORTED_URL", f"Unknown command: {cmd}")
    except CfChallengeRequiredError as exc:
        await _send_err("CF_CHALLENGE_REQUIRED", str(exc), host=exc.host)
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
