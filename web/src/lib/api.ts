import { parseMcpConnectResult, parseMcpToolCallResult } from "../pages/lab/mcp-wire";
import { parseOperatorConfirmation, parseOperatorValidation } from "./operator-wire";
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
    request<unknown>(
      `/mcp/servers/${encodeURIComponent(serverId)}/connect`,
      "POST",
      input,
    ).then((value) => parseMcpConnectResult(value, input.decision.endpoint)),
  validateMcpConnection: (serverId: string, decision: McpConnectDecision) =>
    request<unknown>(
      `/mcp/servers/${encodeURIComponent(serverId)}/validate`,
      "POST",
      { server_id: serverId, decision },
    ).then(parseOperatorValidation),
  validateMcpToolCall: (serverId: string, decision: McpToolCallDecision) =>
    request<unknown>(
      `/mcp/servers/${encodeURIComponent(serverId)}/tools/validate`,
      "POST",
      { server_id: serverId, decision },
    ).then(parseOperatorValidation),
  callMcpTool: (
    serverId: string,
    decision: McpToolCallDecision,
    confirmationToken: string,
  ) => request<unknown>(
    `/mcp/servers/${encodeURIComponent(serverId)}/tools/call`,
    "POST",
    { server_id: serverId, decision, confirmation_token: confirmationToken },
  ).then((value) => parseMcpToolCallResult(value, decision.endpoint, decision.tool_name)),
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
