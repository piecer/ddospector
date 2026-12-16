import { useEffect, useRef, useState } from "react";
import { Button, Field, Notice, Panel } from "../../components/ui";
import type { Locale } from "../../lib/contracts";
import type { OperatorValidation } from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import { liveAPI, type LivePrepared, type LiveResult } from "./liveClient";

type Documents = {
  profile: string;
  gate: string;
  authority: string;
  site: string;
  policy: string;
  instrument: string;
  testLoad: string;
  verdict: string;
  operator: string;
};
type ValidatedExecution = {
  receipt: OperatorValidation;
  bundle: object;
  generation: number;
};

const empty: Documents = {
  profile: "",
  gate: "",
  authority: "",
  site: "",
  policy: "",
  instrument: "",
  testLoad: "",
  verdict: "",
  operator: "operator",
};

function object(text: string): object {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("LIVE_REQUEST_INVALID");
  return value;
}

export function LiveRunPanel({ locale }: { locale: Locale }) {
  const t = (en: string, ko: string) => choose(locale, en, ko);
  const [documents, setDocuments] = useState<Documents>(empty);
  const [prepared, setPrepared] = useState<LivePrepared | null>(null);
  const [result, setResult] = useState<LiveResult | null>(null);
  const [validated, setValidated] = useState<ValidatedExecution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"prepare" | "validate" | "execute" | "discard" | null>(null);
  const preparedRef = useRef<LivePrepared | null>(null);
  const resultRef = useRef<LiveResult | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);

  useEffect(() => {
    preparedRef.current = prepared;
    resultRef.current = result;
  }, [prepared, result]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (preparedRef.current && !resultRef.current)
        void liveAPI.discard(preparedRef.current).catch(() => undefined);
    };
  }, []);

  function field<K extends keyof Documents>(key: K, value: Documents[K]) {
    setDocuments((current) => ({ ...current, [key]: value }));
    setError(null);
    if (key !== "operator") {
      generationRef.current += 1;
      setValidated(null);
    }
  }

  function bundle() {
    if (!prepared) throw new Error("LIVE_STATE_REQUIRED");
    return {
      state_ref: prepared.state_ref,
      profile: object(documents.profile),
      gate: object(documents.gate),
      authority: object(documents.authority),
      site_binding: object(documents.site),
      policy: object(documents.policy),
      instrument_acceptance: documents.instrument ? object(documents.instrument) : null,
      test_load_plan: documents.testLoad ? object(documents.testLoad) : null,
      verdict_plan: documents.verdict ? object(documents.verdict) : null,
    };
  }

  async function discardPrepared() {
    if (busy || !prepared || result) return;
    setBusy("discard");
    setError(null);
    try {
      await liveAPI.discard(prepared);
      setPrepared(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      setBusy(null);
    }
  }

  async function prepare() {
    if (busy) return;
    setBusy("prepare");
    setError(null);
    generationRef.current += 1;
    setValidated(null);
    try {
      if (prepared && !result) await liveAPI.discard(prepared);
      setPrepared(null);
      setResult(null);
      const next = await liveAPI.preflight(object(documents.profile));
      if (!mountedRef.current) {
        await liveAPI.discard(next).catch(() => undefined);
        return;
      }
      setPrepared(next);
    } catch (failure) {
      if (mountedRef.current)
        setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function validateExecution() {
    if (busy || !prepared) return;
    setBusy("validate");
    setError(null);
    setResult(null);
    const generation = generationRef.current;
    try {
      const candidate = bundle();
      const receipt = await liveAPI.validate(candidate);
      if (mountedRef.current && generationRef.current === generation)
        setValidated({ receipt, bundle: candidate, generation });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      setBusy(null);
    }
  }

  async function confirmAndExecute() {
    if (busy || !validated || !documents.operator.trim()) return;
    const snapshot = validated;
    const confirmedBy = documents.operator.trim();
    setBusy("execute");
    setError(null);
    try {
      const receipt = await liveAPI.confirm(
        snapshot.receipt.validation_id,
        confirmedBy,
      );
      if (!mountedRef.current || generationRef.current !== snapshot.generation) return;
      setResult(await liveAPI.execute({
        ...snapshot.bundle,
        confirmation_token: receipt.confirmation_token,
      }));
      setValidated(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Panel
      title={t("Operator-gated LIVE baseline", "운영자 게이트 LIVE 기준선")}
      description={t(
        "Validate the complete plan, review the server summary, then explicitly confirm a bounded baseline, small sequential test load and deterministic verdict.",
        "전체 계획을 검증하고 서버 요약을 검토한 뒤 제한된 기준선, 소규모 순차 시험 부하, 결정적 판정을 명시적으로 확인합니다.",
      )}
    >
      <div id="live-run" className="form-stack">
        <Notice tone="warning">
          {t(
            "No manual SHA input is required. Validation performs no network I/O; execution starts only after you review the exact summary and press confirm.",
            "수동 SHA 입력은 필요하지 않습니다. 검증 단계에서는 네트워크 I/O를 수행하지 않으며 정확한 요약을 검토하고 확인을 누른 뒤에만 실행합니다.",
          )}
        </Notice>
        <Field label={t("Baseline profile document", "기준선 프로필 문서")}>
          <textarea
            rows={8}
            spellCheck={false}
            value={documents.profile}
            onChange={(event) => field("profile", event.target.value)}
          />
        </Field>
        <Button
          disabled={busy !== null || !documents.profile}
          onClick={() => void prepare()}
        >
          {busy === "prepare"
            ? t("Preparing…", "준비 중…")
            : t("Prepare LIVE state", "LIVE 상태 준비")}
        </Button>
        {prepared && (
          <dl className="detail-list">
            <dt>{t("State directory", "상태 디렉터리")}</dt>
            <dd className="mono">{prepared.state_directory}</dd>
            <dt>st_dev</dt>
            <dd className="mono">{prepared.st_dev}</dd>
            <dt>st_ino</dt>
            <dd className="mono">{prepared.st_ino}</dd>
            <dt>{t("Authority scope", "권한 범위")}</dt>
            <dd className="mono">{prepared.authority_scope}</dd>
            {!result && (
              <>
                <dt>{t("Prepared state", "준비 상태")}</dt>
                <dd>
                  <Button disabled={busy !== null} onClick={() => void discardPrepared()}>
                    {busy === "discard"
                      ? t("Discarding…", "폐기 중…")
                      : t("Discard prepared state", "준비 상태 폐기")}
                  </Button>
                </dd>
              </>
            )}
          </dl>
        )}
        {prepared && (
          <>
            <Field label={t("Gate document", "게이트 문서")}>
              <textarea rows={7} value={documents.gate} onChange={(e) => field("gate", e.target.value)} />
            </Field>
            <Field label={t("Authority document", "권한 문서")}>
              <textarea rows={8} value={documents.authority} onChange={(e) => field("authority", e.target.value)} />
            </Field>
            <Field label={t("Site binding", "사이트 바인딩")}>
              <textarea rows={5} value={documents.site} onChange={(e) => field("site", e.target.value)} />
            </Field>
            <Field label={t("Policy", "정책")}>
              <textarea rows={6} value={documents.policy} onChange={(e) => field("policy", e.target.value)} />
            </Field>
            <Field label={t("Instrument acceptance (optional)", "계측 승인(선택)")}>
              <textarea rows={5} value={documents.instrument} onChange={(e) => field("instrument", e.target.value)} />
            </Field>
            <Field label={t("Test load plan (optional)", "시험 부하 계획(선택)")}>
              <textarea rows={5} value={documents.testLoad} onChange={(e) => field("testLoad", e.target.value)} />
            </Field>
            <Field label={t("Deterministic verdict plan (optional)", "결정적 판정 계획(선택)")}>
              <textarea rows={4} value={documents.verdict} onChange={(e) => field("verdict", e.target.value)} />
            </Field>
            <Field label={t("Operator name", "운영자 이름")}>
              <input maxLength={64} value={documents.operator} onChange={(e) => field("operator", e.target.value)} />
            </Field>
            {validated && (
              <Notice tone="warning">
                <strong>{t("Validation passed · confirmation required", "검증 통과 · 확인 필요")}</strong>
                <pre className="mono">{JSON.stringify(validated.receipt.summary, null, 2)}</pre>
              </Notice>
            )}
            <Button
              disabled={
                busy !== null ||
                !documents.gate ||
                !documents.authority ||
                !documents.site ||
                !documents.policy ||
                !!validated
              }
              onClick={() => void validateExecution()}
            >
              {busy === "validate"
                ? t("Validating…", "검증 중…")
                : t("Validate LIVE plan", "LIVE 계획 검증")}
            </Button>
            <Button
              variant="primary"
              disabled={busy !== null || !validated || !documents.operator.trim()}
              onClick={() => void confirmAndExecute()}
            >
              {busy === "execute"
                ? t("Executing…", "실행 중…")
                : t("Confirm and execute", "확인 후 실행")}
            </Button>
          </>
        )}
        {error && <Notice tone="danger"><code>{error}</code></Notice>}
        {result && (
          <div role="group" aria-label={t("LIVE result", "LIVE 결과")} className="form-stack">
            <strong>{result.baseline_outcome}</strong>
            <dl className="detail-list">
              <dt>{t("Test load generated", "생성된 시험 부하")}</dt>
              <dd>{result.test_load_generated}</dd>
              <dt>{t("Service-probe result", "서비스 프로브 결과")}</dt>
              <dd>{result.defense_verdict ?? t("Not minted", "생성 안 됨")}</dd>
              <dt>{t("Result authority", "결과 권한")}</dt>
              <dd className="mono">{result.verdict_authority}</dd>
            </dl>
          </div>
        )}
      </div>
    </Panel>
  );
}
