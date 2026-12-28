# DDoSpector naming and compatibility

- Product: **DDoSpector**
- Subtitle: **AI-Powered DDoS Defense Validation Framework**
- Tagline: **Find the gaps before attackers do.**
- Description: AI-powered open-source framework for automated DDoS defense testing, mitigation gap discovery, and security validation.
- Python distribution: `ddospector`; Web package: `ddospector-ui`.

These identity strings follow the operator's `NAME.md`. They describe the project direction, not a claim that LIVE traffic, inference, device control or full S02 acceptance is implemented. Existing OFFLINE restrictions are unchanged.

## Public entry points

```sh
# Separate entry points, not a startup sequence.
uv sync --frozen
.venv/bin/python -m uvicorn ddospector.api.app:app --host 127.0.0.1 --port 5180 --workers 1 --no-proxy-headers
.venv/bin/python -m ddospector.api.scenario_recovery --help
.venv/bin/python -m ddospector.runs.reconcile --help
.venv/bin/python -m ddospector.runs.migrate
# Set RUN_ID to the exact lowercase UUIDv4 of the selected, never-attempted queued Run.
.venv/bin/python -m ddospector.runs.worker --run-id "$RUN_ID"
```

The migration and worker require the existing separately provisioned private PostgreSQL endpoint. These examples are not automatic setup or authority to start a service. `make api` and `make runs-migrate` use the new public module names.

For [supervised OFFLINE execution](PHASE1_WORKER.md), `make worker` and
`make worker-once` both require an explicit `RUN_ID`. The Python worker in
both namespaces also refuses missing, duplicated or conflicting mode options.
The historical implicit queue invocation is intentionally not compatible.
Explicit queue selection is not part of the supervised workflow or authorization
for automatic recovery.

The internal `aiddos` implementation package remains installed. The new `ddospector` entry modules delegate to the existing functions and app object rather than loading a second implementation. This preserves shared class identities, locks, owner registries, legacy imports and existing producer-origin evidence. The new namespace exposes the documented entry points, not a second copy of every internal module. Existing module names are retained; the worker requires the explicit selection described above.

### Placement rule for new code

New code goes under `src/ddospector/` and imports the existing `aiddos` implementation; it does not
re-implement it. A new module is added to `ddospector` only when it is an entry point or a clearly
owned component — a second copy of an internal module is not an entry point. No bulk rename is
performed: existing `aiddos` paths, imports and producer-pinned evidence stay as they are. If a new
module must be reachable as `python -m ddospector.<name>`, that module is authored in `ddospector`
and delegates.

### Identifiers that must not change

These are pinned by gates, fixtures or contracts, so a rename here invalidates recorded evidence:

- `aiddos_s02`, `aiddos_s02_owner`, schema `aiddos_runs_v1`, the migration SQL and its checksum.
- Browser locale preference `aegis.locale`, pending receipt `aiddos.s02.pending.v1`.
- `AIDDOS_*` environment fallbacks listed above.
- Frozen producer fixtures and their recorded source hashes (see `docs/NORMAL_WIRE_VERIFICATION.md`).

## Startup-setting compatibility

| Preferred setting | Legacy fallback |
|---|---|
| `DDOSPECTOR_UI_STATE_PATH` | `AIDDOS_UI_STATE_PATH` |
| `DDOSPECTOR_SCENARIO_RECOVERY_TICKET` | `AIDDOS_SCENARIO_RECOVERY_TICKET` |
| `DDOSPECTOR_RUN_DB_SOCKET` | `AIDDOS_RUN_DB_SOCKET` |

A new setting takes precedence whenever present, including an empty value. Invalid or empty new configuration never silently adopts a legacy value. The existing caller validation still applies. Nonempty explicit `create_app(state_path=...)` arguments retain their precedence; an empty-string argument retains the existing environment fallback. This argument fallback does not make an empty preferred environment variable fall back to a legacy variable. A recovery ticket remains a one-use startup handoff, not a persistent setting; never save it in `.env`, logs or automatic restart configuration. Operator-supplied model credential-reference names are not renamed or resolved.

## Deliberately unchanged identifiers and data

- Draft and scenario paths, state formats, record identities, digests and recovery artifacts.
- PostgreSQL database/roles `aiddos_s02`, `aiddos_s02_owner`, schema `aiddos_runs_v1`, migration SQL and its checksum.
- Browser locale preference `aegis.locale` and pending receipt `aiddos.s02.pending.v1`.
- Existing frozen producer fixtures, raw response bytes and historical verification records/contracts.
- API routes, safety boundaries, loopback ports and OFFLINE behavior.

No data migration, database rename, service restart, directory move or Git history rewrite is part of this current-source rename. The checkout directory may therefore still be named `aiddostesting`. Earlier archived history-transition preparation is not proof of rewritten current history. The original `NAME.md` and `PLAN.md` remain operator-owned inputs.

## 한국어 요약

화면·브라우저 제목·배포 패키지와 공식 실행 명령을 DDoSpector로 변경합니다. 이전 모듈 이름과 `AIDDOS_*` 설정은 호환 경로로 유지합니다. 단, 두 이름 모두 워커의 무인자 실행은 거절합니다. 감독형은 `--run-id`로 대상을 지정해야 하며 자동 모드를 기본값으로 사용하지 않습니다. `DDOSPECTOR_*`가 존재하면 빈 값이어도 우선하며, 기존 값으로 자동 우회하지 않습니다. 언어 선택·대기 영수증·저장 데이터·DB 식별자와 과거 증거는 이름 변경 때문에 재작성하지 않습니다. 이번 작업은 전체 S02 완료나 서비스 재시작을 의미하지 않습니다.
