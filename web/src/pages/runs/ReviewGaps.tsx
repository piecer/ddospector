import { Button } from "../../components/ui";
import { label, type Translate as T } from "./historyLabels";
import type { HistoryCase } from "./reviewFile";

const phases = ["before", "after", "followup"];
const sources = ["service", "events", "resources", "ingress", "egress"];
type Entry = { row: HistoryCase; current: string[]; previous: string[] };

// Only validated phase:source:reason codes identify a collection target. A row may
// have many reasons in two snapshots but contributes just one current case per group.
function sharedGaps(rows: HistoryCase[], matches: (row: HistoryCase) => boolean) {
  const groups = new Map<string, Map<number, Entry>>();
  for (const row of rows) {
    for (const side of ["current", "previous"] as const) {
      if (side === "previous" && row.observation === "UNCHANGED") continue;
      for (const code of row[`${side}_blockers`]) {
        const [phase, source, reason] = code.split(":");
        if (!reason) continue;
        const key = `${phase}:${source}`;
        if (!groups.has(key)) groups.set(key, new Map());
        const cases = groups.get(key)!;
        if (!cases.has(row.current)) cases.set(row.current, { row, current: [], previous: [] });
        cases.get(row.current)![side].push(reason);
      }
    }
  }
  // Only the count for the screen depends on the filter. Print keeps all groups and cases.
  return phases.flatMap((phase) =>
    sources.flatMap((source) => {
      const key = `${phase}:${source}`;
      const cases = groups.get(key);
      if (!cases || cases.size < 2) return [];
      const entries = [...cases.values()];
      return [{ key, entries, visible: entries.filter(({ row }) => matches(row)).length }];
    }),
  );
}

export function ReviewGaps({
  rows,
  matches,
  synthetic,
  id,
  t,
}: {
  rows: HistoryCase[];
  matches: (row: HistoryCase) => boolean;
  synthetic: boolean;
  id: string;
  t: T;
}) {
  const groups = sharedGaps(rows, matches);
  if (!groups.length) return null;
  const title = t("Shared evidence gaps", "공통 자료 보완");
  const count = (n: number) => t(`${n} cases`, `${n}개 사례`);
  const reasons = (codes: string[]) => codes.map((code) => label(code, t)).join(", ");
  const show = groups.some((group) => group.visible >= 2);
  return (
    <section className={show ? "review-gaps" : "review-gaps review-filtered"} aria-label={title}>
      <h3>{title}</h3>
      <p>
        {synthetic && <strong>{t("Synthetic only", "합성 자료 전용")} · </strong>}
        {t(
          "Grouped by observation phase and source type. Numbers on the left refer to current cases. Check each source separately.",
          "관측 단계와 원본 종류가 같은 사례를 모았습니다. 왼쪽 번호는 현재 사례입니다. 원본은 사례별로 확인하세요.",
        )}
      </p>
      {groups.map(({ key, entries, visible }) => (
        <section key={key} className={visible >= 2 ? "gap-group" : "gap-group review-filtered"}>
          <h4>
            {label(key, t)}
            <span className="review-screen">{count(visible)}</span>
            <span className="review-print">{count(entries.length)}</span>
          </h4>
          {entries.map(({ row, current, previous }) => (
            <div
              key={row.current}
              className={matches(row) ? "gap-entry" : "gap-entry review-filtered"}
            >
              <Button
                className="review-screen"
                aria-label={t(
                  `Open current case #${row.current}: ${label(key, t)}`,
                  `현재 사례 #${row.current} 열기: ${label(key, t)}`,
                )}
                onClick={() => document.getElementById(`${id}-${row.current}`)?.focus()}
              >
                #{row.current}
              </Button>
              <strong className="review-print">
                {t("Case", "사례")} #{row.current}
              </strong>
              <div>
                {current.length > 0 && (
                  <p>
                    {row.observation === "UNCHANGED"
                      ? t(
                          `Both reviews · Previous #${row.previous}`,
                          `이전 #${row.previous}와 같은 관측`,
                        )
                      : t("Current", "현재")}{" "}
                    · {reasons(current)}
                  </p>
                )}
                {previous.length > 0 && (
                  <p>
                    {t("Previous", "이전")} #{row.previous} · {reasons(previous)}
                  </p>
                )}
              </div>
            </div>
          ))}
        </section>
      ))}
    </section>
  );
}
