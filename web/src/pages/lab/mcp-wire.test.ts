import { expect, it } from "vitest";
import { parseMcpConnectResult, parseMcpToolCallResult } from "./mcp-wire";

it("rejects a connected claim without valid server metadata", () => {
  expect(() =>
    parseMcpConnectResult({
      status: "CONNECTED",
      endpoint: "http://127.0.0.1:5199/mcp",
      server_info: null,
      tools_discovered: 0,
      tool_names: [],
      requests_made: 3,
      session: null,
      source: "ACTUAL_SERVER_RESPONSE",
      authority: "OPERATOR_CONFIRMED_CONNECTION",
      device_control: "NOT_IMPLEMENTED",
    }, "http://127.0.0.1:5199/mcp"),
  ).toThrow("Invalid MCP connection response.");
});

it("binds a connected claim to the exact confirmed endpoint", () => {
  const value = {
    status: "CONNECTED",
    endpoint: "http://127.0.0.1:5199/mcp/",
    server_info: { name: "fixture-observer", version: "1.0.0" },
    tools_discovered: 1,
    tool_names: ["read_counter"],
    requests_made: 3,
    session: null,
    source: "ACTUAL_SERVER_RESPONSE",
    authority: "OPERATOR_CONFIRMED_CONNECTION",
    device_control: "NOT_IMPLEMENTED",
  } as const;
  expect(parseMcpConnectResult(value, value.endpoint)).toEqual(value);
  expect(() => parseMcpConnectResult(value, value.endpoint.slice(0, -1))).toThrow(
    "Invalid MCP connection response.",
  );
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
});
