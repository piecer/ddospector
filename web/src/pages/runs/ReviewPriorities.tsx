import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "../../components/ui";
import { download } from "../evidence/export";
import { canonical } from "../scenarios/json";
import { label, type Translate as T } from "./historyLabels";
import { priorities, type Changes, type FileChecks } from "./recollection";
import type { HistoryCase, HistoryReport } from "./reviewFile";

const numbers = (ids: Iterable<number>) => [...ids].map((n) => `#${n}`).join(", ");

type Props = {
  changes: Changes;
  matches: (row: HistoryCase) => boolean;
  scope: HistoryReport["scope"];
  digest: string;
  filter: string;
  checks: FileChecks;
  id: string;
  t: T;
};

function SaveList({
  visible,
  scope,
  digest,
  filter,
  checks,
  t,
}: Pick<Props, "scope" | "digest" | "filter" | "checks" | "t"> & {
  visible: NonNullable<ReturnType<typeof priorities>>;
}) {
  const [failed, setFailed] = useState(false);
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => release.current?.(), []);
  function save() {
    try {
      const value = canonical({
        kind: "offline_recollection_v1",
        purpose: "REVIEW_ONLY",
        scope,
        history_sha256: digest,
        filter,
        file_fingerprint: checks.fingerprint ? "MATCH" : "NOT_COMPARED",
        receipt_fields: checks.receipt ? "MATCH" : "NOT_COMPARED",
        signatures_checked: false,
        defense_verdict: null,
        ...visible,
      });
      release.current?.();
      release.current = download(value + "\n", "application/json", "ddospector-recollection.json");
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  return (
    <div className="review-screen recollection-save">
      <div className="review-tools">
        <p>
          {t(
            "Current filter only, including unranked entries. No collection is started.",
            "현재 필터의 순위와 제외 항목만 저장합니다. 수집은 실행하지 않습니다.",
          )}
        </p>
        <Button onClick={save}>
          {t("Download recollection list (JSON)", "재수집 목록 저장 (JSON)")}
        </Button>
      </div>
      {failed && (
        <Notice tone="danger">
          {t(
            "Could not start the download. Try again.",
            "다운로드를 시작하지 못했습니다. 다시 시도하세요.",
          )}
        </Notice>
      )}
    </div>
  );
}

export function ReviewPriorities({
  changes,
  matches,
  scope,
  digest,
  filter,
  checks,
  id,
  t,
}: Props) {
  const all = priorities(changes, () => true);
  if (!all) return null;
  const visible = priorities(changes, matches);
  const title = t("Recollection priorities", "재수집 우선순위");
  const list = ({ ranked, previous_only, withheld }: NonNullable<typeof all>, print: boolean) => (
    <div className={print ? "review-print" : "review-screen"}>
      {!ranked.length && (
        <p>{t("No current reasons to rank.", "순위를 매길 현재 사유가 없습니다.")}</p>
      )}
      {ranked.map((target) => (
        <div
          className="priority-target"
          role={print ? undefined : "group"}
          aria-label={print ? undefined : label(target.source, t)}
          key={target.source}
        >
          <div>
            <h4>
              {target.rank}. {label(target.source, t)}
            </h4>
            <div className="review-line">
              <strong>
                {t(
                  target.cases.length === 1 ? "1 case" : `${target.cases.length} cases`,
                  `${target.cases.length}개 사례`,
                )}
              </strong>
              <span>
                {t("Still reported", "계속 보고")}: {target.continuing.length}
              </span>
              <span>
                {t("Newly reported", "신규 보고")}: {target.added.length}
              </span>
            </div>
          </div>
          <div className="review-line">
            {print
              ? numbers(target.cases)
              : target.cases.map((n) => (
                  <Button
                    key={n}
                    aria-label={t(
                      `Case #${n}: ${label(target.source, t)}`,
                      `사례 #${n}: ${label(target.source, t)}`,
                    )}
                    onClick={() => document.getElementById(`${id}-${n}`)?.focus()}
                  >
                    #{n}
                  </Button>
                ))}
          </div>
        </div>
      ))}
      {previous_only.length > 0 && (
        <div className="priority-exclusion">
          <strong>{t("Previous only · not ranked", "현재 미보고 · 순위 제외")}</strong>
          {previous_only.map((target) => (
            <p key={target.source}>
              {label(target.source, t)}: {numbers(target.cases)}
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
        {scope === "SYNTHETIC_REGRESSION_ONLY" && (
          <strong>{t("Synthetic only", "합성 자료 전용")} · </strong>
        )}
        {t(
          "Ranked by affected current cases, then by cases with recurring reasons. Counts can overlap. This is not a severity rating.",
          "현재 사례가 많은 순이며, 동률이면 같은 사유가 반복된 사례가 많은 순입니다. 계속·신규 건수는 겹칠 수 있습니다. 심각도 순위가 아닙니다.",
        )}
      </p>
      {visible && (
        <SaveList
          key={filter}
          visible={visible}
          scope={scope}
          digest={digest}
          filter={filter}
          checks={checks}
          t={t}
        />
      )}
      {visible && list(visible, false)}
      {list(all, true)}
    </section>
  );
}
