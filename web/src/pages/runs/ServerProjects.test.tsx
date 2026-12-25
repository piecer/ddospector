import { render, screen, fireEvent } from "@testing-library/react";
import { afterEach, it, expect, vi } from "vitest";
import { ServerProjects } from "./ServerProjects";
import { linkedHistory } from "./projectServer";
import { scenarioAPI } from "../scenarios/client";
import { runAPI } from "./transport";
import { evidenceAPI } from "../evidence/client";

const link = { id: "40574ede-5890-4c76-8a78-2dcec6429b85", version: 1, digest: "a".repeat(64) };
const range = { minimum: 95, maximum: 100 };
function sources(state = "SUCCEEDED") {
  vi.spyOn(scenarioAPI, "history").mockResolvedValue({
    versions: [{ ...link, definition: { success_criteria: { minimum_delivery_pct: 95, maximum_delivery_pct: 100 } } }],
  } as Awaited<ReturnType<typeof scenarioAPI.history>>);
  const snapshot = "b".repeat(64);
  const run = { id: "test-run", mode: "OFFLINE", state, ordinal: 1, scenario_id: link.id,
    scenario_version: 1, scenario_digest: link.digest, snapshot_digest: snapshot };
  vi.spyOn(runAPI, "list").mockResolvedValue({ items: [run], next_after: null, through: 1 } as Awaited<ReturnType<typeof runAPI.list>>);
  vi.spyOn(evidenceAPI, "list").mockResolvedValue({ items: [
    { id: "test-pair", run_id: run.id, run_snapshot_digest: snapshot, ordinal: 1 },
  ] } as Awaited<ReturnType<typeof evidenceAPI.list>>);
}
afterEach(() => { vi.restoreAllMocks(); });

it("checks imported delivery bounds before displaying linked runs", async () => {
  sources();
  await expect(linkedHistory(link, { ...range, minimum: 90 })).rejects.toThrow("PROJECT_CONFLICT");
  expect(runAPI.list).not.toHaveBeenCalled();
});
it("refuses to combine a stale running state with later evidence", async () => {
  sources("RUNNING");
  await expect(linkedHistory(link, range)).rejects.toThrow("PROJECT_INVALID");
});
it("clears displayed evidence on a change of selection even with the same digest", async () => {
  sources();
  const view = (selected: number) => <ServerProjects t={en => en} task={async work => work()}
    project={{name: "A", selected, scenarios: [1,2].map(version => ({ name: "S", version,
      range, limits: null, server: { ...link, version } })), records: []}}
    canAdd={false} open={vi.fn()} saved={vi.fn()} add={vi.fn()} remember={vi.fn()} />;
  const { rerender } = render(view(0));
  fireEvent.click(screen.getByText("Server projects and history"));
  fireEvent.click(screen.getByText("Look up linked runs and evidence"));
  expect(await screen.findByText("test-pair")).toBeVisible();
  rerender(view(1));
  expect(screen.queryByText("test-pair")).toBeNull();
});
