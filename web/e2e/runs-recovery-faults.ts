// Expected notice strings come from §8.1, not the runtime's label lookup.
import { expect } from "@playwright/test";
import { detail, encode, lookup, ok, receipt, runs, submitted, test, type Language, type Recovery } from "./runs-recovery-harness";
import type { Fault } from "./fixtures/runs-recovery-storage";

const notices = {
  unknown: ["Recovery storage cannot be read; new submissions are blocked.", "복구 저장소를 읽을 수 없어 새 제출이 차단되었습니다."],
  invalid: ["Invalid recovery data retained; explicit recovery required.", "잘못된 복구 데이터를 보존했습니다. 명시적 복구가 필요합니다."],
  foreign: ["Recovery identity conflict; nothing was overwritten.", "복구 식별자 충돌로 덮어쓰지 않았습니다."],
  memory: ["Recovery is memory-only; reload loses it.", "메모리에서만 복구할 수 있으며 새로고침하면 잃습니다."],
  unsaved: ["Latest verification is not saved; reload restores only the saved checkpoint.", "최신 확인은 저장되지 않았으며 새로고침하면 저장된 확인 지점만 복원됩니다."],
  held: ["Run verified; receipt clearing unconfirmed. New submissions remain blocked.", "실행을 확인했지만 복구 기록 해제는 미확인입니다. 새 제출은 계속 차단됩니다."],
} as const;
const note = (ui: Recovery, name: keyof typeof notices) =>
  ui.page.getByText(notices[name][ui.locale === "en" ? 0 : 1], { exact: true });
const blocked = (f: Fault): f is "unknown" | "invalid" | "foreign" =>
  f === "unknown" || f === "invalid" || f === "foreign";

export function storageCases(lang: Language) {
  for (const fault of ["before", "after", "corrupt", "version", "overlimit", "digest"] as const) {
    test(`${lang} initial read ${fault}`, async ({ ui }) => {
      const readError = fault === "before" || fault === "after";
      const initial = JSON.parse(ui.receipts.initial);
      const raw = readError ? ui.receipts.initial : fault === "corrupt" ? "{" : fault === "version"
        ? encode({ ...initial, schema_version: 2 }) : fault === "overlimit" ? " ".repeat(2049)
          : encode({ ...initial, request_digest: "0".repeat(64) });
      await ui.open(lang, raw, readError ? fault : undefined);
      await ui.selectVersion();
      await expect(note(ui, readError ? "unknown" : "invalid")).toBeVisible();
      await expect(ui.start).toBeDisabled();
      await expect(ui.replay).toBeDisabled();
      await expect(ui.recover).toBeDisabled();
      const held = await ui.snapshot("blocked");
      expect(held.saved).toBe(raw);
      expect(held.changes).toEqual([]);
      expect(held.operations[0].fault).toBe(readError ? fault : undefined);
      // Simulate explicit out-of-band repair only in this owned tab.
      if (!readError) await ui.page.evaluate(() => window.recoveryProbe.replace(null));
      await ui.recheck.click();
      if (readError) {
        await expect(ui.recover).toBeEnabled();
        await expect(ui.start).toBeDisabled();
      } else await expect(ui.start).toBeEnabled();
      const checked = await ui.snapshot("rechecked");
      expect(checked.changes).toEqual([]);
      expect(checked.saved).toBe(readError ? raw : null);
      expect(ui.calls).toEqual([]);
    });
  }

  for (const op of ["set", "update", "remove"] as const) {
    for (const effect of ["before", "after", "silent", "unknown", "invalid", "foreign", "null"] as const) {
      if (op === "remove" && effect === "null") continue;
      test(`${lang} ${op} ${effect}`, async ({ ui }) => {
        await ui.open(lang);
        await ui.selectVersion();
        await ui.fault(op, effect);
        const noSend = op === "set" && blocked(effect);
        const posts = noSend ? 0 : 1;
        let d = ui.sample.queued;
        if (!noSend) ui.respond(runs, raw => {
          d = submitted(d, raw);
          return ok(d, 202);
        }, "POST");
        const read = noSend ? null : ui.hold(detail(d));
        await ui.start.click();
        if (read) await read.arrived;
        else await expect(ui.recover).toBeEnabled();
        if (op === "remove") {
          expect((await ui.snapshot("before removal")).saved).toBe(receipt(d, true));
          read!.release(ok(d));
          if (effect === "after") await expect(ui.verified).toBeVisible();
          else await expect(ui.recover).toBeEnabled();
        }
        const current = await ui.snapshot("effect");
        const change = current.changes.find(e => e.fault === effect);
        expect(change?.op).toBe(op);
        expect(current.fault).toBeUndefined();
        const memory = op === "set" && !blocked(effect) && effect !== "after";
        expect(current.changes.map(e => e.op)).toEqual(op === "remove"
          ? ["set", "update", "update", "remove"] : memory || noSend ? ["set"] : ["set", "update"]);
        expect(ui.posts).toHaveLength(posts);
        if (!noSend) {
          const sent = current.dispatches.find(e => e.method === "POST")!;
          expect(sent.saved).toBe(memory ? null : receipt(d));
          expect(current.operations[sent.storageOperations - 1]).toMatchObject({ op: "read", after: sent.saved });
          expect(current.dispatches.at(-1)?.saved).toBe(current.changes[op === "remove" ? 1 : current.changes.length - 1].after);
        }
        if (effect === "after" && op === "remove") {
          await expect(ui.start).toBeEnabled();
          expect(current.saved).toBeNull();
          return;
        }
        await expect(ui.start).toBeDisabled();
        if (blocked(effect)) {
          await expect(note(ui, effect)).toBeVisible();
          await expect(ui.replay).toBeDisabled();
          if (effect === "foreign") expect(current.saved).toBe(receipt(ui.sample.other));
          if (effect === "invalid") expect(current.saved).toBe("{");
          if (effect === "unknown") expect(current.operations.at(-1)?.fault).toBe("before");
          if (noSend) expect(ui.calls).toHaveLength(0);
          if (op === "update") read!.release(ok(d));
          await expect(ui.recover).toBeEnabled();
          const after = await ui.snapshot("blocked after read");
          expect(after.saved).toBe(current.saved);
          expect(after.changes).toEqual(current.changes);
          await expect(ui.verified).toHaveCount(0);
          await expect(ui.start).toBeDisabled();
          if (effect === "unknown") {
            await ui.recheck.click();
            await expect(ui.replay).toBeEnabled();
            await expect(ui.start).toBeDisabled();
            expect(ui.posts).toHaveLength(posts);
          }
          return;
        }
        if (op === "remove") {
          await expect(note(ui, "held")).toBeVisible();
          expect(current.saved).toBe(receipt(d, true));
          await ui.recheck.click();
          expect((await ui.snapshot("no blind removal")).changes.filter(e => e.op === "remove")).toHaveLength(1);
          ui.respond(detail(d), ok(d));
          await ui.recover.click();
          await expect(ui.verified).toBeVisible();
          expect((await ui.snapshot("cleared")).saved).toBeNull();
          return;
        }
        if (effect === "after") {
          expect(current.saved).toBe(receipt(d, true));
          await expect(note(ui, "memory")).toHaveCount(0);
          await expect(note(ui, "unsaved")).toHaveCount(0);
        } else {
          await expect(note(ui, memory ? "memory" : "unsaved")).toBeVisible();
          expect(current.saved).toBe(memory || effect === "null" ? null : receipt(d));
        }
        read!.release(ui.missing);
        await expect(ui.recover).toBeEnabled();
        await expect(ui.start).toBeDisabled();
        expect((await ui.snapshot("after 404")).changes).toEqual(current.changes);
        if (effect === "before") {
          if (!memory) ui.respond(lookup(d), ui.missing);
          await ui.reload();
          if (memory) {
            await ui.selectVersion();
            await expect(ui.start).toBeEnabled();
            await expect(ui.recover).toHaveCount(0);
          } else {
            await expect(ui.recover).toBeEnabled();
            expect(ui.calls.at(-1)?.path).toBe(lookup(d));
          }
          expect((await ui.snapshot("only saved state survives")).changes).toEqual([]);
        } else {
          await ui.recheck.click();
          await expect.poll(async () => ui.page.evaluate(() => window.recoveryProbe.value())).toBe(receipt(d, true));
          await expect(ui.start).toBeDisabled();
          ui.respond(detail(d), ok(d));
          await ui.recover.click();
          await expect(ui.start).toBeEnabled();
          expect((await ui.snapshot("explicit retry")).saved).toBeNull();
        }
        expect(ui.posts).toHaveLength(1);
      });
    }
  }

  for (const kind of ["advanced", "foreign", "conflict"] as const) {
    test(`${lang} interleaved ${kind} checkpoint`, async ({ ui }) => {
      ui.respond(detail(ui.sample.queued), ui.missing);
      await ui.open(lang, ui.receipts.queued);
      await expect(ui.recover).toBeEnabled();
      const competing = kind === "advanced" ? ui.receipts.terminal : kind === "foreign"
        ? receipt(ui.sample.other, true) : receipt(ui.sample.revision, true);
      await ui.page.evaluate(raw => window.recoveryProbe.replace(raw), competing);
      await ui.recheck.click();
      await expect(note(ui, "foreign")).toBeVisible();
      await expect(ui.replay).toBeDisabled();
      await expect(ui.recover).toBeEnabled();
      ui.respond(detail(ui.sample.queued), ok(ui.sample.queued));
      await ui.recover.click();
      await expect.poll(() => ui.calls.length).toBe(2);
      await expect(ui.recover).toBeEnabled();
      const snapshot = await ui.snapshot("foreign remains");
      expect(snapshot.saved).toBe(competing);
      expect(snapshot.changes).toEqual([]);
      expect(ui.posts).toHaveLength(0);
    });
  }
}
