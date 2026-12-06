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
export const PROBE_FAILURE_CODES = [
  "AI_CONNECTION_NOT_AVAILABLE",
  "AI_PROFILE_NOT_FOUND",
  "AI_CREDENTIAL_UNAVAILABLE",
  "AI_PROBE_UNAVAILABLE",
  "AI_PROBE_PROTOCOL",
  "AI_PROBE_TOO_LARGE",
  "AI_PROBE_TIMEOUT",
  "VALIDATION_ERROR",
] as const;
export type ProbeFailureCode = (typeof PROBE_FAILURE_CODES)[number];

export type AISettingsSnapshot = AISettingsInput & {
  updated_at: string | null;
  execution_enabled: false;
  connection_status: "not_tested";
};
