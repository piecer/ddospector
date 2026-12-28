# 관측 출처·장비·시계·변경 원장 검증

`--verify-provenance`는 **지정한 수집자와 원장이 이 원본과 이 조치를 뒷받침하는지** 검사하는 오프라인 CLI다.
예를 들어 지연이 두 번 기준 안으로 돌아와도 후속 관측이 다른 장비라면 거절한다. 같은 장비지만 변경이 두 번 있었거나
수집이 끊겼다면 측정값과 근거 부족 사유를 남기고 개선 판정을 보류한다.

## 사용 전 확인

- 실제 자료를 쓰기 전에 건별 사용 승인, 비식별 처리, 저장 위치·기간·용량·접근 통제와 복구 책임부터 확정한다.
  이 모드는 파일을 등록하거나 반입을 허가하지 않는다. 현재 제공하는 검증 예시는 전부 합성이다.
- 자산 담당자가 장비·경로·지점·시계·Run 참조와 두 서명자의 소속 및 권한을 독립 확인한다. 승인된 키의
  유효기간·폐기·교체와 최신 원장 버전도 외부에서 확인한다. 참조에는 민감한 원문이나 단순 IP 해시 대신
  관리 대장에 보관한 비식별 고유 참조의 지문을 사용한다. 개인키나 재식별 표는 검증 폴더에 넣지 않는다.
- `trust.json`의 **기대 SHA-256**은 검토자가 별도 신뢰 경로로 받은 값이다. 이 값이 신뢰의 출발점이다.
  받은 폴더 안에서 계산한 지문을 그대로 사용하면 폴더 전체가 교체된 경우를 검출할 수 없다.
  원장 교체 시에는 별도 검토를 거쳐 새 지문을 받아야 한다. 이 도구는 과거 지문의 철회 여부를 조회하지 않는다.
- [CLI 빌드·원본·조치 파일 규격](DEFENSE_DIAGNOSIS.md)을 따른다. 다른 작업과 공유하지 않는 고정된 읽기 전용
  사본을 사용한다. Linux에서 일반 파일만 받으며 심볼릭 링크는 거절한다. 실행 중 디렉터리를 바꾸지 않는다.

```sh
# CLI는 절대 경로, REVIEW_DIR은 완성된 검증 사본, TRUST_SHA256은 별도로 받은 공개 지문이다.
(cd "${REVIEW_DIR:?}" && node "${CLI:?}" --verify-provenance "${TRUST_SHA256:?}")
```

기존 `--verify-change`는 서명을 검증하지 않는다. 서명 검증 실패 후 이를 대체 성공 경로로 쓰지 않는다.
`--project`와 브라우저 백업만으로는 이 검사를 할 수 없다. 서명 대조에는 `policy.json`, `change.json`,
`before.*`, `after.*`, `followup.*` 세 세트와 아래 증빙이 필요하다.

## 자료 제공자용 파일 규격

표시한 필드는 모두 필수다. 별도 표시한 값만 `null`로 미확인을 나타낼 수 있다. 중복 키·추가 필드·부동소수점은
받지 않는다. 모든 `*_sha256`은 소문자 16진수 64자다. 시간은 보정된 UTC epoch ms, 범위는 양 끝 포함
`[시작, 종료]`다. 시간·오차·건수는 0~4294967295999 정수다. JSON은 BOM 없는 UTF-8이다.
지문과 서명은 **마지막 줄바꿈까지 실제 파일 바이트** 기준이다. 서명 뒤 보기 좋게 재저장하지 않는다.

1. 수집자가 원본과 세 건의 시계 근거를 고정한 뒤 `collection.json` 원문을 Ed25519로 서명한다.
   서명은 Base64 텍스트가 아니라 `collection.sig`에 저장한 64바이트다.
2. 변경 원장 담당자가 `change.json`과 수집 기록 지문, 적용 전후 설정과 전체 구간 변경 이력을 확인하고
   `ledger.json`을 다른 Ed25519 키로 서명한다. `ledger.sig`도 64바이트다.
3. 별도 검토자가 `trust.json`의 공개키와 대상, 기준, 원장 지문을 확인한다. 검증기는 이 파일의 지문과
   두 서명을 먼저 검사하고 원본의 역할별 지문과 관측값을 같은 읽기 결과에서 다시 계산한다.

### trust.json · 최대 8192바이트

- `kind`: `observation_trust_v1`. `dataset`: `OBSERVATION` 또는 `SYNTHETIC`. 전자는 확인할 관측 자료라는
  선언일 뿐 실측 인증이 아니다. 합성은 서명에 성공해도 개선 판정을 내리지 않는다.
- `collector_spki`, `ledger_spki`: 서로 다른 Ed25519 공개키의 SPKI DER를 표준 Base64로 인코딩한 문자열.
- `device_sha256`, `path_sha256`: 승인된 동일 장비와 경로의 비식별 참조. `policy_sha256`은 분석 기준
  `policy.json`의 지문이다. 장비의 실제 설정 지문과 구별한다. `ledger_sha256`은 검토한 원장 파일의 지문이다.
- `points`: `ingress`, `egress`, `events`, `service`, `resources` 각각의 예상 수집 지점 지문을 담은 객체.
  유입과 유출의 지점은 달라야 한다. `clock_source_sha256`은 승인한 공통 시간 기준의 참조 지문이고
  `max_clock_error_ms`는 검토자가 허용한 오차 상한이다.
- `runs`: 최초·조치 직후·후속 순서로 세 객체. 각각 `run_sha256`, `snapshot_sha256`, `evidence_sha256`을
  담는다. Run과 증거 묶음 참조는 관측별로 달라야 한다. 동일한 분석 스냅샷은 재사용할 수 있다.

### collection.json · 최대 16384바이트

`kind`는 `collection_v1`. `dataset`, `policy_sha256`은 신뢰 기준과 같아야 한다. `trials`는 아래 세 객체의 배열이다.

- `phase`: 순서대로 `before`, `after`, `followup`. `device_sha256`, `path_sha256`과 해당 순서의
  `run_sha256`, `snapshot_sha256`, `evidence_sha256`은 신뢰 기준과 정확히 같아야 한다.
- `config_sha256`: 해당 구간에 실제 활성화된 장비 설정을 동일한 방식으로 내보낸 지문. 최초에는 변경 전,
  이후 두 번은 변경 후 지문이어야 한다. `window`는 유입 PCAP의 첫 시각부터 마지막 시각에 기준의 `tail_ms`를
  더한 값까지다. PCAP은 ms로 내림한다. `clock_error_ms`, `clock_proof_sha256`은 아래 시계 규격을 따른다.
- `sources`: `points`와 같은 다섯 역할 각각에 `point_sha256`, `sha256`, `coverage`, `missed`를 담는다.
  `sha256`은 해당 원본 파일 지문이다. 실제로 없는 선택 CSV만 `null`로 명시할 수 있다. 서명에 있던 파일을
  나중에 빼면 거절한다. `coverage`는 연속 수집을 보장할 수 있는 구간, `missed`는 누락 건수이며 각각
  미확인이면 `null`이다. 원본의 첫 행과 마지막 행만으로 연속성을 추정하지 않는다.

### ledger.json · 최대 4096바이트

- `kind`: `change_ledger_v1`. `device_sha256`, `path_sha256`은 신뢰 기준과 같다. `collection_sha256`,
  `change_sha256`은 파일 지문이다. `reference`, `applied_at_ms`는 조치 파일과 일치하고 `state`는
  `APPLIED`여야 한다. `previous_config_sha256`, `applied_config_sha256`은 서로 다른 설정 지문이다.
- `coverage`: 원장이 연속해서 다루는 구간. `transitions`: 해당 구간에서 대상 설정을 변경한 총 횟수로,
  원복도 포함한다. 각각 `null`이거나, 오차를 감안하면 관측 전체를 덮지 못하거나, 한 번의 전환이 아니면
  비교를 보류한다. `clock_error_ms`, `clock_proof_sha256`도 필요하다.

### 시계 근거 · 각 최대 2048바이트

`before.clock.json`, `after.clock.json`, `followup.clock.json`, `ledger.clock.json`을 사용한다.
`clock_proof_sha256`은 해당 파일의 지문이다. 서명자가 근거 미확인을 `null`로 명시하면 보류한다.
지문을 명시했지만 해당 파일이 없거나 다르면 거절한다. `clock_error_ms`는 그 구간의 모든 지점과 기록에
적용할 최악의 오차 상한이며, `null`이면 보류한다. 동기화되지 않은 시계를 0으로 쓰지 않는다.

- `kind`: `clock_bound_v1`. `subject_sha256`은 해당 `run_sha256`, 원장에서는 `change_sha256`이다.
  `reference_sha256`은 고정한 `clock_source_sha256`이다. `valid`는 보정 근거가 유효한 구간이다.
- `offset_ms`, `drift_ms`, `resolution_ms`는 보정 후 잔여 편차·누적 드리프트·표현 오차 각각의 절대 상한이다.
  세 항의 합보다 작은 오차를 선언하면 거절한다. 보정의 유효 구간이 오차를 포함한 수집 범위 또는 원장 범위를
  덮지 못하거나 허용 오차를 넘으면 보류한다. 보정 자체와 UTC 변환은 원본 생산자의 책임이다.

## 결과 해석과 한계

시각마다 오차가 독립적으로 발생할 수 있다. 구간 오차가 `e`이면 수집 범위의 시작과 끝에 각각 `2e`의 여유를
요구한다. 유출 PCAP과 CSV의 구간 내 기록도 경계와의 거리가 `2e` 미만이면 보류한다. 탐지 시차 `d`의 범위
`[d−2e,d+2e]`가 음수에 걸치거나 기준 이내와 초과 양쪽에 걸치면 보류한다. 최초 종료와 조치, 조치와 재측정,
재측정 종료와 후속 시작은 각 시계 오차 구간을 고려해도 순서가 엄격히 유지돼야 한다.

기한을 지켰다는 사실만으로 탐지 시차가 악화되지 않았다고 볼 수는 없다. 최초→직후와 직후→후속을 각각
비교해 시차의 가능한 범위가 겹치거나 끝점만 맞닿아 개선·유지·악화를 구별할 수 없으면
`after:DETECTION_TREND` 또는 `followup:DETECTION_TREND`로 보류한다. 두 범위가 모두 오차 없는
같은 값이면 유지다. 예를 들어 3ms → 1~5ms → 3ms는 모두 기한 이내라도 반복 복귀로 인정하지 않는다.

- 종료 2: 필수 파일·스키마·서명·지문·Run·장비·지점·설정·명시 구간 불일치 등. 유효 보고서가 없다.
  출력 오류라면 일부 출력도 폐기한다. 진단 오류에 원본이나 경로를 표시하지 않는다.
- 종료 3: `INCONCLUSIVE`. `provenance.blockers`에서 `CHANGE_COUNT`, `CHANGE_TIME`, `LEDGER_COVERAGE`,
  `after:events:LOSS`, `followup:resources:EMPTY`처럼 부족한 증거를 확인한다. `INSUFFICIENT`이면
  비교의 복귀·개선 목록은 비고 `change.result`는 `null`이다. 개별 원본 수치·이탈은 남긴다.
- `provenance.status=ATTESTATIONS_MATCHED`는 지정한 기록과의 일치만 뜻한다. 기존 원본 비교가 보류되는 경우도
  있으므로 반드시 최상위 `status`, `trials[2].followUp`, 종료 코드를 함께 본다. 비교 가능한 반복 복귀는
  종료 0, 재발·미해결·악화 등은 종료 1이다. 조치 대상 한 지표만 좋아져도 다른 악화가 있으면 성공이 아니다.
- `same_device`·`same_path`는 고정한 참조값 일치다. 하드웨어 원격 인증, 실제 사용 권한, 누락 건수의 독립 실사,
  최신 원장 조회, 원인·인과 효과나 종합 방어 판정은 아니다. `defense_verdict`와 `change.causal_effect`는 `null`이다.
  기존 `source` 표시는 원본 자체의 인식 결과이며 서명으로 덮어쓰지 않는다. 실행 명령과 결과·실패, 원본, 신뢰 기준,
  공인 지문과 증빙을 함께 보호한다. 수집 중인 파일이나 출처가 확인되지 않은 신뢰 기준으로 자동화하지 않는다.
