import { beforeAll, describe, expect, it } from "vitest";
import { decodeResponse } from "./client";
import { RunError } from "./errors";
import { checkpointCases } from "../../../e2e/fixtures/runs-checkpoints";
import { receiptFixture } from "./testFixtures";
import { compareCheckpoint } from "./checkpoint";
import { parseReceipt } from "./receipt";
import { parseDetail } from "./wire";
import { canonical } from "../scenarios/json";

// Keep the strict error contract; the dedicated A16 gate also checks actual bytes.
const code = "LIVE_NOT_AVAILABLE";
const message = "LIVE execution requires the operator runtime authority.";
const denial = (status: number, text: string) =>
  decodeResponse(new TextEncoder().encode(JSON.stringify({ code, message: text })), {
    method: "POST", kind: "create", status,
  });

it("preserves the current 409 LIVE refusal without accepting alternate messages", async () => {
  await expect(denial(409, message)).rejects.toBeInstanceOf(RunError);
  await expect(denial(409, message)).rejects.toMatchObject({ code });
  await expect(denial(503, message)).rejects.toThrow("Invalid run response.");
  await expect(denial(409, "LIVE execution is unavailable in this draft workspace."))
    .rejects.toThrow("Invalid run response.");
});

describe("independent closed checkpoint path matrix", () => {
  // Each source family still checks every destination, including unreachable pairs.
  const rows = [
    { from: "QUEUED", accepted: 504, rejected: 729, lateAccepted: 54, lateRejected: 117 },
    { from: "RUNNING", accepted: 798, rejected: 1257, lateAccepted: 88, lateRejected: 197 },
    { from: "CANCEL_REQUESTED", accepted: 30, rejected: 2025, lateAccepted: 15, lateRejected: 270 },
    { from: "CANCELLED", accepted: 19, rejected: 2584, lateAccepted: 0, lateRejected: 0 },
    { from: "SUCCEEDED", accepted: 9, rejected: 1224, lateAccepted: 0, lateRejected: 0 },
    { from: "TIMED_OUT:DEADLINE_EXCEEDED", accepted: 18, rejected: 2448, lateAccepted: 0, lateRejected: 0 },
    { from: "FAILED:SNAPSHOT_INVALID", accepted: 15, rejected: 2040, lateAccepted: 0, lateRejected: 0 },
    { from: "FAILED:OFFLINE_PREPARATION_FAILED", accepted: 15, rejected: 2040, lateAccepted: 0, lateRejected: 0 },
    { from: "FAILED:RESULT_LIMIT_EXCEEDED", accepted: 15, rejected: 2040, lateAccepted: 0, lateRejected: 0 },
    { from: "FAILED:RETRY_EXHAUSTED", accepted: 7, rejected: 952, lateAccepted: 0, lateRejected: 0 },
  ];
  let matrix: ReturnType<typeof checkpointCases>;
  beforeAll(async () => {
    const { d } = await receiptFixture();
    matrix = checkpointCases(d.run);
  });

  it("covers all states, counter tuples and source families exactly once", () => {
    expect(matrix.states).toBe(137);
    expect(matrix.checkTuples()).toBe(4480);
    expect([...matrix.families].sort()).toEqual(rows.map(row => row.from).sort());
  });

  it.each(rows)("checks all transitions from $from", ({ from, ...expected }) => {
    expect(matrix.checkTransitions(from)).toEqual(expected);
  });
});

it("rejects a late cancellation without space for a prior cancel request", async () => {
  const { d, r } = await receiptFixture();
  const at = d.run.created_at;
  const run = { ...d.run, state: "CANCELLED" as const, attempt: 1, generation: 2, event_count: 3,
    started_at: at, updated_at: d.run.deadline_at, finished_at: d.run.deadline_at, cancel_requested_at: at };
  const delayed = { ...r.checkpoint, run };
  await expect.soft(parseDetail({ ...d, run })).rejects.toThrow("Invalid run response.");
  await expect(parseReceipt(canonical({ ...r, checkpoint: delayed }))).rejects.toThrow("Invalid run response.");
});

it("requires a reachable cancel intent between the last observation and a delayed finish", async () => {
  const { r } = await receiptFixture();
  const { run } = r.checkpoint;
  const at = run.created_at;
  const running = { ...r.checkpoint, run: { ...run, state: "RUNNING" as const,
    attempt: 1, generation: 1, started_at: at, event_count: 2 } };
  const progressed = { ...running, run: { ...running.run, event_count: 3 } };
  const pending = { ...progressed, run: { ...progressed.run, state: "CANCEL_REQUESTED" as const,
    cancel_requested_at: at } };
  const finished = { ...pending, run: { ...pending.run, state: "CANCELLED" as const, generation: 2,
    event_count: 4, updated_at: run.deadline_at, finished_at: run.deadline_at } };
  compareCheckpoint(running, finished);
  compareCheckpoint(pending, finished);
  compareCheckpoint(progressed, { ...finished, run: { ...finished.run, updated_at: at, finished_at: at } });
  expect(() => compareCheckpoint(progressed, finished)).toThrow("Invalid run response.");
  // Even with enough events, a new intent cannot predate the last progress.
  const progressTime = new Date(Date.parse(at) + 1000).toISOString().replace(/Z$/, "000Z");
  const prior = { ...progressed, run: { ...progressed.run, updated_at: progressTime } };
  const next = { ...finished, run: { ...finished.run, event_count: 5 } };
  expect(() => compareCheckpoint(prior, next)).toThrow("Invalid run response.");
  compareCheckpoint(prior, { ...next, run: { ...next.run, cancel_requested_at: progressTime } });
});
