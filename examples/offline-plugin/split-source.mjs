// Example: three local owners keep separate, already signed exports.
// Replace this function in your own application. No changes to the SDK are needed.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { directorySource } from "./offline-sdk.mjs";

/** @param {string} root @returns {import("./offline-sdk.mjs").OfflineSourceV1} */
export function splitSource(root) {
  if (root === "/" || realpathSync(root) !== root) throw new Error("ROOT");
  const observations = directorySource(join(root, "observations"));
  return {
    version: 1,
    listCases: () => observations.listCases(),
    readCase: (id, name, limit) => observations.readCase(id, name, limit),
    readRoot(name, limit) {
      if (name === "review.json") return observations.readRoot(name, limit);
      // Open only the stores requested by this operation. No cross-store fallback.
      const owner = ["cohort.json", "benchmark.json", "truth.json", "truth.sig"].includes(name)
        ? "assessment"
        : "registers";
      return directorySource(join(root, owner)).readRoot(name, limit);
    },
  };
}
