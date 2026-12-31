# 오프라인 입력 플러그인 SDK v1

현장마다 다른 두 지점만 교체한다. **서명 전**에는 장비에서 내보낸 기록을 표준 CSV로 변환한다.
**서명 후**에는 저장 방식에 맞게 원문을 읽는 어댑터를 연결한다. 표준 폴더를 이미 쓰고 있다면
[기존 CLI](DEFENSE_DIAGNOSIS.md#offline-intake)를 그대로 사용한다. SDK를 설치하거나 플러그인을 등록할 필요가 없다.

| 필요한 변경 | 사용자가 구현할 부분 | 엔진이 계속 검증하는 부분 |
|---|---|---|
| 이벤트 이름, 시각 필드, 서비스 또는 자원 열이 다름 | 내보낸 레코드를 문자열 셀 배열로 매핑 → `encodeTelemetry` | 채널별 헤더·값·중복·행 수 제한 |
| 원본, 독립 대장, 정답을 따로 보관함 | `OfflineSourceV1`의 세 메서드 → `runOffline` | 승인 목록 순서, 지문, 서명, 시계, 변경 이력, 정책별 채점 |
| 결과를 별도 화면이나 내부 보고서에서 사용함 | 호출자가 `exit`와 `output`을 함께 처리 | 기존 판정과 보류 사유, `defense_verdict: null` |

## 시작하기

Linux와 Node 22 이상, 빌드 시 저장소의 잠긴 웹 의존성이 필요하다. 저장소 루트에서 실행한다.
SDK는 통째로 가져올 수 있는 단일 ESM 파일이다. TypeScript 선언과 예제는 그 옆에 둔다.

```sh
# 기존 파일을 바꾸지 않도록 새 전용 폴더를 만든다.
work=$(mktemp -d "${TMPDIR:?}/offline-sdk.XXXXXXXX")
node web/build-diagnosis.mjs "$work/offline-sdk.mjs" --sdk
cp web/offline-sdk.d.mts examples/offline-plugin/*.mjs "$work/"
```

실행할 때는 Node 외에 서버·DB·장비·프로젝트 설치가 필요 없다. **장비가 없어도** 아래 변환부터 시험할 수 있다.

```sh
# 합성 이벤트 두 개를 표준 CSV로 변환한다. 파일을 쓰거나 서명하지 않는다.
(cd "$work" && node --input-type=module -e '
  import { convertEvents } from "./convert-events.mjs";
  const rows = [{ timeMs: 1000, action: "seen" }, { timeMs: 1004, action: "stopped" }];
  process.stdout.write(await convertEvents(rows));
')
```

예상되는 첫 줄은 `timestamp_ms,event`, 데이터 행은 `1000,DETECT`와 `1004,BLOCK`이다.
실제 매핑은 [convert-events.mjs](../examples/offline-plugin/convert-events.mjs)를 복사해 바꾼다.
알 수 없는 장비 코드를 정상으로 간주하거나 행을 조용히 버리지 않는다. 시간대·단위와 누락 건수는 제공자가 확인한다.

## 1. 서명 전: 채널 변환

`await encodeTelemetry(channel, rows)`는 다음 열 순서의 문자열 셀을 받아 UTF-8 `Uint8Array`를 돌려준다.
숫자형 자동 변환, 정렬, 중복 제거, 임의의 시각 보정은 하지 않는다. 헤더와 각 행 뒤에 LF 하나가 붙는다.

| 채널 | 셀 예시 | 주의 |
|---|---|---|
| `events` | `["1000", "DETECT"]` | 같은 시각에 `BLOCK`도 가능하지만 동일 이벤트 중복은 거절 |
| `service` | `["1001", "1", "42"]`, `["1002", "0", ""]` | 실패의 지연 시간은 빈 문자열 |
| `resources` | `["1003", "32.50", "60"]` | CPU·메모리는 0~100%, 소수 두 자리 이내 |

[CSV 규격](UI_GUIDE_KO.md#pcap)과 같은 파서를 쓴다. 채널당 최대 10,000행이며 한 행이라도 잘못되면
`TELEMETRY` 예외로 전체 변환을 거절한다. 빈 배열은 헤더만 있는 파일이고, 파일 부재와 구별한다.
변환은 구간 적합성·출처 확인이 아니다. 변환 결과를 검토해 고정한 **후** 수집·원장 담당자가
[기존 절차](OBSERVATION_PROVENANCE.md)로 지문을 기록하고 서명한다. 이미 서명된 자료를 검증할 때는
재인코딩하지 않는다. 기존 서명이 바이트 변환 뒤에도 유효하다고 가정하지 않는다.

## 2. 서명 후: 읽기 어댑터 연결

[타입 선언](../web/offline-sdk.d.mts)의 `OfflineSourceV1`을 구현한다. 동기 읽기 계약이므로 비동기 저장소라면
별도 승인 절차에서 준비한 **고정된 로컬 사본**을 사용한다. 아래 예제에서 `rootFiles`는 파일명 → 바이트,
`cases`는 비식별 ID → (파일명 → 바이트) 형태의 `Map`이다.

```js
// 사용자 애플리케이션에서 직접 주입한다. 원본 바이트 외의 판정이나 승인을 반환하지 않는다.
import { runOffline } from "./offline-sdk.mjs";

export function checkSnapshot(rootFiles, cases, reviewPin, bindingPin) {
  const source = {
    version: 1,
    listCases: () => [...cases.keys()],
    readRoot: (name, maxBytes) => rootFiles.get(name),
    readCase: (id, name, maxBytes) => cases.get(id)?.get(name),
  };
  return runOffline(source, {
    operation: "check-binding", dataset: "SYNTHETIC",
    batch_sha256: reviewPin, binding_sha256: bindingPin,
  });
}
```

- `listCases()`는 1~16개 ID의 배열을 반환한다. ID는 빈 문자열·`.`·`..`·슬래시·NUL·대체 문자가 없는 UTF-8 단일 이름(최대 255바이트)이다. 중복 ID나 중복 사본은 거절한다. ID나 열거 순서가 아닌 `review.json`의 `trust_sha256` 순서로 검증한다.
- `readRoot(name, maxBytes)`는 작업에 필요한 루트 파일만, `readCase(id, name, maxBytes)`는 그 사례의 [원본·서명·시계 파일](OBSERVATION_PROVENANCE.md)만 읽는다. 어댑터에서 읽기 전에 크기를 제한한다. SDK도 반환 바이트 수를 검사하고 각 응답을 복사한다.
- 반환값은 `Uint8Array` 또는 Node `Buffer`다. 없는 파일만 `undefined`로 반환한다. 선택 자료 부재가 허용되는지는 서명과 원래 규칙으로 결정한다. I/O 오류는 예외로 알린다. 이름과 바이트는 실행이 끝날 때까지 고정해야 한다. `trust.json`은 탐색과 검증 때 각각 요청될 수 있다.
- 승인 지문은 어댑터가 아닌 **호출자**가 자료와 별도 경로에서 받아 지정한다. 다른 저장소나 현재 폴더로 자동 대체하지 않는다. 실측에는 `OBSERVATION`과 별도 승인이 필요하다. 합성 자료는 `SYNTHETIC`으로만 검증한다.

| `operation` | `dataset` 외에 지정할 지문 | 동일한 CLI 작업 |
|---|---|---|
| `ingest` | `batch_sha256` | [자동 반입](DEFENSE_DIAGNOSIS.md#offline-intake) |
| `check-binding` | `batch_sha256`, `binding_sha256` | [독립 대장 대조](OBSERVATION_BINDING.md) |
| `score-cohort` | `cohort_sha256` | [승인 표본 평가](DIAGNOSIS_COHORT.md) |

요청 필드는 표에 맞게 정확히 지정한다. `await runOffline(source, request)`의 응답은 다음과 같다.

- `exit` 0·1·3: `output`은 같은 CLI 명령의 JSON 문자열과 마지막 LF까지 동일하다. 1은 경고 또는 평가 기준 초과, 3은 보류 또는 합성 전용 결과다. 합성은 0이 되지 않는다. 0의 의미도 작업별로 다르며 방어 성공을 뜻하지 않는다.
- `exit` 2: `output`은 빈 문자열이다. `error`는 `REQUEST`(요청 형식), `SOURCE`(어댑터 버전·호출·바이트), `INVALID_INPUT`(자료 구성·검증 오류) 중 하나다. 입력을 바꿔 자동 재시도하지 않는다. 출력 전달 자체가 실패해도 부분 결과를 버린다.

## 3. 예제: 관측과 독립 대장을 다른 폴더에서 읽기

기본 어댑터 `directorySource(root)`는 [기존 디렉터리 규격](DEFENSE_DIAGNOSIS.md#offline-intake)을 사용한다.
[split-source.mjs](../examples/offline-plugin/split-source.mjs)는 같은 어댑터를 조합해 다음 경로에서 원문을 읽는다.
사용하지 않는 보관소는 열지 않는다. 예를 들어 자동 반입에 대장·정답은 필요 없다.

| `SITE` 아래 | 파일 |
|---|---|
| `observations/` | `review.json`, `inbox/<사례 ID>/…` |
| `registers/` | `binding.json`, `assets.json`, `assets.sig`, `changes.json`, `changes.sig` |
| `assessment/` | `cohort.json`, `benchmark.json`, `truth.json`, `truth.sig` |

```sh
# 합성 연습 전용. SITE는 위 구조의 정규 절대 경로이고 지문은 예제에 맞는 값이다.
node "$work/check.mjs" "${SITE:?}" --check-binding-synthetic "${REVIEW_SHA256:?}" "${BINDING_SHA256:?}"
```

[check.mjs](../examples/offline-plugin/check.mjs)는 위 세 작업의 기존 CLI 플래그 및 `-synthetic` 변형만 지원한다.
사용자는 이 진입점에서 어댑터를 직접 가져와 교체한다. SDK나 기존 CLI의 재빌드는 필요 없다.
교체 후 같은 승인 사본을 기본 방식과 새 어댑터 양쪽에서 실행해 종료값과 원문 출력, 누락·변조 거절을 확인한다.

## 신뢰 경계

- SDK는 샌드박스가 아니다. 호출자가 검토한 코드만 명시적으로 가져온다. 어댑터는 호출자와 같은 권한으로 동작하므로 신뢰하지 않는 코드를 실행하지 않는다. 기본 CLI와 SDK는 자료 폴더의 코드·플러그인 경로·명령을 자동으로 읽어 실행하지 않는다.
- `directorySource`에는 신뢰하는 고정 사본의 정규 절대 경로를 준다. 루트·중간·말단 심볼릭 링크와 일반 파일이 아닌 입력은 거절한다. 경로와 파일의 동시 교체, 별칭 마운트, 같은 권한의 적대적 변경은 지원하지 않는다. 직접 구현한 어댑터의 접근 통제와 원본 완전성은 제공자가 책임진다.
- 승인·비식별·보존 확인, 시계 근거, 독립 원장·정답과 서명 권한은 외부 책임이다. SDK는 서명키를 받지 않는다. 실측 검증, [정기 분석](OFFLINE_SCHEDULE.md)·알림 게시, 브라우저·서버·워커에 대한 플러그인 로딩이나 운영 권한을 추가하지 않는다.
