import { afterEach, expect, it } from "vitest";

import { effectJournal } from "./effect-journal";

afterEach(() => effectJournal.resetForTest());

it("keeps a dispatched LIVE effect snapshot and terminal result across subscribers", async () => {
  let release!: (value: { status: string }) => void;
  const pending = new Promise<{ status: string }>((resolve) => { release = resolve; });
  const started = effectJournal.dispatch("live", { decision: "DEC-1" }, () => pending);
  expect(effectJournal.snapshot().live?.status).toBe("pending");
  expect(Object.isFrozen(effectJournal.snapshot().live?.snapshot)).toBe(true);
  release({ status: "EXECUTED" });
  await started;
  expect(effectJournal.snapshot().live).toMatchObject({
    status: "success",
    snapshot: { decision: "DEC-1" },
    result: { status: "EXECUTED" },
  });
});

it("records an effect-unknown terminal error after MCP dispatch", async () => {
  await expect(effectJournal.dispatch("mcp-tool", { tool: "write" }, async () => {
    throw new Error("MCP_TOOL_EFFECT_UNKNOWN");
  })).rejects.toThrow("MCP_TOOL_EFFECT_UNKNOWN");
  expect(effectJournal.snapshot()["mcp-tool"]).toMatchObject({
    status: "error",
    snapshot: { tool: "write" },
    error: "MCP_TOOL_EFFECT_UNKNOWN",
  });
});

it.each([
  ["live-retirement", "live", "RETIREMENT_UNCERTAIN"],
  ["live", "live-retirement", "LIVE_EFFECT_UNKNOWN"],
  ["live", "live-retirement", "RETIREMENT_UNCERTAIN"],
  ["mcp-connect", "mcp-tool", "MCP_CONNECT_EFFECT_UNKNOWN: outcome uncertain; do not retry."],
  ["mcp-tool", "mcp-connect", "MCP_TOOL_EFFECT_UNKNOWN"],
] as const)("blocks %s sibling %s during and after an uncertain operation", async (first, sibling, error) => {
  let fail!: (reason: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const started = effectJournal.dispatch(first, {}, () => pending);
  const unexpected = async () => { throw new Error("sibling dispatched"); };
  await expect(effectJournal.dispatch(sibling, {}, unexpected)).rejects.toThrow("EFFECT_ALREADY_PENDING");
  fail(new Error(error));
  await expect(started).rejects.toThrow(error);
  await expect(effectJournal.dispatch(sibling, {}, unexpected)).rejects.toThrow("EFFECT_RECONCILIATION_REQUIRED");
  expect(effectJournal.snapshot().history).toHaveLength(1);
  await expect(effectJournal.dispatch("ai-inference", {}, async () => true)).resolves.toBe(true);
});

it("deep-clones the immutable lifecycle snapshot before dispatch", async () => {
  const snapshot = {
    kind: "LIVE_EXECUTE",
    confirmed_by: "operator",
    generation: 7,
    confirmation_expires_unix_ms: 1234,
    request: { target: "192.0.2.10" },
  };
  await effectJournal.dispatch("live", snapshot, async () => ({ ok: true }));
  snapshot.confirmed_by = "mutated";
  snapshot.request.target = "198.51.100.10";
  expect(effectJournal.snapshot().live?.snapshot).toMatchObject({
    confirmed_by: "operator",
    request: { target: "192.0.2.10" },
  });
  expect(Object.isFrozen((effectJournal.snapshot().live?.snapshot as typeof snapshot).request)).toBe(true);
});

it("freezes the journal wrapper and complete entries so pending guards cannot be bypassed", async () => {
  let release!: (value: { ok: boolean }) => void;
  const pending = new Promise<{ ok: boolean }>((resolve) => { release = resolve; });
  const started = effectJournal.dispatch("live", { decision: "DEC-1" }, () => pending);
  const state = effectJournal.snapshot();
  expect(Object.isFrozen(state)).toBe(true);
  expect(Object.isFrozen(state.live)).toBe(true);
  expect(() => {
    (state as { live: unknown }).live = null;
  }).toThrow();
  await expect(effectJournal.dispatch("live", {}, async () => ({ ok: false })))
    .rejects.toThrow("EFFECT_ALREADY_PENDING");
  release({ ok: true });
  await started;
  expect(Object.isFrozen(effectJournal.snapshot().live)).toBe(true);
  expect(Object.isFrozen(effectJournal.snapshot().live?.result)).toBe(true);
});

it("preserves MCP connection and tool receipts as separate lifecycles", async () => {
  await effectJournal.dispatch("mcp-connect", { kind: "MCP_CONNECT" }, async () => ({
    status: "CONNECTED",
  }));
  await effectJournal.dispatch("mcp-tool", { kind: "MCP_TOOL_CALL" }, async () => ({
    status: "CALLED",
  }));
  expect(effectJournal.snapshot()["mcp-connect"]).toMatchObject({
    status: "success", snapshot: { kind: "MCP_CONNECT" },
  });
  expect(effectJournal.snapshot()["mcp-tool"]).toMatchObject({
    status: "success", snapshot: { kind: "MCP_TOOL_CALL" },
  });
});

it("retains an immutable AI inference snapshot and unknown terminal state", async () => {
  await expect(effectJournal.dispatch("ai-inference", {
    profile_id: "llm-test",
    model: "manual-model-id",
    endpoint: "https://models.example.test/v1",
    prompt_sha256: "a".repeat(64),
  }, async () => {
    throw new Error("AI_INFER_EFFECT_UNKNOWN");
  })).rejects.toThrow("AI_INFER_EFFECT_UNKNOWN");
  expect(effectJournal.snapshot()["ai-inference"]).toMatchObject({
    status: "error",
    error: "AI_INFER_EFFECT_UNKNOWN",
    snapshot: {
      profile_id: "llm-test",
      endpoint: "https://models.example.test/v1",
      prompt_sha256: "a".repeat(64),
    },
  });
  expect(Object.isFrozen(effectJournal.snapshot()["ai-inference"])).toBe(true);
});

it.each(["mcp-connect", "mcp-tool", "ai-inference"] as const)(
  "retains repeated %s terminal receipts append-only",
  async (kind) => {
    await effectJournal.dispatch(kind, { sequence: 1 }, async () => ({ receipt: 1 }));
    await effectJournal.dispatch(kind, { sequence: 2 }, async () => ({ receipt: 2 }));
    const entries = effectJournal.snapshot().history.filter((entry) => entry.kind === kind);
    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.snapshot)).toEqual([{ sequence: 1 }, { sequence: 2 }]);
    expect(entries.map((entry) => entry.result)).toEqual([{ receipt: 1 }, { receipt: 2 }]);
    expect(new Set(entries.map((entry) => entry.lifecycle_id)).size).toBe(2);
    expect(entries.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(effectJournal.snapshot().history)).toBe(true);
  },
);
