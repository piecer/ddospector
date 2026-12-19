import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseJsonExact, validateNormalWire, type NormalWireFixture } from "./normalWireProof";

export const normalWireRoot = resolve(import.meta.dirname, "../../../..");
const historical = readFileSync(resolve(normalWireRoot, "tests/fixtures/runs/normal-wire.json"));
assert.equal(createHash("sha256").update(historical).digest("hex"),
  "e3ee5b76d6a180d3a6d61462174c695989c444adc2f4bdb9c11a94d0aca47922");
const p0a = readFileSync(resolve(normalWireRoot, "tests/fixtures/runs/normal-wire-p0a.json"));
assert.equal(createHash("sha256").update(p0a).digest("hex"),
  "04fa85bd80ea052efb35c1fea781fe8dac01095da36addbc95fc1bca947877d2");
const bytes = readFileSync(resolve(normalWireRoot, "tests/fixtures/runs/normal-wire-current.json"));
// Genuine fresh portable capture (2026-12-19, evidence label
// normal-wire-20261219-guided-final1) promoted byte-identically; the tooling
// provenance gate replays this same logical projection without host paths.
// Pre-promotion recorded value (guided-final3 fixture) was
// e4f22b8b74ac500e95a3f4f397c4d2681f00773e852a96587d85d01f0071a9ed.
assert.equal(createHash("sha256").update(bytes).digest("hex"),
  "9ebea3beafb1157144c8f3f0d4b2ea6fde6c742fa2e6ddd688addad8e52cc217");
const paths = ["pyproject.toml", "uv.lock", "tests/api/scenario_producer.py",
  "tests/runs/phase1_probe.py", "tools/s02_harness.py", "tools/s02_web_probe.py",
  "tools/normal_wire.py", "tools/normal_wire_observer/sitecustomize.py"];
function enumerate(directory: string) {
  for (const entry of readdirSync(resolve(normalWireRoot, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) enumerate(path);
    else if (entry.isFile() && /\.(py|sql)$/.test(path)) paths.push(path);
  }
}
enumerate("src");
const sources = Object.fromEntries(paths.sort().map(path => [path,
  createHash("sha256").update(readFileSync(resolve(normalWireRoot, path))).digest("hex"),
]));
export const normalWireCases = validateNormalWire(parseJsonExact(bytes.toString("utf8")) as
  NormalWireFixture, parseJsonExact(historical.toString("utf8")) as { cases: NormalWireFixture["cases"] },
sources);
