// Keep late replies on the actual fetch path, even when their view has gone.
import { expect } from "@playwright/test";
import { detail, lookup, ok, receipt, runs, submitted, test, type Language } from "./runs-recovery-harness";

export function raceCases(lang: Language) {
  test(`${lang} storage disabled throughout the document`, async ({ ui, page }) => {
    await ui.open(lang, null, "disabled");
    await ui.selectVersion();
    await expect(ui.start).toBeDisabled();
    await expect(ui.replay).toBeDisabled();
    await ui.recheck.click();
    await expect(page.getByText(/Recovery storage cannot be read|복구 저장소를 읽을 수 없어/)).toBeVisible();
    const b = ui.sample.other;
    ui.respond(detail(b), ok(b));
    await ui.button(b.run.id).click();
    await ui.state(b);
    expect(ui.posts).toHaveLength(0);
    const blocked = await ui.snapshot("storage denied");
    expect(blocked.deniedReads).toBe(2);
    expect(blocked.changes).toEqual([]);
    await expect(ui.start).toBeDisabled();
  });

  test(`${lang} late A after A clear and B acquisition`, async ({ ui, page }) => {
    const { queued: a, other: b } = ui.sample;
    ui.respond(lookup(a), ui.missing);
    await ui.open(lang, ui.receipts.initial);
    await expect(ui.recover).toBeEnabled();
    // Without a list row or checkpoint this first read is ordinary.
    const delayed = ui.hold(detail(a));
    await page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"), { exact: true }).fill(a.run.id);
    await ui.button("Read run", "실행 읽기").click();
    await delayed.arrived;
    ui.respond(lookup(a), ok(a));
    await ui.recover.click();
    await expect(ui.verified).toBeVisible();
    await ui.selectVersion();
    const next = ui.hold(runs, "POST");
    await ui.start.click();
    const held = submitted(b, await next.arrived);
    next.release("drop");
    await expect(ui.recover).toBeEnabled();
    const before = await ui.snapshot("A cleared, B acquired");
    expect(before.saved).toBe(receipt(held));
    expect(before.changes.map(e => e.op)).toEqual(["update", "remove", "set"]);
    const target = ui.button(b.run.id);
    await target.focus();
    delayed.release(ok(a));
    await expect(ui.retry).toBeEnabled();
    await expect(target).toBeFocused();
    await expect(ui.cancel).toBeDisabled();
    await page.clock.fastForward(3000);
    const after = await ui.snapshot("retired A cannot take B");
    expect(after.saved).toBe(before.saved);
    expect(after.changes).toEqual(before.changes);
    expect(ui.posts).toHaveLength(1);
    expect(ui.calls).toHaveLength(4);
  });

  for (const outcome of ["drop", "success"] as const) {
    test(`${lang} late ordinary A ${outcome} after B receipt and selection`, async ({ ui, page }) => {
      const { queued: a, other: b } = ui.sample;
      await ui.open(lang);
      await ui.selectVersion();
      const pending = ui.hold(detail(a));
      await ui.button(a.run.id).click();
      await pending.arrived;
      const create = ui.hold(runs, "POST");
      await ui.start.click();
      const next = submitted(b, await create.arrived);
      create.release("drop");
      await expect(ui.recover).toBeEnabled();
      ui.list = [a, next];
      await ui.button("Refresh runs", "실행 새로고침").click();
      await expect(ui.button("Refresh runs", "실행 새로고침")).toBeEnabled();
      ui.respond(detail(b), ui.missing);
      const row = ui.button(b.run.id);
      await row.click();
      await expect(ui.retry).toBeEnabled();
      await expect(row).toBeFocused();
      const before = await ui.snapshot("B held");
      expect(before.saved).toBe(receipt(next));
      await row.evaluate(button => {
        button.addEventListener("blur", () => { window.recoveryProbe.violations.push("lost focus"); }, { once: true });
      });
      const done = outcome === "drop"
        ? page.waitForEvent("requestfailed", r => r.url().endsWith(detail(a)))
        : page.waitForEvent("requestfinished", r => r.url().endsWith(detail(a)));
      pending.release(outcome === "drop" ? "drop" : ok(a));
      await done;
      await expect(row).toBeFocused();
      // Activate B's verification without moving focus or masking an A theft.
      ui.respond(lookup(next), ui.missing);
      await ui.recover.evaluate(button => (button as HTMLButtonElement).click());
      await expect.poll(() => ui.calls.length).toBe(4);
      await expect(ui.recover).toBeEnabled();
      await expect(row).toBeFocused();
      await expect(page.locator(".runs-page p.runs-identity").last()).toHaveText(b.run.id);
      await expect(page.locator(".runs-summary")).toHaveCount(0);
      const after = await ui.snapshot("A retired");
      expect(after.changes).toEqual(before.changes);
      expect(after.saved).toBe(before.saved);
      expect(ui.posts).toHaveLength(1);
    });
  }

  test(`${lang} queued A read is retired when saved recovery clears off-view`, async ({ ui, page }) => {
    const { queued: a, other: b } = ui.sample;
    const saved = ui.hold(detail(a));
    await ui.open(lang, ui.receipts.queued);
    await saved.arrived;
    await ui.button(a.run.id).click();
    await expect(ui.retry).toBeDisabled();
    ui.respond(detail(b), ok(b));
    const row = ui.button(b.run.id);
    await row.click();
    await ui.state(b);
    await expect(row).toBeFocused();
    expect((await ui.snapshot("prior to clear")).changes).toEqual([]);
    saved.release(ok(a));
    await expect(ui.verified).toBeVisible();
    await expect(row).toBeFocused();
    await ui.state(b);
    const after = await ui.snapshot("off-view A resolved");
    expect(after.saved).toBeNull();
    expect(after.changes.map(e => e.op)).toEqual(["update", "remove"]);
    expect(ui.calls.map(r => r.path)).toEqual([detail(a), detail(b)]);
    expect(ui.posts).toHaveLength(0);
    await page.getByRole("link", { name: ui.text("Overview", "워크스페이스"), exact: true }).click();
    await expect(page).toHaveURL(/\/overview$/);
    await page.clock.fastForward(5000);
    await page.locator('a[href="/runs"]').click();
    await ui.ready();
    await expect(page.locator(".runs-summary")).toHaveCount(0);
    expect(ui.calls).toHaveLength(2);
  });

  test(`${lang} pending create survives details close, locale switch and unmount`, async ({ ui, page }) => {
    const { queued: a, other: b } = ui.sample;
    await ui.open(lang);
    await ui.selectVersion();
    ui.respond(detail(b), ok(b));
    const row = ui.button(b.run.id);
    await row.click();
    await ui.state(b);
    const post = ui.hold(runs, "POST");
    await ui.start.click();
    const next = submitted(a, await post.arrived);
    await ui.button("Close details", "상세 닫기").click();
    await expect(row).toBeFocused();
    ui.locale = lang === "en" ? "ko" : "en";
    await page.locator(".language-control select").selectOption(ui.locale);
    await expect(ui.start).toBeDisabled();
    await page.locator('a[href="/overview"]').click();
    await expect(page).toHaveURL(/\/overview$/);
    const back = page.locator('a[href="/runs"]');
    await back.focus();
    const read = ui.hold(detail(next));
    post.release(ok(next, 202));
    await read.arrived;
    const ack = await ui.snapshot("unmounted acknowledgement");
    expect(ack.saved).toBe(receipt(next, true));
    expect(ack.dispatches.find(r => r.method === "POST")?.aborted).toBe(false);
    await expect(back).toBeFocused();
    read.release(ok(next));
    await expect.poll(() => page.evaluate(() => window.recoveryProbe.value())).toBeNull();
    await expect(back).toBeFocused();
    await back.click();
    await ui.ready();
    await expect(ui.verified).toBeVisible();
    await expect(ui.retry).toHaveCount(0);
    await page.clock.fastForward(3000);
    expect(ui.calls.map(r => r.path)).toEqual([detail(b), runs, detail(next)]);
    expect(ui.posts).toHaveLength(1);
  });

  for (const phase of ["create", "read"] as const) {
    test(`${lang} ${phase} timeout retains the intent without retry`, async ({ ui, page }) => {
      await ui.open(lang);
      await ui.selectVersion();
      const post = ui.hold(runs, "POST");
      await ui.start.click();
      const next = submitted(ui.sample.queued, await post.arrived);
      let waiting = post;
      if (phase === "read") {
        await page.clock.runFor(7000);
        waiting = ui.hold(detail(next));
        post.release(ok(next, 202));
        await waiting.arrived;
      }
      const control = receipt(next, phase === "read");
      await page.clock.runFor(9999);
      await expect(ui.recover).toBeDisabled();
      expect((await ui.snapshot("in flight")).saved).toBe(control);
      await page.clock.runFor(1);
      await expect(page.getByText(/The request timed out|요청 시간이 초과되었습니다/)).toBeVisible();
      const timed = await ui.snapshot("deadline");
      expect(timed.dispatches.at(-1)?.aborted).toBe(true);
      expect(timed.saved).toBe(control);
      waiting.release("drop");
      await page.clock.fastForward(15_000);
      await expect(ui.start).toBeDisabled();
      await expect(ui.verified).toHaveCount(0);
      expect(ui.posts).toHaveLength(1);
      ui.respond(phase === "read" ? detail(next) : lookup(next), ok(next));
      await ui.recover.click();
      await expect(ui.verified).toBeVisible();
      expect(ui.posts).toHaveLength(1);
      expect((await ui.snapshot("recovered")).saved).toBeNull();
    });
  }

  test(`${lang} failed matching A cannot downgrade or adopt a foreign run`, async ({ ui, page }) => {
    const { queued: a, changed, other: b } = ui.sample;
    ui.respond(detail(a), ui.missing);
    await ui.open(lang, ui.receipts.queued);
    await expect(ui.recover).toBeEnabled();
    ui.respond(detail(a), ok(changed));
    await ui.button(a.run.id).click();
    await expect(page.getByText(/Details unavailable|상세 정보를 사용할 수 없습니다/)).toBeVisible();
    await expect(ui.cancel).toBeDisabled();
    for (const candidate of [b, { ...a, run: { ...a.run, event_count: 0 } }]) {
      const reply = ui.hold(detail(a));
      await ui.retry.click();
      await reply.arrived;
      reply.release(ok(candidate));
      await expect(ui.retry).toBeEnabled();
      await expect(ui.cancel).toBeDisabled();
      await page.clock.fastForward(2000);
      const current = await ui.snapshot("retained");
      expect(current.saved).toBe(ui.receipts.queued);
      expect(current.changes).toEqual([]);
      await expect(page.locator(".runs-summary")).toHaveCount(0);
    }
    ui.respond(detail(a), ok(a));
    await ui.retry.click();
    await ui.state(a);
    const selected = ui.page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"), { exact: true });
    await selected.fill("invalid");
    await selected.press("Enter");
    await expect(page.getByText(/Enter the original lowercase|원본 소문자/)).toBeVisible();
    await ui.state(a);
    await expect(ui.cancel).toBeEnabled();
    expect(ui.posts).toHaveLength(0);
  });
}
