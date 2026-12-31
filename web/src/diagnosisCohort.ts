// Join independently signed truth with replayed inbox facts. No saved report is an input.
import { canonical } from "./pages/scenarios/json";
import { openBenchmark, score, type Review } from "./diagnosisAccuracy";
import type { openBinding } from "./diagnosisBinding";
import type { reviewBatch } from "./diagnosisBatch";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  requireMatch,
  uint,
  type Cohort,
  type Read,
} from "./diagnosisTrust";

export type Evaluation = { read: Read; assessor: Cohort["assessor"]; reviews: Map<string, Review> };
type Dataset = "SYNTHETIC" | "OBSERVATION";
type Binding = ReturnType<ReturnType<typeof openBinding>["finish"]>;
type Ingest = (
  batch: string,
  dataset: Dataset,
  binding: string,
  prefix: string,
  evaluation: Evaluation,
) => Promise<{ queue: Awaited<ReturnType<typeof reviewBatch>>; binding: Binding | undefined }>;

type Summary = Awaited<ReturnType<typeof score>>["report"]["policies"][number];
function minimum(value: unknown, max: number) {
  const n = uint(value, max);
  requireMatch(n > 0, "COHORT_SUPPORT");
  return n;
}
function policyRule(value: unknown) {
  const r = fields(value, [
    "policy_sha256",
    "min_cases",
    "min_positive",
    "min_negative",
    "max_fp_bp",
    "max_fn_bp",
    "max_abstention_bp",
  ]);
  return {
    policy_sha256: hash(r.policy_sha256),
    min_cases: minimum(r.min_cases, 16),
    min_positive: minimum(r.min_positive, 288),
    min_negative: minimum(r.min_negative, 288),
    max_fp_bp: uint(r.max_fp_bp, 10000),
    max_fn_bp: uint(r.max_fn_bp, 10000),
    max_abstention_bp: uint(r.max_abstention_bp, 10000),
  };
}
function policyRules(value: unknown) {
  requireMatch(Array.isArray(value) && value.length > 0 && value.length <= 16, "COHORT_POLICY");
  const rules = new Map<string, ReturnType<typeof policyRule>>();
  for (const entry of value) {
    const rule = policyRule(entry);
    requireMatch(!rules.has(rule.policy_sha256), "COHORT_POLICY");
    rules.set(rule.policy_sha256, rule);
  }
  return rules;
}
function check(
  { policy_sha256, total }: Summary,
  cases: number,
  rules: ReturnType<typeof policyRules>,
) {
  const limits = rules.get(policy_sha256);
  requireMatch(limits, "COHORT_POLICY");
  const insufficient: string[] = [],
    exceeded: string[] = [];
  if (cases < limits.min_cases) insufficient.push("CASE_SUPPORT");
  if (total.false_negative_rate.denominator < limits.min_positive)
    insufficient.push("POSITIVE_SUPPORT");
  if (total.false_positive_rate.denominator < limits.min_negative)
    insufficient.push("NEGATIVE_SUPPORT");
  if (total.unknown_truth) insufficient.push("UNKNOWN_TRUTH");
  // Never compare the truncated display percentage, and do not interpret 0/0 as zero errors.
  function compare(rate: typeof total.false_positive_rate, max: number, name: string) {
    if (rate.denominator && rate.numerator * 10000 > max * rate.denominator) exceeded.push(name);
  }
  compare(total.false_positive_rate, limits.max_fp_bp, "FALSE_POSITIVE_RATE");
  compare(total.false_negative_rate, limits.max_fn_bp, "FALSE_NEGATIVE_RATE");
  compare(total.abstention_rate, limits.max_abstention_bp, "ABSTENTION_RATE");
  return { policy_sha256, cases, limits, exceeded, insufficient };
}

export async function evaluateCohort(read: Read, pin: string, dataset: Dataset, ingest: Ingest) {
  const raw = bytes(read, "cohort.json", 8192);
  requireMatch(digest(raw) === hash(pin), "COHORT_PIN");
  const plan = fields(decode(raw), [
    "kind",
    "dataset",
    "batch_sha256",
    "binding_sha256",
    "benchmark_sha256",
    "policies",
  ]);
  requireMatch(plan.kind === "offline_cohort_v1" && plan.dataset === dataset, "COHORT_SCOPE");
  const rules = policyRules(plan.policies);
  // Keep only digests, not a second copy of the raw observations. Check across all cases,
  // including references pointing at a later case, before returning a result.
  const inputs = new Set([pin]);
  const tracked: Read = (name, limit, optional) => {
    const value = read(name, limit, optional);
    if (value) inputs.add(digest(value));
    return value;
  };
  const benchmark = openBenchmark(tracked, hash(plan.benchmark_sha256), dataset);
  const reviews = new Map<string, Review>();
  const { queue, binding } = await ingest(
    hash(plan.batch_sha256),
    dataset,
    hash(plan.binding_sha256),
    "",
    { read: tracked, assessor: benchmark.assessor, reviews },
  );
  requireMatch(binding);
  // Truth may be independently ordered. Never let a subset silently change the denominator.
  requireMatch(
    reviews.size === benchmark.samples.length && reviews.size === binding.report.cases.length,
    "COHORT_CASE",
  );
  const binding_report_sha256 = digest(Buffer.from(canonical(binding.report) + "\n"));
  inputs.add(binding_report_sha256);
  inputs.add(binding.report.queue_sha256);
  const records = new Map(
    queue.report.cases.map((c, i) => {
      const row = binding.report.cases[i];
      requireMatch(c.number === row.number && row.number === i + 1, "COHORT_CASE");
      inputs.add(c.report_sha256);
      return [c.trust_sha256, { ...row, report_sha256: c.report_sha256 }] as const;
    }),
  );
  const { report: accuracy } = await score(benchmark, async (_, trust) => {
    const review = reviews.get(trust),
      row = records.get(trust);
    requireMatch(review && row, "COHORT_CASE");
    const blockers = [...review.blockers];
    if (row.mismatches.length) blockers.push("REGISTER_MISMATCH");
    // A synthetic queue always has an observation hold. Ignore only that marker
    // for regression scoring, never an actual register or source-quality issue.
    if (row.unknown.some((reason) => dataset !== "SYNTHETIC" || reason !== "OBSERVATION_HELD"))
      blockers.push("REGISTER_UNCONFIRMED");
    return { ...review, blockers };
  });
  const links = accuracy.cases.map((row) => {
    requireMatch(!inputs.has(row.reference_sha256), "REFERENCE_ALIAS");
    const { number, ...status } = records.get(row.trust_sha256)!;
    return { number: row.number, batch_number: number, ...status };
  });
  requireMatch(rules.size === accuracy.policies.length, "COHORT_POLICY");
  const checks = accuracy.policies.map((policy) =>
    check(
      policy,
      accuracy.cases.filter((row) => row.policy_sha256 === policy.policy_sha256).length,
      rules,
    ),
  );
  const incomplete =
    dataset === "SYNTHETIC" ||
    accuracy.incomplete ||
    binding.report.incomplete ||
    checks.some((row) => row.insufficient.length);
  const mismatch = binding.report.status === "MISMATCH";
  const over = checks.some((row) => row.exceeded.length);
  const status = mismatch
    ? "REGISTER_MISMATCH"
    : over
      ? "LIMIT_EXCEEDED"
      : dataset === "SYNTHETIC"
        ? "SYNTHETIC_ONLY"
        : incomplete
          ? "INSUFFICIENT"
          : "MEETS_LIMITS";
  return {
    report: {
      kind: "offline_cohort_report_v1",
      dataset,
      scope: accuracy.scope,
      cohort_sha256: pin,
      queue_sha256: binding.report.queue_sha256,
      binding_report_sha256,
      batch_sha256: binding.report.batch_sha256,
      binding_sha256: binding.report.binding_sha256,
      status,
      incomplete,
      queue_status: binding.report.queue_status,
      binding_status: binding.report.status,
      defense_verdict: null,
      accuracy,
      links,
      checks,
    },
    exit: mismatch || over ? 1 : incomplete ? 3 : 0,
  };
}
