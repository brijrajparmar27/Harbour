import asyncio
from typing import Any, Awaitable, Callable, Dict
from urllib.parse import urlsplit

from aiohttp import web

from http_pools import (
    DEFAULT_USER_AGENT,
    host_limiter,
    interactive_pool,
    referer_for_site,
    runtime_config,
    site_request_context,
)
from sites import erome
from sites.manifest import canonical_site_key, site_key_from_url

IsAuthorizedFn = Callable[[web.Request], bool]
SendOkFn = Callable[[Any], Awaitable[None]]


def _build_internal_media_handler(is_authorized: IsAuthorizedFn):
    async def internal_media_handler(request: web.Request) -> web.StreamResponse:
        """Authenticated zero-buffer streaming proxy for full-resolution album media."""
        if not is_authorized(request):
            return web.Response(status=401, text="Unauthorized")

        target_url = (request.query.get("url") or "").strip()
        req_referer = (request.query.get("referer") or "").strip()
        req_site = canonical_site_key(request.query.get("site") or "")
        if not target_url or not target_url.startswith(("http://", "https://")):
            return web.Response(status=400, text="Invalid url")

        site = req_site or site_key_from_url(target_url) or "erome"
        referer = (
            req_referer
            if req_referer.startswith(("http://", "https://"))
            else referer_for_site(site, target_url)
        )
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
                        timeout=20.0,
                        stream=True,
                    )
                    status = getattr(upstream, "status_code", 502)
                    if status in (429, 503):
                        host_limiter.record_throttle(target_url, status, site_key=site)
                        return web.Response(status=status, text=f"Upstream HTTP {status}")
                    if status >= 400:
                        return web.Response(status=status, text=f"Upstream HTTP {status}")

                    content_type = erome.infer_mime_type(
                        target_url, upstream.headers.get("content-type", "")
                    )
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
                    async for chunk in upstream.aiter_content(chunk_size=32768):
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

    return internal_media_handler


def register_routes(app: web.Application, is_authorized: IsAuthorizedFn) -> None:
    """Register Erome-specific HTTP proxy routes on the sidecar aiohttp app."""
    app.router.add_get("/internal/media", _build_internal_media_handler(is_authorized))


async def handle_ws_command(
    cmd: str,
    payload: Dict[str, Any],
    send_ok: SendOkFn,
) -> bool:
    """Handle Erome WebSocket commands. Returns True if cmd was handled."""
    if cmd == "erome.album":
        url = str(payload.get("url") or "")
        with site_request_context(erome.SITE_KEY):
            data = await erome.fetch_album(url)
        await send_ok(data)
        return True
    if cmd == "erome.browse":
        url = str(payload.get("url") or "")
        page = int(payload.get("page") or 1)
        with site_request_context(erome.SITE_KEY):
            data = await erome.browse_feed(url, page)
        await send_ok(data)
        return True
    if cmd == "erome.search":
        query = str(payload.get("query") or "")
        page = int(payload.get("page") or 1)
        with site_request_context(erome.SITE_KEY):
            data = await erome.search_albums(query, page)
        await send_ok(data)
        return True
    return False
