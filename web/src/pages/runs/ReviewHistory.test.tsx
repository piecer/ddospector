import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import * as files from "../evidence/export";
import { canonical } from "../scenarios/json";
import { CaptureTrial } from "./CaptureTrial";
import { guidance } from "./diagnosis";
import { decodeHistory, historyLimit, openHistory, openReceipt } from "./reviewFile";

// Local UI controls. The CLI suite also feeds real signed replays to the decoder.
function report() {
  const change = {
    metric: "latency",
    result: "RECURRENCE",
    action: "TRACE_LATENCY",
    target: { min: 0, max: 500, unit: "ms" },
    from: 290,
    to: 525,
    previous_fraction: null,
    current_fraction: null,
    previous_sources: { service: "a".repeat(64) },
    current_sources: { service: "b".repeat(64) },
  };
  return {
    kind: "offline_review_history_v1",
    scope: "OBSERVATIONS_ONLY",
    previous_sha256: "1".repeat(64),
    current_sha256: "2".repeat(64),
    previous_as_of_ms: 160000,
    current_as_of_ms: 180000,
    reviewer_changed: false,
    status: "ALERT",
    incomplete: true,
    cases: [
      {
        previous: 1,
        current: 1,
        observation: "LATER_FOLLOWUP",
        previous_report_sha256: "3".repeat(64),
        current_report_sha256: "4".repeat(64),
        previous_status: "REPEATED_RETURN",
        current_status: "RECURRENCE",
        change_sha256: "5".repeat(64),
        next_action: "REVIEW_RECURRENCE",
        current_action: "REVIEW_RECURRENCE",
        escalation: "NONE",
        blockers: [] as string[],
        previous_blockers: [] as string[],
        current_blockers: [] as string[],
        changes: [change],
        review: "REVIEW_MISSING",
      },
    ],
    added: [],
    attention: [1],
    escalated: [],
    pending: [1],
    removed: [],
    removed_alerts: [],
    removed_escalations: [],
    guidance,
    defense_verdict: null,
  };
}

function openViewer() {
  render(<CaptureTrial />);
  fireEvent.click(screen.getByRole("button", { name: "Review history" }));
  return screen.getByLabelText("CLI history JSON");
}
function choose(input: HTMLElement, text: string) {
  const bytes = new TextEncoder().encode(text);
  fireEvent.change(input, {
    target: {
      files: [{ name: "private.json", size: bytes.length, arrayBuffer: async () => bytes.buffer }],
    },
  });
}

it("shows a local history report with thresholds and evidence, never an authenticated verdict", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report()) + "\n";
  choose(input, raw);
  const panel = await screen.findByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("Signatures not checked in this browser");
  expect(panel).toHaveTextContent("Prior review missing");
  expect(panel).toHaveTextContent("Breach recurred");
  expect(panel).toHaveTextContent("Successful p95");
  expect(panel).toHaveTextContent("290 ms");
  expect(panel).toHaveTextContent("525 ms");
  expect(panel).toHaveTextContent("≤ 500 ms");
  expect(panel).toHaveTextContent(guidance.TRACE_LATENCY[0]);
  expect(panel).toHaveTextContent(createHash("sha256").update(raw).digest("hex"));
  expect(panel).not.toHaveTextContent("private.json");
  fireEvent.click(within(panel).getByText("Source fingerprints"));
  expect(within(panel).getByText("a".repeat(64))).toBeVisible();
  expect(within(panel).getByText("b".repeat(64))).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "한국어" }));
  expect(panel).toHaveTextContent("성공 응답 p95");
  expect(panel).toHaveTextContent("재이탈");
  expect(panel).toHaveTextContent(guidance.TRACE_LATENCY[1]);
});

it("checks the exact report bytes, not a snapshot digest or a reserialized document", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report()) + "\n";
  const digest = createHash("sha256").update(raw).digest("hex");
  const view = () => screen.queryByRole("region", { name: "History comparison" });
  choose(input, raw);
  expect(await screen.findByRole("region", { name: "History comparison" })).toBeVisible();
  const expected = screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" });
  const compare = (value: string) => fireEvent.change(expected, { target: { value } });
  expect(screen.getByText("File fingerprint not compared")).toBeVisible();
  compare(digest.toUpperCase());
  expect(screen.getByText("File SHA-256 matches")).toBeVisible();
  expect(view()).toHaveTextContent("Signatures not checked in this browser");
  expect(view()).toHaveTextContent("Breach recurred");
  const withoutLF = createHash("sha256").update(raw.trim()).digest("hex");
  for (const wrong of [report().current_sha256, withoutLF]) {
    compare(wrong);
    expect(screen.getByText("File SHA-256 mismatch")).toBeVisible();
    expect(view()).toBeNull();
    expect(screen.queryByText("525 ms")).toBeNull();
    expect(screen.queryByRole("button", { name: "Print history / Save PDF" })).toBeNull();
  }
  compare(digest);
  expect(view()).toHaveTextContent("Not a defense verdict");
});

it("rejects malformed fingerprints instead of silently comparing a normalized prefix", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report());
  const digest = createHash("sha256").update(raw).digest("hex");
  choose(input, raw);
  const panel = await screen.findByRole("region", { name: "History comparison" });
  const field = screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" });
  for (const value of [
    " ",
    digest.slice(1),
    digest + "f",
    digest + "\n",
    " " + digest,
    "ａ" + digest.slice(1),
    "g" + digest.slice(1),
    digest + "  review.json",
  ]) {
    fireEvent.change(field, { target: { value } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Invalid SHA-256 format")).toBeVisible();
    expect(panel).not.toBeInTheDocument();
  }
  fireEvent.click(screen.getByRole("button", { name: "Clear fingerprint" }));
  expect(field).toHaveValue("");
  expect(screen.getByText("File fingerprint not compared")).toBeVisible();
  expect(screen.getByRole("region", { name: "History comparison" })).toHaveTextContent("525 ms");
});

it("keeps the expected digest across file replacements but drops it when the report closes", async () => {
  const input = openViewer();
  const field = screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" });
  const raw = JSON.stringify(report());
  const digest = createHash("sha256").update(raw).digest("hex");
  fireEvent.change(field, { target: { value: digest } });
  expect(screen.getByText("Waiting for a readable report")).toBeVisible();
  choose(input, raw);
  expect(await screen.findByText("File SHA-256 matches")).toBeVisible();
  choose(input, raw + "\n");
  expect(screen.queryByText("File SHA-256 matches")).toBeNull();
  expect(await screen.findByText("File SHA-256 mismatch")).toBeVisible();
  expect(field).toHaveValue(digest);
  choose(input, "{}");
  expect(await screen.findByRole("alert")).toHaveTextContent("Cannot read this history");
  expect(screen.queryByText("File SHA-256 mismatch")).toBeNull();
  choose(input, raw);
  expect(await screen.findByText("File SHA-256 matches")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Clear report" }));
  expect(field).toHaveValue("");
  expect(screen.queryByText("File SHA-256 matches")).toBeNull();
});

it("checks a delayed file against the latest entry rather than the value at selection", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report());
  const digest = createHash("sha256").update(raw).digest("hex");
  const bytes = new TextEncoder().encode(raw);
  const field = screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" });
  fireEvent.change(field, { target: { value: digest } });
  let finish!: (bytes: ArrayBuffer) => void;
  const result = new Promise<ArrayBuffer>((resolve) => {
    finish = resolve;
  });
  fireEvent.change(input, {
    target: { files: [{ size: bytes.length, arrayBuffer: () => result }] },
  });
  fireEvent.change(field, { target: { value: report().current_sha256 } });
  await act(async () => finish(bytes.buffer));
  expect(await screen.findByText("File SHA-256 mismatch")).toBeVisible();
  expect(screen.queryByRole("region", { name: "History comparison" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to comparison" }));
  fireEvent.click(screen.getByRole("button", { name: "Review history" }));
  expect(screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" })).toHaveValue("");
});

// Independently assemble the expected CLI fields from the delivered bytes, including the LF.
function receiptFor(raw: string) {
  const { scope, status, incomplete, previous_sha256, current_sha256 } = JSON.parse(raw);
  return {
    kind: "offline_review_history_check_v1",
    history_bytes: Buffer.byteLength(raw),
    history_sha256: createHash("sha256").update(raw).digest("hex"),
    previous_sha256,
    current_sha256,
    scope,
    status,
    incomplete,
    byte_match: true,
    defense_verdict: null,
  };
}

it("compares a separate CLI receipt without clearing the alert or asserting signature verification", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report()) + "\n";
  const receipt = screen.getByLabelText("CLI receipt JSON");
  choose(receipt, JSON.stringify(receiptFor(raw)));
  expect(await screen.findByText("Receipt loaded · select a report")).toBeVisible();
  choose(input, raw);
  expect(await screen.findByText("Receipt fields match")).toBeVisible();
  expect(screen.getByText("File fingerprint not compared")).toBeVisible();
  const panel = screen.getByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("Needs attention");
  expect(panel).toHaveTextContent("Incomplete");
  expect(panel).toHaveTextContent("Signatures not checked in this browser");
  fireEvent.click(screen.getByRole("button", { name: "한국어" }));
  expect(screen.getByText("재검증 결과와 일치")).toBeVisible();
  expect(panel).toHaveTextContent("방어 성공 판정이 아닙니다");
  choose(input, raw.trim());
  expect(screen.queryByText("재검증 결과와 일치")).toBeNull();
  expect(await screen.findByText("재검증 결과 불일치")).toBeVisible();
  expect(screen.queryByText("525 ms")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "재검증 결과 지우기" }));
  expect(screen.getByText("재검증 결과 미대조")).toBeVisible();
  expect(screen.getByText("525 ms")).toBeVisible();
});

it.each([
  ["history_bytes", 1, "File size"],
  ["history_sha256", "0".repeat(64), "File SHA-256"],
  ["previous_sha256", "c".repeat(64), "Previous review"],
  ["current_sha256", "d".repeat(64), "Current review"],
  ["status", "INCONCLUSIVE", "Status"],
  ["scope", "SYNTHETIC_REGRESSION_ONLY", "Scope"],
  ["incomplete", false, "Completeness"],
] as const)(
  "rejects a receipt with a conflicting %s even when the manual fingerprint matches",
  async (key, value, label) => {
    const input = openViewer();
    const raw = JSON.stringify(report());
    const receipt = receiptFor(raw);
    choose(input, raw);
    const panel = await screen.findByRole("region", { name: "History comparison" });
    fireEvent.change(screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" }), {
      target: { value: receipt.history_sha256 },
    });
    choose(screen.getByLabelText("CLI receipt JSON"), JSON.stringify({ ...receipt, [key]: value }));
    expect(await screen.findByText("Receipt mismatch")).toBeVisible();
    expect(screen.getByText(`Differences: ${label}`)).toBeVisible();
    expect(panel).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Print history / Save PDF" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear fingerprint" }));
    expect(screen.queryByText("525 ms")).toBeNull();
  },
);

it("blocks malformed receipts without displaying supplied text or an earlier result", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report());
  const receipt = receiptFor(raw);
  const checkFile = screen.getByLabelText("CLI receipt JSON");
  choose(input, raw);
  choose(checkFile, JSON.stringify(receipt));
  expect(await screen.findByText("Receipt fields match")).toBeVisible();
  for (const change of [
    { byte_match: false },
    { defense_verdict: "SUCCESS" },
    { kind: "private-field" },
    { previous_sha256: undefined },
    { current_sha256: receipt.previous_sha256 },
    { history_bytes: "1024" },
    { history_bytes: historyLimit + 1 },
    { history_bytes: 0 },
    { history_sha256: "a" },
    { status: "SUCCESS" },
    { scope: "private-field" },
    { incomplete: 1 },
    { extra: "private-field" },
  ]) {
    choose(checkFile, JSON.stringify({ ...receipt, ...change }));
    expect(await screen.findByText("Cannot read CLI receipt")).toBeVisible();
    expect(screen.queryByText("Receipt fields match")).toBeNull();
    expect(screen.queryByText("525 ms")).toBeNull();
    expect(document.body).not.toHaveTextContent("private-field");
  }
  const data = JSON.stringify(receipt);
  choose(checkFile, data.replace("{", '{"\\u006bind":"private-field",'));
  expect(await screen.findByText("Cannot read CLI receipt")).toBeVisible();
  const oversized = vi.fn();
  fireEvent.change(checkFile, { target: { files: [{ size: 4097, arrayBuffer: oversized }] } });
  expect(await screen.findByText("Cannot read CLI receipt")).toBeVisible();
  expect(oversized).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Clear receipt" }));
  expect(screen.getByText("525 ms")).toBeVisible();
});

it("rejects invalid UTF-8, a BOM and truncated reads before comparing the receipt", async () => {
  const text = JSON.stringify(receiptFor(JSON.stringify(report())));
  const file = (data: Uint8Array<ArrayBuffer>, size = data.length) =>
    ({ size, arrayBuffer: async () => data.buffer }) as File;
  const raw = new TextEncoder().encode(text);
  await expect(openReceipt(file(raw, raw.length + 1))).rejects.toThrow();
  await expect(openReceipt(file(new TextEncoder().encode("\ufeff" + text)))).rejects.toThrow();
  await expect(openReceipt(file(new Uint8Array([...raw, 0xff])))).rejects.toThrow();
  await expect(openReceipt(file(new TextEncoder().encode(text.padEnd(4096))))).resolves.toEqual(
    JSON.parse(text),
  );
});

it("does not let a receipt unblock a conflicting manual fingerprint, even when cleared", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report());
  const receipt = screen.getByLabelText("CLI receipt JSON");
  const field = screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" });
  fireEvent.change(field, { target: { value: "8".repeat(64) } });
  choose(input, raw);
  choose(receipt, JSON.stringify(receiptFor(raw)));
  await screen.findByText("Receipt fields match");
  expect(screen.getByText("File SHA-256 mismatch")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Clear receipt" }));
  expect(field).toHaveValue("8".repeat(64));
  expect(screen.queryByText("525 ms")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Clear fingerprint" }));
  expect(screen.getByText("525 ms")).toBeVisible();
});

it("blocks printing during a receipt read and ignores superseded and cleared reads", async () => {
  const input = openViewer();
  const raw = JSON.stringify(report());
  const checkFile = screen.getByLabelText("CLI receipt JSON");
  const data = JSON.stringify(receiptFor(raw));
  const bytes = new TextEncoder().encode(data);
  let resolve!: (value: ArrayBuffer) => void;
  const file = {
    size: bytes.length,
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((done) => {
        resolve = done;
      }),
  };
  const delay = () => fireEvent.change(checkFile, { target: { files: [file] } });
  choose(input, raw);
  await screen.findByText("525 ms");
  delay();
  expect(screen.getByText("Reading CLI receipt…")).toBeVisible();
  expect(screen.queryByText("525 ms")).toBeNull();
  choose(checkFile, "{}");
  await act(async () => resolve(bytes.buffer));
  expect(screen.getByText("Cannot read CLI receipt")).toBeVisible();
  delay();
  fireEvent.click(screen.getByRole("button", { name: "Clear report" }));
  await act(async () => resolve(bytes.buffer));
  expect(screen.getByText("Receipt not compared")).toBeVisible();
  expect(screen.queryByText("525 ms")).toBeNull();
  delay();
  choose(input, raw + "\n");
  await act(async () => resolve(bytes.buffer));
  expect(await screen.findByText("Receipt mismatch")).toBeVisible();
  expect(screen.queryByText("525 ms")).toBeNull();
});

it("puts actionable changes ahead of case details and keeps the CLI attention order", async () => {
  const input = openViewer();
  const r = report();
  const first = r.cases[0];
  const second = {
    ...first,
    current: 2,
    previous: 2,
    previous_report_sha256: "6".repeat(64),
    current_report_sha256: "7".repeat(64),
    change_sha256: "8".repeat(64),
    review: "UPDATED",
  };
  const cpu = {
    ...first.changes[0],
    metric: "cpu",
    action: "REVIEW_CPU",
    result: "WORSENED",
    from: 2000,
    to: 3800,
    target: { min: 0, max: 8500, unit: "bp" },
    previous_sources: { resources: "c".repeat(64) },
    current_sources: { resources: "d".repeat(64) },
  };
  choose(
    input,
    JSON.stringify({
      ...r,
      attention: [2, 1],
      cases: [first, { ...second, changes: [cpu, ...second.changes] }],
    }),
  );
  const plan = await screen.findByRole("region", { name: "Checks and retests" });
  const rows = within(plan).getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent("#2");
  expect(rows[0]).toHaveTextContent("Breach recurred · Successful p95 ≤ 500 ms");
  expect(rows[0]).toHaveTextContent("Worsened · Peak CPU ≤ 85%");
  expect(rows[0]).toHaveTextContent("Service · Resources");
  expect(rows[0].textContent!.indexOf("Successful p95")).toBeLessThan(
    rows[0].textContent!.indexOf("Peak CPU"),
  );
  expect(rows[1]).toHaveTextContent("Prior review missing");
  expect(plan).not.toHaveTextContent("a".repeat(64));
  fireEvent.click(within(rows[0]).getByRole("button", { name: "View case #2" }));
  expect(screen.getByRole("article", { name: "Current case #2" })).toHaveFocus();
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "pending" } });
  expect(rows[0]).toHaveClass("review-filtered");
  expect(rows[1]).not.toHaveClass("review-filtered");
});

it("keeps a current recurrence visible when an earlier evidence gap prevents comparison", async () => {
  const input = openViewer();
  const r = report();
  Object.assign(r.cases[0], {
    observation: "INCOMPARABLE",
    previous_status: "INCONCLUSIVE",
    previous_blockers: ["PROVENANCE", "after:events:LOSS", "after:events:EXCLUDED"],
    blockers: ["PREVIOUS_HELD"],
    next_action: "COLLECT_EVIDENCE",
    changes: [],
  });
  choose(input, JSON.stringify(r));
  const plan = await screen.findByRole("region", { name: "Checks and retests" });
  expect(plan).toHaveTextContent("Breach recurred");
  expect(plan).toHaveTextContent("Evidence gap");
  expect(plan).toHaveTextContent("Previous · After change · Events");
  expect(plan).toHaveTextContent("First detection offset");
  expect(plan).not.toHaveTextContent("Successful p95");
  expect(plan).not.toHaveTextContent("500 ms");
  expect(plan).not.toHaveTextContent("Re-measured");
});

it.each([
  ["after:service:MISSING", "After change · Service", "Probe success · Successful p95"],
  ["followup:resources:COVERAGE", "Follow-up · Resources", "Peak CPU · Peak memory"],
  ["before:egress:EMPTY", "Baseline · Egress", "PCAP match"],
  [
    "followup:DETECTION_UNCERTAIN",
    "Follow-up · Uncertain detection offset",
    "First detection offset",
  ],
  ["ledger:NO_CLOCK_PROOF", "Ledger · Missing clock proof", "Confirm clock alignment"],
  ["CHANGE_COUNT", "Change count uncertain", "Check the change ledger"],
  ["INGRESS_PROFILE", "Different ingress profiles", "PCAP match"],
] as const)(
  "uses the specific gap %s without fabricating a measured failure",
  async (reason, source, next) => {
    const input = openViewer();
    const r = report();
    Object.assign(r, { status: "INCONCLUSIVE" });
    Object.assign(r.cases[0], {
      observation: "INCOMPARABLE",
      current_status: "INCONCLUSIVE",
      current_blockers: ["PROVENANCE", reason],
      blockers: ["CURRENT_HELD"],
      current_action: "COLLECT_EVIDENCE",
      next_action: "COLLECT_EVIDENCE",
      changes: [],
    });
    choose(input, JSON.stringify(r));
    const plan = await screen.findByRole("region", { name: "Checks and retests" });
    expect(plan).toHaveTextContent(source);
    expect(plan).toHaveTextContent(next);
    expect(plan).not.toHaveTextContent("Breach recurred");
    expect(plan).not.toHaveTextContent("≤");
  },
);

it("separates a new breach from a return and a missing prior escalation", async () => {
  const input = openViewer();
  const r = report();
  const row = r.cases[0];
  Object.assign(row, {
    current_status: "REVIEW",
    previous_status: "REVIEW",
    current_action: "REVIEW_TREND",
    next_action: "REVIEW_TREND",
    escalation: "NOT_CARRIED",
  });
  row.changes[0].result = "NEW_BREACH";
  choose(input, JSON.stringify(r));
  const plan = await screen.findByRole("region", { name: "Checks and retests" });
  expect(plan).toHaveTextContent("New breach · Successful p95 ≤ 500 ms");
  expect(plan).toHaveTextContent("Escalation not carried forward");
  Object.assign(row.changes[0], { result: "BACK_IN_RANGE", from: 525, to: 290 });
  choose(input, JSON.stringify(r));
  const restored = await screen.findByRole("region", { name: "Checks and retests" });
  expect(restored).not.toHaveTextContent("New breach");
  expect(restored).not.toHaveTextContent("Worsened");
  expect(restored).toHaveTextContent("Back in range · Successful p95 ≤ 500 ms");
  expect(restored).toHaveTextContent("Escalation not carried forward");
});

// Each case is numbered in the current snapshot; historical numbering can differ.
function gapsReport() {
  const base = report();
  const cases = [1, 2, 3].map((current) => ({
    ...base.cases[0],
    current,
    previous: 4 - current,
    observation: "INCOMPARABLE",
    previous_report_sha256: String(current + 2).repeat(64),
    current_report_sha256: String(current + 5).repeat(64),
    change_sha256: "abc"[current - 1].repeat(64),
    review: current === 2 ? "UPDATED" : "PENDING",
    previous_status: "INCONCLUSIVE",
    current_status: "INCONCLUSIVE",
    current_action: "COLLECT_EVIDENCE",
    next_action: "COLLECT_EVIDENCE",
    changes: [],
    blockers: ["CURRENT_HELD", "PREVIOUS_HELD"],
    previous_blockers: ["after:events:EXCLUDED"],
    current_blockers: ["after:events:LOSS", "after:events:COVERAGE"],
  }));
  return { ...base, cases, status: "INCONCLUSIVE", attention: [3, 1, 2], pending: [1, 3] };
}

it("exports the visible recollection list with its original history digest, not sensitive fields", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[0].previous_blockers = ["after:events:LOSS", "before:service:EMPTY"];
  r.cases[1].current_blockers = ["before:ingress:CATALOG_SAMPLE"];
  r.cases[2].blockers.push("BASIS_CHANGED");
  const raw = JSON.stringify(r) + "\n";
  choose(input, raw);
  await screen.findByRole("region", { name: "Recollection priorities" });
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "pending" } });
  const save = vi.spyOn(files, "download").mockReturnValue(() => {});
  try {
    fireEvent.click(screen.getByRole("button", { name: "Download recollection list (JSON)" }));
    expect(save).toHaveBeenCalledOnce();
    const [text, type, filename] = save.mock.calls[0];
    expect([type, filename]).toEqual(["application/json", "ddospector-recollection.json"]);
    expect(text).toBe(
      canonical({
        kind: "offline_recollection_v1",
        scope: "OBSERVATIONS_ONLY",
        purpose: "REVIEW_ONLY",
        history_sha256: createHash("sha256").update(raw).digest("hex"),
        filter: "pending",
        file_fingerprint: "NOT_COMPARED",
        receipt_fields: "NOT_COMPARED",
        signatures_checked: false,
        defense_verdict: null,
        ranked: [{ rank: 1, source: "after:events", cases: [1], continuing: [1], added: [1] }],
        previous_only: [{ source: "before:service", cases: [1] }],
        withheld: [3],
        details: [
          {
            current: 3,
            previous: 1,
            comparison_blockers: ["CURRENT_HELD", "PREVIOUS_HELD", "BASIS_CHANGED"],
          },
          {
            current: 1,
            previous: 3,
            continuing: ["after:events:LOSS"],
            added: ["after:events:COVERAGE"],
            absent: ["before:service:EMPTY"],
          },
        ],
      }) + "\n",
    );
    expect(text).not.toContain("CATALOG_SAMPLE");
    expect(text).not.toContain("private.json");
  } finally {
    save.mockRestore();
  }
});

const downloadName = "Download recollection list (JSON)";
const exportButton = () => screen.queryByRole("button", { name: downloadName });

it("records matched checks separately and never exposes a list hidden by a pin or receipt", async () => {
  const input = openViewer();
  const raw = JSON.stringify(gapsReport());
  const pin = screen.getByLabelText("Expected file SHA-256 (optional)");
  const check = screen.getByLabelText("CLI receipt JSON");
  const receipt = receiptFor(raw);
  const retire = vi.fn();
  const save = vi.spyOn(files, "download").mockReturnValue(retire);
  try {
    choose(input, raw);
    await screen.findByRole("button", { name: downloadName });
    fireEvent.change(pin, { target: { value: receipt.history_sha256.toUpperCase() } });
    fireEvent.click(exportButton()!);
    expect(JSON.parse(String(save.mock.calls[0][0]))).toMatchObject({
      file_fingerprint: "MATCH",
      receipt_fields: "NOT_COMPARED",
      signatures_checked: false,
    });
    choose(check, JSON.stringify(receipt));
    expect(exportButton()).toBeNull();
    await screen.findByText("Receipt fields match");
    fireEvent.click(exportButton()!);
    const both = String(save.mock.calls[1][0]);
    expect(JSON.parse(both)).toMatchObject({
      file_fingerprint: "MATCH",
      receipt_fields: "MATCH",
      signatures_checked: false,
    });
    fireEvent.change(pin, { target: { value: "" } });
    fireEvent.click(exportButton()!);
    expect(JSON.parse(String(save.mock.calls[2][0]))).toMatchObject({
      file_fingerprint: "NOT_COMPARED",
      receipt_fields: "MATCH",
    });
    fireEvent.change(pin, { target: { value: "0".repeat(64) } });
    expect(exportButton()).toBeNull();
    fireEvent.change(pin, { target: { value: receipt.history_sha256 } });
    expect(exportButton()).toBeVisible();
    choose(check, JSON.stringify({ ...receipt, current_sha256: "f".repeat(64) }));
    await screen.findByText("Receipt mismatch");
    expect(exportButton()).toBeNull();
    expect(retire).toHaveBeenCalledTimes(3);
    expect(save).toHaveBeenCalledTimes(3);
  } finally {
    save.mockRestore();
  }
});

it("preserves synthetic exclusions without inventing a task and drops invisible or stale data", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.scope = "SYNTHETIC_REGRESSION_ONLY";
  for (const row of r.cases) {
    row.previous_blockers.push("SYNTHETIC");
    row.current_blockers = ["SYNTHETIC"];
  }
  r.cases[0].blockers.push("REUSED_FOLLOWUP");
  choose(input, JSON.stringify(r));
  const save = vi.spyOn(files, "download").mockReturnValue(() => {});
  try {
    fireEvent.click(await screen.findByRole("button", { name: downloadName }));
    const text = String(save.mock.calls[0][0]);
    expect(JSON.parse(text)).toMatchObject({
      scope: "SYNTHETIC_REGRESSION_ONLY",
      filter: "all",
      ranked: [],
      previous_only: [{ source: "after:events", cases: [3, 2] }],
      withheld: [1],
      defense_verdict: null,
    });
    expect(() => decodeHistory(new TextEncoder().encode(text))).toThrow();
    fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "alert" } });
    expect(exportButton()).toBeNull();
    fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "all" } });
    expect(exportButton()).toBeVisible();
    choose(input, JSON.stringify(report()));
    expect(exportButton()).toBeNull();
    await screen.findByText("525 ms");
    expect(exportButton()).toBeNull();
  } finally {
    save.mockRestore();
  }
});

it("shows a local error on download failure and allows a clean retry", async () => {
  const input = openViewer();
  choose(input, JSON.stringify(gapsReport()));
  const retire = vi.fn();
  const save = vi
    .spyOn(files, "download")
    .mockReturnValue(retire)
    .mockImplementationOnce(() => {
      throw Error("private.json rejected");
    });
  try {
    const button = await screen.findByRole("button", { name: downloadName });
    fireEvent.click(button);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not start the download");
    expect(document.body).not.toHaveTextContent("private.json");
    fireEvent.click(button);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
    fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "pending" } });
    expect(retire).toHaveBeenCalledOnce();
  } finally {
    save.mockRestore();
  }
});

it("ranks recollection targets by distinct current cases, then by recurring cases", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[0].previous_blockers = ["after:events:LOSS", "followup:resources:LOSS"];
  r.cases[0].current_blockers.push("followup:resources:LOSS", "before:service:EMPTY");
  r.cases[1].previous_blockers = ["after:events:LOSS", "after:events:COVERAGE"];
  r.cases[2].current_blockers.push("followup:resources:LOSS", "before:service:EMPTY");
  choose(input, JSON.stringify(r));
  await screen.findByRole("region", { name: "History comparison" });
  const panel = screen.getByRole("region", { name: "Recollection priorities" });
  const groups = within(panel).getAllByRole("group");
  expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
    "After change · Events",
    "Follow-up · Resources",
    "Baseline · Service",
  ]);
  expect(groups[0]).toHaveTextContent("3 cases");
  expect(groups[0]).toHaveTextContent("Still reported: 2");
  expect(groups[0]).toHaveTextContent("Newly reported: 2");
  expect(
    within(groups[0])
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["#3", "#1", "#2"]);
  fireEvent.click(within(groups[0]).getAllByRole("button")[0]);
  expect(screen.getByRole("article", { name: "Current case #3" })).toHaveFocus();
});

it("separates earlier-only reasons and withheld comparisons from current priorities", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[0].previous_blockers = ["before:service:LOSS", "before:service:EXCLUDED"];
  r.cases[0].current_blockers = ["FOLLOWUP_TIME", "after:service:LOSS", "followup:service:LOSS"];
  r.cases[1].blockers.push("FOLLOWUP_TIME");
  r.cases[2].blockers.push("BASIS_CHANGED");
  choose(input, JSON.stringify(r));
  const panel = await screen.findByRole("region", { name: "Recollection priorities" });
  expect(
    within(panel)
      .getAllByRole("group")
      .map((g) => g.getAttribute("aria-label")),
  ).toEqual(["After change · Service", "Follow-up · Service"]);
  expect(panel).toHaveTextContent("Previous only · not ranked");
  expect(panel).toHaveTextContent("Baseline · Service: #1");
  expect(panel).not.toHaveTextContent("#1, #1");
  expect(panel).toHaveTextContent("Comparison withheld · not ranked: #3, #2");
  expect(panel).not.toHaveTextContent("Events");
});

it("recalculates ranks after filtering, including ties in attention order", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[0].previous_blockers = ["after:events:LOSS"];
  r.cases[1].previous_blockers = ["after:events:LOSS"];
  r.cases[2].previous_blockers = ["followup:events:LOSS"];
  r.cases[2].current_blockers = ["followup:events:LOSS"];
  choose(input, JSON.stringify(r));
  const panel = await screen.findByRole("region", { name: "Recollection priorities" });
  const groups = () => within(panel).getAllByRole("group");
  expect(groups()[0]).toHaveTextContent("1. After change · Events");
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "pending" } });
  expect(groups()[0]).toHaveTextContent("1. Follow-up · Events");
  expect(groups()[1]).toHaveTextContent("2. After change · Events");
  expect(groups()[1]).toHaveTextContent("Still reported: 1");
  expect(
    within(panel)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual([downloadName, "#3", "#1"]);
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "gaps" } });
  expect(groups()).toHaveLength(1);
  expect(groups()[0]).toHaveTextContent("2 cases");
});

it("keeps exclusions visible without a ranked target and clears them on replacement", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.scope = "SYNTHETIC_REGRESSION_ONLY";
  for (const row of r.cases) {
    row.previous_blockers.push("SYNTHETIC");
    row.current_blockers = ["SYNTHETIC"];
  }
  r.cases[0].blockers.push("REUSED_FOLLOWUP");
  choose(input, JSON.stringify(r));
  await screen.findByRole("region", { name: "History comparison" });
  const panel = screen.getByRole("region", { name: "Recollection priorities" });
  expect(within(panel).queryByRole("group")).toBeNull();
  expect(panel).toHaveTextContent("Synthetic only");
  expect(panel).toHaveTextContent("No current reasons to rank");
  expect(panel).toHaveTextContent("After change · Events: #3, #2");
  expect(panel).toHaveTextContent("Comparison withheld · not ranked: #1");
  expect(panel).toHaveTextContent("does not prove resolution");
  choose(input, JSON.stringify(report()));
  await screen.findByText("525 ms");
  expect(screen.queryByRole("region", { name: "Recollection priorities" })).toBeNull();
});

it("distinguishes continuing, newly listed and no longer listed source reasons per matched case", async () => {
  const input = openViewer();
  const r = gapsReport();
  const row = r.cases[0];
  row.previous_blockers = ["PROVENANCE", "followup:events:LOSS", "followup:service:NO_COVERAGE"];
  row.current_blockers = ["PROVENANCE", "followup:service:COVERAGE", "followup:events:LOSS"];
  choose(input, JSON.stringify(r));
  const detail = await screen.findByRole("article", { name: "Current case #1" });
  const comparison = within(detail).getByRole("region", { name: "Source gap changes" });
  expect(comparison).toHaveTextContent("Previous #3 → Current #1");
  const sections = within(comparison).getAllByRole("group");
  expect(sections).toHaveLength(3);
  expect(sections[0]).toHaveTextContent("Still reported · 1");
  expect(sections[0]).toHaveTextContent(
    "Follow-up · Events · Missing samples or loss count unknown",
  );
  expect(sections[1]).toHaveTextContent("Newly reported · 1");
  expect(sections[1]).toHaveTextContent("Follow-up · Service · Incomplete coverage");
  expect(sections[2]).toHaveTextContent("No longer reported · 1");
  expect(sections[2]).toHaveTextContent("Follow-up · Service · Coverage unknown");
  expect(comparison).toHaveTextContent("does not prove resolution");
  expect(within(detail).getAllByText("followup:events:LOSS")).toHaveLength(1);
  expect(comparison).not.toHaveTextContent("PROVENANCE");
  expect(detail).toHaveTextContent("Earlier result inconclusive");
  expect(detail).toHaveTextContent("Insufficient provenance");
});

it.each(["BASIS_CHANGED", "FOLLOWUP_TIME", "REUSED_FOLLOWUP", "DETECTION_TREND"])(
  "keeps both sets of evidence but withholds transitions on %s",
  async (reason) => {
    const input = openViewer();
    const r = gapsReport();
    r.cases[0].blockers.push(reason);
    choose(input, JSON.stringify(r));
    const detail = await screen.findByRole("article", { name: "Current case #1" });
    expect(within(detail).queryByRole("region", { name: "Source gap changes" })).toBeNull();
    expect(detail).toHaveTextContent("Source comparison withheld");
    expect(detail).toHaveTextContent(reason);
    expect(detail).toHaveTextContent("after:events:EXCLUDED");
    expect(detail).toHaveTextContent("after:events:LOSS");
    expect(detail).not.toHaveTextContent("No longer reported");
  },
);

it("does not compare a removed case with a new case reusing its number, or count a replay", async () => {
  const input = openViewer();
  const r = gapsReport();
  const first = r.cases[0];
  Object.assign(first, {
    previous: 1,
    observation: "UNCHANGED",
    blockers: [],
    previous_blockers: first.current_blockers,
    previous_report_sha256: first.current_report_sha256,
  });
  Object.assign(r.cases[2], {
    observation: "ADDED",
    previous: null,
    previous_report_sha256: null,
    previous_status: null,
    previous_blockers: [],
    blockers: [],
  });
  choose(input, JSON.stringify({ ...r, added: [3], removed: [3] }));
  const panel = await screen.findByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("Missing from current report: #3");
  expect(panel).toHaveTextContent("Absence does not mean resolution");
  expect(within(panel).getAllByRole("region", { name: "Source gap changes" })).toHaveLength(1);
  const replay = within(panel).getByRole("article", { name: "Current case #1" });
  expect(replay).toHaveTextContent("Not a new measurement");
  expect(within(replay).getAllByText("after:events:LOSS")).toHaveLength(1);
  expect(replay).not.toHaveTextContent("Still reported");
  const added = within(panel).getByRole("article", { name: "Current case #3" });
  expect(added).toHaveTextContent("New case · no baseline");
  expect(added).not.toHaveTextContent("Newly reported");
  const priorities = within(panel).getByRole("region", { name: "Recollection priorities" });
  expect(
    within(priorities)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual([downloadName, "#2"]);
});

it("compares exact phase and source codes, never a shortened preview or a generic hold", async () => {
  const input = openViewer();
  const r = gapsReport();
  const row = r.cases[0];
  row.previous_blockers = [
    "ledger:CLOCK_LIMIT",
    "MISSING_METRIC",
    "SAMPLE_TIMES",
    "before:service:LOSS",
    "after:events:LOSS",
  ];
  row.current_blockers = [
    "ledger:CLOCK_LIMIT",
    "MISSING_METRIC",
    "SAMPLE_TIMES",
    "after:service:LOSS",
    "before:events:LOSS",
  ];
  r.cases[1].current_blockers = ["MISSING_METRIC"];
  r.cases[1].previous_blockers = ["ledger:NO_CLOCK_PROOF"];
  choose(input, JSON.stringify(r));
  const detail = await screen.findByRole("article", { name: "Current case #1" });
  const changes = within(detail).getByRole("region", { name: "Source gap changes" });
  expect(changes).not.toHaveTextContent("Still reported");
  expect(changes).not.toHaveTextContent("CLOCK_LIMIT");
  expect(changes).toHaveTextContent("Newly reported · 2");
  expect(changes).toHaveTextContent("No longer reported · 2");
  expect(screen.getByRole("article", { name: "Current case #2" })).not.toHaveTextContent(
    "Source gap changes",
  );
});

it("keeps a current recurrence and an earlier-only gap separate, without claiming resolution", async () => {
  const input = openViewer();
  const r = report();
  Object.assign(r.cases[0], {
    observation: "INCOMPARABLE",
    changes: [],
    blockers: ["PREVIOUS_HELD"],
    previous_status: "INCONCLUSIVE",
    previous_blockers: ["followup:events:LOSS"],
    next_action: "COLLECT_EVIDENCE",
  });
  choose(input, JSON.stringify(r));
  const detail = await screen.findByRole("article", { name: "Current case #1" });
  expect(detail).toHaveTextContent("Breach recurred");
  expect(detail).toHaveTextContent("No longer reported · 1");
  expect(detail).toHaveTextContent("Not comparable");
  expect(detail).not.toHaveTextContent("Back in range");
  expect(detail).toHaveTextContent("does not prove resolution");
  fireEvent.click(screen.getByRole("button", { name: "한국어" }));
  expect(detail).toHaveTextContent("현재 미보고 · 1");
  expect(detail).toHaveTextContent("현재 미보고는 해결을 뜻하지 않습니다");
});

it("filters by source reason differences without counting identical sets or ineligible cases", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[0].previous_blockers = [...r.cases[0].current_blockers].reverse();
  r.cases[1].blockers.push("BASIS_CHANGED");
  choose(input, JSON.stringify(r));
  await screen.findByRole("region", { name: "History comparison" });
  expect(screen.getByRole("option", { name: "Source reasons changed" })).toBeVisible();
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "gaps" } });
  for (const i of [1, 2, 3]) {
    const detail = screen.getByRole("article", { name: `Current case #${i}` });
    expect(detail.parentElement?.classList.contains("review-filtered")).toBe(i !== 3);
  }
});

it("groups shared source gaps by phase and role, preserving attention order and review sides", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.cases[1].previous_blockers = ["ledger:CLOCK_LIMIT"];
  r.cases[2].current_blockers = ["after:events:MISSING"];
  choose(input, JSON.stringify(r));
  await screen.findByRole("region", { name: "History comparison" });
  const plan = screen.getByRole("region", { name: "Shared evidence gaps" });
  expect(within(plan).getAllByRole("heading", { level: 4 })).toHaveLength(1);
  expect(plan).toHaveTextContent("After change · Events");
  expect(plan).toHaveTextContent("3 cases");
  const links = within(plan).getAllByRole("button");
  expect(links.map((button) => button.textContent)).toEqual(["#3", "#1", "#2"]);
  expect(plan).toHaveTextContent("Previous #1 · Excluded records");
  expect(plan).toHaveTextContent("Current · Source missing");
  expect(plan).not.toHaveTextContent("Clock error");
  fireEvent.click(links[0]);
  expect(screen.getByRole("article", { name: "Current case #3" })).toHaveFocus();
});

it("orders gaps by collection phase and keeps filtered groups separate from printable ones", async () => {
  const input = openViewer();
  const r = gapsReport();
  for (const row of r.cases) {
    row.previous_blockers = ["ledger:NO_CLOCK_PROOF"];
    row.current_blockers.push("before:service:LOSS", "after:service:MISSING");
  }
  r.cases[1].current_blockers = ["before:service:EXCLUDED", "after:service:COVERAGE"];
  r.cases[0].current_blockers.push("followup:service:EMPTY");
  choose(input, JSON.stringify(r));
  const plan = await screen.findByRole("region", { name: "Shared evidence gaps" });
  const headings = within(plan).getAllByRole("heading", { level: 4 });
  expect(headings).toHaveLength(3);
  expect(headings[0]).toHaveTextContent("Baseline · Service");
  expect(plan).not.toHaveTextContent("Follow-up");
  expect(plan).not.toHaveTextContent("Ledger");
  expect(plan).not.toHaveTextContent("a".repeat(64));
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "pending" } });
  expect(
    within(plan)
      .getByRole("heading", { name: /After change · Service/ })
      .closest("section"),
  ).toHaveTextContent("2 cases");
  expect(
    within(plan)
      .getByRole("heading", { name: /Baseline/ })
      .closest("section"),
  ).toHaveTextContent("2 cases");
  fireEvent.change(screen.getByLabelText("Show cases"), { target: { value: "alert" } });
  expect(plan).toHaveClass("review-filtered");
});

it("does not pool different phases, source roles or two snapshots of just one case", async () => {
  const input = openViewer();
  const r = gapsReport();
  for (const row of r.cases) {
    const code = ["after:events:LOSS", "before:events:LOSS", "after:resources:LOSS"][
      row.current - 1
    ];
    row.current_blockers = [code, "after:NO_CLOCK_PROOF", "MISSING_METRIC"];
    row.previous_blockers = [code, "after:DETECTION_UNCERTAIN"];
  }
  choose(input, JSON.stringify(r));
  await screen.findByRole("region", { name: "Checks and retests" });
  expect(screen.queryByRole("region", { name: "Shared evidence gaps" })).toBeNull();
});

it("counts unchanged sources once, includes added cases and never substitutes a removed case", async () => {
  const input = openViewer();
  const r = gapsReport();
  const one = r.cases[0];
  Object.assign(one, {
    observation: "UNCHANGED",
    blockers: [],
    previous_blockers: one.current_blockers,
    previous_report_sha256: one.current_report_sha256,
  });
  Object.assign(r.cases[2], {
    observation: "ADDED",
    previous: null,
    previous_report_sha256: null,
    previous_status: null,
    previous_blockers: [],
    blockers: [],
  });
  r.cases[1].previous_blockers = ["PROVENANCE"];
  r.cases[1].current_blockers = ["PROVENANCE"];
  choose(input, JSON.stringify({ ...r, added: [3], removed: [1] }));
  const plan = await screen.findByRole("region", { name: "Shared evidence gaps" });
  expect(plan).toHaveTextContent("Both reviews · Previous #3");
  expect(plan).not.toHaveTextContent("Previous #1");
  expect(
    within(plan)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["#3", "#1"]);
  fireEvent.change(screen.getByRole("textbox", { name: "Expected file SHA-256 (optional)" }), {
    target: { value: "a".repeat(64) },
  });
  expect(plan).not.toBeInTheDocument();
});

it("keeps source gaps beyond the three-item triage preview and labels synthetic scope", async () => {
  const input = openViewer();
  const r = gapsReport();
  r.scope = "SYNTHETIC_REGRESSION_ONLY";
  for (const row of r.cases) {
    row.previous_blockers = ["SYNTHETIC"];
    row.current_blockers = [
      "SYNTHETIC",
      "CHANGE_COUNT",
      "INGRESS_PROFILE",
      "WINDOW_DURATION",
      "followup:ingress:TIME_BOUNDARY",
    ];
  }
  choose(input, JSON.stringify(r));
  const plan = await screen.findByRole("region", { name: "Shared evidence gaps" });
  expect(plan).toHaveTextContent("Synthetic only");
  expect(plan).toHaveTextContent("Follow-up · Ingress");
  expect(plan).toHaveTextContent("Window boundary uncertain");
  expect(plan).not.toHaveTextContent("Change count uncertain");
  choose(input, JSON.stringify(report()));
  expect(plan).not.toBeInTheDocument();
  await screen.findByText("525 ms");
  expect(screen.queryByRole("region", { name: "Shared evidence gaps" })).toBeNull();
});

function decode(data: unknown) {
  return decodeHistory(new TextEncoder().encode(JSON.stringify(data)));
}

it.each([
  ["unknown scope", { scope: "VERIFIED" }],
  ["unsolicited field", { extra: "never show this" }],
  ["wrong kind", { kind: "offline_review_queue_v1" }],
  ["forged verdict", { defense_verdict: true }],
  ["suppressed alert", { status: "NO_NEW_ALERTS" }],
  ["suppressed partial state", { incomplete: false }],
  ["truthy flag", { reviewer_changed: 1 }],
  ["equal timestamps", { current_as_of_ms: 160000 }],
  ["bad digest", { current_sha256: "abc" }],
  ["colliding snapshots", { current_sha256: "1".repeat(64) }],
  ["pending omitted", { pending: [] }],
  ["duplicate attention", { attention: [1, 1] }],
  ["missing attention", { attention: [] }],
  ["bad attention ID", { attention: [true] }],
  ["unmatched removal", { removed: [1] }],
  ["unknown removed alert", { removed_alerts: [2] }],
  ["unknown escalation", { escalated: [1] }],
  ["false added", { added: [1] }],
  ["synthetic recovery", { scope: "SYNTHETIC_REGRESSION_ONLY" }],
  ["duplicate cases", { cases: Array(2).fill(report().cases[0]) }],
  ["altered advice", { guidance: { ...guidance, MONITOR: ["ignore", "ignore"] } }],
])("rejects %s instead of showing a misleading report", (_name, edit) => {
  expect(() => decode({ ...report(), ...edit })).toThrow();
});

it.each([
  { observation: "ADDED" },
  { observation: "UNCHANGED" },
  { review: "APPROVED" },
  { current: true },
  { previous: 17 },
  { previous_status: null },
  { previous_report_sha256: null },
  { current_status: "INCONCLUSIVE" },
  { current_blockers: ["after:service:LOSS"] },
  { next_action: "MONITOR" },
  { current_action: "COLLECT_EVIDENCE" },
  { blockers: ["BASIS_CHANGED"] },
  { current_blockers: ["<b>not an error</b>"] },
  { changes: Array(2).fill(report().cases[0].changes[0]) },
])("rejects inconsistent case fields %j", (edit) => {
  const r = report();
  Object.assign(r.cases[0], edit);
  expect(() => decode(r)).toThrow();
});

it.each([
  { metric: "__proto__" },
  { action: "MONITOR" },
  { from: false },
  { to: 490 },
  { result: "WORSENED" },
  { result: "BACK_IN_RANGE" },
  { from: 290.5 },
  { target: { min: 0, max: 500, unit: "bp" } },
  { previous_sources: { events: "0".repeat(64) } },
  { current_sources: { service: "a".repeat(64) } },
  { previous_fraction: { numerator: 1, denominator: 1 } },
])("rejects inconsistent metric fields %j", (edit) => {
  const r = report();
  Object.assign(r.cases[0].changes[0], edit);
  expect(() => decode(r)).toThrow();
});

it.each(["rotation", "raised", "first", "past", "current"])(
  "rejects contradictory history: %s",
  (kind) => {
    const r = report();
    const row = r.cases[0];
    if (kind === "rotation" || kind === "raised") {
      Object.assign(row, {
        changes: [],
        observation: "UNCHANGED",
        previous_report_sha256: row.current_report_sha256,
        previous_status: row.current_status,
        review: "UNCHANGED",
      });
      r.reviewer_changed = kind === "rotation";
      if (kind === "raised") Object.assign(row, { escalation: "RAISED" });
    } else if (kind === "first") {
      Object.assign(row, { review: "NEWLY_REVIEWED", escalation: "ONGOING" });
    } else {
      const entry = row.changes[0];
      Object.assign(
        entry,
        kind === "past"
          ? { result: "BACK_IN_RANGE", from: 525, to: 290 }
          : { result: "WORSENED", from: 520 },
      );
      Object.assign(row, {
        current_status: "REPEATED_RETURN",
        current_action: "MONITOR",
        next_action: kind === "past" ? "MONITOR" : "REVIEW_TREND",
      });
      if (kind === "past") r.status = "INCONCLUSIVE";
      else row.previous_status = "REVIEW";
    }
    if (row.review !== "REVIEW_MISSING") r.pending = [];
    if (row.escalation !== "NONE") Object.assign(r, { escalated: [1] });
    r.incomplete = !!r.pending.length;
    expect(() => decode(r)).toThrow();
  },
);

it.each(["REPEATED_RETURN", "REVIEW"])(
  "requires evidence when a comparable %s becomes a recurrence",
  (previous) => {
    const r = report();
    const row = r.cases[0];
    row.previous_status = previous;
    expect(decode(r)).toEqual(r);
    row.changes = [];
    expect(() => decode(r)).toThrow();
  },
);

it("does not accept a new breach as evidence of recurrence", () => {
  const r = report();
  const row = r.cases[0];
  row.changes[0].result = "NEW_BREACH";
  expect(() => decode(r)).toThrow();
});

it("allows a persistent recurrence but requires a crossing when it ends", () => {
  const r = report();
  const row = r.cases[0];
  row.previous_status = "RECURRENCE";
  row.changes = [];
  expect(decode(r)).toEqual(r);
  Object.assign(row, {
    current_status: "REVIEW",
    current_action: "REVIEW_TREND",
    next_action: "REVIEW_TREND",
  });
  expect(() => decode(r)).toThrow();
  row.changes = [{ ...report().cases[0].changes[0], result: "BACK_IN_RANGE", from: 525, to: 290 }];
  expect(decode(r)).toEqual(r);
});

it("does not silently drop a worsening after repeated return", () => {
  const r = report();
  const row = r.cases[0];
  Object.assign(row, {
    current_status: "REVIEW",
    current_action: "REVIEW_TREND",
    next_action: "REVIEW_TREND",
  });
  Object.assign(row.changes[0], { result: "WORSENED", to: 400 });
  expect(decode(r)).toEqual(r);
  row.changes = [];
  expect(() => decode(r)).toThrow();
});

it.each(["previous_sources", "current_sources"] as const)(
  "requires a single digest per source in %s, even across metrics",
  (side) => {
    const r = report();
    const row = r.cases[0];
    const latency = row.changes[0];
    const availability = {
      ...latency,
      metric: "availability",
      action: "CHECK_SERVICE",
      from: 10000,
      to: 7500,
      target: { min: 9900, max: 10000, unit: "bp" },
      previous_fraction: { numerator: 4, denominator: 4 },
      current_fraction: { numerator: 3, denominator: 4 },
    };
    const cpu = {
      ...latency,
      metric: "cpu",
      action: "REVIEW_CPU",
      from: 2000,
      to: 9300,
      target: { min: 0, max: 8500, unit: "bp" },
      previous_sources: { resources: "6".repeat(64) },
      current_sources: { resources: "7".repeat(64) },
    };
    const memory = { ...cpu, metric: "memory", action: "REVIEW_MEMORY" };
    const changes = [availability, latency, cpu, memory];
    Object.assign(row, { changes });
    expect(decode(r)).toEqual(r);
    availability[side] = { service: "c".repeat(64) };
    expect.soft(() => decode(r)).toThrow();
    availability[side] = latency[side];
    memory[side] = { resources: "d".repeat(64) };
    expect(() => decode(r)).toThrow();
  },
);

it("describes a retained escalation without asserting work has started", async () => {
  const input = openViewer();
  const r = report();
  Object.assign(r.cases[0], { review: "UPDATED", escalation: "ONGOING" });
  Object.assign(r, { incomplete: false, pending: [], escalated: [1] });
  choose(input, JSON.stringify(r));
  const panel = await screen.findByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("Escalation carried forward");
  fireEvent.click(screen.getByRole("button", { name: "한국어" }));
  expect(panel).toHaveTextContent("상위 검토 요청 유지");
});

it("checks unrounded ratios, sample counts and units", () => {
  const r = report();
  const change = r.cases[0].changes[0];
  Object.assign(change, {
    metric: "availability",
    action: "CHECK_SERVICE",
    from: 10000,
    to: 6666,
    target: { min: 9900, max: 10000, unit: "bp" },
    previous_fraction: { numerator: 3, denominator: 3 },
    current_fraction: { numerator: 2, denominator: 3 },
  });
  expect(decode(r)).toEqual(r);
  change.to++;
  expect(() => decode(r)).toThrow();
  change.to--;
  Object.assign(change, { current_fraction: { numerator: 4, denominator: 6 } });
  expect(() => decode(r)).toThrow();
});

it("rejects malformed text, duplicate keys and excess input, checking size before any file read", async () => {
  const text = JSON.stringify(report());
  const bytes = (s: string) => new TextEncoder().encode(s);
  expect(() => decodeHistory(bytes(text.replace("{", '{"kind":"x",')))).toThrow();
  expect(() => decodeHistory(new Uint8Array([0xff, 0x01]))).toThrow();
  expect(() => decodeHistory(bytes(text.padEnd(historyLimit + 1)))).toThrow();
  const arrayBuffer = vi.fn(async () => bytes(text).buffer);
  await expect(
    openHistory({ size: historyLimit + 1, arrayBuffer } as unknown as File),
  ).rejects.toThrow();
  expect(arrayBuffer).not.toHaveBeenCalled();
  await expect(openHistory({ size: 2, arrayBuffer } as unknown as File)).rejects.toThrow();
});

it("keeps newer errors visible after a superseded read and discards files on exit", async () => {
  const input = openViewer();
  const valid = new TextEncoder().encode(JSON.stringify(report()));
  let finish!: (bytes: ArrayBuffer) => void;
  const delayed = {
    size: valid.length,
    arrayBuffer: () =>
      new Promise<ArrayBuffer>((resolve) => {
        finish = resolve;
      }),
  };
  fireEvent.change(input, { target: { files: [delayed] } });
  expect(screen.getByText("Reading report…")).toBeVisible();
  choose(input, "invalid");
  expect(await screen.findByRole("alert")).toBeVisible();
  await act(async () => finish(valid.buffer));
  expect(screen.queryByRole("region", { name: "History comparison" })).toBeNull();
  choose(input, JSON.stringify(report()));
  expect(await screen.findByRole("region", { name: "History comparison" })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Back to comparison" }));
  fireEvent.click(screen.getByRole("button", { name: "Review history" }));
  expect(screen.queryByRole("region", { name: "History comparison" })).toBeNull();
});

it("separates an escalation that vanished from a removed case and explains signed evidence gaps", async () => {
  const input = openViewer();
  const r = report();
  const blockers = ["PROVENANCE", "SYNTHETIC", "after:events:LOSS"];
  Object.assign(r.cases[0], {
    changes: [],
    observation: "UNCHANGED",
    previous_report_sha256: r.cases[0].current_report_sha256,
    current_status: "INCONCLUSIVE",
    previous_status: "INCONCLUSIVE",
    previous_blockers: blockers,
    current_blockers: blockers,
    next_action: "COLLECT_EVIDENCE",
    current_action: "COLLECT_EVIDENCE",
    escalation: "NOT_CARRIED",
  });
  Object.assign(r, {
    scope: "SYNTHETIC_REGRESSION_ONLY",
    removed: [2],
    removed_alerts: [2],
    removed_escalations: [2],
  });
  choose(input, JSON.stringify(r));
  const panel = await screen.findByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("Synthetic only");
  const plan = within(panel).getByRole("region", { name: "Checks and retests" });
  expect(plan).toHaveTextContent("Synthetic only");
  expect(plan).toHaveTextContent("Not a new measurement");
  expect(within(plan).getAllByRole("listitem")).toHaveLength(1);
  expect(plan).not.toHaveTextContent("#2");
  expect(panel).toHaveTextContent("Previous and current · Evidence gaps");
  expect(within(panel).getAllByText("after:events:LOSS")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Choose another report" })).toBeVisible();
  expect(panel).toHaveTextContent("Escalation not carried forward");
  expect(panel).toHaveTextContent("Removed escalations: #2");
  expect(panel).toHaveTextContent("After change · Events · Missing samples");
  expect(panel).toHaveTextContent("Not a new measurement");
  expect(panel).not.toHaveTextContent("Back in range");
  fireEvent.click(screen.getByRole("button", { name: "Clear report" }));
  expect(panel).not.toBeInTheDocument();
});

it("renders normalized measures, actionable guidance and exact fractions without raw JSON", async () => {
  const input = openViewer();
  const r = report();
  const row = r.cases[0];
  const cpu = {
    ...row.changes[0],
    metric: "cpu",
    action: "REVIEW_CPU",
    result: "WORSENED",
    from: 2000,
    to: 3800,
    target: { min: 0, max: 8500, unit: "bp" },
    previous_sources: { resources: "6".repeat(64) },
    current_sources: { resources: "7".repeat(64) },
  };
  const match = {
    ...cpu,
    metric: "match",
    action: "CHECK_CAPTURE",
    result: "NEW_BREACH",
    from: 10000,
    to: 9000,
    target: { min: 9500, max: 10000, unit: "bp" },
    previous_fraction: { numerator: 10, denominator: 10 },
    current_fraction: { numerator: 9, denominator: 10 },
    previous_sources: { ingress: "8".repeat(64), egress: "9".repeat(64) },
    current_sources: { ingress: "c".repeat(64), egress: "d".repeat(64) },
  };
  choose(
    input,
    JSON.stringify({ ...r, cases: [{ ...row, changes: [row.changes[0], match, cpu] }] }),
  );
  const panel = await screen.findByRole("region", { name: "History comparison" });
  for (const label of [
    "20.00%",
    "38.00%",
    "85%",
    "9/10",
    "10/10",
    "Worsened",
    "New breach",
    "95–100%",
    "Needs attention",
  ])
    expect(panel).toHaveTextContent(label);
  expect(panel).not.toHaveTextContent("previous_fraction");
  expect(panel).toHaveTextContent(guidance.REVIEW_CPU[0]);
  expect(within(panel).getAllByText("Source fingerprints")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Print history / Save PDF" })).toBeEnabled();
});

it("never presents a file without listed changes as a new successful measurement", async () => {
  const input = openViewer();
  const r = report();
  const row = r.cases[0];
  Object.assign(row, {
    changes: [],
    observation: "UNCHANGED",
    current_report_sha256: row.previous_report_sha256,
    current_status: "REPEATED_RETURN",
    next_action: "MONITOR",
    current_action: "MONITOR",
    review: "UPDATED",
  });
  Object.assign(r, { status: "NO_NEW_ALERTS", incomplete: false, attention: [], pending: [] });
  choose(input, JSON.stringify(r));
  const panel = await screen.findByRole("region", { name: "History comparison" });
  expect(panel).toHaveTextContent("No new alerts");
  expect(screen.queryByRole("region", { name: "Checks and retests" })).toBeNull();
  expect(panel).toHaveTextContent("Not a new measurement");
  expect(panel).toHaveTextContent("Not a defense verdict");
  choose(input, "{}");
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(panel).not.toBeInTheDocument();
});
