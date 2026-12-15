import asyncio
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Deque, Dict, List, Optional, Tuple


class SlidingWindowSpeed:
    """2.5s rolling sliding-window speed estimator."""

    def __init__(self, window_sec: float = 2.5) -> None:
        self.window_sec = window_sec
        self._samples: Deque[Tuple[float, int]] = deque()
        self._window_bytes = 0

    def add_bytes(self, n: int, now: Optional[float] = None) -> None:
        if n <= 0:
            return
        t = now if now is not None else time.monotonic()
        self._samples.append((t, n))
        self._window_bytes += n
        self._prune(t)

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_sec
        while self._samples and self._samples[0][0] < cutoff:
            _, old_n = self._samples.popleft()
            self._window_bytes -= old_n

    def speed_bps(self, now: Optional[float] = None) -> float:
        t = now if now is not None else time.monotonic()
        self._prune(t)
        if not self._samples:
            return 0.0
        span = max(0.25, min(self.window_sec, t - self._samples[0][0] + 0.1))
        return self._window_bytes / span


@dataclass
class JobTelemetryState:
    job_id: str
    percent: float = 0.0
    done_segments: int = 0
    total_segments: int = 0
    bytes_downloaded: int = 0
    total_bytes: int = 0
    speed: SlidingWindowSpeed = field(default_factory=lambda: SlidingWindowSpeed(2.5))

    def to_payload(self, now: float) -> Dict[str, object]:
        bps = self.speed.speed_bps(now)
        eta_sec = -1.0
        if bps > 100 and self.total_bytes > 0 and self.bytes_downloaded < self.total_bytes:
            eta_sec = (self.total_bytes - self.bytes_downloaded) / bps
        elif bps > 100 and self.total_segments > 0 and 0 < self.percent < 100.0:
            est_total = self.bytes_downloaded / (self.percent / 100.0)
            eta_sec = max(0.0, (est_total - self.bytes_downloaded) / bps)

        return {
            "job_id": self.job_id,
            "percent": round(self.percent, 2) if self.percent >= 0 else -1.0,
            "speed_bps": round(bps, 1),
            "eta_sec": round(eta_sec, 1) if eta_sec >= 0 else -1.0,
            "done_segments": self.done_segments,
            "total_segments": self.total_segments,
            "bytes_downloaded": self.bytes_downloaded,
        }


class TelemetryHub:
    """Batches numeric job telemetry at 10 Hz over the WebSocket."""

    def __init__(self, emit_fn: Callable[[Dict[str, object]], Awaitable[None]]) -> None:
        self._emit = emit_fn
        self._jobs: Dict[str, JobTelemetryState] = {}
        self._task: Optional[asyncio.Task[None]] = None
        self._running = False

    def register(self, job_id: str, total_segments: int = 0, total_bytes: int = 0) -> JobTelemetryState:
        st = JobTelemetryState(
            job_id=job_id,
            total_segments=total_segments,
            total_bytes=total_bytes,
            percent=(-1.0 if total_bytes == 0 and total_segments == 0 else 0.0),
        )
        self._jobs[job_id] = st
        return st

    def get(self, job_id: str) -> Optional[JobTelemetryState]:
        return self._jobs.get(job_id)

    def unregister(self, job_id: str) -> None:
        self._jobs.pop(job_id, None)

    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._task = asyncio.create_task(self._loop(), name="telemetry-10hz")

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _loop(self) -> None:
        while self._running:
            await asyncio.sleep(0.1)
            if not self._jobs:
                continue
            now = time.monotonic()
            batch: List[Dict[str, object]] = [
                st.to_payload(now) for st in list(self._jobs.values())
            ]
            if batch:
                try:
                    await self._emit({
                        "type": "telemetry.batch",
                        "ts": int(time.time() * 1000),
                        "jobs": batch,
                    })
                except Exception:
                    pass
