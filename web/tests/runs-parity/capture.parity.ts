// Same decoder and byte witnesses as Chromium; the Python gate checks the returned HTTP rows.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import { decode } from "../../e2e/fixtures/runs-client";
import { vectors } from "../../e2e/runs-client-vectors";

const root = resolve(import.meta.dirname, "../../..");
const evidence = join(root, "implementation-evidence");

test("decode this Runs invocation's HTTP bytes, controls and frozen corpus", async () => {
  const id = process.env.S02_RUNS_INVOCATION;
  const capture = process.env.A16_CAPTURE;
  if (!id || !/^[a-f0-9]{32}$/.test(id) || !capture)
    throw Error("BLOCKED: run make test-runs to supply a fresh capture");
  expect(realpathSync(capture)).toBe(capture);
  expect(relative(join(evidence, "cases"), capture)).toMatch(
    /^test_fresh_offline_client_wire-[a-f0-9]{32}\/aiddos-i0-[a-f0-9]{32}\/application-client-wire$/,
  );
  const wire = () => createHash("sha256").update(readFileSync(join(capture, "wire.json"))).digest("hex");
  const digest = wire();
  expect(digest).toBe(process.env.S02_WIRE_SHA256);
  const { rows } = vectors(root, capture);
  const results = await decode(rows);
  expect(results).toEqual(rows.map(({ label, sha256, expected }) => ({ label, sha256, verdict: expected })));
  expect(rows.some(r => r.label === "mutated:rehashed-catalog")).toBe(true);
  expect(rows.some(r => r.label === "receipt:unknown:root")).toBe(true);
  expect(rows.filter(r => r.label.startsWith("frozen:"))).toHaveLength(5259);
  expect(wire()).toBe(digest);
  writeFileSync(join(evidence, `test-runs-${id}.json`), JSON.stringify({
    id, digest, node: process.version, results,
  }), { flag: "wx", mode: 0o600 });
}, 60_000);
