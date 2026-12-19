import type { OperatorValidation } from "../../lib/contracts";
import { validOperatorIdentity } from "../../lib/operator-identity";
import type { LivePrepared } from "./liveClient";

export const M5_ITEMS = ["M5-1", "M5-2", "M5-3", "M5-4", "M5-5"] as const;

export type GuidedLiveDraft = {
  targetIpv4: string;
  port: number;
  scheme: "http" | "https";
  httpHost: string;
  path: string;
  caFile: string;
  sourceIpv4: string;
  sourceInterface: string;
  requestTimeoutMs: number;
  overallTimeoutMs: number;
  expectedStatus: number;
  expectedBodySha256: string;
  testLoadRequests: 0 | 1 | 2;
  intervalMs: number;
  deterministicVerdict: boolean;
  siteId: string;
  dutId: string;
  sinkId: string;
  isolationRef: string;
  decisionRef: string;
  operatorName: string;
  m3Accepted: boolean;
  m5Passed: string[];
  instrumentRef: string;
  instrumentAccepted: boolean;
};

export const defaultGuidedLiveDraft: GuidedLiveDraft = {
  targetIpv4: "127.0.0.1",
  port: 8080,
  scheme: "http",
  httpHost: "localhost",
  path: "/",
  caFile: "",
  sourceIpv4: "127.0.0.1",
  sourceInterface: "lo",
  requestTimeoutMs: 3000,
  overallTimeoutMs: 30000,
  expectedStatus: 200,
  expectedBodySha256: "",
  testLoadRequests: 0,
  intervalMs: 1000,
  deterministicVerdict: false,
  siteId: "",
  dutId: "",
  sinkId: "",
  isolationRef: "",
  decisionRef: "",
  operatorName: "operator",
  m3Accepted: false,
  m5Passed: [],
  instrumentRef: "",
  instrumentAccepted: false,
};

const token = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const digest = /^[0-9a-f]{64}$/;

function ipv4(value: string): boolean {
  const parts = value.split(".");
  const canonical = parts.length === 4 && parts.every((part) => {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return false;
    const number = Number(part);
    return number >= 0 && number <= 255;
  });
  if (!canonical || value === "0.0.0.0" || value === "255.255.255.255") return false;
  const first = Number(parts[0]);
  return first < 224 || first > 239;
}

function ascii(value: string, maximum: number): boolean {
  return value.length >= 1 && value.length <= maximum &&
    [...value].every((character) => {
      const code = character.codePointAt(0)!;
      return code <= 127 && !(code >= 0xd800 && code <= 0xdfff);
    });
}

function scalarLength(value: string, maximum: number): boolean {
  let count = 0;
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return false;
    count += 1;
  }
  return count >= 1 && count <= maximum;
}

function host(value: string): boolean {
  if (!ascii(value, 253)) return false;
  if (/^[0-9]+(?:\.[0-9]+){3}$/.test(value)) {
    const parts = value.split(".");
    return parts.length === 4 && parts.every((part) => /^(0|[1-9][0-9]{0,2})$/.test(part)
      && Number(part) <= 255);
  }
  return value.split(".").every((label) =>
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
}

function path(value: string): boolean {
  return ascii(value, 1024) && value.startsWith("/") && !value.startsWith("//") &&
    [...value].every((character) => {
      const code = character.charCodeAt(0);
      return code > 32 && code !== 127 && character !== "#" && character !== "\\";
    }) && !/%(?![0-9A-Fa-f]{2})/.test(value);
}

function caFile(value: string, scheme: "http" | "https"): boolean {
  if (!value) return true;
  if (scheme === "http") return false;
  return value.startsWith("/") && new TextEncoder().encode(value).length <= 4096 &&
    [...value].every((character) => {
      const code = character.codePointAt(0)!;
      return !(code <= 31 || (code >= 127 && code <= 159) ||
        (code >= 0xd800 && code <= 0xdfff));
    });
}

function site(draft: GuidedLiveDraft) {
  return {
    site_id: draft.siteId.trim(),
    dut_id: draft.dutId.trim(),
    sink_id: draft.sinkId.trim(),
    isolation_ref: draft.isolationRef.trim(),
  };
}

export function guidedIssues(
  draft: GuidedLiveDraft,
  phase: "prepare" | "validate",
): string[] {
  const issues: string[] = [];
  if (!ipv4(draft.targetIpv4)) issues.push("target_ipv4");
  if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) issues.push("port");
  if (!host(draft.httpHost)) issues.push("http_host");
  if (!path(draft.path)) issues.push("path");
  if (!ipv4(draft.sourceIpv4)) issues.push("source_ipv4");
  if (!ascii(draft.sourceInterface, 64) || !/^[A-Za-z0-9_.:-]+$/.test(draft.sourceInterface))
    issues.push("source_interface");
  if (!caFile(draft.caFile, draft.scheme)) issues.push("ca_file");
  if (!Number.isInteger(draft.requestTimeoutMs) || draft.requestTimeoutMs < 1 || draft.requestTimeoutMs > 3000)
    issues.push("request_timeout");
  if (!Number.isInteger(draft.overallTimeoutMs) || draft.overallTimeoutMs < draft.requestTimeoutMs || draft.overallTimeoutMs > 30000)
    issues.push("overall_timeout");
  if (!Number.isInteger(draft.expectedStatus) || draft.expectedStatus < 200 || draft.expectedStatus > 299)
    issues.push("expected_status");
  if (draft.expectedBodySha256 && !digest.test(draft.expectedBodySha256)) issues.push("body_sha256");
  if (![0, 1, 2].includes(draft.testLoadRequests)) issues.push("test_load_requests");
  if (!Number.isInteger(draft.intervalMs) || draft.intervalMs < 1000 || draft.intervalMs > 5000)
    issues.push("interval");
  if (draft.deterministicVerdict && draft.testLoadRequests === 0) issues.push("verdict_requires_load");
  if (phase === "prepare") return issues;
  for (const [key, value] of Object.entries(site(draft))) {
    if (!token.test(value)) issues.push(key);
  }
  if (draft.dutId.trim() && draft.dutId.trim() === draft.sinkId.trim()) issues.push("distinct_dut_sink");
  if (!token.test(draft.decisionRef.trim())) issues.push("decision_ref");
  if (!validOperatorIdentity(draft.operatorName.trim())) issues.push("operator");
  if (!draft.m3Accepted) issues.push("m3");
  if (M5_ITEMS.some((item) => !draft.m5Passed.includes(item))) issues.push("m5");
  if (draft.testLoadRequests > 0 &&
    !scalarLength(draft.instrumentRef.trim(), 64)) issues.push("instrument_ref");
  if (draft.testLoadRequests > 0 && !draft.instrumentAccepted) issues.push("instrument_acceptance");
  return issues;
}

export function buildGuidedProfile(draft: GuidedLiveDraft) {
  if (guidedIssues(draft, "prepare").length) throw new Error("LIVE_GUIDED_PROFILE_INVALID");
  return {
    schema_version: 1,
    kind: "NORMAL_SERVICE_BASELINE",
    target: {
      connect_ipv4: draft.targetIpv4,
      port: draft.port,
      scheme: draft.scheme,
      http_host: draft.httpHost.trim(),
      path: draft.path,
      ca_file: draft.caFile.trim() || null,
    },
    source: {
      bind_ipv4: draft.sourceIpv4.trim() || null,
      interface: draft.sourceInterface.trim() || null,
    },
    budget: {
      max_attempts: 1 + draft.testLoadRequests,
      min_interval_ms: draft.intervalMs,
      concurrency: 1,
      request_timeout_ms: draft.requestTimeoutMs,
      overall_timeout_ms: draft.overallTimeoutMs,
      retries: 0,
    },
    expected: {
      http_status: draft.expectedStatus,
      body_sha256: draft.expectedBodySha256 || null,
    },
  };
}

export function buildGuidedBundle(
  draft: GuidedLiveDraft,
  prepared: LivePrepared,
  nowMs: number,
) {
  if (guidedIssues(draft, "validate").length) throw new Error("LIVE_GUIDED_PLAN_INCOMPLETE");
  const profile = buildGuidedProfile(draft);
  const siteBinding = site(draft);
  const approvedTotal = 1 + draft.testLoadRequests;
  const instrument = draft.testLoadRequests > 0 ? {
    schema_version: 1,
    kind: "INSTRUMENT_ACCEPTANCE",
    site: siteBinding,
    instrument_ref: draft.instrumentRef.trim(),
    accepted_by: draft.operatorName.trim(),
    accepted_unix_ms: nowMs,
    test_load_allowed: true,
  } : null;
  return {
    state_ref: prepared.state_ref,
    profile,
    gate: {
      schema_version: 1,
      kind: "LIVE_GATE",
      m3_accepted: true,
      m5_passed: [...M5_ITEMS],
      decision_ref: draft.decisionRef.trim(),
      decided_unix_ms: nowMs,
      site: siteBinding,
      owned_targets: [draft.targetIpv4],
      approved_total_requests: approvedTotal,
      stage_order: ["BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY"],
    },
    authority: {
      schema_version: 1,
      scope: "LOCAL_BASELINE_CALLBACK_ONLY",
      profile_sha256: prepared.profile_sha256,
      site: siteBinding,
      owner: {
        state_directory: prepared.state_directory,
        st_dev: prepared.st_dev,
        st_ino: prepared.st_ino,
      },
      not_before_unix_ms: nowMs - 1000,
      expires_unix_ms: nowMs + 240000,
      budget: profile.budget,
    },
    site_binding: siteBinding,
    policy: {
      profile_id: "tcpreplay-policy",
      ip_version: 4,
      protocol: "TCP",
      expected_action: "ALLOW",
      delivery_expectation: "ALLOW",
      detection_required: false,
      minimum_delivery_pct: 90,
      maximum_delivery_pct: 100,
      evidence_requirements: draft.deterministicVerdict
        ? ["service_probe"]
        : ["ingress_pcap", "egress_pcap"],
    },
    instrument_acceptance: instrument,
    test_load_plan: draft.testLoadRequests > 0 ? {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: draft.testLoadRequests,
      interval_ms: draft.intervalMs,
    } : null,
    verdict_plan: draft.deterministicVerdict ? {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    } : null,
  };
}

export function guidedReview(receipt: OperatorValidation, confirmedBy: string) {
  const summary = receipt.summary as {
    request: ReturnType<typeof buildGuidedBundle>;
    request_plan: {
      baseline_attempts_reserved: number;
      test_load_requests: number;
      approved_total_requests: number;
      deterministic_verdict: boolean;
    };
  };
  const request = summary.request;
  return {
    kind: receipt.kind,
    confirmedBy,
    target: request.profile.target,
    source: request.profile.source,
    budget: request.profile.budget,
    expected: request.profile.expected,
    site: request.site_binding,
    gate: request.gate,
    authority: request.authority,
    policy: request.policy,
    instrument: request.instrument_acceptance,
    testLoadPlan: request.test_load_plan,
    verdictPlan: request.verdict_plan,
    requestPlan: summary.request_plan,
  };
}
