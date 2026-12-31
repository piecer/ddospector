# STATUS

## 현재 기준 — 2026-12-31

[오프라인 방어 진단](docs/DEFENSE_DIAGNOSIS.md)은 승인된 관측 자료에서 기준 이탈을 찾고,
변경 직후와 후속 관측을 비교해 **반복 복귀·재이탈·다른 지표의 악화·판단 보류**를 구분한다.
자동화 범위는 수집을 마친 로컬 사본의 분석과 검토다. 장비에서 직접 수집하거나 정책을 변경하지 않는다.

### 구현 및 검증 범위

| 작업 | 현재 가능한 일 | 검증 한계와 남은 일 |
|---|---|---|
| [자동 반입](docs/DEFENSE_DIAGNOSIS.md#offline-intake) | `--ingest`로 서명된 묶음을 승인 목록 순서대로 검증한다. | 수집 중인 폴더를 감시하거나 자료 사용을 승인하지 않는다. |
| [독립 원장 대조](docs/OBSERVATION_BINDING.md) | `--check-binding`으로 장비·경로·Run·수집 구간·변경 이력을 비교하고 불일치와 미확인을 구분한다. | 실제 표본과 독립 자산·변경 원장의 대조는 보류 중이다. 기록 일치는 실물 장비 인증이 아니다. |
| [정기 분석](docs/OFFLINE_SCHEDULE.md)과 [로컬 알림](docs/OFFLINE_ALERTS.md) | `--run-schedule`은 완료본을 게시한다. `--run-alerts`는 재이탈·추가 검토·대장 불일치·자료 부족을 알림함에도 남긴다. | 재실행 시 원본을 다시 검증하고 동일한 파일만 재사용한다. 상주 타이머 등록과 외부 알림 전송은 하지 않는다. |
| [표본 평가](docs/DIAGNOSIS_COHORT.md) | `--score-cohort`로 대장과 [독립 정답](docs/DIAGNOSIS_ACCURACY.md)을 연결해 정책별 오탐·미탐·보류율과 최소 표본 조건을 대조한다. | 정답 미확인은 별도 집계한다. 승인 표본을 사용한 실측 정확도는 아직 확인하지 않았다. |
| [반복 실행 예비 점검](docs/OFFLINE_SOAK.md) | `tools.offline_soak`으로 알림 복구·중복, 회차별 시간과 최대 RSS를 합성 자료에서 확인했다. | 매번 새 프로세스를 실행한 결과다. 상주 프로세스나 장기 무인 운영을 검증한 것은 아니다. |

[입력 플러그인 SDK v1](docs/OFFLINE_PLUGINS.md)을 사용하면 진단 코드를 바꾸지 않고 현장별 저장 방식을 연결할 수 있다.
장비 기록 형식 변환은 서명 전에만 한다. 서명 후에는 같은 원문 바이트와 기존 판정 규칙을 사용한다.

### 검토자가 확인할 순서

1. [일괄 검토](docs/DEFENSE_DIAGNOSIS.md#batch-review)에서 우선 확인할 조치를 고르고
   [서명된 담당자 기록](docs/DEFENSE_DIAGNOSIS.md#review-record)에서 미검토·상위 검토 요청을 확인한다.
   검토 완료는 문제 해결을 뜻하지 않는다.
2. [두 검토 이력](docs/DEFENSE_DIAGNOSIS.md#review-history)에서 같은 조치의 재발·새 이탈·악화와
   사라진 경고를 확인한다. [CLI 원본 재검증](docs/DEFENSE_DIAGNOSIS.md#verify-history)은 두 묶음의 서명과
   원본을 다시 확인해 `history.json`을 바이트 단위로 대조한다. 일치해도 경고와 보류는 유지한다.
3. `/capture-trial` 또는 독립 HTML의 [검토 이력](docs/DEFENSE_DIAGNOSIS.md#history-viewer)에서
   지표별 이전·현재 값과 기준, 양쪽 원본 지문, 보류 사유를 읽는다. 별도로 받은 파일 SHA-256이나
   [재검증 결과](docs/DEFENSE_DIAGNOSIS.md#history-receipt)가 맞지 않으면 화면과 인쇄에서 결과를 숨긴다.
   브라우저의 대조는 원본 서명 검증을 대신하지 않는다.
4. [확인 및 재측정](docs/DEFENSE_DIAGNOSIS.md#review-triage)에서 현재 경고와 자료 보완 항목을 구분한다.
   [공통 자료 보완](docs/DEFENSE_DIAGNOSIS.md#shared-gaps)과 [사유 변화](docs/DEFENSE_DIAGNOSIS.md#gap-changes)를 보고
   [재수집 우선순위](docs/DEFENSE_DIAGNOSIS.md#recollection-priorities)를 정한다. 현재 미보고나 사례 누락을 해결로 세지 않는다.
   [재수집 목록 저장](docs/DEFENSE_DIAGNOSIS.md#recollection-export)으로 현재 필터의 우선순위와 제외 근거를 검토용 JSON으로 내보낸다.

### 운영 수용과 구분할 사항

**S02 NO-GO · W2 HOLD**를 유지한다. 과거 S02 원본 복구는 종료했으며 [과거 판정과 한도](docs/S02_ACCEPTANCE_PLAN.md#current-baseline)는
미확인으로 남긴다. 누락된 기록을 현재 결과로 소급 작성하지 않는다.
PR #13 병합본 `53ea37d`의 [워커](docs/PHASE1_WORKER.md#error-contracts-by-mode)는 결과가 불명확한
COMMIT과 정상적인 소유권 거절을 구별한다. 조정자 시험은 실제 장애·복구의 통합 검증이 아니다.

## 워커 변경 후 원본 갱신 — 2026-12-28

같은 워커 소스로 승인된 [Runs](docs/NORMAL_WIRE_VERIFICATION.md#current-promoted-receipt)와
[Chat](web/src/pages/ai/chat-skill-producer-data/README.md)을 각 한 번 재캡처했다.
비공개 기록 `diag-tzKxlS2J`의 Runs 파일(259244바이트)과 Chat 번들(458686바이트)을
그대로 반영했다. 기존 소스 불일치로 수집되지 않던 Runs 두 파일과 실패한 Chat
네 사례가 모두 실행·통과했다. 실제 모델 호출이나 장비 시험은 없었다.
아래 PR #12 병합본 검증과 이 원본 갱신은 별개다.

## 이전 병합본 검증 — 2026-12-28

`master`의 PR #12 병합본 `a18fbe5`에서 로컬 회귀 검증을 마쳤다. **S02 NO-GO · W2 HOLD**다.
아래 수치는 이 커밋에 한하며 후속 도구·문서 변경이나 운영 환경을 검증한 결과가 아니다.

- 별도 체크아웃의 lint·test·build·test-e2e·변경 검사 통과. 일반 시험 10,045건 통과, 건너뜀 0건.
  Chromium 299건은 별도다. A03·A04는 실행한 마이그레이션 레시피와 요청별 입력까지 대조했다.
- 병합 후 [CI](https://github.com/piecer/ddospector/actions/runs/52193018572)는 8개 작업 모두 성공했다.
  이미지 부재로 CI가 실행하지 않은 Runs 249건은 같은 커밋의 로컬 통과 목록과 대조했다.
  비공개 기록 `s02-acceptance-review-5wyndHfv`의 `ci-local-result.json`과 `acceptance.csv` 참조.
- 당시 다음 순서는 [원본 자료 확인](docs/S02_ACCEPTANCE_PLAN.md#original-inputs)이었다. 로컬 검토는
  보류된 장애 시험이나 원본 R01 심사가 아니다. [자동 워커의 D1·D2 차이](docs/S02_CONTRACT_ALIGNMENT.md#worker-entry-decisions),
  독립 통합 검토와 승인된 활성 환경 검증도 남아 있다. 감독형 지정 실행은 그대로 유지한다.

## 이전 측정 — 2026-12-27

`6c241bb`에 [요청별 정리 관찰](docs/S02_VERIFICATION_STATUS.md#capacity-and-retirement-checks),
매니페스트 시험 분할, Skill 조회 호환과 Runs·Chat 캡처 갱신을 반영했다.
커밋 트리는 전체 검증을 거친 `7d834c0148c69cd9da28629efabdd80e84d6e971`과 같다.

- 커밋 전: lint·test·build·test-e2e·변경 검사 통과. 일반 10,035건 통과, 건너뜀 0건.
  Chromium 299건은 별도 집계다. 이전 Chat 4건과 Runs 원본 불일치는 해소됐다.
- 커밋 후: 별도 체크아웃에서 부모·트리·변경분을 대조했고 doctor·lint·build가 통과했다.
  비공개 검증 기록 `w2-entry-7GDKmAzY`의 `exact-doctor.log`, `exact-lint.log`, `exact-build.log`에
  결과를 보존했다. Python 849건, 웹 142건, 워커 모드·도구 54건은 집중 시험으로, 전체 결과에 더하지 않는다.
- [D1·D2·D4 확정](docs/S02_CONTRACT_ALIGNMENT.md#worker-entry-decisions): COMMIT 결과 불명 처리,
  정상 소유권 거절과 저장소 오류의 구분, 감독형 지정 실행의 경계를 정했다.
- [W2 보류](docs/S02_ACCEPTANCE_PLAN.md#w2-allowance): 제공자 차단과 한도 초기화 금지는 확인했다.
  실행·보정 잔여량은 미확인이다. 보류 9개 행의 기존 근거 대조는 재개나 수용이 아니다.
  감독형 단일 실행만 수용됐고 S02 전체는 **NO-GO**다. S03 진입이나 운영 반영은 허용하지 않는다.

## 이전 측정 — 2026-12-07

로컬 gate와 PR #5 workflow head `4774f91`의 당시 결과다. 이후 기록은 날짜별로 구분한다.
게이트는 단독 runner에서 순서대로 실행했다(두 pytest 프로세스 동시 실행은 basetemp 공유로 false failure를 만든다).

| 게이트 | 실측 결과 |
|---|---|
| ruff / ESLint / typecheck | clean (exit 0) |
| `git diff --check` | clean (exit 0) |
| `make build` | 통과 |
| `make test-api` | 1971 passed (10분 47초) |
| `make test-chat` | 1137 passed (13분 42초, 외부 pytest process group 0건 감시) |
| `make test-tooling` | 312 passed (16.7초) — workflow 정의·pin gate green, BLOCKED 분류 asserted |
| `make test-runs` | 1213 passed (19분 5초) |
| `make test-evidence` | 238 passed (1.4초) |
| `make test-phase3-config`(lab) | 1022 passed (4.4초) |
| `make test-web`(vitest) | 3163 passed / 125 files (33.9초, 단독 실행) |
| Playwright E2E | 86 passed (1.9분) |
| `make doctor` | uv·node·npm·container_runtime·chromium 모두 OK (exit 0) |
| master CI (`9d9635e`, run `47641382576`) | Docker-free required check 성공(29분 28초), container-runtime required check 성공(2분 5초) |
| PR #5 hosted CI (`4774f91`, run `47820891791`) | 전체 7개 check green, end-to-end 13분 57초(52.7% 단축), action annotation 0건 |
| master 보호 규칙 | strict required checks 2개, admin 적용, linear history, force-push·삭제 금지 |

환경 부재는 FAIL이 아니라 BLOCKED로 보고되고 PASS와 별도 집계된다. 확인: Docker 없을 때 `tests/runs` 샘플 69건이 FAIL/ERROR 0 + `BLOCKED` skip + 별도 요약 출력.

Producer pin gate는 실제 캡처로 green이다. 해시를 고쳐 green으로 만든 것이 아니다:
normal-wire receipt `0d01008e26a8fcee522c635d555d7a80773dec70a595c8cfa61fdfaff12859a0`
(51 cases, 12 recorded positive HTTP rows, 39 unchanged synthetic negatives, probe exit 0, PG `CLEAN`),
chat bundle `27b064b3e9a7911a1550f3a657b01fff7a9cb66c9035de06daadd05e3e188cea`
(107 pins, captured rows agent 20 / target 22 / skill 23, synthetic 9, real-model requests 0, `source_pre == source_post`).

## CI에서 드러난 분류 결함(교정 완료)

최초 CI 실행(run 47599869919)에서 runtime job이 FAIL했다: 런타임은 있는데 pinned image가 없는 환경이었다.
원인은 분류 오류였다 — image lookup 실패가 실행 결함으로 분류됐다. 이제 `image` lookup 실패는
`PrerequisiteMissing("IMAGE_NOT_PRESENT")` → BLOCKED, timeout과 기타 child 실패는 FAILURE로 분류된다
(`tools/s02_harness.py`, `tests/tooling/test_blocked_classification.py`).
이 분류는 harness 안에 있어야 한다: harness child는 고정 환경에서 실행돼 `tools` 패키지를 import할 수 없다
(처음엔 `from tools import blockage`를 추가했다가 capture가 `CHILD_JSON_FRAMING`으로 실패했다).
pinned image를 pull로 확보하는 것은 금지되어 있으므로 CI는 clean runner에서 legitimately BLOCKED를 보고한다.

CI 최초 실행의 나머지 두 원인도 함께 교정했다:
- `pyproject.toml`의 marker 등록과 `make doctor` target이 커밋되지 않아 CI는 등록되지 않은 marker warning을
  error로 받았다(`filterwarnings = error`). 지금 커밋됐다.
- `actions/checkout@v4` 기본 shallow checkout 때문에 historical tree object를 resolve하는 provenance test가
  실패했다 → `fetch-depth: 0`. CI에서 pull step은 계약 위반이라 제거했다(lookup만 사용).

PR #4 CI(run 47605886568, 47605889432)에서 남은 실패 원인은 환경 의존성과 분류였다. 모두 교정했다:
- real-execution harness test가 pinned image 없는 runner에서 hard assert로 실패했다(exit 78을 1로 단언).
  CLI가 `primary == "PrerequisiteMissing"`를 보고하면 BLOCKED skip으로 처리한다
  (`tests/runs/test_harness.py`의 `blocked_by_absent_pinned_image`).
- Unicode/oracle gate는 recorded runtime(CPython 3.12.13, Unicode 15.0.0)에 bound돼 있다. runner는
  patch가 달라 IDNA 경로가 다르다 → recorded runtime 부재는 FAIL이 아니라 BLOCKED skip + label로 보고된다
  (`web/src/pages/ai-settings/runtime-blockage.ts`, `tools/generate_unicode.py`의 `runtime_label`).
  CI runner는 같은 patch(3.12.13)로 pin했다.
- pinned source 파일 세 개가 tooling에 의해 mode 755로 남아 clean checkout(644)과 불일치였다. mode를
  canonical화(0o644)하고 실제 캡처를 다시 수행해 receipt를 갱신했다. hash 값만 고치지 않았다.
- chat native probe가 `os.environ["TMPDIR"]`을 직접 참조했다(harness child에서만 존재). plain checkout에서
  system temp로 fallback한다. Vitest skip 동작은 probe gate로 확인했다(`Tests 1 skipped`).

## 제한

- **AI 연결 프로브**: 기본값 거절. 운영자가 이 프로세스에 `DDOSPECTOR_AI_OUTBOUND=1`을 정확히 지정했을 때만
  call당 하나의 bounded 요청(전송 중 65536바이트 cap, connect 3s / write 5s / read 10s, proxy·redirect·retry·env trust 없음).
  credential reference는 그 단일 요청에서만 해석되고 저장·로그·반영되지 않는다. 프로브는 저장·상태·health 판정을 만들지 않는다.

## 독립 리뷰 결과(2026-12-06)

7개 보장 중 6개 확인, 3개 어긋남을 찾아 교정했다:
1. 레거시 `AIDDOS_AI_OUTBOUND` 폴백이 권한을 열 수 있었다 → named 변수만 허용(`tests/api/test_ai_probe.py`).
2. 65536바이트 cap이 본문 완료 후 검사됐다 → 스트리밍 중 검사.
3. UI가 권한 읽기 이전에도 probe 버튼을 활성했다 → 읽기가 열림을 보고하기 전까지 잠금(`AISettingsPage.test.tsx` 45/45).
4. `GET /api/v1/ai-settings/capability`가 계약 endpoint 목록에 없었다 → 계약에 추가.
5. 잘못된 flag 값이 request path에서Unhandled exception 만들었다 → request-path read는 closed로 보고하고 denial 유지.

## 2026-12-11 재측정 (단일 runner, serial, retained logs)

- ruff / ESLint / TypeScript / `git diff --check` clean, `make build` 통과(658ms), `make doctor` OK(uv·node·npm·docker·chromium).
- gate: test-api 1972(655.82s) · test-chat 1137(773.26s) → fix 후 1138(727.12s) · test-tooling 313(17.10s) → fix 후 317(16.86s) · test-evidence 245(1.45s) · test-phase3-config(lab) 1054(16.87s) · test-runs 1219(1134.44s) · Playwright real-Chromium 86(2.0m). Web vitest single-worker: 3162/3163.
- tooling pin gate는 genuine fresh capture label `normal-wire-20261211-final`로 green이 됐다(51 cases, probe exit 0, PG `state CLEAN`, native `clean True`/`remaining []`). recorded `producer_source_sha256` == live `source_manifest(root)`, promotion byte-identical(341770 bytes, `d64dab37b06bb0f6403e4d7d31e5dc31ede402d9aeb5e8077b314023cbbc3e10`), disk mode = Git index mode `100644`. promotion 전 recorded 값(HEAD blob)은 `e0520860…`; web fixture loader가 그 값을 hard-cache하고 있어 같은 capture의 sha로 갱신했다 — 해시를 고친 것이 아니라 capture를 promotion했다.
- M4-1 baseline executor가 실제로 요청을 집행한다(pytest 밖 live probe): HTTP GET 1회 → `BASELINE_SUCCEEDED`, `measurement_source ACTUAL_RESPONSE_BYTES`, 실측 body sha 일치, `socket_retired True`; redirect 요청 1회·Location 미추적 → `BASELINE_REDIRECT_NOT_ACCEPTABLE`; body cap read 중 감지(32768+1) → `BASELINE_BODY_LIMIT`; unrelated anchor에서는 요청 0건으로 `BASELINE_TLS_VERIFICATION_FAILED`, 올바른 anchor에서만 통과(`tls_verified True`) — insecure fallback 경로 없음; budget gate 3 요청·2 실행 → `BUDGET_EXHAUSTED`, gate 거절은 session code를 adopt하지 않는다.
- M2 rule registry(`src/aiddos/evidence/rules.py`)이 registry로 dispatch된다. recorded report bytes는 불변이고 defense gate는 verdict를 만들지 않는다(`verdict_authority OPERATOR_APPROVAL_REQUIRED`).
- Web 기본 병렬 실행에서 `producer-differential.test.ts` 2건이 5000ms timeout; single-worker와 단독 실행에서는 통과 → load artifact로 분류하고 gate 설정(testTimeout)은 변경하지 않았다.

### 2026-12-11 · chat fixture browser gate root cause fix

- fixture mode가 실제로 실패했다: `POST /api/v1/chat/sessions` → `503 CHAT_STORAGE_ERROR`. 원인은 harness가 store parent를 default umask(0775)로 만든 것 — chat storage는 group-writable parent를 refuse한다(`st_mode & 0o022`). harness가 owning directory를 owner-only(0700)로 만들고 기존 loose directory는 adopt하지 않는다.
- live 확인(fixture case, synthetic provider): agent/target/skill 모두 `browser exit 0`, `provider_requests 3`, `cleanup_verified true`, `wrapper_exit 0`, verdict `FIXTURE_BROWSER_PASS_NOT_REAL`.
- regression tests: `tests/chat/test_chat_tool_storage.py`(storage refuses group-writable parent), `tests/tooling/test_chat_tools_acceptance.py`(harness creates owner-only and refuses an existing loose dir). 재실행: test-chat 1138 passed(727.12s), test-tooling 317 passed(16.86s), ruff clean.
- pinned path 영향: `tools/chat_tools_acceptance.py`와 `tests/tooling/test_chat_tools_acceptance.py`는 chat bundle pin 대상이므로 recapture 시 drift 집합에 포함된다(현재 live-checked bundle의 drift 7 pins). `tests/chat/test_chat_tool_storage.py`는 pin 대상이 아니다.

## 2026-12-12 · operator-gated LIVE vertical (실행 경로)

transport 거절(`POST /api/v1/runs` → `LIVE_NOT_AVAILABLE`)은 그대로 두었다. LIVE는 operator decision
document로만 열리는 별도 vertical로 구현했다: `src/aiddos/lab/live_gate.py`(closed boundary +
confirmation 비교), `src/aiddos/lab/live_budget.py`(root당 1 claim = 단일 LIVE limit, append-only
create-only spend, 과다 예약은 clamp가 아니라 refuse), `src/aiddos/lab/live.py`(실행 state machine
SENSOR_PREP→BASELINE→TEST_LOAD→COLLECTION→VERDICT→REPORT), `tools/live_vertical.py`(operator entry
point; tool은 confirmation을 mint하지 못하고 이미 confirmed 값을 인자로만 받는다).

- tool이 confirmation을 default할 수 없다: 누락은 usage error(exit 2), 값 불일치는
  `GATE_CONFIRMATION_MISMATCH`로 refuse되고 state directory에는 아무것도 쓰이지 않는다.
  readDocument는 document별 limit을 사용한다(잘못된 limit이 다른 refuse code로 덮어쓰지 않는다).
- live demonstration(pytest 밖, operator-supplied fixture decision + loopback fixture):
  refuse run → exit 1, state contents `[]`. execute run → exit 0, fixture server가 실제로 본 요청
  `[('GET','/baseline','localhost')]`, `BASELINE_SUCCEEDED` / `measurement_source ACTUAL_RESPONSE_BYTES`,
  spent 1 · remaining 2, TEST_LOAD `TRANSMITTER_NOT_IMPLEMENTED`(`load_generated 0`, 장비 없음),
  VERDICT `defense_verdict null` + `verdict_authority OPERATOR_APPROVAL_REQUIRED`. machine은
  instrument acceptance·approval·verdict·traffic을 만들지 않는다.
- HTTPS로 재확인: `POST /api/v1/runs` → `LIVE_NOT_AVAILABLE`, capability `outbound_enabled false`.
- gate 재측정(serial): ruff / ESLint / typecheck / `git diff --check` clean, test-tooling 314 passed(17.23s),
  test-phase3-config(lab) 1079 passed(22.71s, LIVE 모듈 포함), web single-worker 3162/3163(잔존 red 1건 =
  chat bundle live pin, operator admission 대기), denial tests 24 passed.
- pin gate는 genuine fresh capture label `normal-wire-20261212-final`로 green:
  (51 cases, probe exit 0, PG `state CLEAN`, native `clean True`/`remaining []`), recorded
  `producer_source_sha256` == live `source_manifest(root)`, promotion byte-identical(341790 bytes,
  `8e2c405c1207f8d1abca88a67d739749ec349a5e14a7ada6a5bdc64dbdf3be53`), disk mode = Git index mode `100644`.
  capture 직후 source를 edited으므로 promotion 전에 같은 tool로 recapture했다(첫 capture root
  `normal-wire-20261212-live`는 superseded; web loader hard-cache는 promoted capture 값과 일치).

## 2026-12-12 · operator-gated MCP 연결과 LLM 추론

두 path 모두 기본적으로 closed 그대로다: blanket denial 계약과 그 regression test는 그대로 두고, closed path는 storage·DNS·socket read **이전에** refuse하고 admitted path만 실제 요청을 수행하도록 추가했다. authority는 operator 입력이고, code는 authority를 만들지 않고 answer가 policy·budget·verdict를 바꾸지 않는다.

### MCP 연결 (`src/aiddos/api/mcp_broker.py`, `POST /api/v1/mcp/connect`)

```text
authority gate → registered server read → confirmed decision compare → 실제 request 2회
```

- `authority().mcp_outbound_enabled` is false unless the operator sets the flag.
- decision은 closed key로 검증되고 `discovery_only must be True`, `confirmed_unix_ms`는 integer + 창 `0..3600000 ms`.
- confirmation은 tool이 mint하지 못한다: `sha256(canonical(decision))`을 주어진 값과 비교하고 다르면 `MCP_DECISION_NOT_CONFIRMED`. 다른 endpoint에 confirmed된 decision은 여기 permission이 아니다(`MCP_DECISION_MISMATCH`).
- `initialize` + `tools/list` 각각 server의 실제 answer(JSON 또는 single SSE event, session id carry), response size/connect/read bound, no proxy/env-netrc/redirect, single attempt.
- `tools/call`은 보내지 않는다 — device control은 authority 하에서도 unavailable(`MCP_DEVICE_CONTROL_NOT_AVAILABLE`).
- `McpServer.tools_count`는 closed `Literal[0]` 유지; discovered list는 그 request의 answer로 report되고 pinned snapshot에 기록되지 않는다.

Genuine run(reference SDK의 독립 구현 server, loopback):

```text
authority (closed by default): {"mcp_outbound_enabled": False}
unconfirmed decision: MCP_DECISION_NOT_CONFIRMED   (SEEN == [])
actual connection result: serverInfo {"name": "reference-observer", "version": "1.30.0"}
                          tools ["read_counter"], requests_made 2, source ACTUAL_SERVER_RESPONSE
device control: MCP_DEVICE_CONTROL_NOT_AVAILABLE
```

### LLM 추론 (`src/aiddos/api/ai_inference.py`, `POST /api/v1/inference`)

```text
authority gate → bounded envelope → credential reference resolve → 실제 request → answer report
```

- authority closed이면 storage read 전에 `AI_INFER_NOT_AVAILABLE`.
- credential은 name reference만 저장·report(`credential: "***"`); 값이 resolve되지 못하면 `AI_CREDENTIAL_UNAVAILABLE` + request 0.
- empty answer/non-conforming answer는 refusal(`AI_INFER_EMPTY`, `AI_INFER_PROTOCOL`)이고 `substituted_text false` — machine이 model의 말을 만들지 않는다.
- verification은 loopback fixture provider로 했다. 실제 local endpoint(`:1234`)은 credential 없이 **401** → live model request는 operator가 credential reference를 제공할 때까지 BLOCKED(chat으로 credential 값을 받을 수 없다).

### gate 재측정

```text
tests/api/test_mcp_broker.py + test_ai_inference.py: 12 passed
tests/tooling: 314 passed(genuine fresh capture, byte-identical promotion)
ruff check src tests/api tools: passed
```

retained capture label `normal-wire-20261212-mcp-inference`
(probe_exit 0, PG `state CLEAN`, native `clean True`/`remaining []`, recorded == live `source_manifest(root)`, 51 cases).
promoted fixture sha `a6d04c0988e83f0f1525e5502d95720d5784e3e9ca3c8744f22cb6bf96b51a10`(343,953 bytes,
disk mode `0644` = Git index `100644`), pre-promotion recorded value `8e2c405c1207f8d1abca88a67d739749ec349a5e14a7ada6a5bdc64dbdf3be53`.
UI catalog 문구는 recorded 그대로 두었다(closed default를 설명하는 문구이고, pinned producer bundle pin은 genuine recapture 없이는 green이 될 수 없다).

## 2026-12-12 · service에 반영(live instance)과 credential defect

- operator 지시로 owner-managed service environment에 authority flag를 추가했다: `DDOSPECTOR_MCP_OUTBOUND=1`, `DDOSPECTOR_AI_OUTBOUND=1`, credential reference 이름만 설정하고 값은 비워 두었다. flag는 인증이 아니고 아무 결정도 하지 않는다 — flag 없이 path는 storage·DNS·socket read 전에 refuse한다.
- service restart 후 live 확인:
  - MCP connect: confirmation 불일치 → `409 MCP_DECISION_NOT_CONFIRMED`; 일치 → `200 CONNECTED`, answer는 실제 server의 것(`serverInfo version 1.30.0`, `tools ["read_counter"]`, requests 2, session id carry). tools/call → `409 MCP_TOOL_CALL_NOT_AVAILABLE`.
  - inference: reference가 resolve되지 못하면 `503 AI_CREDENTIAL_UNAVAILABLE` + request 0.
  - `GET /api/v1/ai-settings/capability`는 이 process의 actual authority를 report한다(`outbound_enabled true`). UI catalog 문구는 pinned 그대로(closed default 설명) — catalog이 live state를 반영하지 않는다는 점은 확인된 한계다.
- defect 발견 후 root cause fix: empty credential reference가 `INTERNAL_ERROR`로 흘러 request까지 갈 수 있었다(blank `Authorization` header). `resolve_credential`이 empty를 unresolved로 treat → `AI_CREDENTIAL_UNAVAILABLE`(503). regression test 추가(empty + missing 두 case, request 0 assertion).
- 이 source 변경으로 pin gate가 red → genuine fresh capture label `normal-wire-20261212-credential-refusal`로 green(51 cases, probe_exit 0, PG CLEAN, native clean, recorded == live manifest). promoted sha `662f4797397796cff0f7966d30d6237ace97b8fa9ea27e99a776a70ce8e4d227`(342,941 bytes, mode `0644` = index `100644`), byte-identical, web loader hard-cache promoted 값과 일치(51 passed).
- operator store 영향(정직 기록): live 확인 과정에서 API를 통해 store를 writing했다. `PUT /api/v1/ai-settings`가 profiles 목록을 replacement해서 **그 전에 있던 profile 값은 복원 불가능하다**(audit는 content를 저장하지 않고, retained snapshot에도 content가 없다; audit entry 27건 중 마지막 2건이 이 write다). demo profile 1개와 demo MCP server record 3개가 남았고 기존 operator server record는 보존됐다. mcp_servers에는 DELETE route가 없어서 API로 제거할 수 없고, profiles는 PUT으로 비울 수 있다 — operator 결정 필요.

## 2026-12-12 · LIVE / MCP / 모델 추론 활성화

세 capability를 정적 `false`에서 바꾸는 작업은 문구 수정이 아니라 실제 runtime 경로 연결로 완료했다. process authority flag는 path만 열며 per-request confirmation·profile·credential·scope·budget을 만들지 않는다.

- workspace/health는 실제 process authority를 fail-closed로 합성한다. 하나라도 outbound capability가 열리면 `mode=OPERATOR_GATED_OUTBOUND`; 현재 service는 `live_execution`, `mcp_connect`, `llm_inference` 모두 `true`이고 UI의 `/approvals`, `/settings`, overview/shell도 `사용 가능`/`OPERATOR GATED`를 표시한다.
- LIVE: `POST /api/v1/live/preflight`가 independently-confirmed profile 뒤 owner-only state root만 준비하고, `POST /api/v1/runs`가 profile/gate/authority 별도 confirmation과 site/policy를 검증한 뒤 기존 M5 vertical을 실행한다. 실제 loopback service run은 `BASELINE_SUCCEEDED`, fixture가 본 요청 `GET /baseline Host: localhost`, test load 0, verdict null. 성공 finalization은 API와 `terminal.json` 모두 `code:null`; malformed instrument/policy는 claim 전에 거절되어 state를 소모하지 않는다. 요청당 단일 `now_ms`로 temporal gate를 재검증한다.
- MCP: UI에 operator decision + 별도 confirmation 입력을 추가했다. 실제 reference SDK server에 `initialize → notifications/initialized → tools/list` 3회(session carry), `serverInfo {reference-observer, 1.30.0}`, `read_counter`, `source ACTUAL_SERVER_RESPONSE`; 선택 metadata는 bounded read 후 `{name,version}`만 report. `tools/call`은 계속 `MCP_TOOL_CALL_NOT_AVAILABLE`.
- inference: UI가 저장 profile로 `/api/v1/ai/inference`를 호출하고 strict actual-response parser만 표시한다. 실제 provider 응답은 `source ACTUAL_MODEL_RESPONSE`, credential `reference_resolved`, authority `NONE`으로 확인했다. credential 값은 tracked/service 문서에 저장하지 않고 owner-only EnvironmentFile(mode 0600)로 분리했다. credential이 있으면 HTTPS 또는 literal loopback HTTP만 허용하고, per-profile rate/concurrency 및 process-wide single outbound gate를 적용한다.
- 세 동기 outbound path는 bounded semaphore + threadpool로 ASGI event loop에서 격리한다. AI timeout/HTTP failure, invalid finish reason, MCP metadata/route binding, LIVE fsync orphan cleanup을 고정 error contract로 처리한다.
- 서비스 반영: API/Web user services active; UI store bytes는 restart 전후 동일. canonical private-CA HTTPS workspace도 위 capability와 mode를 반환한다.
- pin gate는 genuine fresh capture label `normal-wire-20261212-capabilities-final-release`로 green: 51 cases, probe exit 0, PG CLEAN, native clean/remaining `[]`, recorded source == live source manifest. byte-identical promoted fixture sha `b9d1fa76a86630f4ca2cc966c5c8a34cf05567fc8554dfd57fe915b43360a3ef`(345467 bytes, disk 0644 = Git index 100644); pre-promotion value `daba3c6f3c24b888c8544eaa4a81424d435a4c688d3cf479bfb2d1fff1693207`.
- current-source chat fixture browser gate는 agent/target/skill 세 case 모두 `FIXTURE_BROWSER_PASS_NOT_REAL`, browser exit 0, provider requests 3, children/handlers cleanup verified. recorded chat bundle pin promotion은 machine이 발행할 수 없는 parent admission이 필요하므로 계속 BLOCKED다.

## 2026-12-13 · outbound capability 최종 hardening

- LIVE preflight는 profile digest에 바인딩되고, in-flight 화면 이탈·명시 discard·5분 stale cleanup으로 owner-only 빈 state를 회수한다. terminal outcome은 durable session code/state와 일치해야 하며, clean `EXPIRED`/`CANCELLED`/`SESSION_CLOSED` 증거는 보존하고 불확실한 retirement만 503으로 격상한다.
- LIVE frontend는 success/failure shape, gate, 단일 budget, stage outcome/필드, instrument acceptance digest, 요청 policy의 missing evidence, session callback 회계를 exact하게 검증한다. React StrictMode에서도 preflight 완료 상태를 유지하고 실제 unmount 뒤 도착한 state는 폐기한다.
- MCP는 exact integer schema/JSON-RPC id, visible-ASCII bounded session id, protocol-complete `initialize → notifications/initialized → tools/list`, bounded unique object schemas만 실제 server response로 보고한다. `tools/call`은 계속 unavailable이다.
- inference는 4096자 prompt가 UTF-8에서도 request envelope에 들어가며 request/response size 오류를 분리한다. AI settings는 historical IDNA2003 snapshot readback과 신규 IDNA2008 admission을 분리한다.
- baseline은 유효한 중복 non-framing header를 허용하고 framing ambiguity만 거절한다. socket close 결과가 불확실하면 `socket_retired=false`와 transport failure로 기록한다.
- 최종 gate: `make test` exit 0 — API 2035, chat 1139, Web 3180, tooling 314, runs 1219, evidence 245, lab 1085 passed. chat current-source producer positive 4건은 operator parent admission이 없어 명시적 BLOCKED(skip)이며 recorded hash를 수정하지 않았다. Playwright 84/84, `make lint`, `make build`, `git diff --check`도 green이다.
- 서비스 재기동 뒤 `.local/ui-drafts.json` hash는 동일했다. 실제 service check는 LIVE `BASELINE_SUCCEEDED`/owned `GET /baseline`, MCP `CONNECTED`/3 requests/actual `read_counter`, LLM `ACTUAL_MODEL_RESPONSE`/`DDOSPECTOR_FINAL_OK`를 반환했다. 배포 UI `/settings`는 실제 실행·MCP 연결·LLM 추론을 모두 `사용 가능`으로 표시한다.
- Producer pin gate는 실제 capture label `normal-wire-20261213-capabilities-release-final3`로 green이다. 해시를 고쳐 green으로 만든 것이 아니다. 51 cases, probe exit 0, PG `CLEAN`, native `clean true`/`remaining []`, recorded `producer_source_sha256` == live `source_manifest(root)`. promoted fixture는 capture와 byte-identical하며 sha `b045274abfd515db51cad275bfc1fc4556a3a9e470d0037e535a42bfef73bf91`(346535 bytes, disk mode `0644` = Git index `100644`), pre-promotion 값은 `57e259d9c9fa70c98b28c6c2fe44b2b693cf30b04b5e3957079d029aaa6eda0c`이다. `normal-wire-20261213-capabilities-release-final`과 `...-final2`는 이후 source 변경으로 superseded되었고 promote하지 않거나 최종 fixture에서 교체됐다.

## 2026-12-13 · explicit confirmation + scoped action vertical

- 수동 SHA 입력 UI를 제거하고 공통 `validate → exact summary → explicit operator confirm → single-use token → execute` 흐름을 추가했다. 서버 내부 digest는 byte binding에만 쓰며 validation/confirmation response에는 노출하지 않는다. 잘못된 kind/binding 제출은 token을 소모하지 않고, 성공 실행 직전에만 소비한다.
- LIVE는 profile preflight 뒤 전체 bundle을 무통신 검증한다. 확인된 plan은 동일한 owned target에 baseline 1회 + 최대 2개의 순차 TEST_LOAD를 단일 누적 예산 안에서 실행한다. interval은 1000..5000 ms, 요청 수는 1..2, proxy/retry/redirect 없음, 기존 TLS/source bind/session deadline을 재사용한다.
- deterministic result는 전체 방어 판정이 아니라 `SERVICE_PROBE_ONLY` 범위다. 계획된 TEST_LOAD가 완전히 성공하고 모든 service-probe response가 수집된 경우에만 `SERVICE_PROBE_SATISFIED`를 만들며 authority는 `DETERMINISTIC_RULE_ENGINE`; AI는 사용하지 않는다. partial/terminal/0-request/window-exhaustion 결과는 verdict null로 유지한다.
- MCP는 연결 validation/confirmation과 별도로 one-shot tool validation/confirmation을 요구한다. 실행 직전 `initialize → notifications/initialized → tools/list`를 다시 수행하고 지원하는 recursive JSON Schema subset으로 arguments를 검사한 뒤 no-retry `tools/call` 1회를 보낸다. post-effect response가 불완전하면 `MCP_TOOL_EFFECT_UNKNOWN`으로 격리하고 자동 재시도를 금지한다.
- UI는 validation summary를 카드로 표시하고 운영자가 명시적으로 확인한 뒤에만 실행한다. MCP actual tool result와 LIVE TEST_LOAD/service-probe result를 raw JSON 기본 노출 대신 구조화된 상태로 표시한다.
- 이전 explicit-confirmation capture와 safety re-review capture는 각각 evidence label `normal-wire-20261213-explicit-confirmation-actions-release`, `normal-wire-20261213-explicit-actions-final`로 보존한다. 두 fixture는 당시 source에서 genuine 51-case capture를 byte-identical promote한 기록이지만 host-specific raw observations를 포함해 현재 release pin에서는 supersede한다.
- 현재 release는 schema v3 portable logical projection을 요구한다. private raw capture는 source/run binding 검증에만 사용하고 promoted bytes에는 personal path, executable/cwd, PID, boot ID, container/invocation identifier를 넣지 않는다. 최종 hash와 byte length는 blocking review 뒤 동결된 source로 genuine recapture한 실제 receipt에서 갱신한다; hash 수동 교체로 gate를 green 처리하지 않는다.

## P2-04 · 오프라인 보고서 웹 호환성 (2026-12-20)

`eab34d3`의 보조표 수정과 별개로, 웹이 `TCP_ALLOW_CAPTURE_V1`만 허용해 서버가 저장한 차단·탐지 필수 보고서를 열 수 없었다. 이제 [저장 보고서의 정책과 규칙](docs/PHASE2_EVALUATION.md#p2-04-web-and-stored-report-agreement)이 맞아야 상세 표시와 내보내기를 허용한다. 캡처만 있는 탐지 필수 보고서는 항상 `UNKNOWN`이다. 다른 Run에 연결하거나 지원하지 않는 규칙을 `UNKNOWN`으로 포장한 경우는 거절한다.

- `p204-next-X07eny7A`: 격리 PostgreSQL과 별도 평가 프로세스로 OFFLINE Run 4건의 보고서 13건을 생성했다. 원본 재조회·재평가·저장 결과가 일치했다. 같은 파일명과 100% 일치율도 등록된 합성 쌍이 아니면 출처 `UNVERIFIED`, 결과 `UNKNOWN`이었다.
- 실제 ASGI 응답 바이트를 Node와 Chromium에서 재생했다. 수정 전 유효한 보고서 7건(차단 3·탐지 필수 4)이 거절됐고, 수정 후 13건 모두 표시됐다. 영·한 JSON은 같은 내용과 바이트를 유지했고 독립 HTML에도 단일 기준 결과와 방어 미평가 상태가 표시됐다. 운영 서비스 연동 시험이나 실측 평가 수용은 아니다.

## M2-1 · 오프라인 판정 계약 확정 (2026-12-20)

운영자는 [M2-1 계약](docs/stages/S04_OFFLINE_EVALUATION.md)에서 기존 파일의 오프라인 평가를 우선하고(D1), 비식별 입·출력 PCAP과 서비스 관측, 정책상 필요한 장비 이벤트·자원 지표를 대상으로 정했다(D2). 기준별 결과·근거와 여섯 분류 중 해당하는 요약 하나를 함께 표시한다(D3). 근거 또는 시각 경계가 불명확하면 보류하며, 반입한 원본·판정 근거·실패 기록은 자동 삭제하지 않는다.

결정 범위는 계약이다. [S02~S04 잔여 작업](docs/IMPLEMENTATION_CAMPAIGN.md#m2-1)과 G3는 미완료다. 새 자료 반입·실측 판정·운영 변경은 없으며 `defense_verdict`는 계속 `null`이다.

`c6e2914`에서 [기존 합성 평가](docs/PHASE2_ACCEPTANCE.md)를 다시 확인했다. 입·출력 기록이 10건 중 9건 일치한 두 예제는 같은 95~100% 정책에서 서로 다른 결과를 냈다. 수집 범위가 확인된 예제는 `VIOLATED`, 범위를 모르는 예제는 `UNKNOWN`이었다. 세 예제 모두 재조회한 보고서가 최초 결과와 같았고 `defense_verdict`는 `null`이었다.

- **보정 전(`7cf6a51`)**: 탐지가 필수인 합성 대조에서 분석기와 보고서는 `UNKNOWN`이었지만 `rules.criteria()`는 빈 장비 이벤트 객체에도 탐지를 `SATISFIED`로 표시했다. 저장 보고서에서 탐지 성공이 발행된 문제는 아니다.
- **[기존 P2-04 보조표 보정](docs/PHASE2_EVALUATION.md#p2-04-correction-capture-only-criteria)**: 캡처만으로 확인할 수 없는 탐지와 전체 필수 자료 충족 여부는 `UNKNOWN`으로 유지한다. 사실 분리 항목은 비교 사실이 있고 양쪽 관측값이 분석 기록과 자료형까지 일치할 때만 충족이다. 별도 `defense_gate`는 역할 값의 존재만 확인하며 실측 판정 권한을 주지 않는다.
- **v1 회귀(`edf254c`)**: [합성 보고서 시험](tests/evidence/test_report_codec.py)은 유효한 선언과 v1 보고서 생성 가능 여부를 구별한다. 탐지 비필수 차단 정책의 전달 상한이 양수이거나 장비 이벤트를 별도로 요구하면 선언이 유효해도 적용할 v1 규칙은 없다.
- **검증 범위**: 커밋 전 동일 트리에서 전체 직렬 검증을 실행했다. Web의 Chat 재캡처 승인 대기 항목은 통과로 세지 않았다. 커밋 후 별도 체크아웃에서 `make doctor`, `make lint`, `make build`, `make test-phase2-evaluation`과 합성 보고서 재조회·Run/이벤트 불변·시험 DB 정리를 확인했다. 이는 실측 계약 구현 검증이 아니다.

## G2 · 감독형 OFFLINE 상태 보존 판정 (2026-12-20)

[단일 워커로 운영하는 MVP 범위](docs/PHASE1_WORKER.md#g2-supervised-offline-state-retention)에서 G2를 충족했다. `915847f`의 별도 체크아웃에서 중단 후 이전 세대의 쓰기 차단, 취소·완료 경합, 명시적 해소 후 새 작업 완료와 API 재시작을 확인했다. 제품 동작이나 권한은 바꾸지 않았다.

- 기존 시험과 별도로 워커·API 종료 후 같은 볼륨으로 격리 PostgreSQL을 재시작했다. 14개 환경의 Run 19건, 이벤트 94건, 결과 8건과 할당량이 재시작 전후 일치했다. 성공 8건에만 결과가 각각 하나 있었고 취소 7건은 결과가 없었다. 대기 4건은 미시도 2건과 재대기 2건으로, 완료나 유실이 아니다.
- 근거: 로컬 기록 `g2-jmHriigi`의 `phase1.xml`, `durability/summary.json` 및 환경별 `before.json`·`after.json`. 이 추가 비교는 기본 테스트에 포함되지 않는다. 실행 중 DB 장애, 자동 복구·다중 워커, [전체 S02](docs/S02_VERIFICATION_STATUS.md#what-carries-forward) 및 방어 효과 판정은 별도다.
- M1-6은 보류한다. 현재는 한 번에 한 Run을 지정하며 동시 실행 요구나 합의된 처리량 목표가 없다. 동시 실행이 필요해지거나 실측 대기 시간·적체가 목표를 넘으면 별도 검증한다.

## M1-5 · 복구 이력 화면과 응답 대조

- [읽기 전용 브라우저 검증](docs/S02_RUNS_UI.md#m1-5-read-only-history-after-operator-recovery)에서 운영자 해소 후의 `QUEUED`(이전 시도 있음)·`CANCELLED`와 미실행 대기·새 작업 완료를 구분했다. 두 복구 경로를 한국어·영어, 너비 1440·1024·390에서 확인했다. 새 요청 ID 조회는 화면이 자동으로 수행한 복구가 아니라 별도 비교 요청이다.
- [A01~A20 대조표](docs/S02_VERIFICATION_STATUS.md#m1-5-evidence-and-deferrals)에 실증 범위와 이월 근거를 기록했다. 과거 자료 재생, 이번 읽기 전용 확인, 전체 S02 수용은 서로 다른 범위다. OFFLINE 준비 성공은 장비의 방어 판정이 아니다.

## M1-4 · 고착된 OFFLINE Run 해소 후 새 작업 실행

- [운영자 해소 절차](docs/PHASE1_WORKER.md#m1-4-submitting-a-new-run-after-recovery): 임대 시간이 지나도 미해소 작업은 새 워커 실행을 막을 수 있다. 대상 ID·상태·세대와 허용된 조치를 확인한 뒤 해당 Run 하나만 처리한다. `REQUEUED`는 기존 작업의 재실행 허용이나 완료를 뜻하지 않는다.
- 격리된 PostgreSQL에서 `RUNNING`과 `CANCEL_REQUESTED` 두 경우에 대해 워커 진입 거절, 명시적 해소, 이후 제출한 새 작업의 단일 완료, API 재시작 후 이력 일치를 확인했다. 기존 대기 작업은 실행하지 않았다. 이 시험은 로컬 HTTP·CLI 경로에 한정되며, 운영 환경 복구나 사용자 신원 감사에 대한 검증은 아니다.

## M1-3 · 감독형 OFFLINE 취소·완료 경합

- [운영자 확인 절차](docs/PHASE1_WORKER.md#m1-3-when-cancellation-races-completion): 결과 불명은 실패나 롤백을 뜻하지 않는다. Run·원래 요청 ID와 이벤트를 대조한다. 승인 없는 자동 재시도는 하지 않는다.
- 감독형 `--run-id` 종료 진단과 기존 데몬 재접속 정책을 분리했다. 격리 PostgreSQL에서 취소와 완료의 잠금 경합 11개를 확인했다. 성공 5개·취소 6개 모두 종료 이벤트는 한 번뿐이었다. 미결 취소 2개는 임대 만료 전 해소가 거절됐고 만료 후 운영자 명령으로 해소했다.
- 정상 응답 증거는 `normal-wire-20261219-m1-3-final1`(schema 3, 255920 bytes, SHA-256 `d52cbbe883066f5e1966fdc45505499c2b58fc4e8eb4e27c23a18061017e8bcf`)이다. 경합 시험과 별개다. 아래 PR #7의 캡처는 당시 소스의 기록이다. 자세한 내용은 `docs/NORMAL_WIRE_VERIFICATION.md`를 참조한다.

## 2026-12-19 · guided operator workflow (PR #7 병합 당시 기록)

- LIVE 준비 상태 폐기와 실행, MCP 연결과 도구 호출은 각각 관련 작업 사이에 중복 실행을 차단하고 이력은 별도로 보존한다. 요청 처리 전의 명시적 거절과 결과 불명을 구분하며, 준비 상태 폐기 도중 화면을 떠나면 교체 요청을 시작하지 않는다.
- `normal-wire-20261219-guided-final1`에서 115개 소스 항목을 확인하고 실제 PostgreSQL/worker 캡처를 원본 기록으로 재구성했다. 51개 사례(실제 응답 12개, 기존 거절 사례 39개)가 담긴 결과를 바이트 변경 없이 반영했다. 이 검증은 전체 릴리스 검증이나 운영 대상 실행 승인을 대체하지 않는다. 세부 근거는 `docs/NORMAL_WIRE_VERIFICATION.md`에 있다.

## 2026-12-17 · 이전 후보 기록 (현재 소스 검증 아님)

- `normal-wire-20261217-guided-final3`와 `guided-ux-release-final4`는 당시 캡처와 직렬 검증 기록이다. 이후 API 소스가 변경되어 해당 캡처, 검증 결과와 당시 서비스·브라우저 관찰을 현재 후보의 증거로 사용하지 않는다.
- 2026-12-16 operator confirmation 뒤 LIVE baseline 1회 + TEST_LOAD 2회와 MCP discovery 3회 + 별도 `read_counter({})` 1회를 loopback reference peer에서 관찰했다. 이는 source-bound release proof가 아닌 dated operational observation이며 반복 권한을 만들지 않는다. 세부 범위와 receipt digest는 `docs/history/2026-12-16-OPERATOR_GATED_EFFECT_ACCEPTANCE.md`에 기록했다.

## BLOCKED (2026-12-11)

- 당시 Web 3,163건 중 Chat 번들의 소스 불일치 1건이 실패했다. 브라우저 fixture 3건의 성공으로 대체하지 않았다. 이력 정정: [합성 제공자 재캡처](tests/chat/chat_skill_capture.py)는 운영자가 별도로 승인한 뒤 `--admitted-current-capture`로 실행한다. `--parent-admission` 및 보정 사유는 [실제 모델 경로](tools/chat_tools_acceptance.py)의 통제이며 이 재캡처에 쓰지 않는다.

## S02 A03 · 원본 읽기와 등록 시점 (2026-12-20)

`4810897`의 제품 코드에서 [A03 회귀 시험](docs/S02_VERIFICATION_STATUS.md#registry-capture-checks)으로 다음 두 경계를 확인했다. 시험용 ASGI 요청과 격리 PostgreSQL을 사용했으며 운영 서비스는 변경하지 않았다.

- 시나리오 원본을 읽는 중 요청 취소·연결 해제·기한 만료를 각각 일으켰다. 응답 처리가 끝나도 읽기가 끝나기 전에는 슬롯을 유지했다. 원래 스레드가 파일과 잠금을 반납했고, 늦게 반환된 스냅샷은 등록되지 않았다. 요청 ID 조회는 404였고 기존 Run·이벤트·할당량은 그대로였다.
- 정상 요청에서는 스냅샷을 읽은 뒤 등록 전에 다음 버전을 저장해도 처음 읽은 정책이 등록됐다. 그 뒤 원본 부재·손상·쓰기 격리를 각각 재현했을 때 별도 단일 워커는 저장된 버전으로 준비를 마쳤다. 방어 결과는 미평가다.

## S02 A04 · 생성 응답 유실과 동일 요청 복구 (2026-12-21)

`0f0920c`의 제품 코드에서 [등록 경계](docs/S02_VERIFICATION_STATUS.md#request-replay-checks)와 [전용 Chromium 복구 경로](docs/S02_RUNS_UI.md#a04-recovering-a-lost-submission)를 확인했다. 8,192바이트 시나리오의 원본이 사라지거나 손상된 뒤에도 새로고침은 자동으로 다시 제출하지 않았다.

- 커밋 전 요청 ID 조회는 404였다. 이때 즉시 재시도하면 원본 오류가 날 수 있지만 최초 요청은 이후 등록될 수 있다. 커밋 뒤에는 원래 요청을 그대로 재전송하면 같은 Run으로 돌아오고 같은 키로 버전을 바꾸면 409로 거절됐다.
- 브라우저가 커밋 뒤 정상 조회 응답을 받으면 재제출 없이 복구했다. 404를 받거나 조회 응답까지 잃은 경우에는 명시적 재시도 뒤 Run ID 조회로 확인했다. 각 격리 사례에서 Run과 최초 이벤트, 예약은 하나였다. 워커 실행이나 실측 평가는 포함하지 않았다.

## S02 A12 · 요청 거절과 저장 상태 (2026-12-21)

[실제 HTTP 거절 시험](docs/S02_VERIFICATION_STATUS.md#request-rejection-checks)에서 새 OFFLINE 경로의 잘못된 LIVE 입력은 422, 형식이 맞는 LIVE 입력은 409였다. LIVE 권한이 닫힌 기존 `/api/v1/runs`는 빈 본문과 잘못된 JSON도 409로 거절했다. 본문 한도와 프레임 수는 별도 ASGI 시험으로 확인했다.

등록 전 거절에서는 처리 슬롯 진입·비동기 DB 연결·시나리오 이력 읽기가 관찰되지 않았다. 저장 상태가 필요한 오류는 별도로 확인했다. API 종료 뒤에도 기존 Run 다섯 테이블과 초안·시나리오 파일이 같았고, 관찰 대상 Python DNS·소켓 송신·외부 프로세스 실행 시도는 없었다. 실제 장비나 운영 서비스 시험은 아니다.

## S02 A02 · 대기 Run 재시작 검증 (2026-12-21)

[격리된 재시작 시험](docs/S02_VERIFICATION_STATUS.md#queued-run-restart-checks)에서 API만 재시작했을 때와 같은 볼륨의 PostgreSQL을 재시작했을 때를 DB 시작 시각으로 구별했다. 두 경우 모두 새 API를 띄우기 전에 별도 SQL 연결로 최초 요청·스냅샷·이벤트 바이트가 그대로임을 확인했다.

DB 중단 중 요청 ID 조회는 503이었다. 복구 후 조회와 같은 요청의 재전송은 최초 상세 응답과 일치했다. 워커를 실행하지 않아 Run은 `QUEUED`로 남았으며 이벤트와 예약은 하나씩 유지됐다. 커밋 도중의 DB 장애나 워커 복구 시험은 아니다.

## S02 A01 · 기존 API와 시나리오 보존 (2026-12-21)

[격리된 보존 시험](docs/S02_VERIFICATION_STATUS.md#s01-preservation-checks)에서 정상·쓰기 격리·복구 티켓 대기 상태로 구분해 이전 시나리오 버전을 등록했다. 요청 ID 복구, 재시도, 취소와 단일 워커 처리 뒤에도 초안과 이력, 보류 파일·보관본, 기존 경로의 기본 차단 응답이 유지됐다. S02는 격리를 풀거나 티켓을 소비하지 않았다.

원본을 읽는 중 종료를 요청하면 정리 미완료로 보고했다. 읽기를 해제한 뒤에는 원래 스레드가 파일과 잠금을 반납했다. 과거 S01과 현재 제품 사이에 이미 존재하던 차이는 이번 작업으로 생긴 변경과 구분했다.

## S02 A11 · 등록 한도와 슬롯 반환 (2026-12-21)

[격리된 용량 시험](docs/S02_VERIFICATION_STATUS.md#capacity-and-retirement-checks)에서 마지막 한 자리를 두고 서로 다른 네 요청이 경쟁했다. 한 건만 등록됐고 나머지는 미완료 16건에서 429, 보존 128건에서 409를 받았다. 모든 작업이 종료된 뒤에도 예약 용량 8,388,608바이트가 유지됐다.

원본 처리와 실행 대기, DB 정리를 지연한 경우 모두 취소나 응답 완료만으로는 슬롯이 반환되지 않았다. 한 건의 정리가 끝나자 한 건만 새로 들어왔다. 실제 요청과 테스트용 크기 경계 입력은 구별했다.

## S02 A13 · 동시 조회와 저장소 복구 (2026-12-21)

[격리 HTTP·PostgreSQL 시험](docs/S02_VERIFICATION_STATUS.md#read-consistency-and-recovery-checks)에서 목록을 읽는 동안 Run이 5건에서 7건으로 늘었다. 기존 범위에서는 처음 5건만 한 번씩 조회됐고, 새 조회에는 7건이 보였다. 이벤트 조회 중 추가된 취소 기록은 다음 요청부터 보였다.

정상 빈 목록은 200, 저장소 준비 실패는 503으로 구별했다. DB 중단 중 기존·신규 API 모두 캐시로 응답하지 않았다. 복구 후 조회는 취소·시간 초과·기한이 지난 대기 상태를 변경하지 않았다. 기한 경과는 시험용 SQL로 구성했으며 워커의 실제 만료 처리를 검증한 것은 아니다.

## S02 A15 · 저장소 무결성과 연결 정리 (2026-12-22)

[격리 PostgreSQL·API 시험](docs/S02_VERIFICATION_STATUS.md#storage-integrity-and-disposal-checks)에서 실행 계정의 권한 부족, 불변 트리거, 테이블 제약 위반을 구별했다. 손상된 요청·스냅샷·이벤트·결과는 조회·재전송·취소 모두 503으로 거절했고 저장값은 변경되지 않았다.

등록 트랜잭션을 중단하거나 커밋한 뒤 연결 정리 오류를 주입했다. 최초 응답은 유지됐고 닫힘을 확인하지 못한 연결은 슬롯을 점유한 채 종료 미완료로 보고됐다. 단일 워커 CLI의 설정 누락·할당량 불일치 거절은 실제 실행했고, 워커의 복합 정리 오류는 DB 없는 제어 흐름 시험으로 구분했다.

## S02 A14 · 오프라인 준비 결과 재현성 (2026-12-22)

[준비 결과 검증](docs/S02_VERIFICATION_STATUS.md#manifest-reproducibility-checks)은 같은 스냅샷을 서로 다른 요청으로 등록하고, 단일 워커를 한 번에 하나씩 실행해 독립 기대값·DB 결과·HTTP 응답을 바이트 단위로 대조한다. 증거는 요구 목록일 뿐이며 측정값과 방어 판정은 없다.

두 Run은 각각 첫 시도다. 완료된 Run의 재실행은 거절되며, 시도 번호를 바꾼 메모리 시험은 실제 재시도나 장애 복구를 입증하지 않는다.

## S02 A16 · HTTP 응답과 복구 영수증 (2026-12-22)

[클라이언트 검증](docs/S02_VERIFICATION_STATUS.md#client-wire-and-receipt-checks)에서 OFFLINE API가 반환한 409 `LIVE_NOT_AVAILABLE`을 Runs 응답 디코더가 잘못된 응답으로 처리하는 문제를 재현했다. 클라이언트가 확인하는 문구를 서버와 맞췄다. 상태·코드·문구가 다른 응답은 계속 거절하며 실행 권한은 바뀌지 않는다.

취소 요청과 완료 시각이 다르면 두 이벤트가 모두 가능한 이력만 허용한다. 기한 전에 취소를 요청한 경우 기한 이후의 완료는 허용하되, 중간 요청이 들어갈 수 없는 응답과 영수증은 거절한다.

Node와 Chromium에서 새 HTTP 응답, 변조 대조군, 기존 고정 자료를 구분해 대조했다. Chromium 새로고침 전후에 최초·대기·완료 영수증 바이트가 일치했다. 실제 화면 조작이나 저장소 장애 시험은 별도다.

## S02 A17 · 실행 화면의 복구와 관찰 (2026-12-22)

[한·영 Chromium 시험](docs/S02_VERIFICATION_STATUS.md#browser-recovery-and-observation)에서 제출 영수증 저장·갱신·해제 실패와 응답 유실을 재현했다. 삭제가 확인되지 않으면 자동 조회가 삭제를 반복하지 않는다. 조회 도중 보류된 요청과 일치하는 응답을 발견하면 응답을 채택하지 않고, 명시적 재시도에서 같은 영수증의 조회 키를 쓴다.

같은 실행을 이력에서 다시 선택하면 기존 조회 기한을 유지하면서 이력의 식별자도 대조한다. 취소 실패 뒤에는 재전송 응답만으로 다시 취소할 수 없다. 저장과 삭제가 연이어 실패하면 두 경고를 함께 표시하고 자동 저장을 중지한다.

잘못된 실행 ID를 입력해도 기존 관찰과 검증 결과는 유지된다. 자동 조회 기한이 끝나면 추가 요청 없이 안내가 표시된다. 브라우저는 실제 앱을 실행하고 시험에서 HTTP 응답과 저장소 오류, 시간을 제어한다. A17만으로 서버 변경이나 워커 연동을 입증하지 않는다.

## S02 A18 · 단일 워커와 실행 화면 대조 (2026-12-22)

[전용 통합 시험](docs/S02_VERIFICATION_STATUS.md#supervised-browser-pipeline)에서 Chromium이 실제 HTTP로 제출한 실행을 격리 PostgreSQL에서 확인하고, 별도 워커로 그 실행만 처리했다. 8,192바이트 원본이 없어지거나 손상돼도 정상 제출과 [응답 유실 후 복구](docs/S02_RUNS_UI.md#a18-supervised-browser-check) 모두 같은 실행의 스냅샷·결과·이벤트가 상세 화면, 새로고침, 새 탭에서 일치했다. 준비 성공은 방어 효과를 평가했다는 뜻이 아니다.

워커가 가져가기 전 취소는 결과를 만들지 않았다. A의 복구 응답을 지연한 동안 B를 조회·취소해도 A의 영수증은 바뀌지 않았고, A의 복구가 끝나도 B의 화면과 포커스가 유지됐다. 오래되거나 다른 실행에 속하거나 잘못된 응답은 브라우저에만 주입했다. 서버 장애나 워커 복구 시험으로 집계하지 않는다.

## S02 A19 · 키보드 이동과 화면 표시 (2026-12-23)

실행 상세를 닫으면 마지막으로 상세를 연 요소에 포커스가 돌아간다. 보류 영수증 해제 등으로 그 요소가 사라졌다면 실행 ID 입력칸으로 돌아간다. 이력 표와 탐색 메뉴의 포커스 테두리, 짧은 화면에서 상단 바에 가리던 닫기 버튼과 전체 기록의 스크롤 영역을 조정했다.

[전용 한·영 Chromium 시험](docs/S02_VERIFICATION_STATUS.md#keyboard-and-layout)에서 8,192바이트 시나리오와 실행 상태별 이벤트를 표시하고 긴 ID·다이제스트·원문, 이력 페이지 이동, 응답 대기 중 닫기와 재조회 실패를 확인했다. 별도 로컬 API 시험에서는 S01 변경의 저장 확인과 두 버전의 이력을 대조하고 Runs·Agent·Campaign의 실행 잠금을 확인했다. 실제 방어 효과나 운영 준비 상태를 평가한 것은 아니다.

## S02 A20 · 로컬 자원 회수와 API 종료 (2026-12-23)

[로컬 종료 시험](docs/S02_VERIFICATION_STATUS.md#local-release-checks)에서 이름과 라벨이 같은 자원도 생성 기록이 없으면 인수하지 않았다. 별도 시험용 소켓에는 연결이 들어오지 않았다. 격리 DB 쓰기와 재조회 후 의도적으로 실패시켜 원래 오류가 보존되고, 해당 컨테이너와 볼륨만 회수되는지 확인했다.

정상 API 종료와 미완료 종료를 구분했다. 원본 읽기·드라이버 반환·연결 종료를 지연하고 한 연결의 닫기 결과를 미확인으로 남기면, 공유 유예 시간 뒤 API가 `INCOMPLETE`를 기록하고 새 실행과 조회를 거절했다. 지연을 해제하거나 시험 프로세스가 끝나도 이 기록을 `CLEAN`으로 바꾸지 않는다.

## S02 D7 · 요청별 정리 관찰 (이전 기록, 2026-12-27)

[API 수명 관리](src/aiddos/runs/lifetime.py)는 정리 진입 시각부터 요청마다 별도로
1초를 관찰한다. 관찰 종료로 작업을 취소하거나 슬롯을 반환하지 않는다. 관리자는
최근 네 건의 시각과 결과만 메모리에 보관한다. [시차 시험](docs/S02_VERIFICATION_STATUS.md#capacity-and-retirement-checks)에서
연결 종료와 롤백 반환 순서를 바꿔도 점유는 2→2→1→0이었다. 응답과 종료 진단의 형식은 그대로다.

운영자 승인 후 같은 D7 소스로 [Runs](docs/NORMAL_WIRE_VERIFICATION.md#d7-receipt-historical)와
[Chat](web/src/pages/ai/chat-skill-producer-data/README.md)을 각각 한 번 재캡처했다.
기존 자료와 달라진 입력은 두 경우 모두 `src/aiddos/runs/lifetime.py` 하나였다.
`d7-refresh-7GPVhJ7I`에서 나온 Runs 파일(259244바이트)과 Chat 번들(455908바이트)을
원본 그대로 반영했다. Runs의 실제 ASGI 응답 12건과 합성 거절 사례 39건은 Node와
Chromium의 판정이 일치했다. Chat은 실제 HTTP 응답 65건과 소스·권한을 대조했고,
합성 제공자에만 9회 요청했다. 두 재생 시험은 S02 전체 수용이나 운영 검증이 아니다.

## Chat 실제 HTTP 응답 재검증 (D7 제품 변경 전, 2026-12-27)

기존 캡처의 입력 107개 중 28개가 현재 소스와 달라 건너뛰던 4건을 해소했다.
운영자가 별도 승인한 로컬 캡처 한 번으로 [새 번들](web/src/pages/ai/chat-skill-producer-data/README.md)을 만들었다.
Agent·Target·Skill의 실제 HTTP 응답 65개와 입력 132개의 내용·권한을 대조했다.
합성 제공자 요청은 총 9회, 실제 모델 요청은 0회였다. 이전 번들은 보존했다.

새 응답으로 드러난 Skill 목록·상세 조회 오류도 수정했다. 웹 파서는 서버 계약과
같이 `1.0.0`과 `1.1.0`만 허용한다. [재생 시험](web/src/pages/ai/chat-skill-producer-wire.test.ts)의
소스 일치 검사와 세 클라이언트 시험이 모두 통과했다. 입력 불일치는 건너뛰지 않고
실패로 처리한다. 이 결과는 Chat 로컬 검증에 한정하며 S02 수용 판정과 별개다.

## S02 통합 수용 판정 — 보류

2026-12-26 운영자가 [D3·D5 후속 기준](docs/S02_CONTRACT_ALIGNMENT.md)을 확정했다.
OFFLINE 등록에서 LIVE는 항상 거절한다. 기존 LIVE·AI 연결 및 모델 조회 경로는
기본 거절과 각자의 운영 권한 검사, 현행 문구를 유지한다. Runs는 공유 앱의 S01
저장 객체와 같은 잠금으로 이력만 읽고 복구 티켓과 쓰기 경로를 사용하지 않는다.
이는 원본 변경이나 운영 권한 부여가 아니다. 감독형 수용과 자동 워커의 복구 요건은
[오류 계약](docs/PHASE1_WORKER.md#error-contracts-by-mode)에서 구분한다.

[통합 검증 계획](docs/S02_ACCEPTANCE_PLAN.md)의 각 행에는 로컬 증거로 대신할 수 없는
조건이 있다. 대표 시험과 오류 표를 검사하는 [도구 시험](tests/tooling/test_s02_acceptance_plan.py)은
검증 누락을 찾기 위한 것으로, 릴리스 승인 도구가 아니다. 원본 R01 판정, 미충족 행,
통합 후보 전체의 독립 수용과 승인된 활성 환경 근거가 남아 있어 **NO-GO**다.
로컬 검증 성공만으로 이 판정을 바꾸지 않는다.

## 다음

1. **실측 자료 대조**: 사용·비식별·보존 승인과 서명자 독립성을 확인한다. 읽기 전용 관측 사본과 독립 원장,
   별도 신뢰 경로로 받은 `review.json`·`binding.json`의 SHA-256을 준비한다. 입력 폴더에서 계산한 값으로 대신하지 않는다.
   같은 표본으로 정확도를 평가한다면 결과를 보기 전에 독립 정답과 정책별 기준을 고정한다.
   이후 장기 시험의 기간·부하·허용 지연·누락 및 복구 기준을 정한다.
2. [S02 미충족 조건](docs/S02_VERIFICATION_STATUS.md#what-carries-forward): 전체 수용에는 같은 최종 소스의 통합 검증과 별도 승인된 운영 전제가 필요하다. S02 수용 뒤 S03 입력·보존, S03 수용 뒤 S04 실측 평가·보고 순서를 지킨다.
3. 단일 워커로 충족할 수 없는 동시성·처리량 요구가 생기면 [M1-6 재개 조건](docs/PHASE1_WORKER.md#m1-6-when-to-revisit-concurrency)을 검토한다.

## M0 체크리스트

- [x] M0-1 CI(`.github/workflows/ci.yml`) + master strict required checks 2개 + admin 적용 branch protection
- [x] M0-2 `requires_docker` marker + BLOCKED 별도 집계
- [x] M0-3 `make doctor` + `docs/DEV_SETUP.md`
- [x] M0-4 테스트 시간 — hosted 병렬 job·fail-closed required aggregator·immutable action pin, 29분 28초 → 13분 57초
- [x] M0-5 `STATUS.md` + README 상단 링크(과거 checkpoint는 `docs/history/`로 이동, 내용 보존)
- [x] M0-6 `docs/NAMING.md` 신규 코드 배치 규칙 + 변경 금지 식별자
- [x] M0-7 LICENSE·SECURITY·CONTRIBUTING
