import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CaptureTrial } from "./CaptureTrial";

const sent = vi.hoisted(() => vi.fn());
vi.mock("./capture.worker?worker&inline", () => ({
  default: class {
    postMessage = sent;
    terminate = vi.fn();
  },
}));

afterEach(() => vi.useRealTimers());

it("cancels a pending sample load without resubmission or a late worker", async () => {
  let finish!: (pair: { ingress: File; egress: File }) => void;
  const samples = vi.fn(
    (_id: string, _signal?: AbortSignal) =>
      new Promise<{ ingress: File; egress: File }>((resolve) => {
        finish = resolve;
      }),
  );
  render(<CaptureTrial samples={samples} />);
  fireEvent.click(screen.getByRole("button", { name: "Run comparison" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel comparison" }));
  expect(samples).toHaveBeenCalledTimes(1);
  expect(samples.mock.calls[0][1]?.aborted).toBe(true);
  const file = new File([], "late.pcap");
  await act(async () => finish({ ingress: file, egress: file }));
  expect(sent).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Run comparison" })).toBeEnabled();
});

it("times out pending work and clears failed state on input change", async () => {
  vi.useFakeTimers();
  const samples = vi.fn(() => new Promise<never>(() => {}));
  render(<CaptureTrial samples={samples} />);
  fireEvent.click(screen.getByRole("button", { name: "Run comparison" }));
  await act(() => vi.advanceTimersByTimeAsync(30000));
  expect(screen.getByRole("alert")).toHaveTextContent("timed out");
  fireEvent.change(screen.getByLabelText("Minimum (%)"), { target: { value: "" } });
  expect(screen.getByRole("alert")).toHaveTextContent("integers");
  expect(screen.getByRole("button", { name: "Run comparison" })).toBeDisabled();
  expect(sent).not.toHaveBeenCalled();
});
