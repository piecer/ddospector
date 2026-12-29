// Only compare verified snapshots. Never import a previously rendered diagnosis as evidence.
import { checkReview } from "./diagnosisReview";
import type { Replay } from "./diagnosisBatch";
import {
  ambiguousDelay,
  digest,
  requireMatch,
  type HistoryBasis,
  type Read,
} from "./diagnosisTrust";
import { canonical } from "./pages/scenarios/json";
import { guidance, rule, target } from "./pages/runs/diagnosis";
import type { Metric } from "./pages/runs/projectSummary";

type Checked = Awaited<ReturnType<typeof checkReview>>;
type Record = Checked["report"];
type Item = Record["queue"]["cases"][number];
type Signed = Awaited<ReturnType<Replay>>;
type Snapshot = Awaited<ReturnType<typeof historySnapshot>>;
const fingerprint = (record: Record) => digest(new TextEncoder().encode(canonical(record) + "\n"));

export async function historySnapshot(
  read: Read,
  batch: string,
  signoff: string,
  dataset: "OBSERVATION" | "SYNTHETIC",
  replay: Replay,
) {
  const reports = new Map<string, { report: Signed; basis: HistoryBasis }>();
  const identities = new Set<string>();
  const inputs = new Set<string>();
  const result = await checkReview(
    read,
    batch,
    signoff,
    dataset,
    async (n, pin, group, source) => {
      requireMatch(group.assessor !== null);
      let basis: HistoryBasis | undefined;
      const report = await replay(
        n,
        pin,
        {
          ...group,
          onVerified: (value) => {
            basis = value;
          },
        },
        source,
      );
      requireMatch(basis);
      for (const phase of basis.identities) for (const id of phase) identities.add(id);
      for (const trial of report.trials)
        for (const file of Object.values(trial.evidence))
          if (file?.sha256) identities.add(file.sha256);
      reports.set(report.change.record_sha256, { report, basis });
      return report;
    },
    (files) => files.forEach((file) => inputs.add(file)),
  );
  inputs.add(fingerprint(result.report));
  return { ...result, reports, identities, inputs };
}

function conditions(previous: Snapshot, current: Snapshot, old: Item, item: Item) {
  const id = item.change.record_sha256;
  const a = previous.reports.get(id)!;
  const b = current.reports.get(id)!;
  const blockers: string[] = [];
  if (old.blockers.length) blockers.push("PREVIOUS_HELD");
  if (item.blockers.length) blockers.push("CURRENT_HELD");
  if (a.basis.anchor !== b.basis.anchor) blockers.push("BASIS_CHANGED");
  const earlier = a.report.provenance.windows[2];
  const later = b.report.provenance.windows[2];
  if (
    earlier.clock_error_ms === null ||
    later.clock_error_ms === null ||
    Math.max(previous.report.as_of_ms, earlier.end + earlier.clock_error_ms) >=
      later.start - later.clock_error_ms
  )
    blockers.push("FOLLOWUP_TIME");
  if (ambiguousDelay(earlier.detection_range_ms, later.detection_range_ms))
    blockers.push("DETECTION_TREND");
  const files = Object.values(b.report.trials[2].evidence);
  if (
    b.basis.identities[2].some((ref) => previous.identities.has(ref)) ||
    files.some((file) => file?.sha256 && previous.identities.has(file.sha256))
  )
    blockers.push("REUSED_FOLLOWUP");
  return blockers;
}

type Reading = Signed["trials"][number];
function fraction(row: Reading, metric: Metric) {
  if (metric === "match")
    return { numerator: row.observed.matched, denominator: row.evidence.ingress.comparable };
  if (metric === "availability" && row.evidence.service && row.observed.successes !== null)
    return { numerator: row.observed.successes, denominator: row.evidence.service.included };
  return null;
}

function changes(previous: Signed, current: Signed) {
  const a = previous.trials[2];
  const b = current.trials[2];
  const policy = current.scenarios[0];
  requireMatch(policy);
  return (Object.keys(rule) as Metric[]).flatMap((metric) => {
    const before = a.observed.criteria[metric];
    const after = b.observed.criteria[metric];
    const from = a.observed.values[metric];
    const to = b.observed.values[metric];
    requireMatch(from !== null && to !== null);
    const bounds = target(metric, policy);
    // Identical profiles and schedules fix the denominators. Compare unrounded counts.
    const prior = fraction(a, metric);
    const latest = fraction(b, metric);
    let worsening = to > from;
    if (prior && latest) {
      requireMatch(prior.denominator === latest.denominator);
      const distance = (count: number) =>
        Math.max(
          0,
          bounds.min * prior.denominator - count * 10000,
          count * 10000 - bounds.max * prior.denominator,
        );
      worsening =
        metric === "match"
          ? distance(latest.numerator) > distance(prior.numerator)
          : latest.numerator < prior.numerator;
    }
    if (before === after && !worsening) return [];
    const seen = previous.trials.some((t) => t.observed.criteria[metric] === "OUTSIDE");
    const result =
      before === after
        ? "WORSENED"
        : after === "WITHIN"
          ? "BACK_IN_RANGE"
          : seen
            ? "RECURRENCE"
            : "NEW_BREACH";
    const sources = (row: typeof a) =>
      Object.fromEntries(
        rule[metric].evidence.map((role) => [role, row.evidence[role]?.sha256 ?? null]),
      );
    return [
      {
        metric,
        result,
        action: rule[metric].action,
        target: bounds,
        from,
        to,
        previous_fraction: prior,
        current_fraction: latest,
        previous_sources: sources(a),
        current_sources: sources(b),
      },
    ];
  });
}

function index(record: Record) {
  const changes = new Map<string, Item>();
  for (const item of record.queue.cases) {
    const id = item.change.record_sha256;
    requireMatch(!changes.has(id), "DUPLICATE_CHANGE");
    changes.set(id, item);
  }
  return changes;
}

function reviewDelta(a: Record, b: Record, old: Item | undefined, item: Item) {
  const prior = a.entries.find((e) => e.number === old?.number);
  const entry = b.entries.find((e) => e.number === item.number);
  if (!entry) return prior ? "REVIEW_MISSING" : "PENDING";
  const carried = a.entries.find((e) => e.reference_sha256 === entry.reference_sha256);
  if (carried) {
    requireMatch(
      carried === prior &&
        a.reviewer_sha256 === b.reviewer_sha256 &&
        entry.action === carried.action &&
        entry.report_sha256 === carried.report_sha256 &&
        entry.reviewed_at_ms === carried.reviewed_at_ms,
      "HISTORY_REFERENCE",
    );
    return "UNCHANGED";
  }
  requireMatch(Number(entry.reviewed_at_ms) > a.as_of_ms, "HISTORY_TIME");
  return prior ? "UPDATED" : "NEWLY_REVIEWED";
}

export function compareReviews(previous: Snapshot, current: Snapshot) {
  const a = previous.report;
  const b = current.report;
  requireMatch(a.as_of_ms < b.as_of_ms, "HISTORY_TIME");
  for (const note of a.entries)
    requireMatch(!current.inputs.has(String(note.reference_sha256)), "HISTORY_REFERENCE");
  for (const note of b.entries)
    requireMatch(!previous.inputs.has(String(note.reference_sha256)), "HISTORY_REFERENCE");
  const before = index(a);
  const after = index(b);
  const removed = [...before].filter(([id]) => !after.has(id)).map(([, row]) => row.number);
  const removedEscalations = a.escalated.filter((n) => removed.includes(n));
  const removedAlerts = removed.filter(
    (n) =>
      ["RECURRENCE", "REVIEW"].includes(a.queue.cases[n - 1].status) ||
      removedEscalations.includes(n),
  );
  const cases = b.queue.cases.map((item) => {
    const old = before.get(item.change.record_sha256);
    const review = reviewDelta(a, b, old, item);
    const wasRaised = old && a.escalated.includes(old.number);
    const raised = b.escalated.includes(item.number);
    const escalation = raised
      ? wasRaised
        ? "ONGOING"
        : "RAISED"
      : wasRaised
        ? "NOT_CARRIED"
        : "NONE";
    const changed = old && old.report_sha256 !== item.report_sha256;
    const blockers = changed ? conditions(previous, current, old, item) : [];
    const comparable = changed && !blockers.length;
    const key = item.change.record_sha256;
    const delta = comparable
      ? changes(previous.reports.get(key)!.report, current.reports.get(key)!.report)
      : [];
    const nextAction = blockers.length
      ? "COLLECT_EVIDENCE"
      : delta.some((m) => m.result === "RECURRENCE")
        ? "REVIEW_RECURRENCE"
        : item.next_action === "MONITOR" && delta.some((m) => m.result === "WORSENED")
          ? "REVIEW_TREND"
          : item.next_action;
    return {
      previous: old?.number ?? null,
      current: item.number,
      observation: !old
        ? "ADDED"
        : !changed
          ? "UNCHANGED"
          : comparable
            ? "LATER_FOLLOWUP"
            : "INCOMPARABLE",
      previous_report_sha256: old?.report_sha256 ?? null,
      current_report_sha256: item.report_sha256,
      previous_status: old?.status ?? null,
      current_status: item.status,
      change_sha256: key,
      next_action: nextAction,
      current_action: item.next_action,
      escalation,
      blockers,
      previous_blockers: old?.blockers ?? [],
      current_blockers: item.blockers,
      changes: delta,
      review,
    };
  });
  const added = cases.filter((c) => c.observation === "ADDED").map((c) => c.current);
  const incomplete =
    !b.complete ||
    b.queue.incomplete ||
    removed.length > 0 ||
    added.length > 0 ||
    cases.some((c) => c.observation === "INCOMPARABLE");
  const alerts = cases.filter(
    (c) =>
      c.escalation !== "NONE" ||
      c.current_status === "RECURRENCE" ||
      c.current_status === "REVIEW" ||
      c.changes.some((m) => m.result !== "BACK_IN_RANGE"),
  );
  const alert = alerts.length > 0 || removedAlerts.length > 0;
  const attention = b.queue.review_order.filter((n) => {
    const c = cases[n - 1];
    return (
      alerts.includes(c) ||
      b.pending.includes(n) ||
      c.current_status === "INCONCLUSIVE" ||
      c.observation === "ADDED" ||
      c.observation === "INCOMPARABLE"
    );
  });
  return {
    report: {
      kind: "offline_review_history_v1",
      scope: b.queue.scope,
      previous_sha256: fingerprint(a),
      current_sha256: fingerprint(b),
      previous_as_of_ms: a.as_of_ms,
      current_as_of_ms: b.as_of_ms,
      reviewer_changed: a.reviewer_sha256 !== b.reviewer_sha256,
      status: alert ? "ALERT" : incomplete ? "INCONCLUSIVE" : "NO_NEW_ALERTS",
      incomplete,
      cases,
      added,
      attention,
      escalated: b.escalated,
      pending: b.pending,
      removed,
      removed_alerts: removedAlerts,
      removed_escalations: removedEscalations,
      guidance,
      defense_verdict: null,
    },
    exit: alert ? 1 : incomplete ? 3 : 0,
  };
}
