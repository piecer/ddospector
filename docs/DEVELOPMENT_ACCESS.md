# 개발용 외부 접근 경계

기본값은 루프백 전용입니다. 외부 브라우저 접근이 필요한 개발 환경에서도 Vite와 API는
루프백에 유지하고, 인증된 TLS reverse proxy만 외부 client ingress로 사용해야 합니다.
`DDOSPECTOR_ALLOW_INSECURE_DEV`는 proxy가 전달하는 정확한 외부 Origin과 API Host 경계를 허용하는
개발 경계 옵션일 뿐 인증·TLS를 제공하지 않습니다. 인터넷 공개나 여러 사용자의 권한
분리에 적합하지 않습니다.

## 서버 10.0.0.2 / 브라우저 PC 10.0.0.1 예시

외부 Origin이 `https://ddospector.dev.example`인 경우 API는 127.0.0.1:5180,
Vite는 127.0.0.1:5173에만 바인딩합니다. 기존 상태 파일 경로와 DB/socket 설정은 그대로
유지하며, API에는 reverse proxy가 전달할 정확한 HTTPS Origin을 설정합니다.

```sh
DDOSPECTOR_ALLOW_INSECURE_DEV=1 \
DDOSPECTOR_DEV_ORIGIN=https://ddospector.dev.example \
make api
```

별도 터미널에서 `make web`을 실행해 Vite도 루프백에 둡니다.

```sh
make web
```

reverse proxy는 외부 443에서 TLS와 client 인증/접근 제어를 수행하고, `/`와 Vite HMR
WebSocket upgrade를 127.0.0.1:5173으로 전달해야 합니다. browser의 외부 `Origin`은 그대로
전달하되, Vite upstream의 `Host`는 `127.0.0.1:5173`으로 재작성합니다. Vite 8의 기본 Host
admission은 임의의 외부 DNS Host를 허용하지 않습니다. Vite의 `/api` proxy는 이 허용된
loopback Host를 보존해 127.0.0.1:5180으로 이어지고, API boundary는 별도로 외부 browser
Origin을 `DDOSPECTOR_DEV_ORIGIN`과 비교합니다. 직접 5173/5180 접근은 loopback binding과
방화벽으로 차단합니다. 브라우저는
`https://ddospector.dev.example/ai-settings`만 엽니다. raw HTTP LAN binding
(`--host 0.0.0.0`, 사설 IP bind, `http://10.0.0.2:5173`)은 이 문서의 준수 배치가 아닙니다.
이 옵션은 reverse proxy·인증·방화벽·기존 서비스를 자동 변경하지 않습니다. 변경한 환경
변수는 API 프로세스를 다시 시작해야 적용되고, 웹은 최신 코드로 실행/빌드되어야 합니다.

`DEV_ORIGIN`은 접속 PC의 IP가 아니라 **브라우저 주소창의 웹 Origin**입니다.
프로토콜, 호스트, 포트를 정확히 지정하며 끝의 `/`, 경로, 사용자 정보, query,
fragment, wildcard는 허용하지 않습니다. HTTPS와 DNS 이름, 대괄호 IPv6도 지원합니다.
파서는 HTTP의 명시적인 비기본 개발 포트와 HTTPS 비기본 포트 또는 생략된 기본 443
Origin을 표현할 수 있지만, 외부 client ingress는 위의 인증된 HTTPS proxy 토폴로지만
지원 배치로 간주합니다. 각 스킴의 명시적 기본 포트, 0, 앞에 0이 붙은 포트는 거절합니다.
TLS 종료와 인증은 reverse proxy가 담당해야 하며 이 옵션 자체는 인증이나 TLS를 제공하지
않습니다.
브라우저에 보이는 외부 proxy 포트를 바꿨다면 `DDOSPECTOR_DEV_ORIGIN`도 함께 바꿉니다.
loopback Vite upstream 포트만 바꾸는 경우에는 reverse proxy upstream과 Vite `/api` proxy
설정만 바뀌며 browser Origin은 그대로입니다. 외부 API 포트까지 자동으로 허용하는 설정이
아닙니다.

## 옵션 계약

- `DDOSPECTOR_ALLOW_INSECURE_DEV=1`: 추가 Origin과 그 정확한 Host authority를 허용.
- 미지정, 빈 값, `0`: 원래 루프백 정책. 이때 `DEV_ORIGIN`은 무시됩니다.
- 다른 flag 값 또는 활성 상태의 잘못된 Origin: 상태 저장소 생성 전에 시작 실패.
- `DDOSPECTOR_DEV_ORIGIN`: 하나의 정확한 추가 Origin. 다른 Host/Origin은 계속 거절.
- 기존 규칙대로 `AIDDOS_` 이름은 호환 별칭이며 `DDOSPECTOR_` 값이 우선합니다.
- 설정은 앱 생성 때 고정되고 활성화 경고가 출력됩니다. 요청마다 바뀌지 않습니다.
- 이 기능에는 인증이 없습니다. 허용된 주소에 접근하는 비브라우저 클라이언트도
  초안과 설정을 변경할 수 있습니다. Host/Origin 검사를 인증으로 간주하지 마세요.

`DDOSPECTOR_ALLOW_INSECURE_DEV=0`으로 API를 다시 시작하면 원래 제한으로 돌아갑니다.
포트가 이미 사용 중이면 기존 프로세스를 임의 종료하지 마세요.

## 바뀌지 않는 제한

본문 크기/프레임/수신 기한, 중복 헤더/JSON, 스키마 검증, 저장 충돌과
효과별 validation/confirmation/token/budget 제한은 유지합니다. 이 LAN 옵션만으로
LIVE/MCP/AI capability가 열리지는 않으며 process authority flag가 닫혀 있으면 해당
경로는 계속 거절됩니다.

그러나 `DDOSPECTOR_LIVE_OUTBOUND=1`, `DDOSPECTOR_MCP_OUTBOUND=1` 또는
`DDOSPECTOR_AI_OUTBOUND=1`이 같은 프로세스에서 별도로 활성화되면 상황이 달라집니다.
허용된 LAN Origin/Host에 접근할 수 있는 클라이언트는 사용자 인증 없이 operator-gated
validation 요청을 만들고, 임의의 `confirmed_by` 표시값으로 confirmation을 제출해 single-use
token을 받은 다음, 대응하는 LIVE 실행·MCP 연결·MCP tool call까지 전체 흐름을 완료할 수
있습니다. `confirmed_by`와 명시적 confirmation은 인증된 사용자 신원이나 독립 승인자 증명이
아닙니다.

CHAT-01은 `/api/v1/ai/inference`와 별도 계약입니다. credential이 없는 지원된 local profile은
`DDOSPECTOR_AI_OUTBOUND` 없이도 chat session의 exact profile/endpoint consent를 거쳐 로컬
모델 요청을 보낼 수 있습니다. 따라서 LAN boundary에 허용된 클라이언트는 저장된 대화 기록을
읽고, 세션과 turn을 만들고, 서버 호스트의 로컬 모델 compute를 사용할 수 있습니다.
`/api/v1/chat/runtime`과 session consent도 사용자 인증이 아닙니다.

그러므로 insecure LAN access는 outbound authority flag 병용 여부와 무관하게 인증 없는 원격
배포로 간주해야 합니다. 인증된 TLS reverse proxy가 유일한 Web/API client ingress로서
인증·접근 제어를 수행해야 하며, 직접 Vite/API 포트 접근은 loopback binding 또는 방화벽으로
차단해야 합니다. LIVE/MCP/AI process authority까지 병용하는 배치는 위 effect 완결 위험도
추가로 부담합니다.

AI outbound는 경로별 계약이 다릅니다. `/api/v1/ai-settings/test`와
`/api/v1/ai-settings/models` probe는 process authority와 저장된 profile을 요구하지만,
per-request confirmation이나 inference용 `DDOSPECTOR_AI_CREDENTIAL_BINDINGS` allowlist를
사용하지 않습니다. credential reference는 선택 사항입니다. request 시 credential이 실제로 해석되는 경우에는
HTTPS 또는 literal-loopback HTTP transport 제한이 다시 적용되며, configuration write도
nonempty credential reference에 대해 같은 안전한 transport를 요구합니다. `/api/v1/ai/inference`는 별도로
exact `{profile_id, base_url, credential_env}` binding allowlist와 positive rate/concurrency 제한을
요구합니다. 이 설명은 AI settings probe와 inference 경로에 대한 것이며 CHAT-01 세션 계약을
확장하지 않습니다. LAN 옵션은 어떤 allowlist나 credential binding도 생성하지 않습니다.
runtime capability와 UI의 `LIVE execution locked`/availability 표시는 실제 process authority
설정을 반영합니다.
기존 workspace의 정적 deployment 메타데이터는 이 시작 옵션의 상태 표시가 아닙니다.

HTTP에서는 `crypto.randomUUID()`가 없어도 `crypto.getRandomValues()`로 UUID v4를
생성합니다. 프로필·대화·승인·OFFLINE 요청·증거 등록에서 같은 함수를 사용하며
`Math.random()` 같은 약한 난수로 대체하지 않습니다. UUID 생성이 가능하다고 해서
HTTP 통신이 암호화되거나 연결된 모델의 작동이 검증된 것은 아닙니다.

`crypto.subtle`이 없는 HTTP 환경에서도 시나리오·승인 텍스트·증거의 SHA-256
검증은 생략하지 않습니다. 동일한 표준 SHA-256을 로컬에서 계산하며 보안 컨텍스트에서는
기존 Web Crypto 경로를 우선 사용합니다. 외부 해시 서비스나 추가 패키지는 필요 없습니다.
