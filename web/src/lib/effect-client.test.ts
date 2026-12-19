import { afterEach, expect, it, vi } from "vitest";

import { api } from "./api";
import type { McpConnectDecision, McpToolCallDecision } from "./contracts";
import { liveAPI } from "../pages/runs/liveClient";

const connectDecision: McpConnectDecision = {
  schema_version: 1,
  kind: "MCP_CONNECT",
  server_id: "server-1",
  endpoint: "https://mcp.example.test/mcp",
  confirmed_by: "operator",
  confirmed_unix_ms: 1,
  discovery_only: true,
};
const toolDecision: McpToolCallDecision = {
  schema_version: 1,
  kind: "MCP_TOOL_CALL",
  server_id: "server-1",
  endpoint: connectDecision.endpoint,
  tool_name: "write",
  arguments: {},
  confirmed_by: "operator",
  confirmed_unix_ms: 1,
};
const liveBody = {
  profile: {},
  gate: {},
  authority: {},
};

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["LIVE", () => liveAPI.execute(liveBody),
    "LIVE_EFFECT_UNKNOWN"],
] as const)("classifies rejected %s fetch after dispatch as effect unknown", async (_name, call, code) => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network lost")));
  await expect(call()).rejects.toThrow(code);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["LIVE", () => liveAPI.execute(liveBody),
    "LIVE_EFFECT_UNKNOWN"],
] as const)("classifies unreadable %s success after dispatch as effect unknown", async (_name, call, code) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not-json", { status: 200 })));
  await expect(call()).rejects.toThrow(code);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["LIVE", () => liveAPI.execute(liveBody),
    "LIVE_EFFECT_UNKNOWN"],
] as const)("classifies malformed %s success receipt as effect unknown", async (_name, call, code) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ status: "BROKEN" }), { status: 200 },
  )));
  await expect(call()).rejects.toThrow(code);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "OPERATOR_CONFIRMATION_INVALID"],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "OPERATOR_CONFIRMATION_INVALID"],
  ["LIVE", () => liveAPI.execute(liveBody), "OPERATOR_CONFIRMATION_INVALID"],
] as const)("preserves a proven pre-consumption %s refusal code", async (_name, call, code) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ code, message: "refused" }),
    { status: 409 },
  )));
  await expect(call()).rejects.toThrow(code);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["LIVE", () => liveAPI.execute(liveBody), "LIVE_EFFECT_UNKNOWN"],
] as const)("normalizes an unrecognized codeful post-dispatch %s 4xx to unknown", async (
  _name, call, unknown,
) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ code: "LEGACY_POST_EFFECT_FAILURE", message: "legacy" }),
    { status: 409 },
  )));
  await expect(call()).rejects.toThrow(unknown);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["LIVE", () => liveAPI.execute(liveBody), "LIVE_EFFECT_UNKNOWN"],
] as const)("normalizes an unrecognized post-dispatch %s 5xx code to effect unknown", async (
  _name, call, code,
) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ code: "INTERNAL_ERROR", message: "failed" }),
    { status: 500 },
  )));
  await expect(call()).rejects.toThrow(code);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
] as const)("does not follow a %s effect redirect", async (_name, call, code) => {
  const fetch = vi.fn().mockResolvedValue(new Response(null, {
    status: 307,
    headers: { Location: "https://other.example.test/effect" },
  }));
  vi.stubGlobal("fetch", fetch);
  await expect(call()).rejects.toThrow(code);
  expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
    redirect: "error",
    cache: "no-store",
    credentials: "same-origin",
  }));
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"),
    "MCP_TOOL_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
] as const)("normalizes code-less parseable %s 5xx bodies to effect unknown", async (
  _name, call, code,
) => {
  for (const body of [{ message: "failed" }, {}, [], null, { code: 7 }]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify(body), { status: 500 },
    )));
    await expect(call()).rejects.toThrow(code);
  }
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), ["MCP_OUTBOUND_BUSY", "STATE_CORRUPT", "STATE_UNAVAILABLE"]],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"), [
    "MCP_OUTBOUND_BUSY", "STATE_CORRUPT", "STATE_UNAVAILABLE",
    "MCP_PROTOCOL", "MCP_RESPONSE_TOO_LARGE",
  ]],
] as const)("preserves proven pre-consumption %s 5xx refusals", async (_name, call, codes) => {
  for (const code of codes) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code, message: "refused before effect" }), { status: 503 },
    )));
    await expect(call()).rejects.toThrow(code);
  }
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  }), "MCP_OUTBOUND_BUSY"],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token"), "MCP_OUTBOUND_BUSY"],
  ["LIVE execution", () => liveAPI.execute(liveBody), "LIVE_BUSY"],
] as const)("keeps a 429 %s admission refusal without a retry", async (_name, call, code) => {
  const fetcher = vi.fn().mockResolvedValue(new Response(
    JSON.stringify({ code, message: "busy" }), { status: 429 },
  ));
  vi.stubGlobal("fetch", fetcher);
  await expect(call()).rejects.toMatchObject({ message: code });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  })],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token")],
] as const)("keeps pre-consumption %s decision refusals distinct from peer effects", async (_name, call) => {
  for (const code of ["MCP_DECISION_EXPIRED", "MCP_DECISION_TOO_LARGE",
    "MCP_SERVER_PATH_MISMATCH", "MCP_TRANSPORT_NOT_IMPLEMENTED"]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code, message: "refused" }), { status: code === "MCP_DECISION_TOO_LARGE" ? 413 : 409 },
    )));
    await expect(call()).rejects.toMatchObject({ message: code });
  }
});

it.each([
  ["MCP connection", () => api.connectMcpServer("server-1", {
    server_id: "server-1", decision: connectDecision, confirmation_token: "token",
  })],
  ["MCP tool", () => api.callMcpTool("server-1", toolDecision, "token")],
  ["LIVE", () => liveAPI.execute(liveBody)],
] as const)("retains boundary refusals before the %s handler", async (_name, call) => {
  for (const code of ["REQUEST_TIMEOUT", "HOST_NOT_ALLOWED", "ORIGIN_NOT_ALLOWED",
    "INVALID_FRAMING", "JSON_REQUIRED", "UNSUPPORTED_ENCODING", "VALIDATION_ERROR"]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code, message: "refused" }), { status: 400 },
    )));
    await expect(call()).rejects.toMatchObject({ message: code });
  }
});

it.each([
  "STATE_DIRECTORY_INVALID", "LIVE_GATE_STALE", "INVALID_AUTHORITY", "AUTHORITY_TOO_LARGE",
  "INVALID_PROFILE", "PROFILE_TOO_LARGE", "SITE_CONFIGURATION_REQUIRED", "LIVE_PROFILE_NOT_CONFIRMED",
  "INVALID_GATE", "GATE_TOO_LARGE", "LIVE_GATE_INCOMPLETE", "GATE_BINDING_MISMATCH",
  "GATE_TARGET_NOT_OWNED", "LIVE_TARGET_NOT_OWNED", "POLICY_SHAPE_INVALID",
  "INSTRUMENT_ACCEPTANCE_INVALID", "INSTRUMENT_ACCEPTANCE_MISMATCH", "INSTRUMENT_ACCEPTANCE_TOO_LARGE",
] as const)(
  "preserves pre-claim rejection %s instead of claiming a target effect", async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ status: "REFUSED", code }), { status: code === "INVALID_AUTHORITY" ? 422 : 409 },
    )));
    await expect(liveAPI.execute(liveBody)).rejects.toMatchObject({ message: code });
  },
);

it.each(["LIVE_STATE_UNAVAILABLE", "STATE_DIRECTORY_IO_ERROR", "RETIREMENT_UNCERTAIN"] as const)(
  "preserves pre-claim LIVE %s without target-effect uncertainty",
  async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify({ code, message: "pre-claim" }), { status: 503 },
    )));
    await expect(liveAPI.execute(liveBody)).rejects.toThrow(code);
  },
);
