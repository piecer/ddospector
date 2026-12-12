import type { McpConnectResult } from "../../lib/contracts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

export function parseMcpConnectResult(value: unknown): McpConnectResult {
  const keys = [
    "status",
    "endpoint",
    "server_info",
    "tools_discovered",
    "tool_names",
    "requests_made",
    "session",
    "source",
    "authority",
    "device_control",
  ];
  if (!object(value) || !exact(value, keys) || !object(value.server_info))
    throw new Error("Invalid MCP connection response.");
  const info = value.server_info;
  if (
    !exact(info, ["name", "version"]) ||
    typeof info.name !== "string" ||
    !info.name ||
    typeof info.version !== "string" ||
    !info.version ||
    value.status !== "CONNECTED" ||
    typeof value.endpoint !== "string" ||
    value.requests_made !== 3 ||
    value.source !== "ACTUAL_SERVER_RESPONSE" ||
    value.authority !== "OPERATOR_CONFIRMED_CONNECTION" ||
    value.device_control !== "NOT_IMPLEMENTED" ||
    !Array.isArray(value.tool_names) ||
    !value.tool_names.every((name) => typeof name === "string" && name.length > 0) ||
    value.tools_discovered !== value.tool_names.length ||
    (value.session !== null && typeof value.session !== "string")
  )
    throw new Error("Invalid MCP connection response.");
  return value as McpConnectResult;
}
