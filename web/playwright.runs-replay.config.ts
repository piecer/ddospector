import { defineConfig } from "@playwright/test";
import process from "node:process";
import owned from "./playwright.runs.config";

// Only the local A04/A18 launcher supplies the owned listener and receipt directory.
if (process.env.PW_TEST_CONNECT_WS_ENDPOINT || process.env.SELENIUM_REMOTE_URL)
  throw new Error("Requires a local browser");
if (process.env.I3_WEB_ORIGIN !== "http://127.0.0.1:5175" || !process.env.A04_OWNER) {
  throw new Error("Use the isolated Runs replay launcher");
}
const testMatch = process.env.A18_PIPELINE === "native" ? "runs-pipeline.case.ts" : "runs-replay.case.ts";
export default defineConfig({ ...owned, grep: undefined, testMatch });
