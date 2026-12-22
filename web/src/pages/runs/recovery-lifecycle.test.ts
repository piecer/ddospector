import { afterEach, expect, it, vi } from "vitest";
import { canonical } from "../scenarios/json";
import { RunsController } from "./controller";
import { ReceiptStore } from "./storage";
import { receiptFixture } from "./testFixtures";
import { runAPI } from "./transport";

const controllers: RunsController[] = [];
afterEach(() => {
  for (const controller of controllers.splice(0)) controller.leave();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(pinned = true) {
  const { d, r } = await receiptFixture();
  let text: string | null = canonical(pinned ? r : { ...r, checkpoint: null });
  const setItem = vi.fn((_key, value) => { text = value; });
  const removeItem = vi.fn(() => { text = null; });
  const store = new ReceiptStore({ getItem: () => text, setItem, removeItem });
  await store.initialize();
  const c = new RunsController(store);
  controllers.push(c);
  const view = c.select(d.run.id);
  const get = vi.spyOn(runAPI, "get").mockResolvedValue(d);
  const byRequest = vi.spyOn(runAPI, "byRequest").mockResolvedValue(d);
  return { c, view, store, d, r, get, byRequest, removeItem, setItem, saved: () => text };
}

it("a verified but uncleared receipt cannot be removed by a background poll", async () => {
  const h = await setup();
  h.removeItem.mockImplementationOnce(() => { throw Error("denied before effect"); });
  vi.useFakeTimers();
  await h.c.read();
  expect(h.store.notice).toBe("RECOVERY_CLEAR_UNCONFIRMED");
  const saved = h.saved();
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(h.view.reading).toBe(false));
  expect(h.get).toHaveBeenCalledTimes(2);
  expect.soft(h.removeItem).toHaveBeenCalledOnce();
  expect.soft(h.store.canSubmit).toBe(false);
  expect.soft(h.saved()).toBe(saved);
  expect.soft(h.store.notice).toBe("RECOVERY_CLEAR_UNCONFIRMED");
  await h.c.recheck();
  expect(h.saved()).toBe(saved);
  expect(h.removeItem).toHaveBeenCalledOnce();
  await h.c.read();
  expect(h.removeItem).toHaveBeenCalledTimes(2);
  expect(h.store.canSubmit).toBe(true);
});

it("direct lookup discovering a held request retries by its saved key, not the untrusted run ID", async () => {
  const h = await setup(false);
  await h.c.read();
  expect(h.view.error).toBe("RECOVERY_READ_REQUIRED");
  expect(h.view.detail).toBeNull();
  expect(h.view.timer).toBeNull();
  expect(h.byRequest).not.toHaveBeenCalled();
  expect(h.setItem).not.toHaveBeenCalled();
  await h.c.read();
  expect(h.byRequest).toHaveBeenCalledExactlyOnceWith(h.r.request.request_id);
  expect(h.get).toHaveBeenCalledOnce();
  expect(h.view.detail).toEqual(h.d);
  expect(h.store.canSubmit).toBe(true);
});

it("a retired request discovered at settlement needs a new ordinary read, never a retired selector", async () => {
  const h = await setup(false);
  let release!: (value: typeof h.d) => void;
  h.get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const reading = h.c.read();
  // Model the other receipt turn completing before this ordinary response.
  await h.store.accept(h.d, true);
  release(h.d);
  await reading;
  expect(h.view.detail).toBeNull();
  expect(h.view.error).toBe("RUN_CLIENT_INVALID");
  expect(h.get).toHaveBeenCalledOnce();
  await h.c.read();
  expect(h.get).toHaveBeenCalledTimes(2);
  expect(h.byRequest).not.toHaveBeenCalled();
  expect(h.view.detail).toEqual(h.d);
});

it("the deadline notifies an idle view without dispatching a final read", async () => {
  const h = await setup();
  vi.useFakeTimers();
  const now = vi.spyOn(performance, "now").mockReturnValue(h.view.started + 299_800);
  await h.c.read();
  const notify = vi.fn();
  h.c.subscribe(notify);
  now.mockReturnValue(h.view.started + 300_000);
  await vi.advanceTimersByTimeAsync(1000);
  expect(h.get).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledOnce();
});

it("a discovered retry is single-flight and retires only its own view", async () => {
  const h = await setup(false);
  await h.c.read();
  let release!: (value: typeof h.d) => void;
  h.byRequest.mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const first = h.c.read();
  const again = h.c.read();
  await vi.waitFor(() => expect(h.byRequest).toHaveBeenCalledOnce());
  expect.soft(h.view.reading).toBe(true);
  const next = h.c.select(crypto.randomUUID());
  release(h.d);
  await Promise.all([first, again]);
  expect(h.byRequest).toHaveBeenCalledOnce();
  expect(h.c.view).toBe(next);
  expect(next.detail).toBeNull();
  expect(h.view.reading).toBe(false);
  expect(h.saved()).toBeNull();
});

it("invalid direct input does not retire an active verified selection", async () => {
  const h = await setup();
  await h.c.read();
  expect(() => h.c.select("not-a-run")).toThrow("Invalid run response.");
  expect(h.c.view).toBe(h.view);
  expect(h.view.active).toBe(true);
  expect(h.view.detail).toEqual(h.d);
  expect(h.view.timer).not.toBeNull();
});

it("a retry fence from A cannot acquire B's selector after receipt replacement", async () => {
  const h = await setup(false);
  await h.c.read();
  const requestId = crypto.randomUUID();
  await h.store.accept(h.d, true);
  await h.store.reserve({ ...h.r.request, request_id: requestId }, h.d.snapshot.scenario);
  const b = h.saved();
  await h.c.read();
  expect(h.get).toHaveBeenCalledTimes(2);
  expect(h.byRequest).not.toHaveBeenCalled();
  expect(h.saved()).toBe(b);
  expect(h.store.receipt?.request.request_id).toBe(requestId);
});

it("a history row adds an immutable pin to a direct selection without restarting it", async () => {
  const h = await setup(false);
  h.get.mockRejectedValueOnce(Error("404"));
  await h.c.read();
  const { started, token } = h.view;
  const row = h.d.run;
  const foreign = { ...row, request_id: crypto.randomUUID() };
  expect(h.c.select(row.id, row)).toBe(h.view);
  expect(h.view.started).toBe(started);
  expect(h.view.token).toBe(token);
  h.get.mockResolvedValueOnce({ ...h.d, run: foreign });
  await h.c.read();
  expect.soft(h.view.detail).toBeNull();
  expect.soft(h.view.canCancel).toBe(false);
  expect.soft(h.c.error).toBe("RUN_CLIENT_INVALID");
  expect(h.setItem).not.toHaveBeenCalled();
  expect(() => h.c.select(row.id, foreign)).toThrow();
  expect(h.c.select(row.id)).toBe(h.view);
  await h.c.read();
  expect(h.view.detail).toEqual(h.d);
  expect(h.saved()).toBeNull();
});

it("replay ACK alone never permits re-cancelling after a failed cancel", async () => {
  const h = await setup();
  h.removeItem.mockImplementationOnce(() => { throw Error("held"); });
  await h.c.read();
  const cancel = vi.spyOn(runAPI, "cancel").mockRejectedValue(Error("unconfirmed"));
  await h.c.cancel();
  expect(h.view.stale).toBe(true);
  vi.spyOn(runAPI, "create").mockResolvedValue(h.d);
  let fail!: (reason: Error) => void;
  h.get.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  const replay = h.c.replay();
  await vi.waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));
  expect.soft(h.view.stale).toBe(true);
  const repeat = h.c.cancel();
  fail(Error("not found"));
  await Promise.all([replay, repeat]);
  expect(cancel).toHaveBeenCalledOnce();
  await h.c.read();
  await h.c.cancel();
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("queued cancel rechecks freshness when a prior recovery fails before dispatch", async () => {
  const h = await setup();
  h.removeItem.mockImplementationOnce(() => { throw Error("held"); });
  await h.c.read();
  const cancel = vi.spyOn(runAPI, "cancel").mockRejectedValue(Error("unconfirmed"));
  h.get.mockRejectedValueOnce(Error("stale"));
  // Both calls enter before the serial turn begins and the busy flag is set.
  await Promise.all([h.c.recover(), h.c.cancel()]);
  expect(h.view.stale).toBe(true);
  expect(cancel).not.toHaveBeenCalled();
});

it("failed checkpoint and failed removal do not allow blind persistence on poll", async () => {
  const h = await setup(false);
  const original = h.saved();
  h.setItem.mockImplementationOnce(() => { throw Error("write failed"); });
  h.removeItem.mockImplementationOnce(() => { throw Error("clear failed"); });
  vi.spyOn(runAPI, "create").mockResolvedValue(h.d);
  vi.useFakeTimers();
  await h.c.replay();
  expect(h.store.notice).toBe("RECOVERY_CLEAR_UNCONFIRMED");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(h.view.reading).toBe(false));
  expect(h.get).toHaveBeenCalledTimes(2);
  expect.soft(h.saved()).toBe(original);
  expect.soft(h.setItem).toHaveBeenCalledOnce();
  expect(h.removeItem).toHaveBeenCalledOnce();
  await h.c.recheck();
  expect(h.setItem).toHaveBeenCalledTimes(2);
  expect(h.saved()).toBe(canonical(h.r));
  expect(h.store.canSubmit).toBe(false);
  await h.c.read();
  expect(h.saved()).toBeNull();
});
