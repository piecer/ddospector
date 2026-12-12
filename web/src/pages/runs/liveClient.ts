import { digest as canonicalDigest } from "../scenarios/json";

export type LivePrepared = {
  status: "PREPARED";
  state_ref: string;
  state_directory: string;
  st_dev: number;
  st_ino: number;
  profile_sha256: string;
  authority_scope: "LOCAL_BASELINE_CALLBACK_ONLY";
  network_io_performed: false;
};

export type LiveResult = {
  status: "EXECUTED";
  session: {
    schema_version: 2;
    profile_sha256: string;
    authority_sha256: string;
    state: "COMPLETED" | "INCOMPLETE" | "EXPIRED" | "CANCELLED" | "FAILED";
    attempts_admitted: number;
    callbacks_started: number;
    attempts_completed: number;
    active: false;
    stop_requested: boolean;
    code: null | "EXPIRED" | "CANCELLED" | "SESSION_CLOSED";
    retired: true;
    cleanup_uncertain: false;
  };
  kind: "LIVE_VERTICAL_RESULT";
  baseline_outcome: string;
  test_load_generated: 0;
  defense_verdict: null;
  verdict_authority: "OPERATOR_APPROVAL_REQUIRED";
  stages: Array<{ stage: string; outcome: string }>;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function parsePrepared(value: unknown, confirmedProfileSha256: string): LivePrepared {
  if (!record(value)) throw new Error("Invalid LIVE preflight response.");
  const keys = [
    "status", "state_ref", "state_directory", "st_dev", "st_ino",
    "profile_sha256", "authority_scope", "network_io_performed",
  ];
  if (
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => key in value) ||
    value.status !== "PREPARED" ||
    typeof value.state_ref !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[0-9a-f]{64}$/.test(value.state_ref) ||
    typeof value.state_directory !== "string" ||
    !value.state_directory.startsWith("/") ||
    !value.state_directory.endsWith(`/${value.state_ref}`) ||
    !integer(value.st_dev) ||
    !integer(value.st_ino) ||
    !digest(value.profile_sha256) ||
    value.profile_sha256 !== confirmedProfileSha256 ||
    value.authority_scope !== "LOCAL_BASELINE_CALLBACK_ONLY" ||
    value.network_io_performed !== false
  ) throw new Error("Invalid LIVE preflight response.");
  return value as LivePrepared;
}

function validBudget(value: unknown, gateSha256: unknown): boolean {
  if (!record(value) || !exact(value, [
    "schema_version", "kind", "gate_sha256", "approved_total_requests",
    "spent", "remaining", "spends", "fenced",
  ])) return false;
  if (
    value.schema_version !== 1 ||
    value.kind !== "LIVE_BUDGET_SETTLEMENT" ||
    value.gate_sha256 !== gateSha256 ||
    !integer(value.approved_total_requests) ||
    value.approved_total_requests < 1 ||
    !integer(value.spent) ||
    !integer(value.remaining) ||
    value.spent + value.remaining !== value.approved_total_requests ||
    value.fenced !== false ||
    !record(value.spends)
  ) return false;
  const allowed = new Set(["BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY"]);
  const spendKeys = Object.keys(value.spends);
  const spends = Object.values(value.spends);
  if (
    spendKeys.length !== 1 ||
    spendKeys[0] !== "BASELINE" ||
    !spendKeys.every((key) => allowed.has(key)) ||
    !spends.every(integer) ||
    spends.reduce<number>((sum, item) => sum + (item as number), 0) !== value.spent
  ) return false;
  return true;
}

function validGate(value: unknown, profileSha256: unknown, gateSha256: unknown): boolean {
  if (!record(value) || !exact(value, [
    "schema_version", "status", "gate_sha256", "decision_ref", "decided_unix_ms",
    "profile_sha256", "site", "owned_target", "stage_order", "approved_total_requests",
    "network_io_performed", "site_verified", "execution_decided_by_operator",
    "gate_can_mint_verdict",
  ])) return false;
  if (!record(value.site) || !exact(value.site, [
    "site_id", "dut_id", "sink_id", "isolation_ref",
  ])) return false;
  return (
    value.schema_version === 1 &&
    value.status === "LIVE_GATE_ACCEPTED" &&
    value.gate_sha256 === gateSha256 &&
    value.profile_sha256 === profileSha256 &&
    typeof value.decision_ref === "string" && !!value.decision_ref &&
    integer(value.decided_unix_ms) &&
    Object.values(value.site).every((item) => typeof item === "string" && !!item) &&
    typeof value.owned_target === "string" && !!value.owned_target &&
    Array.isArray(value.stage_order) &&
    JSON.stringify(value.stage_order) === JSON.stringify(["BASELINE", "TEST_LOAD", "MONITOR", "RECOVERY"]) &&
    integer(value.approved_total_requests) && value.approved_total_requests >= 1 &&
    value.network_io_performed === false &&
    value.site_verified === false &&
    value.execution_decided_by_operator === true &&
    value.gate_can_mint_verdict === false
  );
}

function validStage(
  stage: unknown,
  index: number,
  baselineOutcome: string,
  expectedGate: unknown,
): boolean {
  if (!record(stage)) return false;
  const order = ["SENSOR_PREP", "BASELINE", "TEST_LOAD", "COLLECTION", "VERDICT", "REPORT"];
  const base = ["schema_version", "leaf", "stage", "outcome", "record_sha256"];
  if (
    stage.schema_version !== 2 ||
    stage.stage !== order[index] ||
    typeof stage.outcome !== "string" ||
    !stage.outcome ||
    stage.leaf !== `live-stage-${order[index].toLowerCase()}.json` ||
    !digest(stage.record_sha256)
  ) return false;
  const failed = baselineOutcome !== "BASELINE_SUCCEEDED";
  if (index === 0)
    return exact(stage, [...base, "instrument_sha256", "gate_sha256"]) &&
      ((stage.outcome === "INSTRUMENT_NOT_ACCEPTED" && stage.instrument_sha256 === null) ||
        (stage.outcome === "INSTRUMENT_ACCEPTED" && digest(stage.instrument_sha256))) &&
      stage.gate_sha256 === expectedGate;
  if (index === 1)
    return exact(stage, [
      ...base,
      "attempts_executed",
      "measurement_source",
      "baseline_result_sha256",
      "spent",
      "remaining",
    ]) &&
      stage.outcome === baselineOutcome &&
      integer(stage.attempts_executed) && stage.attempts_executed >= 0 &&
      ["ACTUAL_RESPONSE_BYTES", "NO_RESPONSE_OBSERVED"].includes(stage.measurement_source as string) &&
      digest(stage.baseline_result_sha256) &&
      integer(stage.spent) &&
      integer(stage.remaining);
  if (failed) {
    if (index === 2)
      return exact(stage, [...base, "load_generated", "reason"]) &&
        stage.outcome === "ZERO_FOLLOW_ON_LOAD" && stage.load_generated === 0 &&
        stage.reason === "BASELINE_NOT_SUCCEEDED";
    return index >= 3 && exact(stage, [...base, "load_generated"]) &&
      stage.outcome === "NOT_EXECUTED" && stage.load_generated === 0;
  }
  if (index === 2) {
    if (stage.outcome === "INSTRUMENT_NOT_ACCEPTED")
      return exact(stage, [...base, "load_generated"]) && stage.load_generated === 0;
    return stage.outcome === "TRANSMITTER_NOT_IMPLEMENTED" &&
      exact(stage, [...base, "load_generated", "instrument_sha256"]) &&
      stage.load_generated === 0 && digest(stage.instrument_sha256);
  }
  if (index === 3)
    return exact(stage, [...base, "coverage", "captured_records"]) &&
      stage.outcome === "NO_INGRESS_RECORDS" && stage.coverage === "NOT_INGESTED" &&
      stage.captured_records === 0;
  if (index === 4)
    return exact(stage, [
      ...base,
      "issues",
      "criterion_admissible",
      "missing_evidence",
      "defense_verdict",
      "verdict_authority",
    ]) &&
      stage.outcome === "UNKNOWN" &&
      Array.isArray(stage.issues) &&
      JSON.stringify(stage.issues) === JSON.stringify(
        stage.criterion_admissible
          ? ["CAPTURE_COVERAGE_UNKNOWN", "NO_INGRESS_RECORDS"]
          : ["UNSUPPORTED_SCENARIO", "CAPTURE_COVERAGE_UNKNOWN", "NO_INGRESS_RECORDS"],
      ) &&
      typeof stage.criterion_admissible === "boolean" &&
      Array.isArray(stage.missing_evidence) &&
      stage.missing_evidence.every((item) => typeof item === "string") &&
      stage.criterion_admissible === (stage.missing_evidence.length === 0) &&
      stage.defense_verdict === null &&
      stage.verdict_authority === "OPERATOR_APPROVAL_REQUIRED";
  return exact(stage, [...base, "report_sha256"]) &&
    stage.outcome === "REPORTED" && digest(stage.report_sha256);
}

function parseResult(
  value: unknown,
  request: object,
  expectedInstrument: string | null,
): LiveResult {
  if (!record(value) || !record(request))
    throw new Error("Invalid LIVE execution response.");
  const common = [
    "status", "session", "schema_version", "kind", "stages", "test_load_generated",
    "defense_verdict", "verdict_authority", "budget", "baseline_outcome",
  ];
  const failedKeys = [...common, "gate"];
  const successKeys = [
    ...common,
    "gate_sha256",
    "decision_ref",
    "profile_sha256",
    "authority_sha256",
  ];
  const successShape = exact(value, successKeys);
  const failedShape = exact(value, failedKeys);
  const session = value.session;
  const stages = value.stages;
  const expectedProfile = request.confirmed_profile_sha256;
  const expectedGate = request.confirmed_gate_sha256;
  const expectedAuthority = request.confirmed_authority_sha256;
  const stageOrder = ["SENSOR_PREP", "BASELINE", "TEST_LOAD", "COLLECTION", "VERDICT", "REPORT"];
  const outcomes = new Set([
    "BASELINE_SUCCEEDED",
    "BASELINE_HEADER_LIMIT",
    "BASELINE_BODY_LIMIT",
    "BASELINE_UNSUPPORTED_TRANSFER",
    "BASELINE_REDIRECT_NOT_ACCEPTABLE",
    "BASELINE_TLS_VERIFICATION_FAILED",
    "BASELINE_CA_UNAVAILABLE",
    "BASELINE_SOURCE_BIND_FAILED",
    "BASELINE_TRANSPORT_FAILED",
    "BASELINE_STATUS_MISMATCH",
    "BASELINE_BODY_DIGEST_MISMATCH",
    "EXPIRED",
    "CANCELLED",
    "SESSION_CLOSED",
  ]);
  const baselineSucceeded = value.baseline_outcome === "BASELINE_SUCCEEDED";
  const terminalState = {
    EXPIRED: "EXPIRED",
    CANCELLED: "CANCELLED",
    SESSION_CLOSED: "FAILED",
  }[value.baseline_outcome as string];
  if (
    (baselineSucceeded ? !successShape : !failedShape) ||
    value.status !== "EXECUTED" ||
    value.schema_version !== 1 ||
    value.kind !== "LIVE_VERTICAL_RESULT" ||
    !record(session) ||
    !exact(session, [
      "schema_version", "profile_sha256", "authority_sha256", "state",
      "attempts_admitted", "callbacks_started", "attempts_completed", "active",
      "stop_requested", "retired", "cleanup_uncertain", "code",
    ]) ||
    session.schema_version !== 2 ||
    session.profile_sha256 !== expectedProfile ||
    session.authority_sha256 !== expectedAuthority ||

    !integer(session.attempts_admitted) ||
    !integer(session.callbacks_started) ||
    !integer(session.attempts_completed) ||
    session.callbacks_started > session.attempts_admitted ||
    session.attempts_completed > session.callbacks_started ||
    session.active !== false ||
    typeof session.stop_requested !== "boolean" ||

    session.retired !== true ||
    session.cleanup_uncertain !== false ||
    !outcomes.has(value.baseline_outcome as string) ||
    value.test_load_generated !== 0 ||
    value.defense_verdict !== null ||
    value.verdict_authority !== "OPERATOR_APPROVAL_REQUIRED" ||
    !validBudget(value.budget, expectedGate) ||
    !Array.isArray(stages) ||
    stages.length !== stageOrder.length ||
    !stages.every((stage, index) => validStage(
      stage,
      index,
      value.baseline_outcome as string,
      expectedGate,
    )) ||
    !record(stages[1]) ||
    stages[1].outcome !== value.baseline_outcome
  ) throw new Error("Invalid LIVE execution response.");
  const ordinarySettlement = terminalState === undefined && session.code === null &&
    ["COMPLETED", "INCOMPLETE"].includes(session.state as string);
  const terminalSettlement = session.code === value.baseline_outcome &&
    session.state === terminalState;
  if (!ordinarySettlement && !terminalSettlement)
    throw new Error("Invalid LIVE execution response.");
  const budget = value.budget as Record<string, unknown>;
  const baseline = stages[1] as Record<string, unknown>;
  const sensor = stages[0] as Record<string, unknown>;
  const load = stages[2] as Record<string, unknown>;
  const verdict = stages[4] as Record<string, unknown>;
  const instrumentAccepted = sensor.outcome === "INSTRUMENT_ACCEPTED";
  const terminalOutcome = terminalState !== undefined;
  if (
    baseline.spent !== budget.spent ||
    baseline.remaining !== budget.remaining ||
    baseline.attempts_executed !== budget.spent ||
    baseline.attempts_executed !== session.attempts_admitted ||
    (!terminalOutcome && (
      baseline.attempts_executed !== session.callbacks_started ||
      baseline.attempts_executed !== session.attempts_completed
    )) ||
    (baselineSucceeded && instrumentAccepted && (
      load.outcome !== "TRANSMITTER_NOT_IMPLEMENTED" ||
      load.instrument_sha256 !== sensor.instrument_sha256
    )) ||
    (baselineSucceeded && !instrumentAccepted && load.outcome !== "INSTRUMENT_NOT_ACCEPTED") ||
    (baselineSucceeded && (
      !Array.isArray(verdict.missing_evidence) ||
      JSON.stringify(verdict.missing_evidence) !== JSON.stringify(
        [...new Set(verdict.missing_evidence as string[])].sort(),
      )
    )) ||
    !record(request.gate) ||
    !integer(request.gate.approved_total_requests) ||
    request.gate.approved_total_requests !== budget.approved_total_requests ||
    typeof request.gate.decision_ref !== "string" ||
    !request.gate.decision_ref
  ) throw new Error("Invalid LIVE execution response.");
  if (terminalOutcome && !(
    baseline.attempts_executed >= session.callbacks_started &&
    session.callbacks_started >= session.attempts_completed &&
    session.attempts_completed >= 0
  )) throw new Error("Invalid LIVE execution response.");
  const acceptance = request.instrument_acceptance;
  if (acceptance === null || acceptance === undefined) {
    if (instrumentAccepted) throw new Error("Invalid LIVE execution response.");
  } else {
    if (!record(acceptance) || acceptance.kind !== "INSTRUMENT_ACCEPTANCE" ||
        !instrumentAccepted || typeof acceptance.instrument_ref !== "string" ||
        sensor.instrument_sha256 !== expectedInstrument)
      throw new Error("Invalid LIVE execution response.");
  }
  if (
    baselineSucceeded &&
    record(request.policy) &&
    Array.isArray(request.policy.evidence_requirements)
  ) {
    const expectedMissing = (request.policy.evidence_requirements as unknown[])
      .filter((item): item is string => typeof item === "string" && item !== "service_probe")
      .sort();
    if (JSON.stringify(verdict.missing_evidence) !== JSON.stringify(expectedMissing))
      throw new Error("Invalid LIVE execution response.");
    const expectedIssues = [
      ...(verdict.criterion_admissible === false ? ["UNSUPPORTED_SCENARIO"] : []),
      "CAPTURE_COVERAGE_UNKNOWN",
      "NO_INGRESS_RECORDS",
    ];
    if (JSON.stringify(verdict.issues) !== JSON.stringify(expectedIssues))
      throw new Error("Invalid LIVE execution response.");
  }
  if (
    successShape &&
    (value.profile_sha256 !== expectedProfile ||
      value.gate_sha256 !== expectedGate ||
      value.authority_sha256 !== expectedAuthority ||
      typeof value.decision_ref !== "string" ||
      value.decision_ref !== request.gate.decision_ref)
  ) throw new Error("Invalid LIVE execution response.");
  if (failedShape) {
    if (
      !validGate(value.gate, expectedProfile, expectedGate) ||
      !record(value.gate) ||
      value.gate.decision_ref !== request.gate.decision_ref ||
      value.gate.approved_total_requests !== budget.approved_total_requests
    )
      throw new Error("Invalid LIVE execution response.");
  }
  return value as LiveResult;
}

async function post(path: string, body: unknown, method = "POST"): Promise<unknown> {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    redirect: "error",
    credentials: "same-origin",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const value: unknown = await response.json();
  if (!response.ok) {
    const message =
      record(value) && typeof value.code === "string"
        ? value.code
        : "LIVE_REQUEST_FAILED";
    throw new Error(message);
  }
  return value;
}

export const liveAPI = {
  preflight: async (profile: object, confirmedProfileSha256: string) =>
    parsePrepared(
      await post("/api/v1/live/preflight", {
        profile,
        confirmed_profile_sha256: confirmedProfileSha256,
      }),
      confirmedProfileSha256,
    ),
  execute: async (body: object) => {
    const acceptance = record(body) ? body.instrument_acceptance : null;
    const expectedInstrument = acceptance === null || acceptance === undefined
      ? null
      : await canonicalDigest(acceptance);
    return parseResult(await post("/api/v1/runs", body), body, expectedInstrument);
  },
  discard: async (prepared: LivePrepared) => {
    const value = await post(
      `/api/v1/live/preflight/${encodeURIComponent(prepared.state_ref)}`,
      {
        state_ref: prepared.state_ref,
        st_dev: prepared.st_dev,
        st_ino: prepared.st_ino,
      },
      "DELETE",
    );
    if (
      !record(value) ||
      !exact(value, ["status", "state_ref"]) ||
      value.status !== "DISCARDED" ||
      value.state_ref !== prepared.state_ref
    ) throw new Error("Invalid LIVE discard response.");
  },
};
