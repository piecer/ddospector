// Invalid inputs must not emit a partial report or echo untrusted data.
import process from "node:process";
import { lstatSync } from "node:fs";
import { decodeProject, projectBytes } from "./pages/runs/project";
import { diagnose } from "./pages/runs/diagnosis";
import { historyLimit } from "./pages/runs/reviewFile";
import { changeLimit, changeRecord, changeTime, verifyChange } from "./pages/runs/changeRecord";
import { canonical } from "./pages/scenarios/json";
import {
  digest,
  openTrust,
  requireMatch,
  TrustError,
  type Cohort,
  type Read,
  type ReviewGroup,
} from "./diagnosisTrust";
import { openBenchmark, score } from "./diagnosisAccuracy";
import { evaluateCohort } from "./diagnosisCohort";
import { reviewBatch } from "./diagnosisBatch";
import { discover, input } from "./diagnosisIntake";
import {
  accuracyReview,
  createIngest,
  readBaseline,
  rawReview,
  signedReview,
} from "./diagnosisEngine";
import { runSchedule } from "./diagnosisSchedule";
import { checkReview } from "./diagnosisReview";
import { compareReviews, historySnapshot } from "./diagnosisHistory";

const ingest = createIngest(input, discover);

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
    const { baseline, before } = await readBaseline(input);
    const applied = changeTime(when, before.entry.observations.end_ms);
    return {
      report: changeRecord(diagnose(baseline), 0, metric, reference, applied),
      exit: 0,
    };
  }
  const strict = mode === "--verify-provenance";
  if (args.length !== (strict ? 2 : 1)) throw Error();
  if (mode === "--project") return { report: await backup(), exit: 3 };
  if (!strict && mode !== "--pair" && mode !== "--confirm" && mode !== "--verify-change")
    throw Error();
  const trust = strict ? openTrust(args[1], input) : undefined;
  const observed = await rawReview(mode !== "--pair", trust, input);
  const report =
    mode === "--verify-change"
      ? {
          ...observed,
          change: await verifyChange(observed, input("change.json", changeLimit)!),
        }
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
