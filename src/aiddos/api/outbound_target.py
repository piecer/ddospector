"""Bounded hostname resolution before synchronous HTTP transports.

The resolver runs without application credentials, is killed on its own deadline, and returns one
literal address. HTTPX then receives that IP while retaining the original Host and TLS SNI.
"""

import ipaddress
import json
import os
import subprocess
import sys
from urllib.parse import urlsplit, urlunsplit

import idna

from .errors import DraftError

RESOLVE_SECONDS = 2
_RESOLVER = """
import json, socket, sys
host, port = sys.argv[1], int(sys.argv[2])
items = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
seen = []
for item in items:
    address = item[4][0]
    if address not in seen:
        seen.append(address)
print(json.dumps(seen, separators=(",", ":")))
"""


def resolved_target(value: str, timeout_code: str, unavailable_code: str):
    url = urlsplit(value)
    hostname = url.hostname
    if hostname is None:
        raise DraftError(unavailable_code)
    try:
        ipaddress.ip_address(hostname)
        return value, {}, {}
    except ValueError:
        pass
    port = url.port or (443 if url.scheme == "https" else 80)
    try:
        ascii_hostname = idna.encode(
            hostname,
            uts46=True,
            transitional=False,
        ).decode("ascii")
        completed = subprocess.run(
            [sys.executable, "-I", "-c", _RESOLVER, ascii_hostname, str(port)],
            check=True,
            capture_output=True,
            text=True,
            timeout=RESOLVE_SECONDS,
            env={"PATH": os.environ.get("PATH", "")},
        )
        addresses = json.loads(completed.stdout)
        if not isinstance(addresses, list) or not addresses:
            raise ValueError
        address = str(ipaddress.ip_address(addresses[0]))
    except subprocess.TimeoutExpired:
        raise DraftError(timeout_code) from None
    except (subprocess.SubprocessError, ValueError, TypeError, UnicodeError,
            json.JSONDecodeError):
        raise DraftError(unavailable_code) from None
    literal = f"[{address}]" if ":" in address else address
    if url.port is not None:
        literal = f"{literal}:{url.port}"
    target = urlunsplit((url.scheme, literal, url.path, url.query, ""))
    host = ascii_hostname
    if url.port is not None:
        host = f"{host}:{url.port}"
    return target, {"Host": host}, {"sni_hostname": ascii_hostname}


def stream(client, method: str, target: str, *, headers: dict,
           timeout_code: str, unavailable_code: str, **kwargs):
    resolved, host, extensions = resolved_target(target, timeout_code, unavailable_code)
    return client.stream(
        method,
        resolved,
        headers={**headers, **host},
        extensions=extensions,
        **kwargs,
    )
