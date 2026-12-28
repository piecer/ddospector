// A local statement about an operator change, not proof of authorization or causality.
import type { diagnose } from "./diagnosis";
import { canonical, parseJSON } from "../scenarios/json";
import { sha256 } from "../../lib/sha256";

type Report = ReturnType<typeof diagnose>;
export const changeLimit = 8192;
export const validReference = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Z][A-Z0-9]{1,11}-[0-9]{1,12}$/.test(v);

// Reserve a later representable PCAP timestamp for the first recheck.
function validTime(value: unknown, end: number): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > end && value < 4294967295999
  );
}

export function changeTime(text: string, end: number) {
  const ms = Number(text);
  return String(ms) === text && validTime(ms, end) ? ms : null;
}

export function changeTargets(report: Report, index: number) {
  const trial = report.trials[index];
  const policy = report.scenarios[trial.scenario];
  if (
    !trial.window ||
    trial.source !== "UNVERIFIED/UNVERIFIED" ||
    !policy?.limits ||
    policy.version !== 1
  )
    return [];
  return trial.findings.filter((f) => f.state === "OUTSIDE");
}

export function changeRecord(
  report: Report,
  index: number,
  metric: unknown,
  reference: unknown,
  applied: unknown,
) {
  const trial = report.trials[index];
  const target = changeTargets(report, index).find((f) => f.metric === metric);
  if (
    !target ||
    !validReference(reference) ||
    !trial.window ||
    !validTime(applied, trial.window[1])
  )
    throw Error();
  // Do not bind local history indices, server identifiers or the comparison wall clock.
  return {
    kind: "offline_change_v1",
    reference,
    applied_at_ms: applied,
    metric: target.metric,
    policy: report.scenarios[trial.scenario],
    baseline: {
      window: trial.window,
      evidence: trial.evidence,
      value: target.value,
      fraction: target.fraction,
      target: target.target,
      action: target.action,
    },
  };
}

export async function verifyChange(report: Report, raw: Uint8Array<ArrayBuffer>) {
  const [before, after, last] = report.trials;
  const trend = last.followUp;
  if (
    !trend ||
    !after.window ||
    !last.window ||
    report.trials.length !== 3 ||
    raw.length > changeLimit
  )
    throw Error();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  const obj = parseJSON(text);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error();
  const fields = obj as Record<string, unknown>;
  const expected = changeRecord(report, 0, fields.metric, fields.reference, fields.applied_at_ms);
  const { reference, applied_at_ms, metric, baseline } = expected;
  // Recreate the whole issued document from the current raw evidence. Reject extra
  // fields, noncanonical encodings and a change touching either measurement window.
  if (
    text !== canonical(expected) + "\n" ||
    applied_at_ms >= after.window[0] ||
    applied_at_ms >= last.window[0]
  )
    throw Error();
  const issue = trend.issues.find((item) => item.metric === metric);
  if (trend.status !== "INCONCLUSIVE" && !issue) throw Error();
  return {
    reference,
    applied_at_ms,
    metric,
    record_sha256: await sha256(raw),
    values: [before, after, last].map((row) => row.observed.values[metric]),
    unit: baseline.target.unit,
    result: issue?.result ?? null,
    next_action: trend.next_action,
    causal_effect: null,
  };
}
