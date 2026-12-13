import type { McpConnectResult, McpToolCallResult } from "../../lib/contracts";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

function unicodeScalarString(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function jsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return unicodeScalarString(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const valid = Array.isArray(value)
    ? value.every((item) => jsonValue(item, depth + 1, seen))
    : Object.entries(value).every(([key, item]) =>
      unicodeScalarString(key) && jsonValue(item, depth + 1, seen));
  seen.delete(value);
  return valid;
}

export function parseMcpConnectResult(
  value: unknown,
  expectedEndpoint: string,
): McpConnectResult {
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
    value.endpoint !== expectedEndpoint ||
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

export function parseMcpToolCallResult(
  value: unknown,
  expectedEndpoint?: string,
  expectedToolName?: string,
): McpToolCallResult {
  if (!object(value) || !exact(value, [
    "status", "endpoint", "tool_name", "result", "requests_made", "source",
    "authority", "device_control",
  ]) || !object(value.result)) throw new Error("Invalid MCP tool-call response.");
  const result = value.result;
  if (
    value.status !== "CALLED" ||
    typeof value.endpoint !== "string" || !value.endpoint ||
    typeof value.tool_name !== "string" || !value.tool_name ||
    (expectedEndpoint !== undefined && value.endpoint !== expectedEndpoint) ||
    (expectedToolName !== undefined && value.tool_name !== expectedToolName) ||
    value.requests_made !== 4 ||
    value.source !== "ACTUAL_SERVER_RESPONSE" ||
    value.authority !== "OPERATOR_CONFIRMED_TOOL_CALL" ||
    value.device_control !== "OPERATOR_CONFIRMED" ||
    !Object.keys(result).every((key) => ["content", "structuredContent", "isError"].includes(key)) ||
    result.isError === true ||
    (result.content === undefined && result.structuredContent === undefined)
  ) throw new Error("Invalid MCP tool-call response.");
  if (result.isError !== undefined && typeof result.isError !== "boolean")
    throw new Error("Invalid MCP tool-call response.");
  if (result.content !== undefined) {
    if (!Array.isArray(result.content) || !result.content.length || result.content.length > 128)
      throw new Error("Invalid MCP tool-call response.");
    for (const block of result.content) {
      if (!object(block) || !Object.keys(block).every((key) =>
        ["type", "text", "annotations"].includes(key)) ||
        block.type !== "text" || typeof block.text !== "string" ||
        new TextEncoder().encode(block.text).length > 32768 ||
        (block.annotations !== undefined && !object(block.annotations)))
        throw new Error("Invalid MCP tool-call response.");
    }
  }
  if (result.structuredContent !== undefined) {
    if (!object(result.structuredContent)) throw new Error("Invalid MCP tool-call response.");
    let serialized: string;
    try {
      serialized = JSON.stringify(result.structuredContent);
    } catch {
      throw new Error("Invalid MCP tool-call response.");
    }
    if (new TextEncoder().encode(serialized).length > 32768)
      throw new Error("Invalid MCP tool-call response.");
  }
  if (!jsonValue(result)) throw new Error("Invalid MCP tool-call response.");
  let serializedResult: string;
  try {
    serializedResult = JSON.stringify(result);
  } catch {
    throw new Error("Invalid MCP tool-call response.");
  }
  if (new TextEncoder().encode(serializedResult).length > 65536)
    throw new Error("Invalid MCP tool-call response.");
  return value as McpToolCallResult;
}
