import { BOUNDARY_REFUSALS } from "../../lib/effect-refusals";

export type AIProtocol = "anthropic" | "openai" | "openai-responses";
export type RetryRule = { attempts: number; interval_ms: number };
export type AIModelProfile = {
  id: string;
  name: string;
  format: AIProtocol;
  model: string;
  base_url: string;
  credential_env: string;
  rate_per_second: number;
  rate_per_minute: number;
  context_window_k: number;
  streaming: boolean;
  max_tokens: number;
  max_tokens_field: "" | "max_completion_tokens";
  thinking_type: "" | "disabled" | "enabled";
  reasoning_effort: "" | "low" | "medium" | "high" | "xhigh" | "max";
  retry: { connect: RetryRule; empty: RetryRule; stream: RetryRule };
};
export type AISettingsInput = {
  revision: number;
  profiles: AIModelProfile[];
  default_profile_id: string | null;
  agent_profile_id: string | null;
};
export type ProbeMode = "connection" | "models";
export type ProbeCredential = "reference_resolved" | "none";
export type ProbeCapability = { outbound_enabled: boolean };
export type ProbeModelEntry = { id: string };
export type ProbeResult = {
  probe: ProbeMode;
  endpoint: string;
  status: number;
  credential: ProbeCredential;
  latency_ms?: number;
  models?: ProbeModelEntry[];
};
export type ProbeDispatch = Readonly<{
  mode: ProbeMode;
  profileId: string;
  endpoint: string;
  settingsRevision: number;
}>;
export type InferenceResult = {
  status: "GENERATED";
  profile: string;
  model: string;
  endpoint: string;
  status_code: number;
  elapsed_ms: number;
  credential: ProbeCredential;
  text: string;
  finish_reason: string | null;
  source: "ACTUAL_MODEL_RESPONSE";
  authority: "NONE";
  authority_note: string;
};
export type InferenceDispatch = Readonly<{
  profileId: string;
  model: string;
  endpoint: string;
  prompt: string;
  settingsRevision: number;
}>;
export const INFERENCE_FAILURE_CODES = [
  "AI_INFER_NOT_AVAILABLE",
  "AI_INFER_PROFILE_NOT_FOUND",
  "AI_INFER_PROFILE_NOT_AUTHORIZED",
  "AI_PROFILE_ENDPOINT_INVALID",
  "AI_INFER_INVALID",
  "AI_INFER_FORMAT_NOT_IMPLEMENTED",
  "AI_INFER_EMPTY",
  "AI_INFER_PROTOCOL",
  "AI_INFER_TOO_LARGE",
  "AI_INFER_TIMEOUT",
  "AI_INFER_UNAVAILABLE",
  "AI_INFER_EFFECT_UNKNOWN",
  "AI_INFER_RATE_LIMIT_REQUIRED",
  "AI_INFER_RATE_LIMITED",
  "AI_OUTBOUND_BUSY",
  "AI_CREDENTIAL_TRANSPORT_UNSAFE",
  "AI_CREDENTIAL_UNAVAILABLE",
  "AI_SETTINGS_CONFLICT",
  "STATE_CORRUPT",
  "STATE_UNAVAILABLE",
  "AI_INFER_REQUEST_TOO_LARGE",
  ...BOUNDARY_REFUSALS,
] as const;
export type InferenceFailureCode = (typeof INFERENCE_FAILURE_CODES)[number];
export const PROBE_FAILURE_CODES = [
  "AI_CONNECTION_NOT_AVAILABLE",
  "AI_PROFILE_NOT_FOUND",
  "AI_PROFILE_ENDPOINT_INVALID",
  "AI_CREDENTIAL_UNAVAILABLE",
  "AI_CREDENTIAL_TRANSPORT_UNSAFE",
  "AI_OUTBOUND_BUSY",
  "AI_PROBE_UNAVAILABLE",
  "AI_PROBE_PROTOCOL",
  "AI_PROBE_TOO_LARGE",
  "AI_PROBE_TIMEOUT",
  "AI_SETTINGS_CONFLICT",
  "STATE_CORRUPT",
  "STATE_UNAVAILABLE",
  "VALIDATION_ERROR",
] as const;
export type ProbeFailureCode = (typeof PROBE_FAILURE_CODES)[number];

export type AISettingsSnapshot = AISettingsInput & {
  updated_at: string | null;
  execution_enabled: false;
  connection_status: "not_tested";
};
