import time

import httpx2
import pytest

from aiddos.api.outbound_deadline import outbound_deadline


class Response:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


def test_expired_non_http_exception_is_normalized_to_timeout():
    response = Response()
    with pytest.raises(httpx2.ReadTimeout), outbound_deadline(response, 0.01):
        time.sleep(0.02)
        raise RuntimeError("closed client race")


def test_absolute_outbound_deadline_closes_a_slow_stream():
    response = Response()
    with pytest.raises(httpx2.ReadTimeout), outbound_deadline(response, 0.02):
        time.sleep(0.05)
    assert response.closed is True
