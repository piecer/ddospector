// Node 22+. Only the adapter explicitly imported by this trusted entry point runs.
import process from "node:process";
import { runOffline } from "./offline-sdk.mjs";
import { splitSource } from "./split-source.mjs";

/** @param {string[]} args @returns {import("./offline-sdk.mjs").OfflineRequest} */
function request([flag, ...pins]) {
  const dataset = flag.endsWith("-synthetic") ? "SYNTHETIC" : "OBSERVATION";
  const mode = flag.replace(/-synthetic$/, "");
  if (mode === "--ingest" && pins.length === 1)
    return { operation: "ingest", dataset, batch_sha256: pins[0] };
  if (mode === "--check-binding" && pins.length === 2)
    return { operation: "check-binding", dataset, batch_sha256: pins[0], binding_sha256: pins[1] };
  if (mode === "--score-cohort" && pins.length === 1)
    return { operation: "score-cohort", dataset, cohort_sha256: pins[0] };
  throw new Error("REQUEST");
}

const [root, ...args] = process.argv.slice(2);
try {
  const input = request(args);
  const result = await runOffline(splitSource(root), input);
  process.exitCode = result.exit;
  if (result.exit === 2) throw new Error(result.error);
  process.stdout.once("error", () => {
    process.exitCode = 2;
  });
  process.stdout.write(result.output, (error) => {
    if (error) process.exitCode = 2;
  });
} catch {
  process.exitCode = 2;
  process.stderr.once("error", () => {
    process.exitCode = 2;
  });
  process.stderr.write("Offline input rejected. Discard partial output.\n");
}
