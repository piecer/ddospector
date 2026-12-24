import { captureLimit, compareCaptures, type Comparison, type MatchRange } from "./capture";
import type { Side } from "../evidence/types";

export type TrialInput = { files: Record<Side, File>; range: MatchRange };
export type TrialOutput = { report: Comparison } | { error: string };

async function read(file: File, side: Side) {
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length !== file.size) throw Error();
    return bytes;
  } catch {
    throw Error(`${side}:READ`);
  }
}

// Each trial owns this worker. Only counts, timestamps and file digests leave it.
self.onmessage = async ({ data: { files, range } }: MessageEvent<TrialInput>) => {
  try {
    for (const side of ["ingress", "egress"] as const) {
      if (files[side].size > captureLimit) throw Error(`${side}:LIMIT`);
    }
    const report = await compareCaptures(
      await read(files.ingress, "ingress"),
      await read(files.egress, "egress"),
      range,
    );
    self.postMessage({ report } satisfies TrialOutput);
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : "READ",
    } satisfies TrialOutput);
  }
};
