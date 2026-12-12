"""Operator-supplied inputs only; this tool never mints a gate, an approval or a verdict.

Every confirmation value here is a separately supplied argument. Reading a document and
computing its own hash is not a confirmation, so a decision whose hash is only derived
from the file contents stays refused. The transport-level LIVE denial in the API is not
touched by this tool: the LIVE path opens only through an operator decision document.
"""

import argparse
import json

from aiddos.lab import authority, live, live_gate, profile, session

# Each document is read under its own recorded limit; a limit never silently truncates a
# document into a different refusal code. The refusal names the document it could not read.
DOCUMENTS = {
    "PROFILE": profile.MAX_PROFILE_BYTES,
    "GATE": live_gate.MAX_GATE_BYTES,
    "AUTHORITY": authority.MAX_AUTHORITY_BYTES,
    "POLICY": live.MAX_INSTRUMENT_BYTES,
    "SITE_BINDING": live.MAX_INSTRUMENT_BYTES,
    "INSTRUMENT": live.MAX_INSTRUMENT_BYTES,
}


def read_document(path, kind):
    limit = DOCUMENTS[kind]
    if not path.startswith("/") or len(path) > 4096 or "\x00" in path:
        raise live.LiveError(f"{kind}_PATH_INVALID")
    try:
        with open(path, "rb") as handle:
            return handle.read(limit + 1)
    except OSError:
        raise live.LiveError(f"{kind}_PATH_IO_ERROR") from None


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="live_vertical",
        description="Run one LIVE vertical under an operator decision.")
    parser.add_argument("--profile", required=True)
    parser.add_argument("--gate", required=True)
    parser.add_argument("--authority", required=True)
    parser.add_argument("--state-directory", required=True)
    parser.add_argument("--policy", required=True)
    parser.add_argument("--site-binding", required=True)
    parser.add_argument("--confirmed-profile-sha256", required=True)
    parser.add_argument("--confirmed-gate-sha256", required=True)
    parser.add_argument("--confirmed-authority-sha256", required=True)
    parser.add_argument("--instrument-acceptance")
    args = parser.parse_args(argv)

    try:
        profile_raw = read_document(args.profile, "PROFILE")
        gate_raw = read_document(args.gate, "GATE")
        authority_raw = read_document(args.authority, "AUTHORITY")
        policy_value = json.loads(read_document(args.policy, "POLICY").decode("utf-8"))
        site_binding = json.loads(read_document(args.site_binding, "SITE_BINDING").decode("utf-8"))
        acceptance = None
        if args.instrument_acceptance:
            acceptance = read_document(args.instrument_acceptance, "INSTRUMENT")
    except live.LiveError as failure:
        print(json.dumps({"status": "REFUSED", "code": failure.code}))
        return 1

    if site_binding.get("site_id") is None:
        print(json.dumps({"status": "REFUSED", "code": "GATE_BINDING_MISMATCH"}))
        return 1

    # Pure checks first: a refused decision performs no directory or filesystem effect.
    evaluation = profile.evaluate(profile_raw)
    if evaluation["status"] != "CONFIG_VALID_NO_NETWORK":
        print(json.dumps({"status": "REFUSED", "code": evaluation["code"]}))
        return 1
    try:
        live_gate.evaluate(gate_raw, confirmed_gate_sha256=args.confirmed_gate_sha256,
                           profile_sha256=args.confirmed_profile_sha256,
                           site_binding=site_binding,
                           target_ipv4=json.loads(profile_raw)["target"]["connect_ipv4"])
    except live_gate.GateError as failure:
        print(json.dumps({"status": "REFUSED", "code": failure.code}))
        return 1

    owner = None
    try:
        owner = session.SessionOwner.admit(profile_raw, args.confirmed_profile_sha256,
                                           args.state_directory, raw_authority=authority_raw,
                                           confirmed_authority_sha256=args.confirmed_authority_sha256,
                                           site_binding=site_binding)
        result = live.run_vertical(owner, raw_profile=profile_raw, gate_raw=gate_raw,
                                   confirmed_gate_sha256=args.confirmed_gate_sha256,
                                   site_binding=site_binding, policy=policy_value,
                                   instrument_acceptance=acceptance)
    except (live.LiveError, session.SessionError) as failure:
        print(json.dumps({"status": "REFUSED", "code": failure.code}))
        return 1
    finally:
        if owner is not None:
            owner.close()

    print(json.dumps(dict(status="EXECUTED", **result)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
