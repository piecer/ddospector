import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateNormalWire, type NormalWireFixture } from "./normalWireProof";

const root = resolve(import.meta.dirname, "../../../..");
const current = JSON.parse(readFileSync(resolve(root,
  "tests/fixtures/runs/normal-wire-current.json"), "utf8")) as NormalWireFixture;
const legacy = JSON.parse(readFileSync(resolve(root,
  "tests/fixtures/runs/normal-wire.json"), "utf8")) as NormalWireFixture;

it("accepts the retained actual capture graph and preserves both input corpora", () => {
  const before = JSON.stringify([current, legacy]);
  expect(validateNormalWire(current, legacy, current.producer_source_sha256)).toEqual(current.cases);
  expect(JSON.stringify([current, legacy])).toBe(before);
});

it("rejects a scope-only mutation", () => {
  const changed = structuredClone(current);
  changed.scope = "FULL_DUT_W2_ACCEPTED";
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});

const faults: [string, string[], unknown][] = [
  ["failed probe", ["proof", "projection", "probe", "exit"], 1],
  ["SQL readback incomplete", ["proof", "report", "stored_result_matches_http"], false],
  ["foreign report", ["proof", "report", "run_id"], "foreign"],
  ["failed selected worker", ["proof", "projection", "workers", "selected", "code"], 69],
  ["succeeded refusal", ["proof", "projection", "workers", "repeat", "code"], 0],
  ["live worker", ["proof", "projection", "workers", "selected", "absent"], false],
  ["timed out worker", ["proof", "projection", "workers", "selected", "timed_out"], true],
  ["non-distinct processes", ["proof", "projection", "native", "distinct_processes"], 4],
  ["foreign checkout", ["proof", "projection", "probe", "command", "1"], "/home1/foreign"],
  ["missing origin", ["proof", "projection", "probe", "modules"], null],
  ["unretired children", ["proof", "projection", "native", "clean"], false],
  ["unretired PostgreSQL", ["proof", "projection", "postgres", "state"], "OWNED"],
  ["missing cleanup", ["proof", "projection", "postgres", "container_absent"], false],
  ["synthetic origin", ["origin", "transport"], "SIMULATED"],
  ["missing proof", ["proof"], null],
];
it.each(faults)("refuses %s before treating corpus as current", (_, path, replacement) => {
  const changed = structuredClone(current);
  let parent = changed as unknown as Record<string, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string, unknown>;
  parent[path.at(-1)!] = replacement;
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});

it("refuses source inventory omissions rather than checking only supplied pins", () => {
  const changed = structuredClone(current);
  delete changed.producer_source_sha256["tests/api/scenario_producer.py"];
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});
it("refuses newly added runtime sources absent from the captured inventory", () => {
  expect(() => validateNormalWire(current, legacy, {
    ...current.producer_source_sha256, "src/aiddos/new-source.py": "0".repeat(64),
  })).toThrow();
});
it("refuses changed source bytes", () => {
  expect(() => validateNormalWire(current, legacy, {
    ...current.producer_source_sha256, "src/aiddos/api/app.py": "0".repeat(64),
  })).toThrow();
});
it("refuses reordered positive rows", () => {
  const changed = structuredClone(current);
  [changed.cases[0], changed.cases[1]] = [changed.cases[1], changed.cases[0]];
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});
it("preserves every historical negative row", () => {
  const changed = structuredClone(current);
  changed.cases[12].expected = "ACCEPT";
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});
it("rejects modified raw response bytes", () => {
  const changed = structuredClone(current);
  changed.cases[0].raw += " ";
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});
it.each(["missing", "different"])("rejects %s PostgreSQL image identity", mutation => {
  const changed = structuredClone(current), proof = object(changed.proof);
  const postgres = object(object(proof.projection).postgres);
  if (mutation === "missing") delete postgres.image_id;
  else postgres.image_id = `sha256:${"0".repeat(64)}`;
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});

const object = (value: unknown) => value as Record<string, unknown>;
it.each(["missing worker", "foreign run binding", "wrong module path", "native errors",
  "false volume absence", "missing raw hashes"])("rejects review reproduction: %s", fault => {
  validateNormalWire(current, legacy, current.producer_source_sha256);
  const changed = structuredClone(current), proof = object(changed.proof);
  const projection = object(proof.projection);
  const native = object(projection.native), workers = object(projection.workers);
  if (fault === "missing worker") delete workers.selected;
  else if (fault === "foreign run binding") {
    object(workers.selected).run_binding = "OTHER_RUN";
  } else if (fault === "wrong module path") {
    object(object(workers.selected).modules)["aiddos.runs.worker"] = {
      path: "tools/normal_wire.py", sha256: current.producer_source_sha256["tools/normal_wire.py"],
    };
  } else if (fault === "native errors") (native.errors as unknown[]).push("retirement unconfirmed");
  else if (fault === "false volume absence") object(projection.postgres).volume_absent = false;
  else delete proof.artifacts;
  expect(() => validateNormalWire(changed, legacy, current.producer_source_sha256)).toThrow();
});
