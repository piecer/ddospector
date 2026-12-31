import { useId, useState } from "react";
import { Badge, Button, Field } from "../../components/ui";
import { goal, names } from "./Diagnosis.tsx";
import { guidance } from "./diagnosis";
import { label, type Translate as T } from "./historyLabels";
import { ReviewTriage } from "./ReviewTriage";
import { ReviewGaps } from "./ReviewGaps";
import type { FileChecks } from "./recollection";
import { ReviewPriorities } from "./ReviewPriorities";
import { gapChanges, ReviewGapChanges } from "./ReviewGapChanges";
import {
  alertCase,
  heldCase,
  type HistoryCase,
  type Difference,
  type HistoryReport,
} from "./reviewFile";

const list = (ids: number[]) => ids.map((n) => `#${n}`).join(", ");
const stamp = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", " UTC");

function Fingerprints({ entries, title }: { entries: [string, string | null][]; title: string }) {
  return (
    <details className="review-digests">
      <summary>{title}</summary>
      <dl>
        {entries.map(
          ([key, hash]) =>
            hash && (
              <div key={key}>
                <dt>{key}</dt>
                <dd>
                  <code>{hash}</code>
                </dd>
              </div>
            ),
        )}
      </dl>
    </details>
  );
}

function Change({ item, t }: { item: Difference; t: T }) {
  const value = (n: number) => (item.target.unit === "ms" ? `${n} ms` : `${(n / 100).toFixed(2)}%`);
  const advice = guidance[item.action];
  const earlier = t("Previous", "이전"),
    later = t("Current", "현재");
  const ratio = (part: Difference["current_fraction"]) =>
    part && (
      <small>
        {part.numerator}/{part.denominator}
      </small>
    );
  const sources = (side: string, set: Difference["previous_sources"]): [string, string | null][] =>
    Object.entries(set).map(([role, hash]) => [`${side} · ${label(role, t)}`, hash]);
  return (
    <section
      className="review-change"
      data-result={item.result}
      aria-label={t(...names[item.metric])}
    >
      <h4>
        {t(...names[item.metric])}
        <Badge
          tone={
            item.result === "BACK_IN_RANGE"
              ? "info"
              : item.result === "WORSENED"
                ? "warning"
                : "danger"
          }
        >
          {label(item.result, t)}
        </Badge>
      </h4>
      <dl className="review-measures">
        <div>
          <dt>{earlier}</dt>
          <dd>
            {value(item.from)}
            {ratio(item.previous_fraction)}
          </dd>
        </div>
        <div>
          <dt>{later}</dt>
          <dd>
            {value(item.to)}
            {ratio(item.current_fraction)}
          </dd>
        </div>
        <div>
          <dt>{t("Target", "허용 기준")}</dt>
          <dd>{goal(item)}</dd>
        </div>
      </dl>
      <p>{t(advice[0], advice[1])}</p>
      <Fingerprints
        title={t("Source fingerprints", "원본 지문")}
        entries={[
          ...sources(earlier, item.previous_sources),
          ...sources(later, item.current_sources),
        ]}
      />
    </section>
  );
}

function Case({
  row,
  id,
  changes,
  t,
}: {
  row: HistoryCase;
  id: string;
  changes: ReturnType<typeof gapChanges>;
  t: T;
}) {
  const advisory = guidance[row.next_action];
  const unchanged = row.observation === "UNCHANGED";
  const split = changes && !changes.withheld ? changes : null;
  const groups: [string, string[]][] = unchanged
    ? [[t("Previous and current", "이전·현재 공통"), row.current_blockers]]
    : [
        [t("Comparison", "이력 비교"), row.blockers],
        [t("Previous", "이전"), split?.previousOther ?? row.previous_blockers],
        [t("Current", "현재"), split?.currentOther ?? row.current_blockers],
      ];
  return (
    <article
      className="review-case"
      id={id}
      tabIndex={-1}
      aria-label={`${t("Current case", "현재 사례")} #${row.current}`}
    >
      <div className="review-line">
        <h3>
          {t("Case", "사례")} #{row.current}
        </h3>
        {row.previous !== null && (
          <span>
            {t("Previously", "이전")} #{row.previous}
          </span>
        )}
        <Badge>{label(row.observation, t)}</Badge>
        <Badge
          tone={row.review === "REVIEW_MISSING" || row.review === "PENDING" ? "warning" : "info"}
        >
          {label(row.review === "UNCHANGED" ? "CARRIED" : row.review, t)}
        </Badge>
        {row.escalation !== "NONE" && <Badge tone="danger">{label(row.escalation, t)}</Badge>}
      </div>
      <p>
        {t("Individual results", "단건 결과")} ·{" "}
        {!unchanged && row.previous_status && `${label(row.previous_status, t)} → `}
        <strong>{label(row.current_status, t)}</strong>
      </p>
      {changes && <ReviewGapChanges row={row} changes={changes} t={t} />}
      {groups.map(
        ([where, reasons]) =>
          reasons.length > 0 && (
            <div className="review-reasons" key={where}>
              <strong>
                {where} · {t("Evidence gaps", "보류 사유")}
              </strong>
              {reasons.map((code) => (
                <p key={code}>
                  {label(code, t)} <code>{code}</code>
                </p>
              ))}
            </div>
          ),
      )}
      {row.changes.length > 0 ? (
        <div className="review-metrics">
          {row.changes.map((item) => (
            <Change key={item.metric} item={item} t={t} />
          ))}
        </div>
      ) : (
        <p>
          {row.observation === "LATER_FOLLOWUP"
            ? t(
                "No threshold crossing or worsening listed.",
                "기준 통과 여부의 변화나 악화가 없습니다.",
              )
            : t("No new comparable metric pair.", "새로 비교할 수 있는 지표 쌍이 없습니다.")}
        </p>
      )}
      <p>
        <strong>{t("Next check", "다음 확인")}</strong> · {t(advisory[0], advisory[1])}
      </p>
      {row.next_action !== row.current_action && (
        <p>
          {t("Current case advice", "현재 단건 권고")} ·{" "}
          {t(guidance[row.current_action][0], guidance[row.current_action][1])}
        </p>
      )}
      <Fingerprints
        title={t("Change and report fingerprints", "조치 및 보고서 지문")}
        entries={[
          [t("Change", "조치"), row.change_sha256],
          [t("Previous report", "이전 보고서"), row.previous_report_sha256],
          [t("Current report", "현재 보고서"), row.current_report_sha256],
        ]}
      />
    </article>
  );
}

export function ReviewReport({
  report: r,
  digest,
  checks,
  t,
}: {
  report: HistoryReport;
  digest: string;
  checks: FileChecks;
  t: T;
}) {
  const [filter, setFilter] = useState("all");
  const id = useId();
  const urgent = r.attention.map((n) => r.cases[n - 1]);
  const ordered = [...urgent, ...r.cases.filter((c) => !r.attention.includes(c.current))];
  const alerts = ordered.filter(alertCase),
    holds = ordered.filter(heldCase);
  const changes = new Map(ordered.map((row) => [row, gapChanges(row)]));
  const matches = (row: HistoryCase) => {
    if (filter === "gaps") {
      const delta = changes.get(row);
      return !!delta && !delta.withheld && !!(delta.added.length || delta.absent.length);
    }
    if (filter === "alert") return alerts.includes(row);
    if (filter === "held") return holds.includes(row);
    if (filter === "pending") return r.pending.includes(row.current);
    return filter === "all";
  };
  return (
    <section className="review-report" aria-label={t("History comparison", "이력 비교")}>
      <div className="review-line">
        <h2>
          {t("History comparison", "이력 비교")} · {label(r.status, t)}
        </h2>
        <Badge tone="warning">
          {r.scope === "SYNTHETIC_REGRESSION_ONLY"
            ? t("Synthetic only", "합성 자료 전용")
            : t("Observation report", "관측 보고서")}
        </Badge>
        {r.incomplete && <Badge tone="warning">{t("Incomplete", "미확인 항목 있음")}</Badge>}
      </div>
      <p className="capture-note">
        {t(
          "Signatures not checked in this browser. Not a defense verdict.",
          "이 브라우저에서 서명을 검증하지 않습니다. 방어 성공 판정이 아닙니다.",
        )}
      </p>
      <p className="review-times">
        <time>
          {t("Previous", "이전")} · {stamp(r.previous_as_of_ms)}
        </time>
        <time>
          {t("Current", "현재")} · {stamp(r.current_as_of_ms)}
        </time>
        <span>
          {r.reviewer_changed
            ? t("Reviewer key changed", "검토자 키 변경")
            : t("Same reviewer key", "검토자 키 동일")}
        </span>
      </p>
      <code className="review-print">JSON SHA-256: {digest}</code>
      <dl className="review-summary">
        <div>
          <dt>{t("Current cases", "현재 사례")}</dt>
          <dd>{r.cases.length}</dd>
        </div>
        <div>
          <dt>{t("Current cases with alerts", "현재 경고 사례")}</dt>
          <dd>{alerts.length}</dd>
        </div>
        <div>
          <dt>{t("On hold", "판단 보류")}</dt>
          <dd>{holds.length}</dd>
        </div>
        <div>
          <dt>{t("Awaiting review", "미검토")}</dt>
          <dd>{r.pending.length}</dd>
        </div>
      </dl>
      {r.removed.length > 0 && (
        <div className="review-reasons" data-alert={!!r.removed_alerts.length}>
          <strong>
            {t("Missing from current report", "현재 보고서에서 사라진 이전 사례")}:{" "}
            {list(r.removed)}
          </strong>
          {r.removed_alerts.length > 0 && (
            <p>
              {t("Removed alerts", "누락된 경고")}: {list(r.removed_alerts)}
            </p>
          )}
          {r.removed_escalations.length > 0 && (
            <p>
              {t("Removed escalations", "누락된 상위 검토 요청")}: {list(r.removed_escalations)}
            </p>
          )}
          <p>
            {t(
              "Previous case numbers. Absence does not mean resolution.",
              "이전 사례 번호입니다. 목록에서 사라져도 문제가 해결된 것은 아닙니다.",
            )}
          </p>
        </div>
      )}
      <Fingerprints
        title={t("File and snapshot SHA-256", "파일 및 검토 이력 SHA-256")}
        entries={[
          [t("This file", "선택한 파일"), digest],
          [t("Previous review", "이전 검토"), r.previous_sha256],
          [t("Current review", "현재 검토"), r.current_sha256],
        ]}
      />
      <div className="review-tools">
        <Field label={t("Show cases", "사례 필터")}>
          <select value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="all">{t("All · attention first", "전체 · 확인 필요 우선")}</option>
            <option value="alert">{t("With alerts", "경고 있음")}</option>
            <option value="held">{t("On hold", "판단 보류")}</option>
            <option value="pending">{t("Awaiting review", "미검토")}</option>
            <option value="gaps">{t("Source reasons changed", "자료 보완 사유 변경")}</option>
          </select>
        </Field>
        <Button onClick={() => window.print()}>
          {t("Print history / Save PDF", "이력 인쇄 / PDF 저장")}
        </Button>
      </div>
      <p className="review-screen">
        {t(
          "Counts may overlap. Print includes all cases.",
          "항목별 건수는 중복될 수 있습니다. 인쇄에는 모든 사례가 포함됩니다.",
        )}
      </p>
      {!ordered.some(matches) && (
        <p className="review-screen" role="status">
          {t("No matching cases.", "해당하는 사례가 없습니다.")}
        </p>
      )}
      <ReviewPriorities
        changes={changes}
        matches={matches}
        scope={r.scope}
        digest={digest}
        checks={checks}
        filter={filter}
        id={id}
        t={t}
      />
      <ReviewGaps
        rows={urgent}
        matches={matches}
        synthetic={r.scope === "SYNTHETIC_REGRESSION_ONLY"}
        id={id}
        t={t}
      />
      <ReviewTriage
        rows={urgent}
        matches={matches}
        id={id}
        synthetic={r.scope === "SYNTHETIC_REGRESSION_ONLY"}
        t={t}
      />
      {ordered.map((row) => (
        <div key={row.current} className={matches(row) ? "" : "review-filtered"}>
          <Case row={row} id={`${id}-${row.current}`} changes={changes.get(row) ?? null} t={t} />
        </div>
      ))}
    </section>
  );
}
