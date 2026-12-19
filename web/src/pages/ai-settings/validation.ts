import type { AIModelProfile } from "./types";
import { casefold } from "./casefold";
import { literalText as literal } from "./unicode-text";
import { validBaseURL } from "./url-metadata";
import { idnaASCII2008 } from "./idna-uts46";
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

export function transportCanonicalBaseURL(value: string): boolean {
  if (!value) return true;
  const match = /^(https?):\/\/([^/]+)(.*)$/.exec(value);
  if (!match || /%(?![\da-f]{2})/i.test(value)) return false;
  const [, scheme, authority, path] = match;
  const parts = authority.startsWith("[")
    ? /^(\[[^\]]+\])(?::([0-9]+))?$/.exec(authority)
    : /^([^:]+)(?::([0-9]+))?$/.exec(authority);
  if (!parts) return false;
  const host = parts[1];
  if (!host.startsWith("[") && idnaASCII2008(host) !== host) return false;
  if (parts[2] !== undefined) {
    if (!/^[1-9]\d*$/.test(parts[2]) || String(Number(parts[2])) !== parts[2]) return false;
    if ((scheme === "http" && parts[2] === "80") ||
        (scheme === "https" && parts[2] === "443")) return false;
  }
  if (Array.from(path).some((character) => character.codePointAt(0)! > 127)) return false;
  if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return false;
  try {
    const canonicalPath = new URL(`https://canonical.invalid${path}`).pathname;
    return canonicalPath === (path || "/") || (!path && canonicalPath === "/");
  } catch {
    return false;
  }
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
  if (!allowLegacyTransport && !transportCanonicalBaseURL(profile.base_url))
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
