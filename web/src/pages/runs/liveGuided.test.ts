import { describe, expect, it } from "vitest";

import {
  buildGuidedBundle,
  buildGuidedProfile,
  defaultGuidedLiveDraft,
  guidedIssues,
  guidedReview,
  type GuidedLiveDraft,
} from "./liveGuided";

const ready = (): GuidedLiveDraft => ({
  ...defaultGuidedLiveDraft,
  targetIpv4: "127.0.0.1",
  port: 8080,
  httpHost: "localhost",
  path: "/health",
  sourceIpv4: "127.0.0.1",
  sourceInterface: "lo",
  siteId: "local-site",
  dutId: "local-dut",
  sinkId: "local-sink",
  isolationRef: "isolated-lab",
  decisionRef: "DEC-local-001",
  operatorName: "operator",
  m3Accepted: true,
  m5Passed: ["M5-1", "M5-2", "M5-3", "M5-4", "M5-5"],
});

describe("guided LIVE document builder", () => {
  it("builds a bounded baseline-only profile and exact operator bundle", () => {
    const draft = ready();
    expect(guidedIssues(draft, "validate")).toEqual([]);
    expect(buildGuidedProfile(draft)).toEqual({
      schema_version: 1,
      kind: "NORMAL_SERVICE_BASELINE",
      target: {
        connect_ipv4: "127.0.0.1",
        port: 8080,
        scheme: "http",
        http_host: "localhost",
        path: "/health",
        ca_file: null,
      },
      source: { bind_ipv4: "127.0.0.1", interface: "lo" },
      budget: {
        max_attempts: 1,
        min_interval_ms: 1000,
        concurrency: 1,
        request_timeout_ms: 3000,
        overall_timeout_ms: 30000,
        retries: 0,
      },
      expected: { http_status: 200, body_sha256: null },
    });

    const bundle = buildGuidedBundle(draft, {
      status: "PREPARED",
      state_ref: "00000000-0000-4000-8000-000000000001-" + "a".repeat(64),
      state_directory: "/owned/live/state",
      st_dev: 10,
      st_ino: 20,
      profile_sha256: "a".repeat(64),
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
      network_io_performed: false,
    }, 1_000_000);

    expect(bundle.gate).toMatchObject({
      m3_accepted: true,
      m5_passed: ["M5-1", "M5-2", "M5-3", "M5-4", "M5-5"],
      decision_ref: "DEC-local-001",
      owned_targets: ["127.0.0.1"],
      approved_total_requests: 1,
    });
    expect(bundle.authority).toMatchObject({
      profile_sha256: "a".repeat(64),
      owner: { state_directory: "/owned/live/state", st_dev: 10, st_ino: 20 },
      not_before_unix_ms: 999_000,
      expires_unix_ms: 1_240_000,
    });
    expect(bundle.policy).toMatchObject({
      expected_action: "ALLOW",
      delivery_expectation: "ALLOW",
      evidence_requirements: ["ingress_pcap", "egress_pcap"],
    });
    expect(bundle.instrument_acceptance).toBeNull();
    expect(bundle.test_load_plan).toBeNull();
    expect(bundle.verdict_plan).toBeNull();
  });

  it("derives the operator review from the validated request", () => {
    const draft = { ...ready(), httpHost: "service.example", targetIpv4: "192.0.2.10" };
    const prepared = {
      status: "PREPARED" as const,
      state_ref: "00000000-0000-4000-8000-000000000001-" + "c".repeat(64),
      state_directory: "/owned/live/state",
      st_dev: 10,
      st_ino: 20,
      profile_sha256: "c".repeat(64),
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY" as const,
      network_io_performed: false as const,
    };
    const request = buildGuidedBundle(draft, prepared, 1000);
    const review = guidedReview({
      status: "VALIDATED",
      validation_id: "00000000-0000-4000-8000-000000000002",
      kind: "LIVE_EXECUTE",
      summary: {
        request,
        request_plan: {
          baseline_attempts_reserved: 1,
          test_load_requests: 0,
          approved_total_requests: 1,
          deterministic_verdict: false,
        },
      },
      expires_unix_ms: 2000,
      confirmation_required: true,
    }, "operator");
    expect(review.kind).toBe("LIVE_EXECUTE");
    expect(review.confirmedBy).toBe("operator");
    expect(review.target.connect_ipv4).toBe("192.0.2.10");
    expect(review.target.http_host).toBe("service.example");
    expect(review.source).toEqual({ bind_ipv4: "127.0.0.1", interface: "lo" });
    expect(review.budget).toMatchObject({ max_attempts: 1, request_timeout_ms: 3000 });
    expect(review.authority.scope).toBe("LOCAL_BASELINE_CALLBACK_ONLY");
    expect(review.policy.evidence_requirements).toEqual(["ingress_pcap", "egress_pcap"]);
  });

  it("requires explicit gate and instrument acceptance before a guided test load", () => {
    const incomplete: GuidedLiveDraft = {
      ...ready(), m3Accepted: false, m5Passed: ["M5-1"], testLoadRequests: 2,
    };
    expect(guidedIssues(incomplete, "validate")).toEqual(expect.arrayContaining([
      "m3", "m5", "instrument_ref", "instrument_acceptance",
    ]));

    const draft = {
      ...ready(),
      testLoadRequests: 2 as const,
      deterministicVerdict: true,
      instrumentRef: "loopback-probe",
      instrumentAccepted: true,
    };
    const bundle = buildGuidedBundle(draft, {
      status: "PREPARED",
      state_ref: "00000000-0000-4000-8000-000000000001-" + "b".repeat(64),
      state_directory: "/owned/live/state",
      st_dev: 10,
      st_ino: 20,
      profile_sha256: "b".repeat(64),
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
      network_io_performed: false,
    }, 2_000_000);

    expect(bundle.profile.budget.max_attempts).toBe(3);
    expect(bundle.gate.approved_total_requests).toBe(3);
    expect(bundle.instrument_acceptance).toMatchObject({
      instrument_ref: "loopback-probe",
      accepted_by: "operator",
      accepted_unix_ms: 2_000_000,
      test_load_allowed: true,
    });
    expect(bundle.test_load_plan).toEqual({
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    });
    expect(bundle.verdict_plan).toEqual({
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    });
    expect(bundle.policy.evidence_requirements).toEqual(["service_probe"]);
  });

  it.each([
    ["multicast target", { targetIpv4: "224.0.0.1" }, "target_ipv4"],
    ["noncanonical host", { httpHost: "127.000.0.1" }, "http_host"],
    ["unsafe path", { path: "//admin" }, "path"],
    ["fragment path", { path: "/health#raw" }, "path"],
    ["invalid interface", { sourceInterface: "lo/0" }, "source_interface"],
    ["HTTP CA", { caFile: "/ca.pem" }, "ca_file"],
    ["C1 CA", { scheme: "https", caFile: "/ca\u0085.pem" }, "ca_file"],
    ["long instrument ref", { testLoadRequests: 1, instrumentRef: "x".repeat(65) }, "instrument_ref"],
    ["lone surrogate operator", { operatorName: "\ud800" }, "operator"],
  ])("matches the backend profile contract: %s", (_, change, issue) => {
    const draft = { ...ready(), ...change } as GuidedLiveDraft;
    expect(guidedIssues(draft, "validate")).toContain(issue);
  });
});
