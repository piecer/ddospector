import { useSyncExternalStore } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { decodeResponse } from "./client";
import { parseEvents } from "./pages";
import { parseDetail } from "./wire";
import { RunsController } from "./controller";
import { normalWireCases } from "./normalWireFixture";
import { RunDetails } from "./RunDetails";
import { ReceiptStore } from "./storage";
import { runAPI } from "./transport";
import type { Detail, EventPage } from "./types";

// Two real snapshots of the same Run, before and after its separate worker finished.
async function sample(label: string) {
  const row = normalWireCases.find((entry) => entry.label === label)!;
  return decodeResponse(Buffer.from(row.raw, "utf8"), row.context);
}
function View({ c }: { c: RunsController }) {
  useSyncExternalStore(c.subscribe, c.getSnapshot);
  return c.view && <RunDetails key={c.view.id} controller={c} locale="en" onClose={() => c.leave()} />;
}
let c: RunsController;
afterEach(() => {
  cleanup();
  c?.leave();
  vi.restoreAllMocks();
});
async function setup() {
  const queued = await sample("detail-8") as Detail;
  const done = await sample("detail-10") as Detail;
  const early = await sample("events-9") as EventPage;
  const late = await sample("events-11") as EventPage;
  c = new RunsController(new ReceiptStore({ getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() }));
  await c.start();
  const view = c.select(queued.run.id);
  const events = vi.spyOn(runAPI, "events").mockResolvedValue(late);
  const cancel = vi.spyOn(runAPI, "cancel");
  const get = vi.spyOn(runAPI, "get");
  return { queued, done, early, late, view, events, cancel, get };
}

it("fences cancellation and hides newer events until the bounded detail GET catches up", async () => {
  const { queued, done, view, get, cancel } = await setup();
  let resolve!: (value: Detail) => void;
  get.mockImplementation(() => new Promise((ready) => { resolve = ready; }));
  view.publish(queued);
  render(<View c={c} />);
  const button = screen.getByRole("button", { name: "Cancel OFFLINE run" });
  await waitFor(() => expect(button).toBeDisabled());
  expect(screen.getByText(/Events are newer/)).toBeVisible();
  expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(0);
  expect(view.detail).toEqual(queued);
  await c.cancel();
  expect(cancel).not.toHaveBeenCalled();
  await waitFor(() => expect(get).toHaveBeenCalledOnce(), { timeout: 2000 });
  await act(async () => resolve(done));
  await waitFor(() => expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(5));
  expect(view.detail).toEqual(done);
  expect(screen.queryByText(/Events are newer/)).toBeNull();
  expect(button).toBeDisabled();
  expect(get).toHaveBeenCalledExactlyOnceWith(queued.run.id);
});

it("does not render an older timeline beside terminal details and permits an explicit refresh", async () => {
  const { done, early, view, events, get } = await setup();
  view.publish(done);
  events.mockResolvedValueOnce(early);
  render(<View c={c} />);
  await screen.findByText(/Events are older/);
  expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(0);
  fireEvent.click(screen.getByText("Reload events"));
  await waitFor(() => expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(5));
  expect(get).not.toHaveBeenCalled();
  expect(c.canCancel).toBe(false);
});

it("does not extend the budget or accept an old detail after seeing newer events", async () => {
  const { queued, late, view, get, cancel } = await setup();
  view.publish(queued);
  vi.spyOn(performance, "now").mockReturnValue(view.started + 300_000);
  c.observeEvents(view, late);
  expect(view.timer).toBeNull();
  expect(get).not.toHaveBeenCalled();
  get.mockResolvedValue(queued);
  await c.read();
  expect(view.stale).toBe(true);
  expect(view.awaitingDetail).toBe(true);
  await c.cancel();
  expect(cancel).not.toHaveBeenCalled();
  expect(view.timer).toBeNull();
});

it("coalesces reads, stops after failure and ignores the retired selection", async () => {
  const { queued, late, view, get } = await setup();
  view.publish(queued);
  c.observeEvents(view, late);
  const timer = view.timer;
  expect(timer).not.toBeNull();
  c.observeEvents(view, late);
  expect(view.timer).toBe(timer);
  get.mockRejectedValueOnce(new Error("offline"));
  await c.read();
  c.observeEvents(view, late);
  expect(view.timer).toBeNull();
  expect(c.canCancel).toBe(false);
  const next = c.select(crypto.randomUUID());
  expect(c.observeEvents(view, late)).toBeUndefined();
  expect(next.awaitingDetail).toBe(false);
  expect(next.timer).toBeNull();
  expect(get).toHaveBeenCalledOnce();
});

it("ignores a late page from a closed selection even if the same ID is opened again", async () => {
  const { queued, late, early, view, events } = await setup();
  view.publish(queued);
  let release!: (page: EventPage) => void;
  events.mockImplementationOnce(() => new Promise((ready) => { release = ready; }))
    .mockResolvedValueOnce(early);
  render(<View c={c} />);
  act(() => c.leave());
  act(() => c.select(queued.run.id).publish(queued));
  await waitFor(() => expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(1));
  await act(async () => release(late));
  expect(c.canCancel).toBe(true);
  expect(c.view!.timer).toBeNull();
  expect(document.querySelectorAll(".runs-timeline li")).toHaveLength(1);
});

it("an equal count cannot substitute a different outcome for a terminal event", async () => {
  const { queued, late, done, view } = await setup();
  view.publish(queued);
  c.observeEvents(view, late);
  const conflicting = { ...done, result: null,
    run: { ...done.run, state: "FAILED" as const, failure_code: "OFFLINE_PREPARATION_FAILED" } };
  await expect(parseDetail(conflicting)).resolves.toEqual(conflicting);
  expect(() => view.publish(conflicting)).toThrow();
  expect(c.canCancel).toBe(false);
  expect(view.detail).toBe(queued);
});

it.each(["RUNNING", "SUCCEEDED"] as const)("rejects %s after an observed cancel request", async state => {
  const { queued, done, late, view, get, cancel } = await setup();
  const requested = { ...late.items[2], state: "CANCEL_REQUESTED", type: "CANCEL_REQUESTED" };
  const prefix = parseEvents({ ...late, total: 3, items: [...late.items.slice(0, 2), requested] }, view.id);
  view.publish(queued);
  c.observeEvents(view, prefix);
  const next = state === "SUCCEEDED" ? done : await parseDetail({ ...queued, run: {
    ...queued.run, state, attempt: 1, generation: 1, event_count: 4,
    started_at: late.items[1].at, updated_at: late.items[3].at,
  } });
  get.mockResolvedValueOnce(next);
  await c.read();
  expect(view.detail).toBe(queued);
  expect(view.stale).toBe(true);
  expect(view.awaitingDetail).toBe(true);
  expect(view.timer).toBeNull();
  await c.cancel();
  expect(cancel).not.toHaveBeenCalled();
  // A matching cancellation may still converge on an explicit read.
  const settled = await parseDetail({ ...queued, run: {
    ...queued.run, state: "CANCELLED", attempt: 1, generation: 2, event_count: 4,
    started_at: late.items[1].at, cancel_requested_at: requested.at,
    updated_at: late.items[3].at, finished_at: late.items[3].at,
  } });
  get.mockResolvedValueOnce(settled);
  await c.read();
  expect(view.detail).toEqual(settled);
  expect(view.stale).toBe(false);
  expect(c.canCancel).toBe(false);
});

it("binds the precise event step and first claim time, not just state and generation", async () => {
  const { queued, late, view, done } = await setup();
  view.publish(queued);
  c.observeEvents(view, parseEvents({ ...late, total: 3, items: late.items.slice(0, 3) }, view.id));
  const shifted = await parseDetail({ ...done, run: { ...done.run, started_at: done.run.updated_at } });
  expect(() => view.publish(shifted)).toThrow();
  expect(() => view.publish(done)).not.toThrow();
});

it("requires the exact recorded failure even when the counters match", async () => {
  const { queued, late, view, done } = await setup();
  view.publish(queued);
  const failed = { ...late.items[4], type: "FAILED", state: "FAILED", reason: "SNAPSHOT_INVALID" };
  c.observeEvents(view, parseEvents({ ...late, items: [...late.items.slice(0, 4), failed] }, view.id));
  const mismatch = await parseDetail({ ...done, result: null, run: { ...done.run,
    state: "FAILED", failure_code: "OFFLINE_PREPARATION_FAILED" } });
  expect(() => view.publish(mismatch)).toThrow();
  expect(c.canCancel).toBe(false);
});

it("distinguishes previously claimed work from a first claim without starting either", async () => {
  const { queued, view, events, get } = await setup();
  events.mockRejectedValue(new Error("offline"));
  view.publish(queued);
  const ui = render(<View c={c} />);
  expect(screen.getByText(/Waiting for a separate worker/)).toBeVisible();
  // Presentation-only derivation. No fabricated row is passed to the transport.
  const retried = { ...queued.run, attempt: 1, generation: 2, event_count: 3,
    started_at: queued.run.updated_at };
  view.publish({ ...queued, run: retried });
  ui.rerender(<View c={c} />);
  expect(screen.getByText(/The selected worker cannot retry/)).toBeVisible();
  expect(screen.queryByText(/Waiting for a separate worker/)).toBeNull();
  expect(get).not.toHaveBeenCalled();
  await screen.findByText(/Events unavailable/);
});
