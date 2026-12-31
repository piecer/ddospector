import { useEffect, useId, useRef, useState } from "react";
import { Button, Field, Notice } from "../../components/ui";
import type { Translate as T } from "./historyLabels";
import { ReviewReport } from "./ReviewReport";
import { openHistory, openReceipt, receiptDifferences, type ReceiptField } from "./reviewFile";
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

const fields: Record<ReceiptField, [string, string]> = {
  history_bytes: ["File size", "파일 크기"],
  history_sha256: ["File SHA-256", "파일 지문"],
  previous_sha256: ["Previous review", "이전 검토 지문"],
  current_sha256: ["Current review", "현재 검토 지문"],
  scope: ["Scope", "자료 구분"],
  status: ["Status", "판정 상태"],
  incomplete: ["Completeness", "미확인 여부"],
};

// The two files can be selected or replaced in either order. Never reuse a stale read.
function useLocalFile<Value>(open: (file: File) => Promise<Value>) {
  const [result, setResult] = useState<
    { state: "empty" | "loading" | "error"; value?: undefined } | { state: "ready"; value: Value }
  >({ state: "empty" });
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  function clear() {
    generation.current++;
    setResult({ state: "empty" });
  }
  async function read(file: File) {
    const id = ++generation.current;
    setResult({ state: "loading" });
    try {
      const value = await open(file);
      if (id === generation.current) setResult({ state: "ready", value });
    } catch {
      if (id === generation.current) setResult({ state: "error" });
    }
  }
  return { ...result, read, clear };
}

function FilePicker({
  label,
  text,
  read,
}: {
  label: string;
  text: string;
  read: (file: File) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={picker}
        hidden
        aria-label={label}
        type="file"
        accept=".json,application/json"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) read(file);
        }}
      />
      <Button onClick={() => picker.current?.click()}>{text}</Button>
    </>
  );
}

export function ReviewHistory({ t }: { t: T }) {
  const history = useLocalFile(openHistory);
  const receipt = useLocalFile(openReceipt);
  const doc = history.value;
  const [expected, setExpected] = useState("");
  const statusId = useId();
  const state = comparison(expected, doc);
  const blocked = state === "invalid" || state === "mismatch";
  const differences = doc && receipt.value ? receiptDifferences(doc, receipt.value) : [];
  const receiptOK = receipt.state === "empty" || (receipt.state === "ready" && !differences.length);
  const receiptStatus = {
    empty: t("Receipt not compared", "재검증 결과 미대조"),
    loading: t("Reading CLI receipt…", "재검증 결과를 읽는 중…"),
    error: t("Cannot read CLI receipt", "재검증 결과를 열 수 없습니다"),
    ready: !doc
      ? t("Receipt loaded · select a report", "재검증 결과 열림 · 보고서를 선택하세요")
      : differences.length
        ? t("Receipt mismatch", "재검증 결과 불일치")
        : t("Receipt fields match", "재검증 결과와 일치"),
  }[receipt.state];
  function clear() {
    history.clear();
    receipt.clear();
    setExpected("");
  }
  return (
    <section className="review-history panel">
      <div className="review-tools review-files">
        <FilePicker
          label={t("CLI history JSON", "CLI 이력 JSON")}
          text={
            doc
              ? t("Choose another report", "다른 보고서 선택")
              : t("Open CLI history JSON", "CLI 이력 JSON 열기")
          }
          read={history.read}
        />
        <FilePicker
          label={t("CLI receipt JSON", "CLI 재검증 결과 JSON")}
          text={
            receipt.value
              ? t("Replace CLI receipt", "다른 재검증 결과 선택")
              : t("Open CLI receipt", "CLI 재검증 결과 열기")
          }
          read={receipt.read}
        />
        {receipt.state !== "empty" && (
          <Button onClick={receipt.clear}>{t("Clear receipt", "재검증 결과 지우기")}</Button>
        )}
        {(history.state !== "empty" || receipt.state !== "empty") && (
          <Button onClick={clear}>{t("Clear report", "보고서 닫기")}</Button>
        )}
      </div>
      <div className="review-line review-receipt" role="status" data-blocked={!receiptOK}>
        <strong>{receiptStatus}</strong>
        {receipt.state === "empty" && (
          <span className="review-screen">
            {t(
              "Optional: choose a separate --verify-history result (JSON, up to 4 KiB).",
              "선택 사항: 별도로 받은 CLI 재검증 결과를 여세요. JSON, 최대 4 KiB입니다.",
            )}
          </span>
        )}
        {receipt.state === "error" && (
          <span>
            {t(
              "Report hidden. Check the receipt or clear it.",
              "보고서를 숨겼습니다. 재검증 결과를 확인하거나 지우세요.",
            )}
          </span>
        )}
        {differences.length > 0 && (
          <>
            <span>
              {t("Differences: ", "다른 항목: ")}
              {differences.map((field) => t(...fields[field])).join(", ")}
            </span>
            <span>
              {t("Report hidden. Check both files.", "보고서를 숨겼습니다. 두 파일을 확인하세요.")}
            </span>
          </>
        )}
        {receipt.value && (
          <span>
            {t(
              "Unsigned receipt. This browser only compares fields.",
              "재검증 결과에는 서명이 없습니다. 이 화면은 항목만 대조합니다.",
            )}
          </span>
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
      {!doc && history.state !== "loading" && (
        <p>
          {t(
            "Select a --compare-reviews or --compare-reviews-synthetic report. JSON only, up to 512 KiB.",
            "--compare-reviews 또는 --compare-reviews-synthetic 결과를 선택하세요. JSON 파일만, 최대 512 KiB입니다.",
          )}
        </p>
      )}
      {history.state === "loading" && (
        <p role="status">{t("Reading report…", "보고서를 읽는 중…")}</p>
      )}
      {history.state === "error" && (
        <Notice tone="danger">
          {t(
            "Cannot read this history. Check the format, size and CLI version. No partial result shown.",
            "이력을 열 수 없습니다. 형식·크기·CLI 버전을 확인하세요. 일부만 표시하지 않습니다.",
          )}
        </Notice>
      )}
      {doc && !blocked && receiptOK && (
        <ReviewReport
          key={doc.digest}
          report={doc.report}
          digest={doc.digest}
          checks={{ fingerprint: state === "match", receipt: receipt.state === "ready" }}
          t={t}
        />
      )}
    </section>
  );
}
