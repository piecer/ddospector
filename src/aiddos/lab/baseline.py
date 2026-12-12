"""Bounded baseline execution over an admitted local session; BASELINE_ONLY scope.

Transport happens only here: one request per attempt, on the profile's own target,
with the profile's own budget. Nothing in this module can mint approval, follow a
redirect, build an unverified TLS context, retry, or produce a defense verdict.
"""

import hashlib
import re
import socket
import ssl
import time

from aiddos.lab import profile, session

MAX_HEADER_BYTES = 16384
MAX_BODY_BYTES = 32768
MAX_DIAGNOSTIC_BYTES = 4096

_CODES = frozenset({
    'BASELINE_NOT_ADMITTED', 'BASELINE_ALREADY_EXECUTED', 'BASELINE_ATTEMPTS_REQUEST_INVALID',
    'BASELINE_CA_UNAVAILABLE', 'BASELINE_SOURCE_BIND_FAILED',
    'BASELINE_TLS_VERIFICATION_FAILED', 'BASELINE_HEADER_LIMIT', 'BASELINE_BODY_LIMIT',
    'BASELINE_UNSUPPORTED_TRANSFER', 'BASELINE_REDIRECT_NOT_ACCEPTABLE',
    'BASELINE_STATUS_MISMATCH', 'BASELINE_BODY_DIGEST_MISMATCH',
    'BASELINE_TRANSPORT_FAILED', 'BASELINE_CANCELLED', 'BUDGET_EXHAUSTED', 'EXPIRED',
    'RECORD_IO_ERROR',
})

_RESULT_LEAF = 'baseline-result.json'

# A fault inside one attempt is terminal; only a criterion mismatch may consume a
# further attempt that the budget gate actually grants.
_TERMINAL_OUTCOMES = frozenset({
    'BASELINE_HEADER_LIMIT', 'BASELINE_BODY_LIMIT', 'BASELINE_UNSUPPORTED_TRANSFER',
    'BASELINE_REDIRECT_NOT_ACCEPTABLE', 'BASELINE_TLS_VERIFICATION_FAILED',
    'BASELINE_CA_UNAVAILABLE', 'BASELINE_SOURCE_BIND_FAILED',
    'BASELINE_TRANSPORT_FAILED', 'EXPIRED',
})


class BaselineError(Exception):
    """Closed, sanitized failure; the raw exception is never carried out."""

    def __init__(self, code):
        self.code = code if type(code) is str and code in _CODES else 'BASELINE_TRANSPORT_FAILED'
        super().__init__(self.code)

    def __str__(self):
        return self.code


def tls_context(ca_file):
    """Verified client context only; check_hostname and CERT_REQUIRED are never relaxed."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cafile=ca_file)
    return context


def _arm(sock, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    sock.settimeout(remaining)


def _read_headers(sock, cap, deadline):
    """Header block is scanned while reading; the terminator boundary is preserved."""
    received = bytearray()
    while True:
        if deadline - time.monotonic() <= 0:
            return bytes(received), b'', 'DEADLINE'
        want = min(4096, cap + 1 - len(received))
        if want <= 0:
            return bytes(received), b'', 'OVER_CAP'
        _arm(sock, deadline)
        part = sock.recv(want)
        if not part:
            return bytes(received), b'', 'EOF'
        received += part
        if len(received) > cap:
            return bytes(received), b'', 'OVER_CAP'
        position = received.find(b'\r\n\r\n')
        if position >= 0:
            end = position + 4
            return bytes(received[:end]), bytes(received[end:]), 'STOP'


def _read_body(sock, cap, deadline, carried, content_length=None):
    """Read a declared body exactly, or EOF-delimited bytes up to cap + 1."""
    received = bytearray(carried)
    if content_length is not None:
        if content_length > cap or len(received) > content_length:
            return bytes(received), 'OVER_CAP'
        while len(received) < content_length:
            if deadline - time.monotonic() <= 0:
                return bytes(received), 'DEADLINE'
            _arm(sock, deadline)
            part = sock.recv(min(4096, content_length - len(received)))
            if not part:
                return bytes(received), 'EOF'
            received += part
        return bytes(received), 'LENGTH'
    while True:
        if len(received) > cap:
            return bytes(received), 'OVER_CAP'
        if deadline - time.monotonic() <= 0:
            return bytes(received), 'DEADLINE'
        want = min(4096, cap + 1 - len(received))
        if want <= 0:
            return bytes(received), 'OVER_CAP'
        _arm(sock, deadline)
        part = sock.recv(want)
        if not part:
            return bytes(received), 'EOF'
        received += part


def _headers(block):
    lines = block.split(b'\r\n')
    status_line, fields = lines[0], lines[1:]
    matched = re.fullmatch(rb'HTTP/1\.[01] ([1-5][0-9]{2})(?: [\x20-\x7e]*)?', status_line)
    if matched is None:
        return None, {}
    headers = {}
    for line in fields:
        if not line:
            continue
        if b':' not in line:
            return None, {}
        name, value = line.split(b':', 1)
        if re.fullmatch(rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name) is None:
            return None, {}
        try:
            key = name.decode('ascii').lower()
            raw_value = value.strip(b' \t')
            if any(byte < 0x20 and byte != 0x09 or byte == 0x7f for byte in raw_value):
                return None, {}
            decoded = raw_value.decode('ascii')
        except UnicodeError:
            return None, {}
        if key in headers:
            if key in {"content-length", "transfer-encoding"}:
                return None, {}
            headers[key] = f"{headers[key]}, {decoded}"
        else:
            headers[key] = decoded
    return int(matched.group(1)), headers


def _payload(value):
    """The record body, excluding the fields the session record path always binds."""
    return {key: item for key, item in value.items()
            if key not in {'kind', 'schema_version', 'authority_sha256', 'profile_sha256'}}


def _observation(owner, permit, fields):
    return dict(schema_version=2, kind='BASELINE_ATTEMPT_MEASUREMENT',
                authority_sha256=owner.authority_sha256,
                profile_sha256=owner.profile_sha256, attempt=permit.attempt, **fields)


def _attempt(owner, permit):
    values = permit.profile
    target, source, expected = values['target'], values['source'], values['expected']
    entry = time.monotonic()
    deadline = permit.deadline
    fields = dict(outcome=None, target_sha256=hashlib.sha256(profile.canonical(target)).hexdigest(),
                  request_line_sha256=hashlib.sha256(profile.canonical(
                      {'method': 'GET', 'path': target['path'], 'http_host': target['http_host']}
                  )).hexdigest(),
                  http_status=None, response_header_bytes=0, response_body_bytes=0,
                  body_sha256=None, elapsed_ms=0, tls_verified=False,
                  redirect_observed=False, socket_retired=False)

    if target['scheme'] == 'https':
        # The CA is consulted at execution time; an unreadable chain refuses before any socket.
        try:
            with open(target['ca_file'], 'rb') as handle:
                handle.read(1)
        except OSError:
            fields['outcome'] = 'BASELINE_CA_UNAVAILABLE'
            fields['elapsed_ms'] = int((time.monotonic() - entry) * 1000)
            return fields

    sock = None
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(max(0.0, deadline - entry))
        try:
            sock.bind((source['bind_ipv4'], 0))
            if not hasattr(socket, 'SO_BINDTODEVICE'):
                raise OSError
            sock.setsockopt(
                socket.SOL_SOCKET,
                socket.SO_BINDTODEVICE,
                source['interface'].encode('ascii') + b'\0',
            )
        except OSError:
            fields['outcome'] = 'BASELINE_SOURCE_BIND_FAILED'
            return fields
        _arm(sock, deadline)
        sock.connect((target['connect_ipv4'], target['port']))
        if target['scheme'] == 'https':
            context = tls_context(target['ca_file'])
            _arm(sock, deadline)
            sock = context.wrap_socket(sock, server_hostname=target['http_host'])
            fields['tls_verified'] = True
        line = (
            f"GET {target['path']} HTTP/1.1\r\n"
            f"Host: {target['http_host']}\r\n"
            "Connection: close\r\n\r\n"
        )
        request = line.encode('ascii')
        _arm(sock, deadline)
        sock.sendall(request)

        block, carried, status = _read_headers(sock, MAX_HEADER_BYTES, deadline)
        fields['response_header_bytes'] = len(block)
        if status == 'OVER_CAP':
            fields['outcome'] = 'BASELINE_HEADER_LIMIT'
        elif status == 'DEADLINE':
            fields['outcome'] = 'EXPIRED'
        elif status == 'EOF':
            fields['outcome'] = 'BASELINE_TRANSPORT_FAILED'
        else:
            code, headers = _headers(block)
            if code is None:
                fields['outcome'] = 'BASELINE_TRANSPORT_FAILED'
            else:
                fields['http_status'] = code
                fields['redirect_observed'] = 300 <= code < 400
                if fields['redirect_observed']:
                    fields['outcome'] = 'BASELINE_REDIRECT_NOT_ACCEPTABLE'
                elif 'transfer-encoding' in headers:
                    fields['outcome'] = 'BASELINE_UNSUPPORTED_TRANSFER'
                else:
                    length = headers.get('content-length')
                    if length is not None and (
                        len(length) > len(str(MAX_BODY_BYTES))
                        or not length.isdigit()
                        or int(length) > MAX_BODY_BYTES
                    ):
                        fields['outcome'] = 'BASELINE_BODY_LIMIT'
                    else:
                        body, state = _read_body(
                            sock,
                            MAX_BODY_BYTES,
                            deadline,
                            carried,
                            None if length is None else int(length),
                        )
                        fields['response_body_bytes'] = len(body)
                        if state == 'OVER_CAP':
                            fields['outcome'] = 'BASELINE_BODY_LIMIT'
                        elif state in {'DEADLINE', 'EOF'} and length is not None:
                            fields['outcome'] = ('EXPIRED' if state == 'DEADLINE'
                                                 else 'BASELINE_TRANSPORT_FAILED')
                        elif state == 'DEADLINE':
                            fields['outcome'] = 'EXPIRED'
                        else:
                            fields['body_sha256'] = hashlib.sha256(body).hexdigest()
                            if code != expected['http_status']:
                                fields['outcome'] = 'BASELINE_STATUS_MISMATCH'
                            elif (expected['body_sha256'] is not None
                                  and fields['body_sha256'] != expected['body_sha256']):
                                fields['outcome'] = 'BASELINE_BODY_DIGEST_MISMATCH'
                            else:
                                fields['outcome'] = 'BASELINE_SUCCEEDED'
    except ssl.SSLCertVerificationError:
        # Verification failure closes the attempt; there is no unverified fallback.
        if fields['outcome'] is None:
            fields['outcome'] = 'BASELINE_TLS_VERIFICATION_FAILED'
    except TimeoutError:
        if fields['outcome'] is None:
            fields['outcome'] = 'EXPIRED'
    except OSError:
        if fields['outcome'] is None:
            fields['outcome'] = 'BASELINE_TRANSPORT_FAILED'
    finally:
        fields['elapsed_ms'] = int((time.monotonic() - entry) * 1000)
        if sock is not None:
            retiring, sock = sock, None
            try:
                retiring.close()
            except OSError:
                fields['outcome'] = 'BASELINE_TRANSPORT_FAILED'
                fields['socket_retired'] = False
            else:
                fields['socket_retired'] = True
    if fields['outcome'] is None:
        fields['outcome'] = 'EXPIRED'
    return fields


def execute(owner, attempts=1):
    """Run the admitted profile against its own target; the response decides the outcome.

    No attempt is taken on its own: the caller states how many attempts the run may
    use, and every one of them passes the session's rate and budget gates.
    """
    if not isinstance(owner, session.SessionOwner):
        raise BaselineError('BASELINE_NOT_ADMITTED')
    if type(attempts) is not int or not 1 <= attempts <= 3:
        raise BaselineError('BASELINE_ATTEMPTS_REQUEST_INVALID')
    if owner.leaf_exists(_RESULT_LEAF):
        raise BaselineError('BASELINE_ALREADY_EXECUTED')

    observations = []
    entries = []
    values = None
    outcome = None

    def action(permit):
        nonlocal values
        values = permit.profile
        entries.append(time.monotonic())
        observations.append(_observation(owner, permit, _attempt(owner, permit)))

    while outcome is None and attempts > 0:
        try:
            owner.run_attempt(action)
        except session.SessionError as failure:
            if failure.code in ('BUDGET_EXHAUSTED', 'EXPIRED', 'CANCELLED', 'SESSION_CLOSED',
                                'RATE_LIMITED'):
                outcome = failure.code
                break
            raise BaselineError(failure.code) from None
        # A fault inside one attempt is never retried inside that attempt; only a
        # criterion mismatch may consume a further attempt the caller requested.
        last = observations[-1]['outcome']
        if last in _TERMINAL_OUTCOMES or last == 'BASELINE_SUCCEEDED':
            outcome = last
            break
        attempts -= 1
        if attempts <= 0:
            outcome = last
            break
        gap = time.monotonic() - entries[-1]
        wait = values['budget']['min_interval_ms'] / 1000 - gap
        if wait > 0:
            if wait >= owner.remaining_seconds():
                # No second attempt entered and the deadline has not elapsed.
                # Preserve the last measured outcome instead of inventing a
                # terminal session state that the owner did not observe.
                outcome = last
                break
            time.sleep(wait)

    gate = 0
    for index in range(1, len(entries)):
        gate = max(gate, int((entries[index] - entries[index - 1]) * 1000))
    result = dict(schema_version=2, kind='BASELINE_EXECUTION_RESULT',
                  authority_sha256=owner.authority_sha256, profile_sha256=owner.profile_sha256,
                  scope='BASELINE_ONLY', outcome=outcome, attempts_executed=len(observations),
                  attempts_recorded=len(observations),
                  defense_verdict=None, scenario_evaluation='NOT_EVALUATED',
                  attempts=observations,
                  measurement_source=('ACTUAL_RESPONSE_BYTES'
                                      if any(o['http_status'] is not None for o in observations)
                                      else 'NO_RESPONSE_OBSERVED'),
                  rate_gate_observed_ms=gate)
    for observation in observations:
        owner.record(f"baseline-attempt-{observation['attempt']}.json",
                     'BASELINE_ATTEMPT_MEASUREMENT', **_payload(observation))
    owner.record(_RESULT_LEAF, 'BASELINE_EXECUTION_RESULT', **_payload(result))
    return result
