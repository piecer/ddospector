// Public contract for offline-sdk.mjs. No plugin is loaded from an input directory.
export type Dataset = "OBSERVATION" | "SYNTHETIC";
export interface OfflineSourceV1 {
  readonly version: 1;
  listCases(): readonly string[];
  readRoot(name: string, maxBytes: number): Uint8Array | undefined;
  readCase(id: string, name: string, maxBytes: number): Uint8Array | undefined;
}
export type OfflineRequest = { dataset: Dataset } & (
  | { operation: "ingest"; batch_sha256: string }
  | { operation: "check-binding"; batch_sha256: string; binding_sha256: string }
  | { operation: "score-cohort"; cohort_sha256: string }
);
export type OfflineResult =
  | { exit: 0 | 1 | 3; output: string }
  | { exit: 2; output: ""; error: "REQUEST" | "SOURCE" | "INVALID_INPUT" };
export declare function runOffline(
  source: OfflineSourceV1,
  request: OfflineRequest,
): Promise<OfflineResult>;
export declare function directorySource(root: string): OfflineSourceV1;
// Returns validated UTF-8 CSV bytes, not a signature or an approval.
export declare function encodeTelemetry(
  channel: "events" | "service" | "resources",
  rows: readonly (readonly string[])[],
): Promise<Uint8Array>;
