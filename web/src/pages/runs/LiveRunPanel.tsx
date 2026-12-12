import { useEffect, useRef, useState } from "react";
import { Button, Field, Notice, Panel } from "../../components/ui";
import type { Locale } from "../../lib/contracts";
import { choose } from "../../lib/i18n";
import { liveAPI, type LivePrepared, type LiveResult } from "./liveClient";

type Documents = {
  profile: string;
  confirmedProfile: string;
  gate: string;
  confirmedGate: string;
  authority: string;
  confirmedAuthority: string;
  site: string;
  policy: string;
  instrument: string;
};

const empty: Documents = {
  profile: "",
  confirmedProfile: "",
  gate: "",
  confirmedGate: "",
  authority: "",
  confirmedAuthority: "",
  site: "",
  policy: "",
  instrument: "",
};

function object(text: string): object {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("LIVE_REQUEST_INVALID");
  return value;
}

function hash(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

export function LiveRunPanel({ locale }: { locale: Locale }) {
  const t = (en: string, ko: string) => choose(locale, en, ko);
  const [documents, setDocuments] = useState<Documents>(empty);
  const [prepared, setPrepared] = useState<LivePrepared | null>(null);
  const [result, setResult] = useState<LiveResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"prepare" | "execute" | "discard" | null>(null);
  const preparedRef = useRef<LivePrepared | null>(null);
  const resultRef = useRef<LiveResult | null>(null);
  const mountedRef = useRef(true);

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
    try {
      if (prepared && !result) await liveAPI.discard(prepared);
      setPrepared(null);
      setResult(null);
      if (!hash(documents.confirmedProfile)) throw new Error("LIVE_PROFILE_NOT_CONFIRMED");
      const next = await liveAPI.preflight(
        object(documents.profile),
        documents.confirmedProfile,
      );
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

  async function execute() {
    if (busy || !prepared) return;
    setBusy("execute");
    setError(null);
    setResult(null);
    try {
      if (
        !hash(documents.confirmedProfile) ||
        !hash(documents.confirmedGate) ||
        !hash(documents.confirmedAuthority)
      )
        throw new Error("LIVE_CONFIRMATION_INVALID");
      setResult(
        await liveAPI.execute({
          state_ref: prepared.state_ref,
          profile: object(documents.profile),
          confirmed_profile_sha256: documents.confirmedProfile,
          gate: object(documents.gate),
          confirmed_gate_sha256: documents.confirmedGate,
          authority: object(documents.authority),
          confirmed_authority_sha256: documents.confirmedAuthority,
          site_binding: object(documents.site),
          policy: object(documents.policy),
          instrument_acceptance: documents.instrument
            ? object(documents.instrument)
            : null,
        }),
      );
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
        "This executes a bounded HTTP(S) baseline against an operator-owned target. The current checkout has no test-load transmitter, so it never manufactures attack traffic or a defense verdict.",
        "운영자 소유 대상에 제한된 HTTP(S) 기준선 요청을 수행합니다. 현재 체크아웃에는 시험 부하 송신기가 없으므로 공격 트래픽이나 방어 판정을 만들어내지 않습니다.",
      )}
    >
      <div id="live-run" className="form-stack">
        <Notice tone="warning">
          {t(
            "The server creates only an empty owner-only state directory. You must author the profile, gate and authority documents and supply their confirmations independently; this page never calculates a confirmation.",
            "서버는 소유자 전용의 빈 상태 디렉터리만 만듭니다. 프로필, 게이트, 권한 문서와 확인값은 별도로 작성·제공해야 하며 이 화면은 확인값을 계산하지 않습니다.",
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
        <Field label={t("Confirmed profile SHA-256", "확인된 프로필 SHA-256")}>
          <input
            className="mono"
            maxLength={64}
            value={documents.confirmedProfile}
            onChange={(event) => field("confirmedProfile", event.target.value)}
          />
        </Field>
        <Button
          disabled={busy !== null || !documents.profile || !documents.confirmedProfile}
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
            <Field label={t("Confirmed gate SHA-256", "확인된 게이트 SHA-256")}>
              <input className="mono" maxLength={64} value={documents.confirmedGate} onChange={(e) => field("confirmedGate", e.target.value)} />
            </Field>
            <Field label={t("Authority document", "권한 문서")}>
              <textarea rows={8} value={documents.authority} onChange={(e) => field("authority", e.target.value)} />
            </Field>
            <Field label={t("Confirmed authority SHA-256", "확인된 권한 SHA-256")}>
              <input className="mono" maxLength={64} value={documents.confirmedAuthority} onChange={(e) => field("confirmedAuthority", e.target.value)} />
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
            <Button
              variant="primary"
              disabled={
                busy !== null ||
                !documents.gate ||
                !documents.confirmedGate ||
                !documents.authority ||
                !documents.confirmedAuthority ||
                !documents.site ||
                !documents.policy
              }
              onClick={() => void execute()}
            >
              {busy === "execute"
                ? t("Executing…", "실행 중…")
                : t("Start LIVE baseline", "LIVE 기준선 시작")}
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
              <dt>{t("Defense verdict", "방어 판정")}</dt>
              <dd>{result.defense_verdict ?? t("Not minted", "생성 안 됨")}</dd>
              <dt>{t("Verdict authority", "판정 권한")}</dt>
              <dd className="mono">{result.verdict_authority}</dd>
            </dl>
          </div>
        )}
      </div>
    </Panel>
  );
}
