// Score criterion decisions only. No imported report, global verdict or model output is an oracle.
import { metrics, type State } from "./pages/runs/projectSummary";
import type { diagnose } from "./pages/runs/diagnosis";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  publicKey,
  requireMatch,
  signed,
  type Cohort,
  type Read,
} from "./diagnosisTrust";

const phases = ["before", "after", "followup"] as const;
export type Review = {
  trials: ReturnType<typeof diagnose>["trials"];
  policy_sha256: string;
  blockers: string[];
};
type Replay = (number: number, pin: string, cohort: Cohort) => Promise<Review>;

function counts() {
  return { tp: 0, tn: 0, fp: 0, fn: 0, held_positive: 0, held_negative: 0, unknown_truth: 0 };
}
type Counts = ReturnType<typeof counts>;
function classify(truth: unknown, value: State): keyof Counts {
  requireMatch(truth === "OUTSIDE" || truth === "WITHIN" || truth === "UNKNOWN", "LABEL");
  if (truth === "UNKNOWN") return "unknown_truth";
  if (value === "UNKNOWN" || value === "NA")
    return truth === "OUTSIDE" ? "held_positive" : "held_negative";
  if (truth === "OUTSIDE") return value === "OUTSIDE" ? "tp" : "fn";
  return value === "OUTSIDE" ? "fp" : "tn";
}
function rate(numerator: number, denominator: number) {
  return {
    numerator,
    denominator,
    bp: denominator ? Math.floor((numerator * 10000) / denominator) : null,
  };
}
function summarize(c: Counts) {
  const decided = c.tp + c.tn + c.fp + c.fn;
  const withheld = c.held_positive + c.held_negative;
  const known = decided + withheld;
  return {
    ...c,
    total: known + c.unknown_truth,
    known,
    decided,
    withheld,
    false_positive_rate: rate(c.fp, c.fp + c.tn),
    false_negative_rate: rate(c.fn, c.fn + c.tp),
    abstention_rate: rate(withheld, known),
    agreement_rate: rate(c.tp + c.tn, decided),
    coverage: rate(decided, known),
  };
}
function bucket() {
  return { total: counts(), metrics: Object.fromEntries(metrics.map((m) => [m, counts()])) };
}
const outcomes = {
  tp: "TP",
  tn: "TN",
  fp: "FP",
  fn: "FN",
  held_positive: "HELD_POSITIVE",
  held_negative: "HELD_NEGATIVE",
  unknown_truth: "NO_TRUTH",
};

// Never pool policies or call synthetic controls field measurements. Any integrity error
// aborts the entire cohort before stdout, including errors in the very last sample.
export function openBenchmark(read: Read, pin: string, dataset: "SYNTHETIC" | "OBSERVATION") {
  const raw = bytes(read, "benchmark.json", 2048);
  requireMatch(digest(raw) === hash(pin), "BENCHMARK_PIN");
  const benchmark = fields(decode(raw), ["kind", "dataset", "assessor_spki", "truth_sha256"]);
  requireMatch(
    benchmark.kind === "diagnosis_benchmark_v1" && benchmark.dataset === dataset,
    "DATASET",
  );
  const assessor = publicKey(benchmark.assessor_spki);
  const truth = fields(signed(read, "truth", assessor, benchmark.truth_sha256), [
    "kind",
    "dataset",
    "cases",
  ]);
  requireMatch(truth.kind === "diagnosis_truth_v1" && truth.dataset === dataset, "DATASET");
  requireMatch(
    Array.isArray(truth.cases) && truth.cases.length > 0 && truth.cases.length <= 16,
    "COHORT_SIZE",
  );
  return { pin, dataset, assessor, truthPin: benchmark.truth_sha256, samples: truth.cases };
}

export async function score(
  { pin, dataset, assessor, truthPin, samples }: ReturnType<typeof openBenchmark>,
  replay: Replay,
) {
  const cohort: Cohort = { assessor, dataset, identities: new Set() };
  const seen = new Set<string>();
  const rawFiles = new Set<string>();
  const groups = new Map<string, ReturnType<typeof bucket>>();
  const cases = [];
  for (const [index, item] of samples.entries()) {
    const c = fields(item, ["trust_sha256", "policy_sha256", "reference_sha256", "labels"]);
    const trust = hash(c.trust_sha256),
      policy = hash(c.policy_sha256);
    const reference = hash(c.reference_sha256);
    requireMatch(trust !== reference && !seen.has(trust) && !seen.has(reference), "DUPLICATE_CASE");
    seen.add(trust);
    seen.add(reference);
    const labels = fields(c.labels, phases);
    const review = await replay(index + 1, trust, cohort);
    requireMatch(review.policy_sha256 === policy && review.trials.length === 3, "POLICY");
    const group = groups.get(policy) ?? bucket();
    groups.set(policy, group);
    // Only explicit synthetic regression runs may score a synthetic record. Even in
    // that mode no other evidence-quality hold may be converted into a decision.
    const blockers = [...review.blockers];
    for (const [i, trial] of review.trials.entries()) {
      const { ingress, egress } = trial.evidence;
      if ([ingress, egress].some((side) => !side.comparable || side.comparable !== side.records))
        blockers.push(`${phases[i]}:CAPTURE_BASIS`);
    }
    const holds = blockers.filter((b) => !(dataset === "SYNTHETIC" && b === "SYNTHETIC"));
    const rows = phases.map((phase, i) => {
      const row = review.trials[i];
      const expected = fields(labels[phase], metrics);
      for (const source of Object.values(row.evidence)) {
        if (!source?.sha256) continue;
        requireMatch(!rawFiles.has(source.sha256), "REUSED_OBSERVATION");
        rawFiles.add(source.sha256);
      }
      const results = metrics.map((metric) => {
        const key = classify(
          expected[metric],
          holds.length ? "UNKNOWN" : row.observed.criteria[metric],
        );
        group.metrics[metric][key]++;
        group.total[key]++;
        return [metric, outcomes[key]];
      });
      return [phase, Object.fromEntries(results)];
    });
    cases.push({
      number: index + 1,
      trust_sha256: trust,
      policy_sha256: policy,
      reference_sha256: reference,
      blockers,
      outcomes: Object.fromEntries(rows),
    });
  }
  const policies = Array.from(groups, ([policy_sha256, group]) => ({
    policy_sha256,
    total: summarize(group.total),
    metrics: Object.fromEntries(metrics.map((m) => [m, summarize(group.metrics[m])])),
  }));
  const errors = policies.some(({ total }) => total.fp || total.fn);
  const incomplete = policies.some(({ total }) => total.withheld || total.unknown_truth);
  return {
    report: {
      kind: "offline_accuracy_v1",
      scope: dataset === "SYNTHETIC" ? "SYNTHETIC_REGRESSION_ONLY" : "CRITERIA_ONLY",
      dataset,
      benchmark_sha256: pin,
      truth_sha256: truthPin,
      defense_verdict: null,
      status: errors ? "DISAGREEMENT" : incomplete ? "INCOMPLETE" : "AGREEMENT",
      incomplete,
      cases,
      policies,
    },
    exit: errors ? 1 : incomplete ? 3 : 0,
  };
}
