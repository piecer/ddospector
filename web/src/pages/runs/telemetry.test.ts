import { describe, expect, it } from "vitest";
import { compareCaptures } from "./capture";
import { readFileSync } from "node:fs";
import { collect, defaults, headers, csvLimit } from "./telemetry";
import { createHash } from "node:crypto";

const files = (side: string) =>
  new Uint8Array(readFileSync(`public/evidence-samples-v1/violation-${side}.pcap`));
const capture = () =>
  compareCaptures(files("ingress"), files("egress"), { minimum: 95, maximum: 100 });
const csv = (text: string) => new TextEncoder().encode(text);

describe("local observations", () => {
  it("compares only records in the inclusive capture window and reports excluded rows", async () => {
    const report = await collect(await capture(), defaults, {
      events: csv(
        "timestamp_ms,event\n1699999999999,DETECT\n1700000000006,BLOCK\n1700000000004,DETECT\n",
      ),
      service: csv(
        "timestamp_ms,ok,latency_ms\n1700000000000,1,60\n1700000000009,0,\n1700000000010,1,999",
      ),
      resources: csv(
        "\ufefftimestamp_ms,cpu_pct,memory_pct\r\n1700000000009,95.01,65\r\n1700000000000,45.09,90\r\n",
      ),
    });
    expect(report).toMatchObject({
      provenance: "UNVERIFIED",
      start_ms: 1700000000000,
      end_ms: 1700000000009,
      events: { included: 2, excluded: 1, first_detection_ms: 4, detections: 1, blocks: 1 },
      service: {
        included: 2,
        excluded: 1,
        successes: 1,
        failures: 1,
        success_bp: 5000,
        p95_ms: 60,
      },
      resources: {
        included: 2,
        excluded: 0,
        peak_cpu_bp: 9501,
        mean_cpu_bp: 7005,
        peak_memory_bp: 9000,
        mean_memory_bp: 7750,
      },
      criteria: {
        detection: "WITHIN",
        availability: "OUTSIDE",
        latency: "WITHIN",
        cpu: "OUTSIDE",
        memory: "WITHIN",
      },
    });
  });

  it("keeps a missing file, an empty log, non-overlap and zero successes distinct", async () => {
    const noData = await collect(await capture(), defaults, {
      events: csv(headers.events + "\n"),
      resources: csv(`${headers.resources}\n1700000000010,100,100`),
    });
    expect(noData).toMatchObject({
      events: { state: "EMPTY", first_detection_ms: null },
      service: { state: "MISSING", sha256: null, success_bp: null, p95_ms: null },
      resources: { state: "OUT_OF_WINDOW", included: 0, excluded: 1, peak_cpu_bp: null },
    });
    expect(Object.values(noData.criteria)).toEqual(Array(5).fill("UNKNOWN"));
    const failed = await collect(await capture(), defaults, {
      events: csv(`${headers.events}\n1700000000003,BLOCK`),
      service: csv(`${headers.service}\n1700000000001,0,`),
    });
    expect(failed).toMatchObject({
      events: { detections: 0, blocks: 1, first_detection_ms: null },
      service: { success_bp: 0, p95_ms: null },
      criteria: { detection: "UNKNOWN", availability: "OUTSIDE", latency: "UNKNOWN" },
    });
  });

  it("includes the exact tail endpoint, applies new criteria without changing measurements and binds bytes", async () => {
    const inputs = {
      events: csv(
        `${headers.events}\n1700000000020,DETECT\n1700000000019,DETECT\n1700000000019,BLOCK`,
      ),
      resources: csv(`${headers.resources}\n1700000000019,85.00,90.01`),
    };
    const one = await collect(
      await capture(),
      { ...defaults, tail_ms: 10, detection_ms: 19 },
      inputs,
    );
    const two = await collect(
      await capture(),
      { ...defaults, tail_ms: 10, detection_ms: 18, cpu_pct: 84, memory_pct: 91 },
      inputs,
    );
    expect(one.events).toMatchObject({
      included: 2,
      excluded: 1,
      first_detection_ms: 19,
      sha256: createHash("sha256").update(inputs.events).digest("hex"),
    });
    expect(two.events).toEqual(one.events);
    expect(two.resources).toEqual(one.resources);
    expect(one.criteria).toMatchObject({ detection: "WITHIN", cpu: "WITHIN", memory: "OUTSIDE" });
    expect(two.criteria).toMatchObject({ detection: "OUTSIDE", cpu: "OUTSIDE", memory: "WITHIN" });
  });

  it("sorts successful latency samples for nearest-rank p95, not the maximum or mean", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => `${1700000000000 + i},1,${20 - i}`);
    const service = csv([headers.service, ...rows, "1700000000020,0,"].join("\n"));
    const result = await collect(
      await capture(),
      { ...defaults, tail_ms: 11, latency_ms: 19, availability_pct: 96 },
      { service },
    );
    expect(result.service).toMatchObject({
      included: 21,
      successes: 20,
      failures: 1,
      p95_ms: 19,
      success_bp: 9523,
    });
    expect(result.criteria).toMatchObject({ latency: "WITHIN", availability: "OUTSIDE" });
  });

  it.each([
    ["events", "timestamp_ms,address\n1700000000000,DETECT", "HEADER"],
    ["events", `${headers.events}\n1700000000000,DETECT\n1700000000000,DETECT`, "DUPLICATE:3"],
    ["events", `${headers.events}\n1700000000000,DETECT,private`, "ROW:2"],
    ["events", `${headers.events}\n1700000000000,DETECT\n1700000000999,UNKNOWN`, "ROW:3"],
    ["service", `${headers.service}\n1700000000000,1,`, "ROW:2"],
    ["service", `${headers.service}\n1700000000000,0,100`, "ROW:2"],
    ["service", `${headers.service}\n1700000000000,1,1\n1700000000000,0,`, "DUPLICATE:3"],
    ["resources", `${headers.resources}\n1700000000000,85.001,0`, "ROW:2"],
    ["resources", `${headers.resources}\n1700000000000,100.01,0`, "ROW:2"],
    ["resources", `${headers.resources}\n1700000000000,-1,10`, "ROW:2"],
    ["resources", `${headers.resources}\n1E9,0,1`, "ROW:2"],
  ])("rejects invalid %s rows: %s", async (channel, text, reason) => {
    await expect(collect(await capture(), defaults, { [channel]: csv(text) })).rejects.toThrow(
      `${channel}:${reason}`,
    );
  });

  it("refuses empty selection, invalid UTF-8 and excess bytes or rows", async () => {
    const pair = await capture();
    await expect(collect(pair, defaults, {})).rejects.toThrow("logs:MISSING");
    await expect(collect(pair, defaults, { events: new Uint8Array([255]) })).rejects.toThrow(
      "events:ENCODING",
    );
    await expect(collect(pair, defaults, { events: new Uint8Array(csvLimit + 1) })).rejects.toThrow(
      "events:LIMIT",
    );
    const rows = Array.from({ length: 10000 }, (_, i) => `${1700000000000 + i},DETECT`);
    const body = [headers.events, ...rows].join("\n") + "\n";
    const edge = await collect(pair, defaults, { events: csv(body) });
    expect(edge.events).toMatchObject({ included: 10, excluded: 9990 });
    await expect(
      collect(pair, defaults, { events: csv(body + "1700000010000,DETECT\n") }),
    ).rejects.toThrow("events:LIMIT");
  });

  it("refuses invalid time windows, limits and a synthetic association for an unknown pair", async () => {
    const p = await capture();
    for (const limits of [
      { ...defaults, tail_ms: -1 },
      { ...defaults, tail_ms: 60001 },
      { ...defaults, memory_pct: NaN },
      { ...defaults, cpu_pct: 1.1 },
    ])
      await expect(collect(p, limits, "example")).rejects.toThrow("logs:LIMITS");
    await expect(collect({ ...p, sample_id: null }, defaults, "example")).rejects.toThrow(
      "logs:SAMPLE",
    );
    await expect(
      collect({ ...p, ingress: { ...p.ingress, timestamps_ordered: false } }, defaults, "example"),
    ).rejects.toThrow("logs:WINDOW");
    const empty = await compareCaptures(files("ingress").slice(0, 24), files("egress"), p.range);
    await expect(collect(empty, defaults, { events: csv(headers.events) })).rejects.toThrow(
      "logs:WINDOW",
    );
  });
});
