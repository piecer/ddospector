# S02 통합 후보 검증 계획

**수용 보류.** [원본 §10](stages/S02_RUNS.md)의 요구를 줄이지 않는다.
이 표는 [현행 검증 범위](S02_VERIFICATION_STATUS.md#what-carries-forward)와
[정합성 보완안](S02_CONTRACT_ALIGNMENT.md)을 대조할 때 사용할 실행 목록이다.
각 행의 담당과 전체 요구는 원본을 따른다. 아래의 대표 근거는 최소 확인 지점이지
그 행의 완전한 증명도, 보류된 작업에 대한 실행 지시도 아니다.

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
