import { defineConfig } from "@playwright/test";
import process from "node:process";
import owned from "./playwright.runs.config";

// Only the local A04 launcher supplies the owned listener and receipt directory.
if (process.env.I3_WEB_ORIGIN !== "http://127.0.0.1:5175" || !process.env.A04_OWNER) {
  throw new Error("Use the isolated Runs replay launcher");
}
export default defineConfig({ ...owned, grep: undefined, testMatch: "runs-replay.case.ts" });
