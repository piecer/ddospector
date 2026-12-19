import { expect, it } from "vitest";
import { parseOperatorConfirmation, parseOperatorValidation } from "./operator-wire";

it("parses exact validation and confirmation receipts", () => {
  expect(parseOperatorValidation({
    status: "VALIDATED",
    validation_id: "00000000-0000-4000-8000-000000000001",
    kind: "MCP_CONNECT",
    summary: { requests_planned: 3 },
    expires_unix_ms: 1770000300000,
    confirmation_required: true,
  }).kind).toBe("MCP_CONNECT");
  expect(parseOperatorConfirmation({
    status: "CONFIRMED",
    kind: "MCP_CONNECT",
    confirmation_token: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0123456789_-",
    confirmed_by: "operator",
    expires_unix_ms: 1770000300000,
  }).confirmed_by).toBe("operator");
  expect(parseOperatorConfirmation({
    status: "CONFIRMED",
    kind: "LIVE_EXECUTE",
    confirmation_token: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN0123456789_-",
    confirmed_by: "🌍".repeat(64),
    expires_unix_ms: 1770000300000,
  }).confirmed_by).toBe("🌍".repeat(64));
});

it("rejects extra keys and malformed receipts", () => {
  expect(() => parseOperatorValidation({
    status: "VALIDATED",
    validation_id: "not-a-uuid",
    kind: "MCP_CONNECT",
    summary: {},
    expires_unix_ms: 1,
    confirmation_required: true,
  })).toThrow();
  expect(() => parseOperatorConfirmation({
    status: "CONFIRMED",
    kind: "MCP_CONNECT",
    confirmation_token: "short",
    confirmed_by: "operator",
    expires_unix_ms: 1,
    extra: true,
  })).toThrow();
});
