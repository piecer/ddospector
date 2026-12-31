// Invalid inputs must not emit a partial report or echo untrusted data.
import process from "node:process";
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { captureLimit, compareCaptures, sameIngressProfile } from "./pages/runs/capture";
import { channels, collectWithSchedule, csvLimit, type Limits } from "./pages/runs/telemetry";
import {
  append,
  checkedProject,
  createProject,
  decodeProject,
  projectBytes,
  type Scenario,
} from "./pages/runs/project";
import { diagnose } from "./pages/runs/diagnosis";
import { historyLimit } from "./pages/runs/reviewFile";
import { changeLimit, changeRecord, changeTime, verifyChange } from "./pages/runs/changeRecord";
import { canonical, parseJSON } from "./pages/scenarios/json";
import { sha256 } from "./lib/sha256";
import {
  digest,
  openTrust,
  requireMatch,
  TrustError,
  type BindingFacts,
  type Cohort,
  type Read,
  type ReviewGroup,
} from "./diagnosisTrust";
import { openBenchmark, score, type Review } from "./diagnosisAccuracy";
import { evaluateCohort, type Evaluation } from "./diagnosisCohort";
import { reviewBatch } from "./diagnosisBatch";
import { discover } from "./diagnosisIntake";
import { runSchedule } from "./diagnosisSchedule";
import { openBinding } from "./diagnosisBinding";
import { checkReview } from "./diagnosisReview";
import { compareReviews, historySnapshot } from "./diagnosisHistory";

// Only fixed leaf names under the caller's trusted, quiescent working directory.
function input(name: string, limit: number, optional: boolean = false) {
  let fd: number;
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  try {
    fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (optional && (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const original = fstatSync(fd, { bigint: true });
    if (!original.isFile() || original.size > BigInt(limit)) throw Error();
    const bytes = new Uint8Array(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw Error();
      offset += n;
    }
    const end = fstatSync(fd, { bigint: true });
    if (original.size !== end.size || original.ctimeNs !== end.ctimeNs) throw Error();
    return bytes;
  } finally {
    closeSync(fd);
  }
}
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
async function readBaseline(read: Read = input) {
  const raw = read("policy.json", 4096)!;
  const policy = parseJSON(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as Scenario;
  const project = await checkedProject({ ...createProject("Review"), scenarios: [policy] });
  if (!policy.limits || policy.server) throw Error();
  const before = await load("before", policy, policy.limits, read);
  return { raw, policy, limits: policy.limits, before, baseline: append(project, 0, before.entry) };
}
async function rawReview(
  confirm: boolean,
  trust?: ReturnType<typeof openTrust>,
  read: Read = input,
) {
  const { raw, policy, limits, before, baseline } = await readBaseline(read);
  const after = await load("after", policy, limits, read);
  const rows = append(baseline, 0, after.entry);
  const pair = compare(before, after);
  const metadata = { pair_checks: pair.checks, policy_sha256: await sha256(raw) };
  if (!confirm) return { ...diagnose(rows, [pair.blockers]), basis: "RAW_PAIR", ...metadata };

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
async function backup() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > projectBytes) throw Error();
    chunks.push(chunk);
  }
  const project = await decodeProject(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  return diagnose(project);
}
// A failed write may invoke the callback and then emit an error on the stream.
// Keep the listener through process exit: this CLI writes one report only.
function writeReport(text: string) {
  return new Promise<void>((resolve, reject) => {
    process.stdout.once("error", reject);
    process.stdout.write(text, (error) => (error ? reject(error) : resolve()));
  });
}
async function signedReview(
  pin: string,
  group: Cohort | ReviewGroup,
  read: Read,
  onBinding?: (facts: BindingFacts) => void,
) {
  const result = await rawReview(true, openTrust(pin, read, group, onBinding), read);
  if (!("provenance" in result) || !result.provenance || !result.change) throw Error();
  return { ...result, provenance: result.provenance, change: result.change };
}
// The numbered modes only open paths derived from the manifest index.
function caseReader(prefix = "") {
  return async (number: number, pin: string, group: Cohort | ReviewGroup, root: Read) => {
    const folder = "case-" + String(number).padStart(3, "0");
    if (!lstatSync(prefix + folder).isDirectory()) throw Error();
    return signedReview(pin, group, (leaf, limit, optional) =>
      root(`${folder}/${leaf}`, limit, optional),
    );
  };
}
const signedCase = caseReader();
const renderReport = (report: unknown) => canonical(report) + "\n";

// Never parse the delivered report as input to a decision. Only the signed snapshots
// select the cases and establish their findings, even when the file already looks valid.
function checkDelivery(result: ReturnType<typeof compareReviews>) {
  const delivered = input("history.json", historyLimit);
  if (!delivered?.byteLength) throw Error();
  const { report, exit } = result;
  requireMatch(Buffer.from(renderReport(report)).equals(delivered), "HISTORY_MISMATCH");
  return {
    report: {
      kind: "offline_review_history_check_v1",
      scope: report.scope,
      byte_match: true,
      history_bytes: delivered.byteLength,
      history_sha256: digest(delivered),
      previous_sha256: report.previous_sha256,
      current_sha256: report.current_sha256,
      status: report.status,
      incomplete: report.incomplete,
      defense_verdict: null,
    },
    exit,
  };
}

// Keep raw timing holds common to numbered and inbox-based scoring.
function accuracyReview(result: Awaited<ReturnType<typeof signedReview>>): Review {
  const blockers = [...result.provenance.blockers];
  if (!result.pair_checks.egress_windows || !result.followup_checks.egress_windows)
    blockers.push("EGRESS_WINDOW");
  return { trials: result.trials, policy_sha256: result.policy_sha256, blockers };
}

// Direct and scheduled runs must use the same bytes, checks and case order.
async function ingest(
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
}

async function evaluate(args: string[]) {
  const [mode, reference, when, metric] = args;
  const verifyHistory = mode === "--verify-history" || mode === "--verify-history-synthetic";
  if (verifyHistory || mode === "--compare-reviews" || mode === "--compare-reviews-synthetic") {
    if (args.length !== 5) throw Error();
    const dataset = mode.endsWith("-synthetic") ? "SYNTHETIC" : "OBSERVATION";
    const snapshot = async (side: "previous" | "current", offset: number) => {
      if (!lstatSync(side).isDirectory()) throw Error();
      const read: Read = (name, limit, optional) => input(`${side}/${name}`, limit, optional);
      return historySnapshot(read, args[offset], args[offset + 1], dataset, caseReader(side + "/"));
    };
    const result = compareReviews(await snapshot("previous", 1), await snapshot("current", 3));
    return verifyHistory ? checkDelivery(result) : result;
  }
  if (mode === "--check-review" || mode === "--check-review-synthetic") {
    if (args.length !== 3) throw Error();
    const dataset = mode === "--check-review" ? "OBSERVATION" : "SYNTHETIC";
    return checkReview(input, args[1], args[2], dataset, signedCase);
  }
  if (
    mode === "--run-schedule" ||
    mode === "--run-schedule-synthetic" ||
    mode === "--run-alerts" ||
    mode === "--run-alerts-synthetic"
  ) {
    return runSchedule(args, input, ingest);
  }
  const binding = mode === "--check-binding" || mode === "--check-binding-synthetic";
  if (binding || mode === "--ingest" || mode === "--ingest-synthetic") {
    if (args.length !== (binding ? 3 : 2)) throw Error();
    const dataset = mode.endsWith("-synthetic") ? "SYNTHETIC" : "OBSERVATION";
    const result = await ingest(reference, dataset, args[2]);
    return result.binding ?? result.queue;
  }
  if (mode === "--review-batch" || mode === "--review-synthetic") {
    if (args.length !== 2) throw Error();
    const dataset = mode === "--review-batch" ? "OBSERVATION" : "SYNTHETIC";
    return reviewBatch(input, reference, dataset, signedCase);
  }
  if (mode === "--score-cohort" || mode === "--score-cohort-synthetic") {
    if (args.length !== 2) throw Error();
    const dataset = mode === "--score-cohort" ? "OBSERVATION" : "SYNTHETIC";
    return evaluateCohort(input, reference, dataset, ingest);
  }
  if (mode === "--score-diagnostics" || mode === "--score-synthetic") {
    if (args.length !== 2) throw Error();
    const dataset = mode === "--score-synthetic" ? "SYNTHETIC" : "OBSERVATION";
    return score(openBenchmark(input, reference, dataset), async (number, pin, cohort) =>
      accuracyReview(await signedCase(number, pin, cohort, input)),
    );
  }
  if (mode === "--record-change") {
    if (args.length !== 4) throw Error();
    const { baseline, before } = await readBaseline();
    const applied = changeTime(when, before.entry.observations.end_ms);
    return { report: changeRecord(diagnose(baseline), 0, metric, reference, applied), exit: 0 };
  }
  const strict = mode === "--verify-provenance";
  if (args.length !== (strict ? 2 : 1)) throw Error();
  if (mode === "--project") return { report: await backup(), exit: 3 };
  if (!strict && mode !== "--pair" && mode !== "--confirm" && mode !== "--verify-change")
    throw Error();
  const trust = strict ? openTrust(args[1], input) : undefined;
  const observed = await rawReview(mode !== "--pair", trust);
  const report =
    mode === "--verify-change"
      ? { ...observed, change: await verifyChange(observed, input("change.json", changeLimit)!) }
      : observed;
  const status = "status" in observed ? observed.status : observed.trials.at(-1)?.status;
  const exit =
    status === "INCONCLUSIVE"
      ? 3
      : status === "RETURNED_TO_RANGE" ||
          status === "NO_BREACH" ||
          status === "REPEATED_RETURN" ||
          status === "STABLE"
        ? 0
        : 1;
  return { report, exit };
}
const checking =
  process.argv[2]?.startsWith("--run-alerts") ||
  process.argv[2]?.startsWith("--run-schedule") ||
  process.argv[2]?.startsWith("--check-binding") ||
  process.argv[2]?.startsWith("--ingest") ||
  process.argv[2]?.startsWith("--check-review") ||
  process.argv[2]?.startsWith("--compare-reviews") ||
  process.argv[2]?.startsWith("--verify-history");
let failure =
  process.argv[2]?.startsWith("--review-") || checking
    ? "Invalid or missing diagnostic review input."
    : process.argv[2]?.startsWith("--score-")
      ? "Invalid or missing diagnostic benchmark input."
      : process.argv[2] === "--verify-provenance"
        ? "Invalid or missing provenance input."
        : "Invalid input or change binding: --project, --pair, --confirm, --record-change REF EPOCH_MS METRIC, or --verify-change.";
try {
  const { report, exit } = await evaluate(process.argv.slice(2));
  const output = renderReport(report);
  failure = "Cannot write diagnostic report. Discard any partial output.";
  await writeReport(output);
  process.exitCode = exit;
} catch (err) {
  if (err instanceof TrustError) failure = `Provenance rejected: ${err.message}.`;
  process.exitCode = 2;
  // The error channel may also be a disconnected pipe.
  process.stderr.once("error", () => {
    process.exitCode = 2;
  });
  process.stderr.write(failure + "\n");
}
