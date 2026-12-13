# STATUS

측정 기준: 2026-12-07, 이 머신(piecer-H610H7-M2)의 로컬 gate와 PR #5 workflow head `4774f91` hosted 결과. 이후 상태 문서 갱신 포함.
게이트는 단독 runner에서 순서대로 실행했다(두 pytest 프로세스 동시 실행은 basetemp 공유로 false failure를 만든다).

## 지금 되는 것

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
- tooling pin gate는 genuine fresh capture로 green이 됐다. capture root `/home1/piecer/ddospector-evidence/normal-wire-20261211-final`(51 cases, probe exit 0, PG `state CLEAN`, native `clean True`/`remaining []`), recorded `producer_source_sha256` == live `source_manifest(root)`, promotion byte-identical(341770 bytes, `d64dab37b06bb0f6403e4d7d31e5dc31ede402d9aeb5e8077b314023cbbc3e10`), disk mode = Git index mode `100644`. promotion 전 recorded 값(HEAD blob)은 `e0520860…`; web fixture loader가 그 값을 hard-cache하고 있어 같은 capture의 sha로 갱신했다 — 해시를 고친 것이 아니라 capture를 promotion했다.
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
- pin gate는 genuine fresh capture로 green: capture root `/home1/piecer/ddospector-evidence/normal-wire-20261212-final`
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

retained capture root `/home1/piecer/ddospector-evidence/normal-wire-20261212-mcp-inference`
(probe_exit 0, PG `state CLEAN`, native `clean True`/`remaining []`, recorded == live `source_manifest(root)`, 51 cases).
promoted fixture sha `a6d04c0988e83f0f1525e5502d95720d5784e3e9ca3c8744f22cb6bf96b51a10`(343,953 bytes,
disk mode `0644` = Git index `100644`), pre-promotion recorded value `8e2c405c1207f8d1abca88a67d739749ec349a5e14a7ada6a5bdc64dbdf3be53`.
UI catalog 문구는 recorded 그대로 두었다(closed default를 설명하는 문구이고, pinned producer bundle pin은 genuine recapture 없이는 green이 될 수 없다).

## 2026-12-12 · service에 반영(live instance)과 credential defect

- operator 지시로 live service env(`internal-ingress/systemd/ddospector-api.env`)에 authority flag를 추가했다: `DDOSPECTOR_MCP_OUTBOUND=1`, `DDOSPECTOR_AI_OUTBOUND=1`, credential reference 이름만 `DDOSPECTOR_AI_CRED=`(값 없음). flag는 인증이 아니고 아무 결정도 하지 않는다 — flag 없이 path는 storage·DNS·socket read 전에 refuse한다.
- service restart 후 live 확인:
  - MCP connect: confirmation 불일치 → `409 MCP_DECISION_NOT_CONFIRMED`; 일치 → `200 CONNECTED`, answer는 실제 server의 것(`serverInfo version 1.30.0`, `tools ["read_counter"]`, requests 2, session id carry). tools/call → `409 MCP_TOOL_CALL_NOT_AVAILABLE`.
  - inference: reference가 resolve되지 못하면 `503 AI_CREDENTIAL_UNAVAILABLE` + request 0.
  - `GET /api/v1/ai-settings/capability`는 이 process의 actual authority를 report한다(`outbound_enabled true`). UI catalog 문구는 pinned 그대로(closed default 설명) — catalog이 live state를 반영하지 않는다는 점은 확인된 한계다.
- defect 발견 후 root cause fix: empty credential reference가 `INTERNAL_ERROR`로 흘러 request까지 갈 수 있었다(blank `Authorization` header). `resolve_credential`이 empty를 unresolved로 treat → `AI_CREDENTIAL_UNAVAILABLE`(503). regression test 추가(empty + missing 두 case, request 0 assertion).
- 이 source 변경으로 pin gate가 red → genuine fresh capture로 green: root `/home1/piecer/ddospector-evidence/normal-wire-20261212-credential-refusal`(51 cases, probe_exit 0, PG CLEAN, native clean, recorded == live manifest), promoted sha `662f4797397796cff0f7966d30d6237ace97b8fa9ea27e99a776a70ce8e4d227`(342,941 bytes, mode `0644` = index `100644`), byte-identical, web loader hard-cache promoted 값과 일치(51 passed).
- operator store 영향(정직 기록): live 확인 과정에서 API를 통해 store를 writing했다. `PUT /api/v1/ai-settings`가 profiles 목록을 replacement해서 **그 전에 있던 profile 값은 복원 불가능하다**(audit는 content를 저장하지 않고, retained snapshot에도 content가 없다; audit entry 27건 중 마지막 2건이 이 write다). 남은 demo artifact: profile `livecheckprofile`, mcp_servers `27b6a7b2…`/`c0efc23e…`/`5bd418df…`(operator의 기존 `he` server는 그대로), `default_profile_id=livecheckprofile`. mcp_servers에는 DELETE route가 없어서 API로 제거할 수 없고, profiles는 PUT으로 비울 수 있다 — operator 결정 필요.

## 2026-12-12 · LIVE / MCP / 모델 추론 활성화

세 capability를 정적 `false`에서 바꾸는 작업은 문구 수정이 아니라 실제 runtime 경로 연결로 완료했다. process authority flag는 path만 열며 per-request confirmation·profile·credential·scope·budget을 만들지 않는다.

- workspace/health는 실제 process authority를 fail-closed로 합성한다. 하나라도 outbound capability가 열리면 `mode=OPERATOR_GATED_OUTBOUND`; 현재 service는 `live_execution`, `mcp_connect`, `llm_inference` 모두 `true`이고 UI의 `/approvals`, `/settings`, overview/shell도 `사용 가능`/`OPERATOR GATED`를 표시한다.
- LIVE: `POST /api/v1/live/preflight`가 independently-confirmed profile 뒤 owner-only state root만 준비하고, `POST /api/v1/runs`가 profile/gate/authority 별도 confirmation과 site/policy를 검증한 뒤 기존 M5 vertical을 실행한다. 실제 loopback service run은 `BASELINE_SUCCEEDED`, fixture가 본 요청 `GET /baseline Host: localhost`, test load 0, verdict null. 성공 finalization은 API와 `terminal.json` 모두 `code:null`; malformed instrument/policy는 claim 전에 거절되어 state를 소모하지 않는다. 요청당 단일 `now_ms`로 temporal gate를 재검증한다.
- MCP: UI에 operator decision + 별도 confirmation 입력을 추가했다. 실제 reference SDK server에 `initialize → notifications/initialized → tools/list` 3회(session carry), `serverInfo {reference-observer, 1.30.0}`, `read_counter`, `source ACTUAL_SERVER_RESPONSE`; 선택 metadata는 bounded read 후 `{name,version}`만 report. `tools/call`은 계속 `MCP_TOOL_CALL_NOT_AVAILABLE`.
- inference: UI가 저장 profile로 `/api/v1/ai/inference`를 호출하고 strict actual-response parser만 표시한다. Qwen4 service 실제 응답 `FINAL_AI_OK`, model `qwen4-35b-a3b-custom-heretic-t78`, `source ACTUAL_MODEL_RESPONSE`, credential `reference_resolved`, authority `NONE`. credential은 tracked/service env에 저장하지 않고 owner-only systemd drop-in EnvironmentFile(`/home1/piecer/.config/ddospector/ai-credential.env`, mode 0600)로 분리했다. credential이 있으면 HTTPS 또는 literal loopback HTTP만 허용하고, per-profile rate/concurrency 및 process-wide single outbound gate를 적용한다.
- 세 동기 outbound path는 bounded semaphore + threadpool로 ASGI event loop에서 격리한다. AI timeout/HTTP failure, invalid finish reason, MCP metadata/route binding, LIVE fsync orphan cleanup을 고정 error contract로 처리한다.
- 서비스 반영: `ddospector-api.service`, `ddospector-web.service` active; UI store bytes는 restart 전후 동일. HTTPS `ddospector.lab.internal` workspace도 위 capability와 mode를 반환한다.
- pin gate는 genuine fresh capture로 green: retained root `/home1/piecer/ddospector-evidence/normal-wire-20261212-capabilities-final-release`, 51 cases, probe exit 0, PG CLEAN, native clean/remaining `[]`, recorded source == live source manifest. byte-identical promoted fixture sha `b9d1fa76a86630f4ca2cc966c5c8a34cf05567fc8554dfd57fe915b43360a3ef`(345467 bytes, disk 0644 = Git index 100644); pre-promotion value `daba3c6f3c24b888c8544eaa4a81424d435a4c688d3cf479bfb2d1fff1693207`.
- current-source chat fixture browser gate는 agent/target/skill 세 case 모두 `FIXTURE_BROWSER_PASS_NOT_REAL`, browser exit 0, provider requests 3, children/handlers cleanup verified. recorded chat bundle pin promotion은 machine이 발행할 수 없는 parent admission이 필요하므로 계속 BLOCKED다.

## 2026-12-13 · outbound capability 최종 hardening

- LIVE preflight는 profile digest에 바인딩되고, in-flight 화면 이탈·명시 discard·5분 stale cleanup으로 owner-only 빈 state를 회수한다. terminal outcome은 durable session code/state와 일치해야 하며, clean `EXPIRED`/`CANCELLED`/`SESSION_CLOSED` 증거는 보존하고 불확실한 retirement만 503으로 격상한다.
- LIVE frontend는 success/failure shape, gate, 단일 budget, stage outcome/필드, instrument acceptance digest, 요청 policy의 missing evidence, session callback 회계를 exact하게 검증한다. React StrictMode에서도 preflight 완료 상태를 유지하고 실제 unmount 뒤 도착한 state는 폐기한다.
- MCP는 exact integer schema/JSON-RPC id, visible-ASCII bounded session id, protocol-complete `initialize → notifications/initialized → tools/list`, bounded unique object schemas만 실제 server response로 보고한다. `tools/call`은 계속 unavailable이다.
- inference는 4096자 prompt가 UTF-8에서도 request envelope에 들어가며 request/response size 오류를 분리한다. AI settings는 historical IDNA2003 snapshot readback과 신규 IDNA2008 admission을 분리한다.
- baseline은 유효한 중복 non-framing header를 허용하고 framing ambiguity만 거절한다. socket close 결과가 불확실하면 `socket_retired=false`와 transport failure로 기록한다.
- 최종 gate: `make test` exit 0 — API 2035, chat 1139, Web 3180, tooling 314, runs 1219, evidence 245, lab 1085 passed. chat current-source producer positive 4건은 operator parent admission이 없어 명시적 BLOCKED(skip)이며 recorded hash를 수정하지 않았다. Playwright 84/84, `make lint`, `make build`, `git diff --check`도 green이다.
- 서비스 재기동 뒤 `.local/ui-drafts.json` hash는 동일했다. 실제 service check는 LIVE `BASELINE_SUCCEEDED`/owned `GET /baseline`, MCP `CONNECTED`/3 requests/actual `read_counter`, LLM `ACTUAL_MODEL_RESPONSE`/`DDOSPECTOR_FINAL_OK`를 반환했다. 배포 UI `/settings`는 실제 실행·MCP 연결·LLM 추론을 모두 `사용 가능`으로 표시한다.
- Producer pin gate는 실제 캡처로 green이다. 해시를 고쳐 green으로 만든 것이 아니다. retained root `/home1/piecer/ddospector-evidence/normal-wire-20261213-capabilities-release-final3`, 51 cases, probe exit 0, PG `CLEAN`, native `clean true`/`remaining []`, recorded `producer_source_sha256` == live `source_manifest(root)`. promoted fixture는 capture와 byte-identical하며 sha `b045274abfd515db51cad275bfc1fc4556a3a9e470d0037e535a42bfef73bf91`(346535 bytes, disk mode `0644` = Git index `100644`), pre-promotion 값은 `57e259d9c9fa70c98b28c6c2fe44b2b693cf30b04b5e3957079d029aaa6eda0c`이다. `normal-wire-20261213-capabilities-release-final`과 `...-final2`는 이후 source 변경으로 superseded되었고 promote하지 않거나 최종 fixture에서 교체됐다.

## 2026-12-13 · explicit confirmation + scoped action vertical

- 수동 SHA 입력 UI를 제거하고 공통 `validate → exact summary → explicit operator confirm → single-use token → execute` 흐름을 추가했다. 서버 내부 digest는 byte binding에만 쓰며 validation/confirmation response에는 노출하지 않는다. 잘못된 kind/binding 제출은 token을 소모하지 않고, 성공 실행 직전에만 소비한다.
- LIVE는 profile preflight 뒤 전체 bundle을 무통신 검증한다. 확인된 plan은 동일한 owned target에 baseline 1회 + 최대 2개의 순차 TEST_LOAD를 단일 누적 예산 안에서 실행한다. interval은 1000..5000 ms, 요청 수는 1..2, proxy/retry/redirect 없음, 기존 TLS/source bind/session deadline을 재사용한다.
- deterministic result는 전체 방어 판정이 아니라 `SERVICE_PROBE_ONLY` 범위다. 계획된 TEST_LOAD가 완전히 성공하고 모든 service-probe response가 수집된 경우에만 `SERVICE_PROBE_SATISFIED`를 만들며 authority는 `DETERMINISTIC_RULE_ENGINE`; AI는 사용하지 않는다. partial/terminal/0-request/window-exhaustion 결과는 verdict null로 유지한다.
- MCP는 연결 validation/confirmation과 별도로 one-shot tool validation/confirmation을 요구한다. 실행 직전 `initialize → notifications/initialized → tools/list`를 다시 수행하고 지원하는 recursive JSON Schema subset으로 arguments를 검사한 뒤 no-retry `tools/call` 1회를 보낸다. post-effect response가 불완전하면 `MCP_TOOL_EFFECT_UNKNOWN`으로 격리하고 자동 재시도를 금지한다.
- UI는 validation summary를 카드로 표시하고 운영자가 명시적으로 확인한 뒤에만 실행한다. MCP actual tool result와 LIVE TEST_LOAD/service-probe result를 raw JSON 기본 노출 대신 구조화된 상태로 표시한다.
- 이전 explicit-confirmation capture와 safety re-review capture는 각각 evidence label `normal-wire-20261213-explicit-confirmation-actions-release`, `normal-wire-20261213-explicit-actions-final`로 보존한다. 두 fixture는 당시 source에서 genuine 51-case capture를 byte-identical promote한 기록이지만 host-specific raw observations를 포함해 현재 release pin에서는 supersede한다.
- 현재 release는 schema v3 portable logical projection을 요구한다. private raw capture는 source/run binding 검증에만 사용하고 promoted bytes에는 personal path, executable/cwd, PID, boot ID, container/invocation identifier를 넣지 않는다. 최종 hash와 byte length는 blocking review 뒤 동결된 source로 genuine recapture한 실제 receipt에서 갱신한다; hash 수동 교체로 gate를 green 처리하지 않는다.

## 2026-12-13 · release candidate closure

- 현재 promoted portable projection은 2026-12-14에 생성한 evidence label `normal-wire-20261214-portable-final8`의 genuine capture다. schema 3, 51 cases, 115 source commitments, 255920 bytes, mode `0644`, SHA-256 `391f9e6be3bf52f9eadb83872b0e62deec65b16358b994716bc12c07bfcbff95`이며 retained artifact와 fixture가 byte-identical하다. standalone validator는 source manifest와 mode, PostgreSQL/native cleanup, portable projection, credential-value scan 및 잔존 capture process를 모두 통과했다.
- final8 promotion 이후 current-source serial gate는 lint, 전체 test, build, ordinary Playwright E2E와 `git diff --check`가 모두 exit 0이었다. 집계는 API 2081 passed, chat 1139 passed, Web 3186 passed / 4 skipped, tooling 316 passed, runs 1219 passed, evidence 245 passed, lab 1095 passed, Playwright 84 passed다. production build는 성공했으며 500 kB를 넘는 단일 chunk 경고만 남았다.
- 2026-12-14 01:34 KST user-systemd API/Web/local-Web을 final8 source로 재기동했다. PID는 각각 1554096, 1554103, 1554113이고 listener는 `127.0.0.1:5180`, `172.31.250.1:5173`, `127.0.0.1:5173`이다. canonical private-CA HTTPS root, health, workspace는 redirect 없이 모두 200을 반환했고 runtime mode는 `OPERATOR_GATED_OUTBOUND`였다. 격리 NSS trust store와 Chromium 156의 `ignoreHTTPSErrors: false` 검증에서 `/settings`의 Live execution, MCP connection, LLM inference가 모두 `Available`로 렌더링됐으며 사용자 trust store는 수정하지 않았다.
- whole-tree review가 보고한 capability별 outer body limit, MCP connect token 소비 순서, LIVE validation/execution plan parity, portable scope exact pin 및 후속 P2 4건은 focused RED/GREEN으로 수정했다. 최종 whole-tree review의 lone-surrogate LIVE validation P2도 RED/GREEN과 bounded read-only 재검토로 닫았고 final8 capture 직전 current source의 P0-P2 finding은 0건이다.
- 재기동 이후 LIVE baseline 1회 + TEST_LOAD 2회와 MCP discovery 3회 + 별도 `read_counter({})` 1회는 각 action의 operator confirmation 대기다. capability flag나 이 문서는 그 confirmation을 만들지 않으며, 승인 전에는 해당 효과를 실행하지 않는다.

## BLOCKED (2026-12-11)

- chat bundle live pin(web 3163 중 1 failure): recapture에는 operator admission이 필요하다 — `parent_admitted must be True`, `boot_id` must match current boot, ≤900-second window, current-source fixture browser receipt. agent는 admission을 스스로 발행할 수 없으므로 operator 입력(`--parent-admission`, `--correction-reason`) 대기. fixture browser gate 자체는 위 fix 이후 current source에서 통과한다(3 cases green) — 남은 red는 recorded pin vs current bytes 차이 하나다.

## 다음

1. PR #5를 최종 리뷰·merge한 뒤 master push run에서 required check 2개와 branch protection 연속성을 다시 확인한다.
2. `PLAN.md` §9 결정 사항(M2 오프라인 실측 평가 우선 여부, 배포 범위, Lab 사양)을 확정한 뒤 M2-1 판정 체계 계약을 시작한다.
3. chat corpora recapture admission을 operator가 발행하면 web pin gate를 genuine capture로 green으로 되돌린다.

## M0 체크리스트

- [x] M0-1 CI(`.github/workflows/ci.yml`) + master strict required checks 2개 + admin 적용 branch protection
- [x] M0-2 `requires_docker` marker + BLOCKED 별도 집계
- [x] M0-3 `make doctor` + `docs/DEV_SETUP.md`
- [x] M0-4 테스트 시간 — hosted 병렬 job·fail-closed required aggregator·immutable action pin, 29분 28초 → 13분 57초
- [x] M0-5 `STATUS.md` + README 상단 링크(과거 checkpoint는 `docs/history/`로 이동, 내용 보존)
- [x] M0-6 `docs/NAMING.md` 신규 코드 배치 규칙 + 변경 금지 식별자
- [x] M0-7 LICENSE·SECURITY·CONTRIBUTING
