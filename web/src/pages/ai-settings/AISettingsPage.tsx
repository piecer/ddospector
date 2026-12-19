import "./ai-settings.css";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { PageProps } from "../../lib/contracts";
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  Field,
  Notice,
  PageHeader,
  Panel,
} from "../../components/ui";
import { choose } from "../../lib/i18n";
import {
  aiSettingsAPI,
  InferenceFailureError,
  ProbeFailureError,
} from "./client";
import type {
  AIModelProfile,
  AISettingsInput,
  AISettingsSnapshot,
  InferenceFailureCode,
  InferenceResult,
  ProbeCapability,
  ProbeFailureCode,
  ProbeMode,
  ProbeResult,
} from "./types";
import { newProfile, ProfileEditor } from "./ProfileEditor";
import { Bindings, type BindingsValue } from "./Bindings";
import { effectJournal } from "../../lib/effect-journal";
import { sha256 } from "../../lib/sha256";
export function inferenceFailureHelp(
  code: InferenceFailureCode,
  locale: "en" | "ko",
): string {
  const text: Partial<Record<InferenceFailureCode, { en: string; ko: string }>> = {
    AI_INFER_PROFILE_NOT_AUTHORIZED: {
      en: "The exact profile endpoint and credential reference are not operator-authorized. Update the server-side binding, then retry with a new request.",
      ko: "이 프로필의 정확한 엔드포인트와 자격 증명 참조가 운영자에게 허용되지 않았습니다. 서버 측 바인딩을 갱신한 뒤 새 요청으로 다시 시도하세요.",
    },
    AI_INFER_RATE_LIMIT_REQUIRED: {
      en: "Set both saved rate limits to positive values before inference.",
      ko: "추론 전에 저장된 두 속도 제한을 모두 양수로 설정하세요.",
    },
    AI_CREDENTIAL_UNAVAILABLE: {
      en: "The saved credential reference could not be resolved. Check the server environment reference; do not paste a secret into the UI.",
      ko: "저장된 자격 증명 참조를 해석할 수 없습니다. 비밀값을 UI에 붙여 넣지 말고 서버 환경 참조를 확인하세요.",
    },
    AI_INFER_NOT_AVAILABLE: {
      en: "Inference authority is closed for this process.",
      ko: "이 프로세스의 추론 권한이 닫혀 있습니다.",
    },
    AI_INFER_REQUEST_TOO_LARGE: {
      en: "The request exceeds the API size limit. Shorten the prompt; no provider request was sent.",
      ko: "요청이 API 크기 제한을 초과했습니다. 프롬프트를 줄이세요. 제공자 요청은 전송되지 않았습니다.",
    },
    AI_INFER_EFFECT_UNKNOWN: {
      en: "The request may have reached the provider. Do not retry; reconcile provider usage and billing first.",
      ko: "요청이 제공자에 도달했을 수 있습니다. 다시 시도하지 말고 먼저 제공자 사용량과 과금을 대조하세요.",
    },
    AI_SETTINGS_CONFLICT: {
      en: "AI settings changed before dispatch. Reload and review the current profile; no provider request was sent.",
      ko: "전송 전에 AI 설정이 변경되었습니다. 현재 프로필을 다시 불러와 검토하세요. 제공자 요청은 전송되지 않았습니다.",
    },
    STATE_CORRUPT: {
      en: "The local settings state is invalid. Restore or repair it before retrying; no provider request was sent.",
      ko: "로컬 설정 상태가 잘못되었습니다. 복원하거나 복구한 뒤 다시 시도하세요. 제공자 요청은 전송되지 않았습니다.",
    },
    STATE_UNAVAILABLE: {
      en: "The local settings state is unavailable. Restore local access before retrying; no provider request was sent.",
      ko: "로컬 설정 상태를 사용할 수 없습니다. 로컬 접근을 복구한 뒤 다시 시도하세요. 제공자 요청은 전송되지 않았습니다.",
    },
  };
  return text[code]?.[locale] ?? (locale === "ko"
    ? "요청이 완료되지 않았습니다. 코드와 프로필 준비 상태를 확인하세요."
    : "The request did not complete. Check the code and profile readiness.");
}
export function AISettingsPage({ locale }: PageProps) {
  const t = (en: string, ko: string) => choose(locale, en, ko);
  const [snapshot, setSnapshot] = useState<AISettingsSnapshot | null>(null);
  const [draft, setDraft] = useState<AIModelProfile | null>(null);
  const [deleting, setDeleting] = useState<AIModelProfile | null>(null);
  const [bindings, setBindings] = useState<BindingsValue>({
    default_profile_id: null,
    agent_profile_id: null,
  });
  const [phase, setPhase] = useState<
    "loading" | "ready" | "saving" | "locked" | "read-error"
  >("loading");
  const [error, setError] = useState<"read" | "save" | null>(null);
  const active = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const busy = phase === "saving" || phase === "loading";
  const [saved, setSaved] = useState(false);
  const [capability, setCapability] = useState<ProbeCapability | null>(null);
  const [authorityFailed, setAuthorityFailed] = useState(false);
  const [probeId, setProbeId] = useState("");
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null);
  const [probeFailure, setProbeFailure] = useState<ProbeFailureCode | null>(null);
  const [probing, setProbing] = useState(false);
  const [inferencePrompt, setInferencePrompt] = useState("");
  const [inferenceResult, setInferenceResult] = useState<InferenceResult | null>(null);
  const [inferenceFailure, setInferenceFailure] = useState<InferenceFailureCode | null>(null);
  const effects = useSyncExternalStore(effectJournal.subscribe, effectJournal.getSnapshot);
  const inferencePending = effects["ai-inference"]?.status === "pending";
  const inferenceUncertain = effects["ai-inference"]?.error === "AI_INFER_EFFECT_UNKNOWN";
  const inferenceProfile = snapshot?.profiles.find((profile) => profile.id === probeId);
  const inferenceRateEnabled = !!inferenceProfile &&
    inferenceProfile.rate_per_second > 0 && inferenceProfile.rate_per_minute > 0;
  const probeActive = useRef<AbortController | null>(null);
  const probeGeneration = useRef(0);
  const inferenceGeneration = useRef(0);
  const bindingDirty =
    !!snapshot &&
    (bindings.default_profile_id !== snapshot.default_profile_id ||
      bindings.agent_profile_id !== snapshot.agent_profile_id);
  const blocked =
    !snapshot ||
    probing ||
    inferencePending ||
    phase !== "ready" ||
    snapshot.revision === Number.MAX_SAFE_INTEGER;
  function adopt(value: AISettingsSnapshot) {
    setSnapshot(value);
    setBindings({
      default_profile_id: value.default_profile_id,
      agent_profile_id: value.agent_profile_id,
    });
    setProbeId(
      value.default_profile_id ??
        value.agent_profile_id ??
        value.profiles[0]?.id ??
        "",
    );
  }
  const read = useCallback(async (discard = false) => {
    active.current?.abort();
    probeActive.current?.abort();
    ++probeGeneration.current;
    ++inferenceGeneration.current;
    const controller = new AbortController();
    active.current = controller;
    const token = ++generation.current;
    setPhase("loading");
    setSaved(false);
    setProbeResult(null);
    setProbeFailure(null);
    setInferenceResult(null);
    setInferenceFailure(null);
    try {
      const value = await aiSettingsAPI.read(controller.signal);
      if (token !== generation.current || controller.signal.aborted) return;
      adopt(value);
      setPhase("ready");
      setError(null);
      if (discard) {
        setDraft(null);
        setDeleting(null);
      }
    } catch {
      if (token === generation.current && !controller.signal.aborted) {
        setError("read");
        setPhase("read-error");
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }, []);
  useEffect(() => {
    void read();
    return () => {
      ++generation.current;
      active.current?.abort();
      active.current = null;
      probeActive.current?.abort();
      probeActive.current = null;
      ++probeGeneration.current;
      ++inferenceGeneration.current;
    };
  }, [read]);
  async function readAuthority() {
    if (busy || probing) return;
    const controller = new AbortController();
    active.current = controller;
    const token = ++generation.current;
    try {
      const authority = await aiSettingsAPI.capability(controller.signal);
      if (token !== generation.current || controller.signal.aborted) return;
      setCapability(authority);
      setAuthorityFailed(false);
    } catch {
      if (token === generation.current && !controller.signal.aborted) {
        setCapability(null);
        setAuthorityFailed(true);
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  async function runProbe(mode: ProbeMode) {
    if (busy || probing || inferencePending || inferenceUncertain || !probeId) return;
    const profile = snapshot?.profiles.find((entry) => entry.id === probeId);
    if (!profile) return;
    const token = ++probeGeneration.current;
    const dispatch = {
      profileId: profile.id,
      endpoint: profile.base_url,
      mode,
      settingsRevision: snapshot!.revision,
    };
    const controller = new AbortController();
    probeActive.current = controller;
    setProbing(true);
    setProbeResult(null);
    setProbeFailure(null);
    try {
      const result = await aiSettingsAPI.probe(dispatch, controller.signal);
      if (controller.signal.aborted || token !== probeGeneration.current) return;
      if (result.probe !== dispatch.mode || result.endpoint !== dispatch.endpoint) return;
      setProbeResult(result);
    } catch (failure) {
      if (controller.signal.aborted || token !== probeGeneration.current) return;
      setProbeFailure(
        failure instanceof ProbeFailureError
          ? failure.code
          : "AI_PROBE_UNAVAILABLE",
      );
    } finally {
      if (probeActive.current === controller) probeActive.current = null;
      setProbing(false);
    }
  }
  async function runInference() {
    if (busy || probing || inferencePending || inferenceUncertain || !probeId || !inferencePrompt) return;
    const profile = snapshot?.profiles.find((entry) => entry.id === probeId);
    if (!profile) return;
    const prompt = inferencePrompt;
    const promptChars = Array.from(prompt);
    if (
      !profile.base_url || profile.format !== "openai" ||
      profile.rate_per_second <= 0 || profile.rate_per_minute <= 0 ||
      promptChars.length > 4096 || promptChars.some((character) => {
        const code = character.codePointAt(0)!;
        return code >= 0xd800 && code <= 0xdfff;
      })
    ) {
      setInferenceFailure(
        !profile.base_url
          ? "AI_PROFILE_ENDPOINT_INVALID"
          : profile.format !== "openai"
            ? "AI_INFER_FORMAT_NOT_IMPLEMENTED"
            : profile.rate_per_second <= 0 || profile.rate_per_minute <= 0
              ? "AI_INFER_RATE_LIMIT_REQUIRED"
              : "AI_INFER_INVALID",
      );
      return;
    }
    const token = ++inferenceGeneration.current;
    const controller = new AbortController();
    probeActive.current = controller;
    setProbing(true);
    setInferenceResult(null);
    setInferenceFailure(null);
    try {
      const promptSha256 = await sha256(new TextEncoder().encode(prompt));
      if (controller.signal.aborted || token !== inferenceGeneration.current) return;
      const result = await effectJournal.dispatch(
        "ai-inference",
        {
          kind: "AI_INFERENCE",
          profile_id: profile.id,
          model: profile.model,
          endpoint: profile.base_url,
          prompt_sha256: promptSha256,
          settings_revision: snapshot!.revision,
        },
        () => aiSettingsAPI.infer({
          profileId: profile.id,
          model: profile.model,
          endpoint: profile.base_url,
          prompt,
          settingsRevision: snapshot!.revision,
        }, controller.signal),
      );
      if (controller.signal.aborted || token !== inferenceGeneration.current) return;
      setInferenceResult(result);
    } catch (failure) {
      if (controller.signal.aborted || token !== inferenceGeneration.current) return;
      setInferenceFailure(
        failure instanceof InferenceFailureError
          ? failure.code
          : "AI_INFER_EFFECT_UNKNOWN",
      );
    } finally {
      if (probeActive.current === controller) probeActive.current = null;
      setProbing(false);
    }
  }
  async function save(input: AISettingsInput) {
    if (blocked || active.current) return;
    probeActive.current?.abort();
    ++probeGeneration.current;
    ++inferenceGeneration.current;
    setProbeResult(null);
    setProbeFailure(null);
    setInferenceResult(null);
    setInferenceFailure(null);
    const controller = new AbortController();
    active.current = controller;
    const token = ++generation.current;
    setPhase("saving");
    setSaved(false);
    setError(null);
    try {
      const value = await aiSettingsAPI.save(input, controller.signal);
      if (token !== generation.current || controller.signal.aborted) return;
      adopt(value);
      setDraft(null);
      setDeleting(null);
      setSaved(true);
      setPhase("ready");
    } catch {
      if (token === generation.current && !controller.signal.aborted) {
        setError("save");
        setPhase("locked");
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }
  function saveProfile(profile: AIModelProfile) {
    if (!snapshot) return;
    const exists = snapshot.profiles.some((p) => p.id === profile.id);
    if (!exists && snapshot.profiles.length >= 20) return;
    void save({
      revision: snapshot.revision,
      profiles: exists
        ? snapshot.profiles.map((p) => (p.id === profile.id ? profile : p))
        : [...snapshot.profiles, profile],
      default_profile_id: snapshot.default_profile_id,
      agent_profile_id: snapshot.agent_profile_id,
    });
  }
  const progress = busy && (
    <p role="status">
      {phase === "saving"
        ? t(
            "Saving draft settings… You may close the dialog; this does not cancel a submitted save.",
            "초안 설정 저장 중… 대화상자를 닫을 수 있지만 전송된 저장은 취소되지 않습니다.",
          )
        : t("Loading AI settings…", "AI 설정 불러오는 중…")}
    </p>
  );
  const recovery = error && (
    <Notice tone="danger">
      <div className="form-stack">
        <p>
          {error === "read"
            ? t(
                "Unable to read AI settings. No empty or sample data is substituted. Mutations are locked.",
                "AI 설정을 읽을 수 없습니다. 빈 목록이나 예시 데이터로 대체하지 않습니다. 변경이 잠겼습니다.",
              )
            : t(
                "The save was not acknowledged or conflicted. Its outcome may be unknown. Mutations are locked; your local form is preserved for inspection. Never retry automatically.",
                "저장이 확인되지 않았거나 충돌했습니다. 저장 결과를 알 수 없을 수 있습니다. 변경이 잠겼으며 검토용 로컬 양식은 유지됩니다. 자동 재시도하지 않습니다.",
              )}
        </p>
        {(draft || deleting || bindingDirty) && (
          <p>
            {t(
              "Reload reads the saved settings and discards your local edits. It does not replay or rebase them.",
              "다시 불러오면 저장된 설정을 읽고 로컬 편집을 취소합니다. 편집을 재전송하거나 자동 병합하지 않습니다.",
            )}
          </p>
        )}
        <Button disabled={busy} onClick={() => void read(true)}>
          {draft || deleting || bindingDirty
            ? t(
                "Reload saved settings (discard local edits)",
                "저장된 설정 다시 불러오기 (로컬 편집 취소)",
              )
            : t("Reload saved settings", "저장된 설정 다시 불러오기")}
        </Button>
      </div>
    </Notice>
  );
  const referenced = (id: string) =>
    snapshot?.default_profile_id === id || snapshot?.agent_profile_id === id;
  return (
    <div className="page-stack ai-settings-page">
      <PageHeader
        title={t("AI settings", "AI 설정")}
        eyebrow={t("AI & governance", "AI 및 거버넌스")}
        description={t(
          "Named model settings. Saving is draft-only; Agent chat requires separate destination consent.",
          "이름으로 관리하는 모델 설정입니다. 저장은 초안 전용이며 에이전트 대화에는 별도 대상 승인이 필요합니다.",
        )}
        actions={
          <Button
            variant="primary"
            disabled={
              blocked || bindingDirty || (snapshot?.profiles.length ?? 0) >= 20
            }
            onClick={() => {
              setDraft(newProfile());
              setSaved(false);
            }}
          >
            {t("Create profile", "프로필 만들기")}
          </Button>
        }
      />
      <Notice tone="warning">
        {t(
          "Saving settings does not test or run a model. Chat requires separate consent in Agent.",
          "저장해도 모델을 테스트하거나 실행하지 않습니다. 대화에는 에이전트 화면에서 별도 승인이 필요합니다.",
        )}
      </Notice>
      {saved && (
        <p role="status">
          {t(
            "Draft settings saved. No model was contacted.",
            "초안 설정이 저장되었습니다. 모델에 연결하지 않았습니다.",
          )}
        </p>
      )}
      {!draft && !deleting && recovery}
      {!draft && !deleting && progress}
      {snapshot?.revision === Number.MAX_SAFE_INTEGER && (
        <Notice tone="warning">
          {t(
            "The settings revision limit has been reached. Further mutations are unavailable.",
            "설정 리비전 한도에 도달했습니다. 더 이상 변경할 수 없습니다.",
          )}
        </Notice>
      )}
      {snapshot && (
        <>
          <Bindings
            snapshot={snapshot}
            value={bindings}
            disabled={blocked}
            dirty={bindingDirty}
            locale={locale}
            onChange={(value) => {
              setBindings(value);
              setSaved(false);
            }}
            onSave={() =>
              void save({
                revision: snapshot.revision,
                profiles: snapshot.profiles,
                ...bindings,
              })
            }
          />
          <p className="muted">
            {t(
              `${snapshot.profiles.length} / 20 profiles · 20-profile limit`,
              `${snapshot.profiles.length} / 20개 프로필 · 최대 20개`,
            )}
          </p>
          {snapshot.profiles.length === 0 ? (
            <Panel>
              <EmptyState
                title={t("No model profiles yet", "모델 프로필이 없습니다")}
                description={t(
                  "Create a draft with a model ID you supply. No provider is contacted.",
                  "모델 ID를 직접 입력하여 초안을 만드세요. 공급자에 연결하지 않습니다.",
                )}
              />
            </Panel>
          ) : (
            <div className="ais-cards">
              {snapshot.profiles.map((profile) => (
                <Panel
                  key={profile.id}
                  title={profile.name}
                  actions={
                    <div className="button-row">
                      <Button
                        disabled={blocked || bindingDirty}
                        aria-label={t("Edit ", "편집 ") + profile.name}
                        onClick={() => {
                          setDraft(profile);
                          setSaved(false);
                        }}
                      >
                        {t("Edit", "편집")}
                      </Button>
                      <Button
                        variant="danger"
                        disabled={
                          blocked || bindingDirty || referenced(profile.id)
                        }
                        aria-label={t("Delete ", "삭제 ") + profile.name}
                        onClick={() => setDeleting(profile)}
                      >
                        {t("Delete", "삭제")}
                      </Button>
                    </div>
                  }
                >
                  <div className="button-row">
                    <Badge>{profile.format}</Badge>
                    <Badge tone="warning">
                      {t("Draft / Not tested", "초안 / 테스트 안 됨")}
                    </Badge>
                    {snapshot.default_profile_id === profile.id && (
                      <Badge tone="info">
                        {t("Default draft", "기본 초안")}
                      </Badge>
                    )}
                    {snapshot.agent_profile_id === profile.id && (
                      <Badge tone="info">
                        {t("Review agent", "검토 에이전트")}
                      </Badge>
                    )}
                  </div>
                  <dl className="detail-list">
                    <dt>{t("Model ID", "모델 ID")}</dt>
                    <dd>
                      <code>{profile.model}</code>
                    </dd>
                    <dt>{t("Base URL", "기본 URL")}</dt>
                    <dd>
                      {profile.base_url ||
                        t(
                          "Protocol default (unspecified)",
                          "프로토콜 기본값 (미지정)",
                        )}
                    </dd>
                    <dt>{t("Credential", "자격 증명")}</dt>
                    <dd>
                      {profile.credential_env || t("No reference", "참조 없음")}
                    </dd>
                  </dl>
                  {referenced(profile.id) && (
                    <p className="muted">
                      {t(
                        "Clear or change its saved bindings before deleting this profile.",
                        "이 프로필을 삭제하기 전에 저장된 바인딩을 해제하거나 변경하세요.",
                      )}
                    </p>
                  )}
                </Panel>
              ))}
            </div>
          )}
        </>
      )}
      <Panel title={t("Connection probe", "연결 프로브")}>
        <div className="form-stack">
          <p className="muted">
            {t(
              "A probe sends exactly one bounded request to the stored endpoint of the selected profile, and only when the operator has admitted outbound for this process; otherwise the server refuses before reading the request body. Nothing here asserts a state before an actual response, and nothing is inferred, stored or retried.",
              "프로브는 선택한 프로필의 저장된 엔드포인트로 정확히 하나의 제한된 요청을 보냅니다. 운영자가 이 프로세스의 아웃바운드 허용을 지정했을 때만 실행되며, 그렇지 않으면 서버가 요청 본문을 읽기 전에 거부합니다. 실제 응답이 있기 전에는 어떤 상태도 단정하지 않으며, 추론·저장·재시도는 없습니다.",
            )}
          </p>
          <div className="probe-authority">
            <Badge tone={capability?.outbound_enabled ? "success" : "warning"}>
              {authorityFailed
                ? t(
                    "Probe authority: unknown (read failed)",
                    "프로브 권한: 알 수 없음 (읽기 실패)",
                  )
                : capability === null
                  ? t("Probe authority: not read", "프로브 권한: 읽지 않음")
                  : capability.outbound_enabled
                    ? t("Probe authority: admitted", "프로브 권한: 허용됨")
                    : t(
                        "Probe authority: not admitted",
                        "프로브 권한: 허용되지 않음",
                      )}
            </Badge>
          </div>
          <Field label={t("Probe profile", "프로브 프로필")}>
            <select
              value={probeId}
              disabled={probing || inferencePending}
              onChange={(e) => {
                ++probeGeneration.current;
                ++inferenceGeneration.current;
                setProbeId(e.target.value);
                setProbeResult(null);
                setProbeFailure(null);
                setInferenceResult(null);
                setInferenceFailure(null);
              }}
            >
              <option value="">{t("Not selected", "선택 안 됨")}</option>
              {(snapshot?.profiles ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="button-row">
            <Button disabled={busy || probing} onClick={() => void readAuthority()}>
              {t("Read probe authority", "프로브 권한 읽기")}
            </Button>
            <Button
              disabled={
                busy ||
                probing ||
                inferencePending ||
                inferenceUncertain ||
                !probeId ||
                !capability?.outbound_enabled
              }
              onClick={() => void runProbe("connection")}
            >
              {t("Test connection", "연결 테스트")}
            </Button>
            <Button
              disabled={
                busy ||
                probing ||
                inferencePending ||
                inferenceUncertain ||
                !probeId ||
                !capability?.outbound_enabled
              }
              onClick={() => void runProbe("models")}
            >
              {t("Discover models", "모델 검색")}
            </Button>
          </div>
          {(probeResult || probeFailure) && (
            <div
              className="probe-result"
              role="group"
              aria-label={t("Probe result", "프로브 결과")}
            >
              <p>{t("Actual result for this request", "이 요청의 실제 결과")}</p>
              {probeFailure ? (
                <p className="probe-code">
                  <code>{probeFailure}</code>
                </p>
              ) : (
                <>
                  <p className="probe-line">
                    <span>{t("Endpoint", "엔드포인트")}</span>
                    <code>{probeResult!.endpoint}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Status", "상태")}</span>
                    <code>{probeResult!.status}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Credential", "자격 증명")}</span>
                    <code>{probeResult!.credential}</code>
                  </p>
                  {probeResult!.latency_ms !== undefined && (
                    <p className="probe-line">
                      <span>{t("Latency ms", "지연(ms)")}</span>
                      <code>{probeResult!.latency_ms}</code>
                    </p>
                  )}
                  {probeResult!.models && (
                    <ul className="probe-models">
                      {probeResult!.models.map((model) => (
                        <li key={model.id}>
                          <code>{model.id}</code>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
          <p className="muted">
            {t(
              "A probe result is not a stored health state: the saved settings still show Draft / Not tested.",
              "프로브 결과는 보관된 상태 정보가 아닙니다. 저장된 설정은 여전히 초안 / 테스트 안 됨으로 표시됩니다.",
            )}
          </p>
        </div>
      </Panel>
      <Panel title={t("Model inference", "모델 추론")}>
        <div className="form-stack">
          <p className="muted">
            {t(
              "Send one bounded prompt through the selected stored profile. The displayed text is the actual provider response; it is not an approval, measurement or verdict and is not stored by this form.",
              "선택한 저장 프로필로 제한된 프롬프트 하나를 보냅니다. 표시되는 텍스트는 실제 제공자 응답이며 승인, 측정값, 판정이 아니고 이 양식에서 저장하지 않습니다.",
            )}
          </p>
          <Field label={t("Inference profile", "추론 프로필")}>
            <select value={probeId} disabled={probing || inferencePending} onChange={(event) => {
              ++probeGeneration.current;
              ++inferenceGeneration.current;
              setProbeId(event.target.value);
              setProbeResult(null);
              setProbeFailure(null);
              setInferenceResult(null);
              setInferenceFailure(null);
            }}>
              <option value="">{t("Not selected", "선택 안 됨")}</option>
              {(snapshot?.profiles ?? []).map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("Inference prompt", "추론 프롬프트")}>
            <textarea
              rows={5}
              value={inferencePrompt}
              disabled={probing || inferencePending}
              onChange={(event) => {
                ++inferenceGeneration.current;
                setInferencePrompt(event.target.value);
                setInferenceResult(null);
                setInferenceFailure(null);
              }}
            />
          </Field>
          <Button
            disabled={
              busy ||
              probing ||
              inferencePending ||
              inferenceUncertain ||
              !probeId ||
              !inferencePrompt ||
              Array.from(inferencePrompt).length > 4096 ||
              !inferenceRateEnabled ||
              !capability?.outbound_enabled
            }
            onClick={() => void runInference()}
          >
            {probing || inferencePending ? t("Requesting…", "요청 중…") : t("Run inference", "추론 실행")}
          </Button>
          {inferenceUncertain && (
            <Notice tone="danger">
              {t(
                "Inference outcome is uncertain. This session will not dispatch another request; reconcile provider usage and reload deliberately.",
                "추론 결과를 확인할 수 없습니다. 이 세션에서는 추가 요청을 보내지 않습니다. 제공자 사용량을 대조한 뒤 명시적으로 다시 불러오세요.",
              )}
            </Notice>
          )}
          {!inferenceRateEnabled && probeId && (
            <Notice tone="warning">
              {t(
                "Inference is disabled for this profile until both stored rate limits are positive.",
                "저장된 두 요청 속도 제한이 모두 양수가 될 때까지 이 프로필의 추론은 비활성화됩니다.",
              )}
            </Notice>
          )}
          {(inferenceResult || inferenceFailure) && (
            <div
              className="probe-result"
              role="group"
              aria-label={t("Inference result", "추론 결과")}
            >
              {inferenceFailure ? (
                <Notice tone="danger">
                  <code>{inferenceFailure}</code>
                  <p>{inferenceFailureHelp(inferenceFailure, locale)}</p>
                </Notice>
              ) : (
                <>
                  <p>{inferenceResult!.text}</p>
                  <p className="probe-line">
                    <span>{t("Profile", "프로필")}</span>
                    <code>{(effects["ai-inference"]?.snapshot as { profile_id?: string })?.profile_id}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Source", "출처")}</span>
                    <code>{inferenceResult!.source}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Model", "모델")}</span>
                    <code>{inferenceResult!.model}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Endpoint", "엔드포인트")}</span>
                    <code>{(effects["ai-inference"]?.snapshot as { endpoint?: string })?.endpoint}</code>
                  </p>
                  <p className="probe-line">
                    <span>{t("Prompt SHA-256", "프롬프트 SHA-256")}</span>
                    <code>{(effects["ai-inference"]?.snapshot as { prompt_sha256?: string })?.prompt_sha256}</code>
                  </p>
                  <p className="muted">{inferenceResult!.authority_note}</p>
                </>
              )}
            </div>
          )}
        </div>
      </Panel>
      <Dialog
        open={draft !== null}
        title={
          snapshot?.profiles.some((p) => p.id === draft?.id)
            ? t("Edit model profile", "모델 프로필 편집")
            : t("Create model profile", "모델 프로필 만들기")
        }
        onClose={() => setDraft(null)}
      >
        {draft && (
          <div className="form-stack">
            {progress}
            {recovery}
            <ProfileEditor
              key={draft.id}
              initial={draft}
              profiles={snapshot?.profiles ?? []}
              locale={locale}
              disabled={blocked}
              onSave={saveProfile}
              onClose={() => setDraft(null)}
            />
          </div>
        )}
      </Dialog>
      <Dialog
        open={deleting !== null}
        title={t("Delete model profile", "모델 프로필 삭제")}
        onClose={() => setDeleting(null)}
      >
        {deleting && (
          <div className="form-stack">
            {progress}
            {recovery}
            <p>
              {t(
                "Delete this stored draft? This cannot be undone.",
                "저장된 초안을 삭제하시겠습니까? 되돌릴 수 없습니다.",
              )}
            </p>
            <strong>{deleting.name}</strong>
            <div className="button-row">
              <Button
                variant="danger"
                disabled={blocked || referenced(deleting.id)}
                onClick={() => {
                  if (snapshot && !referenced(deleting.id))
                    void save({
                      revision: snapshot.revision,
                      profiles: snapshot.profiles.filter(
                        (p) => p.id !== deleting.id,
                      ),
                      default_profile_id: snapshot.default_profile_id,
                      agent_profile_id: snapshot.agent_profile_id,
                    });
                }}
              >
                {t("Delete profile", "프로필 삭제")}
              </Button>
              <Button onClick={() => setDeleting(null)}>
                {t("Close", "닫기")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </div>
  );
}
