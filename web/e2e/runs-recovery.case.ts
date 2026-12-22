// Real Chromium, controlled responses and storage exceptions. Not an A18 runtime proof.
import { expect } from "@playwright/test";
import { storageCases } from "./runs-recovery-faults";
import { observationCases } from "./runs-recovery-views";
import { raceCases } from "./runs-recovery-races";
import { detail, encode, lookup, ok, receipt, runs, submitted, test } from "./runs-recovery-harness";

for (const locale of ["en", "ko"] as const) {
  storageCases(locale);
  observationCases(locale);
  raceCases(locale);
  test(`${locale} dropped ACK, reload, retry and explicit same-key replay`, async ({ ui }) => {
    await ui.open(locale);
    await ui.selectVersion();
    const lost = ui.hold(runs, "POST");
    await ui.start.click();
    const raw = await lost.arrived;
    const d = submitted(ui.sample.queued, raw);
    const initial = receipt(d);
    const before = await ui.snapshot("before lost reply");
    expect(before.dispatches.at(-1)?.saved).toBe(initial);
    expect(before.operations.at(-1)).toMatchObject({ op: "read", after: initial });
    expect(before.changes.map(e => e.op)).toEqual(["set"]);
    await expect(ui.start).toBeDisabled();
    lost.release("drop");
    await expect(ui.replay).toBeEnabled();
    ui.respond(lookup(d), ui.missing);
    ui.sourceAvailable = false;
    await ui.reload();
    await expect(ui.recover).toBeEnabled();
    expect((await ui.snapshot("404")).saved).toBe(initial);
    expect(ui.posts).toHaveLength(1);
    ui.respond(runs, ok(d), "POST");
    const read = ui.hold(detail(d));
    await ui.replay.click();
    await read.arrived;
    const ack = await ui.snapshot("ack, GET pending");
    expect(ack.dispatches.at(-1)?.saved).toBe(receipt(d, true));
    expect(ack.saved).toBe(receipt(d, true));
    expect(ui.posts.map(r => r.body)).toEqual([raw, raw]);
    expect(raw).toBe(encode(JSON.parse(initial).request));
    await expect(ui.verified).toHaveCount(0);
    read.release(ok(d));
    await expect(ui.verified).toBeVisible();
    const resolved = await ui.snapshot("verified");
    expect(resolved.saved).toBeNull();
    expect(resolved.changes.map(e => e.op)).toEqual(["update", "update", "remove"]);
    expect(ui.calls.map(r => r.path)).toEqual([runs, lookup(d), runs, detail(d)]);
  });
}
