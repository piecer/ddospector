import { defineConfig } from "@playwright/test";
import owned from "./playwright.runs.config";

// Explicitly launched by the owned handoff verifier, never by the default E2E job.
export default defineConfig({ ...owned, grep: undefined, testMatch: "runs-handoff.case.ts" });
