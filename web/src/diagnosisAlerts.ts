// Only consume the verified in-memory result after the corresponding P3 file is durable.
import { canonical } from "./pages/scenarios/json";
import type { reviewBatch } from "./diagnosisBatch";
import type { openBinding } from "./diagnosisBinding";
import { digest, TrustError } from "./diagnosisTrust";
import { publish } from "./diagnosisPublication";

type Queue = Awaited<ReturnType<typeof reviewBatch>>["report"];
type Binding = ReturnType<ReturnType<typeof openBinding>["finish"]>["report"];
const actions = {
  RECURRENCE: "REVIEW_RECURRENCE",
  REVIEW: "REVIEW_TREND",
  REGISTER_MISMATCH: "CHECK_REGISTERS",
  EVIDENCE_GAP: "COLLECT_EVIDENCE",
} as const;
type Category = keyof typeof actions;
type Notice = { category: Category; metrics: string[]; reasons: string[] };
const unique = (items: string[]) => [...new Set(items)].sort();

function classify(row: Queue["cases"][number], binding: Binding["cases"][number]) {
  const notices: Notice[] = [];
  const recurrence = row.issues
    .filter((issue) => issue.result === "RECURRENCE")
    .map((issue) => issue.metric);
  const other = row.issues
    .filter((issue) => issue.result !== "RECURRENCE" && issue.result !== "REPEATED_RETURN")
    .map((issue) => issue.metric);
  // A recurrence usually worsens the same metric. Do not also flag it as a separate review.
  const review = unique([
    ...other,
    ...row.worsened.filter((metric) => !recurrence.includes(metric)),
  ]);
  if (recurrence.length)
    notices.push({ category: "RECURRENCE", metrics: unique(recurrence), reasons: [] });
  if (review.length) notices.push({ category: "REVIEW", metrics: review, reasons: [] });
  if (binding.mismatches.length)
    notices.push({
      category: "REGISTER_MISMATCH",
      metrics: [],
      reasons: unique(binding.mismatches),
    });
  const missing = unique([...row.blockers, ...binding.unknown]);
  if (missing.length) notices.push({ category: "EVIDENCE_GAP", metrics: [], reasons: missing });
  return notices;
}

export function publishAlerts(mailbox: string, queue: Queue, binding: Binding) {
  const alerts = [];
  for (const number of queue.review_order) {
    const row = queue.cases[number - 1];
    for (const notice of classify(row, binding.cases[number - 1])) {
      // Schedule, slot, and case position are delivery metadata, not part of the event identity.
      const body = Buffer.from(
        canonical({
          kind: "offline_alert_v1",
          dataset: queue.dataset,
          scope: binding.scope,
          report_sha256: row.report_sha256,
          ...notice,
          next_action: actions[notice.category],
          defense_verdict: null,
        }) + "\n",
      );
      const alert_id = digest(body);
      const ref = { case_number: number, alert_id, category: notice.category };
      // Each notification is independently recoverable. A collision must not hide other issues.
      try {
        alerts.push({ ...ref, state: publish(mailbox, alert_id, body) });
      } catch (error) {
        const reason = error instanceof TrustError ? error.message : "PUBLICATION_IO";
        alerts.push({ ...ref, state: "FAILED", reason });
      }
    }
  }
  return alerts;
}

// Many jobs can refer to one alert. Count a failure once and never mask it with a reuse.
export function countAlerts(rows: ReturnType<typeof publishAlerts>) {
  const states = new Map<string, string>();
  for (const { alert_id, state } of rows) {
    const prior = states.get(alert_id);
    if (!prior || state === "FAILED" || (prior === "REUSED" && state === "PUBLISHED"))
      states.set(alert_id, state);
  }
  const count = (state: string) => [...states.values()].filter((value) => value === state).length;
  return {
    distinct: states.size,
    published: count("PUBLISHED"),
    reused: count("REUSED"),
    failed: count("FAILED"),
  };
}
