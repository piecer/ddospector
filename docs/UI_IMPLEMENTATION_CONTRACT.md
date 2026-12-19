# UI-01: control workspace contract

The default network boundary is loopback. The only supported external-development
exception is the authenticated TLS reverse-proxy topology in `DEVELOPMENT_ACCESS.md`:
Vite/API remain loopback-bound, the proxy is the sole ingress, browser Origin is
preserved, Vite upstream Host is rewritten to `127.0.0.1:5173`, HMR WebSocket is
proxied, and direct development ports remain inaccessible. This topology does not
create application authentication or remove any LIVE/approval gate.

Status: originally authorized by the user on 2026-10-09 as a UI/layout/menu-first slice and extended by later operator-authorized capability work. Preserve PLAN.md and both historical plans. Skills still grant no authority and autonomous agent execution remains unavailable. Every LIVE request, MCP connection and MCP tool call is default-closed and requires the exact process authority plus the validation/explicit-confirmation boundary below; AI inference is independently process-gated and cannot change policy, budget, measurements or verdicts.

## Product clarification

AI control includes assigning versioned Skills (instructions, procedures, prerequisites, evidence requirements, safety guidance) and MCP server usage instructions to an agent profile. A Skill is guidance, not execution authority. Runtime process authority, exact stored bindings and per-action operator confirmation remain authoritative. The UI implements Skill/MCP assignment, durable local draft configuration, deterministic context preview, actual bounded model inference, operator-confirmed MCP discovery/tool calls and operator-confirmed LIVE baseline/TEST_LOAD. It must not simulate responses, mint its own confirmation or promote a service-probe result into an overall defense verdict.

## Layout and menu

Brand: Aegis Lab / AI defense validation. Dark technical workspace, restrained mint/cyan accent, legible hierarchy, 248px collapsible left navigation, 64px topbar, responsive content, keyboard-visible focus. System font stack with Korean fallback; no runtime CDN dependency.

Topbar: breadcrumb/page title, hydrated runtime mode badge, backend connectivity, English/한국어 selector, context action. Sidebar bottom: LOCAL DEVELOPMENT, exact capability state, version. Initial loading or catalog defaults must not be presented as the hydrated runtime authority.

14 routes, grouped:
- Workspace: /overview, /campaigns, /runs, /findings, /evidence
- Lab configuration: /targets, /instruments, /mcp-servers, /profiles
- AI & governance: /agent, /skills, /approvals
- System: /audit, /settings

The exact root path / is an overview alias; genuine unknown paths remain not-found. Direct links, browser history and locale persistence retain the same behavior.

Primary workspace: current readiness and setup steps, real counts, a visible static topology of intended components clearly labelled not live telemetry, recent actual draft activity. No invented campaigns, packet counts, findings, connected equipment or passed tests.

Each menu has a distinct page, bilingual copy, useful empty/loading/error states, relevant contextual action and honest implementation-state labels. Future controls are disabled with an adjacent reason, not silent/no-op clickable buttons. Tables are keyboard-scrollable labelled regions; no clipped operational columns. 1440px, 1024px and 390px layouts are verified in a real browser.

## Technology and local serving

React + TypeScript + Vite; lucide-react icons; Vitest + Testing Library; Playwright. Python 3.12 project environment, FastAPI/Pydantic, pytest/Ruff. Dependency versions locked from package registry resolution. Parent owns root Makefile, web package/config/lockfiles, shared components and main app.

Default local processes: web 127.0.0.1:5173, API 127.0.0.1:5180. Never stop unrelated services (9001, 8000, 8090, 3000 etc were occupied). Vite proxies /api to API. External development uses only the authenticated TLS reverse proxy described above; the application itself still makes no production authentication claim.

The API stores ONLY UI drafts in an owned JSON file (default .local/ui-drafts.json, configurable AIDDOS_UI_STATE_PATH). This is not the future PostgreSQL execution store and must be clearly documented. Existing corrupt state must not be overwritten. Atomic replace + lock for this single-process development service; no multiprocess durability claim. Never persist secrets or run arbitrary commands.

## Shared TypeScript contract

Canonical shared types will be in web/src/lib/contracts.ts. All pages export named React components and accept PageProps { data: WorkspaceSnapshot; locale: 'en'|'ko'; navigate: (route: RouteId) => void; refresh: () => Promise<void> }.

LocalizedText = { en:string; ko:string }; display via text(value, locale). User-authored names/instructions retain original text in both locale slots; no fabricated translations.

WorkspaceSnapshot:
- meta: { version:string; mode:'OFFLINE'|'OPERATOR_GATED_OUTBOUND'; live_enabled:boolean; live_limit:1; storage:'local_drafts'; deployment:'loopback_development' }
- targets: Target[] { id, name, address, kind:'DUT'|'SINK', status:'draft', created_at }
- instruments: Instrument[] { id, name, role, status } (initially empty, no create in this slice)
- mcp_servers: McpServer[] { id, name, endpoint, transport:'streamable_http'|'stdio', usage_instructions, status:'draft', tools_count:0, created_at }
- profiles: TrafficProfile[] { id, name:LocalizedText, description:LocalizedText, engine:'tcpreplay'|'tcpdump'|'k6', layer:string, status:'template' }
- skills: Skill[] { id, name:LocalizedText, description:LocalizedText, instructions:LocalizedText, version:string, category:'planning'|'measurement'|'analysis', status:'template'|'draft', allowed_operations:string[], required_capabilities:string[], safety_rules:LocalizedText[] }
- agent_profile: { name:string, skill_ids:string[], mcp_server_ids:string[], autonomy:'REVIEW_ONLY', execution_enabled:false }
- campaigns: Campaign[] { id, name, objective, target_id, profile_id, status:'draft', created_at }
- runs: []; findings: []; evidence: []; approvals: []
- audit: AuditEvent[] { id, action:string, entity_id:string, created_at:string, origin:'local_operator' }
- capabilities: { draft_editing:boolean, context_preview:boolean, live_execution:boolean, test_load:boolean, deterministic_verdict:boolean, mcp_connect:boolean, mcp_tool_call:boolean, llm_inference:boolean }; outbound values are exact fail-closed process-authority projections, not readiness or per-request approval. LIVE sub-actions share the LIVE process authority but retain separate UI scope; MCP discovery and tool calls share the MCP process authority but require distinct confirmations.

Built-in catalog: three real instruction templates policy-validation, mcp-measurement, evidence-analysis; three profile templates tcpreplay-policy, tcpdump-observer, k6-http. Templates are not executed/approved assets. Do not seed fake history or connections.

## API (same-origin /api/v1)

GET /health -> {status:'ok',version:'0.1.0-ui',mode:'OFFLINE'|'OPERATOR_GATED_OUTBOUND'}
GET /workspace -> WorkspaceSnapshot, deep fresh projection
POST /targets {name,address,kind} -> 201 Target
POST /mcp-servers {name,endpoint,transport,usage_instructions} -> 201 McpServer
POST /skills {name,description,instructions,category} -> 201 Skill
PUT /agent-profile {name,skill_ids,mcp_server_ids} -> 200 AgentProfile
POST /campaigns {name,objective,target_id,profile_id} -> 201 Campaign
POST /agent/preview {goal,locale:'en'|'ko'} -> {origin:'deterministic_context_preview',execution_enabled:false,prompt:string,skill_ids:string[],mcp_server_ids:string[]}
POST /live/preflight -> validates a profile and prepares one empty owner-only LIVE state; no network
POST /live/validate -> validates the exact state/profile/gate/authority/site/policy/instrument/load/verdict bundle and returns that complete request plus the derived request plan as the bounded operator-visible confirmation summary; no network
POST /operator-confirmations/{validation_id} -> explicit operator confirm; returns a short-lived single-use token, never a self-minted approval
POST /runs -> default 409; under exact LIVE authority and a matching token executes one baseline plus at most two sequential requests to the same owned target; SERVICE_PROBE_ONLY may return a deterministic scoped result. Once confirmation is consumed, every admission/execution/settlement/cleanup exception becomes canonical LIVE_EFFECT_UNKNOWN. The browser also normalizes unrecognized failures (including 4xx) and lost or invalid receipts to that code. It is a document-lifetime hard fence for every prepare/discard/validate/confirm/execute path until deliberate application reload and reconciliation.
POST /mcp/servers/{id}/validate -> validates the exact connection decision and returns a confirmation request; no MCP request
POST /mcp/servers/{id}/connect -> after explicit confirmation performs initialize, initialized notification and tools/list; returns the bounded supported input schema for each discovered tool for operator guidance, without granting tool-call authority. Every exception after connection-token consumption is MCP_CONNECT_EFFECT_UNKNOWN; every exception after tool-token consumption is MCP_TOOL_EFFECT_UNKNOWN. Browser clients normalize unrecognized failures (including 4xx) and lost or invalid receipts to the corresponding code.
POST /mcp/servers/{id}/tools/validate -> validates one exact tool decision and arguments envelope; no MCP request
POST /mcp/servers/{id}/tools/call -> after explicit confirmation rediscovers the tool/schema and performs exactly one no-retry tools/call; incomplete post-effect response is MCP_TOOL_EFFECT_UNKNOWN. Either MCP unknown code is a document-lifetime hard fence for validation, confirmation, reconnect and tool-call actions until deliberate reload/reconciliation.

Every dispatched LIVE, MCP connection, MCP tool and AI inference lifecycle receives a unique immutable journal ID. The document-lifetime journal is append-only across repeated successful same-kind effects; the shell renders every retained receipt while kind-specific latest pointers support status controls. Pending and uncertainty fences are derived across retained entries, so a later receipt cannot erase an earlier irreversible-effect record.

Only exact codes known to precede the operation are treated as refusals. For example, `LIVE_BUSY` and `MCP_OUTBOUND_BUSY` are returned before the handler runs; they do not indicate a target effect. HTTP status alone never proves refusal. Related LIVE actions and related MCP actions each share a dispatch guard, but retain separate receipts.

Prepared-state DELETE is a separate `LIVE state retirement` lifecycle bound to the immutable state_ref/st_dev/st_ino snapshot. Manual discard, replacement cleanup, late preflight cleanup and unmount cleanup publish pending before DELETE. An unrecognized DELETE failure, transport/body/receipt loss or `LIVE_STATE_COMMIT_UNCERTAIN` becomes `RETIREMENT_UNCERTAIN`, persists outside the route and fences every LIVE action without claiming a target-side network effect.
POST /ai/inference -> default 409; under exact AI authority, a transport-canonical endpoint, positive stored rate limits and an operator allowlist binding for every exact profile/endpoint/reference tuple (including an empty reference), dispatches one Chat Completions request. The browser journals immutable profile/model/endpoint/prompt-digest intent; post-dispatch loss or invalid receipt is AI_INFER_EFFECT_UNKNOWN and no-retry.
POST /agent/execute -> 409 {code:'AGENT_EXECUTION_NOT_AVAILABLE',message:string}; no autonomous agent execution

Closed schemas extra=forbid, strings bounded (name <=120, address <=255, current-write endpoint <=512, description <=1000, objective/goal <=2000, instructions <=8000), no blank required strings, finite enums. Historical format-1/2 persisted MCP HTTP endpoints have a separate transport-canonical read-compatibility ceiling of 6144 characters; read migration does not widen new POST admission, and the next authorized mutation publishes canonical format 2. targets are draft data only; reject control characters/invalid address, accept valid IP or hostname. MCP draft: only http/https endpoint for streamable_http with no userinfo, query string or fragment; stdio endpoint is a local registered identifier (not a command) matching [a-z][a-z0-9-]{0,63}. No network call at registration or preview. Instructions stay data and never grant authority. Body <=256 KiB; unknown fields rejected. At most 100 drafts of each entity; audit bounded to 500 most recent. The API also returns meta.audit_retention {limit, retained, total_recorded, dropped}; the shared UI type lists its consumed metadata subset. Lists themselves have hard admission caps rather than claimed pagination this slice.

Historical MCP endpoint projections are read-only. Effect admission reopens the state once through a bounded, non-following regular-file descriptor and validates/returns the server from that same parsed image. A source endpoint that required historical normalization, including literal or encoded dot segments, cannot be validated, confirmed or executed until an authorized mutation persists a current canonical value.

All mutations require application/json and reject untrusted Origin. The defaults allow exact loopback development origins on ports 5173 and test 5175 and API 5180/5182; the documented exception may add one exact external HTTPS browser Origin/Host while services remain loopback-bound behind the authenticated proxy. No CORS wildcard. Dev defaults must not present production-ready auth. Errors are stable and sanitized, not paths/exception text. Same-origin browser fetch must surface non-2xx errors. Read-only GET must never initialize fake execution state.

## UI primitives (parent-owned)

web/src/components/ui.tsx exports:
- PageHeader({eyebrow?,title,description?,actions?})
- Panel({title?,description?,actions?,children,className?})
- Badge({tone?:'neutral'|'success'|'warning'|'danger'|'info',children})
- EmptyState({icon?:ReactNode,title,description,action?:ReactNode})
- Button({variant?:'primary'|'secondary'|'ghost'|'danger',...native button props})
- Field({label,hint?,children})
- Notice({tone?:'info'|'warning'|'danger'|'success',children})
- Dialog({open,title,onClose,children,recoveryOnly?}) native dialog/focus restore/escape; recoveryOnly is restricted to already-committed read-only recovery
- DataTable({label,children}) labelled keyboard-scrollable wrapper around caller-supplied table

Utilities: web/src/lib/i18n.ts exports text(value,locale), choose(locale,en,ko), formatDate(value,locale).

Loading or stale workspace snapshots disable page mutations. After a committed target/MCP save, only its read-only retry/dismissal dialog may escape that disabled fieldset. Failed GET recovery never repeats the POST. The original dialog invoker survives the recovery portal transition; successful readback restores focus to it when available. Dismissal consumes that focus obligation, so later settlement cannot steal focus from newer work. Unsaved and sibling dialogs retain the mutation boundary.
web/src/lib/api.ts exports api.getWorkspace(), createTarget(input), createMcpServer(input), validateMcpConnection(serverId,decision), connectMcpServer(serverId,input), validateMcpToolCall(serverId,decision), callMcpTool(serverId,decision,token), confirmOperatorAction(validationId,confirmedBy), createSkill(input), saveAgentProfile(input), createCampaign(input), previewContext(input). LIVE uses its dedicated strict client/parser. All methods return typed promises, bind peer responses to the confirmed endpoint/tool/request and throw a sanitized Error. Do not add new global dependencies without parent agreement.

CSS shared classes: .page-stack, .grid-two, .grid-three, .metric-grid, .metric-card, .metric-value, .muted, .mono, .button-row, .form-stack, .form-grid, .section-label, .table, .table-actions, .text-link, .detail-list, .item-card, .chips, .split-layout. Page-specific CSS files allowed only in owned directories and imported by those pages. Use var(--bg), --panel, --panel-raised, --border, --text, --muted, --accent, --danger, --warning.

## Parallel ownership

No authorized Git commits and no HEAD yet: parent creates isolated owned source copies from one exact manifest, not shared-checkout child edits. Child dirs contain contract/shared scaffold + own node_modules link and local Vite cacheDir. Never edit the active repository from a child.

A backend owner: src/aiddos/**, tests/api/**, pyproject.toml, uv.lock, .python-version. Own tests and real API/store; no frontend/Makefile edits.
B operations owner: web/src/pages/operations/** and web/src/pages/operations/operations.test.tsx. Exports CampaignsPage, RunsPage, FindingsPage, EvidencePage, ApprovalsPage, AuditPage. Campaign draft creation functional; other execution data honestly empty.
C lab owner: web/src/pages/lab/** and its tests. Exports TargetsPage, InstrumentsPage, McpServersPage, ProfilesPage, SettingsPage. Target/MCP draft creation is functional; MCP connect and one-shot tool call require separate operator confirmations; profiles template detail remains functional.
D AI owner: web/src/pages/ai/** and its tests. Exports AgentPage, SkillsPage. Create/inspect Skill, assign Skills/MCP, save profile, preview compiled instructions and request actual bounded inference through the real API; no simulated LLM reply and no autonomous execution.
Parent: shared types/api/primitives/styles, App/sidebar/navigation/Overview, configs/Makefile/docs, integration, browser E2E and final review.

The original parallel implementation children used strict behavior RED before GREEN, made no Git mutations or external device calls, and returned changed-path manifests, source hashes, tests and limitations. Current outbound acceptance is governed by the runtime routes and explicit action boundaries above, not by that historical integration restriction.

## Acceptance of UI-01

All 15 routes reachable; coherent responsive layout; complete en/ko controls and warnings; direct deep links/back behavior; working draft creation/persistence; working Skill and MCP assignment/context preview; actual API outage/error display with retry. Outbound capabilities are default-closed. With exact process authority, LIVE exposes only independently validated and operator-confirmed baseline/TEST_LOAD plus a deterministic `SERVICE_PROBE_ONLY` result bound to actual load measurements; MCP exposes separately confirmed discovery and one no-retry scoped tool call; AI exposes one bounded actual model response. Real-browser tests cover the active routes. No autonomous agent execution, AI-authored approval or overall automatic defense verdict is claimed.
