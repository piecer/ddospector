import { afterEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { workspaceFixture } from "../../test/fixtures";
import { scenarioAPI } from "../scenarios/client";
import { RunsWorkspace } from "./RunsWorkspace";
import { runsController } from "./controller";
import { runAPI } from "./transport";
import { receiptFixture } from "./testFixtures";

afterEach(() => {
  const c = runsController();
  c.leave();
  c.createdId = null;
  c.store.receipt = null;
  vi.restoreAllMocks();
});

it.each(["input", "button", "submitted", "pending", "retired", "late", "moved"])(
  "closing an outstanding detail restores the %s invoker, not the preceding row",
  async (via) => {
    const { d, r } = await receiptFixture();
    const c = runsController();
    await c.start();
    if (via === "submitted") c.createdId = d.run.id;
    if (["pending", "retired", "late", "moved"].includes(via)) c.store.receipt = r;
    vi.spyOn(scenarioAPI, "read").mockRejectedValue(new Error("No active source"));
    vi.spyOn(runAPI, "list").mockResolvedValue({
      schema_version: 1, after: 0, limit: 20, total: 1, through: 1, items: [d.run], next_after: null,
    });
    const read = vi.spyOn(c, "read").mockResolvedValue(undefined);
    const user = userEvent.setup();
    const workspace = () => <RunsWorkspace data={workspaceFixture()} locale="en" refresh={vi.fn()} navigate={vi.fn()} />;
    const { rerender } = render(workspace());
    const row = await screen.findByRole("button", { name: d.run.id });
    const close = () => screen.getByRole("button", { name: "Close details" });
    await user.click(row);
    await user.click(close());
    expect(row).toHaveFocus();
    const input = screen.getByLabelText("Read a run by exact ID");
    await user.type(input, d.run.id);
    const trigger = via === "input" ? input : screen.getByRole("button", {
      name: via === "button" ? "Read run" : via === "submitted" ? "View submitted run" : "View pending run",
    });
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(read).toHaveBeenCalledTimes(2);
    if (via === "retired") {
      c.store.receipt = null;
      rerender(workspace());
      expect(trigger).not.toBeInTheDocument();
    }
    close().focus();
    await user.keyboard("{Enter}");
    expect(c.view).toBeNull();
    expect(via === "retired" ? input : trigger).toHaveFocus();
    if (via === "late" || via === "moved") {
      if (via === "moved") row.focus();
      c.store.receipt = null;
      rerender(workspace());
      expect(trigger).not.toBeInTheDocument();
      expect(via === "late" ? input : row).toHaveFocus();
    }
  },
);

it("only a successful reselection replaces the return target", async () => {
  const { d } = await receiptFixture();
  const other = { ...d.run, id: crypto.randomUUID(), request_id: crypto.randomUUID(), ordinal: 2 };
  const c = runsController();
  await c.start();
  vi.spyOn(c, "read").mockResolvedValue(undefined);
  vi.spyOn(scenarioAPI, "read").mockRejectedValue(new Error("No active source"));
  vi.spyOn(runAPI, "list").mockResolvedValue({
    schema_version: 1, after: 0, limit: 20, total: 2, through: 2, items: [d.run, other], next_after: null,
  });
  const user = userEvent.setup();
  render(<RunsWorkspace data={workspaceFixture()} locale="en" refresh={vi.fn()} navigate={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: d.run.id }));
  const next = screen.getByRole("button", { name: other.id });
  await user.click(next);
  expect(c.view?.id).toBe(other.id);
  await user.type(screen.getByLabelText("Read a run by exact ID"), "bad{Enter}");
  expect(screen.getByText(/Enter the original lowercase/)).toBeVisible();
  expect(c.view?.id).toBe(other.id);
  await user.click(screen.getByRole("button", { name: "Close details" }));
  expect(next).toHaveFocus();
});
