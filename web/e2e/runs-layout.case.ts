// Controlled, GET-only browser observations. No navigation or mutation reaches a server.
import { expect } from "@playwright/test";
import { detail, ok, runs, test } from "./runs-recovery-harness";
import { captured, center, fit, inspect, objective, original, reach, rowOutline, tableEdges } from "./runs-layout-checks";

const sizes = [[1440, 1000], [1024, 900], [390, 844], [780, 380]] as const;

test.afterEach(async ({ ui }) => { expect(ui.requests.every(r => r.method === "GET")).toBe(true); });

for (const locale of ["en", "ko"] as const) for (const [width, height] of sizes) {
  const prefix = `${locale} ${width}x${height}`;
  test(`${prefix} direct lookup closes while pending`, async ({ ui, page }, info) => {
    await page.setViewportSize({ width, height });
    await ui.open(locale);
    if (width > 760) {
      const active = page.locator('.navigation a[aria-current="page"][href="/runs"]');
      await reach(page, active);
      const inView = await active.evaluate(el => {
        const box = el.getBoundingClientRect(), nav = el.closest("nav")!.getBoundingClientRect();
        const style = getComputedStyle(el);
        const outline = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        return { outline, above: box.top - nav.top, below: nav.bottom - box.bottom,
          footer: document.querySelector(".sidebar-footer")!.getBoundingClientRect().top - box.bottom };
      });
      expect(Math.min(inView.above, inView.below, inView.footer), JSON.stringify(inView))
        .toBeGreaterThanOrEqual(inView.outline - .75);
      await page.screenshot({ path: info.outputPath("navigation.png") });
    }
    const d = ui.sample.queued;
    const row = ui.button(d.run.id);
    const close = ui.button("Close details", "상세 닫기");
    await reach(page, row);
    const queued = captured(ui, "queued");
    await page.keyboard.press("Enter");
    await inspect(ui, "queued", queued);
    await reach(page, close);
    await page.keyboard.press("Enter");
    await expect(row).toBeFocused();
    const input = page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"), { exact: true });
    await reach(page, input, true);
    await page.keyboard.type(d.run.id);
    const held = ui.hold(detail(d));
    await page.keyboard.press("Enter");
    await held.arrived;
    await reach(page, close);
    await page.keyboard.press("Enter");
    await expect(close).toHaveCount(0);
    await expect(input).toBeFocused();
    const delivered = page.waitForResponse(r => r.url().endsWith(detail(d)));
    held.release(ok(d));
    expect(await (await delivered).finished()).toBeNull();
    await expect(input).toBeFocused();
    await expect(close).toHaveCount(0);
    expect(ui.calls).toHaveLength(2);
    await ui.snapshot("direct-close", await fit(page));
  });

  test(`${prefix} states and ordered history`, async ({ ui, page }, info) => {
    await page.setViewportSize({ width, height });
    const order = ["terminal", "cancelled", "failed", "timed-out", "requeued", "pending"];
    ui.list = order.map(label => ui.data.body(label));
    expect(ui.list.map(d => d.run)).toEqual(ui.data.body("final-list").items);
    await ui.open(locale);
    const edges = await tableEdges(page);
    const close = ui.button("Close details", "상세 닫기");
    for (const [index, label] of order.entries()) {
      const row = ui.button(ui.list[index].run.id);
      await reach(page, row);
      await rowOutline(row);
      const sample = captured(ui, label);
      await page.keyboard.press("Enter");
      await inspect(ui, label, sample);
      if (label === "pending" || label === "failed") {
        await center(page.locator(".runs-summary"));
        await page.screenshot({ path: info.outputPath(`${label}.png`) });
      }
      await reach(page, close);
      await page.keyboard.press("Enter");
      await expect(row).toBeFocused();
    }
    expect(ui.calls).toHaveLength(order.length);
    expect(ui.eventReads).toHaveLength(order.length);
    await ui.snapshot("history", { ...await fit(page), ...edges });
  });

  test(`${prefix} full page and keyboard pagination`, async ({ ui, page }) => {
    await page.setViewportSize({ width, height });
    // Controlled pages assembled from captured summaries, not a claim that
    // the producer returned this pagination envelope.
    ui.list = ["terminal", "cancelled", "failed", "timed-out", "requeued", "pending", "ack-readback",
      ...Array.from({ length: 13 }, (_, i) => `release-${i}`), "retain-21"].map(label => ui.data.body(label));
    await ui.open(locale);
    const next = ui.button("Next runs", "다음 실행"), previous = ui.button("Previous runs", "이전 실행");
    const rows = page.locator(".runs-table tbody tr button");
    const ids = ui.list.map(d => d.run.id);
    await expect(rows).toHaveText(ids.slice(0, 20));
    await expect(previous).toBeDisabled();
    await reach(page, ui.button("Refresh runs", "실행 새로고침"));
    await reach(page, page.locator(".runs-page .table-wrap"));
    for (const id of ids.slice(0, 20)) {
      const row = ui.button(id);
      expect(await reach(page, row)).toBe(1);
      await rowOutline(row);
    }
    for (const after of [20, 0]) {
      const items = ui.list.slice(after, after + 20).map(d => d.run);
      ui.respond(`${runs}?after=${after}&limit=20&through=21`, ok({
        schema_version: 1, after, limit: 20, next_after: after ? null : 20, through: 21, total: 21, items,
      }));
      await reach(page, after ? next : previous);
      await page.keyboard.press("Enter");
      await expect(rows).toHaveText(items.map(r => r.id));
      await expect(next).toBeEnabled({ enabled: after === 0 });
      await expect(previous).toBeEnabled({ enabled: after === 20 });
      await ui.snapshot(`page-${after}`, { ...await fit(page), ids: await rows.allTextContents() });
    }
    expect(ui.calls).toEqual([]);
  });

  test(`${prefix} running retry and stale detail`, async ({ ui, page }, info) => {
    await page.setViewportSize({ width, height });
    const d = ui.sample.running;
    ui.list = ["terminal", "cancelled", "failed", "timed-out", "running"].map(label => ui.data.body(label));
    await ui.open(locale);
    await reach(page, ui.button(d.run.id));
    const sample = captured(ui, "running");
    await page.keyboard.press("Enter");
    await inspect(ui, "running", sample);
    const held = ui.hold(detail(d));
    await reach(page, ui.retry);
    await page.keyboard.press("Enter");
    await held.arrived;
    await expect(ui.retry).toBeDisabled();
    await expect(ui.retry).toBeFocused();
    await page.keyboard.press("Space");
    await page.keyboard.press("Enter");
    held.release(ok(ui.data.body("unavailable"), 503));
    const stale = page.locator(".runs-summary").getByText(ui.text("Stale", "오래됨"), { exact: true });
    await expect(stale).toBeVisible();
    await expect(ui.retry).toBeFocused();
    await expect(ui.cancel).toBeDisabled();
    await ui.state(d);
    expect(ui.calls).toHaveLength(2);
    await ui.snapshot("stale", await fit(page));
    await page.screenshot({ path: info.outputPath("stale.png") });
    ui.respond(detail(d), ok(d));
    await page.keyboard.press("Enter");
    await expect(stale).toHaveCount(0);
    await expect(ui.retry).toBeFocused();
    await expect(ui.cancel).toBeEnabled();
    await reach(page, ui.cancel);
    const poll = ui.hold(detail(d));
    await page.clock.runFor(1000);
    await poll.arrived;
    await expect(ui.cancel).toBeDisabled();
    await expect(ui.cancel).toBeFocused({ timeout: 1500 });
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    poll.release(ok(d));
    await expect(ui.cancel).toBeEnabled();
    await expect(ui.cancel).toBeFocused();
    await ui.snapshot("poll-focus", { ...await fit(page), focused: await ui.cancel.evaluate(el => el === document.activeElement) });
    const language = page.getByRole("combobox", { name: /Interface language|화면 언어/ });
    await reach(page, language, true);
    for (const lang of [locale === "en" ? "ko" : "en", locale] as const) {
      await page.keyboard.press(lang === "ko" ? "End" : "Home");
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      await expect(page.locator(".runs-summary h3")).toHaveText(lang === "ko" ? "준비 중" : "Preparing");
      await expect(language).toBeFocused();
    }
    expect(ui.calls).toHaveLength(4);
    expect(ui.eventReads).toHaveLength(1);
    await ui.snapshot("locale-return", await fit(page));
  });

  for (const action of ["stay", "move", "select"] as const) {
    test(`${prefix} close before receipt clears ${action}`, async ({ ui, page }) => {
      await page.setViewportSize({ width, height });
      const a = ui.sample.queued, b = ui.data.body("cancelled");
      ui.list = [a, b];
      ui.respond(detail(a), ui.missing);
      await ui.open(locale, ui.receipts.queued);
      await expect(ui.recover).toBeEnabled();
      const pending = ui.button("View pending run", "보류된 실행 보기");
      const input = page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"));
      const close = ui.button("Close details", "상세 닫기");
      await reach(page, pending);
      const held = ui.hold(detail(a));
      await page.keyboard.press("Enter");
      await held.arrived;
      await reach(page, close);
      await page.keyboard.press("Enter");
      await expect(close).toHaveCount(0);
      await expect(pending).toBeFocused();
      expect((await ui.snapshot("closed-pending", await fit(page))).saved).toBe(ui.receipts.queued);
      const destination = action === "stay" ? input : action === "move"
        ? page.getByLabel(ui.text("Saved scenario", "저장된 시나리오"), { exact: true }) : ui.button(b.run.id);
      if (action === "move") await reach(page, destination);
      if (action === "select") {
        await reach(page, destination);
        captured(ui, "cancelled");
        await page.keyboard.press("Enter");
        await ui.state(b);
        await expect(page.locator(".runs-timeline li")).toHaveCount(b.run.event_count);
      }
      if (action !== "stay") await destination.evaluate(el => {
        el.addEventListener("blur", () => window.recoveryProbe.violations.push("lost focus"), { once: true });
      });
      held.release(ok(a));
      await expect(pending).toHaveCount(0);
      await expect(ui.verified).toBeVisible();
      await expect(destination).toBeFocused({ timeout: 1500 });
      if (action === "select") await ui.state(b);
      else await expect(close).toHaveCount(0);
      const final = await ui.snapshot(`cleared-${action}`, { ...await fit(page),
        target: await destination.evaluate(el => el === document.activeElement ? el.tagName : null) });
      expect(final.saved).toBeNull();
    });
  }

  test(`${prefix} receipt and retired invoker`, async ({ ui, page }, info) => {
    await page.setViewportSize({ width, height });
    const d = ui.sample.queued;
    ui.respond(detail(d), ui.missing);
    await ui.open(locale, ui.receipts.queued);
    await expect(ui.recover).toBeEnabled();
    await reach(page, ui.recover);
    const recovery = page.locator(".panel").filter({ has: ui.recover });
    const id = await original(recovery.getByText(d.run.request_id, { exact: true }), d.run.request_id);
    const digest = await original(recovery.getByText(d.run.scenario_digest, { exact: true }), d.run.scenario_digest);
    await reach(page, ui.replay);
    await reach(page, ui.recheck);
    const pending = ui.button("View pending run", "보류된 실행 보기");
    await reach(page, pending);
    expect((await ui.snapshot("receipt", { ...await fit(page), id, digest })).saved).toBe(ui.receipts.queued);
    await page.screenshot({ path: info.outputPath("receipt.png") });
    const close = ui.button("Close details", "상세 닫기");
    captured(ui, "queued");
    await page.keyboard.press("Enter");
    await ui.state(d);
    await expect(pending).toHaveCount(0);
    await expect(ui.verified).toBeVisible();
    await reach(page, close);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"))).toBeFocused();
    await reach(page, ui.verified, true);
    captured(ui, "queued");
    await page.keyboard.press("Enter");
    await ui.state(d);
    await reach(page, close);
    await page.keyboard.press("Enter");
    await expect(ui.verified).toBeFocused();
    expect((await ui.snapshot("submitted-close", await fit(page))).saved).toBeNull();
  });

  test(`${prefix} maximum source and record`, async ({ ui, page }, info) => {
    await page.setViewportSize({ width, height });
    const d = ui.sample.terminal, scenario = d.snapshot.scenario;
    ui.list = [d];
    await ui.open(locale);
    const select = page.getByLabel(ui.text("Saved scenario", "저장된 시나리오"), { exact: true });
    await reach(page, select);
    await page.keyboard.press("End");
    const version = page.getByLabel(ui.text("Scenario version", "시나리오 버전"), { exact: true });
    await expect(version).toHaveValue("2");
    await reach(page, version);
    for (const [key, index] of [["Home", 0], ["End", 1]] as const) {
      await page.keyboard.press(key);
      await expect(version).toHaveValue(String(index + 1));
      await expect(page.locator(".runs-form .runs-identity")).toContainText(ui.data.versions[index].digest);
    }
    await reach(page, ui.start);
    await expect(ui.start).toBeEnabled();
    const selected = page.locator(".runs-layout summary");
    await reach(page, selected);
    await page.keyboard.press("Enter");
    const preview = page.locator(".runs-layout .scenario-record");
    expect(await preview.locator("h3").first().textContent()).toBe(scenario.definition.name);
    await expect(preview).toContainText(scenario.digest);
    await page.keyboard.press("Enter");
    const row = ui.button(d.run.id);
    await reach(page, row);
    const focus = await rowOutline(row);
    await page.screenshot({ path: info.outputPath("history.png") });
    const sample = captured(ui, "terminal");
    await page.keyboard.press("Enter");
    await inspect(ui, "terminal", sample);
    const panel = page.locator(".panel").filter({ has: ui.retry });
    const summary = panel.locator("summary");
    await reach(page, summary.first());
    await page.keyboard.press("Enter");
    const record = panel.locator(".scenario-record");
    const literal = (s: string) => original(record.getByText(s, { exact: true }), s);
    const literals = [
      await original(row, d.run.id),
      await original(panel.locator("p.runs-identity").first(), d.run.id),
      await original(panel.getByText(d.run.request_id, { exact: true }), d.run.request_id),
      await original(panel.getByText(d.snapshot.digest, { exact: true }), d.snapshot.digest),
      await original(panel.locator("section p.runs-identity"), d.result!.digest),
      await literal(scenario.id), await literal(scenario.digest),
      await literal(scenario.target_snapshot.id), await literal(scenario.sink_snapshot.id),
      await literal(scenario.definition.pcap_asset!.sha256),
    ];
    const text = record.locator("dl").first().locator("dd").nth(4);
    const long = await objective(page, text, scenario.definition.objective);
    await page.screenshot({ path: info.outputPath("source.png") });
    await expect(summary.first()).toBeFocused();
    await page.keyboard.press("Enter");
    await reach(page, summary.last());
    await page.keyboard.press("Enter");
    const full = panel.locator("pre");
    await reach(page, full);
    expect(await full.textContent()).toBe(JSON.stringify(d, null, 2));
    const bounds = await full.evaluate(el => ({ overflow: el.scrollWidth - el.clientWidth,
      limit: el.scrollHeight - el.clientHeight, height: el.clientHeight }));
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    expect(bounds.limit).toBeGreaterThan(0);
    expect(bounds.height).toBeLessThanOrEqual(height - 64);
    for (const [key, offset] of [["Control+End", bounds.limit], ["Control+Home", 0]] as const) {
      await page.keyboard.press(key);
      await expect.poll(() => full.evaluate(el => el.scrollTop)).toBeCloseTo(offset, 0);
      await expect(full).toBeFocused();
      expect(await reach(page, full)).toBe(0);
    }
    await page.screenshot({ path: info.outputPath("record.png") });
    await page.keyboard.press("Shift+Tab");
    await expect(summary.last()).toBeFocused();
    await page.keyboard.press("Enter");
    await ui.snapshot("maximum", { ...await fit(page), literals, focus, long, bounds });
  });
}
