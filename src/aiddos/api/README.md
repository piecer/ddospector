# DDoSpector local draft API: UI-01, AI-02 and S01

This is a default-loopback development workspace, not a production authentication
system, PostgreSQL store or autonomous agent backend. It does implement bounded,
default-closed LIVE execution, MCP discovery/tool calls and provider probe/inference
paths. Each effect requires its exact process authority and action-specific validation,
operator confirmation or allowlist contract; `/api/v1/agent/execute` remains denied.

AI-02 adds model profiles through GET/PUT `/api/v1/ai-settings`: closed snapshots,
revision compare-and-set, atomic audit, explicit default/review-agent bindings and a
maximum of 20 profiles. Credential fields hold environment-variable names, never
values. Saving or reading settings does not resolve them. Under exact
`DDOSPECTOR_AI_OUTBOUND=1`, operator-triggered test/model-list probes may resolve the
named reference for one bounded actual provider request. Inference additionally
requires the exact profile/endpoint/reference allowlist binding and positive stored
rate limits. CHAT-01 has a separate credential-free local-model contract; none of
these paths grants approval, measurement or verdict authority.

The complete AI-02 configuration contract and execution boundaries are in
[`docs/AI_SETTINGS_CONTRACT.md`](../../../docs/AI_SETTINGS_CONTRACT.md).
The dedicated endpoint leaves the existing workspace response shape unchanged.
The pinned Python 3.12 Unicode/IDNA metadata grammar and reproducible browser
tables are described in
[`AI_SETTINGS_COMPATIBILITY.md`](../../../docs/AI_SETTINGS_COMPATIBILITY.md).

## Run / verify

Use Python 3.12 in a project-local `.venv`; do not replace system Python.

```sh
uv venv --python 3.12 .venv
uv sync --locked
uv run uvicorn ddospector.api.app:app --host 127.0.0.1 --port 5180 --workers 1 --no-proxy-headers
uv run pytest tests/api -q
uv run ruff check src tests/api
uv run ruff format --check src tests/api
uv run python tests/api/smoke_loopback.py
```

The factory is `ddospector.api.app.create_app(state_path=...)`. Otherwise the path is
`DDOSPECTOR_UI_STATE_PATH`, then legacy `AIDDOS_UI_STATE_PATH` only when the new
setting is absent, falling back to `.local/ui-drafts.json` relative to the
launch directory. Import, health, initial workspace reads and preview do not
create a state file. Health is process liveness, not a storage health assertion.
The default pytest fixture uses `http://localhost` and rejects socket connection,
DNS lookup and subprocess calls. S01 recovery tests narrowly permit source-bound,
finite local CLI/API child processes; they do not contact external services.
The separate smoke script starts only an owned,
ephemeral `127.0.0.1` Uvicorn listener and cleans up its process and draft file.

## Implemented contract

- GET/POST `/api/v1/scenarios` and GET/PUT `/api/v1/scenarios/{id}`: bounded,
  revision-checked scenario definitions with immutable versions and frozen
  DUT/SINK/profile snapshots. Saving does not mutate the existing draft store.
  Complete schema, pagination, digest and error precedence are specified in
  [`S01_SCENARIOS.md`](../../../docs/stages/S01_SCENARIOS.md).
- GET `/api/v1/health`, `/api/v1/workspace`.
- POST `/api/v1/targets`, `/mcp-servers`, `/skills`, `/campaigns`: validated,
  atomically persisted drafts with actual local audit records.
- PUT `/api/v1/agent-profile`: existing Skill/MCP references only, with immutable
  `REVIEW_ONLY` autonomy and disabled execution.
- POST `/api/v1/agent/preview`: deterministic, localized JSON context wrapped in
  an explicit guidance/authority warning. Every prompt includes the independently
  versioned `agent_workflow` plan/preflight/baseline/execute/collect/verify/decide/report
  guidance, even with no assigned Skills. Goal/Skill/MCP text remains untrusted data.
  The outer response and persisted catalog are unchanged. No inference, simulated
  assistant answer, tool discovery, endpoint probing, stdio command or network
  operation. See [`AI_AGENT_WORKFLOW.md`](../../../docs/AI_AGENT_WORKFLOW.md) for
  required artifacts, advancement/stop rules and the still-unimplemented agent loop.
- POST `/api/v1/agent/execute`: unconditional 409 denial after transport admission;
  no autonomous agent execution is admitted.
- POST `/api/v1/runs`: default-closed. Only exact `DDOSPECTOR_LIVE_OUTBOUND=1`, a
  matching server validation, explicit operator confirmation/single-use token,
  owner-only prepared state and bounded budget admit one LIVE baseline plus optional
  bounded TEST_LOAD. Invalid transport or authority fails before effect work.

`catalog.py` contains instruction and traffic-profile catalog **1.0.0**. Skill
versions are on the wire; the frozen TrafficProfile shape has no version field,
so its version is attached to the catalog and persisted state envelope instead.
No execution records or fake connections are seeded. Custom Skill text is
preserved identically in `en` and `ko`; it is not translated or given permissions.

### Compatible additive metadata

The existing TypeScript files are untouched. The only additional response field
is `workspace.meta.audit_retention`:

```ts
{ limit: 500, retained: number, total_recorded: number, dropped: number }
```

This describes actual retention of the most recent 500 local changes; it does not
claim pagination. Consumers of the frozen shared fields remain compatible.

## Admission and persistence

- Closed, strict schemas; bounded nonblank strings, fixed enums, duplicate-free
  assignments, literal IP/ASCII DNS validation without resolution. Multiline
  guidance is allowed; controls, bidi controls and invalid surrogates are not.
- MCP HTTP endpoints must have a valid HTTP(S) host/port and no userinfo, fragment,
  whitespace or query string. Query strings are deliberately excluded because
  this store has no credential facility. Stdio values are identifiers matching
  `[a-z][a-z0-9-]{0,63}`, never commands. No credentials fields are accepted.
- Maximum 100 drafts per collection, 103 assigned Skills (including 3 built-ins),
  100 assigned MCP drafts and 500 retained audit records. Arrays are admitted or
  rejected whole. Preview includes all assigned guidance without silent truncation.
- The ASGI boundary checks Host, exact Origin and content type before parsing.
  The default Origins are `http://localhost`, `http://127.0.0.1` or `http://[::1]`
  with explicit port 5173, 5175, 5180 or 5182. One additional exact external HTTPS
  Origin/Host may be configured only through the documented development-access
  exception; it provides no authentication. No wildcard CORS or credentials CORS.
  Origin-less non-browser local requests are allowed; cross-site Fetch Metadata
  without Origin is rejected. **These checks are not authentication.**
- Bodies require UTF-8 `application/json`, at most 256 KiB, at most 4096 ASGI frames
  and a 5-second receive budget. Invalid/ambiguous framing, compressed bodies,
  duplicate JSON keys, non-finite constants and nesting beyond 32 are rejected.
- For the legacy draft store, a single-process, per-path shared lock covers read/validate/mutate/replace.
  Writes use a same-directory 0600 temporary file, file fsync, atomic replace and
  directory fsync. State is freshly read and validated on each operation; there
  is no stale in-memory success cache. Reading is capped at 16 MiB and rejects
  final-path symlinks/non-regular files. All prior state is kept on pre-publication
  write failure. Existing malformed or incompatible state is never auto-reset.
- `STATE_CORRUPT` requires operator restoration of a compatible backup while the
  service is stopped. `STATE_UNAVAILABLE` reports storage failure without paths.
  A directory-sync failure **after** atomic replacement returns
  `STATE_COMMIT_UNCERTAIN`: reload before retrying; the file may already contain
  the draft. Never describe this case as a rollback.

## Limits

S01 uses a separate single-process registry at the effective draft filename plus
`.scenarios.json`. The registry has 100 identity / 10 version limits, an 8192-byte
complete-record cap and a 16 MiB state read cap. List/history/mutation responses
have serialized limits of 1 MiB / 256 KiB / 256 KiB. Reads never repair state or
rebind historical targets against today's draft store. Writes acquire scenario
then draft locks; source failures retain `STATE_CORRUPT`/`STATE_UNAVAILABLE` while
registry failures use `SCENARIO_STATE_*`. A failure after replacement returns
`SCENARIO_COMMIT_UNCERTAIN`, never a rollback claim. The digest is not a signature.
The browser has its own strict integer-token decoder, literal-preserving text
validation, raw-byte budgets and a 10-second body-plus-validation deadline.

S01 persistence additionally uses a fixed `R.s01-pending` holding directory and
4,096-byte `R.s01-recovery` receipt, where R is the scenario registry path. Its
private candidate and exposed publication alias normally share one inode bounded
to 16 MiB. Failed operations retain material without pathname cleanup and fence
the shared live owner. A fresh verified CLEAN registry/empty slot can resume
without operator recovery. Incomplete state never silently becomes an empty store.

The offline executable is `python -m ddospector.api.scenario_recovery`, with `inspect`
and `recover` commands. All cooperating writers must be stopped first. Explicit
`--accept-current` preserves the valid current registry and observable remnants
when an incomplete attempt is abandoned; absent current state additionally needs
`--confirm-empty-registry`. No candidate replay, rollback or force deletion exists.
Recovery returns one ticket for `DDOSPECTOR_SCENARIO_RECOVERY_TICKET` (legacy `AIDDOS_SCENARIO_RECOVERY_TICKET` remains supported) on a single API
launch. Only a fully validated save consumes it; GET does not. Never retain this
input in `.env`, logs or automatic restart configuration. See
[`SCENARIO_STORAGE_RECOVERY.md`](../../../docs/SCENARIO_STORAGE_RECOVERY.md) for
exact commands, per-invocation archive bounds and same-archive resume behavior,
and [`S01_RETENTION_RECOVERY.md`](../../../docs/stages/S01_RETENTION_RECOVERY.md)
for the closed frame/decision contract and failure ordering.

Single local process only: no multiprocess lock/durability promise, shared-network
filesystem claim, authenticated audit or encryption. AI-02 has an explicit,
exact-schema v1-to-v2 migration: GET changes memory only, and the next authorized
draft mutation persists v2 while preserving prior data/audit. Profile edits and
deletion use revision-checked AI snapshot replacement; generic UI-01 entity
update/delete APIs remain unavailable. Local state is plaintext operator-owned
draft data. Do not paste
secrets into names or instructions; there is no general-purpose secret detector.
Keep the containing directory trusted and private. Outbound paths are implemented but
default-closed: LIVE requires process authority plus exact validation/confirmation and
bounded owner-only execution; MCP supports confirmed discovery and one separately
confirmed no-retry tool call; AI supports operator-triggered probes and exact-bound
inference under its authority/allowlist/rate contracts. None of these paths creates
authenticated approval, device-control authority or production deployment. The agent
execution route remains denied and full device/packet acceptance is outside this API.
