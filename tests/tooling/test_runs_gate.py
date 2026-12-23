"""The canonical Runs commands must not report a partial or stale replay as acceptance."""

import hashlib
import json
import os
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


def commands(target):
    return subprocess.check_output(['make', '-n', target], cwd=ROOT, text=True)


def test_runs_requires_a_separate_node_parity_gate():
    package = json.loads((ROOT / 'web/package.json').read_bytes())
    assert 'test:runs-parity' in package['scripts']
    assert package['scripts']['test'] == 'vitest run'
    for target in ('test-runs', 'test'):
        recipe = commands(target)
        assert 'set -eu' in recipe
        order = [recipe.index(part) for part in (
            'tools.runs_gate test', 'export S02_RUNS_INVOCATION="$id"',
            'test-runs-$id.xml', 'pytest tests/runs -q --junitxml="$xml"', 'tools.runs_gate parity',
        )]
        assert order == sorted(order)


def producer(tmp_path):
    # No DB needed to exercise the evidence boundary. This is not a producer pass.
    name = 'test_fresh_offline_client_wire'
    target = tmp_path / 'cases' / (name + '-' + 'a' * 32) / ('aiddos-i0-' + 'b' * 32)
    capture = target / 'application-client-wire'
    capture.mkdir(parents=True)
    wire = b'[{"label":"example","sha256":"abc","expected":"ACCEPT"}]'
    (capture / 'wire.json').write_bytes(wire)
    suite = ET.Element('testsuite', tests='1', skipped='0', failures='0', errors='0')
    case = ET.SubElement(
        suite, 'testcase', name=name, classname='tests.runs.test_offline_client_wire'
    )
    props = ET.SubElement(case, 'properties')
    for key, value in {
        'client_wire_directory': str(capture), 'runs_invocation': 'c' * 32,
        'wire_sha256': hashlib.sha256(wire).hexdigest(),
    }.items():
        ET.SubElement(props, 'property', name=key, value=value)
    return capture, suite, case


@pytest.mark.parametrize('damage', ['skip', 'other-skip', 'duplicate', 'prior', 'wire', 'link'])
def test_refuse_incomplete_or_unbound_capture(tmp_path, damage):
    from tools.runs_gate import capture_for

    capture, suite, case = producer(tmp_path)
    assert capture_for(suite, tmp_path, 'c' * 32) == (capture, (capture / 'wire.json').read_bytes())
    if damage == 'skip':
        ET.SubElement(case, 'skipped')
    elif damage == 'other-skip':
        suite.set('tests', '2')
        ET.SubElement(ET.SubElement(suite, 'testcase', name='other'), 'skipped')
    elif damage == 'duplicate':
        suite.set('tests', '2')
        suite.append(case)
    elif damage == 'prior':
        case.find(".//property[@name='runs_invocation']").set('value', 'd' * 32)
    elif damage == 'wire':
        (capture / 'wire.json').write_bytes(b'[]')
    else:
        old = capture.rename(tmp_path / 'old')
        capture.symlink_to(old, target_is_directory=True)
    with pytest.raises(RuntimeError, match='BLOCKED'):
        capture_for(suite, tmp_path, 'c' * 32)


def test_node_receives_the_digest_verified_against_junit(tmp_path, monkeypatch):
    from tools import runs_gate as gate

    capture, suite, _ = producer(tmp_path)
    wire = capture / 'wire.json'
    original = wire.read_bytes()
    invocation = 'c' * 32
    ET.ElementTree(suite).write(tmp_path / f'test-runs-{invocation}.xml')
    monkeypatch.setenv('S02_RUNS_INVOCATION', invocation)
    monkeypatch.setattr(gate, 'EVIDENCE', tmp_path)
    read = Path.read_bytes
    dispatched = []

    def swap_after_read(path):
        data = read(path)
        if path == wire:
            wire.write_bytes(b'[]')
        return data

    def observe(args, *, env, **kwargs):
        dispatched.append(env['S02_WIRE_SHA256'])
        raise subprocess.CalledProcessError(1, args)

    monkeypatch.setattr(Path, 'read_bytes', swap_after_read)
    monkeypatch.setattr(gate.subprocess, 'run', observe)
    with pytest.raises(subprocess.CalledProcessError):
        gate.parity()
    assert dispatched == [hashlib.sha256(original).hexdigest()]


def test_missing_or_wrong_image_is_blocked_before_work(monkeypatch):
    from types import SimpleNamespace

    from tools import runs_gate as gate

    calls = []

    def absent(self, *args):
        calls.append(args)
        return SimpleNamespace(code=0, timed_out=False, stdout='wrong-image')

    monkeypatch.setattr(gate.h.Docker, 'call', absent)
    monkeypatch.setattr(gate.h.shutil, 'which', lambda *args, **kwargs: '/usr/bin/tool')
    with pytest.raises(RuntimeError, match='BLOCKED: pinned PG image required'):
        gate.prerequisites()
    assert calls == [('image', 'inspect', gate.h.IMAGE, '--format', '{{.Id}}')]


@pytest.mark.parametrize('damage', ['invocation', 'digest', 'missing', 'wrong', 'extra'])
def test_node_exit_zero_is_not_sufficient(tmp_path, damage):
    from tools.runs_gate import check_parity

    capture, _, _ = producer(tmp_path)
    wire = (capture / 'wire.json').read_bytes()
    receipt = tmp_path / 'node.json'
    data = {
        'id': 'd' * 32, 'digest': hashlib.sha256(wire).hexdigest(),
        'results': [{'label': 'http:example', 'sha256': 'abc', 'verdict': 'ACCEPT'}],
    }
    receipt.write_text(json.dumps(data))
    check_parity(receipt, 'd' * 32, wire)
    if damage == 'invocation':
        data['id'] = 'e' * 32
    elif damage == 'digest':
        data['digest'] = '0' * 64
    elif damage == 'missing':
        data['results'].clear()
    elif damage == 'wrong':
        data['results'][0]['verdict'] = 'REJECT'
    else:
        data['results'] *= 2
    receipt.write_text(json.dumps(data))
    with pytest.raises(RuntimeError, match='BLOCKED'):
        check_parity(receipt, 'd' * 32, wire)


def test_browser_gate_keeps_ordinary_and_requires_both_owned_paths():
    web = commands('test-e2e-web')
    assert 'npm --prefix web run test:e2e' in web and 'verify_' not in web
    full = commands('test-e2e')
    order = [full.index(s) for s in (
        'tools.runs_gate browser', 'npm --prefix web run build',
        'npm --prefix web run test:e2e', 'verify_client_wire.py', '--recovery-ui',
        '--layout-ui', 'verify_replay_ui.py', '--pipeline',
    )]
    assert order == sorted(order)
    assert '--output' in full and '|| true' not in full


def test_web_checks_own_the_parity_configuration():
    config = json.loads((ROOT / 'web/tsconfig.json').read_bytes())
    lint = json.loads((ROOT / 'web/package.json').read_bytes())['scripts']['lint']
    for path in ('tests/runs-parity', 'vitest.runs-parity.config.ts', 'playwright.runs*.config.ts'):
        assert path in config['include'] and path in lint


@pytest.mark.parametrize('key', ['DDOSPECTOR_RUN_DB_SOCKET', 'AIDDOS_RUN_DB_SOCKET'])
def test_ordinary_browser_refuses_ambient_database_before_collection(key, tmp_path):
    # Collection must stop before any actual listener or database is needed.
    node = ROOT / 'web/node_modules/playwright/cli.js'
    result = subprocess.run(
        ['node', str(node), 'test', '--list'], cwd=ROOT / 'web', timeout=30,
        env={'PATH': os.environ['PATH'], 'HOME': str(tmp_path), 'TMPDIR': str(tmp_path),
             key: str(tmp_path / 'not-a-database')},
        capture_output=True, text=True, check=False,
    )
    assert result.returncode != 0
    assert 'BLOCKED: ambient application settings' in result.stderr
