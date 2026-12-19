import type {
  AIModelProfile,
  AISettingsInput,
  AISettingsSnapshot,
  InferenceFailureCode,
  InferenceResult,
  ProbeCapability,
  ProbeCredential,
  ProbeFailureCode,
  ProbeMode,
  ProbeResult,
} from "./types";
import { INFERENCE_FAILURE_CODES, PROBE_FAILURE_CODES } from "./types";
import { integer, profileIssue } from "./validation";
import { casefold } from "./casefold";
function exact(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
const inputKeys = [
  "revision",
  "profiles",
  "default_profile_id",
  "agent_profile_id",
];
const profileKeys = [
  "id",
  "name",
  "format",
  "model",
  "base_url",
  "credential_env",
  "rate_per_second",
  "rate_per_minute",
  "context_window_k",
  "streaming",
  "max_tokens",
  "max_tokens_field",
  "thinking_type",
  "reasoning_effort",
  "retry",
];
function validProfile(value: unknown, allowLegacyTransport = false): value is AIModelProfile {
  if (!exact(value, profileKeys)) return false;
  for (const key of ["id", "name", "model", "base_url", "credential_env"])
    if (typeof value[key] !== "string") return false;
  if (
    !["anthropic", "openai", "openai-responses"].includes(
      value.format as string,
    ) ||
    typeof value.streaming !== "boolean"
  )
    return false;
  if (
    !["", "max_completion_tokens"].includes(value.max_tokens_field as string) ||
    (value.max_tokens_field !== "" && value.format !== "openai")
  )
    return false;
  if (
    !["", "disabled", "enabled"].includes(value.thinking_type as string) ||
    !["", "low", "medium", "high", "xhigh", "max"].includes(
      value.reasoning_effort as string,
    )
  )
    return false;
  if (!exact(value.retry, ["connect", "empty", "stream"])) return false;
  for (const rule of Object.values(value.retry))
    if (
      !exact(rule, ["attempts", "interval_ms"]) ||
      !integer(rule.attempts, -1, 20) ||
      !integer(rule.interval_ms, 0, 3_600_000)
    )
      return false;
  const issue = profileIssue(value as AIModelProfile, [], allowLegacyTransport);
  return issue === null || (allowLegacyTransport && issue === "credential_transport");
}
function settings(
  value: Record<string, unknown>,
  maxRevision: number,
  allowLegacyTransport = false,
): boolean {
  if (
    !integer(value.revision, 0, maxRevision) ||
    !Array.isArray(value.profiles) ||
    value.profiles.length > 20 ||
    !value.profiles.every((profile) => validProfile(profile, allowLegacyTransport))
  )
    return false;
  const ids = new Set(value.profiles.map((p) => p.id));
  const names = new Set(value.profiles.map((p) => casefold(p.name)));
  if (
    ids.size !== value.profiles.length ||
    names.size !== value.profiles.length
  )
    return false;
  return [value.default_profile_id, value.agent_profile_id].every(
    (id) => id === null || (typeof id === "string" && ids.has(id)),
  );
}
export function assertSettingsInput(
  value: unknown,
): asserts value is AISettingsInput {
  if (!exact(value, inputKeys) || !settings(value, Number.MAX_SAFE_INTEGER - 1))
    throw new Error("Invalid AI settings replacement.");
}
export function parseSettingsSnapshot(value: unknown): AISettingsSnapshot {
  if (
    !exact(value, [
      ...inputKeys,
      "updated_at",
      "execution_enabled",
      "connection_status",
    ]) ||
    !settings(value, Number.MAX_SAFE_INTEGER, true) ||
    value.execution_enabled !== false ||
    value.connection_status !== "not_tested"
  )
    throw new Error("Invalid AI settings response.");
  if (
    value.updated_at !== null &&
    (typeof value.updated_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(
        value.updated_at,
      ) ||
      !Number.isFinite(Date.parse(value.updated_at)))
  )
    throw new Error("Invalid AI settings timestamp.");
  return value as AISettingsSnapshot;
}

export const MAX_PROBE_MODELS = 200;
const probeBaseKeys = ["probe", "endpoint", "status", "credential"];

export function parseProbeCapability(value: unknown): ProbeCapability {
  if (
    !exact(value, ["outbound_enabled"]) ||
    typeof value.outbound_enabled !== "boolean"
  )
    throw new Error("Invalid probe capability response.");
  return { outbound_enabled: value.outbound_enabled };
}

export function parseProbeResult(value: unknown): ProbeResult {
  if (
    !exact(value, [...probeBaseKeys, "latency_ms"]) &&
    !exact(value, [...probeBaseKeys, "models"])
  )
    throw new Error("Invalid probe response.");
  if (!["connection", "models"].includes(value.probe as string))
    throw new Error("Invalid probe response.");
  if (typeof value.endpoint !== "string" || !value.endpoint)
    throw new Error("Invalid probe response.");
  if (!integer(value.status, 100, 599)) throw new Error("Invalid probe response.");
  if (!["reference_resolved", "none"].includes(value.credential as string))
    throw new Error("Invalid probe response.");
  const result: ProbeResult = {
    probe: value.probe as ProbeMode,
    endpoint: value.endpoint,
    status: value.status,
    credential: value.credential as ProbeCredential,
  };
  if (value.probe === "connection") {
    if (!integer(value.latency_ms, 0, Number.MAX_SAFE_INTEGER))
      throw new Error("Invalid probe response.");
    result.latency_ms = value.latency_ms;
    return result;
  }
  if (!Array.isArray(value.models) || value.models.length > MAX_PROBE_MODELS)
    throw new Error("Invalid probe response.");
  result.models = value.models.map((entry) => {
    const scalars = exact(entry, ["id"]) && typeof entry.id === "string"
      ? Array.from(entry.id)
      : [];
    if (
      !exact(entry, ["id"]) ||
      typeof entry.id !== "string" ||
      scalars.length < 1 ||
      scalars.length > 200 ||
      scalars.some((character) => {
        const code = character.codePointAt(0)!;
        return code >= 0xd800 && code <= 0xdfff;
      })
    )
      throw new Error("Invalid probe response.");
    return { id: entry.id };
  });
  return result;
}

export function parseProbeFailure(value: unknown): ProbeFailureCode {
  if (!exact(value, ["code", "message"]) || typeof value.message !== "string")
    throw new Error("Invalid probe failure response.");
  if (typeof value.code !== "string" || !PROBE_FAILURE_CODES.includes(value.code as ProbeFailureCode))
    throw new Error("Invalid probe failure response.");
  return value.code as ProbeFailureCode;
}

export function parseInferenceResult(value: unknown): InferenceResult {
  const scalarText = (candidate: unknown, min: number, max: number): candidate is string => {
    if (typeof candidate !== "string") return false;
    const scalars = Array.from(candidate);
    return scalars.length >= min && scalars.length <= max && !scalars.some((character) => {
      const code = character.codePointAt(0)!;
      return code >= 0xd800 && code <= 0xdfff;
    });
  };
  const keys = [
    "status",
    "profile",
    "model",
    "endpoint",
    "status_code",
    "elapsed_ms",
    "credential",
    "text",
    "finish_reason",
    "source",
    "authority",
    "authority_note",
  ];
  if (!exact(value, keys)) throw new Error("Invalid inference response.");
  if (
    value.status !== "GENERATED" ||
    value.source !== "ACTUAL_MODEL_RESPONSE" ||
    value.authority !== "NONE" ||
    value.authority_note !== "Model output is not an approval, a measurement or a verdict." ||
    !["reference_resolved", "none"].includes(value.credential as string) ||
    !integer(value.status_code, 200, 299) ||
    !integer(value.elapsed_ms, 0, Number.MAX_SAFE_INTEGER)
  )
    throw new Error("Invalid inference response.");
  for (const key of ["profile", "model", "endpoint"])
    if (!scalarText(value[key], 1, 65536))
      throw new Error("Invalid inference response.");
  if (!scalarText(value.text, 1, 65536) || new TextEncoder().encode(value.text).length > 65536)
    throw new Error("Invalid inference response.");
  if (value.finish_reason !== null && !scalarText(value.finish_reason, 0, 64))
    throw new Error("Invalid inference response.");
  return value as InferenceResult;
}

export function parseInferenceFailure(value: unknown): InferenceFailureCode {
  if (!exact(value, ["code", "message"]) || typeof value.message !== "string")
    throw new Error("Invalid inference failure response.");
  if (
    typeof value.code !== "string" ||
    !INFERENCE_FAILURE_CODES.includes(value.code as InferenceFailureCode)
  )
    throw new Error("Invalid inference failure response.");
  return value.code as InferenceFailureCode;
}
