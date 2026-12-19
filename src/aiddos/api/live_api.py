"""HTTP adapter for the operator-gated LIVE baseline vertical.

The process flag only opens the request path. A preflight creates one empty, owner-only state
root after independently confirmed profile bytes. Execution still requires the operator-authored
profile, gate and authority documents plus three separately supplied confirmations. This module
never constructs an approval, an authority or a verdict.
"""

import hashlib
import os
import re
import stat
from base64 import urlsafe_b64decode, urlsafe_b64encode
from contextlib import suppress
from pathlib import Path
from time import time, time_ns
from uuid import uuid4

from starlette.responses import JSONResponse

from aiddos.lab import authority as live_authority
from aiddos.lab import live, live_gate, profile, session

from . import runtime
from .encoding import strict_json
from .errors import DraftError

MAX_REQUEST_BYTES = 64 * 1024
MAX_CONFIRMATION_SUMMARY_BYTES = MAX_REQUEST_BYTES + 4096
MAX_PREPARED_STATES = 16
MAX_PREPARED_AGE_SECONDS = 300
MAX_BROWSER_INTEGER = (1 << 53) - 1
_UUID_REF = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
_LEGACY_STATE_REF = re.compile(_UUID_REF)
_STATE_REF = re.compile(
    rf"({_UUID_REF})-([0-9a-f]{{64}})"
)
PREFLIGHT_KEYS = {"profile"}
LEGACY_PREFLIGHT_KEYS = {"profile", "confirmed_profile_sha256"}
DISCARD_KEYS = {"state_ref", "st_dev", "st_ino"}
RUN_KEYS = {
    "state_ref",
    "profile",
    "confirmed_profile_sha256",
    "gate",
    "confirmed_gate_sha256",
    "authority",
    "confirmed_authority_sha256",
    "site_binding",
    "policy",
    "instrument_acceptance",
}
VALIDATE_KEYS = {
    "state_ref", "profile", "gate", "authority", "site_binding", "policy",
    "instrument_acceptance", "test_load_plan", "verdict_plan",
}
TOKEN_RUN_KEYS = {*VALIDATE_KEYS, "confirmation_token"}
_DIGEST = re.compile(r"[0-9a-f]{64}")


def request_authority() -> bool:
    return runtime.admitted("DDOSPECTOR_LIVE_OUTBOUND")


def _parse(raw: bytes, keys: set[str]) -> dict:
    if len(raw) > MAX_REQUEST_BYTES:
        raise DraftError("LIVE_REQUEST_TOO_LARGE")
    try:
        value = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    if not isinstance(value, dict) or set(value) != keys:
        raise DraftError("LIVE_REQUEST_INVALID")
    return value


def _document(value, code="LIVE_REQUEST_INVALID") -> bytes:
    if not isinstance(value, dict):
        raise DraftError(code)
    try:
        return profile.canonical(value)
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise DraftError(code) from None


def _confirmation(value) -> str:
    if not isinstance(value, str) or _DIGEST.fullmatch(value) is None:
        raise DraftError("LIVE_REQUEST_INVALID")
    return value


def _state_root() -> str:
    root = os.environ.get("DDOSPECTOR_LIVE_STATE_ROOT", "")
    if (
        not root
        or not root.startswith("/")
        or "\x00" in root
        or len(root.encode("utf-8")) > 4096
        or any(part in {"", ".", ".."} for part in root[1:].split("/"))
    ):
        raise DraftError("LIVE_STATE_UNAVAILABLE")
    return root


def _open_root() -> tuple[int, str]:
    root = _state_root()
    try:
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise DraftError("LIVE_STATE_UNAVAILABLE") from None
    try:
        value = os.fstat(fd)
    except OSError:
        try:
            os.close(fd)
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
        raise DraftError("LIVE_STATE_UNAVAILABLE") from None
    if not stat.S_ISDIR(value.st_mode) or value.st_uid != os.geteuid() or value.st_mode & 0o077:
        try:
            os.close(fd)
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
        raise DraftError("LIVE_STATE_UNAVAILABLE")
    return fd, root


def _state_profile(state_ref: str) -> str:
    if not isinstance(state_ref, str):
        raise DraftError("LIVE_REQUEST_INVALID")
    matched = _STATE_REF.fullmatch(state_ref)
    if matched is None:
        raise DraftError("LIVE_REQUEST_INVALID")
    return matched.group(2)


def _prepared_count(root_fd: int) -> int:
    count = 0
    try:
        names = os.listdir(root_fd)
    except OSError:
        raise DraftError("LIVE_STATE_UNAVAILABLE") from None
    for name in names:
        legacy = _LEGACY_STATE_REF.fullmatch(name) is not None
        if not legacy and _STATE_REF.fullmatch(name) is None:
            continue
        child = None
        try:
            child = os.open(
                name,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                dir_fd=root_fd,
            )
            value = os.fstat(child)
            empty = not os.listdir(child)
            if value.st_uid == os.geteuid() and empty:
                if legacy or time() - value.st_mtime > MAX_PREPARED_AGE_SECONDS:
                    retiring, child = child, None
                    os.close(retiring)
                    os.rmdir(name, dir_fd=root_fd)
                    os.fsync(root_fd)
                else:
                    count += 1
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
        finally:
            if child is not None:
                try:
                    os.close(child)
                except OSError:
                    raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
    return count


def preflight(raw: bytes) -> dict:
    if not request_authority():
        raise DraftError("LIVE_NOT_AVAILABLE")
    if len(raw) > MAX_REQUEST_BYTES:
        raise DraftError("LIVE_REQUEST_TOO_LARGE")
    try:
        value = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    if not isinstance(value, dict) or frozenset(value) not in {
        frozenset(PREFLIGHT_KEYS), frozenset(LEGACY_PREFLIGHT_KEYS)
    }:
        raise DraftError("LIVE_REQUEST_INVALID")
    raw_profile = _document(value["profile"])
    evaluated = profile.evaluate(raw_profile)
    if evaluated["status"] != "CONFIG_VALID_NO_NETWORK":
        raise DraftError("LIVE_REQUEST_INVALID")
    if "confirmed_profile_sha256" in value and (
        _confirmation(value["confirmed_profile_sha256"]) != evaluated["profile_sha256"]
    ):
        raise DraftError("LIVE_PROFILE_NOT_CONFIRMED")

    fd, root = _open_root()
    try:
        prepared_count = _prepared_count(fd)
    except DraftError:
        try:
            os.close(fd)
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
        raise
    if prepared_count >= MAX_PREPARED_STATES:
        try:
            os.close(fd)
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
        raise DraftError("LIVE_PREPARED_LIMIT")
    state_ref = f"{uuid4()}-{evaluated['profile_sha256']}"
    directory_created = False
    failure = None
    try:
        os.mkdir(state_ref, mode=0o700, dir_fd=fd)
        directory_created = True
        os.fsync(fd)
        created = os.stat(state_ref, dir_fd=fd, follow_symlinks=False)
        if created.st_dev > MAX_BROWSER_INTEGER or created.st_ino > MAX_BROWSER_INTEGER:
            failure = "LIVE_STATE_IDENTITY_UNSAFE"
    except OSError:
        failure = "LIVE_STATE_UNAVAILABLE"
    try:
        os.close(fd)
    except OSError:
        failure = "LIVE_STATE_COMMIT_UNCERTAIN"
    if failure is not None:
        cleanup_failed = False
        if directory_created:
            try:
                cleanup_fd, _ = _open_root()
                try:
                    os.rmdir(state_ref, dir_fd=cleanup_fd)
                    os.fsync(cleanup_fd)
                finally:
                    os.close(cleanup_fd)
            except (OSError, DraftError):
                cleanup_failed = True
        raise DraftError(
            "LIVE_STATE_COMMIT_UNCERTAIN" if cleanup_failed else failure
        )
    state_directory = str(Path(root) / state_ref)
    return {
        "status": "PREPARED",
        "state_ref": state_ref,
        "state_directory": state_directory,
        "st_dev": created.st_dev,
        "st_ino": created.st_ino,
        "profile_sha256": evaluated["profile_sha256"],
        "authority_scope": "LOCAL_BASELINE_CALLBACK_ONLY",
        "network_io_performed": False,
    }


def discard(raw: bytes, route_state_ref: str | None = None) -> dict:
    if not request_authority():
        raise DraftError("LIVE_NOT_AVAILABLE")
    value = _parse(raw, DISCARD_KEYS)
    state_ref = value["state_ref"]
    _state_profile(state_ref)
    if route_state_ref is not None and route_state_ref != state_ref:
        raise DraftError("LIVE_STATE_MISMATCH")
    if type(value["st_dev"]) is not int or type(value["st_ino"]) is not int:
        raise DraftError("LIVE_REQUEST_INVALID")
    root_fd, _ = _open_root()
    child_fd = None
    try:
        child_fd = os.open(
            state_ref,
            os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
            dir_fd=root_fd,
        )
        child = os.fstat(child_fd)
        if (
            child.st_uid != os.geteuid()
            or child.st_mode & 0o077
            or (child.st_dev, child.st_ino) != (value["st_dev"], value["st_ino"])
        ):
            raise DraftError("LIVE_STATE_MISMATCH")
        if os.listdir(child_fd):
            raise DraftError("LIVE_STATE_NOT_EMPTY")
        retiring, child_fd = child_fd, None
        os.close(retiring)
        os.rmdir(state_ref, dir_fd=root_fd)
        os.fsync(root_fd)
    except DraftError:
        raise
    except OSError:
        raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
    finally:
        if child_fd is not None:
            with suppress(OSError):
                os.close(child_fd)
        try:
            os.close(root_fd)
        except OSError:
            raise DraftError("LIVE_STATE_COMMIT_UNCERTAIN") from None
    return {"status": "DISCARDED", "state_ref": state_ref}


def _state_directory(state_ref) -> str:
    _state_profile(state_ref)
    return str(Path(_state_root()) / state_ref)


def _status(code: str) -> int:
    if code in {
        "STATE_DIRECTORY_IO_ERROR",
        "RECORD_IO_ERROR",
        "RETIREMENT_UNCERTAIN",
        "OWNERSHIP_LOST",
    }:
        return 503
    if code in {
        "INVALID_PROFILE",
        "PROFILE_TOO_LARGE",
        "SITE_CONFIGURATION_REQUIRED",
        "INVALID_GATE",
        "GATE_TOO_LARGE",
        "POLICY_SHAPE_INVALID",
        "INSTRUMENT_ACCEPTANCE_INVALID",
        "INSTRUMENT_ACCEPTANCE_TOO_LARGE",
        "TEST_LOAD_PLAN_INVALID",
        "VERDICT_PLAN_INVALID",
    }:
        return 422
    return 409


def _refusal(failure) -> JSONResponse:
    code = getattr(failure, "code", "LIVE_NOT_AVAILABLE")
    return JSONResponse(status_code=_status(code), content={"status": "REFUSED", "code": code})


def _bundle_binding(value: dict) -> str:
    try:
        return hashlib.sha256(profile.canonical(value)).hexdigest()
    except (TypeError, ValueError, UnicodeError, RecursionError):
        raise DraftError("LIVE_REQUEST_INVALID") from None


def _confirmed_actor(value: str | None) -> str:
    if type(value) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,342}", value):
        raise DraftError("LIVE_REQUEST_INVALID")
    try:
        encoded = value + "=" * ((4 - len(value) % 4) % 4)
        raw = urlsafe_b64decode(encoded.encode("ascii"))
        if len(raw) > 256:
            raise ValueError
        canonical = urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
        if canonical != value:
            raise ValueError
        actor = raw.decode("utf-8", errors="strict")
    except (ValueError, UnicodeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    if not 1 <= len(actor) <= 64 or any(
        0xD800 <= ord(character) <= 0xDFFF for character in actor
    ):
        raise DraftError("LIVE_REQUEST_INVALID")
    return actor


def validate_execution(raw: bytes, confirmations, confirmed_by: str | None = None) -> dict:
    if not request_authority():
        raise DraftError("LIVE_NOT_AVAILABLE")
    confirmed_by = _confirmed_actor(confirmed_by)
    value = _parse(raw, VALIDATE_KEYS)
    raw_profile = _document(value["profile"])
    raw_gate = _document(value["gate"])
    raw_authority = _document(value["authority"])
    state_profile = _state_profile(value["state_ref"])
    state_directory = _state_directory(value["state_ref"])
    evaluated = profile.evaluate(raw_profile)
    if evaluated["status"] != "CONFIG_VALID_NO_NETWORK":
        raise DraftError("LIVE_REQUEST_INVALID")
    if evaluated["profile_sha256"] != state_profile:
        raise DraftError("LIVE_STATE_MISMATCH")
    if not isinstance(value["site_binding"], dict) or not isinstance(value["policy"], dict):
        raise DraftError("LIVE_REQUEST_INVALID")
    now_ms = int(time_ns() // 1_000_000)
    try:
        accepted = live_gate.evaluate(
            raw_gate,
            confirmed_gate_sha256=hashlib.sha256(raw_gate).hexdigest(),
            profile_sha256=state_profile,
            site_binding=value["site_binding"],
            target_ipv4=value["profile"]["target"]["connect_ipv4"],
            now_ms=now_ms,
        )
        live.validate_policy(value["policy"])
        request_plan = live.build_request_plan(
            profile_budget=value["profile"]["budget"],
            approved_total=accepted["approved_total_requests"],
            test_load_plan=value["test_load_plan"],
        )
        load_plan = request_plan["test_load_plan"]
        verdict_plan = live.validate_verdict_plan(value["verdict_plan"])
        live.validate_verdict_scope(verdict_plan, load_plan, value["policy"])
        acceptance = value["instrument_acceptance"]
        if acceptance is not None:
            live.parse_instrument_acceptance(
                _document(acceptance), accepted_gate=accepted, now_ms=now_ms
            )
        if load_plan is not None and acceptance is None:
            raise live.LiveError("INSTRUMENT_NOT_ACCEPTED")
        grant = live_authority.parse(raw_authority)
        live_authority.bind(
            grant,
            hashlib.sha256(raw_authority).hexdigest(),
            state_profile,
            value["profile"]["budget"],
            state_directory,
            value["site_binding"],
        )
        live_authority.validate_time(grant, now_ms)
    except (KeyError, TypeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    except (live_gate.GateError, live.LiveError, live_authority.AuthorityError) as failure:
        raise DraftError(failure.code) from None
    return confirmations.validate(
        kind="LIVE_EXECUTE",
        binding=_bundle_binding(value),
        expected_confirmed_by=confirmed_by,
        summary={
            "confirmed_by": confirmed_by,
            "request": value,
            "request_plan": {
                "baseline_attempts_reserved": request_plan["baseline_attempts_reserved"],
                "test_load_requests": request_plan["test_load_requests"],
                "approved_total_requests": accepted["approved_total_requests"],
                "deterministic_verdict": verdict_plan is not None,
            },
        },
        max_summary_bytes=MAX_CONFIRMATION_SUMMARY_BYTES,
    )


def execute(raw: bytes, confirmations=None):
    if not request_authority():
        raise DraftError("LIVE_NOT_AVAILABLE")
    if len(raw) > MAX_REQUEST_BYTES:
        raise DraftError("LIVE_REQUEST_TOO_LARGE")
    try:
        parsed = strict_json(raw)
    except (ValueError, RecursionError, UnicodeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    permitted = (
        {frozenset(TOKEN_RUN_KEYS)}
        if confirmations is not None
        else {frozenset(RUN_KEYS)}
    )
    if not isinstance(parsed, dict) or frozenset(parsed) not in permitted:
        raise DraftError("LIVE_REQUEST_INVALID")
    value = parsed
    raw_profile = _document(value["profile"])
    raw_gate = _document(value["gate"])
    raw_authority = _document(value["authority"])
    confirmation_token = None
    confirmation_binding = None
    if "confirmation_token" in value:
        if confirmations is None or not isinstance(value["confirmation_token"], str):
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        bundle = {key: value[key] for key in VALIDATE_KEYS}
        confirmation_token = value["confirmation_token"]
        confirmation_binding = _bundle_binding(bundle)
        confirmed_profile = hashlib.sha256(raw_profile).hexdigest()
        confirmed_gate = hashlib.sha256(raw_gate).hexdigest()
        confirmed_authority = hashlib.sha256(raw_authority).hexdigest()
    else:
        confirmed_profile = _confirmation(value["confirmed_profile_sha256"])
        confirmed_gate = _confirmation(value["confirmed_gate_sha256"])
        confirmed_authority = _confirmation(value["confirmed_authority_sha256"])
    if not isinstance(value["site_binding"], dict) or not isinstance(value["policy"], dict):
        raise DraftError("LIVE_REQUEST_INVALID")
    acceptance = value["instrument_acceptance"]
    if acceptance is not None:
        acceptance = _document(acceptance)
    state_profile = _state_profile(value["state_ref"])
    state_directory = _state_directory(value["state_ref"])

    evaluated = profile.evaluate(raw_profile)
    if evaluated["status"] != "CONFIG_VALID_NO_NETWORK":
        return _refusal(live.LiveError(evaluated["code"]))
    if confirmed_profile != evaluated["profile_sha256"]:
        raise DraftError("LIVE_PROFILE_NOT_CONFIRMED")
    if state_profile != confirmed_profile:
        raise DraftError("LIVE_STATE_MISMATCH")
    accepted_unix_ms = int(time_ns() // 1_000_000)
    try:
        accepted = live_gate.evaluate(
            raw_gate,
            confirmed_gate_sha256=confirmed_gate,
            profile_sha256=confirmed_profile,
            site_binding=value["site_binding"],
            target_ipv4=value["profile"]["target"]["connect_ipv4"],
            now_ms=accepted_unix_ms,
        )
        live.validate_policy(value["policy"])
        if acceptance is not None:
            live.parse_instrument_acceptance(
                acceptance,
                accepted_gate=accepted,
                now_ms=accepted_unix_ms,
            )
        grant = live_authority.parse(raw_authority)
        live_authority.bind(
            grant,
            confirmed_authority,
            state_profile,
            value["profile"]["budget"],
            state_directory,
            value["site_binding"],
        )
        live_authority.validate_time(grant, accepted_unix_ms)
    except (KeyError, TypeError):
        raise DraftError("LIVE_REQUEST_INVALID") from None
    except (live_gate.GateError, live.LiveError, live_authority.AuthorityError) as failure:
        return _refusal(failure)

    if confirmation_token is not None:
        if confirmations is None or confirmation_binding is None:
            raise DraftError("OPERATOR_CONFIRMATION_INVALID")
        confirmations.verify(
            confirmation_token,
            kind="LIVE_EXECUTE",
            binding=confirmation_binding,
        )

    confirmation_consumed = False

    def consume_confirmation():
        nonlocal confirmation_consumed
        if confirmation_token is not None:
            if confirmations is None or confirmation_binding is None:
                raise DraftError("OPERATOR_CONFIRMATION_INVALID")
            confirmations.consume(
                confirmation_token,
                kind="LIVE_EXECUTE",
                binding=confirmation_binding,
            )
            confirmation_consumed = True

    owner = None
    finished = False
    failure = None
    cleanup_confirmed = True
    execution_response = None
    try:
        owner = session.SessionOwner.admit(
            raw_profile,
            confirmed_profile,
            state_directory,
            raw_authority=raw_authority,
            confirmed_authority_sha256=confirmed_authority,
            site_binding=value["site_binding"],
            before_claim=consume_confirmation if confirmation_token is not None else None,
        )
        result = live.run_vertical(
            owner,
            raw_profile=raw_profile,
            gate_raw=raw_gate,
            confirmed_gate_sha256=confirmed_gate,
            site_binding=value["site_binding"],
            policy=value["policy"],
            instrument_acceptance=acceptance,
            test_load_plan=value.get("test_load_plan"),
            verdict_plan=value.get("verdict_plan"),
            now_ms=accepted_unix_ms,
        )
        settlement = owner.finish()
        terminal_code = result.get("baseline_outcome")
        if terminal_code not in {"EXPIRED", "CANCELLED", "SESSION_CLOSED"}:
            terminal_code = next(
                (
                    stage["outcome"] for stage in result.get("stages", [])
                    if stage.get("stage") == "TEST_LOAD"
                    and stage.get("outcome") in {"EXPIRED", "CANCELLED", "SESSION_CLOSED"}
                ),
                None,
            )
        terminal_state = {
            "EXPIRED": "EXPIRED",
            "CANCELLED": "CANCELLED",
            "SESSION_CLOSED": "FAILED",
        }.get(terminal_code)
        ordinary = (
            terminal_state is None
            and
            settlement["code"] is None
            and settlement["state"] in {"COMPLETED", "INCOMPLETE"}
        )
        terminal = (
            terminal_state is not None
            and settlement["state"] == terminal_state
            and settlement["code"] == terminal_code
        )
        if (
            not settlement["retired"]
            or settlement["cleanup_uncertain"]
            or not (ordinary or terminal)
        ):
            raise live.LiveError("RETIREMENT_UNCERTAIN")
        execution_response = {"status": "EXECUTED", "session": settlement, **result}
        finished = True
    except Exception as caught:
        if confirmation_consumed:
            failure = live.LiveError("RETIREMENT_UNCERTAIN")
        elif isinstance(caught, (session.SessionError, live.LiveError)):
            failure = (
                live.LiveError("RETIREMENT_UNCERTAIN")
                if isinstance(caught, session.SessionError) and caught.cleanup_uncertain
                else caught
            )
        else:
            raise
    finally:
        if owner is not None and not finished:
            try:
                cleanup_confirmed = owner.close()
            except Exception:
                if confirmation_consumed:
                    cleanup_confirmed = False
                else:
                    raise
    if failure is not None:
        if not cleanup_confirmed:
            failure = live.LiveError("RETIREMENT_UNCERTAIN")
        if confirmation_consumed:
            return JSONResponse(
                status_code=503,
                content={"status": "REFUSED", "code": "LIVE_EFFECT_UNKNOWN"},
            )
        return _refusal(failure)
    return execution_response
