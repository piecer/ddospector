import { expect, it } from "vitest";
import {
  mcpSchemaSupported,
  portableMcpJsonSize,
  parseMcpConnectResult,
  parseMcpConnectValidation,
  parseMcpToolCallResult,
  parseMcpToolValidation,
} from "./mcp-wire";

it("uses the portable MCP byte model for finite non-integral numbers", () => {
  expect(portableMcpJsonSize({ value: 0.1, other: Math.PI })).toBe(67);
  expect(portableMcpJsonSize({ value: 1, other: -12 })).toBe(23);
});

it("requires required schema names to be own scalar properties", () => {
  expect(mcpSchemaSupported({
    type: "object",
    properties: {},
    required: ["toString"],
    additionalProperties: false,
  })).toBe(false);
  expect(mcpSchemaSupported({
    type: "object",
    properties: { safe: { type: "string" } },
    required: ["\ud800"],
    additionalProperties: false,
  })).toBe(false);
});

it("enforces JSON Schema metadata keyword types", () => {
  expect(mcpSchemaSupported({ type: "object", properties: {}, title: 1 })).toBe(false);
  expect(mcpSchemaSupported({ type: "object", properties: {}, description: {} })).toBe(false);
  expect(mcpSchemaSupported({ type: "object", properties: {}, examples: {} })).toBe(false);
  expect(mcpSchemaSupported({
    type: "object", properties: {}, title: "safe", description: "safe",
    examples: [{ value: 0.1 }],
  })).toBe(true);
});

it("binds an MCP validation receipt to the exact connection decision", () => {
  const decision = {
    schema_version: 1 as const,
    kind: "MCP_CONNECT" as const,
    server_id: "server-1",
    endpoint: "https://mcp.example.test/mcp",
    confirmed_by: "operator",
    confirmed_unix_ms: 1000,
    discovery_only: true as const,
  };
  const receipt = {
    status: "VALIDATED",
    validation_id: "00000000-0000-4000-8000-000000000001",
    kind: "MCP_CONNECT",
    summary: {
      server_id: "server-1",
      endpoint: decision.endpoint,
      discovery_only: true,
      requests_planned: 3,
    },
    expires_unix_ms: 2000,
    confirmation_required: true,
  };
  expect(parseMcpConnectValidation(receipt, decision).summary.endpoint).toBe(decision.endpoint);
  expect(() => parseMcpConnectValidation({
    ...receipt,
    kind: "MCP_TOOL_CALL",
    summary: { ...receipt.summary, endpoint: "https://other.invalid/mcp" },
  }, decision)).toThrow("Invalid MCP validation response.");
});

it("rejects a connected claim without valid server metadata", () => {
  expect(() =>
    parseMcpConnectResult({
      status: "CONNECTED",
      endpoint: "http://127.0.0.1:5199/mcp",
      server_info: null,
      tools_discovered: 0,
      tool_names: [],
      tools: [],
      requests_made: 3,
      session: null,
      source: "ACTUAL_SERVER_RESPONSE",
      authority: "OPERATOR_CONFIRMED_CONNECTION",
      device_control: "NOT_IMPLEMENTED",
    }, "http://127.0.0.1:5199/mcp"),
  ).toThrow("Invalid MCP connection response.");
});

it("binds a tool validation receipt to the exact arguments", () => {
  const decision = {
    server_id: "server-1",
    endpoint: "https://mcp.example.test/mcp",
    tool_name: "read_counter",
    arguments: {},
  };
  const receipt = {
    status: "VALIDATED",
    validation_id: "00000000-0000-4000-8000-000000000001",
    kind: "MCP_TOOL_CALL",
    summary: { ...decision, requests_planned: 4 },
    expires_unix_ms: 2000,
    confirmation_required: true,
  };
  expect(parseMcpToolValidation(receipt, decision).summary.tool_name).toBe("read_counter");
  expect(() => parseMcpToolValidation({
    ...receipt,
    summary: { ...receipt.summary, arguments: { other: true } },
  }, decision)).toThrow("Invalid MCP tool validation response.");
});

it("binds a connected claim to the exact confirmed endpoint", () => {
  const value = {
    status: "CONNECTED",
    endpoint: "http://127.0.0.1:5199/mcp/",
    server_info: { name: "fixture-observer", version: "1.0.0" },
    tools_discovered: 1,
    tool_names: ["read_counter"],
    tools: [{
      name: "read_counter",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    }],
    requests_made: 3,
    session: null,
    source: "ACTUAL_SERVER_RESPONSE",
    authority: "OPERATOR_CONFIRMED_CONNECTION",
    device_control: "NOT_IMPLEMENTED",
  } as const;
  expect(parseMcpConnectResult(value, value.endpoint)).toEqual(value);
  expect(() => parseMcpConnectResult({
    ...value,
    server_info: { name: "😀".repeat(64), version: "😀".repeat(64) },
  }, value.endpoint)).not.toThrow();
  expect(() => parseMcpConnectResult({
    ...value,
    server_info: { name: "😀".repeat(65), version: "1" },
  }, value.endpoint)).toThrow("Invalid MCP connection response.");
  expect(() => parseMcpConnectResult(value, value.endpoint.slice(0, -1))).toThrow(
    "Invalid MCP connection response.",
  );
  expect(() => parseMcpConnectResult({
    ...value,
    tools: [{ name: "read_counter", input_schema: { type: "object", oneOf: [] } }],
  }, value.endpoint)).toThrow("Invalid MCP connection response.");
  expect(() => parseMcpConnectResult({
    ...value,
    session: "é",
  }, value.endpoint)).toThrow("Invalid MCP connection response.");
  const tools = Array.from({ length: 200 }, (_, index) => {
    const prefix = `tool_${String(index).padStart(3, "0")}_`;
    return {
      name: prefix + "n".repeat(64 - prefix.length),
      input_schema: {
        type: "object", properties: {}, additionalProperties: false,
        description: "x".repeat(90),
      },
    };
  });
  expect(() => parseMcpConnectResult({
    ...value,
    tools_discovered: tools.length,
    tool_names: tools.map((tool) => tool.name),
    tools,
  }, value.endpoint)).toThrow("Invalid MCP connection response.");
});

it("parses actual bounded MCP tool results and rejects incomplete results", () => {
  const value = {
    status: "CALLED",
    endpoint: "http://127.0.0.1:5199/mcp",
    tool_name: "read_counter",
    result: { content: [{ type: "text", text: "counter=0" }], isError: false },
    requests_made: 4,
    source: "ACTUAL_SERVER_RESPONSE",
    authority: "OPERATOR_CONFIRMED_TOOL_CALL",
    device_control: "OPERATOR_CONFIRMED",
  } as const;
  expect(parseMcpToolCallResult(value, value.endpoint, value.tool_name)).toEqual(value);
  expect(() => parseMcpToolCallResult(value, value.endpoint, "other_tool")).toThrow();
  expect(() => parseMcpToolCallResult({ ...value, result: {} })).toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: { content: [{ type: "image", data: "x" }] },
  })).toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: { structuredContent: { value: "x".repeat(33000) } },
  })).toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: {
      content: [{
        type: "text",
        text: "ok",
        annotations: { audience: ["\ud800"] },
      }],
    },
  })).toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: {
      content: [{ type: "text", text: "😀" }],
      structuredContent: { value: "ok" },
    },
  })).not.toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: { content: null, structuredContent: { value: "ok" } },
  })).toThrow();
  expect(() => parseMcpToolCallResult({
    ...value,
    result: { structuredContent: { value: 9007199254740992 } },
  })).toThrow();
});
