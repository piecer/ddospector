import { expect, it } from "vitest";
import { parseMcpConnectResult } from "./mcp-wire";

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
    }),
  ).toThrow("Invalid MCP connection response.");
});
