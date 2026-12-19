"""Process-local validation receipts completed by an explicit operator action."""

import json
import secrets
import threading
from time import time_ns
from uuid import uuid4

from .errors import DraftError

MAX_SUMMARY_BYTES = 4096
MAX_EXTENDED_SUMMARY_BYTES = 68 * 1024


class ConfirmationRegistry:
    """Bind validated bytes to a bounded, one-time operator confirmation token."""

    def __init__(self, *, limit=64, ttl_ms=300000, clock=None):
        self._limit = limit
        self._ttl_ms = ttl_ms
        self._clock = clock or (lambda: time_ns() // 1_000_000)
        self._lock = threading.Lock()
        self._validations = {}
        self._tokens = {}

    def _prune(self, now):
        self._validations = {
            key: value for key, value in self._validations.items()
            if value["expires_unix_ms"] > now
        }
        self._tokens = {
            key: value for key, value in self._tokens.items()
            if value["expires_unix_ms"] > now
        }

    def validate(
        self,
        *,
        kind: str,
        binding: str,
        summary: dict,
        max_summary_bytes: int = MAX_SUMMARY_BYTES,
        expected_confirmed_by: str | None = None,
    ) -> dict:
        if (
            type(kind) is not str
            or not 1 <= len(kind) <= 64
            or type(binding) is not str
            or len(binding) != 64
            or type(summary) is not dict
            or type(max_summary_bytes) is not int
            or not 1 <= max_summary_bytes <= MAX_EXTENDED_SUMMARY_BYTES
            or (expected_confirmed_by is not None and (
                type(expected_confirmed_by) is not str
                or not 1 <= len(expected_confirmed_by) <= 64
            ))
        ):
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        try:
            summary_bytes = json.dumps(
                summary, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode()
        except (TypeError, ValueError, UnicodeError, RecursionError):
            raise DraftError("OPERATOR_CONFIRMATION_INVALID") from None
        if len(summary_bytes) > max_summary_bytes:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        now = int(self._clock())
        expires = now + self._ttl_ms
        validation_id = str(uuid4())
        with self._lock:
            self._prune(now)
            if len(self._validations) + len(self._tokens) >= self._limit:
                raise DraftError("OPERATOR_CONFIRMATION_LIMIT")
            self._validations[validation_id] = {
                "kind": kind,
                "binding": binding,
                "summary": dict(summary),
                "expected_confirmed_by": expected_confirmed_by,
                "expires_unix_ms": expires,
            }
        return {
            "status": "VALIDATED",
            "validation_id": validation_id,
            "kind": kind,
            "summary": dict(summary),
            "expires_unix_ms": expires,
            "confirmation_required": True,
        }

    def confirm(self, validation_id, *, confirmed, confirmed_by) -> dict:
        if confirmed is not True:
            raise DraftError("OPERATOR_CONFIRMATION_REQUIRED")
        if type(confirmed_by) is not str or not 1 <= len(confirmed_by) <= 64:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        try:
            confirmed_by.encode("utf-8")
        except UnicodeError:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID") from None
        now = int(self._clock())
        with self._lock:
            self._prune(now)
            value = self._validations.get(validation_id)
            if value is None:
                raise DraftError("OPERATOR_CONFIRMATION_INVALID")
            expected = value.get("expected_confirmed_by")
            if expected is not None and confirmed_by != expected:
                raise DraftError("OPERATOR_CONFIRMATION_MISMATCH")
            self._validations.pop(validation_id, None)
            token = secrets.token_urlsafe(32)
            self._tokens[token] = value
        return {
            "status": "CONFIRMED",
            "kind": value["kind"],
            "confirmation_token": token,
            "confirmed_by": confirmed_by,
            "expires_unix_ms": value["expires_unix_ms"],
        }

    def consume(self, token, *, kind: str, binding: str) -> None:
        now = int(self._clock())
        with self._lock:
            value = self._tokens.get(token)
            if value is None:
                raise DraftError("OPERATOR_CONFIRMATION_INVALID")
            if value["expires_unix_ms"] <= now:
                self._tokens.pop(token, None)
                raise DraftError("OPERATOR_CONFIRMATION_EXPIRED")
            if value["kind"] != kind or not secrets.compare_digest(value["binding"], binding):
                raise DraftError("OPERATOR_CONFIRMATION_MISMATCH")
            self._tokens.pop(token, None)

    def verify(self, token, *, kind: str, binding: str) -> None:
        """Check a token before safe revalidation without consuming it."""
        now = int(self._clock())
        with self._lock:
            value = self._tokens.get(token)
            if value is None:
                raise DraftError("OPERATOR_CONFIRMATION_INVALID")
            if value["expires_unix_ms"] <= now:
                self._tokens.pop(token, None)
                raise DraftError("OPERATOR_CONFIRMATION_EXPIRED")
            if value["kind"] != kind or not secrets.compare_digest(value["binding"], binding):
                raise DraftError("OPERATOR_CONFIRMATION_MISMATCH")