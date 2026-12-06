# STATUS

측정 기준: 2026-12-06, 이 머신(piecer-H610H7-M2)에서 실제 실행한 결과. HEAD `5aeec47` 이후 진행 중인 변경 포함.
게이트는 단독 runner에서 순서대로 실행했다(두 pytest 프로세스 동시 실행은 basetemp 공유로 false failure를 만든다).

## 지금 되는 것

| 게이트 | 실측 결과 |
|---|---|
| ruff / ESLint / typecheck | clean (exit 0) |
| `git diff --check` | clean (exit 0) |
| `make build` | 통과 |
| `make test-api` | 1971 passed (9분 21초) |
| `make test-chat` | 1137 passed (11분 44초) |
| `make test-tooling` | 307 passed (16.6초) — pin gate green |
| `make test-runs` | 1213 passed (18분 42초) |
| `make test-evidence` | 238 passed (1.4초) |
| `make test-phase3-config`(lab) | 1022 passed (4.3초) |
| `make test-web`(vitest) | 3163 passed / 125 files (단독 실행) |
| Playwright E2E | 86 passed (1.9분) |
| `make doctor` | uv·node·npm·container_runtime·chromium 모두 OK (exit 0) |

환경 부재는 FAIL이 아니라 BLOCKED로 보고되고 PASS와 별도 집계된다. 확인: Docker 없을 때 `tests/runs` 샘플 69건이 FAIL/ERROR 0 + `BLOCKED` skip + 별도 요약 출력.

Producer pin gate는 실제 캡처로 green이다. 해시를 고쳐 green으로 만든 것이 아니다:
normal-wire receipt `4e7ef7140fb52558820657e21e70ea40e7157c04be79ca1d1b2a9f88259a8b41`
(51 cases, 12 recorded positive HTTP rows, 39 unchanged synthetic negatives, probe exit 0, PG `CLEAN`),
chat bundle `05272041e09075be1af2370bd6b4cd2997960ec7b79d38fc39f8c79cef9b7e38`
(107 pins, captured rows agent 20 / target 22 / skill 23, synthetic 9, real-model requests 0, `source_pre == source_post`).

## 안 되는 것

- **AI 연결 프로브**: 기본값 거절. 운영자가 이 프로세스에 `DDOSPECTOR_AI_OUTBOUND=1`을 정확히 지정했을 때만
  call당 하나의 bounded 요청(전송 중 65536바이트 cap, connect 3s / write 5s / read 10s, proxy·redirect·retry·env trust 없음).
  credential reference는 그 단일 요청에서만 해석되고 저장·로그·반영되지 않는다. 프로브는 저장·상태·health 판정을 만들지 않는다.
- **CI branch protection**: `.github/workflows/ci.yml` 존재. required check는 workflow가 기본 브랜치에서 최소 한 번 실행된 뒤 추가할 수 있다.
- LICENSE는 Apache-2.0로 작성됨(`LICENSE`). `SECURITY.md`, `CONTRIBUTING.md` 존재.

## 독립 리뷰 결과(2026-12-06)

7개 보장 중 6개 확인, 3개 어긋남을 찾아 교정했다:
1. 레거시 `AIDDOS_AI_OUTBOUND` 폴백이 권한을 열 수 있었다 → named 변수만 허용(`tests/api/test_ai_probe.py`).
2. 65536바이트 cap이 본문 완료 후 검사됐다 → 스트리밍 중 검사.
3. UI가 권한 읽기 이전에도 probe 버튼을 활성했다 → 읽기가 열림을 보고하기 전까지 잠금(`AISettingsPage.test.tsx` 45/45).
4. `GET /api/v1/ai-settings/capability`가 계약 endpoint 목록에 없었다 → 계약에 추가.
5. 잘못된 flag 값이 request path에서Unhandled exception 만들었다 → request-path read는 closed로 보고하고 denial 유지.

## 다음

1. `ci.yml` push 후 Actions 최초 실행 확인, main 보호 규칙 + required check 추가(gh).
2. 성능(M0-4): vitest environment 생성 27%, `tests/api` 9분 → 분할/병렬 검토. 가장 느린 테스트
   `tests/runs/test_worker_lifecycle.py::test_worker_unaccelerated_300s_queued_deadline` (단독 5분, budget 360초) → unloaded runner 단독 실행 필요.

## M0 체크리스트

- [x] M0-1 CI(`.github/workflows/ci.yml`: Docker 불필요 group + 별도 runtime job) — 보호 규칙은 최초 실행 후 적용
- [x] M0-2 `requires_docker` marker + BLOCKED 별도 집계
- [x] M0-3 `make doctor` + `docs/DEV_SETUP.md`
- [ ] M0-4 테스트 시간 (측정 완료, 개선 결정 대기)
- [x] M0-5 `STATUS.md` + README 상단 링크(과거 checkpoint는 `docs/history/`로 이동, 내용 보존)
- [x] M0-6 `docs/NAMING.md` 신규 코드 배치 규칙 + 변경 금지 식별자
- [x] M0-7 LICENSE·SECURITY·CONTRIBUTING
