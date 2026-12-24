import { captureLimit, compareCaptures, type Comparison, type MatchRange } from "./capture";
import type { Side } from "../evidence/types";
import {
  channels,
  collect,
  csvLimit,
  type Channel,
  type ObservationInput,
  type Observations,
} from "./telemetry";

export type TrialInput = { files: Record<Side, File>; range: MatchRange; extra?: ObservationInput };
export type TrialOutput = { report: Comparison; observations?: Observations } | { error: string };

async function read(file: File, side: Side | Channel) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) throw Error();
    return bytes;
  } catch {
    throw Error(`${side}:READ`);
  }
}

// Each trial owns this worker. Never post raw packet or device data to the page.
self.onmessage = async ({ data: { files, range, extra } }: MessageEvent<TrialInput>) => {
  try {
    for (const side of ["ingress", "egress"] as const) {
      if (files[side].size > captureLimit) throw Error(`${side}:LIMIT`);
    }
    const supplied = extra?.source;
    if (supplied && supplied !== "example") {
      for (const channel of channels) {
        if ((supplied[channel]?.size ?? 0) > csvLimit) throw Error(`${channel}:LIMIT`);
      }
    }
    const report = await compareCaptures(
      await read(files.ingress, "ingress"),
      await read(files.egress, "egress"),
      range,
    );
    if (!extra) {
      self.postMessage({ report } satisfies TrialOutput);
      return;
    }
    const logs: Partial<Record<Channel, Uint8Array<ArrayBuffer>>> = {};
    if (extra.source !== "example") {
      for (const channel of channels) {
        const file = extra.source[channel];
        if (file) logs[channel] = await read(file, channel);
      }
    }
    const observations = await collect(
      report,
      extra.limits,
      extra.source === "example" ? "example" : logs,
    );
    self.postMessage({ report, observations } satisfies TrialOutput);
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : "READ",
    } satisfies TrialOutput);
  }
};
