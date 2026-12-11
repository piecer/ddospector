# Phase 3 · P3-01b baseline 실행기 (소유 loopback fixture 기준)

**상태: `P3-01B_LOCAL_LOOPBACK_EXECUTED`.** P3-00이 정의한 profile과 P3-01a의
SessionOwner 위에, **실제로 요청이 실행되는** bounded baseline 실행기를 얹는다.
LIVE·송신·DUT·device control·defense verdict는 이 카드의 범위가 아니다.

## 실행 전제

`session.SessionOwner.admit(...)`이 승인된 owner만 전달한다. executor는 approval을
mint하지 않고, profile 값으로 권한을 추정하지 않는다. 호출자는 trusted synchronous
callback이며, executor는 `run_attempt` 안에서만 동작한다.

- attempt는 동시 1개, profile `concurrency`는 정확히 1, `retries`는 정확히 0.
  executor는 스스로 재요청하지 않는다: 호출자가 run에 쓸 attempt 수를 선언하고
  (`execute(owner, attempts=N)`), gate가 그 이상을 거절하면 그 거절이 result outcome이다.
- `max_attempts`는 설정값이 아니라 **실제 집행 횟수**로 검사된다. 초과 시
  `BUDGET_EXHAUSTED`이고 새 요청은 나가지 않는다. gate 거절은 session code를 adopt하지
  않는다(결과 record의 outcome만 남긴다).
- `min_interval_ms`는 attempt 시작 시각 기준으로 실제 대기 후 집행된다.
- `request_timeout_ms`와 `overall_timeout_ms`, authority 만료 중 먼저 도달하는 값이
  deadline이다. deadline 이후에는 요청을 시작하지 않는다.

## 요청 경계

- socket은 profile의 `connect_ipv4`·`port`에만 연결한다. resolver·redirect·추가 hop
  ·환경변수 target 값이 사용되지 않는다. `http_host`는 Host header로만 쓰인다.
- scheme `https`는 검증 필수다: `check_hostname`과 `CERT_REQUIRED`이고 profile의
  `ca_file`을 execute 시점에 읽는다. CA를 읽을 수 없거나 chain이 확인되지 않으면
  `BASELINE_CA_UNAVAILABLE` / `BASELINE_TLS_VERIFICATION_FAILED`이며 **insecure
  fallback 경로가 없다**(미검증 context를 만들지 않는다).
- 응답 header는 **읽는 동안** 16384 bytes, body는 32768 bytes, diagnostic leaf는
  4096 bytes 상한이다. 초과분은 read 전에 읽지 않으며, 초과를 잘라 성공 처리하지 않는다.
- 3xx은 성공 기준이 될 수 없다. Location을 follow하지 않고
  `BASELINE_REDIRECT_NOT_ACCEPTABLE`로 기록한다.
- 성공은 실제 응답 값으로만 결정된다: status가 profile `expected.http_status`와 같고,
  `body_sha256`이 null이거나 실제 본문 digest와 같고, 상한·deadline·redirect 위반이
  없어야 한다. fixture expectation이나 호출자 선언으로 성공을 대체하지 않는다.

## measurement와 record

outcome code는 닫힌 집합:

`BASELINE_SUCCEEDED`, `BASELINE_STATUS_MISMATCH`, `BASELINE_BODY_DIGEST_MISMATCH`,
`BASELINE_REDIRECT_NOT_ACCEPTABLE`, `BASELINE_HEADER_LIMIT`, `BASELINE_BODY_LIMIT`,
`BASELINE_TLS_VERIFICATION_FAILED`, `BASELINE_CA_UNAVAILABLE`,
`BASELINE_TRANSPORT_FAILED`, `EXPIRED` (attempt가 request deadline을 소비한 경우),
`BASELINE_CANCELLED`, `BASELINE_UNSUPPORTED_TRANSFER`, `BASELINE_ALREADY_EXECUTED`,
`BASELINE_ATTEMPTS_REQUEST_INVALID`, `BUDGET_EXHAUSTED`, `RECORD_IO_ERROR`.

attempt record exact keys (schema_version is 2, matching the session record path):

```
schema_version, kind, authority_sha256, profile_sha256, attempt, outcome,
target_sha256, request_line_sha256, http_status, response_header_bytes,
response_body_bytes, body_sha256, elapsed_ms, tls_verified, redirect_observed,
socket_retired
```

final record exact keys:

```
schema_version, kind, authority_sha256, profile_sha256, scope, outcome,
attempts_executed, attempts_recorded, defense_verdict, scenario_evaluation,
attempts, measurement_source
```

- `target_sha256`/`request_line_sha256`은 canonical 입력 객체의 digest이며 원문 주소·path·
  query·host 문자열을 record에 쓰지 않는다.
- canonical JSON + LF 하나, `O_EXCL|O_CREAT|O_NOFOLLOW|O_CLOEXEC` mode 0600, 파일과
  directory fsync. 기존 leaf는 읽거나 덮지 않는다.
- `defense_verdict`는 null, `scenario_evaluation`은 `NOT_EVALUATED`로 유지된다.
  baseline 성공은 방어 판정·서비스 가용성 보장이 아니다.
- `measurement_source`는 `ACTUAL_RESPONSE_BYTES` 또는 `NO_RESPONSE_OBSERVED`다.

## 검증 범위와 남은 항목

`tests/lab/test_baseline_executor.py`는 project-owned loopback fixture에서 **실제
HTTP 요청**으로 success·status/body mismatch·redirect follow 없음·header/body 상한·
timeout·connection refusal·rate gate·record 불변성을 확인한다. TLS 검증 실패는
openssl prerequisite가 있을 때 실제 handshake failure로 확인하고, 없으면 BLOCKED로
보고한다(pass가 아니다).

남은 항목: SessionOwner/Guardian와 target launcher(SIGSTOP barrier + pidfd) 통합,
실제 DUT/site 수용, packet/device readback, 총량 PPS/BPS 회계. LIVE 거절은 그대로다.
