import { label, type Translate as T } from "./historyLabels";
import type { HistoryCase } from "./reviewFile";

// A held series cannot support a metric trend. It can still show which source
// reasons appear in each report. Match the entire phase:source:reason code.
const sourceReason = (code: string) => code.split(":").length === 3;

export function gapChanges(row: HistoryCase) {
  if (row.observation !== "INCOMPARABLE" || row.previous === null) return null;
  const previous = new Set(row.previous_blockers.filter(sourceReason));
  const current = new Set(row.current_blockers.filter(sourceReason));
  if (!previous.size && !current.size) return null;
  // Snapshot holds are precisely what we want to inspect. Independent timing,
  // identity or reuse barriers must keep the two sets separate.
  if (row.blockers.some((code) => code !== "PREVIOUS_HELD" && code !== "CURRENT_HELD")) {
    return { withheld: true } as const;
  }
  return {
    withheld: false as const,
    previousOther: row.previous_blockers.filter((code) => !previous.has(code)),
    currentOther: row.current_blockers.filter((code) => !current.has(code)),
    continuing: [...current].filter((code) => previous.has(code)),
    added: [...current].filter((code) => !previous.has(code)),
    absent: [...previous].filter((code) => !current.has(code)),
  };
}

export function ReviewGapChanges({
  row,
  changes,
  t,
}: {
  row: HistoryCase;
  changes: NonNullable<ReturnType<typeof gapChanges>>;
  t: T;
}) {
  if (changes.withheld) {
    return (
      <p className="capture-note">
        {t(
          "Source comparison withheld. Check the two reviews separately.",
          "자료 보완 사유 대조 보류 · 두 검토의 근거를 따로 확인하세요.",
        )}
      </p>
    );
  }
  const title = t("Source gap changes", "자료 보완 사유 변화");
  const groups: [string, string[]][] = [
    [t("Still reported", "계속 보고"), changes.continuing],
    [t("Newly reported", "신규 보고"), changes.added],
    [t("No longer reported", "현재 미보고"), changes.absent],
  ];
  return (
    <section aria-label={title} className="review-gap-changes">
      <h4>
        {title} ·{" "}
        {t(
          `Previous #${row.previous} → Current #${row.current}`,
          `이전 #${row.previous} → 현재 #${row.current}`,
        )}
      </h4>
      <p>
        {t(
          "Only the listed reasons are compared. Absence does not prove resolution.",
          "보고서에 적힌 사유만 대조합니다. 현재 미보고는 해결을 뜻하지 않습니다.",
        )}
      </p>
      <div className="gap-columns">
        {groups.map(
          ([name, codes]) =>
            codes.length > 0 && (
              <div
                role="group"
                aria-label={name}
                className="review-reasons"
                key={name}
                data-absent={codes === changes.absent}
              >
                <strong>
                  {name} · {codes.length}
                </strong>
                {codes.map((code) => (
                  <p key={code}>
                    {label(code, t)} <code>{code}</code>
                  </p>
                ))}
              </div>
            ),
        )}
      </div>
    </section>
  );
}
