# 개발 환경 준비 / Development setup

## 1. prerequisite (필요한 것)

| 항목 | 요구 | 확인 |
|---|---|---|
| Python | 3.12 (`>=3.12,<3.13`) | `uv run --frozen python -V` |
| uv | lock 파일(`uv.lock`)과 같은 버전 | `uv --version` |
| Node | 22 LTS (기록된 게이트는 v22.23.1) | `node --version` |
| 컨테이너 런타임 | Docker 또는 podman — **`tests/runs`에만 필요** | `make doctor` |
| Chromium | Playwright 브라우저 (`make setup`이 설치) | `make doctor` |

Pinned 이미지는 `postgres:16.6-alpine3.21`이고, 하네스는 고정 ID
 `sha256:1d04b9ba1d4996401f2552b51beda8187f175c0645c091e4781134fc9c9a3eef`를 요구한다.
 하네스는 이미지를 **당겨오지 않는다** — 이미 로컬에 없으면 게이트가 실패하는 것이 아니라
 `BLOCKED`로 보고된다.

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
make test-e2e    # 실제 Chromium + 격리된 API/브라우저 상태
git diff --check # 공백 게이트
```

`make test-runs`는 컨테이너 런타임 게이트다. Docker 없는 머신에서는 FAIL이 아니라
`BLOCKED`로 보고되고, CI는 Docker 불필요 그룹과 런타임 게이트를 별도 job으로 나눈다
(`.github/workflows/ci.yml`).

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

**Prerequisites.** Python 3.12, uv (matching `uv.lock`), Node 22 LTS, a container runtime
(Docker or podman — required only by `tests/runs`), and the Playwright Chromium browser.
The harness pins image ID `sha256:1d04b9ba...` for `postgres:16.6-alpine3.21` and never pulls it.

**Setup.** `make setup`, then `make doctor`. Doctor reports prerequisite state only; it executes
nothing. An absent prerequisite is reported as `BLOCKED` (exit code 2), which is counted
separately from passes — never as a pass and never as a product failure.

**Gates.** `make lint`, `make test`, `make build`, `make test-e2e`, `git diff --check`. CI runs the
Docker-free groups on every push and keeps `tests/runs` as its own job.

**Producer pins.** Two gates hash `src/` paths. Changing source code turns them red; the fix is a
genuine re-capture, not editing the recorded hashes.

Current state lives in `STATUS.md`.
