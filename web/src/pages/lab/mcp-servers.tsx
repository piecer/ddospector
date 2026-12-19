import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { ArrowRight, Network, Plus, Unplug } from "lucide-react";
import {
  Badge,
  Button,
  DataTable,
  Dialog,
  EmptyState,
  Field,
  Notice,
  PageHeader,
  Panel,
} from "../../components/ui";
import { api } from "../../lib/api";
import type {
  McpConnectDecision,
  McpConnectResult,
  McpToolCallDecision,
  McpToolCallResult,
  McpServerInput,
  OperatorValidation,
  PageProps,
} from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import { effectJournal } from "../../lib/effect-journal";
import { buildMcpConnectDecision, mcpConnectionIssues } from "./mcp-guided";
import { useDraft } from "./use-draft";
import { validEndpoint, validName } from "./validation";

const emptyDraft: McpServerInput = {
  name: "",
  endpoint: "",
  transport: "streamable_http",
  usage_instructions: "",
};

function textBlocks(result: Record<string, unknown>): string[] {
  if (!Array.isArray(result.content)) return [];
  return result.content.flatMap((block) =>
    typeof block === "object" && block !== null && !Array.isArray(block) &&
    block.type === "text" && typeof block.text === "string"
      ? [block.text]
      : []);
}

function structuredRows(result: Record<string, unknown>): [string, string][] {
  const content = result.structuredContent;
  if (typeof content !== "object" || content === null || Array.isArray(content)) return [];
  return Object.entries(content).map(([key, value]) => {
    if (value === null) return [key, "null"];
    if (Array.isArray(value)) return [key, `${value.length} items`];
    if (typeof value === "object") return [key, `${Object.keys(value).length} fields`];
    return [key, String(value)];
  });
}

export function McpServersPage({ data, locale, navigate, refresh }: PageProps) {
  const c = (en: string, ko: string) => choose(locale, en, ko);
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = data.mcp_servers.find((server) => server.id === selectedId);
  const [connectId, setConnectId] = useState("");
  const [decisionMode, setDecisionMode] = useState<"guided" | "raw">("guided");
  const [decisionText, setDecisionText] = useState("");
  const [operatorName, setOperatorName] = useState("operator");
  const [connectValidation, setConnectValidation] = useState<OperatorValidation | null>(null);
  const [validatedDecision, setValidatedDecision] = useState<McpConnectDecision | null>(null);
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectError, setConnectError] = useState<string | null>(null);
  const effects = useSyncExternalStore(effectJournal.subscribe, effectJournal.getSnapshot);
  const effectPending = effects["mcp-connect"]?.status === "pending" ||
    effects["mcp-tool"]?.status === "pending";
  const effectUncertain = effects["mcp-connect"]?.error?.startsWith("MCP_CONNECT_EFFECT_UNKNOWN") ||
    effects["mcp-tool"]?.error?.startsWith("MCP_TOOL_EFFECT_UNKNOWN");
  const effectBlocked = effectPending || effectUncertain;
  const [connectResult, setConnectResult] = useState<McpConnectResult | null>(null);
  const connectGenerationRef = useRef(0);
  const [toolName, setToolName] = useState("");
  const [toolArguments, setToolArguments] = useState("{}");
  const [toolValidation, setToolValidation] = useState<OperatorValidation | null>(null);
  const [validatedToolDecision, setValidatedToolDecision] = useState<McpToolCallDecision | null>(null);
  const [toolResult, setToolResult] = useState<McpToolCallResult | null>(null);
  const toolGenerationRef = useRef(0);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      connectGenerationRef.current += 1;
      toolGenerationRef.current += 1;
    };
  }, []);
  const [draft, setDraft] = useState<McpServerInput>(emptyDraft);
  const [invalid, setInvalid] = useState<
    "name" | "endpoint" | "instructions" | null
  >(null);
  const atLimit = data.mcp_servers.length >= 100;
  const mutation = useDraft(refresh, () => {
    setOpen(false);
    setDraft(emptyDraft);
    setInvalid(null);
  });
  const fieldsDisabled = mutation.busy || mutation.saved;
  const endpointLabel =
    draft.transport === "stdio"
      ? c("Registered server ID", "등록된 서버 ID")
      : c("HTTP(S) endpoint", "HTTP(S) 엔드포인트");
  const validationMessage =
    invalid === "name"
      ? c(
          "Name must contain 1–120 characters, without control characters.",
          "이름은 제어 문자 없이 1~120자로 입력하세요.",
        )
      : invalid === "instructions"
        ? c(
            "Usage instructions must contain 1–8,000 characters.",
            "사용 지침은 1~8,000자로 입력하세요.",
          )
        : draft.transport === "stdio"
          ? c(
              "Use 1–64 lowercase letters, digits, or hyphens; start with a letter.",
              "소문자로 시작하는 1~64자의 소문자, 숫자, 하이픈만 사용하세요.",
            )
          : c(
              "Enter an HTTP(S) URL up to 512 characters, without userinfo, spaces, query strings, or a fragment.",
              "사용자 정보, 공백, 쿼리 문자열, 프래그먼트가 없는 HTTP(S) URL을 최대 512자로 입력하세요.",
            );
  async function save(event: FormEvent) {
    event.preventDefault();
    if (mutation.busy) return;
    if (!mutation.saved) {
      const issue = !validName(draft.name)
        ? "name"
        : !validEndpoint(draft.endpoint, draft.transport)
          ? "endpoint"
          : !draft.usage_instructions.trim() ||
              draft.usage_instructions.length > 8000
            ? "instructions"
            : null;
      setInvalid(issue);
      if (issue || atLimit) return;
    }
    await mutation.submit(() =>
      api.createMcpServer({ ...draft, name: draft.name.trim() }),
    );
  }
  function invalidateConnection() {
    connectGenerationRef.current += 1;
    setConnectValidation(null);
    setValidatedDecision(null);
    setConnectResult(null);
    setConnectError(null);
    invalidateToolFlow(true);
  }
  function invalidateToolFlow(clearSelection = false) {
    toolGenerationRef.current += 1;
    if (clearSelection) {
      setToolName("");
      setToolArguments("{}");
    }
    setToolValidation(null);
    setValidatedToolDecision(null);
    setToolResult(null);
    setConnectError(null);
  }
  async function validateConnection() {
    if (connectBusy || effectBlocked || !data.capabilities.mcp_connect || !connectId) return;
    let decision: McpConnectDecision;
    try {
      if (decisionMode === "guided") {
        const server = data.mcp_servers.find((item) => item.id === connectId);
        if (!server) throw new Error();
        decision = buildMcpConnectDecision(server, operatorName, Date.now());
      } else {
        const parsed: unknown = JSON.parse(decisionText);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
          throw new Error();
        decision = parsed as McpConnectDecision;
      }
    } catch {
      setConnectError(
        c(
          "Enter one valid JSON connection decision document.",
          "올바른 JSON 연결 결정 문서를 입력하세요.",
        ),
      );
      return;
    }
    setConnectBusy(true);
    setConnectError(null);
    setConnectResult(null);
    const generation = connectGenerationRef.current;
    try {
      const validation = await api.validateMcpConnection(connectId, decision);
      if (!mountedRef.current || connectGenerationRef.current !== generation) return;
      setValidatedDecision(decision);
      setConnectValidation(validation);
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : c("Connection failed.", "연결 실패."));
    } finally {
      setConnectBusy(false);
    }
  }

  const connectionIssues = mcpConnectionIssues(
    data.mcp_servers.find((item) => item.id === connectId),
    operatorName,
  );
  const selectedTool = connectResult?.tools.find((item) => item.name === toolName);

  async function confirmConnection() {
    if (connectBusy || effectBlocked || !connectValidation || !validatedDecision || !operatorName.trim()) return;
    const generation = connectGenerationRef.current;
    const validation = connectValidation;
    const decision = validatedDecision;
    const confirmedBy = operatorName.trim();
    setConnectBusy(true);
    setConnectError(null);
    // Confirmation consumes this validation even if its reply is lost.
    setConnectValidation(null);
    try {
      const receipt = await api.confirmOperatorAction(
        validation.validation_id,
        confirmedBy,
      );
      if (!mountedRef.current || connectGenerationRef.current !== generation) return;
      if (receipt.kind !== "MCP_CONNECT" || receipt.confirmed_by !== confirmedBy)
        throw new Error("Invalid MCP confirmation response.");
      const result = await effectJournal.dispatch(
        "mcp-connect",
        {
          kind: "MCP_CONNECT",
          confirmed_by: confirmedBy,
          generation,
          confirmation_expires_unix_ms: receipt.expires_unix_ms,
          decision,
        },
        () => api.connectMcpServer(decision.server_id, {
          server_id: decision.server_id,
          decision,
          confirmation_token: receipt.confirmation_token,
        }),
      );
      if (mountedRef.current) setConnectResult(result);
    } catch (error) {
      if (mountedRef.current)
        setConnectError(error instanceof Error ? error.message : c("Connection failed.", "연결 실패."));
    } finally {
      if (mountedRef.current) setConnectBusy(false);
    }
  }

  async function validateToolCall() {
    if (connectBusy || effectBlocked || !connectResult || !toolName || !operatorName.trim()) return;
    setConnectBusy(true);
    setConnectError(null);
    setToolResult(null);
    const generation = toolGenerationRef.current;
    try {
      const parsed: unknown = JSON.parse(toolArguments);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      const server = data.mcp_servers.find((item) => item.id === connectId);
      if (!server) throw new Error();
      const decision: McpToolCallDecision = {
        schema_version: 1,
        kind: "MCP_TOOL_CALL",
        server_id: connectId,
        endpoint: server.endpoint,
        tool_name: toolName,
        arguments: parsed as Record<string, unknown>,
        confirmed_by: operatorName.trim(),
        confirmed_unix_ms: Date.now(),
      };
      const validation = await api.validateMcpToolCall(connectId, decision);
      if (!mountedRef.current || toolGenerationRef.current !== generation) return;
      setValidatedToolDecision(decision);
      setToolValidation(validation);
    } catch (error) {
      setConnectError(error instanceof Error ? error.message : "MCP_TOOL_CALL_INVALID");
    } finally {
      setConnectBusy(false);
    }
  }

  async function confirmToolCall() {
    if (connectBusy || effectBlocked || !toolValidation || !validatedToolDecision) return;
    const generation = toolGenerationRef.current;
    const validation = toolValidation;
    const decision = validatedToolDecision;
    const confirmedBy = operatorName.trim();
    setConnectBusy(true);
    setConnectError(null);
    // Confirmation consumes this validation even if its reply is lost.
    setToolValidation(null);
    try {
      const receipt = await api.confirmOperatorAction(
        validation.validation_id,
        confirmedBy,
      );
      if (!mountedRef.current || toolGenerationRef.current !== generation) return;
      if (receipt.kind !== "MCP_TOOL_CALL" || receipt.confirmed_by !== confirmedBy)
        throw new Error("Invalid MCP tool confirmation response.");
      const result = await effectJournal.dispatch(
        "mcp-tool",
        {
          kind: "MCP_TOOL_CALL",
          confirmed_by: confirmedBy,
          generation,
          confirmation_expires_unix_ms: receipt.expires_unix_ms,
          decision,
        },
        () => api.callMcpTool(
          decision.server_id,
          decision,
          receipt.confirmation_token,
        ),
      );
      if (mountedRef.current) setToolResult(result);
    } catch (error) {
      if (mountedRef.current)
        setConnectError(error instanceof Error ? error.message : "MCP_TOOL_CALL_FAILED");
    } finally {
      if (mountedRef.current) setConnectBusy(false);
    }
  }
  return (
    <div className="page-stack lab-page">
      <PageHeader
        eyebrow={c("Lab configuration", "실험실 구성")}
        title={c("MCP servers", "MCP 서버")}
        description={c(
          "Prepare server metadata and the instructions an AI agent should receive. Nothing connects automatically.",
          "서버 메타데이터와 AI 에이전트에 전달할 사용 지침을 준비합니다. 자동 연결은 수행하지 않습니다.",
        )}
        actions={
          <Button
            variant="primary"
            disabled={atLimit || mutation.busy}
            onClick={() => setOpen(true)}
          >
            <Plus size={16} aria-hidden="true" />
            {c("Add MCP server", "MCP 서버 추가")}
          </Button>
        }
      />
      {atLimit && (
        <Notice tone="warning">
          {c(
            "MCP server limit reached (100 drafts).",
            "MCP 서버 한도에 도달했습니다(초안 100개).",
          )}
        </Notice>
      )}
      <Notice tone={data.capabilities.mcp_connect ? "warning" : undefined}>
        {data.capabilities.mcp_connect
          ? c(
              "Operator-gated connection and tool calls are available through validate → review → confirm. Registration alone performs no request.",
              "검증 → 검토 → 확인 절차로 운영자 게이트 연결과 도구 호출을 사용할 수 있습니다. 등록만으로는 요청하지 않습니다.",
            )
          : c(
              "Saved endpoints are draft data only. No handshake, tool discovery, command execution, or endpoint request is performed.",
              "저장된 엔드포인트는 초안 데이터일 뿐입니다. 핸드셰이크, 도구 검색, 명령 실행, 엔드포인트 요청은 수행하지 않습니다.",
            )}
      </Notice>
      {effectUncertain && (
        <Notice tone="danger">
          {c(
            "An MCP connection or tool outcome is uncertain. Do not validate, confirm, reconnect or call another tool; reconcile the peer/device and reload deliberately.",
            "MCP 연결 또는 도구 결과를 확인할 수 없습니다. 검증·확인·재연결·추가 도구 호출을 하지 말고 피어/장비를 대조한 뒤 명시적으로 다시 불러오세요.",
          )}
        </Notice>
      )}
      <Panel
        title={c("Server registry drafts", "서버 등록 초안")}
        actions={
          <Badge>
            {data.mcp_servers.length} {c("drafts", "개 초안")}
          </Badge>
        }
      >
        {data.mcp_servers.length === 0 ? (
          <EmptyState
            icon={<Network size={28} />}
            title={c(
              "No MCP server drafts yet",
              "등록된 MCP 서버 초안이 없습니다",
            )}
            description={c(
              "Save a server reference and usage guidance, then assign it to an agent profile.",
              "서버 참조와 사용 지침을 저장한 뒤 에이전트 프로파일에 할당하세요.",
            )}
          />
        ) : (
          <DataTable label={c("MCP server drafts", "MCP 서버 초안")}>
            <table className="table">
              <thead>
                <tr>
                  <th>{c("Server", "서버")}</th>
                  <th>{c("Endpoint", "엔드포인트")}</th>
                  <th>{c("Transport", "전송 방식")}</th>
                  <th>{c("Status", "상태")}</th>
                  <th>{c("Instructions", "사용 지침")}</th>
                </tr>
              </thead>
              <tbody>
                {data.mcp_servers.map((server) => (
                  <tr key={server.id}>
                    <td>{server.name}</td>
                    <td className="mono">{server.endpoint}</td>
                    <td>
                      {server.transport === "stdio"
                        ? c("Standard I/O", "표준 입출력")
                        : c("Streamable HTTP", "스트리밍 HTTP")}
                    </td>
                    <td>
                      <Badge tone="warning">
                        {c("Draft · not connected", "초안 · 연결 안 됨")}
                      </Badge>
                    </td>
                    <td>
                      <Button
                        variant="ghost"
                        aria-label={
                          c("View instructions: ", "사용 지침 보기: ") +
                          server.name
                        }
                        onClick={() => setSelectedId(server.id)}
                      >
                        {c("View instructions", "사용 지침 보기")}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </DataTable>
        )}
      </Panel>
      <div className="grid-two">
        <Panel title={c("Connection boundary", "연결 제한")}>
          {data.capabilities.mcp_connect ? (
            <div className="form-stack">
              <p className="muted">
                {c(
                  "Validate first. The server shows the exact endpoint and request scope, then asks for explicit operator confirmation before any MCP network request.",
                  "먼저 검증하세요. 서버가 정확한 엔드포인트와 요청 범위를 표시한 뒤 MCP 네트워크 요청 전에 운영자 확인을 요청합니다.",
                )}
              </p>
              <Field label={c("Server to connect", "연결할 서버")}>
                <select disabled={connectBusy || effectBlocked} value={connectId} onChange={(event) => {
                  invalidateConnection();
                  setConnectId(event.target.value);
                }}>
                  <option value="">{c("Not selected", "선택 안 됨")}</option>
                  {data.mcp_servers
                    .filter((server) => server.transport === "streamable_http")
                    .map((server) => (
                      <option key={server.id} value={server.id}>
                        {server.name}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label={c("Operator name", "운영자 이름")}>
                <input
                  disabled={connectBusy || effectBlocked}
                  value={operatorName}
                  onChange={(event) => {
                    invalidateConnection();
                    setOperatorName(event.target.value);
                  }}
                />
              </Field>
              <div className="live-mode-switch" role="group" aria-label={c("Decision input mode", "결정 입력 모드")}>
                <Button variant={decisionMode === "guided" ? "primary" : "secondary"}
                  disabled={connectBusy || effectBlocked || !!connectValidation}
                  onClick={() => {
                    invalidateConnection();
                    setDecisionMode("guided");
                  }}>
                  {c("Guided decision", "안내식 결정")}
                </Button>
                <Button variant={decisionMode === "raw" ? "primary" : "secondary"}
                  disabled={connectBusy || effectBlocked || !!connectValidation}
                  onClick={() => {
                    invalidateConnection();
                    setDecisionMode("raw");
                  }}>
                  {c("Raw JSON", "원본 JSON")}
                </Button>
              </div>
              {decisionMode === "guided" ? (
                <Notice>
                  {connectId ? (
                    <>
                      <strong>{c("Decision generated from the selected draft", "선택한 초안에서 결정 생성")}</strong>
                      <dl className="detail-list">
                        <dt>{c("Endpoint", "엔드포인트")}</dt>
                        <dd className="mono">{data.mcp_servers.find((item) => item.id === connectId)?.endpoint}</dd>
                        <dt>{c("Scope", "범위")}</dt>
                        <dd>{c("Handshake and tool discovery only · 3 requests", "핸드셰이크 및 도구 검색만 · 3개 요청")}</dd>
                      </dl>
                      <small>{c(
                        "Validation is network-free. The exact decision is shown again before confirmation.",
                        "검증은 네트워크를 사용하지 않습니다. 확인 전에 정확한 결정을 다시 표시합니다.",
                      )}</small>
                    </>
                  ) : c("Select one HTTP MCP server to continue.", "계속하려면 HTTP MCP 서버를 선택하세요.")}
                </Notice>
              ) : (
                <Field label={c("Operator decision document", "운영자 결정 문서")}>
                  <textarea
                    rows={7}
                    spellCheck={false}
                    disabled={connectBusy || effectBlocked}
                    value={decisionText}
                    onChange={(event) => {
                      invalidateConnection();
                      setDecisionText(event.target.value);
                    }}
                  />
                </Field>
              )}
              {connectValidation && (
                <Notice tone="warning">
                  <strong>{c("Validation passed · confirmation required", "검증 통과 · 확인 필요")}</strong>
                  <dl className="detail-list live-review-grid">
                    <dt>{c("Endpoint", "엔드포인트")}</dt>
                    <dd className="mono">{String(connectValidation.summary.endpoint ?? "")}</dd>
                    <dt>{c("Scope", "범위")}</dt>
                    <dd>{c("Handshake and tool discovery only", "핸드셰이크 및 도구 검색만")}</dd>
                    <dt>{c("Requests", "요청 수")}</dt>
                    <dd>{String(connectValidation.summary.requests_planned ?? "")}</dd>
                  </dl>
                  <details>
                    <summary>{c("Advanced · exact decision summary", "고급 · 정확한 결정 요약")}</summary>
                    <pre className="mono">{JSON.stringify(connectValidation.summary, null, 2)}</pre>
                  </details>
                </Notice>
              )}
              {connectError && <Notice tone="danger">{connectError}</Notice>}
              {connectResult && (
                <div role="status" className="form-stack">
                  <strong>
                    {c("Connected to ", "연결됨: ") + connectResult.server_info.name}
                  </strong>
                  <span className="muted">
                    {connectResult.source} · {connectResult.requests_made} requests · {c(
                      "tool calls require separate confirmation",
                      "도구 호출은 별도 확인 필요",
                    )}
                  </span>
                  <ul>
                    {connectResult.tool_names.map((name) => (
                      <li key={name} className="mono">{name}</li>
                    ))}
                  </ul>
                  <Field label={c("Tool", "도구")}>
                    <select disabled={connectBusy || effectBlocked} value={toolName} onChange={(event) => {
                      invalidateToolFlow();
                      setToolName(event.target.value);
                    }}>
                      <option value="">{c("Not selected", "선택 안 됨")}</option>
                      {connectResult.tool_names.map((name) => (
                        <option key={name} value={name}>{name}</option>
                      ))}
                    </select>
                  </Field>
                  {selectedTool && (
                    <Notice>
                      <strong>{c("Advertised input contract", "서버가 광고한 입력 계약")}</strong>
                      <p>{c(
                        "Use the required fields and types below. The server rediscovers and validates this schema again before any tool effect.",
                        "아래 필수 필드와 타입을 사용하세요. 실제 도구 효과 전에 서버가 스키마를 다시 검색하고 검증합니다.",
                      )}</p>
                      <pre className="mono">{JSON.stringify(selectedTool.input_schema, null, 2)}</pre>
                    </Notice>
                  )}
                  <Field label={c("Tool arguments JSON", "도구 인자 JSON")}>
                    <textarea disabled={connectBusy || effectBlocked} rows={5} value={toolArguments} onChange={(event) => {
                      invalidateToolFlow();
                      setToolArguments(event.target.value);
                    }} />
                  </Field>
                  {toolValidation && (
                    <Notice tone="warning">
                      <strong>{c("Tool call validated · confirmation required", "도구 호출 검증 완료 · 확인 필요")}</strong>
                      <pre className="mono">{JSON.stringify(toolValidation.summary, null, 2)}</pre>
                    </Notice>
                  )}
                  {toolResult && (
                    <Notice tone="success">
                      <div
                        className="mcp-result"
                        role="group"
                        aria-label={c("Actual tool result", "실제 도구 결과")}
                      >
                      <strong>{c("Actual tool result", "실제 도구 결과")}</strong>
                        <dl className="mcp-result-grid">
                          <div><dt>{c("Status", "상태")}</dt><dd>{toolResult.status}</dd></div>
                          <div><dt>{c("Endpoint", "엔드포인트")}</dt><dd className="mono">{toolResult.endpoint}</dd></div>
                          <div><dt>{c("Tool", "도구")}</dt><dd className="mono">{toolResult.tool_name}</dd></div>
                          <div><dt>{c("Requests", "요청 수")}</dt><dd>{toolResult.requests_made}</dd></div>
                        </dl>
                        {textBlocks(toolResult.result).length > 0 && (
                          <section className="mcp-result-section">
                            <h3>{c("Text content", "텍스트 내용")}</h3>
                            {textBlocks(toolResult.result).map((text, index) => (
                              <p className="mono" key={index}>{text}</p>
                            ))}
                          </section>
                        )}
                        {structuredRows(toolResult.result).length > 0 && (
                          <section className="mcp-result-section">
                            <h3>{c("Structured content", "구조화 내용")}</h3>
                            <dl className="mcp-structured-list">
                              {structuredRows(toolResult.result).map(([key, value]) => (
                                <div key={key}><dt className="mono">{key}</dt><dd>{value}</dd></div>
                              ))}
                            </dl>
                          </section>
                        )}
                        <details className="mcp-result-raw">
                          <summary>{c("Complete tool result (JSON)", "전체 도구 결과 (JSON)")}</summary>
                          <pre className="mono">{JSON.stringify(toolResult.result, null, 2)}</pre>
                        </details>
                      </div>
                    </Notice>
                  )}
                  <Button disabled={connectBusy || effectBlocked || !toolName || !!toolValidation} onClick={() => void validateToolCall()}>
                    {c("Validate tool call", "도구 호출 검증")}
                  </Button>
                  <Button variant="primary" disabled={connectBusy || effectBlocked || !toolValidation} onClick={() => void confirmToolCall()}>
                    {c("Confirm and call tool", "확인 후 도구 호출")}
                  </Button>
                </div>
              )}
              <Button
                disabled={connectBusy || effectBlocked || connectionIssues.length > 0 ||
                  (decisionMode === "raw" && !decisionText) || !!connectValidation}
                onClick={() => void validateConnection()}
              >
                <Unplug size={16} aria-hidden="true" />
                {connectBusy ? c("Validating…", "검증 중…") : c("Validate connection", "연결 검증")}
              </Button>
              <Button
                variant="primary"
                disabled={connectBusy || effectBlocked || !connectValidation || !operatorName.trim()}
                onClick={() => void confirmConnection()}
              >
                {connectBusy ? c("Connecting…", "연결 중…") : c("Confirm and connect", "확인 후 연결")}
              </Button>
            </div>
          ) : (
            <>
              <p id="mcp-connect-reason" className="muted">
                {c(
                  "MCP connections are unavailable in this local draft workspace.",
                  "이 로컬 초안 워크스페이스에서는 MCP 연결을 사용할 수 없습니다.",
                )}
              </p>
              <Button disabled aria-describedby="mcp-connect-reason">
                <Unplug size={16} aria-hidden="true" />
                {c("Connect", "연결")}
              </Button>
            </>
          )}
        </Panel>
        <Panel
          title={c(
            "Give the agent useful context",
            "에이전트에 필요한 맥락 제공",
          )}
        >
          <p className="muted">
            {c(
              "Describe intended use, prerequisites, permitted scope, and required evidence. Assign saved drafts in the Agent workspace.",
              "사용 목적, 사전 조건, 허용 범위, 필요한 증거를 작성하세요. 저장한 초안은 AI 에이전트 화면에서 할당할 수 있습니다.",
            )}
          </p>
          <Button onClick={() => navigate("agent")}>
            {c("Open Agent workspace", "AI 에이전트 열기")}
            <ArrowRight size={16} aria-hidden="true" />
          </Button>
        </Panel>
      </div>
      <Dialog
        open={open}
        recoveryOnly={mutation.saved}
        title={c("Add MCP server draft", "MCP 서버 초안 추가")}
        onClose={() => setOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={save}
          noValidate
          aria-busy={mutation.busy}
        >
          <p className="muted">
            {c(
              "All fields are required. Never store credentials, access tokens, or other secrets in a draft.",
              "모든 항목은 필수입니다. 초안에 인증 정보, 액세스 토큰, 기타 비밀 정보를 저장하지 마세요.",
            )}
          </p>
          {invalid && (
            <Notice tone="danger">
              <span id="mcp-validation">{validationMessage}</span>
            </Notice>
          )}
          {mutation.error && (
            <Notice tone="danger">
              {mutation.error === "save"
                ? c(
                    "Could not save the draft. Check the local API and retry; your inputs are preserved.",
                    "초안을 저장하지 못했습니다. 로컬 API를 확인하고 다시 시도하세요. 입력 내용은 유지됩니다.",
                  )
                : c(
                    "Draft saved, but the workspace could not refresh. Retry refresh without creating another draft.",
                    "초안은 저장되었지만 워크스페이스를 새로 고치지 못했습니다. 초안을 다시 만들지 않고 새로 고침만 재시도하세요.",
                  )}
            </Notice>
          )}
          <Field label={c("Name", "이름")}>
            <input
              required
              maxLength={120}
              disabled={fieldsDisabled}
              aria-invalid={invalid === "name"}
              aria-describedby={
                invalid === "name" ? "mcp-validation" : undefined
              }
              value={draft.name}
              onChange={(event) =>
                setDraft({ ...draft, name: event.target.value })
              }
            />
          </Field>
          <Field label={c("Transport", "전송 방식")}>
            <select
              disabled={fieldsDisabled}
              value={draft.transport}
              onChange={(event) => {
                setDraft({
                  ...draft,
                  transport: event.target.value as McpServerInput["transport"],
                  endpoint: "",
                });
                setInvalid(null);
              }}
            >
              <option value="streamable_http">
                {c("Streamable HTTP", "스트리밍 HTTP")}
              </option>
              <option value="stdio">
                {c("Standard I/O (registry ID)", "표준 입출력(등록 ID)")}
              </option>
            </select>
          </Field>
          <Field label={endpointLabel}>
            <input
              required
              maxLength={draft.transport === "stdio" ? 64 : 512}
              disabled={fieldsDisabled}
              spellCheck={false}
              autoCapitalize="none"
              aria-invalid={invalid === "endpoint"}
              aria-describedby={
                invalid === "endpoint"
                  ? "mcp-endpoint-hint mcp-validation"
                  : "mcp-endpoint-hint"
              }
              value={draft.endpoint}
              onChange={(event) =>
                setDraft({ ...draft, endpoint: event.target.value })
              }
            />
          </Field>
          <p className="muted" id="mcp-endpoint-hint">
            {draft.transport === "stdio"
              ? c(
                  "Use a registered identifier, not an executable path or shell command.",
                  "실행 파일 경로나 셸 명령이 아닌 등록된 식별자를 사용하세요.",
                )
              : c(
                  "HTTP or HTTPS only, up to 512 characters. No userinfo or fragment. Saving does not contact this URL.",
                  "HTTP 또는 HTTPS만 허용하며 최대 512자입니다. 사용자 정보와 프래그먼트는 제외하세요. 저장 시 이 URL에 접속하지 않습니다.",
                )}
          </p>
          <Field label={c("AI usage instructions", "AI 사용 지침")}>
            <textarea
              rows={6}
              required
              maxLength={8000}
              disabled={fieldsDisabled}
              aria-invalid={invalid === "instructions"}
              aria-describedby={
                invalid === "instructions"
                  ? "mcp-instructions-hint mcp-validation"
                  : "mcp-instructions-hint"
              }
              value={draft.usage_instructions}
              onChange={(event) =>
                setDraft({ ...draft, usage_instructions: event.target.value })
              }
            />
          </Field>
          <p className="muted" id="mcp-instructions-hint">
            {c(
              "Up to 8,000 characters. Explain when to use this server, prerequisites, restrictions, and evidence to collect.",
              "최대 8,000자입니다. 서버 사용 시점, 사전 조건, 제한 사항, 수집할 증거를 설명하세요.",
            )}
          </p>
          <Notice>
            {c(
              "Instructions are context, not execution authority.",
              "사용 지침은 맥락 정보이며 실행 권한이 아닙니다.",
            )}
          </Notice>
          <div className="button-row">
            <Button onClick={() => setOpen(false)}>{c("Close", "닫기")}</Button>
            <Button
              type="submit"
              variant="primary"
              disabled={mutation.busy || (atLimit && !mutation.saved)}
            >
              {mutation.busy
                ? c("Saving…", "저장 중…")
                : mutation.saved
                  ? c("Retry refresh", "새로 고침 재시도")
                  : c("Save draft", "초안 저장")}
            </Button>
          </div>
        </form>
      </Dialog>
      <Dialog
        open={Boolean(selected)}
        title={selected?.name ?? c("MCP server details", "MCP 서버 상세")}
        onClose={() => setSelectedId(null)}
      >
        {selected && (
          <div className="form-stack">
            <Badge tone="warning">
              {c("Draft · not connected", "초안 · 연결 안 됨")}
            </Badge>
            <dl className="detail-list">
              <div>
                <dt>{c("Endpoint", "엔드포인트")}</dt>
                <dd className="mono">{selected.endpoint}</dd>
              </div>
              <div>
                <dt>{c("Discovered tools", "검색된 도구")}</dt>
                <dd>
                  {selected.tools_count} ·{" "}
                  {c("Discovery has not run", "도구 검색 미수행")}
                </dd>
              </div>
            </dl>
            <h3>{c("AI usage instructions", "AI 사용 지침")}</h3>
            <p className="lab-instructions">{selected.usage_instructions}</p>
            <Notice>
              {c(
                "Instructions are context, not execution authority.",
                "사용 지침은 맥락 정보이며 실행 권한이 아닙니다.",
              )}
            </Notice>
            <Button
              onClick={() => {
                setSelectedId(null);
                navigate("agent");
              }}
            >
              {c("Assign in Agent workspace", "AI 에이전트에서 할당")}
            </Button>
          </div>
        )}
      </Dialog>
    </div>
  );
}
