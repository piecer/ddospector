// Replace this mapping with the column names and semantics of your own local export.
// Only used BEFORE signing. Never convert an already approved collection in place.
import { encodeTelemetry } from "./offline-sdk.mjs";

/** @param {readonly {timeMs: number, action: string}[]} records */
export async function convertEvents(records) {
  return encodeTelemetry(
    "events",
    records.map(({ timeMs, action }) => {
      if (!Number.isSafeInteger(timeMs)) throw Error("EVENT_TIME");
      if (action === "seen") return [String(timeMs), "DETECT"];
      if (action === "stopped") return [String(timeMs), "BLOCK"];
      throw Error("EVENT_ACTION");
    }),
  );
}
