// The current capture is mandatory here, never in the independent UI unit suite.
import { defineConfig } from "vitest/config";

export default defineConfig({
  envDir: false,
  test: {
    environment: "node",
    include: ["tests/runs-parity/*.parity.ts"],
    allowOnly: false,
    passWithNoTests: false,
    retry: 0,
  },
});
