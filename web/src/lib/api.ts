import {
  parseMcpConnectResult,
  parseMcpConnectValidation,
  parseMcpToolValidation,
  parseMcpToolCallResult,
} from "../pages/lab/mcp-wire";
import { MCP_CONNECT_REFUSALS, MCP_TOOL_REFUSALS } from "./effect-refusals";
import { parseOperatorConfirmation } from "./operator-wire";
import type {
  WorkspaceSnapshot,
  Target,
  TargetInput,
  McpServer,
  McpServerInput,
  McpConnectInput,
  McpConnectDecision,
  McpToolCallDecision,


  Skill,
  SkillInput,
  AgentProfile,
  AgentProfileInput,
  Campaign,
  CampaignInput,
  ContextPreview,
  Locale,
} from "./contracts";
async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/v1" + path, {
    method,
    signal,
    headers: {
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("The API returned an unreadable response.");
  }
  if (!response.ok) {
    const message =
      typeof payload === "object" &&
      payload !== null &&
      "message" in payload &&
      typeof payload.message === "string"
        ? payload.message.slice(0, 300)
        : "Request rejected (" + response.status + ").";
    throw new Error(message);
  }
  return payload as T;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function effectRequest<T>(
  path: string,
  body: unknown,
  unknownCode: string,
  parse: (value: unknown) => T,
  knownRefusals: ReadonlySet<string>,
): Promise<T> {
  const unknown = () => new Error(`${unknownCode}: outcome uncertain; do not retry.`);
  let response: Response;
  try {
    response = await fetch("/api/v1" + path, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw unknown();
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw unknown();
  }
  if (!response.ok) {
    if (record(payload) && typeof payload.code === "string") {
      if (knownRefusals.has(payload.code)) throw new Error(payload.code);
      throw unknown();
    }
    throw unknown();
  }
  try {
    return parse(payload);
  } catch {
    throw unknown();
  }
}
async function getWorkspace(signal?: AbortSignal): Promise<WorkspaceSnapshot> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(
        new DOMException("Workspace request timed out.", "TimeoutError"),
      ),
    10_000,
  );
  try {
    return await request<WorkspaceSnapshot>(
      "/workspace",
      "GET",
      undefined,
      controller.signal,
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}
export const api = {
  getWorkspace,
  createTarget: (input: TargetInput) =>
    request<Target>("/targets", "POST", input),
  createMcpServer: (input: McpServerInput) =>
    request<McpServer>("/mcp-servers", "POST", input),
  connectMcpServer: (serverId: string, input: McpConnectInput) =>
    effectRequest(
      `/mcp/servers/${encodeURIComponent(serverId)}/connect`,
      input,
      "MCP_CONNECT_EFFECT_UNKNOWN",
      (value) => parseMcpConnectResult(value, input.decision.endpoint),
      MCP_CONNECT_REFUSALS,
    ),
  validateMcpConnection: (serverId: string, decision: McpConnectDecision) =>
    request<unknown>(
      `/mcp/servers/${encodeURIComponent(serverId)}/validate`,
      "POST",
      { server_id: serverId, decision },
    ).then((value) => parseMcpConnectValidation(value, decision)),
  validateMcpToolCall: (serverId: string, decision: McpToolCallDecision) =>
    request<unknown>(
      `/mcp/servers/${encodeURIComponent(serverId)}/tools/validate`,
      "POST",
      { server_id: serverId, decision },
    ).then((value) => parseMcpToolValidation(value, decision)),
  callMcpTool: (
    serverId: string,
    decision: McpToolCallDecision,
    confirmationToken: string,
  ) => effectRequest(
    `/mcp/servers/${encodeURIComponent(serverId)}/tools/call`,
    { server_id: serverId, decision, confirmation_token: confirmationToken },
    "MCP_TOOL_EFFECT_UNKNOWN",
    (value) => parseMcpToolCallResult(value, decision.endpoint, decision.tool_name),
    MCP_TOOL_REFUSALS,
  ),
  confirmOperatorAction: (validationId: string, confirmedBy: string) =>
    request<unknown>(
      `/operator-confirmations/${encodeURIComponent(validationId)}`,
      "POST",
      { confirmed: true, confirmed_by: confirmedBy },
    ).then(parseOperatorConfirmation),
  createSkill: (input: SkillInput) => request<Skill>("/skills", "POST", input),
  saveAgentProfile: (input: AgentProfileInput) =>
    request<AgentProfile>("/agent-profile", "PUT", input),
  createCampaign: (input: CampaignInput) =>
    request<Campaign>("/campaigns", "POST", input),
  previewContext: (input: { goal: string; locale: Locale }) =>
    request<ContextPreview>("/agent/preview", "POST", input),
};
