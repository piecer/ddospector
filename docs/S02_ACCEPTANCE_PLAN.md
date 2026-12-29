# S02 통합 후보 검증 계획

**수용 보류.** [원본 §10](stages/S02_RUNS.md)의 요구를 줄이지 않는다.
이 표는 [현행 검증 범위](S02_VERIFICATION_STATUS.md#what-carries-forward)와
[후속 기준](S02_CONTRACT_ALIGNMENT.md)을 대조할 때 사용할 실행 목록이다.
각 행의 담당과 전체 요구는 원본을 따른다. 아래의 대표 근거는 최소 확인 지점이지
그 행의 완전한 증명도, 보류된 작업에 대한 실행 지시도 아니다.

<a id="current-baseline"></a>
## 현재 소스 기준 — 2026-12-29

`campaign-01`의 누락된 S02 자료를 찾는 작업은 종료한다. 아래 [원본 확인 절차](#original-inputs)는
과거 기록이며 일상 개발이나 [오프라인 조치 검토](DEFENSE_DIAGNOSIS.md#batch-review)의 시작 조건이 아니다.
새 검증은 기준 커밋, 변경분, 입력 지문, 결과와 실행 범위를 함께 기록한다. 이전 시도의 결과를 이월하지 않는다.

이 결정은 원본 R01 판정을 대신하지 않으며 [W2](#w2-allowance)의 실행·보정 한도를 초기화하지 않는다.
기존 캠페인을 재개하지 않고, 미확인 항목은 수용 실적에 포함하지 않는다.

## 분류와 순서

1. `정책`: 원본과 후속 범위가 다르다. D3·D5의 후속 기준은 확정됐지만 원본 수용을 뜻하지 않는다.
2. `로컬`: 같은 통합 후보에서 다시 수집할 수 있는 근거다. 다른 후보의 결과를 이월하지 않는다.
3. `W2 보류`: 기존 회귀 시험만 대조한다. 표에 적힌 나머지 요구를 새로 실행하거나 위임하지 않는다.
4. `인수 보류`: 로컬 시험과 별도로 원본 판정, 독립 검토 및 승인된 활성 환경 증거가 필요하다.

실행 순서는 [단계별 묶음](S02_VERIFICATION_STATUS.md#s02-closure-order)을 따른다.
원본 §12에서 유지할 요구와 재검토할 변경분을 구분한다.

- `S02-CLIENT-C01` 보존 대상: A04·A16·A17·A18. 요청과 영수증의 연결, 재조회와 복구, 저장소 오류 처리를 유지한다.
- `S02-CLIENT-C01-R01` 추가 검토 대상: A16·A17·A18. 기존 실행의 일반 조회와 저장된 요청 복구를 구분하고, 선택·해제 뒤의 응답 처리와 다른 실행의 취소를 확인한다.

R01은 당시 입력과 그 입력에 대한 변경분, 검토표 및 독립 판정 기록을 함께 확인한다.
보완안의 독립 검토나 현재 브라우저 시험으로 원본 재검토를 갈음하지 않는다.

## 대상별 대표 근거

경로는 저장소 루트 기준이다. `::` 뒤는 Python 시험 함수명이다. 브라우저 항목은
파일 존재가 아니라 해당 Playwright 결과와 실제 사용한 입력까지 확인한다.

| ID | 분류 | 대표 근거 | 대조할 관찰 | 이 근거로 대신할 수 없는 조건 |
|---|---|---|---|---|
| A01 | 정책 | `tests/runs/test_offline_preservation.py::test_offline_preserves_scenario_owner_and_legacy_routes` | D3의 닫힌 응답과 D5의 공유 객체·동일 잠금·읽기 전용 접근, CLEAN·PREPARED·READY 원본과 티켓 보존 | S01 보호 목록 차이, 권한 조합별 A12 대조와 최종 후보의 모든 경로 보존 |
| A02 | 로컬 | `tests/runs/test_offline_repository.py::test_offline_actual_http_process_and_same_volume_restart` | HTTP 202와 독립 SQL, API·동일 볼륨 재시작 전후 대기 행 바이트 | 대기 중 보존은 발행 도중 장애 증거가 아님 |
| A03 | 로컬 | `tests/runs/test_offline_repository.py::test_revoked_registry_read_cannot_admit` | 스트림 안에서 취소·만료, 늦은 쓰기 없음과 원래 스레드 정리 | 추가 버전 이후에도 이전 캡처만 처리하는지 별도 대조 |
| A04 | 로컬 | `tests/runs/test_offline_repository.py::test_recovery_across_commit_with_unavailable_source` | 동일 키 예약 하나, 양쪽 조회 순서와 원본 부재·손상 | A18 실제 탭의 명시적 재전송·재로딩을 SQL 시험만으로 대체하지 않음 |
| A05 | W2 보류 | `tests/runs/test_worker_lifecycle.py::test_worker_two_competitors_third_heartbeat` | 기존 W1의 독립 소유자 및 임대 상한 | 단일 실행 경합·선점 중단과 불확실한 응답의 처리 |
| A06 | W2 보류 | `tests/runs/test_worker_lifecycle.py::test_worker_sigstop_old_generation_fenced` | 후속 성공 뒤 구 소유자의 네 쓰기 거절 | 활성 교체 임대 중 차단, 정상 거절과 D2 저장소 오류 구분 |
| A07 | W2 보류 | `tests/runs/test_phase1_postgres.py::test_supervised_cancel_publication_race` | 감독형 취소와 발행 간 잠금 순서·종결 하나 | 선점·실패·기한과 겹치는 양방향 전체 |
| A08 | W2 보류 | `tests/runs/test_worker_lifecycle.py::test_worker_completion_precommit_atomic_rollback` | 완료 직전 중단에서 결과·이벤트·할당량 부분 발행 없음 | 모든 종결 상태의 API·워커·PG 재시작 전후 불변성 |
| A09 | W2 보류 | `tests/runs/test_worker_lifecycle.py::test_worker_real_outage_reconnect` | 기존 W1의 실제 DB 중단·복귀 또는 재연결 소진 | 단계별 DB·SQL 오류, D1·D2 및 UI까지 결합한 증거 |
| A10 | W2 보류 | `tests/runs/test_worker_lifecycle.py::test_worker_unaccelerated_300s_queued_deadline` | 가속하지 않은 대기 만료와 미선점 | 중단 후 재연결·기한·시도·공유 정리·종료의 결합 |
| A11 | 로컬 | `tests/runs/test_offline_capacity.py::test_only_actual_retirement_refunds_one_slot` | 점유 4개와 추가 거절, 실제 정리 시 한 번만 반환. `test_staggered_cleanup_observation`에서 D7 제품 기록과 독립 시각·점유를 대조 | 최종 후보에서 재검증하고 자연 한도와 합성 크기 대조군을 분리 |
| A12 | 로컬 | `tests/api/test_boundary.py::test_s02_closed_route_order_and_source_isolation` | 닫힌 요청의 읽기 수·거절 순서·부작용 부재 | D3 권한 조합별 ASGI와 닫힌 실제 HTTP를 대조하며 운영 효과를 추정하지 않음 |
| A13 | 로컬 | `tests/runs/test_http_producer.py::test_http_outage_restart_all_read_families_no_cache` | 중단 중 기존·신규 API의 네 조회 503과 복귀 후 읽기 불변 | 동시 페이지 및 실제 장애 중 UI는 별도 확인 |
| A14 | W2 보류 | `tests/runs/test_offline_worker_manifest.py::test_same_capture_has_identical_published_bytes` | 같은 캡처를 사용한 서로 다른 최초 실행의 결과 일치 | 동일 Run의 실제 후속 시도 결과 동등성 |
| A15 | W2 보류 | `tests/runs/test_offline_integrity.py::test_selected_worker_refusals_and_modeled_disposal` | 선택 워커 거절과 정리 모델의 구분 | 실제 워커의 주 오류·후속 정리 실패·비중첩, ACL과 손상 거절 별도 대조 |
| A16 | 로컬 | `web/e2e/runs-client.case.ts` | 이번 HTTP 바이트의 Node·Chromium 판정과 독립 영수증 대조 | 고정 자료와 변형 대조군을 실제 서버 응답으로 세지 않음 |
| A17 | 로컬 | `web/e2e/runs-recovery.case.ts` | 한영 저장소 오류·선택·해제·포커스·재시도 분리 | 통제된 응답과 시계는 실제 서버 쓰기나 경과 시간 증거가 아님 |
| A18 | W2 보류 | `web/e2e/runs-pipeline.case.ts` | 별도 워커와 DB·화면·재로딩·새 탭, 선점 전 취소와 지연 응답 | 실행 중 취소와 실패·장애·정리 포화, 기존 화면과 신규 화면 차이 |
| A19 | 로컬 | `web/e2e/runs-layout.case.ts` | 한영 화면별 긴 원문·키보드·가시성·포커스 | 실제 S01 저장 확인과 Agent·Campaign 잠금은 기본 브라우저 결과도 필요 |
| A20 | 인수 보류 | `tests/runs/test_offline_release.py::test_release_lifespan` | 소유권·호출 대상·종료 결과와 CLEAN·INCOMPLETE 구분 | 충돌·실패 회수, 통합 독립 수용과 별도 승인된 활성 환경 |

<a id="w2-entry"></a>
## W2 착수 검토 — 2026-12-27

**기존 근거 대조 완료, 신규 장애 시험 보류.** W2는 자동 워커와 DB가 장애 중에도
소유권·결과·시도 횟수를 보존하는지 검증하는 범위다. [감독형 단일 실행](PHASE1_SUPERVISED_OFFLINE.md)이나
[선택적인 처리량 시험](PHASE1_WORKER.md#m1-6-when-to-revisit-concurrency)과는 다르다.
처리량 목표가 없다는 이유로 W2의 정확성 요구를 면제하지 않는다.

`6c241bb`와 동일한 트리에서 수집한 Runs JUnit 78건과 Chromium 보고서 12건을
위 표의 보류 9개 행에 연결했다. 아래 수치는 **기존 시험의 부분 근거**이며 신규 W2 실행 수가 아니다.

| 행 | 기록에서 확인한 동작 | 아직 입증하지 못한 경계 |
|---|---|---|
| `A05` | W1에서 세 Run을 처리하며 동시 임대 최대 2개를 관찰 | 한 Run 동시 선점, 선점 전 실제 잠금 중단과 결과 불명 처리 |
| `A06` | 교체 워커가 **성공한 뒤** 이전 워커의 네 쓰기를 거절하고 정상 연결을 재사용 | 교체 임대가 살아 있는 동안의 거절, 거절 처리 중 저장소 오류 |
| `A07` | 감독형 경합 11건: 잠금 선점은 취소 7·워커 4, 최종 상태는 취소 6·성공 5 | 선점·실패·기한과 겹치는 모든 순서. 잠금 선점자가 최종 승자라는 보장은 없음 |
| `A08` | 완료 COMMIT 직전 예외를 주입했을 때 부분 발행 없음 | 실제 SQL 중단·응답 유실과 모든 종결 상태의 재시작 전후 불변성 |
| `A09` | W1 전용 DB 중단 후 복귀 1건·재연결 소진 1건 | 단계별 오류, 정리와 재연결 순서, 기존 화면과 신규 화면의 장애 표시를 함께 대조 |
| `A10` | 가속하지 않은 300초 대기 만료와 시도 0. 별도 W1 시험에서 세 번 중단 후 소진 확인 | 중단 후 재연결과 시도·기한 보존, 작업·연결의 단일 정리 유예를 결합한 근거 |
| `A14` | 60묶음·720쌍에서 서로 다른 Run의 최초 결과가 일치 | 동일 Run의 후속 선점에서 결과 재현 |
| `A15` | 설정·손상 거절은 실제 경로, 정리 중 두 번째 오류는 모형 | 실제 드라이버에서 최초 오류 보존, 닫힘 확인과 재연결 비중첩 |
| `A18` | 두 원본 상태에서 감독형 처리·선점 전 취소·응답 유실 복구 등 12개 브라우저 사례 | 실행 중 취소·실패, 정리 포화, 워커 SQL 중단과 장애 복구의 통합 확인 |

<a id="w2-allowance"></a>
### 중단 기록과 실행 한도 — 2026-12-27 확인

**W2 보류(HOLD).** [D1·D2·D4](S02_CONTRACT_ALIGNMENT.md#worker-entry-decisions)는 확정했다.
자동 모드에 남은 구현 차이와 미검증 분기는 그대로 기록한다. 이번 결정은 재개 허가가 아니다.

- 2026-10-12 `bd26df2`의 [검토본](S02_REVIEW_CHECKPOINT.md)은 중단된 W2 후보의 추가 변경을
  포함하지 않았다. 이 날짜는 기록 시점이지 실제 중단 시각이 아니다.
- 2026-10-13 `672cc8c`는 [제공자 차단과 재시도·표현 변경·재위임 금지](S02_VERIFICATION_STATUS.md#non-waived-limits)를
  명시했다. 2026-10-14 `124c6df`의 [감독형 전환](PHASE1_SUPERVISED_OFFLINE.md)은 기존 한도를 초기화하지 않았다.
- 당시 문서가 가리키는 `.hermes/artifacts/campaign-01/S02/` 원본은 확인한 로컬 사본에 없다.
  **실행·보정 각각의 승인 총량, 사용량, 잔여량은 미확인**이다. 소진 또는 미사용으로 간주하지 않는다.
  이번 범위에서 허용한 신규 W2 실행은 **0회**다. 기존 시험·캡처 결과를 한도에 더하거나 빼지 않는다.

[캠페인](IMPLEMENTATION_CAMPAIGN.md)의 기본 보정 상한 2회는 W2 실행권이 아니다.
[원본](stages/S02_RUNS.md) 제안 시점의 계약 보정 2/2와 제품 보정 0/2,
[I0 별도 변경](stages/S02_I0_STDERR_AMENDMENT.md)의 계약 4/4와 제품 3/3도 W2 잔여량이 아니다.
§7의 Run별 선점 최대 3회, 재연결 최대 5회, 등록 후 300초는 제품 동작 한도다.

### 재개 전에 필요한 근거

1. 당시 승인 원본과 실행·보정별 원장을 같은 입력·후보·시도 ID로 연결한다. 중단·미완료 시도의
   차감 규칙, 결과·차단 사유와 프로세스·DB 회수 증거를 대조한다. 미확인분을 0으로 채우지 않는다.
2. 차단 해소와 별도 재개 권한을 확인한다. 대상 행·소스·소유 파일·한도·중단 조건·회수 책임을
   명시하고 [독립 계약 검토](IMPLEMENTATION_CAMPAIGN.md)를 거친다. [원본 §9](stages/S02_RUNS.md)의
   전용 DB·프로세스 소유권과 격리는 실행마다 새로 증명한다. 기존 자원을 인수하거나 감독형
   기본 명령을 자동 모드로 전환하지 않는다.

원본 R01 판정과 승인된 활성 환경은 아래 **전체 수용**의 별도 조건이다.
착수 검토나 로컬 회귀 시험으로 이를 대신하지 않는다.

<a id="original-inputs"></a>
## 원본 자료 확인 — 2026-12-28 당시 절차 (복구 종료)

당시 확인 대상은 **원래 작업 디렉터리나 읽기 전용 백업**이었다. 예전 이름은
`aiddostesting`일 수 있다. `.hermes/`는 Git 추적 대상이 아니므로 일반 clone으로 복구되지 않는다.
현행 `state.json`은 후속 체크포인트이며 원래 실행·보정별 차감 원장이 아니다.

[원본 §12](stages/S02_RUNS.md)의 보정 후 문서는 [I0 인계서](stages/S02_I0_SUPERVISED_HANDOFF.md)와
[오류 출력 변경 기록](stages/S02_I0_STDERR_AMENDMENT.md)이 인용한 SHA-256과 일치한다.
이는 **보정 후 문서 식별**에만 쓴다. I0 인계서의 `accepted` 표현이나 I0 부속 문서의 채택 번호를
R01의 독립 판정으로 간주하지 않는다.

1. 원본이 있으면 `correction2-input/`과 `correction2-evidence/`를 함께 담은 디렉터리의
   절대 경로를 지정한다. 원본이나 백업에 있는 코드를 실행하지 말고 신뢰하는 현재 체크아웃에서
   아래 한 명령만 사용한다. 원래 장비에는 [검사기](../tools/s02_review_inputs.py) 한 파일만
   별도로 가져가 두 번째 명령으로 검사할 수도 있다. 결과는 비공개로 보관한다.

       # 현재 체크아웃에서. S02_DIR은 원본 두 폴더의 상위 경로다.
       python3 -B -S -m tools.doctor --s02-inputs "${S02_DIR:?}"
       # 또는 신뢰하는 검사기 사본을 사용한다. 백업 자체를 변경하지 않는다.
       python3 -I -B -S /trusted/s02_review_inputs.py "${S02_DIR:?}"

2. 검사 대상은 `correction2-input/adjudication.json`, `correction2-input/backend-report.json`,
   `correction2-evidence/owned.patch`, `correction2-evidence/report.json`이다. Linux의 변경 중이 아닌
   사본에서 일반 파일의 길이와 원문 SHA-256만 기록한다. 링크, 빈 파일, 파일당 8 MiB 초과 등은
   거부한다. 이 한도는 검사기 전용이다. 누락·거부 시 `BLOCKED`(종료 2), 네 파일을 읽으면
   `INDEXED_ONLY`(종료 0)다. `expected_postimage_sha256`은 위 I0 문서가 가리키는 고정 기준값이며
   백업에서 측정한 값이 아니다. 내용을 해석하거나 패치를 적용하지 않으며 진위·승인을 판정하지 않는다.
3. **R01:** 위 네 파일과 별도로 당시 제공된 변경 전 원본과 원검토, 최종 독립 판정이 필요하다.
   변경 전 원본을 기준으로 변경분·행별 대조표·보호 파일 해시를 연결한다. 현재 HEAD로 대체하지 않는다.
4. **W2:** 위 검사와 독립적으로 [중단·차감·회수 기록](#w2-allowance)을 확보한다. 원장을 찾지 못하면
   기존 한도는 미확인으로 두고 중단을 유지한다. `make doctor` 성공, 파일 색인, 보정 후 문서 일치
   어느 것도 재개 권한이 아니다. 활성 환경은 별도 승인 전에 생성하거나 기존 서비스를 인수하지 않는다.

## 마지막 후보의 검증 및 판정

- 부모·트리·경로를 기록한 하나의 지정 커밋을 별도 checkout에서 확인한다.
  [정식 명령](S02_VERIFICATION_STATUS.md#canonical-local-gates)을 직렬로 실행한다.
  실패한 실행은 보존하고, 다른 시도의 성공 결과와 이어 붙이지 않는다.
- `make test`의 API·Runs 시험과 `make test-e2e`의 각 브라우저 결과를 구분한다.
  Runs JUnit 및 같은 실행의 Node 영수증, 브라우저 전용 새 캡처와 결과를 각각
  대조한다. 같은 HTTP 바이트 비교는 한 캡처 안에서만 한다. 건너뜀·미실행·
  식별자 불일치·회수 미확인은 통과로 세지 않는다.
- A18의 별도 확인에는 [감독형 체인](S02_RUNS_UI.md#a18-supervised-browser-check)을,
  A20에는 [종료와 소유권 검사](S02_VERIFICATION_STATUS.md#local-release-checks)를 사용한다.
  등록·결과·종료를 서로 다른 실행의 기록으로 조합하지 않는다.
- 원본의 모든 행, R01 판정, 통합 후보의 독립 검토와 §9의 활성 전제 중 하나라도
  미충족이면 **NO-GO**다. 이때 S02 완료나 S03 진입을 기록하지 않는다.
  테스트용 소켓과 DB로 활성 환경의 소유권·백업·원본 보존을 증명할 수 없다.
