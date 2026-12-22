// Controlled interleavings through the rendered app. The tab clock drives the
// shipped transport/poll timers, never the producer's PostgreSQL clock.
import { expect } from "@playwright/test";
import type { Detail } from "../src/pages/runs/types";
import { detail, lookup, ok, receipt, runs, submitted, test, type Language, type Recovery } from "./runs-recovery-harness";

async function direct(ui: Recovery, id: string) {
  const field = ui.page.getByLabel(ui.text("Read a run by exact ID", "정확한 ID로 실행 읽기"), { exact: true });
  await field.fill(id);
  await field.press("Enter");
}
async function poll(ui: Recovery, next: Detail) {
  const before = ui.calls.length;
  ui.respond(detail(next), ok(next));
  await ui.page.clock.runFor(999);
  expect(ui.calls).toHaveLength(before);
  await ui.page.clock.runFor(1);
  await expect.poll(() => ui.calls.length).toBe(before + 1);
  await ui.state(next);
}
async function stale(ui: Recovery) {
  await expect(ui.page.locator(".runs-summary")).toContainText(ui.text("Stale", "오래됨"));
  await expect(ui.cancel).toBeDisabled();
  await expect(ui.retry).toBeEnabled();
}
async function switchLanguage(ui: Recovery) {
  ui.locale = ui.locale === "en" ? "ko" : "en";
  await ui.page.locator(".language-control select").selectOption(ui.locale);
  await expect(ui.page.locator("html")).toHaveAttribute("lang", ui.locale);
}
async function noChange(ui: Recovery, saved: string | null) {
  const row = await ui.snapshot("no receipt effects");
  expect(row.changes).toEqual([]);
  expect(row.saved).toBe(saved);
}

export function observationCases(lang: Language) {
  test(`${lang} history reselection binds a failed direct lookup`, async ({ ui, page }) => {
    const { queued: a, other: b } = ui.sample;
    ui.respond(lookup(a), ui.missing);
    await ui.open(lang, ui.receipts.initial);
    await expect(ui.recover).toBeEnabled();
    ui.respond(detail(a), ui.missing);
    await direct(ui, a.run.id);
    await expect(ui.retry).toBeEnabled();
    const foreign = { ...a, run: { ...a.run, request_id: b.run.request_id } };
    const repeated = ui.hold(detail(a));
    await ui.button(a.run.id).click();
    await repeated.arrived;
    repeated.release(ok(foreign));
    await expect(ui.retry).toBeEnabled();
    await expect(ui.cancel).toBeDisabled();
    await expect(page.locator(".runs-summary")).toHaveCount(0);
    await noChange(ui, ui.receipts.initial);
    ui.respond(detail(a), ok(a));
    await ui.retry.click();
    await ui.state(a);
    expect((await ui.snapshot("bound reselect")).saved).toBeNull();
    expect(ui.posts).toHaveLength(0);
  });

  test(`${lang} failed cancellation stays blocked through replay ACK and failed GET`, async ({ ui, page }) => {
    const b = ui.sample.other, url = detail(b), cancel = url + "/cancel";
    ui.respond(url, ui.missing);
    await ui.open(lang, receipt(b, true));
    await expect(ui.recover).toBeEnabled();
    await ui.fault("remove", "before");
    ui.respond(url, ok(b));
    await ui.button(b.run.id).click();
    await ui.state(b);
    await expect(ui.cancel).toBeEnabled();
    ui.respond(cancel, "drop", "POST");
    await ui.cancel.click();
    await stale(ui);
    ui.respond(runs, ok(b), "POST");
    const retry = ui.hold(url);
    await ui.replay.click();
    await retry.arrived;
    const before = await ui.snapshot("ACK alone");
    expect(before.saved).toBe(receipt(b, true));
    await expect(ui.cancel).toBeDisabled();
    await expect(page.locator(".runs-summary")).toContainText(ui.text("Stale", "오래됨"));
    await ui.cancel.evaluate(button => (button as HTMLButtonElement).click());
    retry.release(ui.missing);
    await expect(ui.recover).toBeEnabled();
    await stale(ui);
    await page.clock.fastForward(3000);
    expect(ui.posts.map(r => r.path)).toEqual([cancel, runs]);
    ui.respond(url, ok(b));
    await ui.retry.click();
    await expect(ui.cancel).toBeEnabled();
    expect((await ui.snapshot("confirmed by user GET")).saved).toBeNull();
    ui.respond(cancel, ok(ui.data.body("cancelled")), "POST");
    await ui.cancel.click();
    await ui.state(ui.data.body("cancelled"));
    expect(ui.posts.map(r => r.path)).toEqual([cancel, runs, cancel]);
  });

  test(`${lang} unsaved checkpoint survives a second removal fault`, async ({ ui, page }) => {
    const a = ui.sample.queued;
    ui.respond(lookup(a), ui.missing);
    await ui.open(lang, ui.receipts.initial);
    await expect(ui.recover).toBeEnabled();
    ui.respond(detail(a), ui.missing);
    await ui.button(a.run.id).click();
    await expect(ui.retry).toBeEnabled();
    await ui.fault("update", "before");
    ui.respond(runs, ok(a), "POST");
    const get = ui.hold(detail(a));
    await ui.replay.click();
    await get.arrived;
    const unsaved = page.getByText(/Latest verification is not saved|최신 확인은 저장되지/);
    await expect(unsaved).toBeVisible();
    await ui.fault("remove", "before");
    get.release(ok(a));
    await expect(ui.recover).toBeEnabled();
    await ui.state(a);
    await poll(ui, a);
    const held = await ui.snapshot("two faults and poll");
    expect(held.changes.map(e => [e.op, e.fault])).toEqual([["update", "before"], ["remove", "before"]]);
    expect(held.saved).toBe(ui.receipts.initial);
    await expect(unsaved).toBeVisible();
    const uncleared = page.getByText(/Run verified; receipt clearing unconfirmed|실행을 확인했지만 복구 기록 해제/);
    await expect(uncleared).toBeVisible();
    await ui.fault("update", "before");
    await ui.recheck.click();
    await expect.poll(() => page.evaluate(() => window.recoveryProbe.fault)).toBeUndefined();
    const failed = await ui.snapshot("failed recheck");
    expect(failed.changes.map(e => e.op)).toEqual(["update", "remove", "update"]);
    expect(failed.saved).toBe(ui.receipts.initial);
    await expect(unsaved).toBeVisible();
    await expect(uncleared).toBeVisible();
    await ui.recheck.click();
    await expect(unsaved).toHaveCount(0);
    await expect(uncleared).toBeVisible();
    expect((await ui.snapshot("saved not cleared")).saved).toBe(ui.receipts.queued);
    ui.respond(detail(a), ok(a));
    await ui.recover.click();
    await expect(ui.verified).toBeVisible();
    await expect(uncleared).toHaveCount(0);
    expect((await ui.snapshot("explicit resolution")).saved).toBeNull();
    expect(ui.posts.map(r => r.path)).toEqual([runs]);
  });

  test(`${lang} cold history, stale list and events, sticky terminal`, async ({ ui, page }) => {
    const { queued, terminal, other } = ui.sample;
    ui.sourceAvailable = false;
    await ui.open(lang);
    await expect(page.getByText(/Scenario source unavailable|시나리오 원본을 사용할 수 없습니다/)).toBeVisible();
    ui.respond(detail(queued), ok(terminal));
    const row = ui.button(queued.run.id);
    await row.click();
    await ui.state(terminal);
    await expect(row).toBeFocused();
    const timeline = page.locator(".runs-timeline li");
    await expect(timeline.locator("strong")).toHaveText(lang === "en" ? [
      "1. Queued", "2. Worker claimed", "3. Snapshot verified", "4. Manifest compiled",
      "5. Offline preparation complete; defense not evaluated",
    ] : ["1. 대기 중", "2. 작업자 할당", "3. 스냅샷 확인", "4. 매니페스트 작성", "5. 오프라인 준비 완료; 방어 결과 미평가"]);
    await expect(ui.cancel).toBeDisabled();
    await page.clock.fastForward(5000);
    expect(ui.calls).toHaveLength(1);
    ui.eventError = ui.listError = true;
    await ui.button("Reload events", "이벤트 새로고침").click();
    await expect(page.getByText(/Events unavailable|이벤트를 사용할 수 없습니다/)).toBeVisible();
    await ui.button("Refresh runs", "실행 새로고침").click();
    await expect(page.getByText(/Displayed history is stale|표시된 이력은 오래된/)).toBeVisible();
    await ui.state(terminal);
    for (const bad of [queued, other, ui.sample.changed]) {
      ui.respond(detail(terminal), ok(bad));
      await ui.retry.click();
      await stale(ui);
      await ui.state(terminal);
      ui.respond(detail(terminal), ok(terminal));
      await ui.retry.click();
      await expect(page.locator(".runs-summary")).not.toContainText(ui.text("Stale", "오래됨"));
      await ui.state(terminal);
    }
    expect(ui.eventReads).toHaveLength(2);
    expect(ui.posts).toHaveLength(0);
    await noChange(ui, null);
    await expect(ui.verified).toHaveCount(0);
  });

  test(`${lang} nonterminal verified GET clears only the receipt, not the observation`, async ({ ui, page }) => {
    const b = ui.sample.other, cancelled: Detail = ui.data.body("cancelled");
    ui.respond(detail(b), ui.missing);
    ui.sourceAvailable = false;
    await ui.open(lang, receipt(b, true));
    await expect(ui.recover).toBeEnabled();
    const ack = ui.hold(detail(b));
    await ui.button(b.run.id).click();
    await ack.arrived;
    await expect(ui.cancel).toBeDisabled();
    expect((await ui.snapshot("bound")).saved).toBe(receipt(b, true));
    ack.release(ok(b));
    await ui.state(b);
    const cleared = await ui.snapshot("clear");
    expect(cleared.saved).toBeNull();
    expect(cleared.changes.map(e => e.op)).toEqual(["update", "remove"]);
    await poll(ui, b);
    // Same immutable tuple and event count, but a conflicting timestamp is
    // tested below on a progressed record, independently of the list fence.
    const changed = { ...b, run: { ...b.run, ordinal: 3 } };
    ui.respond(detail(b), ok(changed));
    await page.clock.runFor(1000);
    await stale(ui);
    await ui.state(b);
    ui.respond(detail(b), ok(b));
    await ui.retry.click();
    await expect(ui.cancel).toBeEnabled();
    ui.respond(detail(b) + "/cancel", ok(cancelled), "POST");
    await ui.cancel.click();
    await ui.state(cancelled);
    await expect(ui.cancel).toBeDisabled();
    expect((await ui.snapshot("ordinary")).changes).toEqual(cleared.changes);
    const count = ui.calls.length;
    await ui.reload();
    expect(ui.calls).toHaveLength(count);
    await expect(ui.verified).toHaveCount(0);
    await expect(ui.recover).toHaveCount(0);
    // Deliberately older control: no in-document terminal pin survives reload.
    ui.respond(detail(b), ok(b));
    await direct(ui, b.run.id);
    await ui.state(b);
    await expect(page.getByText(/Observations are not proof|관찰은 원래 제출 의도/)).toBeVisible();
    await noChange(ui, null);
    expect(ui.posts.map(r => r.path)).toEqual([detail(b) + "/cancel"]);
  });

  for (const mode of ["terminal", "pending", "timeout"] as const) {
    test(`${lang} held A, independent B cancellation ${mode}`, async ({ ui, page }) => {
      const { queued: a, other, pending } = ui.sample;
      const b: Detail = mode === "pending" ? ui.data.body("before-pending") : other;
      const final: Detail = mode === "pending" ? pending : ui.data.body("cancelled");
      const held = receipt(a, true);
      const recovery = ui.hold(detail(a));
      ui.sourceAvailable = false;
      await ui.open(lang, held);
      await recovery.arrived;
      ui.respond(detail(b), ok(b));
      await direct(ui, b.run.id);
      await ui.state(b);
      await poll(ui, b);
      expect(ui.eventReads).toHaveLength(1);
      await expect(ui.cancel).toBeEnabled();
      const cancel = ui.hold(detail(b) + "/cancel", "POST");
      await ui.cancel.click();
      expect(await cancel.arrived).toBe("{}");
      const busy = ui.button("Requesting cancellation…", "취소 요청 중…");
      await expect(busy).toBeDisabled();
      const box = await busy.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
      expect(ui.posts).toHaveLength(1);
      await expect(ui.retry).toBeDisabled();
      await noChange(ui, held);
      recovery.release(ui.missing);
      await expect(ui.recover).toBeEnabled();
      if (mode === "timeout") {
        await page.clock.runFor(9999);
        await expect(ui.retry).toBeDisabled();
        await page.clock.runFor(1);
        await expect(page.getByText(/Cancellation unconfirmed|취소 확인 안 됨/)).toBeVisible();
        await stale(ui);
        expect((await ui.snapshot("expired")).dispatches.at(-1)?.aborted).toBe(true);
        cancel.release("drop");
        await page.clock.fastForward(5000);
        await ui.state(b);
        ui.respond(detail(b), ok(final));
        await ui.retry.click();
      } else cancel.release(ok(final, mode === "pending" ? 202 : 200));
      await ui.state(final);
      await expect(page.locator(".runs-summary h3")).toHaveText(mode === "pending"
        ? ui.text("Cancellation requested", "취소 요청됨") : ui.text("Cancelled", "취소됨"));
      expect(ui.posts.map(r => [r.path, r.body])).toEqual([[detail(b) + "/cancel", "{}"]]);
      expect(ui.calls.filter(r => r.path === detail(a))).toHaveLength(1);
      await noChange(ui, held);
    });
  }

  test(`${lang} one outstanding poll and deadline survive locale, list and same selection`, async ({ ui, page }) => {
    const b = ui.sample.other;
    await ui.open(lang);
    ui.respond(detail(b), ok(b));
    await ui.button(b.run.id).click();
    await ui.state(b);
    const slow = ui.hold(detail(b));
    await page.clock.runFor(999);
    expect(ui.calls).toHaveLength(1);
    await page.clock.runFor(1);
    await slow.arrived;
    await page.clock.runFor(3000);
    await expect(ui.retry).toBeDisabled();
    expect(ui.calls).toHaveLength(2);
    slow.release(ok(b));
    await ui.state(b);
    const last = ui.hold(detail(b));
    await page.clock.fastForward(295_000);
    await last.arrived;
    last.release(ok(b));
    await ui.state(b);
    await switchLanguage(ui);
    await ui.button(b.run.id).click();
    const refresh = ui.button("Refresh runs", "실행 새로고침");
    const loaded = page.waitForResponse(r => r.url().endsWith(`${runs}?after=0&limit=20`));
    await refresh.click();
    await loaded;
    await expect(refresh).toBeEnabled();
    await page.clock.runFor(999);
    await expect(page.getByText(/Automatic observation budget ended|자동 관찰 시간이 끝났습니다/)).toHaveCount(0);
    await page.clock.runFor(1);
    await expect(page.getByText(/Automatic observation budget ended|자동 관찰 시간이 끝났습니다/)).toBeVisible();
    const reads = (await ui.snapshot("deadline")).dispatches.filter(r => r.path === detail(b));
    expect(reads.map(r => r.at - reads[0].at)).toEqual([0, 1000, 299_000]);
    ui.respond(detail(b), ok(b));
    await ui.retry.click();
    await expect.poll(() => ui.calls.length).toBe(4);
    await ui.state(b);
    await page.clock.fastForward(60_000);
    expect(ui.calls).toHaveLength(4);
    expect(ui.eventReads).toHaveLength(1);
    expect(ui.posts).toEqual([]);
    await noChange(ui, null);
  });

  test(`${lang} held terminal rejects regression until an exact retry`, async ({ ui, page }) => {
    const { queued, terminal } = ui.sample;
    ui.respond(detail(queued), ok(queued));
    await ui.open(lang, ui.receipts.terminal);
    await expect(ui.recover).toBeEnabled();
    await noChange(ui, ui.receipts.terminal);
    ui.respond(detail(queued), ok(queued));
    await ui.button(queued.run.id).click();
    await expect(page.getByText(/Details unavailable|상세 정보를 사용할 수 없습니다/)).toBeVisible();
    await expect(ui.cancel).toBeDisabled();
    await noChange(ui, ui.receipts.terminal);
    ui.respond(detail(queued), ok(terminal));
    await ui.retry.click();
    await ui.state(terminal);
    await expect(ui.verified).toBeVisible();
    expect((await ui.snapshot("exact terminal")).saved).toBeNull();
    expect(ui.posts).toHaveLength(0);
  });

  test(`${lang} cleared checkpoint rejects a same-ID older poll without a list`, async ({ ui, page }) => {
    const { running } = ui.sample;
    const earlier: Detail = ui.data.body("before-claim");
    const progressed = { ...running, run: { ...running.run, event_count: 3,
      updated_at: ui.sample.requeued.run.updated_at } };
    expect(progressed.run.updated_at).not.toBe(running.run.started_at);
    ui.respond(detail(running), ui.missing);
    await ui.open(lang, receipt(earlier, true));
    await expect(ui.recover).toBeEnabled();
    ui.respond(detail(running), ok(progressed));
    await direct(ui, running.run.id);
    await ui.state(progressed);
    const clear = await ui.snapshot("clear before poll");
    expect(clear.saved).toBeNull();
    expect(clear.changes[0].after).toBe(receipt(progressed, true));
    ui.respond(detail(running), ok(running));
    await page.clock.runFor(1000);
    await stale(ui);
    await ui.state(progressed);
    const conflict = { ...progressed, run: { ...progressed.run, updated_at: running.run.started_at! } };
    const again = ui.hold(detail(running));
    await ui.retry.click();
    await again.arrived;
    again.release(ok(conflict));
    await stale(ui);
    await ui.state(progressed);
    await page.clock.fastForward(4000);
    expect(ui.calls).toHaveLength(4);
    expect((await ui.snapshot("rejected regression")).changes).toEqual(clear.changes);
    expect(ui.posts).toHaveLength(0);
  });

  test(`${lang} uncleared receipt requires explicit retry, not poll or storage recheck`, async ({ ui, page }) => {
    const d = ui.sample.queued;
    ui.respond(detail(d), ui.missing);
    await ui.open(lang, ui.receipts.queued);
    await expect(ui.recover).toBeEnabled();
    await ui.fault("remove", "before");
    ui.respond(detail(d), ok(d));
    await ui.button(d.run.id).click();
    await ui.state(d);
    const removal = await ui.snapshot("remove threw");
    expect(removal.changes.map(c => c.op)).toEqual(["update", "remove"]);
    await poll(ui, d);
    await ui.recheck.click();
    await expect(page.getByText(/Run verified; receipt clearing unconfirmed|실행을 확인했지만 복구 기록 해제/)).toBeVisible();
    const rechecked = await ui.snapshot("no blind clear");
    expect(rechecked.saved).toBe(ui.receipts.queued);
    expect(rechecked.changes.filter(c => c.op === "remove")).toHaveLength(1);
    ui.respond(detail(d), ok(d));
    await ui.retry.click();
    await expect(ui.verified).toBeVisible();
    expect((await ui.snapshot("explicit GET")).saved).toBeNull();
    expect(ui.posts).toEqual([]);
  });

  for (const when of ["captured", "acquired", "retired"] as const) {
    test(`${lang} ordinary lookup discovers ${when} submission`, async ({ ui, page }) => {
      const d = ui.sample.queued;
      if (when !== "acquired") ui.respond(lookup(d), ui.missing);
      await ui.open(lang, when === "acquired" ? null : ui.receipts.initial);
      if (when !== "acquired") await expect(ui.recover).toBeEnabled();
      const pending = ui.hold(detail(d));
      await direct(ui, d.run.id);
      await pending.arrived;
      let next = d;
      if (when === "acquired") {
        await ui.selectVersion();
        const lost = ui.hold(runs, "POST");
        await ui.start.click();
        next = submitted(d, await lost.arrived);
        lost.release("drop");
        await expect(ui.recover).toBeEnabled();
      } else if (when === "retired") {
        ui.respond(lookup(d), ok(d));
        await ui.recover.click();
        await expect(ui.verified).toBeVisible();
      }
      const before = await ui.snapshot("before settlement");
      const calls = ui.calls.length;
      pending.release(ok(next));
      await expect(ui.retry).toBeEnabled();
      await page.clock.fastForward(3000);
      expect(ui.calls).toHaveLength(calls);
      const after = await ui.snapshot("discarded");
      expect(after.changes).toEqual(before.changes);
      expect(after.saved).toBe(before.saved);
      if (when === "retired") {
        // The saved GET itself published into this view before the older callback.
        await stale(ui);
        await ui.state(d);
        await expect(page.getByText(/Receipt-bound verification required|복구 기록에 연결된 확인/)).toHaveCount(0);
        ui.respond(detail(d), ok(d));
      } else {
        await expect(ui.cancel).toBeDisabled();
        await expect(page.getByText(/Receipt-bound verification required|복구 기록에 연결된 확인/)).toBeVisible();
        await expect(page.locator(".runs-summary")).toHaveCount(0);
        expect(after.saved).toBe(receipt(next));
        ui.respond(lookup(next), ok(next));
      }
      await ui.retry.click();
      await ui.state(next);
      expect((await ui.snapshot("correct selector")).saved).toBeNull();
      expect(ui.posts).toHaveLength(when === "acquired" ? 1 : 0);
    });
  }
}
