from typing import Any, Awaitable, Callable, Dict

from http_pools import site_request_context
from sites import coomer

SendOkFn = Callable[[Any], Awaitable[None]]


async def handle_ws_command(
    cmd: str,
    payload: Dict[str, Any],
    send_ok: SendOkFn,
) -> bool:
    """Handle Coomer WebSocket commands. Returns True if cmd was handled."""
    if cmd == "coomer.creators":
        query = str(payload.get("query") or "")
        service = str(payload.get("service") or "")
        sort = str(payload.get("sort") or "favorited")
        page = int(payload.get("page") or 1)
        limit = int(payload.get("limit") or coomer.CREATORS_PAGE_SIZE)
        with site_request_context(coomer.SITE_KEY):
            data = await coomer.search_creators(
                query=query,
                service=service,
                sort=sort,
                page=page,
                limit=limit,
            )
        await send_ok(data)
        return True

    if cmd == "coomer.posts":
        service = str(payload.get("service") or "").strip()
        user = str(payload.get("user") or "").strip()
        query = str(payload.get("query") or "")
        page = int(payload.get("page") or 1)
        with site_request_context(coomer.SITE_KEY):
            if service and user:
                data = await coomer.fetch_creator_posts(service, user, query=query, page=page)
            else:
                data = await coomer.fetch_recent_posts(query=query, page=page)
        await send_ok(data)
        return True

    if cmd == "coomer.post":
        service = str(payload.get("service") or "")
        user = str(payload.get("user") or "")
        post_id = str(payload.get("post_id") or "")
        with site_request_context(coomer.SITE_KEY):
            data = await coomer.fetch_post_detail(service, user, post_id)
        await send_ok(data)
        return True

    return False
