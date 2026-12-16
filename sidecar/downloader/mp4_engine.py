import asyncio
import base64
import math
import os
import queue
import threading
import time
from typing import Any, Awaitable, Callable, Dict, Optional, Tuple

from downloader.telemetry import JobTelemetryState, TelemetryHub
from http_pools import DEFAULT_USER_AGENT, bulk_pool, host_limiter
from qos import bulk_qos

EmitFn = Callable[[Dict[str, Any]], Awaitable[None]]
ResolveFn = Callable[[str, str], Awaitable[Dict[str, Any]]]

CHUNK_SIZE = 4 * 1024 * 1024  # 4 MB
_CHECKPOINT_INTERVAL_SEC = 3.0
_URL_MAX_AGE_MS = 600_000


class _WindowsOffsetWriter:
    """Single dedicated offset-seeking writer thread for Windows (no os.pwrite)."""

    def __init__(self, path: str) -> None:
        self._path = path
        self._q: "queue.Queue[Optional[Tuple[int, bytes]]]" = queue.Queue()
        self._err: Optional[BaseException] = None
        self._thread = threading.Thread(target=self._run, name="mp4-win-writer", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        try:
            with open(self._path, "r+b") as fh:
                while True:
                    item = self._q.get()
                    if item is None:
                        fh.flush()
                        break
                    offset, data = item
                    fh.seek(offset)
                    fh.write(data)
                    self._q.task_done()
        except BaseException as exc:
            self._err = exc

    def write_at(self, offset: int, data: bytes) -> None:
        if self._err is not None:
            raise self._err
        self._q.put((offset, data))

    def close(self) -> None:
        self._q.put(None)
        self._thread.join(timeout=10.0)
        if self._err is not None:
            raise self._err


class Mp4DownloadJob:
    """Path B: Direct MP4 Range chunked downloader + sequential fallback."""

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
        workers: int,
        resolution_pref: str,
        total_bytes: int,
        chunk_bitmask_b64: str,
        emit_fn: EmitFn,
        telemetry_hub: TelemetryHub,
        resolve_fn: ResolveFn,
    ) -> None:
        self.job_id = job_id
        self.page_url = page_url
        self.site_key = site_key
        self.resolved_url = resolved_url
        self.headers = dict(headers or {})
        self.resolved_at = resolved_at
        self.output_path = output_path
        self.part_path = part_path
        self.workers = max(1, min(8, workers))
        self.resolution_pref = resolution_pref
        self.total_bytes = max(0, total_bytes)
        self.mode = "mp4_range"

        self._bitmask = bytearray(base64.b64decode(chunk_bitmask_b64)) if chunk_bitmask_b64 else bytearray()
        self._emit = emit_fn
        self._telemetry_hub = telemetry_hub
        self._resolve_fn = resolve_fn

        self._paused = False
        self._cancelled = False
        self._delete_part_on_cancel = False

        self._refresh_lock = asyncio.Lock()
        self._bitmask_lock = asyncio.Lock()
        self._telemetry: Optional[JobTelemetryState] = None
        self._num_chunks = 0
        self._done_chunks = 0

    def request_pause(self) -> None:
        self._paused = True

    def request_cancel(self, delete_part: bool = True) -> None:
        self._cancelled = True
        self._delete_part_on_cancel = delete_part

    def _is_interrupted(self) -> bool:
        return self._paused or self._cancelled

    def _is_chunk_done(self, idx: int) -> bool:
        byte_idx = idx // 8
        if byte_idx >= len(self._bitmask):
            return False
        return bool(self._bitmask[byte_idx] & (1 << (idx % 8)))

    def _mark_chunk_done(self, idx: int) -> None:
        byte_idx = idx // 8
        if byte_idx >= len(self._bitmask):
            self._bitmask.extend(b"\x00" * (byte_idx - len(self._bitmask) + 1))
        self._bitmask[byte_idx] |= 1 << (idx % 8)

    def _bitmask_b64(self) -> str:
        return base64.b64encode(bytes(self._bitmask)).decode("ascii")

    async def _probe_range_support(self) -> Tuple[bool, int]:
        hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
        try:
            async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                resp = await bulk_pool.head(self.resolved_url, headers=hdrs, timeout=15.0)
            status = getattr(resp, "status_code", 0)
            if status in (403, 410):
                await self._refresh_url(force=True)
                hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
                async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                    resp = await bulk_pool.head(self.resolved_url, headers=hdrs, timeout=15.0)
                status = getattr(resp, "status_code", 0)
            if 200 <= status < 300:
                ar = str(resp.headers.get("accept-ranges", "")).lower()
                cl_str = str(resp.headers.get("content-length", "0"))
                cl = int(cl_str) if cl_str.isdigit() else 0
                if "bytes" in ar and cl > 0:
                    return True, cl
        except Exception:
            pass

        # Fallback probe with Range: bytes=0-0
        upstream = None
        try:
            probe_hdrs = {**hdrs, "Range": "bytes=0-0"}
            async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                upstream = await bulk_pool.get(self.resolved_url, headers=probe_hdrs, timeout=15.0, stream=True)
            status = getattr(upstream, "status_code", 0)
            if status == 206:
                cr = str(upstream.headers.get("content-range", ""))
                if "/" in cr:
                    total_part = cr.rsplit("/", 1)[-1].strip()
                    if total_part.isdigit() and int(total_part) > 0:
                        return True, int(total_part)
            cl_str = str(upstream.headers.get("content-length", "0"))
            cl = int(cl_str) if cl_str.isdigit() else 0
            return False, cl
        except Exception:
            return False, 0
        finally:
            if upstream is not None:
                try:
                    await upstream.aclose()
                except Exception:
                    pass

    async def _refresh_url(self, force: bool = False) -> None:
        async with self._refresh_lock:
            age_ms = int(time.time() * 1000) - self.resolved_at
            if not force and age_ms <= _URL_MAX_AGE_MS:
                return
            info = await self._resolve_fn(self.page_url, self.resolution_pref)
            new_url = info.get("direct_url")
            if not new_url:
                raise RuntimeError("Re-resolve did not yield a direct_url")
            self.resolved_url = new_url
            self.headers = dict(info.get("headers") or self.headers)
            self.resolved_at = int(time.time() * 1000)

    async def _emit_checkpoint(self) -> None:
        await self._emit({
            "type": "download.checkpoint",
            "job_id": self.job_id,
            "commit_seq": self._done_chunks,
            "commit_byte_offset": self._telemetry.bytes_downloaded if self._telemetry else 0,
            "total_bytes": self.total_bytes,
            "total_segments": self._num_chunks,
            "chunk_bitmask_b64": self._bitmask_b64(),
        })

    async def _run_range_mode(self) -> Dict[str, Any]:
        self.mode = "mp4_range"
        self._num_chunks = math.ceil(self.total_bytes / CHUNK_SIZE)
        needed_bytes = math.ceil(self._num_chunks / 8)
        if len(self._bitmask) < needed_bytes:
            self._bitmask.extend(b"\x00" * (needed_bytes - len(self._bitmask)))

        os.makedirs(os.path.dirname(self.part_path) or ".", exist_ok=True)
        if not os.path.exists(self.part_path):
            self._bitmask = bytearray(needed_bytes)
            with open(self.part_path, "wb") as fh:
                fh.truncate(self.total_bytes)
        else:
            if os.path.getsize(self.part_path) != self.total_bytes:
                with open(self.part_path, "r+b") as fh:
                    fh.truncate(self.total_bytes)

        self._done_chunks = sum(1 for i in range(self._num_chunks) if self._is_chunk_done(i))
        completed_bytes = sum(
            min(CHUNK_SIZE, self.total_bytes - i * CHUNK_SIZE)
            for i in range(self._num_chunks)
            if self._is_chunk_done(i)
        )

        self._telemetry = self._telemetry_hub.register(
            self.job_id, total_segments=self._num_chunks, total_bytes=self.total_bytes
        )
        self._telemetry.done_segments = self._done_chunks
        self._telemetry.bytes_downloaded = completed_bytes
        self._telemetry.percent = (completed_bytes / self.total_bytes) * 100.0 if self.total_bytes > 0 else 0.0

        await self._emit({
            "type": "download.resolved",
            "job_id": self.job_id,
            "mode": "mp4_range",
            "total_segments": self._num_chunks,
            "total_bytes": self.total_bytes,
            "resolved_url": self.resolved_url,
            "headers": self.headers,
            "part_path": self.part_path,
            "output_path": self.output_path,
            "resolved_at": self.resolved_at,
        })

        chunk_queue: asyncio.Queue[int] = asyncio.Queue()
        for idx in range(self._num_chunks):
            if not self._is_chunk_done(idx):
                await chunk_queue.put(idx)

        use_pwrite = os.name != "nt" and hasattr(os, "pwrite")
        win_writer: Optional[_WindowsOffsetWriter] = None
        posix_fd: Optional[int] = None
        if use_pwrite:
            posix_fd = os.open(self.part_path, os.O_RDWR)
        else:
            win_writer = _WindowsOffsetWriter(self.part_path)

        last_ckpt = [time.monotonic()]

        async def _write_chunk(offset: int, data: bytes) -> None:
            if use_pwrite and posix_fd is not None:
                await asyncio.to_thread(os.pwrite, posix_fd, data, offset)
            elif win_writer is not None:
                await asyncio.to_thread(win_writer.write_at, offset, data)

        async def _worker(worker_index: int) -> None:
            while not self._is_interrupted():
                await bulk_qos.wait_for_slot(
                    worker_index,
                    self.workers,
                    is_interrupted=self._is_interrupted,
                )
                if self._is_interrupted():
                    break
                try:
                    idx = chunk_queue.get_nowait()
                except asyncio.QueueEmpty:
                    break

                start = idx * CHUNK_SIZE
                end = min(self.total_bytes - 1, start + CHUNK_SIZE - 1)
                expected_len = end - start + 1

                try:
                    buf = bytearray()
                    for attempt in range(5):
                        if self._is_interrupted():
                            break
                        if (
                            self.site_key not in ("erome", "coomer")
                            and int(time.time() * 1000) - self.resolved_at > _URL_MAX_AGE_MS
                        ):
                            await self._refresh_url(force=True)

                        buf.clear()
                        hdrs = {
                            "User-Agent": DEFAULT_USER_AGENT,
                            **self.headers,
                            "Range": f"bytes={start}-{end}",
                        }
                        upstream = None
                        try:
                            async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                                upstream = await bulk_pool.get(
                                    self.resolved_url, headers=hdrs, timeout=20.0, stream=True
                                )
                                status = getattr(upstream, "status_code", 0)
                                if status in (429, 503):
                                    host_limiter.record_throttle(
                                        self.resolved_url, status, site_key=self.site_key
                                    )
                                    await asyncio.sleep(0.5 * (attempt + 1))
                                    continue
                                if status in (403, 410):
                                    await self._refresh_url(force=True)
                                    continue
                                if status not in (200, 206):
                                    raise RuntimeError(f"HTTP {status} for range {start}-{end}")

                                async for piece in upstream.aiter_content(chunk_size=32768):
                                    if self._is_interrupted():
                                        break
                                    if not piece:
                                        continue
                                    buf.extend(piece)
                                    if self._telemetry is not None:
                                        self._telemetry.bytes_downloaded += len(piece)
                                        self._telemetry.speed.add_bytes(len(piece))
                                        self._telemetry.percent = min(
                                            100.0,
                                            (self._telemetry.bytes_downloaded / self.total_bytes) * 100.0,
                                        )

                                if self._is_interrupted():
                                    break
                                if len(buf) != expected_len:
                                    raise RuntimeError(
                                        f"Short range read for chunk {idx}: {len(buf)} != {expected_len}"
                                    )
                                host_limiter.record_success(self.resolved_url, site_key=self.site_key)
                                break
                        except Exception:
                            if attempt == 4:
                                raise
                            await asyncio.sleep(min(4.0, 0.4 * (2 ** attempt)))
                        finally:
                            if upstream is not None:
                                try:
                                    await upstream.aclose()
                                except Exception:
                                    pass

                    if self._is_interrupted():
                        break

                    await _write_chunk(start, bytes(buf))
                    async with self._bitmask_lock:
                        self._mark_chunk_done(idx)
                        self._done_chunks += 1
                        if self._telemetry is not None:
                            self._telemetry.done_segments = self._done_chunks
                        now = time.monotonic()
                        if now - last_ckpt[0] >= _CHECKPOINT_INTERVAL_SEC:
                            last_ckpt[0] = now
                            await self._emit_checkpoint()
                finally:
                    chunk_queue.task_done()

        try:
            workers = [
                asyncio.create_task(_worker(i), name=f"mp4-w{i}-{self.job_id}")
                for i in range(self.workers)
            ]
            results = await asyncio.gather(*workers, return_exceptions=True)
            for res in results:
                if isinstance(res, Exception) and not self._is_interrupted():
                    raise res
        finally:
            if posix_fd is not None:
                os.close(posix_fd)
            if win_writer is not None:
                win_writer.close()

        await self._emit_checkpoint()

        if self._cancelled:
            if self._delete_part_on_cancel and os.path.exists(self.part_path):
                try:
                    os.remove(self.part_path)
                except OSError:
                    pass
            await self._emit({"type": "download.state", "job_id": self.job_id, "state": "cancelled"})
            return {"state": "cancelled"}

        if self._paused or self._done_chunks < self._num_chunks:
            await self._emit({"type": "download.state", "job_id": self.job_id, "state": "paused"})
            return {"state": "paused"}

        os.replace(self.part_path, self.output_path)
        await self._emit({
            "type": "download.state",
            "job_id": self.job_id,
            "state": "completed",
            "output_path": self.output_path,
        })
        return {"state": "completed", "output_path": self.output_path}

    async def _run_sequential_mode(self) -> Dict[str, Any]:
        self.mode = "mp4_stream"
        self.total_bytes = 0
        os.makedirs(os.path.dirname(self.part_path) or ".", exist_ok=True)

        self._telemetry = self._telemetry_hub.register(self.job_id, total_segments=0, total_bytes=0)
        self._telemetry.percent = -1.0

        await self._emit({
            "type": "download.resolved",
            "job_id": self.job_id,
            "mode": "mp4_stream",
            "total_segments": 0,
            "total_bytes": 0,
            "resolved_url": self.resolved_url,
            "headers": self.headers,
            "part_path": self.part_path,
            "output_path": self.output_path,
            "resolved_at": self.resolved_at,
        })

        for attempt in range(4):
            if self._is_interrupted():
                break
            if (
                self.site_key not in ("erome", "coomer")
                and int(time.time() * 1000) - self.resolved_at > _URL_MAX_AGE_MS
            ):
                await self._refresh_url(force=True)

            hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
            upstream = None
            try:
                async with host_limiter.acquire(self.resolved_url, site_key=self.site_key):
                    upstream = await bulk_pool.get(self.resolved_url, headers=hdrs, timeout=30.0, stream=True)
                    status = getattr(upstream, "status_code", 0)
                    if status in (429, 503):
                        host_limiter.record_throttle(self.resolved_url, status, site_key=self.site_key)
                        await asyncio.sleep(0.5 * (attempt + 1))
                        continue
                    if status in (403, 410):
                        if attempt < 3:
                            await self._refresh_url(force=True)
                            continue
                        raise RuntimeError(f"HTTP {status} for direct MP4 stream")
                    if status >= 400:
                        raise RuntimeError(f"HTTP {status} for direct MP4 stream")

                    self._telemetry.bytes_downloaded = 0
                    with open(self.part_path, "wb") as fh:
                        async for piece in upstream.aiter_content(chunk_size=32768):
                            if self._is_interrupted():
                                break
                            if not piece:
                                continue
                            fh.write(piece)
                            self._telemetry.bytes_downloaded += len(piece)
                            self._telemetry.speed.add_bytes(len(piece))
                            await bulk_qos.pace_sequential_bytes(len(piece))
                    if not self._is_interrupted():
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
        await self._emit({
            "type": "download.state",
            "job_id": self.job_id,
            "state": "completed",
            "output_path": self.output_path,
        })
        return {"state": "completed", "output_path": self.output_path}

    async def run(self) -> Dict[str, Any]:
        try:
            range_ok, probed_total = await self._probe_range_support()
            if range_ok and probed_total > 0:
                self.total_bytes = probed_total
                return await self._run_range_mode()
            return await self._run_sequential_mode()
        finally:
            self._telemetry_hub.unregister(self.job_id)
