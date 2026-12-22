/// <reference types="node" />
import { defineConfig } from "@playwright/test";
import { isAbsolute, join } from "node:path";
import { mkdtempSync, readdirSync, realpathSync, statSync } from "node:fs";

// The controlled UI never connects to a server or a remote browser.
if (process.env.PW_TEST_CONNECT_WS_ENDPOINT || process.env.SELENIUM_REMOTE_URL)
  throw Error("A17 requires a local browser");
const output = process.env.A17_OUTPUT;
if (!output || !isAbsolute(output) || realpathSync(output) !== output ||
    (statSync(output).mode & 0o077) !== 0 || readdirSync(output).includes("results.json"))
  throw Error("A17_OUTPUT must be a private absolute directory");
export default defineConfig({
  testDir: "./e2e",
  testMatch: "runs-recovery.case.ts",
  retries: 0,
  workers: 1,
  timeout: 60_000,
  globalTimeout: 600_000,
  use: {
    browserName: "chromium", channel: "chromium", serviceWorkers: "block",
    viewport: { width: 1440, height: 980 }, screenshot: "only-on-failure",
  },
  outputDir: mkdtempSync(join(output, "pw-")),
  reporter: [["list"], ["json", { outputFile: join(output, "results.json") }]],
});
