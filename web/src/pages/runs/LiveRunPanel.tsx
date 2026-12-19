import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Badge, Button, Field, Notice, Panel } from "../../components/ui";
import type { Locale } from "../../lib/contracts";
import type { OperatorValidation } from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import { effectJournal } from "../../lib/effect-journal";
import { liveAPI, type LivePrepared, type LiveResult } from "./liveClient";
import {
  buildGuidedBundle,
  buildGuidedProfile,
  defaultGuidedLiveDraft,
  guidedIssues,
  guidedReview,
  M5_ITEMS,
  type GuidedLiveDraft,
} from "./liveGuided";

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
  confirmedBy: string;
};
type PublishedResult = {
  result: LiveResult;
  bundle: object;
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
  const [mode, setMode] = useState<"guided" | "raw">("guided");
  const [guided, setGuided] = useState<GuidedLiveDraft>(defaultGuidedLiveDraft);
  const [documents, setDocuments] = useState<Documents>(empty);
  const [prepared, setPrepared] = useState<LivePrepared | null>(null);
  const [published, setPublished] = useState<PublishedResult | null>(null);
  const result = published?.result ?? null;
  const [validated, setValidated] = useState<ValidatedExecution | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"prepare" | "validate" | "execute" | "discard" | null>(null);
  const [executionDispatched, setExecutionDispatched] = useState(false);
  const effects = useSyncExternalStore(effectJournal.subscribe, effectJournal.getSnapshot);
  const effectPending = effects.live?.status === "pending";
  const effectUncertain = effects.live?.error === "LIVE_EFFECT_UNKNOWN";
  const retirementPending = effects["live-retirement"]?.status === "pending";
  const stateUncertain = effects["live-retirement"]?.error === "RETIREMENT_UNCERTAIN" ||
    effects.history.some((entry) => entry.kind === "live" && entry.error === "RETIREMENT_UNCERTAIN");
  const effectBlocked = effectPending || effectUncertain || retirementPending || stateUncertain;
  const preparedRef = useRef<LivePrepared | null>(null);
  const resultRef = useRef<LiveResult | null>(null);
  const mountedRef = useRef(true);
  const generationRef = useRef(0);
  const prepareRequestRef = useRef(0);
  const executionDispatchedRef = useRef(false);

  useEffect(() => {
    preparedRef.current = prepared;
    resultRef.current = result;
  }, [prepared, result]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (preparedRef.current && !resultRef.current && !executionDispatchedRef.current)
        void retire(preparedRef.current).catch(() => undefined);
    };
  }, []);

  function retire(candidate: LivePrepared) {
    return effectJournal.dispatch(
      "live-retirement",
      {
        kind: "LIVE_STATE_RETIREMENT",
        state_ref: candidate.state_ref,
        st_dev: candidate.st_dev,
        st_ino: candidate.st_ino,
      },
      () => liveAPI.discard(candidate),
    );
  }

  function field<K extends keyof Documents>(key: K, value: Documents[K]) {
    if (effectBlocked) return;
    setDocuments((current) => ({ ...current, [key]: value }));
    setError(null);
    generationRef.current += 1;
    setValidated(null);
  }

  function guidedField<K extends keyof GuidedLiveDraft>(key: K, value: GuidedLiveDraft[K]) {
    if (effectBlocked) return;
    setGuided((current) => ({ ...current, [key]: value }));
    setError(null);
    generationRef.current += 1;
    setValidated(null);
  }

  function bundle() {
    if (!prepared) throw new Error("LIVE_STATE_REQUIRED");
    if (mode === "guided") return buildGuidedBundle(guided, prepared, Date.now());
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
    if (busy || effectBlocked || executionDispatched || !prepared || result) return;
    setBusy("discard");
    setError(null);
    try {
      await retire(prepared);
      setPrepared(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      setBusy(null);
    }
  }

  async function prepare() {
    if (busy || effectBlocked || executionDispatched) return;
    setBusy("prepare");
    const request = ++prepareRequestRef.current;
    setError(null);
    generationRef.current += 1;
    const generation = generationRef.current;
    setValidated(null);
    try {
      if (prepared && !result && !executionDispatchedRef.current) {
        await retire(prepared);
        preparedRef.current = null;
      }
      if (!mountedRef.current) return;
      setPrepared(null);
      setPublished(null);
      if (generationRef.current !== generation) return;
      const profile = mode === "guided"
        ? buildGuidedProfile(guided)
        : object(documents.profile);
      const next = await liveAPI.preflight(profile);
      if (!mountedRef.current || generationRef.current !== generation) {
        await retire(next).catch(() => undefined);
        return;
      }
      setPrepared(next);
    } catch (failure) {
      if (mountedRef.current && generationRef.current === generation)
        setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      if (mountedRef.current && prepareRequestRef.current === request) setBusy(null);
    }
  }

  async function validateExecution() {
    if (busy || effectBlocked || !prepared) return;
    const confirmedBy = mode === "guided" ? guided.operatorName.trim() : documents.operator.trim();
    if (!confirmedBy) return;
    setBusy("validate");
    setError(null);
    setPublished(null);
    const generation = generationRef.current;
    try {
      const candidate = bundle();
      const receipt = await liveAPI.validate(candidate, confirmedBy);
      if (mountedRef.current && generationRef.current === generation)
        setValidated({ receipt, bundle: candidate, generation, confirmedBy });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      setBusy(null);
    }
  }

  async function confirmAndExecute() {
    if (busy || effectBlocked || !validated) return;
    const snapshot = validated;
    if (snapshot.generation !== generationRef.current) {
      setValidated(null);
      return;
    }
    const confirmedBy = snapshot.confirmedBy;
    setBusy("execute");
    setError(null);
    // The confirmation endpoint consumes this validation. Retire it before
    // dispatch so lost or malformed replies cannot expose a retry path.
    setValidated(null);
    try {
      const receipt = await liveAPI.confirm(
        snapshot.receipt.validation_id,
        confirmedBy,
      );
      if (!mountedRef.current || generationRef.current !== snapshot.generation) return;
      if (receipt.kind !== "LIVE_EXECUTE" || receipt.confirmed_by !== confirmedBy)
        throw new Error("Invalid LIVE confirmation response.");
      executionDispatchedRef.current = true;
      setExecutionDispatched(true);
      const executed = await effectJournal.dispatch(
        "live",
        {
          kind: "LIVE_EXECUTE",
          confirmed_by: confirmedBy,
          generation: snapshot.generation,
          confirmation_expires_unix_ms: receipt.expires_unix_ms,
          request: snapshot.bundle,
        },
        () => liveAPI.execute({
          ...snapshot.bundle,
          confirmation_token: receipt.confirmation_token,
        }),
      );
      if (mountedRef.current) setPublished({ result: executed, bundle: snapshot.bundle });
    } catch (failure) {
      if (mountedRef.current)
        setError(failure instanceof Error ? failure.message : "LIVE_REQUEST_FAILED");
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  const prepareIssues = mode === "guided" ? guidedIssues(guided, "prepare") : [];
  const validateIssues = mode === "guided" ? guidedIssues(guided, "validate") : [];
  const guidedLocked = busy !== null || effectBlocked || prepared !== null;
  const review = validated ? guidedReview(validated.receipt, validated.confirmedBy) : null;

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
        {effectUncertain && (
          <Notice tone="danger">
            {t(
              "LIVE outcome is uncertain. Do not prepare, discard, validate, confirm or execute again; reconcile the target and reload deliberately.",
              "LIVE 결과를 확인할 수 없습니다. 준비·폐기·검증·확인·실행을 다시 하지 말고 대상을 대조한 뒤 명시적으로 다시 불러오세요.",
            )}
          </Notice>
        )}
        {stateUncertain && (
          <Notice tone="danger">
            {t(
              "Prepared LIVE state retirement is uncertain. No target effect is claimed, but do not prepare, discard, validate, confirm or execute again until retained state is reconciled and the application is deliberately reloaded.",
              "준비된 LIVE 상태의 폐기 여부를 확인할 수 없습니다. 대상 효과가 발생했다고 판단하지는 않지만, 보존 상태를 대조하고 애플리케이션을 명시적으로 다시 불러오기 전에는 준비·폐기·검증·확인·실행을 다시 하지 마세요.",
            )}
          </Notice>
        )}
        <div className="live-mode-switch" role="group" aria-label={t("LIVE setup mode", "LIVE 구성 모드")}>
          <Button
            variant={mode === "guided" ? "primary" : "secondary"}
            disabled={busy !== null || effectBlocked || prepared !== null}
            onClick={() => setMode("guided")}
          >
            {t("Guided setup", "안내식 구성")}
          </Button>
          <Button
            variant={mode === "raw" ? "primary" : "secondary"}
            disabled={busy !== null || effectBlocked || prepared !== null}
            onClick={() => setMode("raw")}
          >
            {t("Raw JSON", "원본 JSON")}
          </Button>
        </div>
        {mode === "guided" ? (
          <section className="live-guided-section" aria-labelledby="live-target-heading">
            <div className="live-step-heading">
              <span className="live-step-index">1</span>
              <div>
                <h3 id="live-target-heading">{t("Target and baseline", "대상 및 기준선")}</h3>
                <p className="muted">{t(
                  "Prepare an owner-only state. This step performs no network request.",
                  "소유자 전용 상태를 준비합니다. 이 단계에서는 네트워크 요청을 수행하지 않습니다.",
                )}</p>
              </div>
            </div>
            <fieldset className="page-fieldset form-stack" disabled={guidedLocked}>
              <div className="form-grid">
                <Field label={t("Target IPv4", "대상 IPv4")}>
                  <input value={guided.targetIpv4} onChange={(e) => guidedField("targetIpv4", e.target.value)} />
                </Field>
                <Field label={t("Port", "포트")}>
                  <input type="number" min={1} max={65535} value={guided.port}
                    onChange={(e) => guidedField("port", Number(e.target.value))} />
                </Field>
                <Field label={t("Scheme", "스킴")}>
                  <select value={guided.scheme}
                    onChange={(e) => guidedField("scheme", e.target.value as "http" | "https")}>
                    <option value="http">HTTP</option>
                    <option value="https">HTTPS</option>
                  </select>
                </Field>
                <Field label={t("HTTP Host", "HTTP Host")}>
                  <input value={guided.httpHost} onChange={(e) => guidedField("httpHost", e.target.value)} />
                </Field>
                <Field label={t("Request path", "요청 경로")}>
                  <input value={guided.path} onChange={(e) => guidedField("path", e.target.value)} />
                </Field>
                <Field label={t("Expected HTTP status", "예상 HTTP 상태")}>
                  <input type="number" min={200} max={299} value={guided.expectedStatus}
                    onChange={(e) => guidedField("expectedStatus", Number(e.target.value))} />
                </Field>
                <Field label={t("Sequential TEST_LOAD requests", "순차 TEST_LOAD 요청 수")}>
                  <select value={guided.testLoadRequests}
                    onChange={(e) => guidedField("testLoadRequests", Number(e.target.value) as 0 | 1 | 2)}>
                    <option value={0}>{t("None · baseline only", "없음 · 기준선만")}</option>
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                  </select>
                </Field>
                <Field label={t("Request interval (ms)", "요청 간격(ms)")}>
                  <input type="number" min={1000} max={5000} value={guided.intervalMs}
                    onChange={(e) => guidedField("intervalMs", Number(e.target.value))} />
                </Field>
              </div>
              <details>
                <summary>{t("Advanced transport constraints", "고급 전송 제한")}</summary>
                <div className="form-grid live-details-grid">
                  <Field label={t("Source IPv4", "출발지 IPv4")}>
                    <input value={guided.sourceIpv4} onChange={(e) => guidedField("sourceIpv4", e.target.value)} />
                  </Field>
                  <Field label={t("Source interface", "출발지 인터페이스")}>
                    <input value={guided.sourceInterface}
                      onChange={(e) => guidedField("sourceInterface", e.target.value)} />
                  </Field>
                  <Field label={t("CA file (HTTPS, optional)", "CA 파일(HTTPS, 선택)")}>
                    <input value={guided.caFile} onChange={(e) => guidedField("caFile", e.target.value)} />
                  </Field>
                  <Field label={t("Expected body SHA-256 (optional)", "예상 본문 SHA-256(선택)")}>
                    <input className="mono" value={guided.expectedBodySha256}
                      onChange={(e) => guidedField("expectedBodySha256", e.target.value)} />
                  </Field>
                </div>
              </details>
              {prepareIssues.length > 0 && (
                <Notice tone="danger">{t(
                  "Correct the highlighted target or transport values before preparing state.",
                  "상태를 준비하기 전에 대상 또는 전송 값을 수정하세요.",
                )}</Notice>
              )}
            </fieldset>
          </section>
        ) : (
          <Field label={t("Baseline profile document", "기준선 프로필 문서")}>
            <textarea
              disabled={busy !== null || effectBlocked}
              rows={8}
              spellCheck={false}
              value={documents.profile}
              onChange={(event) => field("profile", event.target.value)}
            />
          </Field>
        )}
        <Button
          disabled={busy !== null || effectBlocked || executionDispatched || (mode === "guided" ? prepareIssues.length > 0 : !documents.profile)}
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
                  <Button disabled={busy !== null || effectBlocked || executionDispatched} onClick={() => void discardPrepared()}>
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
            {mode === "guided" ? (
              <section className="live-guided-section" aria-labelledby="live-authority-heading">
                <div className="live-step-heading">
                  <span className="live-step-index">2</span>
                  <div>
                    <h3 id="live-authority-heading">{t("Ownership and explicit authority", "소유권 및 명시적 권한")}</h3>
                    <p className="muted">{t(
                      "These declarations are authored by the operator. DDoSpector validates them but never creates approval for you.",
                      "아래 선언은 운영자가 직접 작성합니다. DDoSpector는 검증만 하며 승인을 대신 생성하지 않습니다.",
                    )}</p>
                  </div>
                </div>
                <fieldset className="page-fieldset form-stack" disabled={busy === "execute" || effectBlocked}>
                <div className="form-grid">
                  <Field label={t("Site ID", "사이트 ID")}>
                    <input value={guided.siteId} onChange={(e) => guidedField("siteId", e.target.value)} />
                  </Field>
                  <Field label={t("DUT ID", "DUT ID")}>
                    <input value={guided.dutId} onChange={(e) => guidedField("dutId", e.target.value)} />
                  </Field>
                  <Field label={t("Sink ID", "수신 대상 ID")}>
                    <input value={guided.sinkId} onChange={(e) => guidedField("sinkId", e.target.value)} />
                  </Field>
                  <Field label={t("Isolation reference", "격리 참조")}>
                    <input value={guided.isolationRef}
                      onChange={(e) => guidedField("isolationRef", e.target.value)} />
                  </Field>
                  <Field label={t("Decision reference", "결정 참조")}>
                    <input value={guided.decisionRef}
                      onChange={(e) => guidedField("decisionRef", e.target.value)} />
                  </Field>
                  <Field label={t("Operator name", "운영자 이름")}>
                    <input value={guided.operatorName}
                      onChange={(e) => guidedField("operatorName", e.target.value)} />
                  </Field>
                </div>
                {guided.testLoadRequests > 0 && (
                  <div className="form-grid">
                    <Field label={t("Instrument reference", "계측기 참조")}>
                      <input value={guided.instrumentRef}
                        onChange={(e) => guidedField("instrumentRef", e.target.value)} />
                    </Field>
                    <label className="live-check-row">
                      <input type="checkbox" checked={guided.instrumentAccepted}
                        onChange={(e) => guidedField("instrumentAccepted", e.target.checked)} />
                      <span>{t(
                        "I explicitly accept this instrument for the bounded TEST_LOAD.",
                        "이 계측기를 제한된 TEST_LOAD에 사용하도록 명시적으로 승인합니다.",
                      )}</span>
                    </label>
                  </div>
                )}
                <label className="live-check-row">
                  <input type="checkbox" checked={guided.deterministicVerdict}
                    disabled={guided.testLoadRequests === 0}
                    onChange={(e) => guidedField("deterministicVerdict", e.target.checked)} />
                  <span>{t(
                    "Request the service-probe-only deterministic result after a complete TEST_LOAD.",
                    "완료된 TEST_LOAD 뒤 서비스 프로브 범위의 결정적 결과를 요청합니다.",
                  )}</span>
                </label>
                <div className="live-checklist" aria-label={t("Safety checklist", "안전 점검표")}>
                  <h4>{t("Safety checklist", "안전 점검표")}</h4>
                  <label className="live-check-row">
                    <input type="checkbox" checked={guided.m3Accepted}
                      onChange={(e) => guidedField("m3Accepted", e.target.checked)} />
                    <span>{t("M3 prerequisites are accepted by the operator.", "운영자가 M3 선행 조건을 승인했습니다.")}</span>
                  </label>
                  {M5_ITEMS.map((item) => (
                    <label className="live-check-row" key={item}>
                      <input type="checkbox" checked={guided.m5Passed.includes(item)}
                        onChange={(e) => guidedField("m5Passed", e.target.checked
                          ? [...guided.m5Passed, item]
                          : guided.m5Passed.filter((value) => value !== item))} />
                      <span>{item} · {t("operator prerequisite passed", "운영자 선행 조건 통과")}</span>
                    </label>
                  ))}
                </div>
                <div className="live-readiness" role="status">
                  <Badge tone={validateIssues.length === 0 ? "success" : "warning"}>
                    {validateIssues.length === 0
                      ? t("Ready to validate", "검증 준비 완료")
                      : t(`${validateIssues.length} items remaining`, `${validateIssues.length}개 항목 남음`) }
                  </Badge>
                  <span className="muted">{t(
                    "Validation is network-free. You will review the exact request before confirmation.",
                    "검증은 네트워크를 사용하지 않습니다. 확인 전에 정확한 요청을 검토합니다.",
                  )}</span>
                </div>
                </fieldset>
              </section>
            ) : (
              <>
                <Field label={t("Gate document", "게이트 문서")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={7} value={documents.gate} onChange={(e) => field("gate", e.target.value)} />
                </Field>
                <Field label={t("Authority document", "권한 문서")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={8} value={documents.authority} onChange={(e) => field("authority", e.target.value)} />
                </Field>
                <Field label={t("Site binding", "사이트 바인딩")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={5} value={documents.site} onChange={(e) => field("site", e.target.value)} />
                </Field>
                <Field label={t("Policy", "정책")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={6} value={documents.policy} onChange={(e) => field("policy", e.target.value)} />
                </Field>
                <Field label={t("Instrument acceptance (optional)", "계측 승인(선택)")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={5} value={documents.instrument} onChange={(e) => field("instrument", e.target.value)} />
                </Field>
                <Field label={t("Test load plan (optional)", "시험 부하 계획(선택)")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={5} value={documents.testLoad} onChange={(e) => field("testLoad", e.target.value)} />
                </Field>
                <Field label={t("Deterministic verdict plan (optional)", "결정적 판정 계획(선택)")}>
                  <textarea disabled={busy !== null || effectBlocked} rows={4} value={documents.verdict} onChange={(e) => field("verdict", e.target.value)} />
                </Field>
                <Field label={t("Operator name", "운영자 이름")}>
                  <input disabled={busy !== null || effectBlocked} value={documents.operator}
                    onChange={(e) => field("operator", e.target.value)} />
                </Field>
              </>
            )}
            {validated && (
              <Notice tone="warning">
                <strong>{t("Validation passed · confirmation required", "검증 통과 · 확인 필요")}</strong>
                {review && (
                  <dl className="detail-list live-review-grid">
                    <dt>{t("Action kind", "작업 종류")}</dt>
                    <dd className="mono">{review.kind}</dd>
                    <dt>{t("Confirmation actor", "확인 운영자")}</dt>
                    <dd className="mono">{review.confirmedBy}</dd>
                    <dt>{t("Connect address", "실제 접속 주소")}</dt>
                    <dd className="mono">{review.target.connect_ipv4}:{review.target.port}</dd>
                    <dt>{t("CA trust file", "CA 신뢰 파일")}</dt>
                    <dd className="mono">{review.target.ca_file ?? t("None", "없음")}</dd>
                    <dt>{t("HTTP request", "HTTP 요청")}</dt>
                    <dd className="mono">{review.target.scheme}://{review.target.http_host}{review.target.path}</dd>
                    <dt>{t("Source binding", "출발지 바인딩")}</dt>
                    <dd className="mono">{review.source.bind_ipv4} · {review.source.interface}</dd>
                    <dt>{t("Requests", "요청 수")}</dt>
                    <dd>{review.requestPlan.baseline_attempts_reserved} baseline + {review.requestPlan.test_load_requests} TEST_LOAD</dd>
                    <dt>{t("Interval / timeouts", "간격 / 타임아웃")}</dt>
                    <dd>{review.budget.min_interval_ms} ms · {review.budget.request_timeout_ms} / {review.budget.overall_timeout_ms} ms</dd>
                    <dt>{t("Expected response", "예상 응답")}</dt>
                    <dd>{review.expected.http_status} · <span className="mono">{review.expected.body_sha256 ?? t("No body digest", "본문 해시 없음")}</span></dd>
                    <dt>{t("Site / DUT / sink", "사이트 / DUT / 수신 대상")}</dt>
                    <dd className="mono">{review.site.site_id} · {review.site.dut_id} · {review.site.sink_id}</dd>
                    <dt>{t("Isolation binding", "격리 바인딩")}</dt>
                    <dd className="mono">{review.site.isolation_ref}</dd>
                    <dt>{t("Decision", "결정")}</dt>
                    <dd className="mono">{review.gate.decision_ref}</dd>
                    <dt>{t("Gate prerequisites", "게이트 선행 조건")}</dt>
                    <dd>{review.gate.m3_accepted ? "M3" : "—"} · {review.gate.m5_passed.join(", ")} · {review.gate.stage_order.join(" → ")}</dd>
                    <dt>{t("Approved owned target", "승인된 소유 대상")}</dt>
                    <dd className="mono">{review.gate.owned_targets.join(", ")}</dd>
                    <dt>{t("Authority window", "권한 유효 시간")}</dt>
                    <dd>{new Date(review.authority.not_before_unix_ms).toLocaleTimeString()} – {new Date(review.authority.expires_unix_ms).toLocaleTimeString()}</dd>
                    <dt>{t("Authority binding", "권한 바인딩")}</dt>
                    <dd className="mono">{review.authority.scope} · {review.authority.profile_sha256}<br />{review.authority.owner.state_directory}<br />dev {review.authority.owner.st_dev} / ino {review.authority.owner.st_ino}</dd>
                    <dt>{t("Complete request budget", "전체 요청 예산")}</dt>
                    <dd>{review.budget.max_attempts} attempts · concurrency {review.budget.concurrency} · retries {review.budget.retries} · min interval {review.budget.min_interval_ms} ms</dd>
                    <dt>{t("Policy / evidence", "정책 / 증거")}</dt>
                    <dd>{review.policy.profile_id} · {review.policy.protocol}/IPv{review.policy.ip_version} · expected {review.policy.expected_action} / delivery {review.policy.delivery_expectation} · detection {String(review.policy.detection_required)} · {review.policy.minimum_delivery_pct}–{review.policy.maximum_delivery_pct}% · {review.policy.evidence_requirements.join(", ")}</dd>
                    <dt>{t("Instrument", "계측기")}</dt>
                    <dd>{review.instrument
                      ? `${review.instrument.instrument_ref} · ${review.instrument.accepted_by} · ${review.instrument.accepted_unix_ms} · TEST_LOAD ${String(review.instrument.test_load_allowed)} · ${review.instrument.site.site_id}/${review.instrument.site.dut_id}/${review.instrument.site.sink_id}`
                      : t("Not accepted · baseline only", "승인 없음 · 기준선만")}</dd>
                    <dt>TEST_LOAD</dt>
                    <dd>{review.testLoadPlan
                      ? `${review.testLoadPlan.requests} requests · ${review.testLoadPlan.interval_ms} ms · ${review.testLoadPlan.kind}`
                      : t("Not requested", "요청 안 함")}</dd>
                    <dt>{t("Deterministic result", "결정적 결과")}</dt>
                    <dd>{review.requestPlan.deterministic_verdict
                      ? `${t("Requested", "요청함")} · ${review.verdictPlan?.kind} · ${review.verdictPlan?.scope} · enabled ${String(review.verdictPlan?.enabled)}`
                      : t("Not requested", "요청 안 함")}</dd>
                  </dl>
                )}
                <details>
                  <summary>{t("Advanced · exact validated request", "고급 · 정확한 검증 요청")}</summary>
                  <pre className="mono">{JSON.stringify(validated.receipt.summary, null, 2)}</pre>
                </details>
              </Notice>
            )}
            <Button
              disabled={
                busy !== null ||
                effectBlocked ||
                (mode === "guided"
                  ? validateIssues.length > 0
                  : !documents.gate || !documents.authority || !documents.site || !documents.policy) ||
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
              disabled={busy !== null || effectBlocked || !validated || !(mode === "guided"
                ? guided.operatorName.trim()
                : documents.operator.trim())}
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
            <details>
              <summary>{t("Executed validated request", "실행된 검증 요청")}</summary>
              <pre className="mono">{JSON.stringify(published?.bundle, null, 2)}</pre>
            </details>
          </div>
        )}
      </div>
    </Panel>
  );
}
