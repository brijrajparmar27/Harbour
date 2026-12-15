import asyncio
import time
from contextlib import asynccontextmanager
from typing import AsyncIterator, Callable, Dict, Optional, Set


class BulkQosGovernor:
    """Dynamic Preview Auto-Yield QoS governor for bulk download workers.

    Whenever preview_proxy has active segment fetches or a preview session has
    < 8s (or < 2 segments) of lookahead buffered, active bulk download worker
    concurrency yields to 50% (minimum 1 worker) and single-stream downloads pace.
    Restores 100% immediately when buffer fills, preview pauses, preview.stop
    fires, or the preview session idle TTL expires.
    """

    def __init__(self) -> None:
        self._cond: Optional[asyncio.Condition] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._active_preview_fetches: int = 0
        self._low_buffer_tokens: Set[str] = set()
        self._paused_tokens: Set[str] = set()
        self._last_pace_ts: float = 0.0

    def _get_cond(self) -> asyncio.Condition:
        loop = asyncio.get_running_loop()
        if self._cond is None or self._loop is not loop:
            self._cond = asyncio.Condition()
            self._loop = loop
        return self._cond

    @property
    def is_yielding(self) -> bool:
        effective_low = self._low_buffer_tokens - self._paused_tokens
        return self._active_preview_fetches > 0 or len(effective_low) > 0

    @property
    def concurrency_factor(self) -> float:
        return 0.5 if self.is_yielding else 1.0

    def effective_worker_cap(self, total_workers: int) -> int:
        if total_workers <= 1:
            return 1
        if self.is_yielding:
            return max(1, total_workers // 2)
        return total_workers

    def _notify_all(self) -> None:
        if self._cond is None or self._loop is None:
            return

        async def _wake() -> None:
            if self._cond is not None:
                async with self._cond:
                    self._cond.notify_all()

        try:
            running = asyncio.get_running_loop()
            if running is self._loop:
                running.create_task(_wake())
        except RuntimeError:
            pass

    @asynccontextmanager
    async def preview_fetch(self) -> AsyncIterator[None]:
        """Track an active preview segment/range fetch with guaranteed try/finally release."""
        self._active_preview_fetches += 1
        try:
            yield
        finally:
            self._active_preview_fetches = max(0, self._active_preview_fetches - 1)
            if not self.is_yielding:
                self._notify_all()

    def set_buffer_low(self, token: str, is_low: bool) -> None:
        if not token:
            return
        changed = False
        if is_low:
            if token not in self._low_buffer_tokens:
                self._low_buffer_tokens.add(token)
                changed = True
        else:
            if token in self._low_buffer_tokens:
                self._low_buffer_tokens.discard(token)
                changed = True
        if changed and not self.is_yielding:
            self._notify_all()

    def set_preview_paused(self, token: str, paused: bool) -> None:
        if not token:
            return
        if paused:
            self._paused_tokens.add(token)
        else:
            self._paused_tokens.discard(token)
        if not self.is_yielding:
            self._notify_all()

    def release_token(self, token: str) -> None:
        """Immediately release all QoS holds for a stopped or expired preview session."""
        if not token:
            return
        self._low_buffer_tokens.discard(token)
        self._paused_tokens.discard(token)
        if not self.is_yielding:
            self._notify_all()

    def reset(self) -> None:
        self._active_preview_fetches = 0
        self._low_buffer_tokens.clear()
        self._paused_tokens.clear()
        self._notify_all()

    async def wait_for_slot(
        self,
        worker_index: int,
        total_workers: int,
        *,
        is_interrupted: Optional[Callable[[], bool]] = None,
    ) -> None:
        """Throttle excess bulk workers while QoS is yielding; wake immediately on restore."""
        if total_workers <= 1:
            return
        cond = self._get_cond()
        while self.is_yielding and worker_index >= self.effective_worker_cap(total_workers):
            if is_interrupted is not None and is_interrupted():
                return
            async with cond:
                if not self.is_yielding or worker_index < self.effective_worker_cap(total_workers):
                    break
                try:
                    await asyncio.wait_for(cond.wait(), timeout=0.25)
                except asyncio.TimeoutError:
                    pass

    async def pace_sequential_bytes(self, byte_count: int) -> None:
        """Gentle token-bucket pacing for single-stream downloads while yielding."""
        if not self.is_yielding or byte_count <= 0:
            return
        # Cap sequential fallback to ~1.5 MB/s while preview is actively buffering
        now = time.monotonic()
        target_delay = byte_count / (1.5 * 1024 * 1024)
        elapsed = now - self._last_pace_ts
        if elapsed < target_delay:
            await asyncio.sleep(min(0.05, target_delay - elapsed))
        self._last_pace_ts = time.monotonic()

    def status(self) -> Dict[str, object]:
        return {
            "yielding": self.is_yielding,
            "concurrency_factor": self.concurrency_factor,
            "active_preview_fetches": self._active_preview_fetches,
            "low_buffer_sessions": len(self._low_buffer_tokens - self._paused_tokens),
        }


bulk_qos = BulkQosGovernor()
