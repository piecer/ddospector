import json
import subprocess

import pytest

from aiddos.api.errors import DraftError
from aiddos.api.outbound_target import resolved_target, stream


def test_literal_ip_skips_the_resolver():
    target, headers, extensions = resolved_target(
        "http://127.0.0.1:1234/v1", "TIMEOUT", "UNAVAILABLE"
    )
    assert target == "http://127.0.0.1:1234/v1"
    assert headers == extensions == {}


def test_bounded_resolver_preserves_original_host_and_sni(monkeypatch):
    completed = subprocess.CompletedProcess([], 0, json.dumps(["192.0.2.10"]), "")
    monkeypatch.setattr(subprocess, "run", lambda *args, **kwargs: completed)
    target, headers, extensions = resolved_target(
        "https://models.example.test:8443/v1", "TIMEOUT", "UNAVAILABLE"
    )
    assert target == "https://192.0.2.10:8443/v1"
    assert headers == {"Host": "models.example.test:8443"}
    assert extensions == {"sni_hostname": "models.example.test"}

    class Client:
        def stream(self, method, url, **kwargs):
            return method, url, kwargs

    assert stream(
        Client(),
        "POST",
        "https://models.example.test:8443/v1",
        headers={"Accept": "application/json"},
        timeout_code="TIMEOUT",
        unavailable_code="UNAVAILABLE",
        json={"x": 1},
    ) == (
        "POST",
        "https://192.0.2.10:8443/v1",
        {
            "headers": {"Accept": "application/json", "Host": "models.example.test:8443"},
            "extensions": {"sni_hostname": "models.example.test"},
            "json": {"x": 1},
        },
    )


def test_idna2008_does_not_remap_sharp_s(monkeypatch):
    completed = subprocess.CompletedProcess([], 0, json.dumps(["192.0.2.12"]), "")
    calls = []

    def resolve(command, **kwargs):
        calls.append(command)
        return completed

    monkeypatch.setattr(subprocess, "run", resolve)
    _target, headers, extensions = resolved_target(
        "https://faß.de/v1", "TIMEOUT", "UNAVAILABLE"
    )
    assert calls[0][-2] == "xn--fa-hia.de"
    assert headers == {"Host": "xn--fa-hia.de"}
    assert extensions == {"sni_hostname": "xn--fa-hia.de"}


def test_unicode_hostname_uses_idna_for_resolver_host_and_sni(monkeypatch):
    calls = []

    def resolve(command, **kwargs):
        calls.append(command)
        return subprocess.CompletedProcess(command, 0, json.dumps(["192.0.2.11"]), "")

    monkeypatch.setattr(subprocess, "run", resolve)
    target, headers, extensions = resolved_target(
        "https://münich.example/v1", "TIMEOUT", "UNAVAILABLE"
    )
    assert calls[0][-2] == "xn--mnich-kva.example"
    assert target == "https://192.0.2.11/v1"
    assert headers == {"Host": "xn--mnich-kva.example"}
    assert extensions == {"sni_hostname": "xn--mnich-kva.example"}


def test_resolver_timeout_is_a_sanitized_refusal(monkeypatch):
    def timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired("resolver", 2)

    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(DraftError, match="^AI_INFER_TIMEOUT$"):
        resolved_target(
            "https://models.example.test/v1",
            "AI_INFER_TIMEOUT",
            "AI_INFER_UNAVAILABLE",
        )
