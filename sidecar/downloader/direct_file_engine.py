import asyncio
import os
import time
from typing import Any, Awaitable, Callable, Dict, Optional, Tuple

from downloader.telemetry import JobTelemetryState, TelemetryHub
from http_pools import DEFAULT_USER_AGENT, bulk_pool, host_limiter
from qos import bulk_qos
from sites.crawler_utils import sanitize_filename

EmitFn = Callable[[Dict[str, Any]], Awaitable[None]]
AlbumRefreshFn = Callable[[str], Awaitable[Dict[str, Any]]]


def resolve_direct_file_paths(dest_dir: str, filename_or_title: str, ext: str = "") -> Tuple[str, str]:
    """Return deterministic (output_path, part_path) for direct_file downloads (preserving extension)."""
    os.makedirs(dest_dir, exist_ok=True)
    raw = str(filename_or_title or "").strip()
    stem, parsed_ext = os.path.splitext(raw)
    final_ext = (ext or parsed_ext or "").lower()
    if final_ext and not final_ext.startswith("."):
        final_ext = "." + final_ext
    safe_stem = sanitize_filename(stem or raw or "file")
    out_path = os.path.join(dest_dir, f"{safe_stem}{final_ext}")
    part_path = f"{out_path}.part"
    return out_path, part_path


class DirectFileDownloadJob:
    """Fast single-GET streaming downloader for images and direct static files.

    - Skips HEAD when the destination file does not yet exist on disk.
    - When the destination file already exists, issues HEAD and skips download
      if abs(local_size - content_length) <= 50.
    """

    def __init__(
        self,
        *,
        job_id: str,
        page_url: str,
        site_key: str,
        resolved_url: str,
        headers: Dict[str, str],
        resolved_at: int,
        output_path: str,
        part_path: str,
        emit_fn: EmitFn,
        telemetry_hub: TelemetryHub,
        album_refresh_fn: Optional[AlbumRefreshFn] = None,
    ) -> None:
        self.job_id = job_id
        self.page_url = page_url
        self.site_key = site_key
        self.resolved_url = resolved_url
        self.headers = dict(headers or {})
        self.resolved_at = resolved_at
        self.output_path = output_path
        self.part_path = part_path
        self.mode = "direct_file"
        self.total_bytes = 0

        self._emit = emit_fn
        self._telemetry_hub = telemetry_hub
        self._album_refresh_fn = album_refresh_fn
        self._paused = False
        self._cancelled = False
        self._delete_part_on_cancel = False
        self._telemetry: Optional[JobTelemetryState] = None

    def request_pause(self) -> None:
        self._paused = True

    def request_cancel(self, delete_part: bool = True) -> None:
        self._cancelled = True
        self._delete_part_on_cancel = delete_part

    def _is_interrupted(self) -> bool:
        return self._paused or self._cancelled

    async def _check_existing_matches(self) -> Optional[int]:
        """Issue HEAD only when output_path already exists; return size if skip-worthy."""
        if not os.path.exists(self.output_path):
            return None
        try:
            local_size = os.path.getsize(self.output_path)
        except OSError:
            return None

        hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
        try:
            async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                resp = await bulk_pool.head(self.resolved_url, headers=hdrs, timeout=15.0)
            status = getattr(resp, "status_code", 0)
            if 200 <= status < 300:
                cl_str = str(resp.headers.get("content-length", "0"))
                cl = int(cl_str) if cl_str.isdigit() else 0
                if cl > 0 and abs(local_size - cl) <= 50:
                    return local_size
        except Exception:
            pass
        return None

    async def _try_refresh_from_album(self) -> bool:
        referer = str(self.headers.get("Referer") or "").strip()
        if not referer:
            return False
        refresh_fn = self._album_refresh_fn
        if refresh_fn is None and self.site_key == "erome":
            from sites.erome import fetch_album
            refresh_fn = fetch_album
        if refresh_fn is None:
            return False
        try:
            album = await refresh_fn(referer)
            target_name = os.path.basename(self.output_path)
            for item in album.get("items") or []:
                if item.get("url") == self.page_url or item.get("filename") == target_name:
                    new_url = str(item.get("url") or "")
                    if new_url:
                        self.resolved_url = new_url
                        self.resolved_at = int(time.time() * 1000)
                        return True
        except Exception:
            pass
        return False

    async def run(self) -> Dict[str, Any]:
        try:
            os.makedirs(os.path.dirname(self.output_path) or ".", exist_ok=True)

            existing_size = await self._check_existing_matches()
            if existing_size is not None:
                await self._emit({
                    "type": "download.resolved",
                    "job_id": self.job_id,
                    "mode": "direct_file",
                    "total_segments": 1,
                    "total_bytes": existing_size,
                    "resolved_url": self.resolved_url,
                    "headers": self.headers,
                    "part_path": self.part_path,
                    "output_path": self.output_path,
                    "resolved_at": self.resolved_at or int(time.time() * 1000),
                })
                await self._emit({
                    "type": "download.checkpoint",
                    "job_id": self.job_id,
                    "commit_seq": 1,
                    "commit_byte_offset": existing_size,
                    "total_bytes": existing_size,
                    "total_segments": 1,
                })
                await self._emit({
                    "type": "download.state",
                    "job_id": self.job_id,
                    "state": "completed",
                    "output_path": self.output_path,
                })
                return {"state": "completed", "output_path": self.output_path, "skipped": True}

            self._telemetry = self._telemetry_hub.register(
                self.job_id, total_segments=1, total_bytes=0
            )
            self._telemetry.percent = -1.0

            await self._emit({
                "type": "download.resolved",
                "job_id": self.job_id,
                "mode": "direct_file",
                "total_segments": 1,
                "total_bytes": 0,
                "resolved_url": self.resolved_url,
                "headers": self.headers,
                "part_path": self.part_path,
                "output_path": self.output_path,
                "resolved_at": self.resolved_at or int(time.time() * 1000),
            })

            downloaded = 0
            for attempt in range(4):
                if self._is_interrupted():
                    break
                hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
                upstream = None
                try:
                    downloaded = 0
                    async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                        upstream = await bulk_pool.get(
                            self.resolved_url,
                            headers=hdrs,
                            timeout=30.0,
                            stream=True,
                        )
                        status = getattr(upstream, "status_code", 0)
                        if status in (429, 503):
                            host_limiter.record_throttle(self.resolved_url, status, site_key=self.site_key)
                            if attempt < 3:
                                await asyncio.sleep(0.5 * (attempt + 1))
                                continue
                            raise RuntimeError(f"HTTP {status} for direct file")
                        if status in (403, 410):
                            refreshed = await self._try_refresh_from_album()
                            if refreshed and attempt < 3:
                                continue
                            raise RuntimeError(f"HTTP {status} for direct file")
                        if status >= 400:
                            raise RuntimeError(f"HTTP {status} for direct file")

                        cl_str = str(upstream.headers.get("content-length", "0"))
                        cl = int(cl_str) if cl_str.isdigit() else 0
                        self.total_bytes = cl
                        self._telemetry.total_bytes = cl
                        self._telemetry.bytes_downloaded = 0
                        if cl > 0:
                            self._telemetry.percent = 0.0

                        with open(self.part_path, "wb") as fh:
                            async for piece in upstream.aiter_content(chunk_size=32768):
                                if self._is_interrupted():
                                    break
                                if not piece:
                                    continue
                                fh.write(piece)
                                downloaded += len(piece)
                                self._telemetry.bytes_downloaded = downloaded
                                self._telemetry.speed.add_bytes(len(piece))
                                if cl > 0:
                                    self._telemetry.percent = min(100.0, (downloaded / cl) * 100.0)
                                await bulk_qos.pace_sequential_bytes(len(piece))

                        if self._is_interrupted():
                            break
                        host_limiter.record_success(self.resolved_url, site_key=self.site_key)
                        break
                except Exception:
                    if attempt == 3 or self._is_interrupted():
                        raise
                    await asyncio.sleep(min(4.0, 0.4 * (2 ** attempt)))
                finally:
                    if upstream is not None:
                        try:
                            await upstream.aclose()
                        except Exception:
                            pass

            if self._cancelled:
                if self._delete_part_on_cancel and os.path.exists(self.part_path):
                    try:
                        os.remove(self.part_path)
                    except OSError:
                        pass
                await self._emit({"type": "download.state", "job_id": self.job_id, "state": "cancelled"})
                return {"state": "cancelled"}

            if self._paused:
                await self._emit({"type": "download.state", "job_id": self.job_id, "state": "paused"})
                return {"state": "paused"}

            os.replace(self.part_path, self.output_path)
            final_size = self.total_bytes or downloaded
            self._telemetry.done_segments = 1
            self._telemetry.percent = 100.0
            await self._emit({
                "type": "download.checkpoint",
                "job_id": self.job_id,
                "commit_seq": 1,
                "commit_byte_offset": final_size,
                "total_bytes": final_size,
                "total_segments": 1,
            })
            await self._emit({
                "type": "download.state",
                "job_id": self.job_id,
                "state": "completed",
                "output_path": self.output_path,
            })
            return {"state": "completed", "output_path": self.output_path, "skipped": False}
        finally:
            self._telemetry_hub.unregister(self.job_id)
