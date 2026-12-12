"""Absolute wall-clock guard for synchronous outbound requests."""

from contextlib import contextmanager
from threading import Event, Timer

import httpx2


@contextmanager
def outbound_deadline(owner, seconds: float):
    """Start before request headers and close the owning client on expiry."""
    expired = Event()

    def expire():
        expired.set()
        owner.close()

    timer = Timer(seconds, expire)
    timer.daemon = True
    timer.start()
    try:
        yield expired
        if expired.is_set():
            raise httpx2.ReadTimeout("outbound request exceeded its wall-clock deadline")
    except Exception:
        if expired.is_set():
            raise httpx2.ReadTimeout(
                "outbound request exceeded its wall-clock deadline"
            ) from None
        raise
    finally:
        timer.cancel()
