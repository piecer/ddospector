import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "../../components/ui";
import type { Translate as T } from "./historyLabels";
import { ReviewReport } from "./ReviewReport";
import { openHistory } from "./reviewFile";
import "./reviewHistory.css";

type Document = Awaited<ReturnType<typeof openHistory>>;

export function ReviewHistory({ t }: { t: T }) {
  const [doc, setDoc] = useState<Document>();
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function clear() {
    generation.current++;
    setDoc(undefined);
    setLoading(false);
    setError(false);
  }
  async function read(file: File) {
    const id = ++generation.current;
    setDoc(undefined);
    setLoading(true);
    setError(false);
    try {
      const next = await openHistory(file);
      if (id === generation.current) setDoc(next);
    } catch {
      if (id === generation.current) setError(true);
    } finally {
      if (id === generation.current) setLoading(false);
    }
  }
  return (
    <section className="review-history panel">
      <div className="review-tools">
        <input
          ref={picker}
          hidden
          aria-label={t("CLI history JSON", "CLI 이력 JSON")}
          type="file"
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void read(file);
          }}
        />
        <Button onClick={() => picker.current?.click()}>
          {doc
            ? t("Choose another report", "다른 보고서 선택")
            : t("Open CLI history JSON", "CLI 이력 JSON 열기")}
        </Button>
        {(loading || doc || error) && (
          <Button onClick={clear}>{t("Clear report", "보고서 닫기")}</Button>
        )}
      </div>
      {!doc && !loading && (
        <p>
          {t(
            "Select a --compare-reviews or --compare-reviews-synthetic report. JSON only, up to 512 KiB.",
            "--compare-reviews 또는 --compare-reviews-synthetic 결과를 선택하세요. JSON 파일만, 최대 512 KiB입니다.",
          )}
        </p>
      )}
      {loading && <p role="status">{t("Reading report…", "보고서를 읽는 중…")}</p>}
      {error && (
        <Notice tone="danger">
          {t(
            "Cannot read this history. Check the format, size and CLI version. No partial result shown.",
            "이력을 열 수 없습니다. 형식·크기·CLI 버전을 확인하세요. 일부만 표시하지 않습니다.",
          )}
        </Notice>
      )}
      {doc && <ReviewReport key={doc.digest} report={doc.report} digest={doc.digest} t={t} />}
    </section>
  );
}
