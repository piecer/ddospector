import { Button } from "../../components/ui";
import type { gapChanges } from "./ReviewGapChanges";
import { label, type Translate as T } from "./historyLabels";
import type { HistoryCase } from "./reviewFile";

type Changes = ReadonlyMap<HistoryCase, ReturnType<typeof gapChanges>>;
type Target = { cases: Set<number>; continuing: Set<number>; added: Set<number> };

// Match reasons inside each reviewed case before grouping by phase and source.
// A case may have both a continuing and a new reason but counts only once for reach.
function priorities(changes: Changes, matches: (row: HistoryCase) => boolean) {
  const targets = new Map<string, Target>();
  const previous = new Map<string, Set<number>>();
  const withheld: number[] = [];
  for (const [row, delta] of changes) {
    if (!delta || !matches(row)) continue;
    if (delta.withheld) {
      withheld.push(row.current);
      continue;
    }
    for (const kind of ["continuing", "added", "absent"] as const) {
      for (const code of delta[kind]) {
        const key = code.slice(0, code.lastIndexOf(":"));
        if (kind === "absent") {
          if (!previous.has(key)) previous.set(key, new Set());
          previous.get(key)!.add(row.current);
          continue;
        }
        if (!targets.has(key))
          targets.set(key, { cases: new Set(), continuing: new Set(), added: new Set() });
        const target = targets.get(key)!;
        target.cases.add(row.current);
        target[kind].add(row.current);
      }
    }
  }
  // Stable ties retain the first occurrence in the filtered review order.
  const ranked = [...targets].sort(
    ([, a], [, b]) => b.cases.size - a.cases.size || b.continuing.size - a.continuing.size,
  );
  if (!ranked.length && !previous.size && !withheld.length) return null;
  return { ranked, previous, withheld };
}

const numbers = (ids: Iterable<number>) => [...ids].map((n) => `#${n}`).join(", ");

type Props = {
  changes: Changes;
  matches: (row: HistoryCase) => boolean;
  synthetic: boolean;
  id: string;
  t: T;
};

export function ReviewPriorities({ changes, matches, synthetic, id, t }: Props) {
  const all = priorities(changes, () => true);
  if (!all) return null;
  const visible = priorities(changes, matches);
  const title = t("Recollection priorities", "재수집 우선순위");
  const list = ({ ranked, previous, withheld }: NonNullable<typeof all>, print: boolean) => (
    <div className={print ? "review-print" : "review-screen"}>
      {!ranked.length && (
        <p>{t("No current reasons to rank.", "순위를 매길 현재 사유가 없습니다.")}</p>
      )}
      {ranked.map(([key, target], i) => (
        <div
          className="priority-target"
          role={print ? undefined : "group"}
          aria-label={print ? undefined : label(key, t)}
          key={key}
        >
          <div>
            <h4>
              {i + 1}. {label(key, t)}
            </h4>
            <div className="review-line">
              <strong>
                {t(
                  target.cases.size === 1 ? "1 case" : `${target.cases.size} cases`,
                  `${target.cases.size}개 사례`,
                )}
              </strong>
              <span>
                {t("Still reported", "계속 보고")}: {target.continuing.size}
              </span>
              <span>
                {t("Newly reported", "신규 보고")}: {target.added.size}
              </span>
            </div>
          </div>
          <div className="review-line">
            {print
              ? numbers(target.cases)
              : [...target.cases].map((n) => (
                  <Button
                    key={n}
                    aria-label={t(`Case #${n}: ${label(key, t)}`, `사례 #${n}: ${label(key, t)}`)}
                    onClick={() => document.getElementById(`${id}-${n}`)?.focus()}
                  >
                    #{n}
                  </Button>
                ))}
          </div>
        </div>
      ))}
      {previous.size > 0 && (
        <div className="priority-exclusion">
          <strong>{t("Previous only · not ranked", "현재 미보고 · 순위 제외")}</strong>
          {[...previous].map(([key, ids]) => (
            <p key={key}>
              {label(key, t)}: {numbers(ids)}
            </p>
          ))}
          <p>
            {t(
              "An absent reason does not prove resolution.",
              "사유가 사라져도 해결이 입증된 것은 아닙니다.",
            )}
          </p>
        </div>
      )}
      {withheld.length > 0 && (
        <p className="priority-exclusion">
          <strong>{t("Comparison withheld · not ranked", "대조 보류 · 순위 제외")}: </strong>
          {numbers(withheld)}
        </p>
      )}
    </div>
  );
  return (
    <section
      className={visible ? "review-priorities" : "review-priorities review-filtered"}
      aria-label={title}
    >
      <h3>{title}</h3>
      <p>
        {synthetic && <strong>{t("Synthetic only", "합성 자료 전용")} · </strong>}
        {t(
          "Ranked by affected current cases, then by cases with recurring reasons. Counts can overlap. This is not a severity rating.",
          "현재 사례가 많은 순이며, 동률이면 같은 사유가 반복된 사례가 많은 순입니다. 계속·신규 건수는 겹칠 수 있습니다. 심각도 순위가 아닙니다.",
        )}
      </p>
      {visible && list(visible, false)}
      {list(all, true)}
    </section>
  );
}
