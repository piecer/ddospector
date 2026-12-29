// This is a display-only projection. It cannot establish the authenticity of an export.
import type { compareReviews } from "../../diagnosisHistory";
import { sha256 } from "../../lib/sha256";
import { canonical, parseJSON } from "../scenarios/json";
import { guidance, rule } from "./diagnosis";
import { recordLimit } from "./capture";
import { maximum } from "./telemetry";

export type HistoryReport = ReturnType<typeof compareReviews>["report"];
export type HistoryCase = HistoryReport["cases"][number];
export type Difference = HistoryCase["changes"][number];
export const historyLimit = 512 * 1024;

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("INVALID_HISTORY");
}

function exact(value: unknown, keys: readonly string[]) {
  check(value && typeof value === "object" && !Array.isArray(value));
  check(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)));
}
function integer(n: number, max = 4294967295999, min = 0) {
  check(Number.isSafeInteger(n) && n >= min && n <= max);
}
function hash(value: unknown) {
  check(typeof value === "string" && /^[a-f0-9]{64}$/.test(value));
}
function numbers(items: number[], limit: number) {
  check(Array.isArray(items) && items.length <= limit && new Set(items).size === items.length);
  for (const n of items) integer(n, limit, 1);
}
function sameMembers(items: number[], expected: number[]) {
  check(items.length === expected.length && expected.every((n) => items.includes(n)));
}

function validateChange(change: Difference, row: HistoryCase) {
  exact(change, [
    "metric",
    "result",
    "action",
    "target",
    "from",
    "to",
    "previous_fraction",
    "current_fraction",
    "previous_sources",
    "current_sources",
  ]);
  const { metric, result, target, previous_fraction: a, current_fraction: b } = change;
  check(typeof metric === "string" && Object.hasOwn(rule, metric));
  check(change.action === rule[metric].action);
  const roles = rule[metric].evidence;
  const sources = [change.previous_sources, change.current_sources];
  for (const set of sources) {
    exact(set, roles);
    for (const role of roles) hash(set[role]);
  }
  const hashes = sources.flatMap((set) => Object.values(set));
  check(new Set(hashes).size === hashes.length);
  exact(target, ["min", "max", "unit"]);
  const ms = metric === "latency" || metric === "detection";
  const cap = ms ? maximum("latency_ms") : 10000;
  check(target.unit === (ms ? "ms" : "bp"));
  integer(target.min, cap);
  integer(target.max, cap, target.min);
  if (!ms) check(target.min % 100 === 0 && target.max % 100 === 0);
  if (metric === "availability") check(target.max === 10000);
  else if (metric !== "match") check(target.min === 0);
  for (const value of [change.from, change.to])
    integer(value, metric === "detection" ? undefined : cap);

  // Ratios in the file are truncated for display only. Recheck the exact fractions.
  const ratio = metric === "availability" || metric === "match";
  if (ratio) {
    check(a && b && a.denominator === b.denominator);
    for (const part of [a, b]) {
      exact(part, ["numerator", "denominator"]);
      integer(part.denominator, metric === "match" ? recordLimit : 10000, 1);
      integer(part.numerator, part.denominator, metric === "match" ? 0 : 1);
    }
    check(Math.floor((a.numerator * 10000) / a.denominator) === change.from);
    check(Math.floor((b.numerator * 10000) / b.denominator) === change.to);
  } else check(a === null && b === null);
  const scale = a?.denominator ?? 1;
  const from = a ? a.numerator * 10000 : change.from;
  const to = b ? b.numerator * 10000 : change.to;
  const distance = (v: number) => Math.max(0, target.min * scale - v, v - target.max * scale);
  const prior = distance(from),
    current = distance(to);
  // A repeated return requires every metric in that follow-up to be inside its limits.
  if (row.previous_status === "REPEATED_RETURN") check(prior === 0);
  if (row.current_status === "REPEATED_RETURN") check(current === 0);
  if (result === "WORSENED") {
    check(!!prior === !!current);
    check(metric === "match" ? current > prior : metric === "availability" ? to < from : to > from);
  } else if (result === "BACK_IN_RANGE") check(prior > 0 && current === 0);
  else check((result === "RECURRENCE" || result === "NEW_BREACH") && prior === 0 && current > 0);
}

const action = {
  REPEATED_RETURN: "MONITOR",
  RECURRENCE: "REVIEW_RECURRENCE",
  REVIEW: "REVIEW_TREND",
  INCONCLUSIVE: "COLLECT_EVIDENCE",
} as const;
const historyReasons = [
  "PREVIOUS_HELD",
  "CURRENT_HELD",
  "BASIS_CHANGED",
  "FOLLOWUP_TIME",
  "DETECTION_TREND",
  "REUSED_FOLLOWUP",
];
const seriesReasons = [
  "SOURCE_MISMATCH",
  "REUSED_INPUT",
  "SYNTHETIC",
  "CAPTURE_BASIS",
  "MISSING_METRIC",
  "INGRESS_COUNT",
  "NO_WINDOW",
  "WINDOW_ORDER",
  "WINDOW_DURATION",
  "SAMPLE_COUNT",
  "INGRESS_PROFILE",
  "EGRESS_WINDOW",
  "SAMPLE_TIMES",
  "PROVENANCE",
  "CHANGE_COUNT",
  "LEDGER_COVERAGE",
  "CHANGE_TIME",
  "FOLLOWUP_TIME",
];
function reasons(items: string[], comparison = false) {
  check(Array.isArray(items) && items.length <= 192 && new Set(items).size === items.length);
  for (const code of items) {
    check(typeof code === "string");
    if (comparison) check(historyReasons.includes(code));
    else
      check(
        seriesReasons.includes(code) ||
          /^(before|after|followup|ledger):(CLOCK_VALIDITY|NO_CLOCK_PROOF|CLOCK_LIMIT)$/.test(
            code,
          ) ||
          /^(before|after|followup):(DETECTION_UNCERTAIN|DETECTION_TREND)$/.test(code) ||
          /^(before|after|followup):(ingress|egress|service|events|resources):(MISSING|CATALOG_SAMPLE|EMPTY|LOSS|EXCLUDED|NO_COVERAGE|COVERAGE|TIME_BOUNDARY)$/.test(
            code,
          ),
      );
  }
}
function validateRow(
  row: HistoryCase,
  index: number,
  synthetic: boolean,
  reviewerChanged: boolean,
) {
  exact(row, [
    "previous",
    "current",
    "observation",
    "previous_report_sha256",
    "current_report_sha256",
    "previous_status",
    "current_status",
    "change_sha256",
    "next_action",
    "current_action",
    "escalation",
    "blockers",
    "previous_blockers",
    "current_blockers",
    "changes",
    "review",
  ]);
  check(row.current === index + 1);
  hash(row.change_sha256);
  hash(row.current_report_sha256);
  reasons(row.blockers, true);
  reasons(row.current_blockers);
  reasons(row.previous_blockers);
  check(typeof row.current_status === "string" && Object.hasOwn(action, row.current_status));
  check(row.current_action === action[row.current_status as keyof typeof action]);
  check((row.current_status === "INCONCLUSIVE") === !!row.current_blockers.length);
  check(["ADDED", "UNCHANGED", "LATER_FOLLOWUP", "INCOMPARABLE"].includes(row.observation));
  check(
    ["PENDING", "REVIEW_MISSING", "UPDATED", "NEWLY_REVIEWED", "UNCHANGED"].includes(row.review),
  );
  check(["NONE", "RAISED", "ONGOING", "NOT_CARRIED"].includes(row.escalation));
  if (row.escalation === "RAISED" || row.escalation === "ONGOING") check(!pending(row));
  if (row.escalation === "NOT_CARRIED")
    check(row.review === "REVIEW_MISSING" || row.review === "UPDATED");
  if (row.escalation === "ONGOING") check(row.review !== "NEWLY_REVIEWED");
  if (row.review === "UNCHANGED") {
    check(!reviewerChanged && row.observation === "UNCHANGED");
    check(row.escalation === "NONE" || row.escalation === "ONGOING");
  }
  if (synthetic) check(row.current_blockers.includes("SYNTHETIC"));
  if (row.previous === null) {
    check(row.observation === "ADDED" && row.previous_report_sha256 === null);
    check(row.previous_status === null && row.previous_blockers.length === 0);
    check(row.review === "NEWLY_REVIEWED" || row.review === "PENDING");
    check(row.escalation === "NONE" || row.escalation === "RAISED");
  } else {
    integer(row.previous, 16, 1);
    hash(row.previous_report_sha256);
    check(row.observation !== "ADDED");
    check(typeof row.previous_status === "string" && Object.hasOwn(action, row.previous_status));
    check((row.previous_status === "INCONCLUSIVE") === !!row.previous_blockers.length);
    if (synthetic) check(row.previous_blockers.includes("SYNTHETIC"));
    check(
      (row.previous_report_sha256 === row.current_report_sha256) ===
        (row.observation === "UNCHANGED"),
    );
    if (row.observation === "UNCHANGED") {
      check(row.previous_status === row.current_status);
      check(canonical(row.previous_blockers) === canonical(row.current_blockers));
    } else {
      check(row.blockers.includes("PREVIOUS_HELD") === !!row.previous_blockers.length);
      check(row.blockers.includes("CURRENT_HELD") === !!row.current_blockers.length);
    }
  }
  check((row.observation === "INCOMPARABLE") === !!row.blockers.length);
  check(Array.isArray(row.changes) && row.changes.length <= 6);
  if (row.observation !== "LATER_FOLLOWUP") check(!row.changes.length);
  // One file per source role and observation, even when two metrics use that file.
  const sources = new Map<string, Difference>();
  for (const change of row.changes) {
    validateChange(change, row);
    for (const role of rule[change.metric].evidence) {
      const seen = sources.get(role);
      if (seen) {
        check(seen.previous_sources[role] === change.previous_sources[role]);
        check(seen.current_sources[role] === change.current_sources[role]);
      } else sources.set(role, change);
    }
  }
  check(new Set(row.changes.map((change) => change.metric)).size === row.changes.length);
  const has = (kind: string) => row.changes.some((change) => change.result === kind);
  if (row.observation === "LATER_FOLLOWUP") {
    // Only the last observation can differ. A persistent recurrence need not cross again.
    const wasRecurring = row.previous_status === "RECURRENCE";
    const recurring = row.current_status === "RECURRENCE";
    if (!wasRecurring && recurring) check(has("RECURRENCE"));
    if (wasRecurring && !recurring) check(has("BACK_IN_RANGE"));
    if (row.previous_status === "REPEATED_RETURN") {
      check(recurring === has("RECURRENCE"));
      if (row.current_status === "REVIEW") check(has("NEW_BREACH") || has("WORSENED"));
    }
  }
  check(
    row.next_action ===
      (row.blockers.length
        ? "COLLECT_EVIDENCE"
        : has("RECURRENCE")
          ? "REVIEW_RECURRENCE"
          : row.current_action === "MONITOR" && has("WORSENED")
            ? "REVIEW_TREND"
            : row.current_action),
  );
}
const pending = (row: HistoryCase) => row.review === "PENDING" || row.review === "REVIEW_MISSING";
export const alertCase = (row: HistoryCase) =>
  row.escalation !== "NONE" ||
  row.current_status === "RECURRENCE" ||
  row.current_status === "REVIEW" ||
  row.changes.some((item) => item.result !== "BACK_IN_RANGE");
export const heldCase = (row: HistoryCase) =>
  row.current_status === "INCONCLUSIVE" || row.observation === "INCOMPARABLE";

export function decodeHistory(bytes: Uint8Array<ArrayBuffer>) {
  check(bytes.length && bytes.length <= historyLimit);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const report = parseJSON(text) as HistoryReport;
  exact(report, [
    "kind",
    "scope",
    "previous_sha256",
    "current_sha256",
    "previous_as_of_ms",
    "current_as_of_ms",
    "reviewer_changed",
    "status",
    "incomplete",
    "cases",
    "added",
    "attention",
    "escalated",
    "pending",
    "removed",
    "removed_alerts",
    "removed_escalations",
    "guidance",
    "defense_verdict",
  ]);
  check(report.kind === "offline_review_history_v1" && report.defense_verdict === null);
  const synthetic = report.scope === "SYNTHETIC_REGRESSION_ONLY";
  check(synthetic || report.scope === "OBSERVATIONS_ONLY");
  hash(report.previous_sha256);
  hash(report.current_sha256);
  check(
    report.previous_sha256 !== report.current_sha256 &&
      typeof report.reviewer_changed === "boolean",
  );
  integer(report.previous_as_of_ms);
  integer(report.current_as_of_ms);
  check(report.previous_as_of_ms < report.current_as_of_ms);
  check(canonical(report.guidance) === canonical(guidance));
  check(Array.isArray(report.cases) && report.cases.length > 0 && report.cases.length <= 16);
  const { cases, removed, removed_alerts, removed_escalations } = report;
  cases.forEach((row, i) => validateRow(row, i, synthetic, report.reviewer_changed));
  check(new Set(cases.map((r) => r.change_sha256)).size === cases.length);
  for (const list of [report.added, report.pending, report.attention, report.escalated])
    numbers(list, cases.length);
  for (const list of [removed, removed_alerts, removed_escalations]) numbers(list, 16);
  const old = [...removed, ...cases.flatMap((r) => (r.previous === null ? [] : [r.previous]))];
  check(old.length > 0 && old.length <= 16);
  numbers(old, old.length);
  check(
    removed_alerts.every((n) => removed.includes(n)) &&
      removed_escalations.every((n) => removed_alerts.includes(n)),
  );
  const ids = (test: (row: HistoryCase) => boolean) => cases.filter(test).map((r) => r.current);
  sameMembers(
    report.added,
    ids((r) => r.previous === null),
  );
  sameMembers(report.pending, ids(pending));
  sameMembers(
    report.escalated,
    ids((r) => r.escalation === "RAISED" || r.escalation === "ONGOING"),
  );
  sameMembers(
    report.attention,
    ids((r) => alertCase(r) || pending(r) || heldCase(r) || r.previous === null),
  );
  const incomplete = !!(
    report.pending.length ||
    report.added.length ||
    removed.length ||
    cases.some(heldCase)
  );
  const alert = removed_alerts.length > 0 || cases.some(alertCase);
  check(
    report.incomplete === incomplete &&
      report.status === (alert ? "ALERT" : incomplete ? "INCONCLUSIVE" : "NO_NEW_ALERTS"),
  );
  return report;
}

async function readBytes(file: File, limit: number) {
  check(file.size > 0 && file.size <= limit);
  const bytes = new Uint8Array(await file.arrayBuffer());
  check(bytes.byteLength === file.size);
  return bytes;
}

export async function openHistory(file: File) {
  const bytes = await readBytes(file, historyLimit);
  return { report: decodeHistory(bytes), digest: await sha256(bytes), size: bytes.byteLength };
}

const comparisonFields = [
  "history_bytes",
  "history_sha256",
  "previous_sha256",
  "current_sha256",
  "scope",
  "status",
  "incomplete",
] as const;
export type ReceiptField = (typeof comparisonFields)[number];
type Receipt = Pick<
  HistoryReport,
  "previous_sha256" | "current_sha256" | "scope" | "status" | "incomplete"
> & {
  history_bytes: number;
  history_sha256: string;
  kind: "offline_review_history_check_v1";
  byte_match: true;
  defense_verdict: null;
};

// The CLI receipt is not signed. Treat it as a separate claim, never as a replacement report.
export async function openReceipt(file: File) {
  const bytes = await readBytes(file, 4096);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const receipt = parseJSON(text) as Receipt;
  exact(receipt, ["kind", "byte_match", "defense_verdict", ...comparisonFields]);
  check(receipt.kind === "offline_review_history_check_v1");
  check(receipt.byte_match === true && receipt.defense_verdict === null);
  integer(receipt.history_bytes, historyLimit, 1);
  hash(receipt.history_sha256);
  hash(receipt.previous_sha256);
  hash(receipt.current_sha256);
  check(receipt.previous_sha256 !== receipt.current_sha256);
  check(receipt.scope === "OBSERVATIONS_ONLY" || receipt.scope === "SYNTHETIC_REGRESSION_ONLY");
  check(["ALERT", "NO_NEW_ALERTS", "INCONCLUSIVE"].includes(receipt.status));
  check(typeof receipt.incomplete === "boolean");
  return receipt;
}

export function receiptDifferences(doc: Awaited<ReturnType<typeof openHistory>>, receipt: Receipt) {
  const actual = { ...doc.report, history_bytes: doc.size, history_sha256: doc.digest };
  return comparisonFields.filter((key) => actual[key] !== receipt[key]);
}
