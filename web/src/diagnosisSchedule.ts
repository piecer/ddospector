// Offline only. The approved schedule supplies times and pins, never paths or commands.
import { setTimeout as delay } from "node:timers/promises";
import { lstatSync } from "node:fs";
import { sep } from "node:path";
import { canonical } from "./pages/scenarios/json";
import type { reviewBatch } from "./diagnosisBatch";
import type { openBinding } from "./diagnosisBinding";
import {
  bytes,
  decode,
  digest,
  fields,
  hash,
  requireMatch,
  TrustError,
  uint,
  type Read,
} from "./diagnosisTrust";
import { publish, checkOutput } from "./diagnosisPublication";
import { countAlerts, publishAlerts } from "./diagnosisAlerts";

type Ingest = (
  batch: string,
  dataset: Parameters<typeof reviewBatch>[2],
  binding: string,
  prefix: string,
) => Promise<{
  queue: Awaited<ReturnType<typeof reviewBatch>>;
  binding: ReturnType<ReturnType<typeof openBinding>["finish"]> | undefined;
}>;

function loadSchedule(read: Read, pin: string, dataset: string) {
  const raw = bytes(read, "schedule.json", 8192);
  requireMatch(digest(raw) === hash(pin), "SCHEDULE_PIN");
  const plan = fields(decode(raw), ["kind", "dataset", "jobs"]);
  requireMatch(plan.kind === "offline_schedule_v1" && plan.dataset === dataset, "SCHEDULE_SCOPE");
  requireMatch(
    Array.isArray(plan.jobs) && plan.jobs.length > 0 && plan.jobs.length <= 16,
    "SCHEDULE_SIZE",
  );
  const seen = new Set<string>();
  return plan.jobs.map((value, i) => {
    const job = fields(value, ["due_ms", "batch_sha256", "binding_sha256"]);
    const batch = hash(job.batch_sha256),
      binding = hash(job.binding_sha256);
    const id = digest(Buffer.from(canonical(["offline_publication_v1", dataset, batch, binding])));
    const due = uint(job.due_ms);
    requireMatch(!seen.has(id), "SCHEDULE_DUPLICATE");
    seen.add(id);
    return { number: i + 1, due, batch, binding, id };
  });
}

type Job = ReturnType<typeof loadSchedule>[number];

async function processJob(
  job: Job,
  dataset: Parameters<typeof reviewBatch>[2],
  ingest: Ingest,
  output: string,
  mailbox?: string,
) {
  const { number, id } = job;
  const folder = `slot-${String(number).padStart(3, "0")}`;
  // A producer may atomically deliver a missing folder between ticks, never edit it in place.
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  requireMatch(entry, "INPUT_UNAVAILABLE");
  requireMatch(entry.isDirectory(), "SCHEDULE_ENTRY");
  const { queue, binding } = await ingest(job.batch, dataset, job.binding, folder + "/");
  requireMatch(binding);
  const body = Buffer.from(
    canonical({
      kind: "offline_publication_v1",
      queue: queue.report,
      binding: binding.report,
      defense_verdict: null,
    }) + "\n",
  );
  const state = publish(output, id, body);
  const publication = {
    state,
    result_id: id,
    result_sha256: digest(body),
    queue_sha256: binding.report.queue_sha256,
    queue_status: queue.report.status,
    binding_status: binding.report.status,
    incomplete: binding.report.incomplete,
    exit: binding.exit,
  };
  if (mailbox === undefined) return publication;
  const alerts = publishAlerts(mailbox, queue.report, binding.report);
  if (alerts.some((alert) => alert.state === "FAILED")) {
    return {
      ...publication,
      state: "ALERT_FAILED",
      publication_state: state,
      diagnostic_exit: binding.exit,
      incomplete: true,
      exit: 2,
      alerts,
    };
  }
  return { ...publication, alerts };
}

type Outcome = { number: number; due_ms: number; attempts: number } & (
  | Awaited<ReturnType<typeof processJob>>
  | { state: "PENDING"; exit: 3 }
  | { state: "FAILED"; exit: 2; reason: string }
);
function positive(text: string, max: number) {
  requireMatch(/^[1-9][0-9]{0,3}$/.test(text) && Number(text) <= max, "SCHEDULE_ARGS");
  return Number(text);
}
function readyForCheck(row: Outcome) {
  return (
    row.state === "PENDING" ||
    ("reason" in row && ["INPUT_UNAVAILABLE", "PUBLICATION_IO"].includes(row.reason))
  );
}
function jobError(error: unknown) {
  if (error instanceof TrustError) return error.message;
  return "INVALID_INPUT";
}

export async function runSchedule(args: string[], read: Read, ingest: Ingest) {
  const [mode, pin, output] = args;
  const withAlerts = mode === "--run-alerts" || mode === "--run-alerts-synthetic";
  const required = withAlerts ? 4 : 3;
  requireMatch(args.length === required || args.length === required + 2, "SCHEDULE_ARGS");
  const mailbox = withAlerts ? args[3] : undefined;
  const [interval = "1", limit = "1"] = args.slice(required);
  const seconds = positive(interval, 3600),
    maxChecks = positive(limit, 60);
  const dataset = mode.endsWith("-synthetic") ? "SYNTHETIC" : "OBSERVATION";
  const plan = loadSchedule(read, pin, dataset);
  const jobs: Outcome[] = plan.map((job) => ({
    number: job.number,
    due_ms: job.due,
    attempts: 0,
    state: "PENDING",
    exit: 3,
  }));
  let checks = 0;
  const start = Date.now();
  let now = start;
  while (checks < maxChecks && jobs.some(readyForCheck)) {
    if (checks > 0) await delay(seconds * 1000);
    checkOutput(output);
    if (mailbox !== undefined) {
      checkOutput(mailbox);
      requireMatch(
        !(mailbox + sep).startsWith(output + sep) && !(output + sep).startsWith(mailbox + sep),
        "ALERT_DIR",
      );
    }
    if (checks > 0) now = Date.now();
    checks++;
    for (const [i, job] of plan.entries()) {
      if (!readyForCheck(jobs[i]) || job.due > now) continue;
      const base = { number: job.number, due_ms: job.due, attempts: jobs[i].attempts + 1 };
      try {
        const result = await processJob(job, dataset, ingest, output, mailbox);
        jobs[i] = { ...base, ...result };
      } catch (error) {
        jobs[i] = { ...base, state: "FAILED", reason: jobError(error), exit: 2 };
      }
    }
  }
  const exit = [2, 1, 3].find((code) => jobs.some((row) => row.exit === code)) ?? 0;
  const incomplete = jobs.some((row) => !("incomplete" in row) || row.incomplete);
  return {
    report: {
      kind: withAlerts ? "offline_alert_run_v1" : "offline_schedule_run_v1",
      dataset,
      scope: dataset === "SYNTHETIC" ? "SYNTHETIC_REGRESSION_ONLY" : "PINNED_RECORDS_ONLY",
      ...(withAlerts
        ? { alert_counts: countAlerts(jobs.flatMap((row) => ("alerts" in row ? row.alerts : []))) }
        : {}),
      schedule_sha256: pin,
      started_at_ms: start,
      checked_at_ms: now,
      checks,
      jobs,
      incomplete,
      defense_verdict: null,
    },
    exit,
  };
}
