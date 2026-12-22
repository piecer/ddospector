// Real browser POST/GETs. Only the named consumer delivery barriers withhold replies.
import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "vite";
import { Pipeline } from "./runs-pipeline";
import { parseReceipt } from "../src/pages/runs/receipt";
import { canonical, parseJSON } from "../src/pages/scenarios/json";
import type { Detail } from "../src/pages/runs/types";

const out = process.env.I3_WEB_OUTPUT!;
const runs = "/api/v1/offline-runs";
const path = (d: Detail) => runs + "/" + d.run.id;

// Refuse an old dist even if it could otherwise satisfy every DOM assertion.
async function bindBuild() {
  const root = join(import.meta.dirname, "..");
  const result = await build({ root, configFile: false, envDir: false, publicDir: false,
    logLevel: "error", build: { write: false } });
  const built = Array.isArray(result) ? result[0] : result;
  if (!("output" in built)) throw Error("No application bundle");
  const files: Record<string, string> = {};
  for (const part of built.output) {
    const data = Buffer.from(part.type === "chunk" ? part.code : part.source);
    expect(readFileSync(join(root, "dist", part.fileName)).equals(data), part.fileName).toBe(true);
    files["web/dist/" + part.fileName] = createHash("sha256").update(data).digest("hex");
  }
  writeFileSync(join(out, "build.json"), JSON.stringify(files), { flag: "wx" });
}

async function submit(ui: Pipeline, index: number, drop: boolean) {
  const early = ui.seed.order === "held" && index === 1;
  if (drop) await ui.page.evaluate(early => { window.pipeline.gate = early ? "ack" : "drop"; }, early);
  await ui.mutate(ui.start, runs);
  const body = await ui.sample(runs, index);
  const queued = parseJSON(body) as Detail;
  expect(queued.run.state).toBe("QUEUED");
  expect(queued.run.ordinal).toBe(index + 1);
  expect(queued.snapshot.scenario).toEqual(ui.seed.scenario);
  if (early) {
    // The harness knows A's committed ID but the app has no checkpoint yet.
    // A direct read now is ordinary, independent of the serialized receipt turn.
    const page = ui.page;
    await page.waitForFunction(() => !!window.pipeline.releaseAck);
    const initial = await ui.receipt();
    expect((await parseReceipt(initial!)).checkpoint).toBeNull();
    await page.evaluate(() => { window.pipeline.gate = "late"; });
    await page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"), { exact: true }).fill(queued.run.id);
    await ui.button("Read run", "실행 읽기").click();
    await page.waitForFunction(() => !!window.pipeline.releaseLate);
    expect(await ui.sample(path(queued), 0)).toBe(body);
    expect(await ui.receipt()).toBe(initial);
    await page.evaluate(() => { window.pipeline.gate = "drop"; window.pipeline.releaseAck!(); });
  }
  expect(await ui.sample(path(queued), early ? 1 : 0)).toBe(body);
  if (drop) {
    await expect(ui.button("Retry saved request read", "저장된 요청 읽기 재시도")).toBeEnabled();
    await expect(ui.submitted).toHaveCount(0);
    await expect(ui.start).toBeDisabled();
    const held = await parseReceipt((await ui.receipt())!);
    expect(held.checkpoint?.run).toEqual(queued.run);
    expect(await ui.page.evaluate(() => window.pipeline.dropped)).toBe(true);
  } else {
    await expect(ui.submitted).toBeVisible();
    expect(await ui.receipt()).toBeNull();
  }
  return queued;
}

async function independentCancel(ui: Pipeline, a: Detail, b: Detail) {
  const page = ui.page;
  const before = await ui.record("held");
  const recovery = ui.button("Retry saved request read", "저장된 요청 읽기 재시도");
  await page.evaluate(() => { window.pipeline.gate = "hold"; });
  await recovery.click();
  await page.waitForFunction(() => !!window.pipeline.release);
  expect(await ui.sample(path(a), 2)).toBe(canonical(a));
  await expect(recovery).toBeDisabled();
  await ui.button(b.run.id).click();
  await ui.checkView(b);
  await ui.timeline(b);
  expect(await ui.sample(path(b), 1)).toBe(canonical(b));
  // No extra click between the first visible B detail and its next real poll.
  expect(await ui.sample(path(b), 2)).toBe(canonical(b));
  const polled = await ui.record("paired");
  expect(polled.saved).toBe(before.saved);
  expect(polled.changes).toEqual(before.changes);
  writeFileSync(join(out, "paired.ready"), "", { flag: "wx" });
  await expect.poll(() => existsSync(join(out, "paired.checked"))).toBe(true);
  await ui.mutate(ui.cancel, path(b) + "/cancel");
  const cancelled = parseJSON(await ui.sample(path(b) + "/cancel", 0)) as Detail;
  expect(cancelled.run.state).toBe("CANCELLED");
  await ui.checkView(cancelled);
  await ui.timeline(cancelled);
  const after = await ui.record("cancelled");
  expect(after.saved).toBe(before.saved);
  expect(after.changes).toEqual(before.changes);
  await expect(recovery).toBeDisabled();
  const row = ui.button(b.run.id);
  await row.focus();
  await row.evaluate(el => {
    window.pipeline.guard = new AbortController();
    el.addEventListener("blur", () => window.recoveryProbe.violations.push("late recovery moved focus"),
      { once: true, signal: window.pipeline.guard.signal });
  });
  await page.evaluate(() => window.pipeline.release!());
  await expect(ui.submitted).toBeVisible();
  await expect(row).toBeFocused();
  await ui.checkView(cancelled);
  const cleared = await ui.record("cleared");
  expect(cleared.late).toBe("held");
  expect(cleared.saved).toBeNull();
  expect(cleared.changes.slice(before.changes.length).map(e => e.op)).toEqual(["update", "remove"]);
  expect(cleared.dispatches).toEqual(after.dispatches);
  // Release the older direct-ID response only after the separate recovery
  // cleared A. Do not refocus B or cause another read to mask a late change.
  await page.evaluate(() => window.pipeline.releaseLate!());
  await page.waitForFunction(() => window.pipeline.consumed?.());
  await expect(row).toBeFocused();
  await ui.checkView(cancelled);
  await ui.timeline(cancelled);
  await expect(ui.submitted).toBeVisible();
  const settled = await ui.record("settled");
  expect(settled).toEqual({ ...cleared, late: "consumed" });
  await page.evaluate(() => window.pipeline.guard!.abort());
  const retry = ui.button("Retry run read", "실행 읽기 재시도");
  let count = cleared.samples.filter(s => s.path === path(b)).length;
  // Consumer negatives only: the server must answer every request with the same terminal B.
  for (const [label, raw] of [["stale", canonical(b)], ["foreign", canonical(a)], ["invalid", "{"]] as const) {
    await page.evaluate(input => { window.pipeline.inject = input; }, { label, raw, path: path(b) });
    await retry.click();
    expect(await ui.sample(path(b), count++)).toBe(canonical(cancelled));
    await ui.checkView(cancelled, page, true);
    await retry.click();
    expect(await ui.sample(path(b), count++)).toBe(canonical(cancelled));
    await ui.checkView(cancelled);
    await ui.timeline(cancelled);
    expect(await ui.receipt()).toBeNull();
  }
  await ui.submitted.click();
}

test("supervised OFFLINE pipeline and independent queued cancellation", async ({ page, context, browser }) => {
  const ui = new Pipeline(page, context);
  const order = ui.seed.order;
  expect(["normal", "cancel", "held"]).toContain(order);
  if (order === "normal" && ui.seed.source === "missing") await bindBuild();
  await ui.install(false);
  const response = await page.goto("/runs");
  expect(response?.headers()["x-replay-owner"]).toBe(ui.seed.owner);
  await expect(ui.button("Start run", "실행 시작")).toBeDisabled();
  await expect(page.getByText(ui.text("No OFFLINE runs yet", "아직 OFFLINE 실행 없음"))).toBeVisible();
  await page.getByLabel(ui.text("Saved scenario", "저장된 시나리오"), { exact: true }).selectOption(ui.seed.scenario.id);
  await expect(page.getByLabel(ui.text("Scenario version", "시나리오 버전"), { exact: true })).toHaveValue("2");
  const b = order === "held" ? await submit(ui, 0, false) : undefined;
  const a = await submit(ui, b ? 1 : 0, order !== "normal");
  // Deselect before refreshing the library: only the unavailable library,
  // not a second S01 revision-history request, is part of this observation.
  await page.getByLabel(ui.text("Saved scenario", "저장된 시나리오"), { exact: true }).selectOption("");
  await ui.button("Reload scenarios", "시나리오 새로고침").click();
  await ui.sourceAbsent();
  const sources = await page.evaluate(() => window.pipeline.sources);
  expect(sources.map(s => [s.path, s.status])).toEqual([
    ["/api/v1/scenarios?offset=0&limit=20", 200],
    ["/api/v1/scenarios/" + ui.seed.scenario.id, 200],
    ["/api/v1/scenarios?offset=0&limit=20", ui.lang === "ko" ? 503 : 200],
  ]);
  expect(JSON.parse(sources[0].raw).items).toEqual([ui.seed.scenario]);
  expect(JSON.parse(sources[1].raw).versions[1]).toEqual(ui.seed.scenario);
  await ui.button("Refresh runs", "실행 새로고침").click();
  await expect(ui.button(a.run.id)).toBeVisible();
  if (b) await independentCancel(ui, a, b);
  else if (order === "cancel") {
    // Select the held row itself: its GET resolves the receipt in the visible view.
    await ui.button(a.run.id).click();
    await expect(ui.submitted).toBeVisible();
  } else await ui.submitted.click();
  await ui.finish(a, order === "cancel");
  expect(ui.posts).toEqual(b ? [runs, runs, path(b) + "/cancel"] :
    order === "cancel" ? [runs, path(a) + "/cancel"] : [runs]);
  writeFileSync(join(out, "browser.json"), JSON.stringify({ version: browser.version(), order,
    source: ui.seed.source, errors: ui.errors }), { flag: "wx" });
});
