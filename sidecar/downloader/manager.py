import asyncio
import errno
import os
import subprocess
import time
import uuid
from typing import Any, Callable, Dict, List, Optional, Union

from downloader.direct_file_engine import DirectFileDownloadJob, resolve_direct_file_paths
from downloader.hls_engine import HlsDownloadJob
from downloader.mp4_engine import Mp4DownloadJob
from downloader.telemetry import TelemetryHub
from http_pools import site_request_context
from sites.crawler_utils import (
    CfChallengeRequiredError,
    MirrorsBlockedError,
    resolve_unique_output_paths,
    site_key_from_url,
)
from sites.manifest import get_manifest
from sites.url_handlers import resolve_stream

ActiveJob = Union[HlsDownloadJob, Mp4DownloadJob, DirectFileDownloadJob]


class DownloadManager:
    """Stateless sidecar download executor & HanimeTV WS bridge."""

    def __init__(
        self,
        register_subproc: Callable[[subprocess.Popen[Any]], None],
        unregister_subproc: Callable[[subprocess.Popen[Any]], None],
    ) -> None:
        self._register_subproc = register_subproc
        self._unregister_subproc = unregister_subproc
        self._ws: Any = None
        self._ws_lock = asyncio.Lock()
        self._jobs: Dict[str, ActiveJob] = {}
        self._tasks: Dict[str, asyncio.Task[Any]] = {}
        self._hanime_pending: Dict[str, asyncio.Future[List[Dict[str, Any]]]] = {}
        self.telemetry = TelemetryHub(self.emit)

    def set_ws(self, ws: Any) -> None:
        self._ws = ws
        if ws is not None:
            self.telemetry.start()

    async def clear_ws(self) -> None:
        self._ws = None
        await self.telemetry.stop()
        for job in list(self._jobs.values()):
            job.request_pause()

    async def emit(self, payload: Dict[str, Any]) -> None:
        ws = self._ws
        if ws is None or ws.closed:
            return
        async with self._ws_lock:
            if ws is not None and not ws.closed:
                await ws.send_json(payload)

    async def request_hanimetv_sources(self, slug: str) -> List[Dict[str, Any]]:
        if self._ws is None or self._ws.closed:
            raise RuntimeError("WebSocket unavailable for hanimetv.extract_request")
        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[List[Dict[str, Any]]] = loop.create_future()
        self._hanime_pending[req_id] = fut
        try:
            await self.emit({
                "type": "hanimetv.extract_request",
                "req_id": req_id,
                "slug": slug,
            })
            return await asyncio.wait_for(fut, timeout=25.0)
        finally:
            self._hanime_pending.pop(req_id, None)

    def resolve_hanimetv_result(self, payload: Dict[str, Any]) -> None:
        req_id = str(payload.get("req_id") or "")
        fut = self._hanime_pending.get(req_id)
        if fut is None or fut.done():
            return
        if payload.get("ok"):
            fut.set_result(list(payload.get("sources") or []))
        else:
            fut.set_exception(RuntimeError(str(payload.get("error") or "HanimeTV extract failed")))

    async def resolve_url(self, url: str, resolution_pref: str = "best") -> Dict[str, Any]:
        with site_request_context(site_key_from_url(url)):
            return await resolve_stream(
                url,
                resolution_pref=resolution_pref,
                hanimetv_requester=self.request_hanimetv_sources,
            )

    async def start_job(self, spec: Dict[str, Any]) -> None:
        job_id = str(spec["job_id"])
        if job_id in self._tasks and not self._tasks[job_id].done():
            return

        task = asyncio.create_task(self._run_job(spec), name=f"dl-job-{job_id}")
        self._tasks[job_id] = task

        def _cleanup(_t: asyncio.Task[Any]) -> None:
            self._tasks.pop(job_id, None)
            self._jobs.pop(job_id, None)

        task.add_done_callback(_cleanup)

    async def pause_job(self, job_id: str) -> None:
        job = self._jobs.get(job_id)
        if job is not None:
            job.request_pause()
        else:
            await self.emit({"type": "download.state", "job_id": job_id, "state": "paused"})

    async def cancel_job(self, job_id: str, delete_part: bool = True, part_path: str = "") -> None:
        job = self._jobs.get(job_id)
        if job is not None:
            job.request_cancel(delete_part=delete_part)
        else:
            if delete_part and part_path and os.path.exists(part_path):
                try:
                    os.remove(part_path)
                except OSError:
                    pass
            await self.emit({"type": "download.state", "job_id": job_id, "state": "cancelled"})

    async def _run_job(self, spec: Dict[str, Any]) -> None:
        job_id = str(spec["job_id"])
        page_url = str(spec["page_url"])
        dest_dir = str(spec["dest_dir"])
        resolution_pref = str(spec.get("resolution_pref") or "best")
        workers = int(spec.get("workers") or 12)
        reorder_buffer_mb = int(spec.get("reorder_buffer_mb") or 64)
        faststart = bool(spec.get("faststart", False))

        resolved_url = str(spec.get("resolved_url") or "")
        resolved_headers = dict(spec.get("resolved_headers") or {})
        resolved_at = int(spec.get("resolved_at") or 0)
        mode = str(spec.get("mode") or "hls_ts")
        extension = str(spec.get("extension") or "")
        output_path = str(spec.get("output_path") or "")
        part_path = str(spec.get("part_path") or "")
        commit_seq = int(spec.get("commit_seq") or 0)
        commit_byte_offset = int(spec.get("commit_byte_offset") or 0)
        total_segments = int(spec.get("total_segments") or 0)
        total_bytes = int(spec.get("total_bytes") or 0)
        chunk_bitmask_b64 = str(spec.get("chunk_bitmask_b64") or "")

        now_ms = int(time.time() * 1000)
        has_preresolved_direct = bool(
            resolved_url
            and (
                mode == "direct_file"
                or (
                    mode in ("mp4_range", "mp4_stream")
                    and (resolved_at == 0 or (now_ms - resolved_at) <= 600_000)
                )
            )
        )
        needs_resolve = not has_preresolved_direct and (
            not resolved_url
            or (now_ms - resolved_at) > 600_000
            or not output_path
            or not part_path
        )

        site_key = site_key_from_url(page_url) or site_key_from_url(resolved_url)
        manifest = get_manifest(site_key) if site_key else None
        needs_fake_header_strip = True

        try:
            with site_request_context(site_key):
                if has_preresolved_direct and (not output_path or not part_path or resolved_at == 0):
                    title = str(spec.get("title") or "file")
                    if not resolved_at:
                        resolved_at = now_ms
                    if not output_path or not part_path:
                        if mode == "direct_file":
                            output_path, part_path = resolve_direct_file_paths(dest_dir, title, extension)
                        else:
                            output_path, part_path = resolve_unique_output_paths(dest_dir, title, mode=mode)
                    await self.emit({
                        "type": "download.resolved",
                        "job_id": job_id,
                        "mode": mode,
                        "total_segments": 1 if mode == "direct_file" else total_segments,
                        "total_bytes": total_bytes,
                        "resolved_url": resolved_url,
                        "headers": resolved_headers,
                        "part_path": part_path,
                        "output_path": output_path,
                        "title": title,
                        "site_name": str(spec.get("site_name") or (manifest.name if manifest else "")),
                        "resolved_at": resolved_at,
                    })
                elif needs_resolve:
                    info = await self.resolve_url(page_url, resolution_pref)
                    site_key = str(info.get("site_key") or "")
                    needs_fake_header_strip = bool(info.get("needs_fake_header_strip", True))
                    resolved_headers = {**dict(info.get("headers") or {}), **resolved_headers}
                    resolved_at = int(time.time() * 1000)

                    if info.get("m3u8_url"):
                        resolved_url = str(info["m3u8_url"])
                        if mode not in ("hls_ts", "hls_fmp4"):
                            mode = "hls_ts"
                    elif info.get("direct_url"):
                        resolved_url = str(info["direct_url"])
                        if mode not in ("mp4_range", "mp4_stream", "direct_file"):
                            mode = "mp4_range"
                    else:
                        raise RuntimeError("No stream URL resolved")

                    title = str(info.get("title") or spec.get("title") or "video")
                    if not output_path or not part_path:
                        if mode == "direct_file":
                            output_path, part_path = resolve_direct_file_paths(dest_dir, title, extension)
                        else:
                            output_path, part_path = resolve_unique_output_paths(dest_dir, title, mode=mode)

                    await self.emit({
                        "type": "download.resolved",
                        "job_id": job_id,
                        "mode": mode,
                        "total_segments": total_segments,
                        "total_bytes": total_bytes,
                        "resolved_url": resolved_url,
                        "headers": resolved_headers,
                        "part_path": part_path,
                        "output_path": output_path,
                        "title": title,
                        "site_name": str(info.get("site_name") or ""),
                        "resolved_at": resolved_at,
                    })

            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "downloading",
            })

            with site_request_context(site_key):
                if mode == "direct_file":
                    direct_job = DirectFileDownloadJob(
                        job_id=job_id,
                        page_url=page_url,
                        site_key=site_key,
                        resolved_url=resolved_url,
                        headers=resolved_headers,
                        resolved_at=resolved_at,
                        output_path=output_path,
                        part_path=part_path,
                        emit_fn=self.emit,
                        telemetry_hub=self.telemetry,
                    )
                    self._jobs[job_id] = direct_job
                    await direct_job.run()
                elif mode in ("mp4_range", "mp4_stream"):
                    mp4_job = Mp4DownloadJob(
                        job_id=job_id,
                        page_url=page_url,
                        site_key=site_key,
                        resolved_url=resolved_url,
                        headers=resolved_headers,
                        resolved_at=resolved_at,
                        output_path=output_path,
                        part_path=part_path,
                        workers=min(4, workers),
                        resolution_pref=resolution_pref,
                        total_bytes=total_bytes,
                        chunk_bitmask_b64=chunk_bitmask_b64,
                        emit_fn=self.emit,
                        telemetry_hub=self.telemetry,
                        resolve_fn=self.resolve_url,
                    )
                    self._jobs[job_id] = mp4_job
                    await mp4_job.run()
                else:
                    hls_job = HlsDownloadJob(
                        job_id=job_id,
                        page_url=page_url,
                        site_key=site_key,
                        resolved_url=resolved_url,
                        headers=resolved_headers,
                        resolved_at=resolved_at,
                        output_path=output_path,
                        part_path=part_path,
                        mode=mode,
                        workers=workers,
                        resolution_pref=resolution_pref,
                        reorder_buffer_mb=reorder_buffer_mb,
                        faststart=faststart,
                        needs_fake_header_strip=needs_fake_header_strip,
                        commit_seq=commit_seq,
                        commit_byte_offset=commit_byte_offset,
                        total_segments=total_segments,
                        emit_fn=self.emit,
                        telemetry_hub=self.telemetry,
                        resolve_fn=self.resolve_url,
                        register_subproc=self._register_subproc,
                        unregister_subproc=self._unregister_subproc,
                    )
                    self._jobs[job_id] = hls_job
                    await hls_job.run()

        except CfChallengeRequiredError as exc:
            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "failed",
                "error_code": "CF_CHALLENGE_REQUIRED",
                "message": str(exc),
                "host": exc.host,
            })
        except MirrorsBlockedError as exc:
            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "failed",
                "error_code": "MIRRORS_BLOCKED",
                "message": str(exc),
                "host": exc.host,
            })
        except KeyError as exc:
            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "failed",
                "error_code": "UNSUPPORTED_URL",
                "message": str(exc),
            })
        except OSError as exc:
            code = "DISK_FULL" if exc.errno == errno.ENOSPC else "NETWORK_ERROR"
            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "failed",
                "error_code": code,
                "message": str(exc),
            })
        except Exception as exc:
            msg = str(exc)
            err_code = "MANIFEST_EXPIRED" if "MANIFEST_EXPIRED" in msg else "NETWORK_ERROR"
            await self.emit({
                "type": "download.state",
                "job_id": job_id,
                "state": "failed",
                "error_code": err_code,
                "message": msg,
            })
