import type { McpConnectDecision, McpServer } from "../../lib/contracts";
import { validOperatorIdentity } from "../../lib/operator-identity";

export function mcpConnectionIssues(
  server: McpServer | undefined,
  operatorName: string,
): string[] {
  const issues: string[] = [];
  if (!server) issues.push("server");
  if (!validOperatorIdentity(operatorName.trim())) issues.push("operator");
  return issues;
}

export function buildMcpConnectDecision(
  server: McpServer,
  operatorName: string,
  nowMs: number,
): McpConnectDecision {
  if (mcpConnectionIssues(server, operatorName).length)
    throw new Error("MCP_DECISION_INVALID");
  return {
    schema_version: 1,
    kind: "MCP_CONNECT",
    server_id: server.id,
    endpoint: server.endpoint,
    confirmed_by: operatorName.trim(),
    confirmed_unix_ms: nowMs,
    discovery_only: true,
  };
}
