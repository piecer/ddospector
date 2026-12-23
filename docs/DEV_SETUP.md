# 개발 환경 준비 / Development setup

## 1. prerequisite (필요한 것)

| 항목 | 요구 | 확인 |
|---|---|---|
| Python | 3.12 (`>=3.12,<3.13`) | `uv run --frozen python -V` |
| uv | lock 파일(`uv.lock`)과 같은 버전 | `uv --version` |
| Node | 22 LTS (기록된 게이트는 v22.23.1) | `node --version` |
| 컨테이너 런타임 | 로컬 Linux Docker Engine 및 아래 이미지 — `test-runs`, `test`, `test-e2e`에 필요 | `make doctor`는 설치 상태만 확인 |
| Chromium | Playwright 브라우저 (`make setup`이 설치) | `make doctor` |

Pinned 이미지는 `postgres:16.6-alpine3.21`이고, 하네스는 고정 ID
 `sha256:1d04b9ba1d4996401f2552b51beda8187f175c0645c091e4781134fc9c9a3eef`를 요구한다.
 하네스는 이미지를 **당겨오지 않는다**. 없으면 정식 Runs 게이트는
 `BLOCKED`를 출력하고 0이 아닌 상태로 종료한다. 다른 엔진·이미지나 기존 DB로 대체하지 않는다.

한줄 요약: `make doctor`가 위 항목을 점검하고 설치 안내만 출력한다. doctor는 아무 명령도 실행하지 않는다.

## 2. 준비

```sh
make setup      # uv sync --frozen + npm ci + Playwright chromium
make doctor     # prerequisite 점검 (설비 없음 = BLOCKED, exit 2)
```

## 3. 게이트

```sh
make lint        # ruff + ESLint + typecheck
make test        # api, chat, web(vitest), tooling, runs, evidence, lab
make build       # 프로덕션 UI 빌드
make test-e2e    # 새 빌드, 기본 Chromium, 전용 Runs 화면·DB·워커 검증
git diff --check # 공백 게이트
```

`make test-runs`는 이번 pytest 실행의 JUnit과 실제 HTTP 응답을 Node로 대조한다.
`make test-e2e`는 전체 Chromium이 기본 캐시에 있고 루프백 5175·5182가 비어 있어야 한다.
짧은 checkout 외부 `TMPDIR`을 쓰고 다른 pytest나 브라우저 검증과 겹쳐 실행하지 않는다.
테스트 셸에 `DDOSPECTOR_*`, `AIDDOS_*`, 원격 브라우저 설정이나 `PYTEST_ADDOPTS`를 넘기지 않는다.
빌드 결과를 서비스하는 작업 디렉터리가 아닌 격리된 checkout을 사용한다.

Docker 없는 기본 브라우저 회귀는 `make test-e2e-web`으로 실행한다.
일반 CI의 `make test-runs-classify`는 Runs pytest를 실행한다. 환경이 준비됐으면
실제 격리 PostgreSQL 시험도 수행하며, 없으면 해당 시험은 BLOCKED로 건너뛴다.
두 명령은 [정식 Runs 검증](S02_VERIFICATION_STATUS.md#canonical-local-gates)을 대신하지 않는다.

## 4. 환경 부재와 제품 실패를 구분한다

- `BLOCKED` = prerequisite가 없어 **실행되지 않았다**. PASS로 세지 않는다.
- `FAIL`/`ERROR` = 코드가 실제로 검증돼야 할 부분에서 실패한 것.
- skip 요약은 PASS와 별도 집계된다(`tools/blockage.py`, `tests/runs/conftest.py`).

## 5. producer pin 게이트에 주의한다

`tests/tooling/test_normal_wire_provenance.py`와 `web/src/pages/ai/chat-skill-producer-wire.test.ts`
는 소스 경로 해시를 고정한다. `src/`를 바꾸면 두 gate가 빨간색으로 실패하고, **해시를 고쳐서**
녹색으로 바꿀 수 없다 — genuine re-capture(실제 캡처)로 갱신해야 한다. 캡처는 저장소 fixture를
덮어쓰지 않고 새로운 private artifact 디렉토리를 요구한다.

## 6. 현재 상태

되는 것/안 되는 것/다음은 `STATUS.md`에 있다.

---

## English

**Prerequisites.** Python 3.12, uv (matching `uv.lock`), Node 22 LTS, local Linux Docker
Engine for Runs and the aggregate gates, and the full Playwright Chromium browser.
The harness pins image ID `sha256:1d04b9ba...` for `postgres:16.6-alpine3.21` and never pulls it.

**Setup.** `make setup`, then `make doctor`. Doctor reports prerequisite state only; it executes
nothing. An absent prerequisite is reported as `BLOCKED` (exit code 2), which is counted
separately from passes — never as a pass and never as a product failure.

**Gates.** `make lint`, `make test`, `make build`, `make test-e2e`, `git diff --check`.
Use a short external temporary root and a clean test environment. Hosted CI runs the
Docker-free browser suite and reports Runs prerequisites separately. A missing pinned
image blocks the strict targets with a nonzero exit; only the classification job allows
prerequisite skips. See [the two execution paths](S02_VERIFICATION_STATUS.md#canonical-local-gates).

**Producer pins.** Two gates hash `src/` paths. Changing source code turns them red; the fix is a
genuine re-capture, not editing the recorded hashes.

Current state lives in `STATUS.md`.
