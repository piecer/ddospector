// Offline triage only. No truth labels, across-case trends, or device verdicts.
import type { verifyChange } from "./pages/runs/changeRecord";
import { guidance, rule, target, type diagnose } from "./pages/runs/diagnosis";
import type { Metric } from "./pages/runs/projectSummary";
import { canonical } from "./pages/scenarios/json";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  requireMatch,
  type Cohort,
  type openTrust,
  type Read,
  type ReviewGroup,
} from "./diagnosisTrust";

type Signed = ReturnType<typeof diagnose> & {
  policy_sha256: string;
  change: Awaited<ReturnType<typeof verifyChange>>;
  provenance: ReturnType<ReturnType<typeof openTrust>>;
};
export type Replay = (
  number: number,
  pin: string,
  group: Cohort | ReviewGroup,
  read: Read,
) => Promise<Signed>;
const phases = ["before", "after", "followup"];
const order = ["RECURRENCE", "REVIEW", "INCONCLUSIVE", "REPEATED_RETURN"];

function sources(row: Signed["trials"][number], metric: Metric) {
  return Object.fromEntries(
    rule[metric].evidence.map((role) => [role, row.evidence[role]?.sha256 ?? null]),
  );
}

function summarize(number: number, report: Signed) {
  const { trials, change, provenance } = report;
  const trend = trials[2].followUp;
  // A change must refer to an initial breach: STABLE is not a valid signed retest.
  const policy = report.scenarios[0];
  requireMatch(policy && trend && trend.sequences.length === 3 && order.includes(trend.status));
  const findings = trials.flatMap((row, index) =>
    row.findings.map((finding) => ({
      phase: phases[index],
      ...finding,
      sources: sources(row, finding.metric),
    })),
  );
  // Worsening inside the policy band is not itself a finding, but still needs evidence.
  const deteriorations = trials.slice(1).flatMap((row, i) =>
    trend.worsened
      .filter((metric) => row.observed.changes?.[metric] === "WORSENED")
      .map((metric) => ({
        phase: phases[i + 1],
        metric,
        from: trials[i].observed.values[metric],
        to: row.observed.values[metric],
        target: target(metric, policy),
        previous_sources: sources(trials[i], metric),
        sources: sources(row, metric),
        action: rule[metric].action,
      })),
  );
  return {
    number,
    trust_sha256: provenance.trust_sha256,
    provenance_status: provenance.status,
    followup_service_breach: trials[2].findings.some((f) => f.priority === "HIGH"),
    policy_sha256: report.policy_sha256,
    // Bind the exact canonical --verify-provenance output, including its terminating LF.
    report_sha256: digest(new TextEncoder().encode(canonical(report) + "\n")),
    status: trend.status,
    next_action: trend.next_action,
    change: {
      record_sha256: change.record_sha256,
      metric: change.metric,
      values: change.values,
      unit: change.unit,
      result: change.result,
      causal_effect: null,
    },
    findings,
    issues: trend.issues,
    worsened: trend.worsened,
    deteriorations,
    blockers: [...new Set([...trend.blockers, ...provenance.blockers])],
  };
}

export async function reviewBatch(
  read: Read,
  pin: string,
  dataset: "OBSERVATION" | "SYNTHETIC",
  replay: Replay,
) {
  const raw = bytes(read, "review.json", 2048);
  requireMatch(digest(raw) === hash(pin), "BATCH_PIN");
  const manifest = fields(decode(raw), ["kind", "dataset", "trust_sha256"]);
  requireMatch(manifest.kind === "offline_review_batch_v1");
  requireMatch(manifest.dataset === dataset, "DATASET");
  const list = manifest.trust_sha256;
  requireMatch(Array.isArray(list) && list.length > 0 && list.length <= 16, "COHORT_SIZE");
  const pins = list.map(hash);
  requireMatch(new Set(pins).size === pins.length, "DUPLICATE_CASE");
  const group: ReviewGroup = { dataset, assessor: null, identities: new Set() };
  const previousFiles = new Set<string>();
  const cases: ReturnType<typeof summarize>[] = [];
  // Replay one case at a time. Release the raw data before reading the next one.
  for (const [index, trust] of pins.entries()) {
    const report = await replay(index + 1, trust, group, read);
    // Within one case the original judge already withholds comparisons on reuse.
    const files = report.trials.flatMap((row) => Object.values(row.evidence));
    for (const file of files)
      if (file?.sha256) requireMatch(!previousFiles.has(file.sha256), "REUSED_OBSERVATION");
    for (const file of files) if (file?.sha256) previousFiles.add(file.sha256);
    cases.push(summarize(index + 1, report));
  }
  const ranked = [...cases].sort(
    (a, b) =>
      order.indexOf(a.status) - order.indexOf(b.status) ||
      Number(b.followup_service_breach) - Number(a.followup_service_breach) ||
      a.number - b.number,
  );
  const count = (status: string) => cases.filter((item) => item.status === status).length;
  const status = ranked[0].status;
  const incomplete = count("INCONCLUSIVE") > 0;
  return {
    report: {
      kind: "offline_review_queue_v1",
      scope: dataset === "OBSERVATION" ? "OBSERVATIONS_ONLY" : "SYNTHETIC_REGRESSION_ONLY",
      dataset,
      batch_sha256: pin,
      status,
      incomplete,
      defense_verdict: null,
      counts: {
        total: cases.length,
        repeated_return: count("REPEATED_RETURN"),
        recurrence: count("RECURRENCE"),
        review: count("REVIEW"),
        inconclusive: count("INCONCLUSIVE"),
      },
      review_order: ranked.map((item) => item.number),
      cases,
      guidance,
    },
    exit: status === "REPEATED_RETURN" ? 0 : status === "INCONCLUSIVE" ? 3 : 1,
  };
}
