"""AI draft validation only; no credentials, provider clients or execution."""

import ipaddress
import re
from typing import Annotated
from urllib.parse import urlsplit

import httpx2
import idna
from pydantic import AfterValidator, StringConstraints

from .validation import address_literal, checked_text


def literal_text(value: str) -> str:
    checked_text(value)
    if value != value.strip():
        raise ValueError("Surrounding whitespace is not allowed")
    return value


AIIdentifier = Annotated[
    str, StringConstraints(min_length=1, max_length=64, pattern=r"^[a-z][a-z0-9_-]*$")
]
AIName = Annotated[
    str, StringConstraints(min_length=1, max_length=120), AfterValidator(literal_text)
]
AIModel = Annotated[
    str, StringConstraints(min_length=1, max_length=200), AfterValidator(literal_text)
]
CredentialReference = Annotated[
    str, StringConstraints(max_length=64, pattern=r"^(?:[A-Z][A-Z0-9_]*|)$")
]


def credential_transport_safe(value: str) -> bool:
    """Credentials require HTTPS, except for a literal loopback HTTP address."""
    url = urlsplit(value)
    if not value:
        return True
    if url.scheme == "https":
        return True
    if url.scheme != "http" or not url.hostname:
        return False
    try:
        return ipaddress.ip_address(url.hostname).is_loopback
    except ValueError:
        return False


def current_base_url_safe(value: str) -> bool:
    if not value:
        return True
    url = urlsplit(value)
    if url.netloc.startswith("["):
        return True
    try:
        authority = re.fullmatch(r"([^:]+)(?::([0-9]+))?", url.netloc)
        return authority is not None and bool(
            idna.encode(authority[1], uts46=True, transitional=False)
        )
    except (idna.IDNAError, UnicodeError):
        return False


def transport_canonical_base_url(value: str) -> str:
    """Require exact equality with the HTTPX URL used by the actual transport."""
    path = urlsplit(value).path if value else ""
    if (
        not value
        or re.search(r"%(?![0-9A-Fa-f]{2})", value)
        or re.search(r"(?:^|/)(?:(?:\.|%2e)){1,2}(?:/|$)", path, re.IGNORECASE)
    ):
        raise ValueError("Invalid transport endpoint")
    try:
        canonical = str(httpx2.URL(value))
    except httpx2.InvalidURL:
        raise ValueError("Invalid transport endpoint") from None
    if canonical != value:
        raise ValueError("Endpoint must be transport-canonical")
    return value


def current_transport_safe(value: str) -> bool:
    if not value:
        return True
    try:
        transport_canonical_base_url(value)
        return True
    except ValueError:
        return False


def base_url_literal(value: str) -> str:
    if not value:
        return value
    checked_text(value)
    if any(character.isspace() for character in value) or any(c in value for c in "\\?#"):
        raise ValueError("Invalid draft URL")
    url = urlsplit(value)
    if (
        url.scheme not in {"http", "https"}
        or not url.hostname
        or "@" in url.netloc
        or "%" in url.netloc
    ):
        raise ValueError("Expected a credential-free absolute HTTP URL")
    if url.netloc.startswith("["):
        # urlsplit alone accepts trailing junk after a bracketed host.
        authority = re.fullmatch(r"\[([^\]]+)\](?::([0-9]+))?", url.netloc)
        if authority is None:
            raise ValueError("Invalid IPv6 authority")
        ipaddress.IPv6Address(authority[1])
    else:
        authority = re.fullmatch(r"([^:]+)(?::([0-9]+))?", url.netloc)
        if authority is None:
            raise ValueError("Invalid authority")
        # Persisted UI-01 bytes used IDNA2003. Accept those for readback while
        # AISettingsInput separately requires current IDNA2008 for a new PUT.
        try:
            ascii_host = idna.encode(
                authority[1], uts46=True, transitional=False
            ).decode("ascii")
        except idna.IDNAError:
            ascii_host = authority[1].encode("idna").decode("ascii")
        address_literal(ascii_host)
    if url.port is not None and not 1 <= url.port <= 65535:
        raise ValueError("Invalid port")
    return value


AIBaseURL = Annotated[str, StringConstraints(max_length=512), AfterValidator(base_url_literal)]
