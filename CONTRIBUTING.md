# Contributing

## Setup

Prerequisites and the BLOCKED-vs-failure distinction are in `docs/DEV_SETUP.md`.
Run `make doctor` first: it reports prerequisite state and installs nothing.

```sh
make setup
make doctor
```

## Gates

A change is complete only when these pass, in this order:

```sh
make lint          # ruff + ESLint + typecheck
make test          # api, chat, web (vitest), tooling, runs, evidence, lab
make build         # production UI build
make test-e2e      # real Chromium against isolated API/browser state
git diff --check   # whitespace gate
```

Run them serially. Two pytest processes sharing `.venv/pytest-tmp` can delete each other's
basetemp and produce false teardown failures, and the Runs gate contains a real unaccelerated
300-second worker deadline that fails when the machine is busy.

Tests that need the container runtime are marked `requires_docker`. When the runtime is absent
those tests report `BLOCKED`, counted separately from passes; do not present a `BLOCKED` run as
a pass, and do not convert it into a skip that looks green.

## Evidence rule

Some gates hash source paths (`docs/NORMAL_WIRE_VERIFICATION.md`, the chat producer bundle).
Changing a pinned path invalidates the recorded receipt. Fix it with a genuine capture from
those exact bytes, promoted byte-identically, and never by editing a recorded hash. Captures
write to a new private artifact directory, require explicit admission where the tool demands
it, and never overwrite repository fixtures or historical corpora.

Label what a receipt proves. Captured rows, synthetic negatives, reconstructed context and
model decisions are different things; a reconstruction is not a captured binding receipt.

## Documentation

Document claims must match live code and an actual receipt. State what ran, the counts, and
what remains OPEN. Verify a claim against the retained receipt before calling a run successful.

Package placement and the identifiers that must not change are in `docs/NAMING.md`. New code
goes under `src/ddospector/` and delegates to the existing implementation; no bulk rename.

Vulnerability reporting follows `SECURITY.md`.
