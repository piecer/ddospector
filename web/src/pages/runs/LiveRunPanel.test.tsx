import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { LiveRunPanel } from "./LiveRunPanel";
import { liveAPI } from "./liveClient";

const hash = "a".repeat(64);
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
  await expect(liveAPI.execute({})).rejects.toThrow("Invalid LIVE execution response.");
});

it("discards an unused prepared state through the bound route", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "PREPARED",
      state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      st_dev: 10,
      st_ino: 20,
      profile_sha256: hash,
      authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
      network_io_performed: false,
    }), { status: 200 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      status: "DISCARDED",
      state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
  fireEvent.change(screen.getByLabelText("Confirmed profile SHA-256"), {
    target: { value: hash },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  await screen.findByText("/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  fireEvent.click(screen.getByRole("button", { name: "Discard prepared state" }));
  await waitFor(() => expect(screen.queryByText(
    "/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  )).not.toBeInTheDocument());
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/v1/live/preflight/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
      state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }), { status: 200 }));
  vi.stubGlobal("fetch", fetch);
  const view = render(<LiveRunPanel locale="en" />);
  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.change(screen.getByLabelText("Confirmed profile SHA-256"), {
    target: { value: hash },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  view.unmount();
  release(new Response(JSON.stringify({
    status: "PREPARED",
    state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    st_dev: 10,
    st_ino: 20,
    profile_sha256: hash,
    authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
    network_io_performed: false,
  }), { status: 200 }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    "/api/v1/live/preflight/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    expect.objectContaining({ method: "DELETE" }),
  );
});

it("prepares server-owned state then executes one operator-confirmed LIVE baseline", async () => {
  const executed = {
    status: "EXECUTED",
    session: {
      schema_version: 2,
      profile_sha256: hash,
      authority_sha256: hash,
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
    gate_sha256: hash,
    decision_ref: "DEC-fixture",
    profile_sha256: hash,
    authority_sha256: hash,
    baseline_outcome: "BASELINE_SUCCEEDED",
    test_load_generated: 0,
    defense_verdict: null,
    verdict_authority: "OPERATOR_APPROVAL_REQUIRED",
    budget: {
      schema_version: 1,
      kind: "LIVE_BUDGET_SETTLEMENT",
      gate_sha256: hash,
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
        gate_sha256: hash,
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
          "UNSUPPORTED_SCENARIO",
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
    confirmed_profile_sha256: hash,
    confirmed_gate_sha256: hash,
    confirmed_authority_sha256: hash,
    gate,
  })).rejects.toThrow("Invalid LIVE execution response.");

  const failed = JSON.parse(JSON.stringify(executed)) as Record<string, unknown>;
  for (const key of ["gate_sha256", "decision_ref", "profile_sha256", "authority_sha256"])
    delete failed[key];
  failed.baseline_outcome = "BASELINE_TRANSPORT_FAILED";
  failed.gate = {
    schema_version: 1,
    status: "LIVE_GATE_ACCEPTED",
    gate_sha256: hash,
    decision_ref: "DEC-fixture",
    decided_unix_ms: 1,
    profile_sha256: hash,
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
    confirmed_profile_sha256: hash,
    confirmed_gate_sha256: hash,
    confirmed_authority_sha256: hash,
    gate,
    policy,
    instrument_acceptance: null,
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(failed), {
    status: 200,
  })));
  await expect(liveAPI.execute(request)).resolves.toMatchObject({
    baseline_outcome: "BASELINE_TRANSPORT_FAILED",
  });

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
    gate_sha256: hash,
    decision_ref: "DEC-fixture",
    profile_sha256: hash,
    authority_sha256: hash,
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
        "UNSUPPORTED_SCENARIO",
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

  failed.gate = { gate_sha256: hash, profile_sha256: hash };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(failed), {
    status: 200,
  })));
  await expect(liveAPI.execute(request)).rejects.toThrow("Invalid LIVE execution response.");

  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: "PREPARED",
          state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          state_directory: "/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          st_dev: 10,
          st_ino: 20,
          profile_sha256: hash,
          authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY",
          network_io_performed: false,
        }),
        { status: 200 },
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify(executed),
        { status: 200 },
      ),
    );
  vi.stubGlobal("fetch", fetch);
  render(<LiveRunPanel locale="en" />);

  fireEvent.change(screen.getByLabelText("Baseline profile document"), {
    target: { value: JSON.stringify(profile) },
  });
  fireEvent.change(screen.getByLabelText("Confirmed profile SHA-256"), {
    target: { value: hash },
  });
  fireEvent.click(screen.getByRole("button", { name: "Prepare LIVE state" }));
  expect(await screen.findByText("/owned/live/00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeVisible();

  for (const [label, value] of [
    ["Gate document", gate],
    ["Authority document", authority],
    ["Site binding", site],
    ["Policy", policy],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), {
      target: { value: JSON.stringify(value) },
    });
  fireEvent.change(screen.getByLabelText("Confirmed gate SHA-256"), {
    target: { value: hash },
  });
  fireEvent.change(screen.getByLabelText("Confirmed authority SHA-256"), {
    target: { value: hash },
  });
  fireEvent.click(screen.getByRole("button", { name: "Start LIVE baseline" }));

  const result = await screen.findByRole("group", { name: "LIVE result" });
  expect(within(result).getByText("BASELINE_SUCCEEDED")).toBeVisible();
  expect(within(result).getByText("0")).toBeVisible();
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    "/api/v1/live/preflight",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ profile, confirmed_profile_sha256: hash }),
    }),
  );
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string)).toEqual({
    state_ref: "00000000-0000-4000-8000-000000000001-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    profile,
    confirmed_profile_sha256: hash,
    gate,
    confirmed_gate_sha256: hash,
    authority,
    confirmed_authority_sha256: hash,
    site_binding: site,
    policy,
    instrument_acceptance: null,
  });
});
