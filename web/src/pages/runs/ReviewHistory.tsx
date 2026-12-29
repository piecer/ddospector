import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, Notice } from "../../components/ui";
import type { Translate as T } from "./historyLabels";
import { ReviewReport } from "./ReviewReport";
import { openHistory } from "./reviewFile";
import "./reviewHistory.css";

type Document = Awaited<ReturnType<typeof openHistory>>;

const messages = {
  unchecked: ["File fingerprint not compared", "파일 지문 미대조"],
  waiting: ["Waiting for a readable report", "보고서 선택 대기"],
  invalid: ["Invalid SHA-256 format", "SHA-256 형식 오류"],
  mismatch: ["File SHA-256 mismatch", "파일 지문 불일치"],
  match: ["File SHA-256 matches", "파일 지문 일치"],
} as const;

// Compare the exact bytes read by openHistory, never a digest declared inside the JSON.
function comparison(expected: string, doc: Document | undefined) {
  if (!expected) return "unchecked";
  if (!/^[0-9a-fA-F]{64}$/.test(expected)) return "invalid";
  if (!doc) return "waiting";
  return doc.digest === expected.toLowerCase() ? "match" : "mismatch";
}

export function ReviewHistory({ t }: { t: T }) {
  const [doc, setDoc] = useState<Document>();
  const [expected, setExpected] = useState("");
  const statusId = useId();
  const state = comparison(expected, doc);
  const blocked = state === "invalid" || state === "mismatch";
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
    setExpected("");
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
      <div className="review-pin review-screen">
        <Field
          label={t("Expected file SHA-256 (optional)", "별도로 받은 파일 SHA-256 (선택)")}
          hint={t(
            "Use 64 hex digits from a separate trusted source. No spaces or filename. Kept until cleared or closed.",
            "신뢰할 수 있는 별도 경로에서 받은 16진수 64자리만 입력하세요. 공백과 파일명은 제외하세요. 파일을 바꿔도 입력값은 유지됩니다.",
          )}
        >
          <textarea
            rows={2}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={blocked}
            aria-describedby={statusId}
            value={expected}
            onChange={(e) => setExpected(e.target.value)}
          />
        </Field>
        <Button disabled={!expected} onClick={() => setExpected("")}>
          {t("Clear fingerprint", "지문 지우기")}
        </Button>
      </div>
      <div className="review-line review-check" data-state={state} role="status" id={statusId}>
        <strong>{t(messages[state][0], messages[state][1])}</strong>
        {blocked && (
          <span>
            {t(
              "Report hidden. Check the file and expected fingerprint.",
              "보고서를 숨겼습니다. 파일과 입력한 지문을 확인하세요.",
            )}
          </span>
        )}
        {state === "match" && (
          <span>
            {t(
              "File bytes only, not a signature check.",
              "파일만 대조했으며 서명 검증은 아닙니다.",
            )}
          </span>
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
      {doc && !blocked && (
        <ReviewReport key={doc.digest} report={doc.report} digest={doc.digest} t={t} />
      )}
    </section>
  );
}
