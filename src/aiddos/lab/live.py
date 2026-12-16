"""M5 execution state machine over an admitted session; transport stays in baseline.

The machine can move stages and record what actually happened. It never creates an
instrument acceptance or operator confirmation. A confirmed plan may send at most two
sequential requests to the same owned target and may mint only the deterministic
service-probe verdict defined below; AI output is never verdict authority.
Every stage decision is one create-only durable record; a consumed stage is never
rewritten, and a second vertical against the same root is refused instead of repaired.
"""

import hashlib
import json
from contextlib import suppress
from time import time_ns

from aiddos.evidence import rules
from aiddos.lab import baseline, live_budget, live_gate, profile, session, test_load

MACHINE_STAGES = ("SENSOR_PREP", "BASELINE", "TEST_LOAD", "COLLECTION", "VERDICT", "REPORT")
POLICY_KEYS = {
    "profile_id", "ip_version", "protocol", "expected_action", "delivery_expectation",
    "detection_required", "minimum_delivery_pct", "maximum_delivery_pct",
    "evidence_requirements",
}
INSTRUMENT_KEYS = {
    "schema_version", "kind", "site", "instrument_ref", "accepted_by", "accepted_unix_ms",
    "test_load_allowed",
}
MAX_INSTRUMENT_BYTES = 4096
MAX_INSTRUMENT_AGE_MS = 3600000
TEST_LOAD_PLAN_KEYS = {"schema_version", "kind", "requests", "interval_ms"}
VERDICT_PLAN_KEYS = {"schema_version", "kind", "enabled", "scope"}

_CODES = frozenset({
    "LIVE_NOT_ADMITTED", "LIVE_NOT_AVAILABLE", "INVALID_GATE", "GATE_TOO_LARGE",
    "GATE_NOT_CONFIRMED", "GATE_CONFIRMATION_MISMATCH", "LIVE_GATE_INCOMPLETE",
    "LIVE_TARGET_NOT_OWNED", "LIVE_GATE_STALE", "GATE_BINDING_MISMATCH",
    "SITE_CONFIGURATION_REQUIRED", "INVALID_PROFILE", "PROFILE_TOO_LARGE",
    "PROFILE_BINDING_MISMATCH", "LIVE_ALREADY_ACTIVE", "LIVE_ALREADY_EXECUTED",
    "LIVE_BUDGET_REFUSED", "LIVE_BUDGET_EXHAUSTED", "LIVE_PERMIT_CONFLICT",
    "INSTRUMENT_ACCEPTANCE_INVALID", "INSTRUMENT_ACCEPTANCE_TOO_LARGE",
    "INSTRUMENT_ACCEPTANCE_MISMATCH", "INSTRUMENT_NOT_ACCEPTED",
    "TRANSMITTER_NOT_IMPLEMENTED", "ZERO_FOLLOW_ON_LOAD", "NO_INGRESS_RECORDS",
    "CAPTURE_COVERAGE_UNKNOWN", "VERDICT_NOT_AUTHORIZED", "POLICY_SHAPE_INVALID", "RECORD_IO_ERROR",
    "RETIREMENT_UNCERTAIN", "BUDGET_EXHAUSTED", "BUDGET_FENCED", "LIVE_NOT_CLAIMED",
    "PERMIT_CONFLICT",
    "INVALID_CHARGE", "INVALID_STAGE",
    "GATE_PATH_INVALID", "GATE_PATH_IO_ERROR", "PROFILE_PATH_INVALID", "PROFILE_PATH_IO_ERROR",
    "AUTHORITY_PATH_INVALID", "POLICY_PATH_INVALID", "SITE_BINDING_PATH_INVALID",
    "INSTRUMENT_PATH_INVALID", "AUTHORITY_PATH_IO_ERROR", "POLICY_PATH_IO_ERROR",
    "SITE_BINDING_PATH_IO_ERROR", "INSTRUMENT_PATH_IO_ERROR",
    "TEST_LOAD_PLAN_INVALID", "VERDICT_PLAN_INVALID", "TEST_LOAD_WINDOW_EXHAUSTED",
    "TEST_LOAD_FAILED",
    "EXPIRED", "CANCELLED", "SESSION_CLOSED",
})


class LiveError(Exception):
    """Closed, sanitized refusal; the raw document content is never carried out."""

    def __init__(self, code: str):
        self.code = code if type(code) is str and code in _CODES else "LIVE_NOT_AVAILABLE"
        super().__init__(self.code)

    def __str__(self):
        return self.code


def _canonical(value: dict) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def _digest(value: dict) -> str:
    return hashlib.sha256(_canonical(value)).hexdigest()


def validate_policy(value: dict) -> dict:
    if type(value) is not dict or set(value) != POLICY_KEYS:
        raise LiveError("POLICY_SHAPE_INVALID")
    if (
        type(value["profile_id"]) is not str
        or not 1 <= len(value["profile_id"]) <= 64
        or type(value["ip_version"]) is not int
        or value["ip_version"] not in {4, 6}
        or type(value["protocol"]) is not str
        or value["protocol"] not in {"TCP", "UDP"}
        or type(value["expected_action"]) is not str
        or value["expected_action"] not in {"ALLOW", "BLOCK"}
        or type(value["delivery_expectation"]) is not str
        or value["delivery_expectation"] not in {"ALLOW", "BLOCK"}
        or type(value["detection_required"]) is not bool
        or type(value["minimum_delivery_pct"]) is not int
        or type(value["maximum_delivery_pct"]) is not int
        or not 0 <= value["minimum_delivery_pct"] <= value["maximum_delivery_pct"] <= 100
        or value["expected_action"] != value["delivery_expectation"]
        or (value["delivery_expectation"] == "ALLOW"
            and value["maximum_delivery_pct"] != 100)
        or (value["delivery_expectation"] == "BLOCK"
            and value["minimum_delivery_pct"] != 0)
        or type(value["evidence_requirements"]) is not list
        or not all(type(name) is str for name in value["evidence_requirements"])
        or len(value["evidence_requirements"]) != len(set(value["evidence_requirements"]))
        or not set(value["evidence_requirements"]) <= rules.REQUIREMENTS
    ):
        raise LiveError("POLICY_SHAPE_INVALID")
    return value


def parse_instrument_acceptance(raw: bytes, *, accepted_gate: dict, now_ms=None) -> dict:
    """Read the operator's instrument acceptance; nothing here can create one."""
    if type(raw) is not bytes:
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    if len(raw) > MAX_INSTRUMENT_BYTES:
        raise LiveError("INSTRUMENT_ACCEPTANCE_TOO_LARGE")
    try:
        value = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeError, RecursionError):
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID") from None
    if type(value) is not dict or set(value) != INSTRUMENT_KEYS:
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    if (
        type(value["schema_version"]) is not int
        or value["schema_version"] != 1
        or value["kind"] != "INSTRUMENT_ACCEPTANCE"
    ):
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    if value["test_load_allowed"] is not True:
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    for token in (value["instrument_ref"], value["accepted_by"]):
        if type(token) is not str or not 1 <= len(token) <= 64:
            raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    decided = value["accepted_unix_ms"]
    if type(decided) is not int or decided < accepted_gate["decided_unix_ms"]:
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    if value["site"] != accepted_gate["site"]:
        raise LiveError("INSTRUMENT_ACCEPTANCE_MISMATCH")
    now = int(time_ns() // 1_000_000) if now_ms is None else now_ms
    if decided > now or now - decided > MAX_INSTRUMENT_AGE_MS:
        raise LiveError("INSTRUMENT_ACCEPTANCE_INVALID")
    return dict(schema_version=1, kind="INSTRUMENT_ACCEPTANCE", site=dict(value["site"]),
                instrument_ref=value["instrument_ref"], accepted_by=value["accepted_by"],
                accepted_unix_ms=decided, test_load_allowed=True,
                instrument_sha256=_digest(value))


def validate_test_load_plan(value, *, profile_budget: dict, approved_total: int) -> dict | None:
    if value is None:
        return None
    if type(value) is not dict or set(value) != TEST_LOAD_PLAN_KEYS:
        raise LiveError("TEST_LOAD_PLAN_INVALID")
    if (
        type(value["schema_version"]) is not int
        or value["schema_version"] != 1
        or value["kind"] != "TEST_LOAD_PLAN"
        or type(value["requests"]) is not int
        or not 1 <= value["requests"] <= test_load.MAX_REQUESTS
        or type(value["interval_ms"]) is not int
        or not 1000 <= value["interval_ms"] <= 5000
        or value["interval_ms"] < profile_budget["min_interval_ms"]
        or profile_budget["max_attempts"] < value["requests"] + 1
        or approved_total < value["requests"] + 1
    ):
        raise LiveError("TEST_LOAD_PLAN_INVALID")
    return dict(value)


def build_request_plan(*, profile_budget: dict, approved_total: int,
                       test_load_plan: dict | None) -> dict:
    load_plan = validate_test_load_plan(
        test_load_plan,
        profile_budget=profile_budget,
        approved_total=approved_total,
    )
    load_requests = 0 if load_plan is None else load_plan["requests"]
    baseline_attempts = min(
        profile_budget["max_attempts"] - load_requests,
        approved_total - load_requests,
    )
    if baseline_attempts <= 0:
        raise LiveError("BUDGET_EXHAUSTED")
    return {
        "test_load_plan": load_plan,
        "test_load_requests": load_requests,
        "baseline_attempts_reserved": baseline_attempts,
    }


def validate_verdict_plan(value) -> dict | None:
    if value is None:
        return None
    if type(value) is not dict or set(value) != VERDICT_PLAN_KEYS:
        raise LiveError("VERDICT_PLAN_INVALID")
    if (
        type(value["schema_version"]) is not int
        or value["schema_version"] != 1
        or value["kind"] != "DETERMINISTIC_VERDICT_PLAN"
        or value["enabled"] is not True
        or value["scope"] != "SERVICE_PROBE_ONLY"
    ):
        raise LiveError("VERDICT_PLAN_INVALID")
    return dict(value)


def validate_verdict_scope(verdict_plan, test_load_plan, policy) -> None:
    if verdict_plan is None:
        return
    if (
        test_load_plan is None
        or policy["profile_id"] != "tcpreplay-policy"
        or policy["ip_version"] != 4
        or policy["protocol"] != "TCP"
        or policy["expected_action"] != "ALLOW"
        or policy["delivery_expectation"] != "ALLOW"
        or policy["detection_required"] is not False
        or policy["evidence_requirements"] != ["service_probe"]
    ):
        raise LiveError("VERDICT_PLAN_INVALID")


def _record_stage(owner: session.SessionOwner, stage: str, outcome: str, **fields) -> dict:
    leaf = f"live-stage-{stage.lower()}.json"
    if owner.leaf_exists(leaf):
        raise LiveError("LIVE_ALREADY_EXECUTED")
    record = dict(stage=stage, outcome=outcome, **fields)
    try:
        owner.record(leaf, "LIVE_STAGE_DECISION", **record)
    except session.SessionError as failure:
        raise LiveError(failure.code) from None
    result = dict(schema_version=2, leaf=leaf, stage=stage, outcome=outcome)
    result.update(fields)
    result["record_sha256"] = _digest(dict(
        schema_version=2, kind="LIVE_STAGE_DECISION",
        authority_sha256=owner.authority_sha256,
        profile_sha256=owner.profile_sha256, **record))
    return result


def run_vertical(owner: session.SessionOwner, *, raw_profile: bytes,
                gate_raw: bytes, confirmed_gate_sha256: str, site_binding: dict,
                policy: dict, instrument_acceptance: bytes | None = None,
                test_load_plan: dict | None = None, verdict_plan: dict | None = None,
                now_ms: int | None = None) -> dict:
    """Execute the machine for one admitted session root; the response decides BASELINE."""
    if not isinstance(owner, session.SessionOwner):
        raise LiveError("LIVE_NOT_ADMITTED")
    evaluation = profile.evaluate(raw_profile)
    if evaluation["status"] != "CONFIG_VALID_NO_NETWORK":
        raise LiveError(evaluation["code"])
    bound = hashlib.sha256(profile.canonical(json.loads(raw_profile))).hexdigest()
    if bound != owner.profile_sha256:
        raise LiveError("PROFILE_BINDING_MISMATCH")
    values = json.loads(raw_profile)
    target = values["target"]

    try:
        accepted = live_gate.evaluate(gate_raw, confirmed_gate_sha256=confirmed_gate_sha256,
                                      profile_sha256=owner.profile_sha256,
                                      site_binding=site_binding,
                                      target_ipv4=target["connect_ipv4"], now_ms=now_ms)
    except live_gate.GateError as failure:
        raise LiveError(failure.code) from None
    policy = validate_policy(policy)
    request_plan = build_request_plan(
        profile_budget=values["budget"],
        approved_total=accepted["approved_total_requests"],
        test_load_plan=test_load_plan,
    )
    load_plan = request_plan["test_load_plan"]
    verdict_plan = validate_verdict_plan(verdict_plan)
    validate_verdict_scope(verdict_plan, load_plan, policy)
    instrument = None
    if instrument_acceptance is not None:
        instrument = parse_instrument_acceptance(
            instrument_acceptance,
            accepted_gate=accepted,
            now_ms=now_ms,
        )
    if load_plan is not None and instrument is None:
        raise LiveError("INSTRUMENT_NOT_ACCEPTED")
    try:
        budget = live_budget.LiveBudget(owner, accepted).claim()
    except live_budget.BudgetError as failure:
        raise LiveError(failure.code) from None

    stages: list = []
    stages.append(_record_stage(
        owner, "SENSOR_PREP",
        "INSTRUMENT_ACCEPTED" if instrument is not None else "INSTRUMENT_NOT_ACCEPTED",
        instrument_sha256=None if instrument is None else instrument["instrument_sha256"],
        gate_sha256=accepted["gate_sha256"],
    ))

    reserve = request_plan["baseline_attempts_reserved"]
    try:
        budget.acquire("BASELINE")
    except live_budget.BudgetError as failure:
        raise LiveError(failure.code) from None
    try:
        result = baseline.execute(owner, attempts=reserve)
    except baseline.BaselineError as failure:
        with suppress(live_budget.BudgetError):
            budget.release("BASELINE")
        raise LiveError(failure.code) from None
    try:
        charge = budget.charge("BASELINE", result["attempts_executed"])
    except live_budget.BudgetError as failure:
        raise LiveError(failure.code) from None
    stages.append(_record_stage(
        owner, "BASELINE", result["outcome"],
        attempts_executed=result["attempts_executed"],
        measurement_source=result["measurement_source"],
        baseline_result_sha256=_digest(result),
        spent=charge["spent"], remaining=charge["remaining"],
    ))

    if result["outcome"] != "BASELINE_SUCCEEDED":
        # A failed or unverified baseline permits zero follow-on load.
        stages.append(_record_stage(owner, "TEST_LOAD", "ZERO_FOLLOW_ON_LOAD",
                                    load_generated=0, reason="BASELINE_NOT_SUCCEEDED"))
        for stage in ("COLLECTION", "VERDICT", "REPORT"):
            stages.append(_record_stage(owner, stage, "NOT_EXECUTED", load_generated=0))
        settlement = budget.settle()
        return dict(schema_version=1, kind="LIVE_VERTICAL_RESULT", gate=accepted,
                    stages=stages, test_load_generated=0, budget=settlement,
                    defense_verdict=None, verdict_authority="OPERATOR_APPROVAL_REQUIRED",
                    baseline_outcome=result["outcome"])

    load_result = None
    if instrument is None:
        # A refused stage takes no permit and spends nothing.
        stages.append(_record_stage(owner, "TEST_LOAD", "INSTRUMENT_NOT_ACCEPTED",
                                    load_generated=0))
    elif load_plan is None:
        stages.append(_record_stage(owner, "TEST_LOAD", "TEST_LOAD_NOT_REQUESTED",
                                    load_generated=0,
                                    instrument_sha256=instrument["instrument_sha256"]))
    else:
        try:
            budget.acquire("TEST_LOAD")
            load_result = test_load.execute(
                owner,
                requests=load_plan["requests"],
                interval_ms=load_plan["interval_ms"],
            )
            load_charge = budget.charge("TEST_LOAD", load_result["requests_executed"])
        except (live_budget.BudgetError, test_load.TestLoadError) as failure:
            raise LiveError(failure.code) from None
        stages.append(_record_stage(
            owner,
            "TEST_LOAD",
            load_result["outcome"],
            load_generated=load_result["requests_executed"],
            successful_requests=load_result["successful_requests"],
            instrument_sha256=instrument["instrument_sha256"],
            test_load_result_sha256=_digest(load_result),
            spent=load_charge["spent"],
            remaining=load_charge["remaining"],
        ))

    captures = {"ingress": {"packet_count": 0}, "egress": {"packet_count": 0}}
    requests_executed = 0 if load_result is None else load_result["requests_executed"]
    probe_observed = requests_executed > 0
    probe_complete = (
        load_result is not None
        and requests_executed == load_result["requests_planned"]
    )
    coverage = (
        "SERVICE_PROBE_COMPLETE" if probe_complete
        else "SERVICE_PROBE_PARTIAL" if probe_observed
        else "NOT_INGESTED"
    )
    observations = {name: None for name in policy["evidence_requirements"]}
    service_probe = None
    if probe_observed and load_result is not None:
        service_probe = _digest(load_result)
    observations["service_probe"] = service_probe
    stages.append(_record_stage(
        owner,
        "COLLECTION",
        "SERVICE_PROBE_COLLECTED" if probe_observed else "NO_INGRESS_RECORDS",
        coverage=coverage,
        captured_records=requests_executed,
    ))

    deterministic = (
        verdict_plan is not None
        and probe_complete
        and load_result is not None
        and load_result["outcome"] == "TEST_LOAD_COMPLETED"
    )
    if deterministic:
        issues = []
        outcome = "SATISFIED"
    else:
        issues, outcome = rules.evaluate(rules.rule_for(policy), policy, coverage, captures, None)
    gate = rules.defense_gate(policy, observations)
    defense_verdict = (
        "SERVICE_PROBE_SATISFIED" if deterministic and outcome == "SATISFIED"
        else "SERVICE_PROBE_VIOLATED" if deterministic else None
    )
    verdict_authority = (
        "DETERMINISTIC_RULE_ENGINE" if deterministic else gate["verdict_authority"]
    )
    stages.append(_record_stage(
        owner, "VERDICT", outcome, issues=issues, criterion_admissible=gate["admissible"],
        missing_evidence=gate["missing"], defense_verdict=defense_verdict,
        verdict_authority=verdict_authority))

    report = dict(schema_version=1, kind="LIVE_VERTICAL_RESULT",
                  gate_sha256=accepted["gate_sha256"], decision_ref=accepted["decision_ref"],
                  profile_sha256=owner.profile_sha256, authority_sha256=owner.authority_sha256,
                  stages=[dict(stage=s["stage"], outcome=s["outcome"]) for s in stages],
                  test_load_generated=(
                      0 if load_result is None else load_result["requests_executed"]
                  ),
                  defense_verdict=defense_verdict,
                  verdict_authority=verdict_authority,
                  budget=budget.settle())
    stages.append(_record_stage(owner, "REPORT", "REPORTED", report_sha256=_digest(report)))
    return dict(report, stages=stages, baseline_outcome=result["outcome"])


