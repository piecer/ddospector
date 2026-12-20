import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { beforeAll, expect, it } from "vitest";
import { parseDetail as parseRun } from "../runs/wire";
import { canonical, digest } from "../scenarios/json";
import { decodeDetail } from "./codec";
import type { Report } from "./types";
import { exportReport } from "./export";

// Use the real v1 report producer with policy variants, not invented response
// bytes. These are codec controls, not new Runs or captured database receipts.
const producer = `
import json
from pathlib import Path
from aiddos.evidence import report, validation
from aiddos.evidence.samples import make_sample

fixtures = Path('../tests/fixtures/evidence')
for sample in ('complete', 'unknown'):
    pair = make_sample(sample)
    registered = json.loads((fixtures / f'{sample}-registered.body').read_bytes())['evidence']
    source = json.loads((fixtures / f'{sample}-detail.body').read_bytes())['report']
    for action, delivery, detect in [('BLOCK', 'BLOCK', False), ('ALERT', 'ALLOW', True),
                                      ('BLOCK', 'BLOCK', True), ('ALLOW', 'ALLOW', True)]:
        policy = dict(source['policy'], expected_action=action, delivery_expectation=delivery,
                      detection_required=detect, detection_deadline_ms=100 if detect else None)
        if delivery == 'BLOCK':
            policy.update(minimum_delivery_pct=0, maximum_delivery_pct=0)
        if detect:
            policy['evidence_requirements'] = [*policy['evidence_requirements'], 'dut_events']
        row = report.build(registered, policy, source['created_at'], pair.ingress, pair.egress)
        print(validation.detail(registered, row).decode('utf-8'))
`;
const cases = [
  ["complete block", "TCP_BLOCK_EXPECTATION_V1", "VIOLATED"],
  ["complete alert", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
  ["complete block with detection", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
  ["complete allow with detection", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
  ["partial block", "TCP_BLOCK_EXPECTATION_V1", "UNKNOWN"],
  ["partial alert", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
  ["partial block with detection", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
  ["partial allow with detection", "DETECTION_EXPECTATION_V1", "UNKNOWN"],
] as const;
let rows: string[];
beforeAll(() => {
  const result = spawnSync("../.venv/bin/python", ["-I", "-B", "-c", producer], {
    encoding: "utf8",
    timeout: 10000,
  });
  expect(result.status, result.stderr).toBe(0);
  rows = result.stdout.trimEnd().split("\n");
  expect(rows).toHaveLength(cases.length);
});

// Recompute each negative control's digest to isolate the semantic checks.
const negatives: [string, number, (r: Report) => void][] = [
  ["false detection success", 1, (r) => (r.outcome = "SATISFIED")],
  ["false detection failure", 2, (r) => (r.outcome = "VIOLATED")],
  ["hidden unassessed event", 3, (r) => (r.unassessed_requirements = ["service_probe"])],
  ["false block success", 0, (r) => (r.outcome = "SATISFIED")],
  ["unsupported positive block threshold", 0, (r) => (r.policy.maximum_delivery_pct = 1)],
  ["block depending on DUT", 0, (r) => {
    r.policy.evidence_requirements.push("dut_events");
    r.unassessed_requirements.push("dut_events");
  }],
  ["block rule on UDP", 0, (r) => (r.policy.protocol = "UDP")],
  ["missing detection declaration", 3, (r) => {
    r.policy.detection_required = false;
    r.policy.detection_deadline_ms = null;
  }],
  ["wrong rule despite identical unknown outcome", 4, (r) => (r.rule_id = "TCP_ALLOW_CAPTURE_V1")],
  ["partial coverage upgraded to violation", 4, (r) => (r.outcome = "VIOLATED")],
  ["invented unsupported fallback", 1, (r) => {
    r.rule_id = "TCP_ALLOW_CAPTURE_V1";
    r.issues = ["UNSUPPORTED_SCENARIO"];
  }],
];
it.each(negatives)("rejects %s after digest replacement", async (_, i, change) => {
  const detail = JSON.parse(rows[i]);
  change(detail.report);
  const { digest: _previous, ...content } = detail.report;
  void _previous;
  detail.report.digest = await digest(content);
  await expect(decodeDetail(new TextEncoder().encode(canonical(detail)))).rejects.toThrow(
    "EVIDENCE_CLIENT_INVALID",
  );
});

it.each(cases.map(([name, rule, outcome], i) => ({ name, rule, outcome, i })))(
  "validates the v1 producer: $name",
  async ({ rule, outcome, i }) => {
    const detail = await decodeDetail(new TextEncoder().encode(rows[i]));
    expect(detail.report).toMatchObject({
      rule_id: rule,
      outcome,
      scenario_evaluation: "NOT_EVALUATED",
      defense_verdict: null,
    });
    // The original Run is ALLOW without detection. Decoding a structurally
    // valid report cannot authorize its export against that other policy.
    const run = await parseRun(
      JSON.parse(readFileSync("../tests/fixtures/evidence/run-before.body", "utf8")),
    );
    await expect(exportReport(detail, run, "ko")).rejects.toThrow("EVIDENCE_CLIENT_INVALID");
  },
);
