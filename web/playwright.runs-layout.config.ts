import { defineConfig } from "@playwright/test";
import controlled from "./playwright.runs-recovery.config";

// Reuse the owned output, full Chromium and offline routing constraints of A17.
export default defineConfig({
  ...controlled, testMatch: "runs-layout.case.ts",
  use: { ...controlled.use, trace: "retain-on-failure" },
});
