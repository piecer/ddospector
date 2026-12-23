/// <reference types="node" />
import { defineConfig } from "@playwright/test";
import { isAbsolute, join } from "node:path";
import { mkdtempSync, readdirSync, realpathSync, statSync } from "node:fs";

// Dedicated launcher; never adopt a workspace server or write to the default suite.
if (process.env.PW_TEST_CONNECT_WS_ENDPOINT || process.env.SELENIUM_REMOTE_URL)
  throw Error("A16 requires a local browser");
const output = process.env.A16_OUTPUT;
if (!output || !isAbsolute(output) || realpathSync(output) !== output ||
    (statSync(output).mode & 0o077) !== 0 ||
    readdirSync(output).some(name => name === "results.json" || name === "parity.json"))
  throw Error("A16_OUTPUT must name a new, private absolute directory");

export default defineConfig({
  testDir: "./e2e",
  testMatch: "runs-client.case.ts",
  retries: 0,
  workers: 1,
  use: { browserName: "chromium", channel: "chromium", serviceWorkers: "block" },
  // Playwright clears this directory at startup. Never adopt an existing path.
  outputDir: mkdtempSync(join(output, "pw-")),
  reporter: [["list"], ["json", { outputFile: join(output, "results.json") }]],
});
