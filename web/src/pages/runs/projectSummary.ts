import { sampleOf, type Project, type Reading, type Scenario } from "./project";

export const metrics = ["match", "detection", "availability", "latency", "cpu", "memory"] as const;
export type Metric = (typeof metrics)[number];
export type Change = "IMPROVED" | "WORSENED" | "UNCHANGED" | "UNKNOWN";
export type State = "WITHIN" | "OUTSIDE" | "UNKNOWN" | "NA";
export function origin(row: Reading) {
  return `${sampleOf(row) ? "SYNTHETIC" : "UNVERIFIED"}/${row.observations?.provenance ?? "NONE"}`;
}
// Compare exact ratios. Lower distance from the configured capture band is better;
// within-band movement is neutral, including when the policy expects a low ratio.
function measures(r: Reading, s: Scenario) {
  const n = r.ingress.comparable,
    o = r.observations,
    l = s.limits;
  const available = n > 0 && (r.egress.records === 0 || r.egress.comparable > 0);
  const distance = Math.max(
    0,
    n * s.range.minimum - 100 * r.matched,
    100 * r.matched - n * s.range.maximum,
  );
  const cap = (value: number | null | undefined, upper?: number, scale = 1) =>
    value == null || upper == null
      ? null
      : { value, within: value <= upper * scale, loss: value, denom: 1 };
  return {
    match: available
      ? {
          value: Math.floor((r.matched * 10000) / n),
          within: distance === 0,
          loss: distance,
          denom: n,
        }
      : null,
    detection: cap(o?.first_detection_ms, l?.detection_ms),
    availability:
      o?.service.included && l
        ? {
            value: Math.floor((o.successes * 10000) / o.service.included),
            within: o.successes * 100 >= l.availability_pct * o.service.included,
            loss: o.service.included - o.successes,
            denom: o.service.included,
          }
        : null,
    latency: cap(o?.p95_ms, l?.latency_ms),
    cpu: cap(o?.peak_cpu_bp, l?.cpu_pct, 100),
    memory: cap(o?.peak_memory_bp, l?.memory_pct, 100),
  };
}
export function summary(project: Project) {
  const latest = new Map<string, number>();
  const totals = { WITHIN: 0, OUTSIDE: 0, UNKNOWN: 0, NA: 0 };
  const results = project.records.map((r, i) => {
    const scenario = project.scenarios[r.scenario];
    const key = `${r.scenario}/${origin(r)}`;
    const prev = latest.get(key);
    latest.set(key, i);
    const before = prev === undefined ? null : measures(project.records[prev], scenario);
    const current = measures(r, scenario);
    const changes = {} as Record<Metric, Change>,
      values = {} as Record<Metric, number | null>,
      criteria = {} as Record<Metric, State>;
    for (const k of metrics) {
      const a = before?.[k],
        b = current[k];
      values[k] = b?.value ?? null;
      criteria[k] = !b
        ? k !== "match" && !scenario.limits
          ? "NA"
          : "UNKNOWN"
        : b.within
          ? "WITHIN"
          : "OUTSIDE";
      totals[criteria[k]]++;
      const delta = a && b ? b.loss * a.denom - a.loss * b.denom : null;
      changes[k] =
        delta === null
          ? "UNKNOWN"
          : delta === 0
            ? "UNCHANGED"
            : delta < 0
              ? "IMPROVED"
              : "WORSENED";
    }
    return {
      sequence: i + 1,
      previous: prev === undefined ? null : prev + 1,
      sample_id: sampleOf(r)?.sample_id ?? null,
      capture_provenance: sampleOf(r) ? "SYNTHETIC" : "UNVERIFIED",
      values,
      criteria,
      changes,
      ...r,
    };
  });
  return {
    kind: "offline_trial_summary_v1",
    scope: "UNVERIFIED_LOCAL_SUMMARIES",
    defense_verdict: null,
    name: project.name,
    scenarios: project.scenarios,
    results,
    criterion_counts: totals,
    units: {
      match: "bp",
      availability: "bp",
      cpu: "bp",
      memory: "bp",
      detection: "ms",
      latency: "ms",
    },
  };
}
