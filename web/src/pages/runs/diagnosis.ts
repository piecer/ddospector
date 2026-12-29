// Deterministic triage of validated local observations. Never publishes a verdict.
import { append, createProject, type TrialEntry, type Project, type Scenario } from "./project";
import { origin, summary, type Metric } from "./projectSummary";

type Trial = ReturnType<typeof summary>["results"][number];
export const rule = {
  availability: { action: "CHECK_SERVICE", evidence: ["service"] },
  latency: { action: "TRACE_LATENCY", evidence: ["service"] },
  match: { action: "CHECK_CAPTURE", evidence: ["ingress", "egress"] },
  detection: { action: "CHECK_DETECTION", evidence: ["events"] },
  cpu: { action: "REVIEW_CPU", evidence: ["resources"] },
  memory: { action: "REVIEW_MEMORY", evidence: ["resources"] },
} as const;
// Export the same review instructions in both locales. No imported text is executed.
export const guidance = {
  CHECK_SERVICE: [
    "Check failed probe timestamps against application errors and policy logs. Retest with the same probe schedule.",
    "측정 실패 시각을 앱 오류·정책 로그와 대조하고 같은 점검 주기로 다시 확인하세요.",
  ],
  TRACE_LATENCY: [
    "Separate backend delay from queuing. Compare successful responses only and check failures separately.",
    "서버 처리 지연과 대기 시간을 구분하세요. 성공 응답의 p95와 실패 건수를 함께 재확인하세요.",
  ],
  CHECK_CAPTURE: [
    "Confirm both collection points, capture completeness and address translation before reviewing policy matches.",
    "양쪽 관측 지점·수집 누락·주소 변환을 확인한 뒤 정책 기록과 대조하세요.",
  ],
  CHECK_DETECTION: [
    "Check device clock alignment and log delivery lag before interpreting the first detection offset.",
    "장비 시계와 로그 전달 지연을 확인한 뒤 최초 탐지 시차를 다시 비교하세요.",
  ],
  REVIEW_CPU: [
    "Check per-process CPU and queue depth around the peak. Compare against the same workload.",
    "최댓값 부근의 프로세스별 CPU와 대기열을 확인하고 같은 부하 조건으로 비교하세요.",
  ],
  REVIEW_MEMORY: [
    "Check sustained memory pressure and recovery after the peak, not just the maximum.",
    "메모리 사용량이 지속해서 높은지, 정점 이후 회복했는지 확인하세요.",
  ],
  CHECK_ORIGINALS: [
    "Check all three original sets and the device change record before treating this trend as a recovery.",
    "요약만으로 회복을 확정하지 마세요. 세 원본 자료와 장비 변경 기록을 대조하세요.",
  ],
  MONITOR: [
    "Keep the original evidence and monitor the next comparable window. This is not a causal verdict.",
    "원본을 보존하고 같은 조건의 다음 구간을 관찰하세요. 조치의 인과 효과가 입증된 것은 아닙니다.",
  ],
  REVIEW_RECURRENCE: [
    "Compare service and device logs for the recurring breach with the earlier in-range window.",
    "재이탈 구간의 서비스·장비 기록을 대조하세요. 직전 기준 이내 구간과 달라진 점을 확인하세요.",
  ],
  REVIEW_TREND: [
    "Check outstanding or temporary deviations and worsening metrics before closing the issue. Retest under the same conditions.",
    "남은 이탈과 일시적 이탈, 악화 지표를 확인한 뒤 같은 조건으로 재검증하세요.",
  ],
  COLLECT_EVIDENCE: [
    "Check the indicated source and time window. Missing evidence is not a measured failure.",
    "표시된 출처와 관측 구간을 확인하세요. 자료 부족은 실패로 판정하지 않습니다.",
  ],
} as const;
const ordered = Object.keys(rule) as Metric[];
export function target(k: Metric, s: Scenario) {
  if (k === "match") return { min: s.range.minimum * 100, max: s.range.maximum * 100, unit: "bp" };
  const l = s.limits;
  if (!l) throw Error("Missing observation limits");
  switch (k) {
    case "availability":
      return { min: l.availability_pct * 100, max: 10000, unit: "bp" };
    case "latency":
      return { min: 0, max: l.latency_ms, unit: "ms" };
    case "detection":
      return { min: 0, max: l.detection_ms, unit: "ms" };
    case "cpu":
      return { min: 0, max: l.cpu_pct * 100, unit: "bp" };
    case "memory":
      return { min: 0, max: l.memory_pct * 100, unit: "bp" };
  }
}
function missing(r: Trial, k: Metric) {
  if (k === "match") return "NO_COMPARABLE_PACKETS";
  const o = r.observations;
  const source = o?.[rule[k].evidence[0]];
  if (!source?.sha256) return "MISSING_SOURCE";
  if (!source.included) return source.excluded ? "OUT_OF_WINDOW" : "EMPTY_SOURCE";
  return k === "latency" ? "NO_SUCCESSFUL_PROBE" : "NO_DETECT_EVENT";
}
function finding(r: Trial, s: Scenario, metric: Metric) {
  const o = r.observations,
    value = r.values[metric],
    state = r.criteria[metric];
  const bounds = target(metric, s);
  const fraction =
    metric === "match"
      ? { numerator: r.matched, denominator: r.ingress.comparable }
      : metric === "availability" && o
        ? { numerator: o.successes, denominator: o.service.included }
        : null;
  return {
    metric,
    value,
    state,
    fraction,
    target: bounds,
    evidence: rule[metric].evidence,
    action: state === "UNKNOWN" ? ("COLLECT_EVIDENCE" as const) : rule[metric].action,
    reason:
      value === null ? missing(r, metric) : value < bounds.min ? "BELOW_MINIMUM" : "ABOVE_MAXIMUM",
    priority:
      state === "UNKNOWN"
        ? "EVIDENCE"
        : metric === "availability" || metric === "latency"
          ? "HIGH"
          : "REVIEW",
  };
}
// Summary comparability is necessary, not proof that the device or workload was identical.
function conditions(before: Trial, after: Trial) {
  const reasons = new Set<string>();
  if (origin(before) !== origin(after)) reasons.add("SOURCE_MISMATCH");
  const fingerprints = (t: Trial) => [
    t.ingress.sha256,
    t.egress.sha256,
    t.observations?.service.sha256,
    t.observations?.resources.sha256,
    t.observations?.events.sha256,
  ];
  const previous = new Set(fingerprints(before));
  if (fingerprints(after).some((hash) => hash && previous.has(hash))) reasons.add("REUSED_INPUT");
  for (const t of [before, after]) {
    if (t.sample_id || t.observations?.provenance === "SYNTHETIC") reasons.add("SYNTHETIC");
    if (
      t.ingress.sha256 === t.egress.sha256 ||
      [t.ingress, t.egress].some((c) => !c.comparable || c.comparable !== c.records)
    )
      reasons.add("CAPTURE_BASIS");
    if (ordered.some((k) => t.criteria[k] === "UNKNOWN")) reasons.add("MISSING_METRIC");
  }
  if (before.ingress.comparable !== after.ingress.comparable) reasons.add("INGRESS_COUNT");
  const a = before.observations,
    b = after.observations;
  if (!a || !b) reasons.add("NO_WINDOW");
  else {
    if (a.end_ms >= b.start_ms) reasons.add("WINDOW_ORDER");
    if (a.end_ms - a.start_ms !== b.end_ms - b.start_ms) reasons.add("WINDOW_DURATION");
    if (a.service.included !== b.service.included || a.resources.included !== b.resources.included)
      reasons.add("SAMPLE_COUNT");
  }
  return [...reasons];
}
function assess(r: Trial, previous: Trial | undefined, extra: string[]) {
  const blockers = previous ? [...conditions(previous, r), ...extra] : [];
  if (blockers.length)
    return {
      status: "INCONCLUSIVE",
      blockers,
      restored: [],
      newBreaches: [],
      worsened: [],
      progress: [],
    };
  const restored = ordered.filter(
    (k) => previous?.criteria[k] === "OUTSIDE" && r.criteria[k] === "WITHIN",
  );
  const newBreaches = ordered.filter(
    (k) => previous?.criteria[k] === "WITHIN" && r.criteria[k] === "OUTSIDE",
  );
  const worsened = ordered.filter((k) => r.changes[k] === "WORSENED");
  const progress = ordered.filter((k) => r.changes[k] === "IMPROVED");
  // A better in-band reading counts for trade-offs, not resolution of an unrelated breach.
  const breachImproved = progress.some((k) => previous?.criteria[k] === "OUTSIDE");
  const status = !previous
    ? "BASELINE"
    : worsened.length
      ? progress.length
        ? "TRADE_OFF"
        : "REGRESSION"
      : ordered.some((k) => r.criteria[k] === "OUTSIDE")
        ? breachImproved
          ? "PARTIAL"
          : "OPEN"
        : restored.length
          ? "RETURNED_TO_RANGE"
          : "NO_BREACH";
  return { status, restored, newBreaches, worsened, progress, blockers };
}
function describe(r: Trial, s: Scenario, previous: Trial | undefined, extra: string[]) {
  const o = r.observations;
  const findings = ordered
    .filter((k) => r.criteria[k] === "OUTSIDE" || r.criteria[k] === "UNKNOWN")
    .map((k) => finding(r, s, k));
  const comparison = assess(r, previous, extra);
  const context: string[] = [];
  if (o && (r.criteria.availability === "OUTSIDE" || r.criteria.latency === "OUTSIDE")) {
    if (r.criteria.cpu === "OUTSIDE" || r.criteria.memory === "OUTSIDE")
      context.push("SERVICE_AND_RESOURCE");
    if (o.events.included > o.detections) context.push("SERVICE_AND_BLOCK");
  }
  return {
    sequence: r.sequence,
    scenario: r.scenario,
    previous: previous?.sequence ?? null,
    source: origin(r),
    window: o ? [o.start_ms, o.end_ms] : null,
    evidence: {
      ingress: r.ingress,
      egress: r.egress,
      events: o?.events ?? null,
      service: o?.service ?? null,
      resources: o?.resources ?? null,
    },
    observed: {
      matched: r.matched,
      successes: o?.successes ?? null,
      detections: o?.detections ?? null,
      blocks: o ? o.events.included - o.detections : null,
      values: r.values,
      criteria: r.criteria,
      changes: previous && !comparison.blockers.length ? r.changes : null,
    },
    findings,
    context,
    ...comparison,
  };
}
// Follow a single scenario and source chain, not three arbitrary neighboring rows.
function followUp(
  first: Trial,
  second: Trial,
  last: Trial,
  scenario: Scenario,
  extra: string[],
  raw: boolean,
) {
  const sequences = [first.sequence, second.sequence, last.sequence];
  const blockers = [
    ...new Set([
      ...conditions(first, second),
      ...conditions(second, last),
      ...conditions(first, last),
      ...extra,
    ]),
  ];
  if (blockers.length)
    return {
      sequences,
      status: "INCONCLUSIVE",
      blockers,
      issues: [],
      worsened: [],
      next_action: "COLLECT_EVIDENCE" as const,
    };

  const worsened = ordered.filter(
    (k) => second.changes[k] === "WORSENED" || last.changes[k] === "WORSENED",
  );
  const issues = ordered.flatMap((metric) => {
    const baseline = first.criteria[metric] === "OUTSIDE";
    const immediate = second.criteria[metric] === "OUTSIDE";
    const latest = last.criteria[metric] === "OUTSIDE";
    if (!baseline && !immediate && !latest) return [];
    const result = !baseline
      ? latest
        ? "NEW_BREACH"
        : "TEMPORARY_BREACH"
      : immediate
        ? latest
          ? "OPEN"
          : "LATE_RETURN"
        : latest
          ? "RECURRENCE"
          : "REPEATED_RETURN";
    return [
      {
        metric,
        result,
        target: target(metric, scenario),
        evidence: rule[metric].evidence,
        values: [first.values[metric], second.values[metric], last.values[metric]],
      },
    ];
  });
  const status = issues.some((issue) => issue.result === "RECURRENCE")
    ? "RECURRENCE"
    : worsened.length || issues.some((issue) => issue.result !== "REPEATED_RETURN")
      ? "REVIEW"
      : issues.length
        ? "REPEATED_RETURN"
        : "STABLE";
  const next_action: keyof typeof guidance =
    status === "RECURRENCE"
      ? "REVIEW_RECURRENCE"
      : status === "REVIEW"
        ? "REVIEW_TREND"
        : raw
          ? "MONITOR"
          : "CHECK_ORIGINALS";
  return { sequences, status, blockers, issues, worsened, next_action };
}

export function diagnose(project: Project, rawEdges?: string[][]) {
  const { results, scenarios } = summary(project);
  // A raw request has one fixed policy and explicitly ordered trials. Never silently
  // skip an incompatible middle observation by following the summary source chain.
  if (rawEdges && (scenarios.length !== 1 || rawEdges.length !== results.length - 1))
    throw Error("Invalid retest chain");
  const prior = (r: Trial) =>
    rawEdges ? results[r.sequence - 2] : r.previous === null ? undefined : results[r.previous - 1];
  const edge = (r: Trial) => rawEdges?.[r.sequence - 2] ?? [];
  const used = new Set(results.map((r) => r.scenario));
  return {
    kind: "offline_diagnosis_v1",
    basis: "SUMMARY_ONLY",
    scope: "OBSERVATIONS_ONLY",
    defense_verdict: null,
    // Preserve local indices but do not export server links or unused definitions.
    scenarios: scenarios.map(({ name, version, range, limits }, i) =>
      used.has(i) ? { name, version, range, limits } : null,
    ),
    guidance,
    trials: results.map((r) => {
      const s = scenarios[r.scenario];
      const previous = prior(r);
      const first = previous && prior(previous);
      return {
        ...describe(r, s, previous, edge(r)),
        followUp:
          first && previous
            ? followUp(first, previous, r, s, [...edge(previous), ...edge(r)], !!rawEdges)
            : null,
      };
    }),
  };
}

export function diagnoseEntry(entry: TrialEntry) {
  const scenario = {
    name: "Current",
    version: 1,
    range: entry.range,
    limits: entry.observations?.limits ?? null,
  };
  return diagnose(append({ ...createProject("Preview"), scenarios: [scenario] }, 0, entry));
}
