// Exercise the standalone entrypoint and its public source and telemetry contracts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { encodeTelemetry, runOffline } from "./diagnosisSdk";

const dir = mkdtempSync(join(tmpdir(), "offline-sdk-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sdk = join(dir, "offline-sdk.mjs");
const build = (...args: string[]) =>
  spawnSync(process.execPath, ["build-diagnosis.mjs", ...args], { encoding: "utf8" });

it("plugin SDK builds standalone without the CLI entrypoint and refuses overwrite", () => {
  const first = build(sdk, "--sdk");
  expect(first.status, first.stderr).toBe(0);
  const bytes = readFileSync(sdk);
  expect(bytes.toString()).toContain("runOffline");
  const imported = spawnSync(process.execPath, [sdk], { cwd: dir, encoding: "utf8" });
  expect([imported.status, imported.stdout, imported.stderr]).toEqual([0, "", ""]);
  expect(build(sdk, "--sdk").status).not.toBe(0);
  expect(readFileSync(sdk)).toEqual(bytes);
}, 25000);

const request = {
  operation: "ingest",
  dataset: "SYNTHETIC",
  batch_sha256: "c".repeat(64),
} as const;
const source = {
  version: 1 as const,
  readRoot: () => new Uint8Array(2049),
  listCases: () => [],
  readCase: () => undefined,
};

it.each([
  {},
  { ...request, operation: "load-plugin" },
  { ...request, dataset: "other" },
  { ...request, batch_sha256: "BAD" },
  { ...request, extra: true },
  { ...request, operation: "check-binding" },
  { ...request, operation: "score-cohort", cohort_sha256: "a".repeat(64) },
])("plugin rejects invalid requests before reading data %#", async (bad) => {
  let called = false;
  const result = await runOffline(
    {
      ...source,
      readRoot: () => {
        called = true;
        return undefined;
      },
    },
    bad as typeof request,
  );
  expect(result).toEqual({ exit: 2, output: "", error: "REQUEST" });
  expect(called).toBe(false);
});

it.each([
  {},
  { ...source, version: 2 },
  { ...source, readCase: null },
  { ...source, listCases: 0 },
  { ...source, readRoot: () => "bytes" },
  source,
])("plugin enforces version, required methods, bytes and per-file bounds %#", async (bad) => {
  const result = await runOffline(bad as typeof source, request);
  expect(result).toEqual({ exit: 2, output: "", error: "SOURCE" });
});

it("plugin prepares vendor records as strict standard CSV before signing", async () => {
  const asText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  const rows = [
    { epoch: 123, action: "seen" },
    { epoch: 123, action: "stopped" },
  ];
  expect(
    asText(
      await encodeTelemetry(
        "events",
        rows.map((row) => [String(row.epoch), row.action === "seen" ? "DETECT" : "BLOCK"] as const),
      ),
    ),
  ).toBe("timestamp_ms,event\n123,DETECT\n123,BLOCK\n");
  expect(
    asText(
      await encodeTelemetry("service", [
        ["10", "1", "30"],
        ["11", "0", ""],
      ]),
    ),
  ).toBe("timestamp_ms,ok,latency_ms\n10,1,30\n11,0,\n");
  expect(asText(await encodeTelemetry("resources", [["8", "25.20", "100"]]))).toBe(
    "timestamp_ms,cpu_pct,memory_pct\n8,25.20,100\n",
  );
  expect(asText(await encodeTelemetry("resources", []))).toBe("timestamp_ms,cpu_pct,memory_pct\n");
});

it.each([
  [
    "events",
    [
      ["100", "DETECT"],
      ["100", "DETECT"],
    ],
  ],
  ["events", [["1", "OTHER"]]],
  ["events", [["02", "BLOCK"]]],
  ["events", [["0", "DETECT\n42,BLOCK"]]],
  ["resources", [["1", "100.01", "0"]]],
  ["resources", [["1", "0", "99.011"]]],
  ["service", [["1", "0", "4"]]],
  ["service", [["2", "1", "3600001"]]],
  ["service", [["3", "1,2"]]],
  [
    "service",
    [
      ["7", "1", "0"],
      ["7", "0", ""],
    ],
  ],
  ["events", [["4294967296000", "DETECT"]]],
  ["unknown", []],
  ["events", [[0, "BLOCK"]]],
  ["events", new Array(10001).fill(["1", "DETECT"])],
] as const)(
  "plugin rejects non-standard telemetry without partial conversion %#",
  async (kind, rows) => {
    await expect(
      encodeTelemetry(kind as "events", rows as readonly (readonly [string, string])[]),
    ).rejects.toThrow("TELEMETRY");
  },
);

it("plugin validates the exact channel row cap with distinct timestamps", async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => [String(i), "DETECT"]);
  const csv = await encodeTelemetry("events", rows);
  expect(new TextDecoder().decode(csv).trim().split("\n")).toHaveLength(10001);
  await expect(encodeTelemetry("events", [...rows, ["10000", "DETECT"]])).rejects.toThrow(
    "TELEMETRY",
  );
});
