import type { Detail, Summary, Receipt, EventPage, RunEvent } from "./types";
import type { ReceiptStore } from "./storage";
import { parseDetail, requireValue, uuid } from "./wire";
import { bindList, compareDetail } from "./checkpoint";
import { terminal } from "./grammar";
import { RunError } from "./errors";
import { canonical } from "../scenarios/json";
import { checkEventPrefix } from "./pages";
export function matchesReceipt(
  receipt: Receipt | null,
  id: string,
  requestId?: string,
): boolean {
  return (
    !!receipt &&
    (receipt.checkpoint?.run.id === id ||
      receipt.request.request_id === requestId)
  );
}
export class RunObserver {
  readonly token = Symbol("run-view");
  readonly started = performance.now();
  detail: Detail | null = null;
  stale = false;
  active = true;
  reading = false;
  cancelling = false;
  error: string | null = null;
  // A refused ordinary response may select a retry mode, never a new run ID.
  recoveryEpoch: number | null = null;
  timer: ReturnType<typeof setTimeout> | null = null;
  private selected: Summary | null = null;
  constructor(
    public readonly id: string,
    summary: Summary | null = null,
  ) {
    requireValue(uuid(id));
    if (summary) this.bindSummary(summary);
  }
  get summary() {
    return this.selected;
  }
  bindSummary(summary: Summary) {
    requireValue(summary.id === this.id);
    if (this.selected) bindList(this.selected, summary);
    if (this.detail) bindList(summary, this.detail.run);
    // Selection can strengthen a direct-ID view, never replace a previous pin.
    this.selected ??= summary;
  }
  // Events can invalidate an old decision, but never publish a detail or a result.
  private observed: readonly RunEvent[] = [];
  get awaitingDetail() {
    return !!this.detail && this.observed.length > this.detail.run.event_count;
  }
  observeEvents(page: EventPage) {
    const run = this.detail?.run;
    requireValue(this.active && run && page.run_id === this.id);
    requireValue(page.after === 0 && page.items.length === page.total);
    requireValue(page.items[0].at === run.created_at);
    if (page.total < run.event_count) return "behind";
    checkEventPrefix(run, page.items.slice(0, run.event_count));
    if (page.total < this.observed.length) return "ahead";
    requireValue(canonical(this.observed) === canonical(page.items.slice(0, this.observed.length)));
    this.observed = page.items;
    return this.awaitingDetail ? "ahead" : "aligned";
  }
  get cancellationEligible() {
    return (
      this.active &&
      !!this.detail &&
      !this.stale &&
      !this.awaitingDetail &&
      !terminal(this.detail.run.state)
    );
  }
  get canCancel() {
    return this.cancellationEligible && !this.cancelling && !this.reading;
  }
  validate(value: Detail): void {
    requireValue(this.active && value.run.id === this.id);
    if (this.observed.length) checkEventPrefix(value.run, this.observed);
    if (this.summary) bindList(this.summary, value.run);
    if (this.detail) compareDetail(this.detail, value);
  }
  publish(value: Detail, verifiedRead = true): void {
    this.validate(value);
    this.detail = value;
    // A replay ACK may advance the checkpoint, but cannot remedy a failed read
    // or cancellation. Wait for the authoritative GET before enabling mutations.
    if (this.stale && !verifiedRead) return;
    this.stale = false;
    this.error = null;
    this.recoveryEpoch = null;
  }
  async accept(
    value: Detail,
    store: ReceiptStore,
    captured: Receipt | null = null,
  ) {
    const detail = await parseDetail(value);
    requireValue(this.active && detail.run.id === this.id);
    if (matchesReceipt(store.receipt, this.id, detail.run.request_id)) {
      this.recoveryEpoch = store.epoch;
      throw new RunError("RECOVERY_READ_REQUIRED");
    }
    // A retired match still invalidates this read, but there is no longer a
    // saved selector to retry. Never borrow a different receipt's selector.
    requireValue(!matchesReceipt(captured, this.id, detail.run.request_id));
    this.publish(detail);
  }
  stop() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  close() {
    this.stop();
    this.active = false;
    this.detail = null;
  }
}
