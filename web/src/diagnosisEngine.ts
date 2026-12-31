// Verification and decisions are independent of the selected local storage adapter.
import { captureLimit, compareCaptures, sameIngressProfile } from "./pages/runs/capture";
import { channels, collectWithSchedule, csvLimit, type Limits } from "./pages/runs/telemetry";
import { append, checkedProject, createProject, type Scenario } from "./pages/runs/project";
import { diagnose } from "./pages/runs/diagnosis";
import { changeLimit, verifyChange } from "./pages/runs/changeRecord";
import { canonical, parseJSON } from "./pages/scenarios/json";
import { sha256 } from "./lib/sha256";
import {
  openTrust,
  requireMatch,
  type BindingFacts,
  type Cohort,
  type Read,
  type ReviewGroup,
} from "./diagnosisTrust";
import type { Review } from "./diagnosisAccuracy";
import type { Evaluation } from "./diagnosisCohort";
import { reviewBatch } from "./diagnosisBatch";
import { openBinding } from "./diagnosisBinding";

async function load(
  prefix: "before" | "after" | "followup",
  s: Scenario,
  limits: Limits,
  read: Read,
) {
  const ingress = read(`${prefix}.ingress.pcap`, captureLimit)!;
  const capture = await compareCaptures(
    ingress,
    read(`${prefix}.egress.pcap`, captureLimit)!,
    s.range,
  );
  const logs: Partial<Record<(typeof channels)[number], Uint8Array<ArrayBuffer>>> = {};
  for (const key of channels) logs[key] = read(`${prefix}.${key}.csv`, csvLimit, true);
  const { observations, schedule, eventOffsets } = await collectWithSchedule(capture, limits, logs);
  const e = capture.egress;
  const aligned =
    e.timestamps_ordered &&
    e.first_timestamp_ns !== null &&
    e.last_timestamp_ns !== null &&
    BigInt(e.first_timestamp_ns) / 1000000n >= BigInt(observations.start_ms) &&
    BigInt(e.last_timestamp_ns) / 1000000n <= BigInt(observations.end_ms);
  const entry = {
    ...capture,
    observations,
    compared_at: new Date(observations.start_ms).toISOString(),
  };
  const relative = (ns: string | null) =>
    ns === null ? [] : [Number(BigInt(ns) / 1000000n) - observations.start_ms];
  const timing = {
    ...schedule,
    events: eventOffsets,
    egress: [...relative(e.first_timestamp_ns), ...relative(e.last_timestamp_ns)],
  };
  return { entry, ingress, schedule, aligned, timing };
}
type Loaded = Awaited<ReturnType<typeof load>>;
function compare(before: Loaded, after: Loaded) {
  const checks = {
    ingress_profile: sameIngressProfile(before.ingress, after.ingress),
    egress_windows: before.aligned && after.aligned,
    sample_times: canonical(before.schedule) === canonical(after.schedule),
  };
  const blockers: string[] = [];
  if (!checks.ingress_profile) blockers.push("INGRESS_PROFILE");
  if (!checks.egress_windows) blockers.push("EGRESS_WINDOW");
  if (!checks.sample_times) blockers.push("SAMPLE_TIMES");
  return { checks, blockers };
}
export async function readBaseline(read: Read) {
  const raw = read("policy.json", 4096)!;
  const policy = parseJSON(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Scenario;
  const project = await checkedProject({
    ...createProject("Review"),
    scenarios: [policy],
  });
  if (!policy.limits || policy.server) throw Error();
  const before = await load("before", policy, policy.limits, read);
  return {
    raw,
    policy,
    limits: policy.limits,
    before,
    baseline: append(project, 0, before.entry),
  };
}
export async function rawReview(
  confirm: boolean,
  trust: ReturnType<typeof openTrust> | undefined,
  read: Read,
) {
  const { raw, policy, limits, before, baseline } = await readBaseline(read);
  const after = await load("after", policy, limits, read);
  const rows = append(baseline, 0, after.entry);
  const pair = compare(before, after);
  const metadata = {
    pair_checks: pair.checks,
    policy_sha256: await sha256(raw),
  };
  if (!confirm)
    return {
      ...diagnose(rows, [pair.blockers]),
      basis: "RAW_PAIR",
      ...metadata,
    };

  // Exact equality of raw profiles and schedules is transitive; source reuse and
  // timing are checked across all three combinations in the shared engine.
  const followup = await load("followup", policy, limits, read);
  const next = compare(after, followup);
  const projectSeries = append(rows, 0, followup.entry);
  const series = (holds: string[]) =>
    diagnose(projectSeries, [
      [...pair.blockers, ...holds],
      [...next.blockers, ...holds],
    ]);
  let review = series([]);
  let attested;
  if (trust) {
    const rawChange = read("change.json", changeLimit)!;
    const change = await verifyChange(review, rawChange);
    const provenance = trust({ ...review, ...metadata }, change, [
      before.timing,
      after.timing,
      followup.timing,
    ]);
    // A global uncertainty must also suppress pair credit and the selected issue's recovery.
    if (provenance.blockers.length) {
      review = series(["PROVENANCE"]);
      attested = { provenance, change: await verifyChange(review, rawChange) };
    } else {
      attested = { provenance, change };
    }
  }
  const result = review.trials[2].followUp;
  if (!result) throw Error();
  return {
    ...review,
    basis: "RAW_SERIES",
    ...metadata,
    followup_checks: next.checks,
    status: result.status,
    ...attested,
  };
}
export async function signedReview(
  pin: string,
  group: Cohort | ReviewGroup,
  read: Read,
  onBinding?: (facts: BindingFacts) => void,
) {
  const result = await rawReview(true, openTrust(pin, read, group, onBinding), read);
  if (!("provenance" in result) || !result.provenance || !result.change) throw Error();
  return { ...result, provenance: result.provenance, change: result.change };
}
// Keep raw timing holds common to numbered and inbox-based scoring.
export function accuracyReview(result: Awaited<ReturnType<typeof signedReview>>): Review {
  const blockers = [...result.provenance.blockers];
  if (!result.pair_checks.egress_windows || !result.followup_checks.egress_windows)
    blockers.push("EGRESS_WINDOW");
  return {
    trials: result.trials,
    policy_sha256: result.policy_sha256,
    blockers,
  };
}

// Direct and scheduled runs must use the same bytes, checks and case order.
export function createIngest(
  input: Read,
  discover: (read: Read, prefix: string) => Map<string, string>,
) {
  return async function ingest(
    reference: string,
    dataset: Parameters<typeof reviewBatch>[2],
    bindingPin?: string,
    prefix = "",
    evaluation?: Evaluation,
  ) {
    const source = evaluation?.read ?? input;
    const read: Read = (name, limit, optional) => source(prefix + name, limit, optional);
    let folders: ReturnType<typeof discover> | undefined;
    const registers =
      bindingPin === undefined
        ? undefined
        : openBinding(read, reference, bindingPin, dataset, evaluation?.assessor);
    const queue = await reviewBatch(read, reference, dataset, async (_, pin, group, source) => {
      folders ??= discover(source, prefix);
      const path = folders.get(pin);
      requireMatch(path, "INBOX_MISSING");
      folders.delete(pin);
      const result = await signedReview(
        pin,
        evaluation ? { ...group, assessor: evaluation.assessor } : group,
        (leaf, limit, optional) => source(`${path}/${leaf}`, limit, optional),
        registers?.check,
      );
      evaluation?.reviews.set(pin, accuracyReview(result));
      return result;
    });
    requireMatch(folders?.size === 0, "INBOX_EXTRA");
    return { queue, binding: registers?.finish(queue) };
  };
}
