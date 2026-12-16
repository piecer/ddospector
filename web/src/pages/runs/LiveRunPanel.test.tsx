import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { digest as canonicalDigest } from "../scenarios/json";
import { LiveRunPanel } from "./LiveRunPanel";
import { liveAPI } from "./liveClient";

const hash = "a".repeat(64);
const profileHash = "e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df";
const gateHash = "23f335af369461519801a72d2c0610664b2f00c5697e6204c947ac2984dc3324";
const gate3Hash = "32647f8c5d33b9612059f7037e5eac27e60e1a8fcd8c7bdacfde0e7bc80552d8";
const authorityHash = "6a8d44f4747acd9fd9feb61b50428f244e948e3aae49a3c9d6c4c703cc4688b9";
const profile = {
  schema_version: 1,
  kind: "NORMAL_SERVICE_BASELINE",
  target: {
    connect_ipv4: "127.0.0.1",
    port: 8080,
    scheme: "http",
    http_host: "localhost",
    path: "/baseline",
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
  expected: { http_status: 200, body_sha256: hash },
};
const site = {
  site_id: "site-1",
  dut_id: "dut-1",
  sink_id: "sink-1",
  isolation_ref: "isolated-lab",
};
const gate = {
  schema_version: 1,
  kind: "LIVE_GATE",
  m3_accepted: true,
  m5_passed: ["M5-1", "M5-2", "M5-3", "M5-4", "M5-5"],
  decision_ref: "DEC-fixture",
  decided_unix_ms: 1,
  site,
  owned_targets: ["127.0.0.1"],
  approved_total_requests: 1,
  stage_order: ["BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY"],
};
const authority = { scope: "LOCAL_BASELINE_CALLBACK_ONLY" };
const policy = {
  profile_id: "tcpreplay-policy",
  ip_version: 4,
  protocol: "TCP",
  expected_action: "ALLOW",
  delivery_expectation: "ALLOW",
  detection_required: false,
  minimum_delivery_pct: 90,
  maximum_delivery_pct: 100,
  evidence_requirements: ["ingress_pcap", "egress_pcap"],
};

afterEach(() => vi.unstubAllGlobals());

it("refuses a forged LIVE success response", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
    new Response(JSON.stringify({
      status: "EXECUTED",
      session: { state: "COMPLETED", code: null, retired: true, cleanup_uncertain: false },
      kind: "LIVE_VERTICAL_RESULT",
      baseline_outcome: "BASELINE_SUCCEEDED",
      test_load_generated: 1,
      defense_verdict: "ALLOW",
      verdict_authority: "MODEL",
      stages: [],
    }), { status: 200 }),
  ));
  await expect(liveAPI.execute({})).rejects.toThrow("Invalid LIVE execution request.");
});

it("binds a preflight response to the submitted profile digest", async () => {
  const forged = "b".repeat(64);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    status: "PREPARED",
    state_ref: `00000000-0000-4000-8000-000000000001-${forged}`,
    state_directory: `/owned/live/00000000-0000-4000-8000-000000000001-${forged}`,
    st_dev: 10,
    st_ino: 20,
    profile_sha256: forged,
    authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
    network_io_performed: false,
  }), { status: 200 })));

  await expect(liveAPI.preflight(profile)).rejects.toThrow("Invalid LIVE preflight response.");
});

it("rejects a LIVE validation summary that omits the exact request", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    status: "VALIDATED",
    validation_id: "00000000-0000-4000-8000-000000000003",
    kind: "LIVE_EXECUTE",
    summary: {
      target: "127.0.0.1",
      baseline_attempts_reserved: 1,
      test_load_requests: 0,
      approved_total_requests: 1,
      deterministic_verdict: false,
    },
    expires_unix_ms: 1770000300000,
    confirmation_required: true,
  }), { status: 200 })));
  const request = {
    state_ref: `00000000-0000-4000-8000-000000000001-${profileHash}`,
    profile,
    gate,
    authority,
    site_binding: site,
    policy,
    instrument_acceptance: null,
    test_load_plan: null,
    verdict_plan: null,
  };

  await expect(liveAPI.validate(request)).rejects.toThrow("Invalid LIVE validation response.");
});

it("does not restore a stale validation response after an effect document changes", async () => {
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const stateRef = `00000000-0000-4000-8000-000000000001-${profileHash}`;
  const request = {
    state_ref: stateRef,
    profile,
    gate,
    authority,
    site_binding: site,
    policy,
    instrument_acceptance: null,
    test_load_plan: null,
    verdict_plan: null,
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "PREPARED", state_ref: stateRef, state_directory: `/owned/live/${stateRef}`,
      st_dev: 10, st_ino: 20, profile_sha256: profileHash,
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY", network_io_performed: false,
    }), { status: 200 }))
    .mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetch);
  render(<LiveRunPanel locale="en" />);
  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  await screen.findByText(`/owned/live/${stateRef}`);
  for (const [label, value] of [
    ["Gate document", gate], ["Authority document", authority],
    ["Site binding", site], ["Policy", policy],
  ] as const) fireEvent.change(screen.getByLabelText(label), {
    target: { value: JSON.stringify(value) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validate LIVE plan" }));
  fireEvent.change(screen.getByLabelText("Gate document"), {
    target: { value: JSON.stringify({ ...gate, decision_ref: "DEC-changed" }) },
  });
  release(new Response(JSON.stringify({
    status: "VALIDATED", validation_id: "00000000-0000-4000-8000-000000000003",
    kind: "LIVE_EXECUTE", summary: {
      request,
      request_plan: {
        baseline_attempts_reserved: 1, test_load_requests: 0,
        approved_total_requests: 1, deterministic_verdict: false,
      },
    },
    expires_unix_ms: 1770000300000, confirmation_required: true,
  }), { status: 200 }));

  await waitFor(() => expect(screen.getByRole("button", { name: "Validate LIVE plan" })).toBeEnabled());
  expect(screen.queryByText("Validation passed · confirmation required")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Confirm and execute" })).toBeDisabled();
});

it("does not execute a confirmed stale bundle after an effect document changes", async () => {
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const stateRef = `00000000-0000-4000-8000-000000000001-${profileHash}`;
  const request = {
    state_ref: stateRef,
    profile,
    gate,
    authority,
    site_binding: site,
    policy,
    instrument_acceptance: null,
    test_load_plan: null,
    verdict_plan: null,
  };
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "PREPARED", state_ref: stateRef, state_directory: `/owned/live/${stateRef}`,
      st_dev: 10, st_ino: 20, profile_sha256: profileHash,
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY", network_io_performed: false,
    }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "VALIDATED", validation_id: "00000000-0000-4000-8000-000000000003",
      kind: "LIVE_EXECUTE", summary: {
        request,
        request_plan: {
          baseline_attempts_reserved: 1, test_load_requests: 0,
          approved_total_requests: 1, deterministic_verdict: false,
        },
      },
      expires_unix_ms: 1770000300000, confirmation_required: true,
    }), { status: 200 }))
    .mockReturnValueOnce(pending);
  vi.stubGlobal("fetch", fetch);
  render(<LiveRunPanel locale="en" />);
  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  await screen.findByText(`/owned/live/${stateRef}`);
  for (const [label, value] of [
    ["Gate document", gate], ["Authority document", authority],
    ["Site binding", site], ["Policy", policy],
  ] as const) fireEvent.change(screen.getByLabelText(label), {
    target: { value: JSON.stringify(value) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Validate LIVE plan" }));
  await screen.findByText("Validation passed · confirmation required");
  fireEvent.click(screen.getByRole("button", { name: "Confirm and execute" }));
  fireEvent.change(screen.getByLabelText("Policy"), {
    target: { value: JSON.stringify({ ...policy, minimum_delivery_pct: 91 }) },
  });
  release(new Response(JSON.stringify({
    status: "CONFIRMED", kind: "LIVE_EXECUTE",
    confirmation_token: "liveconfirmationtoken0123456789ABCDE_",
    confirmed_by: "operator", expires_unix_ms: 1770000300000,
  }), { status: 200 }));

  await waitFor(() => expect(screen.queryByRole("button", { name: "Executing…" })).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: "Confirm and execute" })).toBeDisabled();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("group", { name: "LIVE result" })).not.toBeInTheDocument();
});

it.each(["profile", "gate", "authority"])(
  "requires the %s document before parsing a LIVE execution response",
  async missing => {
    const request: Record<string, unknown> = { profile, gate, authority };
    delete request[missing];
    await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution request.");
  },
);

it("discards an unused prepared state through the bound route", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "PREPARED",
      state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
      state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
      st_dev: 10,
      st_ino: 20,
      profile_sha256: profileHash,
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
      network_io_performed: false,
    }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "DISCARDED",
      state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  render(
    <StrictMode>
      <LiveRunPanel locale="en" />
    </StrictMode>,
  );
  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  await screen.findByText("/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df");
  fireEvent.click(screen.getByRole("button", { name: "Discard prepared state" }));
  await waitFor(() => expect(screen.queryByText(
    "/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
  )).not.toBeInTheDocument());
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/v1/live/preflight/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    expect.objectContaining({ method: "DELETE" }),
  );
});

it("discards a preflight that completes after the panel unmounts", async () => {
  let release!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { release = resolve; });
  const fetch = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "DISCARDED",
      state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const view = render(<LiveRunPanel locale="en" />);
  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  view.unmount();
  release(new Response(JSON.stringify({
    status: "PREPARED",
    state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    st_dev: 10,
    st_ino: 20,
    profile_sha256: profileHash,
    authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
    network_io_performed: false,
  }), { status: 200 }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/v1/live/preflight/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    expect.objectContaining({ method: "DELETE" }),
  );
});

it("prepares server-owned state then executes one operator-confirmed LIVE baseline", async () => {
  const executed = {
    status: "EXECUTED",
    session: {
      schema_version: 2,
      profile_sha256: profileHash,
      authority_sha256: authorityHash,
      state: "COMPLETED",
      attempts_admitted: 1,
      callbacks_started: 1,
      attempts_completed: 1,
      active: false,
      stop_requested: false,
      code: null,
      retired: true,
      cleanup_uncertain: false,
    },
    schema_version: 1,
    kind: "LIVE_VERTICAL_RESULT",
    gate_sha256: gateHash,
    decision_ref: "DEC-fixture",
    profile_sha256: profileHash,
    authority_sha256: authorityHash,
    baseline_outcome: "BASELINE_SUCCEEDED",
    test_load_generated: 0,
    defense_verdict: null,
    verdict_authority: "OPERATOR_APPROVAL_REQUIRED",
    budget: {
      schema_version: 1,
      kind: "LIVE_BUDGET_SETTLEMENT",
      gate_sha256: gateHash,
      approved_total_requests: 1,
      spent: 1,
      remaining: 0,
      spends: { BASELINE: 1 },
      fenced: false,
    },
    stages: [
      {
        schema_version: 2,
        leaf: "live-stage-sensor_prep.json",
        stage: "SENSOR_PREP",
        outcome: "INSTRUMENT_NOT_ACCEPTED",
        record_sha256: hash,
        instrument_sha256: null,
        gate_sha256: gateHash,
      },
      {
        schema_version: 2,
        leaf: "live-stage-baseline.json",
        stage: "BASELINE",
        outcome: "BASELINE_SUCCEEDED",
        record_sha256: hash,
        attempts_executed: 1,
        measurement_source: "ACTUAL_RESPONSE_BYTES",
        baseline_result_sha256: hash,
        spent: 1,
        remaining: 0,
      },
      {
        schema_version: 2,
        leaf: "live-stage-test_load.json",
        stage: "TEST_LOAD",
        outcome: "INSTRUMENT_NOT_ACCEPTED",
        record_sha256: hash,
        load_generated: 0,
      },
      {
        schema_version: 2,
        leaf: "live-stage-collection.json",
        stage: "COLLECTION",
        outcome: "NO_INGRESS_RECORDS",
        record_sha256: hash,
        coverage: "NOT_INGESTED",
        captured_records: 0,
      },
      {
        schema_version: 2,
        leaf: "live-stage-verdict.json",
        stage: "VERDICT",
        outcome: "UNKNOWN",
        record_sha256: hash,
        issues: [
          "CAPTURE_COVERAGE_UNKNOWN",
          "NO_INGRESS_RECORDS",
        ],
        criterion_admissible: false,
        missing_evidence: ["egress_pcap", "ingress_pcap"],
        defense_verdict: null,
        verdict_authority: "OPERATOR_APPROVAL_REQUIRED",
      },
      {
        schema_version: 2,
        leaf: "live-stage-report.json",
        stage: "REPORT",
        outcome: "REPORTED",
        record_sha256: hash,
        report_sha256: hash,
      },
    ],
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    ...executed,
    budget: {},
  }), { status: 200 })));
  await expect(liveAPI.execute({
    profile,
    gate,
    authority,
  })).rejects.toThrow("Invalid LIVE execution response.");

  const impossibleOperatorVerdict = JSON.parse(JSON.stringify(executed));
  impossibleOperatorVerdict.stages[4].outcome = "SATISFIED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(impossibleOperatorVerdict), { status: 200 },
  )));
  await expect(liveAPI.execute({
    profile,
    gate,
    authority,
    policy,
    instrument_acceptance: null,
  })).rejects.toThrow("Invalid LIVE execution response.");

  const failed = JSON.parse(JSON.stringify(executed)) as Record<string, unknown>;
  for (const key of ["gate_sha256", "decision_ref", "profile_sha256", "authority_sha256"])
    delete failed[key];
  failed.baseline_outcome = "BASELINE_TRANSPORT_FAILED";
  failed.gate = {
    schema_version: 1,
    status: "LIVE_GATE_ACCEPTED",
    gate_sha256: gateHash,
    decision_ref: "DEC-fixture",
    decided_unix_ms: 1,
    profile_sha256: profileHash,
    site,
    owned_target: "127.0.0.1",
    stage_order: ["BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY"],
    approved_total_requests: 1,
    network_io_performed: false,
    site_verified: false,
    execution_decided_by_operator: true,
    gate_can_mint_verdict: false,
  };
  failed.stages = [
    executed.stages[0],
    { ...executed.stages[1], outcome: "BASELINE_TRANSPORT_FAILED" },
    {
      schema_version: 2,
      leaf: "live-stage-test_load.json",
      stage: "TEST_LOAD",
      outcome: "ZERO_FOLLOW_ON_LOAD",
      record_sha256: hash,
      load_generated: 0,
      reason: "BASELINE_NOT_SUCCEEDED",
    },
    ...["COLLECTION", "VERDICT", "REPORT"].map((stage) => ({
      schema_version: 2,
      leaf: `live-stage-${stage.toLowerCase()}.json`,
      stage,
      outcome: "NOT_EXECUTED",
      record_sha256: hash,
      load_generated: 0,
    })),
  ];
  const request = {
    profile,
    authority,
    gate,
    policy,
    instrument_acceptance: null,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(failed), {
    status: 200,
  })));
  await expect(liveAPI.execute({
    confirmed_profile_sha256: profileHash,
    confirmed_gate_sha256: gateHash,
    confirmed_authority_sha256: authorityHash,
    gate,
  })).rejects.toThrow("Invalid LIVE execution request.");

  const actualProfile = await canonicalDigest(profile);
  const actualGate = await canonicalDigest(gate);
  const actualAuthority = await canonicalDigest(authority);
  const recomputed = JSON.parse(JSON.stringify(failed));
  recomputed.session.profile_sha256 = actualProfile;
  recomputed.session.authority_sha256 = actualAuthority;
  recomputed.gate.profile_sha256 = actualProfile;
  recomputed.gate.gate_sha256 = actualGate;
  recomputed.budget.gate_sha256 = actualGate;
  recomputed.stages[0].gate_sha256 = actualGate;
  const recomputedFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(recomputed), {
    status: 200,
  }));
  vi.stubGlobal("fetch", recomputedFetch);
  await expect(liveAPI.execute({
    ...request,
    profile,
    authority,
    confirmed_profile_sha256: "b".repeat(64),
    confirmed_gate_sha256: "c".repeat(64),
    confirmed_authority_sha256: "d".repeat(64),
  })).resolves.toMatchObject({ baseline_outcome: "BASELINE_TRANSPORT_FAILED" });
  const sent = JSON.parse((recomputedFetch.mock.calls[0][1] as RequestInit).body as string);
  expect(sent).not.toHaveProperty("confirmed_profile_sha256");
  expect(sent).not.toHaveProperty("confirmed_gate_sha256");
  expect(sent).not.toHaveProperty("confirmed_authority_sha256");

  const expired = JSON.parse(JSON.stringify(failed));
  expired.baseline_outcome = "EXPIRED";
  expired.stages[1].outcome = "EXPIRED";
  expired.stages[1].attempts_executed = 1;
  expired.session.callbacks_started = 1;
  expired.session.attempts_completed = 0;
  expired.session.state = "EXPIRED";
  expired.session.code = "EXPIRED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(expired), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).resolves.toMatchObject({
    baseline_outcome: "EXPIRED",
    session: { state: "EXPIRED", code: "EXPIRED" },
  });

  const beforeCallback = JSON.parse(JSON.stringify(failed));
  beforeCallback.baseline_outcome = "EXPIRED";
  beforeCallback.stages[1].outcome = "EXPIRED";
  beforeCallback.stages[1].attempts_executed = 0;
  beforeCallback.stages[1].spent = 0;
  beforeCallback.stages[1].remaining = 1;
  beforeCallback.budget.spent = 0;
  beforeCallback.budget.remaining = 1;
  beforeCallback.budget.spends.BASELINE = 0;
  beforeCallback.session.attempts_admitted = 0;
  beforeCallback.session.callbacks_started = 0;
  beforeCallback.session.attempts_completed = 0;
  beforeCallback.session.state = "EXPIRED";
  beforeCallback.session.code = "EXPIRED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(beforeCallback), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).resolves.toMatchObject({
    baseline_outcome: "EXPIRED",
    session: { attempts_admitted: 0, callbacks_started: 0, attempts_completed: 0 },
  });

  const reservedBeforeCallback = JSON.parse(JSON.stringify(beforeCallback));
  reservedBeforeCallback.session.attempts_admitted = 1;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(reservedBeforeCallback), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).resolves.toMatchObject({
    baseline_outcome: "EXPIRED",
    session: { attempts_admitted: 1, callbacks_started: 0, attempts_completed: 0 },
  });

  const loadAcceptance = {
    schema_version: 1,
    kind: "INSTRUMENT_ACCEPTANCE",
    site,
    instrument_ref: "fixture-instrument",
    accepted_by: "operator",
    accepted_unix_ms: 1770000000000,
    test_load_allowed: true,
  };
  const instrumentDigest = await canonicalDigest(loadAcceptance);
  const obsoleteTransmitter = JSON.parse(JSON.stringify(executed));
  obsoleteTransmitter.stages[0].outcome = "INSTRUMENT_ACCEPTED";
  obsoleteTransmitter.stages[0].instrument_sha256 = instrumentDigest;
  obsoleteTransmitter.stages[2] = {
    schema_version: 2,
    leaf: "live-stage-test_load.json",
    stage: "TEST_LOAD",
    outcome: "TRANSMITTER_NOT_IMPLEMENTED",
    record_sha256: hash,
    load_generated: 0,
    instrument_sha256: instrumentDigest,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(obsoleteTransmitter), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    instrument_acceptance: loadAcceptance,
  })).rejects.toThrow("Invalid LIVE execution response.");

  const loaded = JSON.parse(JSON.stringify(executed));
  loaded.session.attempts_admitted = 3;
  loaded.session.callbacks_started = 3;
  loaded.session.attempts_completed = 3;
  loaded.test_load_generated = 2;
  loaded.defense_verdict = "SERVICE_PROBE_SATISFIED";
  loaded.verdict_authority = "DETERMINISTIC_RULE_ENGINE";
  loaded.gate_sha256 = gate3Hash;
  loaded.budget.approved_total_requests = 3;
  loaded.budget.gate_sha256 = gate3Hash;
  loaded.budget.spent = 3;
  loaded.budget.remaining = 0;
  loaded.budget.spends = { BASELINE: 1, TEST_LOAD: 2 };
  loaded.stages[0].outcome = "INSTRUMENT_ACCEPTED";
  loaded.stages[0].instrument_sha256 = instrumentDigest;
  loaded.stages[0].gate_sha256 = gate3Hash;
  loaded.stages[1].remaining = 2;
  loaded.stages[2] = {
    schema_version: 2,
    leaf: "live-stage-test_load.json",
    stage: "TEST_LOAD",
    outcome: "TEST_LOAD_COMPLETED",
    record_sha256: hash,
    load_generated: 2,
    successful_requests: 2,
    instrument_sha256: instrumentDigest,
    test_load_result_sha256: hash,
    spent: 3,
    remaining: 0,
  };
  loaded.stages[3] = {
    schema_version: 2,
    leaf: "live-stage-collection.json",
    stage: "COLLECTION",
    outcome: "SERVICE_PROBE_COLLECTED",
    record_sha256: hash,
    coverage: "SERVICE_PROBE_COMPLETE",
    captured_records: 2,
  };
  loaded.stages[4] = {
    schema_version: 2,
    leaf: "live-stage-verdict.json",
    stage: "VERDICT",
    outcome: "SATISFIED",
    record_sha256: hash,
    issues: [],
    criterion_admissible: true,
    missing_evidence: [],
    defense_verdict: "SERVICE_PROBE_SATISFIED",
    verdict_authority: "DETERMINISTIC_RULE_ENGINE",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(loaded), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    },
    verdict_plan: {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    },
  })).resolves.toMatchObject({
    test_load_generated: 2,
    defense_verdict: "SERVICE_PROBE_SATISFIED",
  });

  const impossibleViolation = JSON.parse(JSON.stringify(loaded));
  impossibleViolation.defense_verdict = "SERVICE_PROBE_VIOLATED";
  impossibleViolation.stages[4].outcome = "VIOLATED";
  impossibleViolation.stages[4].defense_verdict = "SERVICE_PROBE_VIOLATED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(impossibleViolation), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    },
    verdict_plan: {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    },
  })).rejects.toThrow("Invalid LIVE execution response.");

  for (const unsupportedPolicy of [
    { ...policy, profile_id: "k6-http", evidence_requirements: ["service_probe"] },
    { ...policy, ip_version: 6, evidence_requirements: ["service_probe"] },
    { ...policy, protocol: "UDP", evidence_requirements: ["service_probe"] },
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify(loaded), { status: 200 },
    )));
    await expect(liveAPI.execute({
      ...request,
      gate: { ...gate, approved_total_requests: 3 },
      policy: unsupportedPolicy,
      instrument_acceptance: loadAcceptance,
      test_load_plan: {
        schema_version: 1,
        kind: "TEST_LOAD_PLAN",
        requests: 2,
        interval_ms: 1000,
      },
      verdict_plan: {
        schema_version: 1,
        kind: "DETERMINISTIC_VERDICT_PLAN",
        enabled: true,
        scope: "SERVICE_PROBE_ONLY",
      },
    })).rejects.toThrow("Invalid LIVE execution response.");
  }

  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(loaded), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    },
    verdict_plan: null,
  })).rejects.toThrow("Invalid LIVE execution response.");

  const unplannedFailure = JSON.parse(JSON.stringify(loaded));
  unplannedFailure.stages[2].outcome = "TEST_LOAD_FAILED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(unplannedFailure), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: null,
    verdict_plan: {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    },
  })).rejects.toThrow("Invalid LIVE execution response.");

  const terminalLoad = JSON.parse(JSON.stringify(loaded));
  terminalLoad.session.state = "EXPIRED";
  terminalLoad.session.code = "EXPIRED";
  terminalLoad.session.attempts_admitted = 2;
  terminalLoad.session.callbacks_started = 2;
  terminalLoad.session.attempts_completed = 1;
  terminalLoad.test_load_generated = 1;
  terminalLoad.defense_verdict = "SERVICE_PROBE_VIOLATED";
  terminalLoad.budget.spent = 2;
  terminalLoad.budget.remaining = 1;
  terminalLoad.budget.spends = { BASELINE: 1, TEST_LOAD: 1 };
  terminalLoad.stages[2].outcome = "EXPIRED";
  terminalLoad.stages[2].load_generated = 1;
  terminalLoad.stages[2].successful_requests = 1;
  terminalLoad.stages[2].spent = 2;
  terminalLoad.stages[2].remaining = 1;
  terminalLoad.stages[3].coverage = "SERVICE_PROBE_PARTIAL";
  terminalLoad.stages[3].captured_records = 1;
  terminalLoad.stages[4].outcome = "VIOLATED";
  terminalLoad.stages[4].defense_verdict = "SERVICE_PROBE_VIOLATED";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(terminalLoad), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    },
    verdict_plan: {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    },
  })).rejects.toThrow("Invalid LIVE execution response.");

  const contradictoryTerminal = JSON.parse(JSON.stringify(terminalLoad));
  contradictoryTerminal.defense_verdict = null;
  contradictoryTerminal.verdict_authority = "OPERATOR_APPROVAL_REQUIRED";
  contradictoryTerminal.stages[3].coverage = "SERVICE_PROBE_COMPLETE";
  contradictoryTerminal.stages[3].captured_records = 2;
  contradictoryTerminal.stages[4] = {
    ...contradictoryTerminal.stages[4],
    outcome: "UNKNOWN",
    issues: ["CAPTURE_COVERAGE_UNKNOWN", "NO_INGRESS_RECORDS"],
    criterion_admissible: true,
    missing_evidence: [],
    defense_verdict: null,
    verdict_authority: "OPERATOR_APPROVAL_REQUIRED",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(contradictoryTerminal), { status: 200 },
  )));
  await expect(liveAPI.execute({
    ...request,
    gate: { ...gate, approved_total_requests: 3 },
    policy: { ...policy, evidence_requirements: ["service_probe"] },
    instrument_acceptance: loadAcceptance,
    test_load_plan: {
      schema_version: 1,
      kind: "TEST_LOAD_PLAN",
      requests: 2,
      interval_ms: 1000,
    },
    verdict_plan: {
      schema_version: 1,
      kind: "DETERMINISTIC_VERDICT_PLAN",
      enabled: true,
      scope: "SERVICE_PROBE_ONLY",
    },
  })).rejects.toThrow("Invalid LIVE execution response.");

  const successAsFailed = JSON.parse(JSON.stringify(executed)) as Record<string, unknown>;
  for (const key of ["gate_sha256", "decision_ref", "profile_sha256", "authority_sha256"])
    delete successAsFailed[key];
  successAsFailed.gate = failed.gate;
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(successAsFailed), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  const failureAsSuccess = JSON.parse(JSON.stringify(failed)) as Record<string, unknown>;
  delete failureAsSuccess.gate;
  Object.assign(failureAsSuccess, {
    gate_sha256: gateHash,
    decision_ref: "DEC-fixture",
    profile_sha256: profileHash,
    authority_sha256: authorityHash,
  });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(failureAsSuccess), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  const wrongSensorGate = JSON.parse(JSON.stringify(executed));
  wrongSensorGate.stages[0].gate_sha256 = "b".repeat(64);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(wrongSensorGate), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  type MutableExecution = {
    stages: Array<Record<string, unknown>>;
  };
  const mutations: Array<(value: MutableExecution) => void> = [
    (value) => { value.stages[0].outcome = "FORGED"; },
    (value) => {
      value.stages[0].outcome = "INSTRUMENT_ACCEPTED";
      value.stages[0].instrument_sha256 = null;
    },
    (value) => {
      value.stages[2].outcome = "TRANSMITTER_NOT_IMPLEMENTED";
      delete value.stages[2].instrument_sha256;
    },
    (value) => { value.stages[4].outcome = "FORGED"; },
    (value) => { value.stages[1].attempts_executed = 2; },
    (value) => {
      value.stages[4].issues = [
        "NO_INGRESS_RECORDS",
        "CAPTURE_COVERAGE_UNKNOWN",
      ];
    },
    (value) => {
      (value.stages[4].issues as string[]).push("UNSUPPORTED_SCENARIO");
    },
    (value) => {
      value.stages[0].outcome = "INSTRUMENT_ACCEPTED";
      value.stages[0].instrument_sha256 = hash;
      value.stages[2].outcome = "TRANSMITTER_NOT_IMPLEMENTED";
      value.stages[2].instrument_sha256 = hash;
    },
  ];
  for (const mutate of mutations) {
    const contradictory = JSON.parse(JSON.stringify(executed));
    mutate(contradictory);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
      JSON.stringify(contradictory), { status: 200 },
    )));
    await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");
  }

  const genericFailedLoad = JSON.parse(JSON.stringify(failed));
  genericFailedLoad.stages[2] = {
    schema_version: 2,
    leaf: "live-stage-test_load.json",
    stage: "TEST_LOAD",
    outcome: "NOT_EXECUTED",
    record_sha256: hash,
    load_generated: 0,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(
    JSON.stringify(genericFailedLoad), { status: 200 },
  )));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  failed.gate = { gate_sha256: gateHash, profile_sha256: profileHash };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(failed), {
    status: 200,
  })));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  const uiExecuted = JSON.parse(JSON.stringify(executed));
  const profileDigest = await canonicalDigest(profile);
  const gateDigest = await canonicalDigest(gate);
  const authorityDigest = await canonicalDigest(authority);
  uiExecuted.profile_sha256 = profileDigest;
  uiExecuted.gate_sha256 = gateDigest;
  uiExecuted.authority_sha256 = authorityDigest;
  uiExecuted.session.profile_sha256 = profileDigest;
  uiExecuted.session.authority_sha256 = authorityDigest;
  uiExecuted.budget.gate_sha256 = gateDigest;
  uiExecuted.stages[0].gate_sha256 = gateDigest;

  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: "PREPARED",
          state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
          state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
          st_dev: 10,
          st_ino: 20,
          profile_sha256: profileHash,
          authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
          network_io_performed: false,
        }),
        { status: 200 },
      ),
    )
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "VALIDATED",
      validation_id: "00000000-0000-4000-8000-000000000003",
      kind: "LIVE_EXECUTE",
      summary: {
        request: {
          state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
          profile,
          gate,
          authority,
          site_binding: site,
          policy,
          instrument_acceptance: null,
          test_load_plan: null,
          verdict_plan: null,
        },
        request_plan: {
          baseline_attempts_reserved: 1,
          test_load_requests: 0,
          approved_total_requests: 1,
          deterministic_verdict: false,
        },
      },
      expires_unix_ms: 1770000300000,
      confirmation_required: true,
    })))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "CONFIRMED",
      kind: "LIVE_EXECUTE",
      confirmation_token: "liveconfirmationtoken0123456789ABCDE_",
      confirmed_by: "operator",
      expires_unix_ms: 1770000300000,
    })))
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify(uiExecuted),
        { status: 200 },
      ),
    );
  vi.stubGlobal("fetch", fetch);
  render(<LiveRunPanel locale="en" />);

  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  expect(await screen.findByText("/owned/live/00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df")).toBeVisible();

  for (const [label, value] of [
    ["Gate document", gate],
    ["Authority document", authority],
    ["Site binding", site],
    ["Policy", policy],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: JSON.stringify(value) },
    });
  fireEvent.click(screen.getByRole("button", { name: "Validate LIVE plan" }));
  expect(await screen.findByText("Validation passed · confirmation required")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and execute" }));

  const result = await screen.findByRole("group", { name: "LIVE result" });
  expect(within(result).getByText("BASELINE_SUCCEEDED")).toBeVisible();
  expect(within(result).getByText("0")).toBeVisible();
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    "/api/v1/live/preflight",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ profile }),
    }),
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
  expect(JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({
    state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    profile,
    gate,
    authority,
    site_binding: site,
    policy,
    instrument_acceptance: null,
    test_load_plan: null,
    verdict_plan: null,
  });
  expect(JSON.parse((fetch.mock.calls[3][1] as RequestInit).body as string)).toEqual({
    state_ref: "00000000-0000-4000-8000-000000000001-e2c4ad4daff6a2092e9cde383f9ebd18f465984f5f1c9ce18a4ca80dc84264df",
    profile,
    gate,
    authority,
    site_binding: site,
    policy,
    instrument_acceptance: null,
    test_load_plan: null,
    verdict_plan: null,
    confirmation_token: "liveconfirmationtoken0123456789ABCDE_",
  });
});
