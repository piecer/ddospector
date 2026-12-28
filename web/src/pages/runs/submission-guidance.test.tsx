import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { workspaceFixture } from "../../test/fixtures";
import { scenarioAPI } from "../scenarios/client";
import { RunsController, runsController } from "./controller";
import { RunError } from "./errors";
import { ReceiptStore } from "./storage";
import { RunsWorkspace } from "./RunsWorkspace";
import { runAPI } from "./transport";
import { receiptFixture } from "./testFixtures";
import { parseReceipt, RECEIPT_KEY } from "./receipt";
import type { RunPage } from "./types";

let c: RunsController;
afterEach(() => {
  cleanup();
  c.leave();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

async function open(locale: "ko" | "en", total = 0) {
  const { d } = await receiptFixture();
  const record = d.snapshot.scenario;
  c = new RunsController(new ReceiptStore(sessionStorage));
  vi.mocked(runsController).mockReturnValue(c);
  vi.spyOn(scenarioAPI, "read").mockResolvedValue({
    revision: 1, total: 1, offset: 0, limit: 20, items: [record], execution_enabled: false,
  });
  vi.spyOn(scenarioAPI, "history").mockResolvedValue({
    revision: 1, scenario_id: record.id, versions: [record], execution_enabled: false,
  });
  // Only one page of a pinned list is visible. It is not an unfinished-job quota.
  const items = Array.from({ length: Math.min(20, total) }, (_, i) => ({
    ...d.run, ordinal: i + 1, id: crypto.randomUUID(), request_id: crypto.randomUUID(),
    state: "CANCELLED" as const, cancel_requested_at: d.run.updated_at,
    finished_at: d.run.updated_at, event_count: 2,
  }));
  const page: RunPage = { schema_version: 1, after: 0, limit: 20, through: total,
    total, items, next_after: total > 20 ? 20 : null };
  const list = vi.spyOn(runAPI, "list").mockResolvedValue(page);
  const post = vi.spyOn(runAPI, "create").mockRejectedValue(new RunError("RUN_QUEUE_FULL"));
  const by = vi.spyOn(runAPI, "byRequest").mockRejectedValue(new RunError("RUN_NOT_FOUND"));
  render(<RunsWorkspace data={workspaceFixture()} locale={locale} refresh={vi.fn()} navigate={vi.fn()} />);
  const select = screen.getByRole("combobox", { name: locale === "ko" ? "저장된 시나리오" : "Saved scenario" });
  await waitFor(() => expect(select).toBeEnabled());
  await userEvent.selectOptions(select, record.id);
  const version = screen.getByRole("combobox", { name: locale === "ko" ? "시나리오 버전" : "Scenario version" });
  await waitFor(() => expect(version).toBeEnabled());
  return { list, post, by, start: screen.getByRole("button", {
    name: locale === "ko" ? "OFFLINE 준비 시작" : "Start OFFLINE preparation",
  }) };
}
vi.mock("./controller", async (importOriginal) => ({
  ...await importOriginal<typeof import("./controller")>(), runsController: vi.fn(),
}));

it.each([
  ["RUN_SOURCE_CONFLICT", /Check the saved scenario version/],
  ["RUN_QUEUE_FULL", /Wait for an unfinished run/],
  ["RUN_RETENTION_FULL", /Back up this workspace/],
  ["RUN_COMMIT_UNCERTAIN", /may still be recorded/],
] as const)("keeps the first %s distinct from a later read miss", async (reason, hint) => {
  const { post, by, start } = await open("en");
  post.mockRejectedValueOnce(new RunError(reason));
  await userEvent.click(start);
  await waitFor(() => expect(c.error).toBe(reason));
  const saved = sessionStorage.getItem(RECEIPT_KEY)!;
  const { request } = await parseReceipt(saved);
  await userEvent.click(screen.getByRole("button", { name: "Retry saved request read" }));
  await waitFor(() => expect(c.error).toBe("RUN_NOT_FOUND"));
  expect(screen.getByText(hint)).toBeVisible();
  expect(screen.getByText(/No such offline run/)).toBeVisible();
  expect(by).toHaveBeenCalledExactlyOnceWith(request.request_id);
  expect(post).toHaveBeenCalledOnce();
  expect(start).toBeDisabled();
  expect(sessionStorage.getItem(RECEIPT_KEY)).toBe(saved);
  const submit = vi.spyOn(c, "submit");
  fireEvent.submit(start.closest("form")!);
  expect(submit).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
});

it.each(["ko", "en"] as const)("prevents new admission when the retained membership is full (%s)", async (locale) => {
  const { start, post } = await open(locale, 128);
  expect(start).toBeDisabled();
  expect(screen.getByText(locale === "ko" ? /남은 보관 자리 0개/ : /0 retained slots left/)).toBeVisible();
  expect(screen.getByRole("button", { name: locale === "ko" ? "실행 새로고침" : "Refresh runs" })).toBeEnabled();
  const submit = vi.spyOn(c, "submit");
  fireEvent.submit(start.closest("form")!);
  expect(submit).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  expect(c.store.receipt).toBeNull();
});

it("keeps the final verified ordinal even while the list is pinned at 127", async () => {
  const { start, post } = await open("en", 127);
  const { d } = await receiptFixture();
  const get = vi.spyOn(runAPI, "get");
  post.mockImplementationOnce(async request => {
    const detail = { ...d, run: { ...d.run, ordinal: 128, request_id: request.request_id } };
    get.mockResolvedValueOnce(detail);
    return detail;
  });
  await userEvent.click(start);
  await screen.findByText(/Submission verified/);
  expect(start).toBeDisabled();
  expect(screen.getByText(/0 retained slots left/)).toBeVisible();
  expect(post).toHaveBeenCalledOnce();
  expect(c.store.receipt).toBeNull();
});

it("full retention blocks only new keys and allows recovery by the held identity", async () => {
  const { d, r } = await receiptFixture();
  const { canonical } = await import("../scenarios/json");
  sessionStorage.setItem(RECEIPT_KEY, canonical({ ...r, checkpoint: null }));
  const { start, post, by } = await open("en", 128);
  expect(start).toBeDisabled();
  expect(by).toHaveBeenCalledExactlyOnceWith(r.request.request_id);
  by.mockResolvedValueOnce(d);
  await userEvent.click(screen.getByRole("button", { name: "Retry saved request read" }));
  await screen.findByText(/Submission verified/);
  expect(c.store.receipt).toBeNull();
  expect(start).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});

it("uses total, not page length, and retires the capacity display on read failure", async () => {
  const { list, start } = await open("en", 127);
  expect(start).toBeEnabled();
  expect(screen.getByText(/1 retained slot left/)).toBeVisible();
  expect(screen.getByText(/Back up this workspace/)).toBeVisible();
  list.mockRejectedValueOnce(new RunError("RUN_DB_UNAVAILABLE"));
  await userEvent.click(screen.getByRole("button", { name: "Refresh runs" }));
  await screen.findByText(/Displayed history is stale/);
  expect(screen.queryByText(/retained slot left/)).toBeNull();
  expect(start).toBeDisabled();
});
