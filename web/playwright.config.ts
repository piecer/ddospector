import { defineConfig, devices } from "@playwright/test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const webRoot = dirname(fileURLToPath(import.meta.url));
const root = resolve(webRoot, "..");
// Both startup-setting namespaces could redirect the supposedly isolated API.
if (Object.keys(process.env).some(key => /^(DDOSPECTOR|AIDDOS)_/.test(key)))
  throw Error("BLOCKED: ambient application settings");
if (process.env.PW_TEST_CONNECT_WS_ENDPOINT || process.env.SELENIUM_REMOTE_URL)
  throw Error("BLOCKED: local Chromium required");
const scratch = process.env.TMPDIR || join(root, ".cache", "e2e");
mkdirSync(scratch, { recursive: true });
const stateRoot = mkdtempSync(join(scratch, "ddospector-ui-e2e-"));
const runKey =
  new Date().toISOString().replace(/[:.]/g, "-") + "-" + process.pid;
const artifacts = join(
  root,
  ".hermes",
  "artifacts",
  "ui-01",
  "browser",
  runKey,
);
export default defineConfig({
  testDir: "./e2e",
  testIgnore: "runs.spec.ts",
  forbidOnly: true,
  failOnFlakyTests: true,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45_000,
  // Allow for the whole serial suite and teardown, not slower individual tests.
  globalTimeout: 450_000,
  expect: { timeout: 7_000 },
  outputDir: join(artifacts, "test-results"),
  reporter: [
    ["list"],
    ["json", { outputFile: join(artifacts, "results.json") }],
  ],
  use: {
    baseURL: "http://127.0.0.1:5175",
    locale: "en-US",
    timezoneId: "Asia/Seoul",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        channel: "chromium",
        viewport: { width: 1440, height: 1000 },
      },
    },
  ],
  webServer: [
    // Bind failures stay fatal; stdout readiness avoids unbounded closed-port probes.
    // The suite verifies HTTP health after both owned processes have actually bound.
    {
      name: "ddospector-api-e2e",
      command:
        ".venv/bin/python -m uvicorn ddospector.api.app:app --host 127.0.0.1 --port 5182 --workers 1 --no-proxy-headers",
      cwd: root,
      wait: { stderr: /Uvicorn running on http:\/\/127\.0\.0\.1:5182/ },
      env: { DDOSPECTOR_UI_STATE_PATH: join(stateRoot, "drafts.json") },
      reuseExistingServer: false,
      timeout: 45_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
    {
      name: "ddospector-web-e2e",
      command: "npm run dev -- --port 5175",
      cwd: webRoot,
      wait: { stdout: /http:\/\/127\.0\.0\.1:5175/ },
      env: { VITE_API_PROXY_TARGET: "http://127.0.0.1:5182" },
      reuseExistingServer: false,
      timeout: 30_000,
      gracefulShutdown: { signal: "SIGTERM", timeout: 5_000 },
    },
  ],
});
