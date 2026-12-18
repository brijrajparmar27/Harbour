import asyncio
import functools
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Optional, TypeVar

from Crypto.Cipher import AES

T = TypeVar("T")

_cpu_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="harbour-cpu")

_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"


async def run_cpu(fn: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    """Offload CPU-bound work (lxml parsing, AES, TS header scan) off the event loop."""
    loop = asyncio.get_running_loop()
    if kwargs:
        return await loop.run_in_executor(_cpu_pool, functools.partial(fn, *args, **kwargs))
    return await loop.run_in_executor(_cpu_pool, fn, *args)


def shutdown_cpu_pool() -> None:
    _cpu_pool.shutdown(wait=False)


def strip_png_wrapper(data: bytes) -> bytes:
    """Strip an external fake PNG header up to the IEND+CRC boundary if present."""
    if not data.startswith(_PNG_MAGIC):
        return data
    iend_pos = data.find(b"IEND", 8)
    if iend_pos < 0:
        return data
    end_offset = iend_pos + 8  # 'IEND' (4) + CRC32 (4)
    if end_offset <= len(data):
        return bytes(memoryview(data)[end_offset:])
    return data


def strip_fake_header_mv(data: bytes) -> bytes:
    """Memoryview-optimized MPEG-TS 0x47 188-byte stride scanner.
    Plain TS starting with 0x47 (with valid stride) is returned unchanged.
    """
    n = len(data)
    if n < 188 * 5:
        if n > 0 and data[0] == 0x47:
            return data
        return data

    mv = memoryview(data)
    if mv[0] == 0x47 and all(mv[188 * k] == 0x47 for k in range(1, 5)):
        return data

    limit = min(n - 188 * 4 - 1, 16384)
    i = 0
    while 0 <= i <= limit:
        j = data.find(b"\x47", i, limit + 1)
        if j < 0:
            break
        if all(mv[j + 188 * k] == 0x47 for k in range(5)):
            return bytes(mv[j:])
        i = j + 1
    return b""


def _unpad_pkcs7(data: bytes) -> bytes:
    if not data or len(data) % 16 != 0:
        return data
    pad = data[-1]
    if 1 <= pad <= 16 and data.endswith(bytes([pad]) * pad):
        return data[:-pad]
    return data


def decrypt_and_transform_ts(
    data: bytes,
    key: Optional[bytes],
    iv: Optional[bytes],
    is_ts: bool = True,
    strip_fake_header: bool = True,
) -> bytes:
    """Decrypt AES-128-CBC (if key is set) and strip fake PNG/TS headers in the right order.
    - Unencrypted TS: run 0x47 188-byte stride scan directly.
    - AES-128 encrypted: never run 0x47 scan on ciphertext. If an external PNG header
      makes len % 16 != 0, strip to IEND+CRC first; otherwise decrypt first, then run
      0x47 scan on plaintext.
    """
    if key is None:
        if is_ts and strip_fake_header:
            stripped = strip_fake_header_mv(data)
            return stripped if stripped else data
        return data

    payload = data
    if payload.startswith(_PNG_MAGIC) and (len(payload) % 16 != 0):
        payload = strip_png_wrapper(payload)

    if len(payload) == 0:
        return b""

    # Ensure multiple of 16 bytes for AES-CBC
    rem = len(payload) % 16
    if rem != 0:
        payload = payload[: len(payload) - rem]
    if not payload:
        return b""

    cipher = AES.new(key, AES.MODE_CBC, iv)
    plaintext = _unpad_pkcs7(cipher.decrypt(payload))

    if is_ts and strip_fake_header:
        stripped = strip_fake_header_mv(plaintext)
        return stripped if stripped else plaintext
    return plaintext
