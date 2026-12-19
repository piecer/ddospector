import { digest as canonicalDigest } from "../scenarios/json";
import type { OperatorConfirmation, OperatorValidation } from "../../lib/contracts";
import { parseOperatorConfirmation, parseOperatorValidation } from "../../lib/operator-wire";
import { LIVE_EXECUTION_REFUSALS, LIVE_RETIREMENT_REFUSALS } from "../../lib/effect-refusals";
import { encodeOperatorIdentity } from "../../lib/operator-identity";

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
  test_load_generated: number;
  defense_verdict: null | "SERVICE_PROBE_SATISFIED";
  verdict_authority: "OPERATOR_APPROVAL_REQUIRED" | "DETERMINISTIC_RULE_ENGINE";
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

function policySupported(value: unknown): boolean {
  if (!record(value)) return false;
  const requirements = value.evidence_requirements;
  if (!Array.isArray(requirements)) return false;
  const base = value.profile_id === "tcpreplay-policy" && value.ip_version === 4 &&
    value.protocol === "TCP";
  const allow = base && value.expected_action === "ALLOW" &&
    value.delivery_expectation === "ALLOW" && value.detection_required === false &&
    value.maximum_delivery_pct === 100;
  const block = base && value.expected_action === "BLOCK" &&
    value.delivery_expectation === "BLOCK" && value.detection_required === false &&
    value.minimum_delivery_pct === 0 && value.maximum_delivery_pct === 0 &&
    !requirements.includes("dut_events");
  const detection = value.detection_required === true && requirements.includes("dut_events");
  return allow || block || detection;
}

function deterministicPolicySupported(value: unknown): boolean {
  if (!record(value) || !Array.isArray(value.evidence_requirements)) return false;
  return value.profile_id === "tcpreplay-policy" &&
    value.ip_version === 4 &&
    value.protocol === "TCP" &&
    value.expected_action === "ALLOW" &&
    value.delivery_expectation === "ALLOW" &&
    value.detection_required === false &&
    value.maximum_delivery_pct === 100 &&
    value.evidence_requirements.length === 1 &&
    value.evidence_requirements[0] === "service_probe";
}

function validTestLoadPlan(value: unknown): value is Record<string, unknown> {
  return record(value) && exact(value, [
    "schema_version", "kind", "requests", "interval_ms",
  ]) &&
    value.schema_version === 1 &&
    value.kind === "TEST_LOAD_PLAN" &&
    integer(value.requests) && value.requests >= 1 && value.requests <= 2 &&
    integer(value.interval_ms) && value.interval_ms >= 1000 && value.interval_ms <= 5000;
}

function validVerdictPlan(value: unknown): boolean {
  return record(value) && exact(value, [
    "schema_version", "kind", "enabled", "scope",
  ]) &&
    value.schema_version === 1 &&
    value.kind === "DETERMINISTIC_VERDICT_PLAN" &&
    value.enabled === true &&
    value.scope === "SERVICE_PROBE_ONLY";
}

function validSite(value: unknown): value is Record<string, unknown> {
  return record(value) && exact(value, ["site_id", "dut_id", "sink_id", "isolation_ref"]) &&
    Object.values(value).every((item) => typeof item === "string" && item.length > 0);
}

function validReviewBudget(value: unknown): value is Record<string, unknown> {
  return record(value) && exact(value, [
    "max_attempts", "min_interval_ms", "concurrency", "request_timeout_ms",
    "overall_timeout_ms", "retries",
  ]) && Object.values(value).every(integer);
}

function validReviewRequest(value: unknown): value is Record<string, unknown> {
  if (!record(value) || !exact(value, [
    "state_ref", "profile", "gate", "authority", "site_binding", "policy",
    "instrument_acceptance", "test_load_plan", "verdict_plan",
  ])) return false;
  const profile = value.profile;
  const gate = value.gate;
  const authority = value.authority;
  const instrument = value.instrument_acceptance;
  if (!record(profile) || !exact(profile, ["schema_version", "kind", "target", "source", "budget", "expected"]) ||
    !record(profile.target) || !exact(profile.target, [
      "connect_ipv4", "port", "scheme", "http_host", "path", "ca_file",
    ]) ||
    !record(profile.source) || !exact(profile.source, ["bind_ipv4", "interface"]) ||
    !validReviewBudget(profile.budget) ||
    !record(profile.expected) || !exact(profile.expected, ["http_status", "body_sha256"]) ||
    typeof value.state_ref !== "string" || !value.state_ref ||
    typeof profile.target.connect_ipv4 !== "string" || !integer(profile.target.port) ||
    typeof profile.target.scheme !== "string" || typeof profile.target.http_host !== "string" ||
    typeof profile.target.path !== "string" ||
    !(profile.target.ca_file === null || typeof profile.target.ca_file === "string") ||
    !(profile.source.bind_ipv4 === null || typeof profile.source.bind_ipv4 === "string") ||
    !(profile.source.interface === null || typeof profile.source.interface === "string") ||
    !integer(profile.expected.http_status) ||
    !(profile.expected.body_sha256 === null || digest(profile.expected.body_sha256)) ||
    !validSite(value.site_binding)) return false;
  if (!record(gate) || !exact(gate, [
    "schema_version", "kind", "m3_accepted", "m5_passed", "decision_ref",
    "decided_unix_ms", "site", "owned_targets", "approved_total_requests", "stage_order",
  ]) || !validSite(gate.site) || gate.m3_accepted !== true ||
    !Array.isArray(gate.m5_passed) || !gate.m5_passed.every((item) => typeof item === "string") ||
    typeof gate.decision_ref !== "string" || !integer(gate.decided_unix_ms) ||
    !Array.isArray(gate.owned_targets) || !gate.owned_targets.every((item) => typeof item === "string") ||
    !integer(gate.approved_total_requests) ||
    !Array.isArray(gate.stage_order) || !gate.stage_order.every((item) => typeof item === "string")) return false;
  if (!record(authority) || !exact(authority, [
    "schema_version", "scope", "profile_sha256", "site", "owner",
    "not_before_unix_ms", "expires_unix_ms", "budget",
  ]) || !digest(authority.profile_sha256) || !validSite(authority.site) ||
    !record(authority.owner) || !exact(authority.owner, ["state_directory", "st_dev", "st_ino"]) ||
    typeof authority.owner.state_directory !== "string" ||
    !integer(authority.owner.st_dev) || !integer(authority.owner.st_ino) ||
    !integer(authority.not_before_unix_ms) || !integer(authority.expires_unix_ms) ||
    !validReviewBudget(authority.budget) || !policySupported(value.policy)) return false;
  if (instrument !== null && (!record(instrument) || !exact(instrument, [
    "schema_version", "kind", "site", "instrument_ref", "accepted_by",
    "accepted_unix_ms", "test_load_allowed",
  ]) || !validSite(instrument.site) || typeof instrument.instrument_ref !== "string" ||
    typeof instrument.accepted_by !== "string" || !integer(instrument.accepted_unix_ms) ||
    instrument.test_load_allowed !== true)) return false;
  return (value.test_load_plan === null || validTestLoadPlan(value.test_load_plan)) &&
    (value.verdict_plan === null || validVerdictPlan(value.verdict_plan));
}

function parsePrepared(value: unknown, expectedProfile: string): LivePrepared {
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
    value.profile_sha256 !== expectedProfile ||
    !value.state_ref.endsWith(`-${value.profile_sha256}`) ||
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
    ![1, 2].includes(spendKeys.length) ||
    spendKeys[0] !== "BASELINE" ||
    (spendKeys.length === 2 && spendKeys[1] !== "TEST_LOAD") ||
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
    if (stage.outcome === "TEST_LOAD_NOT_REQUESTED")
      return exact(stage, [...base, "load_generated", "instrument_sha256"]) &&
        stage.load_generated === 0 && digest(stage.instrument_sha256);
    if ([
      "TEST_LOAD_COMPLETED", "TEST_LOAD_FAILED", "TEST_LOAD_WINDOW_EXHAUSTED",
      "EXPIRED", "CANCELLED", "SESSION_CLOSED",
    ].includes(
      stage.outcome as string,
    )) return exact(stage, [
      ...base, "load_generated", "successful_requests", "instrument_sha256",
      "test_load_result_sha256", "spent", "remaining",
    ]) &&
      integer(stage.load_generated) && stage.load_generated <= 2 &&
      integer(stage.successful_requests) && stage.successful_requests <= stage.load_generated &&
      digest(stage.instrument_sha256) && digest(stage.test_load_result_sha256) &&
      integer(stage.spent) && integer(stage.remaining);
    return false;
  }
  if (index === 3)
    return exact(stage, [...base, "coverage", "captured_records"]) && (
      stage.outcome === "NO_INGRESS_RECORDS" && stage.coverage === "NOT_INGESTED" &&
      stage.captured_records === 0 ||
      stage.outcome === "SERVICE_PROBE_COLLECTED" &&
      ["SERVICE_PROBE_COMPLETE", "SERVICE_PROBE_PARTIAL"].includes(stage.coverage as string) &&
      integer(stage.captured_records) && stage.captured_records >= 1 && stage.captured_records <= 2
    );
  if (index === 4)
    return exact(stage, [
      ...base,
      "issues",
      "criterion_admissible",
      "missing_evidence",
      "defense_verdict",
      "verdict_authority",
    ]) &&
      ["UNKNOWN", "SATISFIED", "VIOLATED"].includes(stage.outcome as string) &&
      Array.isArray(stage.issues) &&
      stage.issues.every((item) => typeof item === "string") &&
      typeof stage.criterion_admissible === "boolean" &&
      Array.isArray(stage.missing_evidence) &&
      stage.missing_evidence.every((item) => typeof item === "string") &&
      stage.criterion_admissible === (stage.missing_evidence.length === 0) &&
      [null, "SERVICE_PROBE_SATISFIED"].includes(
        stage.defense_verdict as null | string,
      ) &&
      ["OPERATOR_APPROVAL_REQUIRED", "DETERMINISTIC_RULE_ENGINE"].includes(
        stage.verdict_authority as string,
      );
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
  const baselineTerminal = {
    EXPIRED: "EXPIRED",
    CANCELLED: "CANCELLED",
    SESSION_CLOSED: "FAILED",
  }[value.baseline_outcome as string];
  const loadCandidate = Array.isArray(stages) ? stages[2] : undefined;
  const loadOutcome = record(loadCandidate) ? loadCandidate.outcome : undefined;
  const loadTerminal = {
    EXPIRED: "EXPIRED",
    CANCELLED: "CANCELLED",
    SESSION_CLOSED: "FAILED",
  }[loadOutcome as string];
  const terminalState = baselineTerminal ?? loadTerminal;
  const terminalCode = baselineTerminal === undefined ? loadOutcome : value.baseline_outcome;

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
    !integer(value.test_load_generated) || value.test_load_generated > 2 ||
    ![null, "SERVICE_PROBE_SATISFIED"].includes(
      value.defense_verdict as null | string,
    ) ||
    !["OPERATOR_APPROVAL_REQUIRED", "DETERMINISTIC_RULE_ENGINE"].includes(
      value.verdict_authority as string,
    ) ||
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
  const terminalSettlement = session.code === terminalCode &&
    session.state === terminalState;
  if (!ordinarySettlement && !terminalSettlement)
    throw new Error("Invalid LIVE execution response.");
  const budget = value.budget as Record<string, unknown>;
  const baseline = stages[1] as Record<string, unknown>;
  const sensor = stages[0] as Record<string, unknown>;
  const load = stages[2] as Record<string, unknown>;
  const collection = stages[3] as Record<string, unknown>;
  const verdict = stages[4] as Record<string, unknown>;
  const instrumentAccepted = sensor.outcome === "INSTRUMENT_ACCEPTED";
  const terminalOutcome = terminalState !== undefined;
  const spends = record(budget.spends) ? budget.spends : {};
  const baselineSpend = spends.BASELINE;
  const approvedTotal = budget.approved_total_requests as number;
  const totalSpent = budget.spent as number;
  const requestedTestLoadPlan = request.test_load_plan;
  const requestedVerdictPlan = request.verdict_plan;
  const testLoadRequested = validTestLoadPlan(requestedTestLoadPlan);
  const deterministicRequested = validVerdictPlan(requestedVerdictPlan);
  if (
    (requestedTestLoadPlan !== null && requestedTestLoadPlan !== undefined && !testLoadRequested) ||
    (requestedVerdictPlan !== null && requestedVerdictPlan !== undefined && !deterministicRequested) ||
    (deterministicRequested && (
      !testLoadRequested || !deterministicPolicySupported(request.policy)
    ))
  ) throw new Error("Invalid LIVE execution response.");
  const plannedLoad = testLoadRequested ? requestedTestLoadPlan.requests as number : 0;
  const loadSpend = spends.TEST_LOAD === undefined ? 0 : spends.TEST_LOAD;
  const loadResultOutcomes = new Set([
    "TEST_LOAD_COMPLETED", "TEST_LOAD_FAILED", "TEST_LOAD_WINDOW_EXHAUSTED",
    "EXPIRED", "CANCELLED", "SESSION_CLOSED",
  ]);
  if (
    !integer(baselineSpend) ||
    baseline.spent !== baselineSpend ||
    baseline.remaining !== approvedTotal - baselineSpend ||
    baseline.attempts_executed !== baselineSpend ||
    (!terminalOutcome && session.attempts_admitted !== totalSpent) ||
    (!terminalOutcome && (
      totalSpent !== session.callbacks_started ||
      totalSpent !== session.attempts_completed
    )) ||
    !integer(loadSpend) ||
    load.load_generated !== loadSpend ||
    load.spent !== undefined && load.spent !== totalSpent ||
    load.remaining !== undefined && load.remaining !== budget.remaining ||
    (load.outcome === "TEST_LOAD_COMPLETED" && load.load_generated !== plannedLoad) ||
    (loadResultOutcomes.has(load.outcome as string) && load.load_generated > plannedLoad) ||
    (!testLoadRequested && (
      loadResultOutcomes.has(load.outcome as string) ||
      loadSpend !== 0 ||
      load.load_generated !== 0 ||
      value.test_load_generated !== 0
    )) ||
    (baselineSucceeded && instrumentAccepted && load.instrument_sha256 !== sensor.instrument_sha256) ||
    (baselineSucceeded && !instrumentAccepted && load.outcome !== "INSTRUMENT_NOT_ACCEPTED") ||
    (baselineSucceeded && load.load_generated !== value.test_load_generated) ||
    (baselineSucceeded && verdict.defense_verdict !== value.defense_verdict) ||
    (baselineSucceeded && verdict.verdict_authority !== value.verdict_authority) ||
    loadSpend !== value.test_load_generated ||
    (load.outcome === "TEST_LOAD_COMPLETED" &&
      load.successful_requests !== load.load_generated) ||
    (baselineSucceeded && collection.captured_records !== load.load_generated) ||
    (baselineSucceeded && loadResultOutcomes.has(load.outcome as string) &&
      collection.coverage !== (
        load.load_generated === plannedLoad
          ? "SERVICE_PROBE_COMPLETE"
          : load.load_generated > 0
            ? "SERVICE_PROBE_PARTIAL"
            : "NOT_INGESTED"
      )) ||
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
  if (terminalOutcome && session.callbacks_started !== totalSpent)
    throw new Error("Invalid LIVE execution response.");
  const deterministicExpected = deterministicRequested &&
    load.outcome === "TEST_LOAD_COMPLETED" &&
    value.test_load_generated === plannedLoad &&
    collection.coverage === "SERVICE_PROBE_COMPLETE";
  if (
    baselineSucceeded && (deterministicExpected
      ? value.verdict_authority !== "DETERMINISTIC_RULE_ENGINE" ||
        value.defense_verdict !== "SERVICE_PROBE_SATISFIED" ||
        verdict.outcome !== "SATISFIED" ||
        verdict.verdict_authority !== "DETERMINISTIC_RULE_ENGINE" ||
        verdict.defense_verdict !== value.defense_verdict ||
        collection.captured_records !== value.test_load_generated
      : value.verdict_authority !== "OPERATOR_APPROVAL_REQUIRED" ||
        value.defense_verdict !== null ||
        verdict.outcome !== "UNKNOWN" ||
        verdict.verdict_authority !== "OPERATOR_APPROVAL_REQUIRED" ||
        verdict.defense_verdict !== null) ||
    !baselineSucceeded && (
      value.verdict_authority !== "OPERATOR_APPROVAL_REQUIRED" ||
      value.defense_verdict !== null
    )
  ) throw new Error("Invalid LIVE execution response.");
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
      .filter((item): item is string => typeof item === "string" && !(
        item === "service_probe" && collection.outcome === "SERVICE_PROBE_COLLECTED"
      ))
      .sort();
    if (JSON.stringify(verdict.missing_evidence) !== JSON.stringify(expectedMissing))
      throw new Error("Invalid LIVE execution response.");
    if (value.verdict_authority === "DETERMINISTIC_RULE_ENGINE") {
      if (
        JSON.stringify(verdict.issues) !== "[]" ||
        verdict.criterion_admissible !== true ||
        JSON.stringify(verdict.missing_evidence) !== "[]" ||
        !["SATISFIED", "VIOLATED"].includes(verdict.outcome as string)
      ) throw new Error("Invalid LIVE execution response.");
      if (
        (verdict.outcome === "SATISFIED" &&
          value.defense_verdict !== "SERVICE_PROBE_SATISFIED") ||
        (verdict.outcome === "VIOLATED" &&
          value.defense_verdict !== "SERVICE_PROBE_VIOLATED")
      ) throw new Error("Invalid LIVE execution response.");
    } else {
      const expectedIssues = [
        ...(!policySupported(request.policy) ? ["UNSUPPORTED_SCENARIO"] : []),
        "CAPTURE_COVERAGE_UNKNOWN",
        "NO_INGRESS_RECORDS",
      ];
      if (JSON.stringify(verdict.issues) !== JSON.stringify(expectedIssues))
        throw new Error("Invalid LIVE execution response.");
    }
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

async function postEffect<T>(
  path: string,
  body: unknown,
  parse: (value: unknown) => T,
): Promise<T> {
  const unknown = () => new Error("LIVE_EFFECT_UNKNOWN");
  let response: Response;
  try {
    response = await fetch(path, {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw unknown();
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw unknown();
  }
  if (!response.ok) {
    const code = record(value) && typeof value.code === "string"
      ? value.code
      : "LIVE_REQUEST_FAILED";
    if (LIVE_EXECUTION_REFUSALS.has(code)) throw new Error(code);
    throw unknown();
  }
  try {
    return parse(value);
  } catch {
    throw unknown();
  }
}

async function discardEffect(prepared: LivePrepared): Promise<void> {
  const uncertain = () => new Error("RETIREMENT_UNCERTAIN");
  let response: Response;
  try {
    response = await fetch(
      `/api/v1/live/preflight/${encodeURIComponent(prepared.state_ref)}`,
      {
        method: "DELETE",
        cache: "no-store",
        redirect: "error",
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({
          state_ref: prepared.state_ref,
          st_dev: prepared.st_dev,
          st_ino: prepared.st_ino,
        }),
      },
    );
  } catch {
    throw uncertain();
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw uncertain();
  }
  if (!response.ok) {
    const code = record(value) && typeof value.code === "string"
      ? value.code
      : "LIVE_REQUEST_FAILED";
    if (LIVE_RETIREMENT_REFUSALS.has(code)) throw new Error(code);
    throw uncertain();
  }
  if (
    !record(value) || !exact(value, ["status", "state_ref"]) ||
    value.status !== "DISCARDED" || value.state_ref !== prepared.state_ref
  ) throw uncertain();
}

async function parseLiveValidation(
  value: unknown,
  request: object,
  confirmedBy: string,
): Promise<OperatorValidation> {
  const parsed = parseOperatorValidation(value);
  if (parsed.kind !== "LIVE_EXECUTE" || !record(parsed.summary) ||
    !exact(parsed.summary, ["confirmed_by", "request", "request_plan"]) ||
    parsed.summary.confirmed_by !== confirmedBy ||
    !record(parsed.summary.request) || !record(parsed.summary.request_plan) ||
    !exact(parsed.summary.request_plan, [
      "baseline_attempts_reserved", "test_load_requests", "approved_total_requests",
      "deterministic_verdict",
    ]) ||
    !validReviewRequest(request) || !validReviewRequest(parsed.summary.request) ||
    !record(request.profile) || !record(request.profile.budget) || !record(request.gate) ||
    !integer(request.profile.budget.max_attempts) ||
    !integer(request.gate.approved_total_requests)
  ) throw new Error("Invalid LIVE validation response.");
  const loadPlan = request.test_load_plan;
  const loadRequests = loadPlan === null || loadPlan === undefined
    ? 0
    : record(loadPlan) && integer(loadPlan.requests) ? loadPlan.requests : null;
  if (loadRequests === null) throw new Error("Invalid LIVE validation response.");
  const baselineAttempts = Math.min(
    request.profile.budget.max_attempts - loadRequests,
    request.gate.approved_total_requests - loadRequests,
  );
  const plan = parsed.summary.request_plan;
  if (
    baselineAttempts < 1 ||
    plan.baseline_attempts_reserved !== baselineAttempts ||
    plan.test_load_requests !== loadRequests ||
    plan.approved_total_requests !== request.gate.approved_total_requests ||
    plan.deterministic_verdict !== (request.verdict_plan !== null && request.verdict_plan !== undefined) ||
    await canonicalDigest(parsed.summary.request) !== await canonicalDigest(request)
  ) throw new Error("Invalid LIVE validation response.");
  return parsed;
}

export const liveAPI = {
  preflight: async (profile: object) => {
    const expectedProfile = await canonicalDigest(profile);
    return parsePrepared(await post("/api/v1/live/preflight", { profile }), expectedProfile);
  },
  validate: async (body: object, confirmedBy: string): Promise<OperatorValidation> => {
    const response = await fetch("/api/v1/live/validate", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "X-DDoSpector-Confirmed-By": encodeOperatorIdentity(confirmedBy),
      },
      body: JSON.stringify(body),
    });
    const value: unknown = await response.json();
    if (!response.ok) throw new Error(
      record(value) && typeof value.code === "string" ? value.code : "LIVE_REQUEST_FAILED",
    );
    return parseLiveValidation(value, body, confirmedBy);
  },
  confirm: async (validationId: string, confirmedBy: string): Promise<OperatorConfirmation> =>
    parseOperatorConfirmation(await post(`/api/v1/operator-confirmations/${encodeURIComponent(validationId)}`, {
      confirmed: true,
      confirmed_by: confirmedBy,
    })),
  execute: async (body: object) => {
    if (!record(body) || !record(body.profile) || !record(body.gate) || !record(body.authority))
      throw new Error("Invalid LIVE execution request.");
    const context = {
      ...body,
      confirmed_profile_sha256: await canonicalDigest(body.profile),
      confirmed_gate_sha256: await canonicalDigest(body.gate),
      confirmed_authority_sha256: await canonicalDigest(body.authority),
    };
    const payload = { ...body };
    delete payload.confirmed_profile_sha256;
    delete payload.confirmed_gate_sha256;
    delete payload.confirmed_authority_sha256;
    const acceptance = record(body) ? body.instrument_acceptance : null;
    const expectedInstrument = acceptance === null || acceptance === undefined
      ? null
      : await canonicalDigest(acceptance);
    return postEffect(
      "/api/v1/runs",
      payload,
      (value) => parseResult(value, context, expectedInstrument),
    );
  },
  discard: discardEffect,
};
