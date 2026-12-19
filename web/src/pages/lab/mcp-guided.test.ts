import { expect, it } from "vitest";

import { buildMcpConnectDecision, mcpConnectionIssues } from "./mcp-guided";

const server = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "observer",
  endpoint: "http://127.0.0.1:5199/mcp",
  transport: "streamable_http" as const,
  usage_instructions: "Read only.",
  status: "draft" as const,
  tools_count: 0 as const,
  created_at: "2026-12-16T00:00:00Z",
};

it("builds the exact MCP connection decision from the selected draft", () => {
  expect(buildMcpConnectDecision(server, "operator", 1234)).toEqual({
    schema_version: 1,
    kind: "MCP_CONNECT",
    server_id: server.id,
    endpoint: server.endpoint,
    confirmed_by: "operator",
    confirmed_unix_ms: 1234,
    discovery_only: true,
  });
});

it("reports actionable guided connection issues", () => {
  expect(mcpConnectionIssues(undefined, "")).toEqual(["server", "operator"]);
  expect(mcpConnectionIssues(server, "operator")).toEqual([]);
  expect(mcpConnectionIssues(server, "\ud800")).toContain("operator");
  expect(mcpConnectionIssues(server, "🌍".repeat(64))).toEqual([]);
});
