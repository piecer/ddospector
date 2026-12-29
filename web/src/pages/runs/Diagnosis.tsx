import type { diagnose } from "./diagnosis";
import type { Metric } from "./projectSummary";

type Report = ReturnType<typeof diagnose>;
type Review = Report["trials"][number];
type T = (en: string, ko: string) => string;
export const names: Record<Metric, [string, string]> = {
  match: ["PCAP match", "PCAP 일치율"],
  detection: ["First detection offset", "첫 탐지 시차"],
  availability: ["Probe success", "점검 성공률"],
  latency: ["Successful p95", "성공 응답 p95"],
  cpu: ["Peak CPU", "CPU 최대"],
  memory: ["Peak memory", "메모리 최대"],
};
export const labels: Record<string, [string, string]> = {
  REPEATED_RETURN: ["Back in range twice", "두 차례 기준 복귀"],
  RECURRENCE: ["Breach recurred", "재이탈"],
  STABLE: ["No breach or worsening", "기준 유지 · 악화 없음"],
  TEMPORARY_BREACH: ["Temporary breach", "일시적 이탈"],
  LATE_RETURN: ["Only latest in range", "최종 관측에서만 복귀"],
  NEW_BREACH: ["New breach", "신규 이탈"],
  BASELINE: ["First observation", "첫 관측"],
  INCONCLUSIVE: ["Effect inconclusive", "효과 판단 보류"],
  REGRESSION: ["Regression", "악화 확인"],
  TRADE_OFF: ["Improvement with side effects", "개선·악화 동시 관측"],
  RETURNED_TO_RANGE: ["Back in range", "관측 기준 복귀"],
  PARTIAL: ["Progress, still outside", "일부 개선 · 이탈 잔존"],
  OPEN: ["Still outside", "이탈 지속"],
  NO_BREACH: ["Remains in range", "관측 기준 유지"],
  MISSING_SOURCE: ["File missing", "파일 없음"],
  EMPTY_SOURCE: ["No rows", "자료 행 없음"],
  OUT_OF_WINDOW: ["All rows outside the window", "구간 내 자료 없음"],
  NO_DETECT_EVENT: ["No DETECT record", "탐지 기록 없음"],
  NO_SUCCESSFUL_PROBE: ["No successful probe", "성공 점검 없음"],
  NO_COMPARABLE_PACKETS: ["No comparable packets", "비교 대상 없음"],
  SYNTHETIC: ["Synthetic data", "합성 자료"],
  REUSED_INPUT: ["Reused file", "입력 재사용"],
  CAPTURE_BASIS: ["Identical, empty or incomplete captures", "동일·빈 캡처 또는 제외 기록"],
  MISSING_METRIC: ["Missing metric", "미확인 지표"],
  INGRESS_COUNT: ["Different capture counts", "유입 건수 차이"],
  NO_WINDOW: ["No observation window", "관측 구간 없음"],
  WINDOW_ORDER: ["Overlapping or reversed windows", "구간 중첩·역전"],
  WINDOW_DURATION: ["Different durations", "구간 길이 차이"],
  SAMPLE_COUNT: ["Different sample counts", "표본 수 차이"],
  HIGH: ["Service first", "서비스 우선"],
  REVIEW: ["Review", "검토"],
  EVIDENCE: ["Evidence gap", "근거 부족"],
  SERVICE_AND_RESOURCE: [
    "Service and resource thresholds were exceeded in the same window. Check the timing of peaks against service errors.",
    "같은 구간에서 서비스와 자원 지표가 모두 기준을 벗어났습니다. 자원 정점과 오류 시각을 대조하세요.",
  ],
  SERVICE_AND_BLOCK: [
    "Block events and service issues share a window. Verify affected requests before attributing a false positive.",
    "같은 구간에 차단 이벤트와 서비스 이상이 있습니다. 오탐으로 단정하지 말고 영향받은 요청부터 대조하세요.",
  ],
};
export function goal(f: Pick<Review["findings"][number], "metric" | "target">) {
  const { min, max, unit } = f.target;
  if (unit === "ms") return `≤ ${max} ms`;
  if (f.metric === "match") return `${min / 100}–${max / 100}%`;
  return f.metric === "availability" ? `≥ ${min / 100}%` : `≤ ${max / 100}%`;
}
export function Diagnosis({ report, index, t }: { report: Report; index: number; t: T }) {
  const r = report.trials[index];
  const trend = r.followUp;
  const [capture, csv] = r.source.split("/");
  const outside = r.findings.filter((f) => f.state === "OUTSIDE").length;
  const text = (code: string) => t(...labels[code]);
  const list = (items: Metric[]) => items.map((k) => t(...names[k])).join(", ");
  const title = t("Defense diagnostics", "방어 진단");
  return (
    <section className="defense-review" aria-label={title}>
      <h4>
        {title} · {text(r.status)}
      </h4>
      <p>
        {t("Outside", "기준 이탈")} {outside} · {t("Evidence gaps", "근거 부족")}{" "}
        {r.findings.length - outside}
        {" · "}
        {capture === "SYNTHETIC"
          ? t("Synthetic PCAP", "합성 PCAP")
          : t("Unverified PCAP", "미검증 PCAP")}
        {csv !== "NONE" &&
          (csv === "SYNTHETIC"
            ? t(" / synthetic CSV", " / 합성 CSV")
            : t(" / unverified CSV", " / 미검증 CSV"))}
      </p>
      <p>
        {t(
          "Observed thresholds only. No cause or overall defense verdict. Confirm device and workload independently.",
          "관측 기준만 대조합니다. 원인·종합 방어 판정이 아닙니다. 장비와 부하 조건은 별도로 확인하세요.",
        )}
      </p>
      {r.blockers.length > 0 && (
        <p>
          <strong>{t("Not comparable", "비교 보류 사유")}</strong> ·{" "}
          {r.blockers.map(text).join(" · ")}
        </p>
      )}
      {r.progress.length > 0 && (
        <p>
          {t("Improved metrics", "개선 항목")} · {list(r.progress)}
        </p>
      )}
      {r.restored.length > 0 && (
        <p>
          {t("Returned to target", "기준 복귀")} · {list(r.restored)}
        </p>
      )}
      {r.worsened.length > 0 && (
        <p>
          {t("Watch for regression", "악화 항목")} · {list(r.worsened)}
        </p>
      )}
      {trend && (
        <section
          className="defense-finding"
          aria-label={t("Three observations", "세 번의 관측 추적")}
        >
          <strong>
            {t("Three observations · summary only", "세 번의 관측 추적 · 요약 기준")} ·{" "}
            {text(trend.status)}
          </strong>
          <small>{trend.sequences.map((n) => `#${n}`).join(" → ")}</small>
          {trend.blockers.length > 0 && <p>{trend.blockers.map(text).join(" · ")}</p>}
          {trend.issues.map((issue) => (
            <p key={issue.metric}>
              {t(...names[issue.metric])} ·{" "}
              {issue.values
                .map((n) =>
                  n === null
                    ? "—"
                    : issue.target.unit === "ms"
                      ? `${n} ms`
                      : `${(n / 100).toFixed(2)}%`,
                )
                .join(" → ")}{" "}
              · {text(issue.result)} ({goal(issue)})
            </p>
          ))}
          {trend.worsened.length > 0 && (
            <p>
              {t("Worsened at least once", "한 번 이상 악화")} · {list(trend.worsened)}
            </p>
          )}
          <p>{t(report.guidance[trend.next_action][0], report.guidance[trend.next_action][1])}</p>
        </section>
      )}
      {r.context.map((code) => (
        <p key={code}>{text(code)}</p>
      ))}
      {!r.findings.length && (
        <p>
          {t(
            "No observed breaches in configured metrics.",
            "설정한 지표의 관측값이 모두 기준 안에 있습니다.",
          )}
        </p>
      )}
      {r.findings.map((f) => (
        <div className="defense-finding" key={f.metric} data-priority={f.priority}>
          <strong>
            {text(f.priority)} · {t(...names[f.metric])} ·{" "}
            {f.value === null
              ? text(f.reason)
              : f.target.unit === "ms"
                ? `${f.value} ms`
                : `${(f.value / 100).toFixed(2)}%`}
            {f.value !== null &&
              (f.reason === "BELOW_MINIMUM"
                ? t(" · below minimum", " · 하한 미달")
                : t(" · above maximum", " · 상한 초과"))}
          </strong>
          <p>{t(report.guidance[f.action][0], report.guidance[f.action][1])}</p>
          <small>
            {t("Recheck", "재검증 기준")} {goal(f)}
            {f.fraction && ` · ${f.fraction.numerator}/${f.fraction.denominator}`} ·{" "}
            {f.evidence
              .map((key) => `${key} ${r.evidence[key]?.sha256?.slice(0, 12) ?? "—"}`)
              .join(" · ")}
          </small>
        </div>
      ))}
    </section>
  );
}
