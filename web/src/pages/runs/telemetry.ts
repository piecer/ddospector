import { sha256 } from "../../lib/sha256";
import type { Comparison } from "./capture";

export const channels = ["events", "service", "resources"] as const;
export type Channel = (typeof channels)[number];
export const headers = {
  events: "timestamp_ms,event",
  service: "timestamp_ms,ok,latency_ms",
  resources: "timestamp_ms,cpu_pct,memory_pct",
};
export const csvLimit = 1024 * 1024;
const rowLimit = 10000;
export const defaults = {
  tail_ms: 0,
  detection_ms: 1000,
  availability_pct: 99,
  latency_ms: 500,
  cpu_pct: 85,
  memory_pct: 90,
};
export type Limits = typeof defaults;
export const limitKeys = Object.keys(defaults) as (keyof Limits)[];
export const maximum = (key: keyof Limits) =>
  key.endsWith("_pct") ? 100 : key === "tail_ms" ? 60000 : 3600000;
export const validLimits = (limits: Limits) =>
  limitKeys.every((k) => Number.isInteger(limits[k]) && limits[k] >= 0 && limits[k] <= maximum(k));
export type Attachments = Partial<Record<Channel, File>>;
export type ObservationInput = { limits: Limits; source: "example" | Attachments };
type Bytes = Uint8Array<ArrayBuffer>;
type Sources = Partial<Record<Channel, Bytes>>;
export type Observations = Awaited<ReturnType<typeof collect>>;

// Normalized synthetic rows, not expected outcomes. Missing channels stay missing.
function example(id: Comparison["sample_id"]): Sources {
  if (!id) throw Error("logs:SAMPLE");
  const csv = (channel: Channel, rows: string) =>
    new TextEncoder().encode(`${headers[channel]}\n${rows}\n`);
  if (id === "unknown") return { service: csv("service", "1700000000001,0,\n1700000000006,0,") };
  if (id === "complete")
    return {
      events: csv("events", "1700000000002,DETECT"),
      service: csv("service", "1700000000000,1,22\n1700000000007,1,31"),
      resources: csv("resources", "1700000000000,32,55\n1700000000007,46,62"),
    };
  return {
    events: csv("events", "1700000000004,DETECT\n1700000000006,BLOCK"),
    service: csv(
      "service",
      "1700000000000,1,42\n1700000000003,0,\n1700000000005,1,650\n1700000000008,1,85",
    ),
    resources: csv("resources", "1700000000000,45,61\n1700000000006,92.50,70\n1700000000020,38,65"),
  };
}

function unsigned(text: string, ceiling: number) {
  if (!/^(0|[1-9][0-9]{0,12})$/.test(text) || Number(text) > ceiling) throw Error("VALUE");
  return Number(text);
}
function percentBP(text: string) {
  if (!/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$/.test(text)) throw Error("VALUE");
  const [whole, fraction = ""] = text.split(".");
  const value = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (value > 10000) throw Error("VALUE");
  return value;
}

// Accept a narrow, non-quoted CSV grammar. Validate out-of-window rows as well.
async function ingest<T>(
  channel: Channel,
  raw: Bytes | undefined,
  start: number,
  end: number,
  decode: (cells: string[]) => T,
) {
  const rows: { at: number; value: T }[] = [];
  if (!raw)
    return {
      rows,
      info: { state: "MISSING", included: 0, excluded: 0, sha256: null, size_bytes: null } as const,
    };
  if (raw.byteLength > csvLimit) throw Error(`${channel}:LIMIT`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw Error(`${channel}:ENCODING`);
  }
  const lines = text.replace(/\r\n/g, "\n").split("\n", rowLimit + 3);
  if (lines.at(-1) === "") lines.pop();
  if (lines.length > rowLimit + 1) throw Error(`${channel}:LIMIT`);
  if (lines[0] !== headers[channel]) throw Error(`${channel}:HEADER`);
  const seen = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 64 || !/^[A-Z0-9,.]+$/.test(line)) throw Error(`${channel}:ROW:${i + 1}`);
    const cells = line.split(",");
    let at: number, value: T;
    try {
      if (cells.length !== (channel === "events" ? 2 : 3)) throw Error("WIDTH");
      at = unsigned(cells[0], 4294967295999);
      value = decode(cells);
    } catch {
      throw Error(`${channel}:ROW:${i + 1}`);
    }
    const id = channel === "events" ? line : cells[0];
    if (seen.has(id)) throw Error(`${channel}:DUPLICATE:${i + 1}`);
    seen.add(id);
    if (at >= start && at <= end) rows.push({ at, value });
  }
  const state = rows.length ? "OBSERVED" : lines.length === 1 ? "EMPTY" : "OUT_OF_WINDOW";
  return {
    rows,
    info: {
      state,
      included: rows.length,
      excluded: lines.length - 1 - rows.length,
      sha256: await sha256(raw),
      size_bytes: raw.length,
    } as const,
  };
}

// The SDK prepares bytes before collection is signed. Use the same parsers as diagnosis.
const readEvents = (data: Bytes | undefined, start: number, end: number) =>
  ingest("events", data, start, end, ([, event]) => {
    if (event !== "DETECT" && event !== "BLOCK") throw Error("EVENT");
    return event;
  });
const readService = (data: Bytes | undefined, start: number, end: number) =>
  ingest("service", data, start, end, ([, ok, ms]) => {
    if (ok === "0" && ms === "") return null;
    if (ok !== "1") throw Error("PROBE");
    return unsigned(ms, 3600000);
  });
const readResources = (data: Bytes | undefined, start: number, end: number) =>
  ingest("resources", data, start, end, ([, cpu, memory]) => ({
    cpu: percentBP(cpu),
    memory: percentBP(memory),
  }));

export async function encodeTelemetry(channel: Channel, rows: readonly (readonly string[])[]) {
  try {
    if (!channels.includes(channel) || !Array.isArray(rows) || rows.length > rowLimit) throw Error();
    const lines = [headers[channel]];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== (channel === "events" ? 2 : 3)) throw Error();
      const cells: string[] = [];
      for (const cell of row) {
        if (typeof cell !== "string" || cell.length > 64 || /[^A-Z0-9.]/.test(cell)) throw Error();
        cells.push(cell);
      }
      lines.push(cells.join(","));
    }
    const data = new TextEncoder().encode(lines.join("\n") + "\n");
    const validate = { events: readEvents, service: readService, resources: readResources }[channel];
    await validate(data, 0, 4294967295999);
    return data;
  } catch {
    throw Error("TELEMETRY");
  }
}

function atMost(value: number | null, limit: number) {
  return value === null ? "UNKNOWN" : value <= limit ? "WITHIN" : "OUTSIDE";
}
function mean(values: number[]) {
  return values.length ? Math.floor(values.reduce((sum, n) => sum + n, 0) / values.length) : null;
}

type WindowBasis = {
  sample_id: Comparison["sample_id"];
  ingress: Pick<
    Comparison["ingress"],
    "timestamps_ordered" | "comparable" | "first_timestamp_ns" | "last_timestamp_ns"
  >;
};

export async function collect(capture: WindowBasis, limits: Limits, source: Sources | "example") {
  return (await collectWithSchedule(capture,limits,source)).observations;
}

// Retest checks use relative sample times; the stored summary shape is unchanged.
export async function collectWithSchedule(capture: WindowBasis, limits: Limits, source: Sources | "example") {
  if (!validLimits(limits)) throw Error("logs:LIMITS");
  const { ingress } = capture;
  if (
    !ingress.timestamps_ordered ||
    !ingress.comparable ||
    !ingress.first_timestamp_ns ||
    !ingress.last_timestamp_ns
  )
    throw Error("logs:WINDOW");
  const start = Number(BigInt(ingress.first_timestamp_ns) / 1000000n);
  const end = Number(BigInt(ingress.last_timestamp_ns) / 1000000n) + limits.tail_ms;
  const inputs = source === "example" ? example(capture.sample_id) : source;
  if (!channels.some((channel) => inputs[channel])) throw Error("logs:MISSING");
  const events = await readEvents(inputs.events, start, end);
  const service = await readService(inputs.service, start, end);
  const resources = await readResources(inputs.resources, start, end);
  const timestamps = events.rows.filter((r) => r.value === "DETECT").map((r) => r.at);
  const first = timestamps.length ? Math.min(...timestamps) - start : null;
  const times = service.rows
    .flatMap((r) => (r.value === null ? [] : [r.value]))
    .sort((a, b) => a - b);
  const count = service.rows.length;
  const p95 = times.length ? times[Math.ceil((times.length * 95) / 100) - 1] : null;
  const cpu = resources.rows.map((r) => r.value.cpu),
    memory = resources.rows.map((r) => r.value.memory);
  const peakCPU = cpu.length ? Math.max(...cpu) : null,
    peakMemory = memory.length ? Math.max(...memory) : null;
  const observations = {
    provenance: source === "example" ? "SYNTHETIC" : "UNVERIFIED",
    alignment: "INGRESS_EPOCH_MS_INCLUSIVE",
    start_ms: start,
    end_ms: end,
    limits: { ...limits },
    events: {
      ...events.info,
      detections: timestamps.length,
      blocks: events.rows.length - timestamps.length,
      first_detection_ms: first,
    },
    service: {
      ...service.info,
      successes: times.length,
      failures: count - times.length,
      success_bp: count ? Math.floor((10000 * times.length) / count) : null,
      p95_ms: p95,
    },
    resources: {
      ...resources.info,
      peak_cpu_bp: peakCPU,
      mean_cpu_bp: mean(cpu),
      peak_memory_bp: peakMemory,
      mean_memory_bp: mean(memory),
    },
    criteria: {
      detection: atMost(first, limits.detection_ms),
      availability: !count
        ? "UNKNOWN"
        : times.length * 100 >= limits.availability_pct * count
          ? "WITHIN"
          : "OUTSIDE",
      latency: atMost(p95, limits.latency_ms),
      cpu: atMost(peakCPU, limits.cpu_pct * 100),
      memory: atMost(peakMemory, limits.memory_pct * 100),
    },
  } as const;
  const offsets=(rows:{at:number}[])=>rows.map(r=>r.at-start).sort((a,b)=>a-b);
  return {
    observations,
    eventOffsets: offsets(events.rows),
    schedule: { service: offsets(service.rows), resources: offsets(resources.rows) },
  };
}
