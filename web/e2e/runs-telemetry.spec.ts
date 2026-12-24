import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

// Verify that enabling the new report changes the actual downloaded artifact.
test("sample telemetry is opt-in, time aligned and distinct from capture-only results", async ({
  page,
}, info) => {
  await page.goto("/capture-trial?lang=ko");
  await page.getByLabel("입력 자료").selectOption("violation");
  const start = page.getByRole("button", { name: "비교 실행", exact: true });
  const report = page.getByRole("region", { name: "비교 보고서" });
  await start.click();
  await expect(report).toContainText("90.00%");
  const mode = page.getByRole("checkbox", { name: "종합 보고서" });
  await mode.check();
  await expect(report).toHaveCount(0);
  await start.click();
  await expect(report).toContainText("시험 관측 요약");
  await expect(report).toContainText("PCAP 비교는 관측 기록의 일치율에 한정됩니다.");
  await expect(report).toContainText("합성 예시");
  await expect(report).toContainText("75.00%");
  await expect(report).toContainText("92.50%");
  const save = page.waitForEvent("download");
  await page.getByRole("button", { name: "JSON 내려받기" }).click();
  const download = await save;
  const result = JSON.parse(readFileSync(await download.path(), "utf8"));
  expect(result).toMatchObject({
    kind: "local_trial_report_v1",
    defense_verdict: null,
    scenario_evaluation: "NOT_EVALUATED",
    capture: { kind: "local_pcap_comparison_v1", matched: 9, sample_id: "violation" },
    observations: {
      provenance: "SYNTHETIC",
      start_ms: 1700000000000,
      end_ms: 1700000000009,
      events: { detections: 1, blocks: 1, first_detection_ms: 4 },
      service: { successes: 3, failures: 1, success_bp: 7500, p95_ms: 650 },
      resources: { peak_cpu_bp: 9250, peak_memory_bp: 7000 },
      criteria: {
        detection: "WITHIN",
        availability: "OUTSIDE",
        latency: "OUTSIDE",
        cpu: "OUTSIDE",
        memory: "WITHIN",
      },
    },
  });
  await page.screenshot({ path: info.outputPath("integrated.png"), fullPage: true });
  await page.getByText("관측 구간과 기준 설정", { exact: true }).click();
  await page.getByLabel("CPU 상한 (%)", { exact: true }).fill("93");
  await expect(report).toHaveCount(0);
  await start.click();
  await expect(report).toContainText("92.50%");
  await expect(report.locator(".trial-metric").filter({ hasText: "CPU 최대" })).toContainText(
    "기준 이내",
  );
  const saved = page.waitForEvent("download");
  await page.getByRole("listitem").nth(1).getByRole("button").click();
  expect(JSON.parse(readFileSync(await (await saved).path(), "utf8"))).toEqual(result);
  await mode.uncheck();
  await expect(report).toHaveCount(0);
});

test("portable combined report keeps local CSV private and clears stale data", async ({
  page,
  context,
}, info) => {
  const html = info.outputPath("combined.html");
  execFileSync(process.execPath, ["build-capture.mjs", html], { timeout: 25000 });
  const url = pathToFileURL(html).href + "?lang=en";
  const faults: string[] = [];
  context.on("request", (r) => {
    if (r.url() !== url && !r.url().startsWith("blob:")) faults.push(r.method());
  });
  page.on("pageerror", (e) => faults.push(e.name));
  page.on("console", (m) => {
    if (m.type() === "error") faults.push(m.type());
  });
  page.on("websocket", () => faults.push("socket"));
  await context.setOffline(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const start = page.getByRole("button", { name: "Run comparison", exact: true });
  const report = page.getByRole("region", { name: "Comparison report" });
  await page.getByLabel("Input source").selectOption("files");
  for (const side of ["ingress", "egress"]) {
    const buffer = readFileSync(`public/evidence-samples-v1/complete-${side}.pcap`);
    buffer[40] ^= 1; // Change L2 only; keep timestamps and transport records intact.
    await page
      .getByLabel(new RegExp(side + " PCAP", "i"))
      .setInputFiles({
        name: `private-${side}.pcap`,
        mimeType: "application/octet-stream",
        buffer,
      });
  }
  await page.getByRole("checkbox", { name: "Combined report" }).check();
  await expect(start).toBeDisabled();
  const events = page.getByLabel("Device events CSV"),
    service = page.getByLabel("Service probes CSV"),
    resources = page.getByLabel("CPU and memory CSV");
  const input = (text: string) => ({
    name: "private.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(text),
  });
  await page.getByText("CSV templates and examples", { exact: true }).click();
  const template = page.waitForEvent("download");
  await page.getByRole("button", { name: "Service probes · Blank CSV" }).click();
  expect(readFileSync(await (await template).path(), "utf8")).toBe(
    "timestamp_ms,ok,latency_ms\r\n",
  );
  await events.setInputFiles(input("timestamp_ms,event\n1700000000001,BLOCK"));
  await start.click();
  await expect(report).toContainText("No DETECT record");
  await expect(report).toContainText("File not provided");
  const serviceFile = input(
    "timestamp_ms,ok,latency_ms\n1700000000000,1,31\n1700000000007,0,\n1700000000010,1,12\n",
  );
  await service.setInputFiles(serviceFile);
  await expect(report).toHaveCount(0);
  await resources.setInputFiles(input("timestamp_ms,cpu_pct,memory_pct\n1700000000004,10,15.5"));
  await start.click();
  await expect(report).toContainText("50.00%");
  await expect(report).toContainText("15.50%");
  await expect(report).toContainText("Unverified CSV");
  const download = page.waitForEvent("download");
  await report.getByRole("button", { name: "Download JSON" }).click();
  const raw = readFileSync(await (await download).path(), "utf8");
  expect(raw).not.toMatch(/private|timestamp_ms,|DETECT\b|BLOCK\b/);
  const exported = JSON.parse(raw);
  expect(exported.observations).toEqual({
    provenance: "UNVERIFIED",
    alignment: "INGRESS_EPOCH_MS_INCLUSIVE",
    start_ms: 1700000000000,
    end_ms: 1700000000009,
    limits: {
      tail_ms: 0,
      detection_ms: 1000,
      availability_pct: 99,
      latency_ms: 500,
      cpu_pct: 85,
      memory_pct: 90,
    },
    events: {
      state: "OBSERVED",
      detections: 0,
      blocks: 1,
      first_detection_ms: null,
      included: 1,
      excluded: 0,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      size_bytes: expect.any(Number),
    },
    service: {
      state: "OBSERVED",
      successes: 1,
      failures: 1,
      success_bp: 5000,
      p95_ms: 31,
      included: 2,
      excluded: 1,
      sha256: createHash("sha256").update(serviceFile.buffer).digest("hex"),
      size_bytes: serviceFile.buffer.length,
    },
    resources: {
      state: "OBSERVED",
      peak_cpu_bp: 1000,
      mean_cpu_bp: 1000,
      peak_memory_bp: 1550,
      mean_memory_bp: 1550,
      included: 1,
      excluded: 0,
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      size_bytes: expect.any(Number),
    },
    criteria: {
      detection: "UNKNOWN",
      availability: "OUTSIDE",
      latency: "WITHIN",
      cpu: "WITHIN",
      memory: "WITHIN",
    },
  });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("personal.png"), fullPage: true });
  await page.emulateMedia({ media: "print" });
  await expect(start).toBeHidden();
  await expect(report).toContainText("The PCAP comparison covers observed record matches only.");
  await expect(report).toContainText(exported.compared_at);
  await expect(report.locator("summary:visible")).toHaveCount(0);
  await expect(report.locator("dt").filter({ hasText: "Probe success" })).toBeVisible();
  await expect(page.getByRole("listitem")).toHaveCount(0);
  await page.emulateMedia({ media: "screen" });
  await resources.setInputFiles(
    input("timestamp_ms,cpu_pct,memory_pct\n1700000000004,10,private-token"),
  );
  await start.click();
  await expect(page.getByRole("alert")).toContainText("line 2");
  await expect(page.locator("body")).not.toContainText("private-token");
  await expect(report).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove CPU and memory CSV" })).toBeVisible();
  await page.getByRole("button", { name: "Remove CPU and memory CSV" }).click();
  await expect(resources).toHaveValue("");
  await start.click();
  await expect(report).toContainText("File not provided");
  await expect(report).toContainText("50.00%");
  await resources.setInputFiles({
    name: "large.csv",
    mimeType: "text/csv",
    buffer: Buffer.alloc(1048577),
  });
  await expect(start).toBeDisabled();
  await page.getByLabel("Ingress PCAP").setInputFiles([]);
  for (const field of [events, service, resources]) await expect(field).toHaveValue("");
  await page.getByRole("button", { name: "Clear session" }).click();
  await expect(page.getByRole("listitem")).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
  expect(faults).toEqual([]);
});

test("late combined results cannot replace a newer report or enter history", async ({ page }) => {
  // Hold delivery of actual worker output, not the file reads or worker computation.
  await page.addInitScript(() => {
    const held: (() => void)[] = [];
    Object.defineProperty(window, "heldTrialResults", { value: held });
    let created = 0;
    window.Worker = class extends Worker {
      constructor(url: URL | string, options?: WorkerOptions) {
        super(url, options);
        if (++created > 2) return;
        this.addEventListener("message", (event) => {
          const deliver = this.onmessage;
          if (!deliver) throw Error("Worker handler not installed");
          event.stopImmediatePropagation();
          held.push(() => deliver.call(this, event));
        });
      }
    };
  });
  await page.goto("/capture-trial?lang=en");
  const start = page.getByRole("button", { name: "Run comparison", exact: true });
  const report = page.getByRole("region", { name: "Comparison report" });
  const history = page.getByRole("listitem");
  const pending = () => page.evaluate(() => Reflect.get(window, "heldTrialResults").length);
  await page.getByRole("checkbox", { name: "Combined report" }).check();
  await start.click();
  await expect.poll(pending).toBe(1);
  await page.getByRole("button", { name: "Cancel comparison" }).click();
  await expect(start).toBeEnabled();
  await start.click();
  await expect.poll(pending).toBe(2);
  await page.getByText("Time window and limits", { exact: true }).click();
  await page.getByLabel("CPU limit (%)", { exact: true }).fill("90");
  await expect(start).toBeEnabled();
  await expect(history).toHaveCount(0);
  await page.getByLabel("Input source").selectOption("violation");
  await start.click();
  await expect(report).toContainText("75.00%");
  const current = await report.innerText();
  await page.evaluate(async () => {
    const held: (() => void)[] = Reflect.get(window, "heldTrialResults");
    for (const deliver of held.splice(0).reverse()) {
      deliver();
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    }
  });
  expect(await pending()).toBe(0);
  expect(await report.innerText()).toBe(current);
  await expect(history).toHaveCount(1);
  await expect(history).toContainText("Sample B");
});

test("catalogue PCAP bytes never replace attached CSV with example telemetry", async ({ page }) => {
  await page.goto("/capture-trial?lang=en");
  await page.getByLabel("Input source").selectOption("files");
  for (const side of ["ingress", "egress"]) {
    await page
      .getByLabel(new RegExp(side + " PCAP", "i"))
      .setInputFiles(`public/evidence-samples-v1/complete-${side}.pcap`);
  }
  await page.getByRole("checkbox", { name: "Combined report" }).check();
  const buffer = Buffer.from("timestamp_ms,ok,latency_ms\n1700000000000,0,\n");
  await page
    .getByLabel("Service probes CSV")
    .setInputFiles({ name: "local.csv", mimeType: "text/csv", buffer });
  await page.getByRole("button", { name: "Run comparison", exact: true }).click();
  const output = page.getByRole("region", { name: "Trial observations" });
  await expect(output).toContainText("Unverified CSV");
  await expect(output).toContainText("No successful probes");
  const saved = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download JSON" }).click();
  expect(JSON.parse(readFileSync(await (await saved).path(), "utf8"))).toMatchObject({
    capture: { sample_id: "complete", provenance: "SYNTHETIC" },
    observations: {
      provenance: "UNVERIFIED",
      service: {
        failures: 1,
        success_bp: 0,
        p95_ms: null,
        sha256: createHash("sha256").update(buffer).digest("hex"),
      },
      events: { state: "MISSING" },
      resources: { state: "MISSING" },
      criteria: {
        detection: "UNKNOWN",
        availability: "OUTSIDE",
        latency: "UNKNOWN",
        cpu: "UNKNOWN",
        memory: "UNKNOWN",
      },
    },
  });
});
