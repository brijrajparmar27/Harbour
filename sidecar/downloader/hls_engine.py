import asyncio
import os
import shutil
import statistics
import subprocess
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Deque, Dict, List, Optional, Set, Tuple
from urllib.parse import urljoin

import m3u8

from cpu_pool import decrypt_and_transform_ts, run_cpu
from downloader.telemetry import JobTelemetryState, TelemetryHub
from http_pools import DEFAULT_USER_AGENT, bulk_pool, host_limiter, interactive_pool
from qos import bulk_qos
from sites.crawler_utils import select_m3u8_variant

EmitFn = Callable[[Dict[str, Any]], Awaitable[None]]
SubprocRegisterFn = Callable[[subprocess.Popen[Any]], None]
ResolveFn = Callable[[str, str], Awaitable[Dict[str, Any]]]

_WRITE_BUFFER_FLUSH_BYTES = 2 * 1024 * 1024  # 2 MB sequential write buffer
_CHECKPOINT_INTERVAL_SEC = 3.0
_REORDER_MAX_SEQ_WINDOW = 32
_URL_MAX_AGE_MS = 600_000


class JobPausedError(Exception):
    pass


class JobCancelledError(Exception):
    pass


@dataclass
class HlsSegmentSpec:
    seq: int
    url: str
    duration: float
    key_uri: Optional[str] = None
    key_method: Optional[str] = None
    key_iv: Optional[str] = None


def resolve_ffmpeg_bin() -> str:
    env_bin = os.environ.get("FETCHJAV_FFMPEG_PATH", "").strip()
    if env_bin and os.path.exists(env_bin):
        return env_bin
    found = shutil.which("ffmpeg")
    return found or "ffmpeg"


def _parse_iv(iv_str: Optional[str], seq_num: int, media_sequence: int) -> bytes:
    if iv_str:
        iv_hex = iv_str.replace("0x", "").replace("0X", "").strip()
        return bytes.fromhex(iv_hex.zfill(32))
    return (seq_num + media_sequence).to_bytes(16, "big")


class HlsDownloadJob:
    """Path A: Bounded sliding-window HLS downloader with hedged commit_seq retry and FFmpeg remux."""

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
        mode: str,
        workers: int,
        resolution_pref: str,
        reorder_buffer_mb: int,
        faststart: bool,
        needs_fake_header_strip: bool,
        commit_seq: int,
        commit_byte_offset: int,
        total_segments: int,
        emit_fn: EmitFn,
        telemetry_hub: TelemetryHub,
        resolve_fn: ResolveFn,
        register_subproc: SubprocRegisterFn,
        unregister_subproc: SubprocRegisterFn,
    ) -> None:
        self.job_id = job_id
        self.page_url = page_url
        self.site_key = site_key
        self.resolved_url = resolved_url
        self.headers = dict(headers or {})
        self.resolved_at = resolved_at
        self.output_path = output_path
        self.part_path = part_path
        self.mode = mode  # 'hls_ts' | 'hls_fmp4'
        self.workers = max(1, min(16, workers))
        if self.site_key == "missav":
            self.workers = min(4, self.workers)
        self.resolution_pref = resolution_pref
        self.max_reorder_bytes = max(8, min(128, reorder_buffer_mb)) * 1024 * 1024
        self.faststart = faststart
        self.needs_fake_header_strip = needs_fake_header_strip

        self.commit_seq = max(0, commit_seq)
        self.commit_byte_offset = max(0, commit_byte_offset)
        self.total_segments = max(0, total_segments)

        self._emit = emit_fn
        self._telemetry_hub = telemetry_hub
        self._resolve_fn = resolve_fn
        self._register_subproc = register_subproc
        self._unregister_subproc = unregister_subproc

        self._paused = False
        self._cancelled = False
        self._delete_part_on_cancel = False

        self._segments: List[HlsSegmentSpec] = []
        self._media_sequence = 0
        self._total_duration_sec = 0.0
        self._init_section_url: Optional[str] = None
        self._key_cache: Dict[str, bytes] = {}
        self._key_lock = asyncio.Lock()
        self._refresh_lock = asyncio.Lock()

        # Reorder window state
        self._queue: asyncio.PriorityQueue[int] = asyncio.PriorityQueue()
        self._ready_buf: Dict[int, bytes] = {}
        self._ready_bytes = 0
        self._next_pop_seq = self.commit_seq
        self._inflight: Dict[int, float] = {}  # seq -> started monotonic time
        self._active_tasks: Dict[int, Set[asyncio.Task[Any]]] = {}
        self._hedged_seqs: Set[int] = set()
        self._seg_times: Deque[float] = deque(maxlen=30)
        self._window_cond = asyncio.Condition()

        self._telemetry: Optional[JobTelemetryState] = None
        self._peak_reorder_bytes = 0
        self._bytes_written_since_checkpoint = 0

    def request_pause(self) -> None:
        self._paused = True

    def request_cancel(self, delete_part: bool = True) -> None:
        self._cancelled = True
        self._delete_part_on_cancel = delete_part

    def _is_interrupted(self) -> bool:
        return self._paused or self._cancelled

    async def _fetch_text(self, url: str) -> str:
        hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
        resp = await interactive_pool.get(url, headers=hdrs, timeout=15.0)
        status = getattr(resp, "status_code", 0)
        if status in (403, 410):
            raise PermissionError(f"HTTP {status} fetching playlist {url}")
        if status >= 400:
            raise RuntimeError(f"HTTP {status} fetching playlist {url}")
        return resp.text

    async def _load_playlist(self) -> Tuple[List[HlsSegmentSpec], Optional[str], int, float]:
        text = await self._fetch_text(self.resolved_url)
        pl = m3u8.loads(text, uri=self.resolved_url)
        if pl.playlists:
            best = select_m3u8_variant(pl.playlists, self.resolution_pref)
            if best and best.uri:
                variant_url = urljoin(self.resolved_url, best.uri)
                self.resolved_url = variant_url
                text = await self._fetch_text(variant_url)
                pl = m3u8.loads(text, uri=variant_url)

        media_seq = int(getattr(pl, "media_sequence", 0) or 0)
        init_section_url: Optional[str] = None
        segments: List[HlsSegmentSpec] = []
        total_dur = 0.0

        for idx, seg in enumerate(pl.segments):
            if seg.init_section and seg.init_section.uri and init_section_url is None:
                init_section_url = urljoin(self.resolved_url, seg.init_section.uri)
            seg_url = urljoin(self.resolved_url, seg.uri)
            dur = float(getattr(seg, "duration", 0.0) or 0.0)
            total_dur += dur

            key_uri = None
            key_method = None
            key_iv = None
            if seg.key and seg.key.uri and (seg.key.method or "").upper() != "NONE":
                key_uri = urljoin(self.resolved_url, seg.key.uri)
                key_method = (seg.key.method or "AES-128").upper()
                key_iv = getattr(seg.key, "iv", None)

            segments.append(
                HlsSegmentSpec(
                    seq=idx,
                    url=seg_url,
                    duration=dur,
                    key_uri=key_uri,
                    key_method=key_method,
                    key_iv=key_iv,
                )
            )

        if not segments:
            raise RuntimeError("M3U8 playlist contains 0 segments")

        return segments, init_section_url, media_seq, total_dur

    async def _get_key_bytes(self, key_uri: str) -> bytes:
        if key_uri in self._key_cache:
            return self._key_cache[key_uri]
        async with self._key_lock:
            if key_uri in self._key_cache:
                return self._key_cache[key_uri]
            hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
            resp = await bulk_pool.get(key_uri, headers=hdrs, timeout=15.0)
            status = getattr(resp, "status_code", 0)
            if status in (403, 410):
                raise PermissionError(f"HTTP {status} fetching AES key")
            if status >= 400:
                raise RuntimeError(f"HTTP {status} fetching AES key")
            key_bytes = bytes(resp.content)
            self._key_cache[key_uri] = key_bytes
            return key_bytes

    async def _refresh_urls_if_needed(self, force: bool = False) -> None:
        async with self._refresh_lock:
            age_ms = int(time.time() * 1000) - self.resolved_at
            if not force and age_ms <= _URL_MAX_AGE_MS:
                return
            info = await self._resolve_fn(self.page_url, self.resolution_pref)
            new_m3u8 = info.get("m3u8_url")
            if not new_m3u8:
                raise RuntimeError("Re-resolve did not yield an m3u8_url")
            self.resolved_url = new_m3u8
            self.headers = dict(info.get("headers") or self.headers)
            self.resolved_at = int(time.time() * 1000)
            self._key_cache.clear()

            new_segments, new_init, new_media_seq, new_dur = await self._load_playlist()
            if self.total_segments > 0 and len(new_segments) != self.total_segments:
                raise RuntimeError(
                    f"MANIFEST_EXPIRED: segment count changed on refresh ({len(new_segments)} != {self.total_segments})"
                )
            self._segments = new_segments
            self._init_section_url = new_init
            self._media_sequence = new_media_seq
            self._total_duration_sec = new_dur

    async def _download_segment_bytes(self, seg: HlsSegmentSpec) -> bytes:
        hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
        last_exc: Optional[Exception] = None

        for attempt in range(5):
            if self._is_interrupted():
                raise JobPausedError() if self._paused else JobCancelledError()

            # Check 10-min URL expiry proactively
            if int(time.time() * 1000) - self.resolved_at > _URL_MAX_AGE_MS:
                await self._refresh_urls_if_needed(force=True)
                seg = self._segments[seg.seq]

            upstream = None
            try:
                async with host_limiter.acquire(seg.url, site_key=self.site_key):
                    upstream = await bulk_pool.get(seg.url, headers=hdrs, timeout=20.0, stream=True)
                    status = getattr(upstream, "status_code", 0)
                    if status in (429, 503):
                        host_limiter.record_throttle(seg.url, status, site_key=self.site_key)
                        await asyncio.sleep(0.5 * (attempt + 1))
                        continue
                    if status in (403, 410):
                        await self._refresh_urls_if_needed(force=True)
                        seg = self._segments[seg.seq]
                        hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
                        continue
                    if status >= 400:
                        raise RuntimeError(f"HTTP {status} for segment {seg.seq}")

                    chunks: List[bytes] = []
                    async for chunk in upstream.aiter_content(chunk_size=32768):
                        if self._is_interrupted():
                            raise JobPausedError() if self._paused else JobCancelledError()
                        if not chunk:
                            continue
                        chunks.append(chunk)
                        if self._telemetry is not None:
                            self._telemetry.bytes_downloaded += len(chunk)
                            self._telemetry.speed.add_bytes(len(chunk))

                    host_limiter.record_success(seg.url, site_key=self.site_key)
                    raw = b"".join(chunks)
                    break
            except (JobPausedError, JobCancelledError, asyncio.CancelledError):
                raise
            except Exception as exc:
                last_exc = exc
                await asyncio.sleep(min(4.0, 0.4 * (2 ** attempt)))
            finally:
                if upstream is not None:
                    try:
                        await upstream.aclose()
                    except Exception:
                        pass
        else:
            raise RuntimeError(f"Segment {seg.seq} failed after retries: {last_exc}")

        key_bytes: Optional[bytes] = None
        iv_bytes: Optional[bytes] = None
        if seg.key_uri and seg.key_method == "AES-128":
            key_bytes = await self._get_key_bytes(seg.key_uri)
            iv_bytes = _parse_iv(seg.key_iv, seg.seq, self._media_sequence)

        is_ts = self.mode == "hls_ts"
        return await run_cpu(
            decrypt_and_transform_ts,
            raw,
            key_bytes,
            iv_bytes,
            is_ts,
            self.needs_fake_header_strip,
        )

    async def _complete_segment(self, seq: int, data: bytes, started_at: float) -> None:
        elapsed = max(0.01, time.monotonic() - started_at)
        self._seg_times.append(elapsed)

        async with self._window_cond:
            if seq < self.commit_seq or seq in self._ready_buf:
                return
            self._ready_buf[seq] = data
            self._ready_bytes += len(data)
            if self._ready_bytes > self._peak_reorder_bytes:
                self._peak_reorder_bytes = self._ready_bytes
            self._inflight.pop(seq, None)
            self._window_cond.notify_all()

    async def _worker_loop(self, worker_index: int = 0) -> None:
        while not self._is_interrupted():
            await bulk_qos.wait_for_slot(
                worker_index,
                self.workers,
                is_interrupted=self._is_interrupted,
            )
            if self._is_interrupted():
                break

            # Enforce bounded reorder window before popping new work
            async with self._window_cond:
                while (
                    not self._is_interrupted()
                    and (
                        (self._next_pop_seq - self.commit_seq >= _REORDER_MAX_SEQ_WINDOW)
                        or (self._ready_bytes >= self.max_reorder_bytes)
                    )
                ):
                    await self._window_cond.wait()

            if self._is_interrupted():
                break

            try:
                seq = self._queue.get_nowait()
            except asyncio.QueueEmpty:
                break

            if seq < self.commit_seq or seq in self._ready_buf:
                self._queue.task_done()
                continue

            async with self._window_cond:
                if seq >= self._next_pop_seq:
                    self._next_pop_seq = seq + 1
                started_at = time.monotonic()
                self._inflight[seq] = started_at

            task = asyncio.current_task()
            if task is not None:
                self._active_tasks.setdefault(seq, set()).add(task)

            try:
                seg = self._segments[seq]
                data = await self._download_segment_bytes(seg)
                await self._complete_segment(seq, data, started_at)
                # Cancel any hedged sibling if present
                for sib in list(self._active_tasks.get(seq, ())):
                    if sib is not task and not sib.done():
                        sib.cancel()
            except asyncio.CancelledError:
                pass
            finally:
                if task is not None:
                    self._active_tasks.get(seq, set()).discard(task)
                self._queue.task_done()

    async def _hedge_watcher(self) -> None:
        """Spawn 1 hedged duplicate task if commit_seq stays in-flight too long."""
        while not self._is_interrupted() and self.commit_seq < len(self._segments):
            await asyncio.sleep(0.5)
            seq = self.commit_seq
            if seq in self._ready_buf or seq in self._hedged_seqs:
                continue
            started_at = self._inflight.get(seq)
            if started_at is None:
                continue

            median_t = statistics.median(self._seg_times) if self._seg_times else 1.5
            threshold = max(4.0, 2.0 * median_t)
            if (time.monotonic() - started_at) > threshold:
                self._hedged_seqs.add(seq)
                hedge_task = asyncio.create_task(self._run_hedged(seq), name=f"hedge-{self.job_id}-{seq}")
                self._active_tasks.setdefault(seq, set()).add(hedge_task)

    async def _run_hedged(self, seq: int) -> None:
        started_at = time.monotonic()
        task = asyncio.current_task()
        try:
            seg = self._segments[seq]
            data = await self._download_segment_bytes(seg)
            await self._complete_segment(seq, data, started_at)
            for sib in list(self._active_tasks.get(seq, ())):
                if sib is not task and not sib.done():
                    sib.cancel()
        except (asyncio.CancelledError, JobPausedError, JobCancelledError):
            pass
        except Exception:
            pass
        finally:
            if task is not None:
                self._active_tasks.get(seq, set()).discard(task)

    async def _emit_checkpoint(self) -> None:
        await self._emit({
            "type": "download.checkpoint",
            "job_id": self.job_id,
            "commit_seq": self.commit_seq,
            "commit_byte_offset": self.commit_byte_offset,
            "total_segments": len(self._segments),
        })

    async def _drain_loop(self, fh: Any) -> None:
        """Single-handle buffered sequential drain of contiguous ready_buf[commit_seq]."""
        write_buf = bytearray()
        last_checkpoint_ts = time.monotonic()

        def _flush_buf() -> None:
            if not write_buf:
                return
            fh.write(write_buf)
            fh.flush()
            self.commit_byte_offset += len(write_buf)
            write_buf.clear()

        total = len(self._segments)
        while self.commit_seq < total:
            async with self._window_cond:
                while (
                    not self._is_interrupted()
                    and self.commit_seq < total
                    and self.commit_seq not in self._ready_buf
                ):
                    try:
                        await asyncio.wait_for(self._window_cond.wait(), timeout=0.5)
                    except asyncio.TimeoutError:
                        now = time.monotonic()
                        if now - last_checkpoint_ts >= _CHECKPOINT_INTERVAL_SEC:
                            if write_buf:
                                await asyncio.to_thread(_flush_buf)
                            await self._emit_checkpoint()
                            last_checkpoint_ts = now

                if self._is_interrupted():
                    break

                drained_any = False
                while self.commit_seq in self._ready_buf:
                    seg_bytes = self._ready_buf.pop(self.commit_seq)
                    self._ready_bytes -= len(seg_bytes)
                    write_buf.extend(seg_bytes)
                    self.commit_seq += 1
                    drained_any = True

                if drained_any:
                    self._window_cond.notify_all()

            if self._telemetry is not None:
                self._telemetry.done_segments = self.commit_seq
                self._telemetry.total_segments = total
                if total > 0:
                    self._telemetry.percent = (self.commit_seq / total) * 100.0

            if len(write_buf) >= _WRITE_BUFFER_FLUSH_BYTES:
                await asyncio.to_thread(_flush_buf)

            now = time.monotonic()
            if now - last_checkpoint_ts >= _CHECKPOINT_INTERVAL_SEC:
                if write_buf:
                    await asyncio.to_thread(_flush_buf)
                await self._emit_checkpoint()
                last_checkpoint_ts = now

        if write_buf:
            await asyncio.to_thread(_flush_buf)
        await self._emit_checkpoint()

    def _run_ffmpeg_sync(self, loop: asyncio.AbstractEventLoop) -> int:
        ffmpeg_bin = resolve_ffmpeg_bin()
        cmd = [ffmpeg_bin, "-y", "-i", self.part_path, "-c", "copy"]
        if self.mode == "hls_ts":
            cmd.extend(["-bsf:a", "aac_adtstoasc"])
        if self.faststart:
            cmd.extend(["-movflags", "+faststart"])
        cmd.extend(["-progress", "pipe:1", "-nostats", self.output_path])

        kwargs: Dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "encoding": "utf-8",
            "errors": "replace",
        }
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

        proc = subprocess.Popen(cmd, **kwargs)
        self._register_subproc(proc)
        try:
            total_us = max(1, int(self._total_duration_sec * 1_000_000))
            if proc.stdout is not None:
                for line in proc.stdout:
                    if self._cancelled:
                        proc.terminate()
                        break
                    line = line.strip()
                    if line.startswith("out_time_us="):
                        try:
                            us = int(line.split("=", 1)[1])
                            pct = min(99.9, max(0.0, (us / total_us) * 100.0))
                            if self._telemetry is not None:
                                loop.call_soon_threadsafe(
                                    setattr, self._telemetry, "percent", pct
                                )
                        except ValueError:
                            pass
            rc = proc.wait()
            return rc
        finally:
            self._unregister_subproc(proc)

    async def run(self) -> Dict[str, Any]:
        """Execute download + remux lifecycle. Returns summary dict."""
        self._segments, self._init_section_url, self._media_sequence, self._total_duration_sec = (
            await self._load_playlist()
        )
        new_mode = "hls_fmp4" if self._init_section_url else "hls_ts"
        if new_mode != self.mode:
            self.mode = new_mode
            if self.part_path.endswith(".ts.part") and new_mode == "hls_fmp4":
                self.part_path = self.part_path[:-7] + ".fmp4.part"

        self.total_segments = len(self._segments)
        await self._emit({
            "type": "download.resolved",
            "job_id": self.job_id,
            "mode": self.mode,
            "total_segments": self.total_segments,
            "total_bytes": 0,
            "resolved_url": self.resolved_url,
            "headers": self.headers,
            "part_path": self.part_path,
            "output_path": self.output_path,
            "resolved_at": self.resolved_at,
        })

        os.makedirs(os.path.dirname(self.part_path) or ".", exist_ok=True)
        if os.path.exists(self.part_path):
            os.truncate(self.part_path, self.commit_byte_offset)
        else:
            self.commit_seq = 0
            self.commit_byte_offset = 0

        self._telemetry = self._telemetry_hub.register(
            self.job_id, total_segments=self.total_segments, total_bytes=0
        )
        self._telemetry.done_segments = self.commit_seq
        self._telemetry.bytes_downloaded = self.commit_byte_offset
        if self.total_segments > 0:
            self._telemetry.percent = (self.commit_seq / self.total_segments) * 100.0

        try:
            with open(self.part_path, "ab") as fh:
                # Write EXT-X-MAP init_section ONLY at byte 0 on fresh start
                if (
                    self.mode == "hls_fmp4"
                    and self._init_section_url
                    and self.commit_seq == 0
                    and self.commit_byte_offset == 0
                ):
                    hdrs = {"User-Agent": DEFAULT_USER_AGENT, **self.headers}
                    init_resp = await bulk_pool.get(self._init_section_url, headers=hdrs, timeout=15.0)
                    if getattr(init_resp, "status_code", 0) >= 400:
                        raise RuntimeError(f"Failed to fetch EXT-X-MAP init_section (HTTP {init_resp.status_code})")
                    init_bytes = bytes(init_resp.content)
                    fh.write(init_bytes)
                    fh.flush()
                    self.commit_byte_offset += len(init_bytes)
                    self._telemetry.bytes_downloaded = self.commit_byte_offset
                    await self._emit_checkpoint()

                # Populate work-stealing PriorityQueue with remaining segments
                self._next_pop_seq = self.commit_seq
                for seq in range(self.commit_seq, self.total_segments):
                    await self._queue.put(seq)

                drain_task = asyncio.create_task(self._drain_loop(fh), name=f"drain-{self.job_id}")
                hedge_task = asyncio.create_task(self._hedge_watcher(), name=f"hedge-watch-{self.job_id}")
                workers = [
                    asyncio.create_task(self._worker_loop(i), name=f"hls-w{i}-{self.job_id}")
                    for i in range(self.workers)
                ]

                await asyncio.gather(*workers, return_exceptions=True)
                async with self._window_cond:
                    self._window_cond.notify_all()
                await drain_task
                hedge_task.cancel()
                try:
                    await hedge_task
                except asyncio.CancelledError:
                    pass

            if self._cancelled:
                if self._delete_part_on_cancel and os.path.exists(self.part_path):
                    try:
                        os.remove(self.part_path)
                    except OSError:
                        pass
                await self._emit({
                    "type": "download.state",
                    "job_id": self.job_id,
                    "state": "cancelled",
                })
                return {"state": "cancelled"}

            if self._paused or self.commit_seq < self.total_segments:
                await self._emit({
                    "type": "download.state",
                    "job_id": self.job_id,
                    "state": "paused",
                })
                return {"state": "paused"}

            # Remux phase
            await self._emit({
                "type": "download.state",
                "job_id": self.job_id,
                "state": "remuxing",
            })
            loop = asyncio.get_running_loop()
            rc = await loop.run_in_executor(None, self._run_ffmpeg_sync, loop)
            if rc != 0 or not os.path.exists(self.output_path) or os.path.getsize(self.output_path) <= 0:
                await self._emit({
                    "type": "download.state",
                    "job_id": self.job_id,
                    "state": "failed",
                    "error_code": "FFMPEG_FAILED",
                    "message": f"ffmpeg exited with code {rc}",
                })
                return {"state": "failed"}

            # Delete .part ONLY when returncode == 0 and output_path > 0 bytes
            try:
                os.remove(self.part_path)
            except OSError:
                pass

            await self._emit({
                "type": "download.state",
                "job_id": self.job_id,
                "state": "completed",
                "output_path": self.output_path,
            })
            return {
                "state": "completed",
                "output_path": self.output_path,
                "peak_reorder_bytes": self._peak_reorder_bytes,
            }
        finally:
            self._telemetry_hub.unregister(self.job_id)
