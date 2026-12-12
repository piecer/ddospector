import type { AIModelProfile } from "./types";
import { casefold } from "./casefold";
import { literalText as literal } from "./unicode-text";
import { validBaseURL } from "./url-metadata";
export { validBaseURL } from "./url-metadata";

export function credentialTransportSafe(value: string): boolean {
  if (!value) return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol.toLowerCase() === "https:") return true;
  if (url.protocol.toLowerCase() !== "http:") return false;
  if (url.hostname === "[::1]") return true;
  const parts = url.hostname.split(".");
  return (
    parts.length === 4 &&
    parts[0] === "127" &&
    parts.every(
      (part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255,
    )
  );
}

export function integer(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}
export function profileIssue(
  profile: AIModelProfile,
  others: AIModelProfile[] = [],
  allowLegacyTransport = false,
): string | null {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(profile.id)) return "id";
  if (
    !literal(profile.name, 120) ||
    others.some(
      (p) => p.id !== profile.id && casefold(p.name) === casefold(profile.name),
    )
  )
    return "name";
  if (!literal(profile.model, 200)) return "model";
  if (!(allowLegacyTransport ? validBaseURL(profile.base_url, true) : validBaseURL(profile.base_url)))
    return "base_url";
  if (
    profile.credential_env !== "" &&
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(profile.credential_env)
  )
    return "credential_env";
  if (!allowLegacyTransport && profile.credential_env && !credentialTransportSafe(profile.base_url))
    return "credential_transport";
  for (const key of [
    "rate_per_second",
    "rate_per_minute",
    "max_tokens",
  ] as const)
    if (!integer(profile[key], 0, 1_000_000)) return key;
  if (
    !integer(profile.context_window_k, 0, 1000) ||
    (profile.context_window_k !== 0 && profile.context_window_k < 32)
  )
    return "context_window_k";
  for (const layer of ["connect", "empty", "stream"] as const) {
    if (!integer(profile.retry[layer].attempts, -1, 20))
      return `retry.${layer}.attempts`;
    if (!integer(profile.retry[layer].interval_ms, 0, 3_600_000))
      return `retry.${layer}.interval_ms`;
  }
  return null;
}
