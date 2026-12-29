import { Button } from "../../components/ui";
import { goal, names } from "./Diagnosis.tsx";
import { rule } from "./diagnosis";
import { label, type Translate as T } from "./historyLabels";
import { heldCase, type HistoryCase } from "./reviewFile";

const order = ["RECURRENCE", "NEW_BREACH", "WORSENED", "BACK_IN_RANGE"];
const metrics = Object.keys(rule) as (keyof typeof rule)[];

// The history export has no readings for a blocked comparison. Suggest checks based on
// named sources only; do not infer a failed metric or borrow a target from another case.
function evidencePlan(row: HistoryCase, t: T) {
  const sources = new Set<string>();
  const checks = new Set<string>();
  const unchanged = row.observation === "UNCHANGED";
  const groups: [string, string[]][] = [
    [t("Comparison", "이력 비교"), row.blockers],
    [unchanged ? t("Both reviews", "두 검토 모두") : t("Current", "현재"), row.current_blockers],
    [t("Previous", "이전"), unchanged ? [] : row.previous_blockers],
  ];
  for (const [side, reasons] of groups) {
    for (const code of reasons) {
      // These are rollups; the detailed reason appears in the corresponding snapshot.
      if (code === "CURRENT_HELD" || code === "PREVIOUS_HELD") continue;
      if (code === "PROVENANCE" && reasons.some((reason) => reason.includes(":"))) continue;
      if (code === "SYNTHETIC" && reasons.length > 1) continue;
      sources.add(`${side} · ${label(code, t)}`);
      const [, role, issue] = code.split(":");
      if (issue) {
        for (const metric of metrics) {
          if (rule[metric].evidence.some((source) => source === role))
            checks.add(t(...names[metric]));
        }
      }
      if (code.includes("CLOCK") || code.includes("DETECTION_") || issue === "TIME_BOUNDARY")
        checks.add(t("Confirm clock alignment", "수집 시계와 오차 범위 확인"));
      if (code.includes("DETECTION_")) checks.add(t(...names.detection));
      if (["INGRESS_COUNT", "INGRESS_PROFILE", "EGRESS_WINDOW", "CAPTURE_BASIS"].includes(code))
        checks.add(t(...names.match));
      if (["CHANGE_COUNT", "CHANGE_TIME", "LEDGER_COVERAGE"].includes(code))
        checks.add(t("Check the change ledger", "변경 원장과 적용 시각 확인"));
      if (code === "BASIS_CHANGED")
        checks.add(t("Match device, path and policy", "동일 장비·경로·정책 확인"));
      if (code === "REUSED_INPUT" || code === "REUSED_FOLLOWUP")
        checks.add(t("Obtain an independent observation", "독립된 관측 원본 확보"));
      if (
        [
          "NO_WINDOW",
          "WINDOW_ORDER",
          "WINDOW_DURATION",
          "FOLLOWUP_TIME",
          "SAMPLE_COUNT",
          "SAMPLE_TIMES",
        ].includes(code)
      )
        checks.add(t("Align windows and sample schedules", "관측 구간과 표본 주기 대조"));
    }
  }
  return { sources: [...sources], checks: [...checks] };
}

function checklist(row: HistoryCase, t: T) {
  if (heldCase(row)) {
    const { sources, checks } = evidencePlan(row, t);
    return {
      sources,
      changes: [],
      fallback: checks.length
        ? checks.join(" · ")
        : t("Check original records and coverage", "원본과 수집 범위 확인"),
    };
  }
  const changes = [...row.changes].sort(
    (a, b) =>
      order.indexOf(a.result) - order.indexOf(b.result) ||
      metrics.indexOf(a.metric) - metrics.indexOf(b.metric),
  );
  const roles = new Set(changes.flatMap(({ metric }) => [...rule[metric].evidence]));
  return {
    sources: [
      roles.size
        ? [...roles].map((role) => label(role, t)).join(" · ")
        : t("Case report and review record", "단건 보고서·검토 기록"),
    ],
    changes,
    fallback:
      row.current_status === "RECURRENCE" || row.current_status === "REVIEW"
        ? t("Find the affected metric in the case report", "단건 보고서에서 대상 지표 확인")
        : t("Review the record before selecting a retest", "검토 기록 확인 후 재측정 여부 결정"),
  };
}

export function ReviewTriage({
  rows,
  matches,
  id,
  synthetic,
  t,
}: {
  rows: HistoryCase[];
  matches: (row: HistoryCase) => boolean;
  id: string;
  synthetic: boolean;
  t: T;
}) {
  if (!rows.length) return null;
  const title = t("Checks and retests", "확인 및 재측정");
  return (
    <section
      className={`review-triage${rows.some(matches) ? "" : " review-filtered"}`}
      aria-label={title}
    >
      <h3>{title}</h3>
      <p>
        {synthetic
          ? t(
              "Synthetic only · use for practice, not field results.",
              "합성 자료 전용 · 실측이 아닌 검토 연습입니다.",
            )
          : t(
              "Report order. Check evidence gaps before interpreting a trend.",
              "보고서 순서입니다. 근거가 부족하면 추세 판단보다 자료 확인이 먼저입니다.",
            )}
      </p>
      <ol>
        {rows.map((row) => {
          const { sources, changes, fallback } = checklist(row, t);
          const held = heldCase(row);
          return (
            <li key={row.current} className={matches(row) ? "" : "review-filtered"}>
              <div>
                <strong>
                  #{row.current} · {t("Case", "단건")} {label(row.current_status, t)}
                </strong>
                {held && <span>{label("EVIDENCE", t)}</span>}
                {row.observation !== "LATER_FOLLOWUP" && <span>{label(row.observation, t)}</span>}
                {row.review === "PENDING" || row.review === "REVIEW_MISSING" ? (
                  <span>{label(row.review, t)}</span>
                ) : null}
                {row.escalation !== "NONE" && <span>{label(row.escalation, t)}</span>}
              </div>
              <div>
                <strong>{t("Evidence to check first", "우선 확인할 근거")}</strong>
                {sources.slice(0, 3).map((source) => (
                  <span key={source}>{source}</span>
                ))}
                {sources.length > 3 && (
                  <span>
                    {t(
                      `+${sources.length - 3} in details`,
                      `상세에 ${sources.length - 3}개 더 있음`,
                    )}
                  </span>
                )}
              </div>
              <div>
                <strong>
                  {held
                    ? t("Before retesting", "자료 보완 후 확인할 항목")
                    : t("Retest or review", "재측정·검토 항목")}
                </strong>
                {changes.length ? (
                  changes.map((item) => (
                    <span key={item.metric} data-result={item.result}>
                      {label(item.result, t)} · {t(...names[item.metric])} {goal(item)}
                    </span>
                  ))
                ) : (
                  <span>{fallback}</span>
                )}
              </div>
              <Button
                className="review-screen"
                onClick={() => document.getElementById(`${id}-${row.current}`)?.focus()}
              >
                {t(`View case #${row.current}`, `사례 #${row.current} 보기`)}
              </Button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
