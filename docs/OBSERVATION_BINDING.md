# 관측 자료와 독립 자산·변경 원장의 대조

`--check-binding`은 [자동 반입](DEFENSE_DIAGNOSIS.md#offline-intake)으로 확인한 각 사례를 별도 담당자가
제공한 두 기록과 대조한다. 예를 들어 원본 모두 같은 장비를 가리켜도 자산 대장의 경로가 다르면
`ASSET_PATH` 불일치다. 해당 시점을 보증할 원장이 없으면 일치나 불일치를 추측하지 않고 미확인으로 남긴다.

## 실행 전제

- 기존 [관측 사본 준비 조건](OBSERVATION_PROVENANCE.md)을 지킨다. 승인된 비식별 사본과 두 대장의
  대상·시각 기준·최신성·권한·보존 기간을 별도 확인한다. 신뢰할 수 있는 완성된 로컬 디렉터리에서만 실행한다.
- 자산 담당자와 변경 담당자는 각자 관리하는 기록을 기준으로 내보낸다. 관측 폴더의 값을 그대로 복사해
  대장을 만들면 독립 대조가 아니다. 두 서명키는 서로 다르고, 전체 사례의 수집자·기존 원장 키와도 달라야 한다.
  서로 다른 키가 서로 다른 조직임을 보증하지 않는다. 권한과 키 유효성·철회 여부는 담당자가 확인한다.
- `review.json`과 `binding.json`의 기대 SHA-256을 각 파일 밖의 승인 경로로 받는다. 받은 폴더에서
  직접 계산한 값으로 대체하지 않는다. 개인키·재식별표·장비 주소·인증 자료를 넣지 않는다.

```sh
# Linux, Node 22 이상. CLI는 절대 경로. 입력 파일을 쓰지 않고 결과 JSON을 표준 출력에 보낸다.
(cd "${INPUT_DIR:?}" && node "${CLI:?}" --check-binding "${REVIEW_SHA256:?}" "${BINDING_SHA256:?}")
```

합성 연습은 `--check-binding-synthetic`을 사용하고 `review.json`, 신뢰 기준, 서명된 수집 기록과 아래
세 JSON의 `dataset`을 모두 `SYNTHETIC`으로 맞춘다. 합성 모드에서는 종료 0을 내지 않는다.

## 입력 규격

기존 `review.json`, `inbox/` 옆에 아래 다섯 파일을 추가한다. 모든 JSON은 BOM 없는 UTF-8, 중복 키와
추가 필드 없이 명시된 필드를 전부 갖는다. 지문은 소문자 16진수 64자, 시간은 보정된 UTC epoch ms다.
시간·횟수는 0~4294967295999 정수, 구간은 양 끝을 포함하는 `[시작, 종료]`다. 서로 다른 단계의
기록을 바꾸거나 단순히 순번이 같다고 다른 조치와 대조하지 않는다.

- `binding.json`(최대 2,048바이트): `kind: offline_binding_v1`, `dataset`, `batch_sha256`(승인한
  `review.json` 원문 지문), `asset_spki`, `change_spki`(Ed25519 공개키의 SPKI DER 표준 Base64),
  `assets_sha256`, `changes_sha256`(각각 아래 두 JSON 원문의 지문).
- `assets.json`(최대 65,536바이트): `kind: asset_register_v1`, `dataset`, `batch_sha256`, `cases`.
- `changes.json`(최대 16,384바이트): `kind: change_register_v1`, `dataset`, `batch_sha256`, `cases`.
- `assets.sig`, `changes.sig`: 해당 JSON의 원래 바이트 전체를 각 담당자가 서명한 64바이트 Ed25519 서명.
  `dataset`은 일반 모드에서 `OBSERVATION`이다. 서명 파일은 Base64 문자열이 아니다.

각 `cases`는 승인 사례마다 `{trust_sha256, record}` 하나씩을 담은 배열이다(1~16개). 순서와 폴더 이름은
상관없다. 해당 기록이 없는 경우에는 담당자가 **명시적으로 `record: null`을 서명**한다. 이때는 미확인이다.
행 자체를 누락하거나 미승인 행을 추가하면 사본 전체를 거절한다. 두 파일에서 `record`가 객체이면 다음과 같다.

### 자산 대장

- `device_sha256`, `path_sha256`, `clock_source_sha256`: 장비·경로·공통 시계의 승인된 비식별 참조 지문.
- `points`: `ingress`, `egress`, `events`, `service`, `resources` 각각의 수집 지점 지문.
- `coverage`: 담당자가 위 연결 관계를 연속 보증하는 구간 또는 `null`.
- `runs`: `before`, `after`, `followup` 순서로 각 단계의 `phase`, `run_sha256`, `snapshot_sha256`,
  `evidence_sha256`, `config_sha256`, `window`를 담은 객체 세 개. `window`는 원본과 같은 기준으로
  보정한 관측 구간이다. 두 끝값을 정확히 대조한다. 설정은 최초엔 변경 전, 나머지 두 단계는 변경 후다.

### 변경 대장

- `device_sha256`, `path_sha256`, `change_sha256`(참조 번호와 조치 대상을 포함한 `change.json` 원문 지문),
  `applied_at_ms`, `previous_config_sha256`, `applied_config_sha256`은 실제 적용 기록과 맞춰 내보낸다.
- `coverage`는 변경 내역을 빠짐없이 보증하는 구간 또는 `null`, `transitions`는 그 구간의 원복을 포함한
  변경 횟수 또는 `null`이다. 같은 구간의 두 기록이 서로 다른 횟수를 명시하면 불일치다. 횟수가 미확인이거나
  구간이 달라서 한 차례의 변경으로 확정할 수 없으면 미확인이다.
- 두 대장 모두 외부 시계 오차를 차감한 **보증 구간**을 제공한다. 각 관측의 시작과 끝에는 해당 관측의 최대
  시계 오차를 양쪽으로 더한다. 세 구간 중 하나라도 대장이 덮지 못하거나 관측의 오차 상한을 알 수
  없으면 구간 미확인이다.

## 출력과 종료값

전체 입력을 재검증한 뒤 `offline_binding_check_v1` 한 건을 출력한다. `batch_sha256`, `binding_sha256`,
`queue_sha256`(동일 입력의 자동 반입 큐, 마지막 LF 포함)을 보관한다. `cases[].number`는 `review.json`의
1부터 시작하는 사례 번호다. `counts`의 `matched`, `mismatch`, `unconfirmed` 합은 `total`과 같다.
원본 값·폴더명·서명키는 출력하지 않는다. `queue_status`는 원래 진단의 상태로 대장 일치 판정이 아니다.

- `mismatches`: `ASSET_DEVICE`, `ASSET_PATH`, `ASSET_CLOCK`, `POINT:역할`, `단계:RUN`, `단계:SNAPSHOT`,
  `단계:EVIDENCE`, `단계:WINDOW`, `단계:CONFIG`, `CHANGE_DEVICE`, `CHANGE_PATH`, `CHANGE_RECORD`,
  `CHANGE_TIME`, `PREVIOUS_CONFIG`, `APPLIED_CONFIG`, `CHANGE_COUNT` 중 다른 항목이다.
- `unknown`: `ASSET_RECORD`, `CHANGE_RECORD`(기록 없음), `ASSET_COVERAGE`, `CHANGE_COVERAGE`,
  `CHANGE_COUNT`, `OBSERVATION_HELD`(기존 진단 보류). 불일치와 동시에 있어도 지우지 않는다.
- 사례와 전체 `status`는 `MISMATCH` → `UNCONFIRMED` → `MATCH` 순으로 결정한다. 미확인이 하나라도
  남으면 `incomplete: true`다. 대장 일치와 측정값의 정상 복귀는 별개다.
- 종료 2: 형식·서명·지문·승인 범위·파일·입출력 등 검증 실패. 마지막 사례에서 실패해도 입력 오류에
  부분 결과를 내지 않는다. 전달 자체가 실패했으면 받은 일부 출력도 폐기한다.
- 종료 1: 기록 불일치 또는 기존 진단의 재이탈·검토 경고. 미확인이 동반돼도 경고를 유지한다.
- 종료 3: 위의 문제가 없지만 미확인이 있다. 합성 자료는 항상 진단 보류이며, 불일치는 여전히 1이다.
- 종료 0: 모든 사례가 `MATCH`이고 기존 진단에서 반복 복귀했다. `scope`는 `PINNED_RECORDS_ONLY`
  (합성은 `SYNTHETIC_REGRESSION_ONLY`)다. 실장비 인증, 인과관계, 운영 수용이나 종합 방어 성공을 의미하지
  않는다. `defense_verdict`는 `null`이다. 대조 결과 자체는 서명된 대장이나 검토 승인 기록이 아니다.
