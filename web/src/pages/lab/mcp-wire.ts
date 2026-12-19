import type {
  McpConnectDecision,
  McpConnectResult,
  McpToolCallResult,
  OperatorValidation,
} from "../../lib/contracts";
import { parseOperatorValidation } from "../../lib/operator-wire";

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

function portableStringSize(value: string): number {
  if (!unicodeScalarString(value)) throw new Error("Invalid portable JSON string.");
  let size = 2;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (character === '"' || character === "\\") size += 2;
    else if (code <= 0x1f) size += 6;
    else size += new TextEncoder().encode(character).length;
  }
  return size;
}

export function portableMcpJsonSize(value: unknown, depth = 0): number {
  if (depth > 64) throw new Error("Portable JSON nesting limit exceeded.");
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Invalid portable JSON number.");
    if (Number.isInteger(value)) {
      if (!Number.isSafeInteger(value)) throw new Error("Unsafe portable JSON integer.");
      return String(value).length;
    }
    return 24;
  }
  if (typeof value === "string") return portableStringSize(value);
  if (Array.isArray(value))
    return 2 + Math.max(0, value.length - 1) +
      value.reduce((total, item) => total + portableMcpJsonSize(item, depth + 1), 0);
  if (object(value)) {
    const entries = Object.entries(value);
    return 2 + Math.max(0, entries.length - 1) + entries.reduce(
      (total, [key, item]) => total + portableStringSize(key) + 1 +
        portableMcpJsonSize(item, depth + 1),
      0,
    );
  }
  throw new Error("Unsupported portable JSON value.");
}

function portableSchemaValue(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value));
  if (typeof value === "string") return unicodeScalarString(value);
  if (Array.isArray(value)) return value.every((item) => portableSchemaValue(item, depth + 1));
  if (object(value)) return Object.entries(value).every(([key, item]) =>
    unicodeScalarString(key) && portableSchemaValue(item, depth + 1));
  return false;
}

function schemaMetadataSupported(schema: Record<string, unknown>, depth: number): boolean {
  if (["title", "description"].some((key) => key in schema &&
    (typeof schema[key] !== "string" || !portableSchemaValue(schema[key], depth + 1)))) return false;
  if ("examples" in schema && (!Array.isArray(schema.examples) ||
    !schema.examples.every((item) => portableSchemaValue(item, depth + 1)))) return false;
  return ["default", "enum", "const"].every((key) =>
    !(key in schema) || portableSchemaValue(schema[key], depth + 1));
}

function jsonValue(
  value: unknown,
  depth = 0,
  seen = new Set<object>(),
): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value));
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

export function mcpSchemaSupported(schema: unknown, depth = 0): boolean {
  if (depth > 8 || !object(schema)) return false;
  try { if (portableMcpJsonSize(schema) > 16384) return false; } catch { return false; }
  const type = schema.type;
  const metadata = new Set(["title", "description", "default", "examples", "enum", "const"]);
  const byType: Record<string, Set<string>> = {
    object: new Set(["type", "properties", "required", "additionalProperties", "minProperties", "maxProperties"]),
    array: new Set(["type", "items", "minItems", "maxItems", "uniqueItems"]),
    string: new Set(["type", "minLength", "maxLength"]),
    number: new Set(["type", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]),
    integer: new Set(["type", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]),
    boolean: new Set(["type"]), null: new Set(["type"]),
  };
  if (typeof type !== "string" || !byType[type]) return false;
  const allowed = new Set([...byType[type], ...metadata]);
  if (!Object.keys(schema).every((key) => allowed.has(key))) return false;
  if ("enum" in schema && (!Array.isArray(schema.enum) || schema.enum.length < 1 || schema.enum.length > 128))
    return false;
  if (!schemaMetadataSupported(schema, depth)) return false;
  const bounded = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 16384;
  if (type === "number" || type === "integer")
    return ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]
      .every((key) => !(key in schema) || typeof schema[key] === "number" &&
        Number.isFinite(schema[key]) &&
        (!Number.isInteger(schema[key]) || Number.isSafeInteger(schema[key])));
  if (type === "string")
    return ["minLength", "maxLength"].every((key) => !(key in schema) || bounded(schema[key]));
  if (type === "array")
    return ["minItems", "maxItems"].every((key) => !(key in schema) || bounded(schema[key])) &&
      (schema.uniqueItems === undefined || typeof schema.uniqueItems === "boolean") &&
      mcpSchemaSupported(schema.items, depth + 1);
  if (type === "object") {
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    const additional = schema.additionalProperties ?? true;
    return object(properties) && Array.isArray(required) &&
      new Set(required).size === required.length &&
      required.every((name) => typeof name === "string" && unicodeScalarString(name) &&
        Object.prototype.hasOwnProperty.call(properties, name)) &&
      typeof additional === "boolean" &&
      ["minProperties", "maxProperties"].every((key) => !(key in schema) || bounded(schema[key])) &&
      Object.entries(properties).every(([name, rule]) =>
        unicodeScalarString(name) && mcpSchemaSupported(rule, depth + 1));
  }
  return true;
}

export function parseMcpConnectResult(
  value: unknown,
  expectedEndpoint: string,
): McpConnectResult {
  try {
    if (portableMcpJsonSize(value) > 65536) throw new Error();
  } catch {
    throw new Error("Invalid MCP connection response.");
  }
  const keys = [
    "status",
    "endpoint",
    "server_info",
    "tools_discovered",
    "tool_names",
    "tools",
    "requests_made",
    "session",
    "source",
    "authority",
    "device_control",
  ];
  if (!object(value) || !exact(value, keys) || !object(value.server_info))
    throw new Error("Invalid MCP connection response.");
  const info = value.server_info;
  const toolNames = value.tool_names;
  const tools = value.tools;
  if (
    !exact(info, ["name", "version"]) ||
    typeof info.name !== "string" ||
    [...info.name].length < 1 || [...info.name].length > 64 || !unicodeScalarString(info.name) ||
    typeof info.version !== "string" ||
    [...info.version].length < 1 || [...info.version].length > 64 || !unicodeScalarString(info.version) ||
    value.status !== "CONNECTED" ||
    typeof value.endpoint !== "string" ||
    value.endpoint !== expectedEndpoint ||
    value.requests_made !== 3 ||
    value.source !== "ACTUAL_SERVER_RESPONSE" ||
    value.authority !== "OPERATOR_CONFIRMED_CONNECTION" ||
    value.device_control !== "NOT_IMPLEMENTED" ||
    !Array.isArray(toolNames) ||
    !toolNames.every((name) => typeof name === "string" && name.length > 0) ||
    !Array.isArray(tools) ||
    tools.length !== toolNames.length ||
    !tools.every((tool, index) => object(tool) &&
      exact(tool, ["name", "input_schema"]) &&
      typeof tool.name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(tool.name) &&
      tool.name === toolNames[index] &&
      mcpSchemaSupported(tool.input_schema)) ||
    new Set(toolNames).size !== toolNames.length ||
    toolNames.length > 200 ||
    value.tools_discovered !== toolNames.length ||
    (value.session !== null && (typeof value.session !== "string" ||
      !/^[!-~]{1,256}$/.test(value.session)))
  )
    throw new Error("Invalid MCP connection response.");
  return value as McpConnectResult;
}

export function parseMcpConnectValidation(
  value: unknown,
  decision: McpConnectDecision,
): OperatorValidation {
  const receipt = parseOperatorValidation(value);
  const summary = receipt.summary;
  if (
    receipt.kind !== "MCP_CONNECT" ||
    !object(summary) ||
    !exact(summary, ["server_id", "endpoint", "discovery_only", "requests_planned"]) ||
    summary.server_id !== decision.server_id ||
    summary.endpoint !== decision.endpoint ||
    summary.discovery_only !== true ||
    summary.requests_planned !== 3
  ) throw new Error("Invalid MCP validation response.");
  return receipt;
}

export function parseMcpToolValidation(
  value: unknown,
  decision: {
    server_id: string;
    endpoint: string;
    tool_name: string;
    arguments: Record<string, unknown>;
  },
): OperatorValidation {
  const receipt = parseOperatorValidation(value);
  const summary = receipt.summary;
  if (
    receipt.kind !== "MCP_TOOL_CALL" ||
    !object(summary) ||
    !exact(summary, ["server_id", "endpoint", "tool_name", "arguments", "requests_planned"]) ||
    summary.server_id !== decision.server_id ||
    summary.endpoint !== decision.endpoint ||
    summary.tool_name !== decision.tool_name ||
    JSON.stringify(summary.arguments) !== JSON.stringify(decision.arguments) ||
    summary.requests_planned !== 4
  ) throw new Error("Invalid MCP tool validation response.");
  return receipt;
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
    (result.content === undefined && result.structuredContent === undefined) ||
    result.content === null || result.structuredContent === null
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
    try {
      if (portableMcpJsonSize(result.structuredContent) > 32768) throw new Error();
    } catch {
      throw new Error("Invalid MCP tool-call response.");
    }
  }
  if (!jsonValue(result)) throw new Error("Invalid MCP tool-call response.");
  try {
    if (portableMcpJsonSize(result) > 65536) throw new Error();
  } catch {
    throw new Error("Invalid MCP tool-call response.");
  }
  return value as McpToolCallResult;
}
