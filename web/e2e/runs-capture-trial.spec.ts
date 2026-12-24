import { expect, test } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

test("cancel once without submitting again when the sample read is held", async ({ page }) => {
  const url = "**/evidence-samples-v1/manifest.json";
  const reads: string[] = [],
    workers: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/evidence-samples-v1/")) reads.push(new URL(req.url()).pathname);
  });
  page.on("worker", (worker) => workers.push(worker.url()));
  await page.goto("/capture-trial?lang=en");
  await page.evaluate(() => {
    document.addEventListener(
      "submit",
      () => {
        document.body.dataset.submits = String(Number(document.body.dataset.submits ?? 0) + 1);
      },
      true,
    );
  });
  const start = page.getByRole("button", { name: "Run comparison" });
  const cancel = page.getByRole("button", { name: "Cancel comparison" });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(url, async (route) => {
    await paused;
    await route.continue();
  });
  try {
    const request = page.waitForRequest(url);
    await start.click();
    const held = await request;
    const retired = page.waitForEvent("requestfailed", (req) => req === held);
    await cancel.click();
    await retired;
    expect(await page.locator("body").getAttribute("data-submits")).toBe("1");
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(start).toBeEnabled();
  await expect(page.getByRole("region", { name: "Comparison report" })).toHaveCount(0);
  expect(reads).toEqual(["/evidence-samples-v1/manifest.json"]);
  expect(workers).toEqual([]);
  await start.click();
  await expect(page.getByRole("region", { name: "Comparison report" })).toContainText("100.00%");
  expect(workers).toHaveLength(1);
});

test("portable builder rejects an altered sample and never replaces a report", async () => {
  const info = test.info();
  // The isolated copy uses the exact builder and catalog, never modified shipped samples.
  const isolated = info.outputPath("private-input");
  const samples = resolve(isolated, "public/evidence-samples-v1");
  mkdirSync(samples, { recursive: true });
  mkdirSync(resolve(isolated, "src/pages/evidence"), { recursive: true });
  for (const path of ["build-capture.mjs", "package.json", "src/pages/evidence/catalog.ts"]) {
    copyFileSync(path, resolve(isolated, path));
  }
  const target = info.outputPath("unchanged.html");
  copyFileSync(
    "public/evidence-samples-v1/complete-egress.pcap",
    resolve(samples, "complete-ingress.pcap"),
  );
  const bad = spawnSync(process.execPath, [resolve(isolated, "build-capture.mjs"), target], {
    encoding: "utf8",
    timeout: 10000,
  });
  expect(bad.stderr).toContain("Invalid sample digest");
  expect(bad.status).toBe(1);
  expect(existsSync(target)).toBe(false);
  writeFileSync(target, "unchanged", { flag: "wx" });
  const existing = spawnSync(process.execPath, ["build-capture.mjs", target], {
    encoding: "utf8",
    timeout: 20000,
  });
  expect(existing.status).toBe(1);
  expect(existing.stderr).toContain("EEXIST");
  expect(readFileSync(target, "utf8")).toBe("unchanged");
});

test("portable comparison runs disconnected with bundled and personal captures", async ({
  page,
  context,
}, info) => {
  const target = info.outputPath("trial.html");
  execFileSync(process.execPath, ["build-capture.mjs", target], { timeout: 25000 });
  const requests: string[] = [],
    errors: string[] = [];
  context.on("request", (request) => {
    if (!/^(file|blob|data):/.test(request.url())) requests.push(request.method());
  });
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  await context.setOffline(true);
  await page.setViewportSize({ width: 780, height: 380 });
  await page.goto(pathToFileURL(target).href + "?lang=ko");
  const start = page.getByRole("button", { name: "비교 실행" });
  const report = page.getByRole("region", { name: "비교 보고서" });
  await start.focus();
  await page.keyboard.press("Enter");
  await expect(report).toContainText("100.00%");
  await page.getByLabel("입력 자료").selectOption("unknown");
  await start.click();
  await expect(report).toContainText("수집 범위 불명");
  await page.getByLabel("입력 자료").selectOption("files");
  for (const [label, side] of [
    ["유입", "ingress"],
    ["유출", "egress"],
  ]) {
    const bytes = readFileSync(`public/evidence-samples-v1/violation-${side}.pcap`);
    bytes[24] ^= 1; // Different capture timestamp, same transport records.
    await page
      .getByLabel(`${label} PCAP`)
      .setInputFiles({
        name: `private-${side}.pcap`,
        mimeType: "application/octet-stream",
        buffer: bytes,
      });
  }
  await start.click();
  await expect(report).toContainText("90.00%");
  await expect(report).toContainText("출처 미검증");
  await page.screenshot({ path: info.outputPath("portable.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.reload();
  await expect(start).toBeVisible();
  await expect(report).toHaveCount(0);
  await expect(page.getByRole("list")).toHaveCount(0);
  expect(errors).toEqual([]);
  expect(requests).toEqual([]);
});

for (const lang of ["ko", "en"] as const) {
  test(`compare actual capture bytes without a Run database (${lang})`, async ({
    page,
    context,
  }, info) => {
    const t = (en: string, ko: string) => (lang === "ko" ? ko : en);
    const unexpected: string[] = [];
    const workerModules = new Set([
      "/src/pages/runs/capture.worker.ts?worker_file&type=module",
      "/node_modules/vite/dist/client/env.mjs",
      "/src/pages/runs/capture.ts",
      "/src/pages/runs/telemetry.ts",
      "/src/lib/sha256.ts",
      "/src/pages/evidence/catalog.ts",
    ]);
    const sampleReads = ["manifest.json", "violation-ingress.pcap", "violation-egress.pcap"].map(
      (name) => `/evidence-samples-v1/${name}`,
    );
    let afterStart = false,
      localFiles = false;
    const observed: string[] = [];
    context.on("request", (request) => {
      const url = new URL(request.url());
      if (url.protocol === "blob:") return;
      const path = url.pathname + url.search;
      if (afterStart && !workerModules.has(path)) {
        if (localFiles || !sampleReads.includes(path)) unexpected.push(path);
        observed.push(path);
      }
      if (
        request.method() !== "GET" ||
        url.origin !== "http://127.0.0.1:5175" ||
        (url.pathname.startsWith("/api/") && request.frame() !== page.mainFrame())
      )
        unexpected.push(request.method() + " " + url.pathname);
    });
    await page.addInitScript((locale) => localStorage.setItem("aegis.locale", locale), lang);
    await page.goto("/runs");
    const link = page.getByRole("link", {
      name: t("Compare PCAP files", "PCAP 비교 시험"),
      exact: true,
    });
    await expect(link).toBeVisible();
    const opened = context.waitForEvent("page");
    await link.click();
    const trial = await opened;
    trial.on("pageerror", (error) => unexpected.push(error.message));
    await trial.setViewportSize(
      lang === "ko" ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    );
    await expect(trial.getByRole("heading", { level: 1 })).toHaveText(
      t("Compare PCAP files", "PCAP 비교 시험"),
    );
    const start = trial.getByRole("button", {
      name: t("Run comparison", "비교 실행"),
      exact: true,
    });
    await trial
      .getByLabel(t("Input source", "입력 자료"), { exact: true })
      .selectOption("violation");
    afterStart = true;
    await start.click();
    const report = trial.getByRole("region", { name: t("Comparison report", "비교 보고서") });
    await expect(report).toContainText("90.00%");
    await expect(report).toContainText(t("Outside range", "범위 밖"));
    await expect(report).toContainText(t("Synthetic", "합성 자료"));
    await trial.screenshot({ path: info.outputPath(`capture-${lang}.png`), fullPage: true });
    expect(await trial.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await trial.getByLabel(t("Minimum (%)", "최소 (%)"), { exact: true }).fill("90");
    await expect(report).toHaveCount(0);
    await start.click();
    await expect(report).toContainText(t("Within range", "범위 안"));
    await expect(
      trial.getByRole("list", { name: t("Recent comparisons", "최근 비교") }).getByRole("listitem"),
    ).toHaveCount(2);
    const save = trial.waitForEvent("download");
    await trial.getByRole("button", { name: t("Download JSON", "JSON 내려받기") }).click();
    const file = await save;
    expect(file.suggestedFilename()).toMatch(/^capture-comparison-.*\.json$/);
    const result = JSON.parse(readFileSync(await file.path(), "utf8"));
    expect(result).toMatchObject({
      matched: 9,
      ingress_only: 1,
      egress_only: 0,
      match_basis_points: 9000,
      range: { minimum: 90, maximum: 100 },
      comparison: "WITHIN_RANGE",
      sample_id: "violation",
      defense_verdict: null,
      scenario_evaluation: "NOT_EVALUATED",
    });
    expect(observed).toEqual([...sampleReads, ...sampleReads]);
    localFiles = true;
    await trial.getByLabel(t("Input source", "입력 자료"), { exact: true }).selectOption("files");
    const source = readFileSync(resolve("public/evidence-samples-v1/complete-ingress.pcap"));
    const privateName = "not-in-report.pcap";
    await trial.getByLabel(t("Ingress PCAP", "유입 PCAP"), { exact: true }).setInputFiles({
      name: privateName,
      mimeType: "application/octet-stream",
      buffer: source,
    });
    const output = trial.getByLabel(t("Egress PCAP", "유출 PCAP"), { exact: true });
    await output.setInputFiles({
      name: "empty.pcap",
      mimeType: "application/octet-stream",
      buffer: source.subarray(0, 24),
    });
    await start.click();
    await expect(report).toContainText("0.00%");
    await expect(report).toContainText(t("Unverified", "출처 미검증"));
    const custom = trial.waitForEvent("download");
    await trial.getByRole("button", { name: t("Download JSON", "JSON 내려받기") }).click();
    const raw = readFileSync(await (await custom).path(), "utf8");
    expect(raw).not.toContain(privateName);
    const exported = JSON.parse(raw);
    const keys = (value: object) => Object.keys(value).sort();
    expect(keys(exported)).toEqual([
      "kind", "scope", "method", "checksums_verified", "sample_id", "coverage", "provenance",
      "identical_files", "ingress", "egress", "matched", "ingress_only", "egress_only",
      "match_basis_points", "range", "comparison", "scenario_evaluation", "defense_verdict", "compared_at",
    ].sort());
    expect(exported.range).toEqual({ minimum: 90, maximum: 100 });
    for (const side of [exported.ingress, exported.egress]) {
      expect(keys(side)).toEqual([
        "size_bytes", "wire_bytes", "records", "tcp", "udp", "comparable", "excluded", "first_timestamp_ns",
        "last_timestamp_ns", "timestamps_ordered", "sha256", "unmatched_examples",
      ].sort());
      expect(side.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(exported.ingress.unmatched_examples).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(exported.egress.unmatched_examples).toEqual([]);
    expect(exported).toMatchObject({
      matched: 0,
      ingress_only: 10,
      sample_id: null,
      defense_verdict: null,
    });
    await output.setInputFiles({
      name: "cut.pcap",
      mimeType: "application/octet-stream",
      buffer: source.subarray(0, 29),
    });
    await start.click();
    await expect(trial.getByRole("alert")).toContainText(t("Egress", "유출"));
    await expect(report).toHaveCount(0);
    await trial.getByRole("button", { name: t("Clear session", "세션 비우기") }).click();
    await expect(
      trial.getByRole("list", { name: t("Recent comparisons", "최근 비교") }),
    ).toHaveCount(0);
    expect(unexpected).toEqual([]);
    await trial.close();
  });
}
