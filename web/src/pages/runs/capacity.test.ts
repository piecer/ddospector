import { afterEach, expect, it, vi } from "vitest";
import { levels, successors } from "./grammar";
import { receiptFixture } from "./testFixtures";
import { runAPI } from "./transport";

afterEach(() => vi.restoreAllMocks());

// Whitespace preserves the valid JSON value. Only the transport budget changes.
for (const [kind, limit] of [
  ["detail", 32768],
  ["list", 131072],
  ["events", 16384],
  ["error", 1024],
] as const) {
  it.each(["declared", "stream"])(
    `${kind} %s: admits the exact byte limit and cancels at +1`,
    async (mode) => {
      const { d } = await receiptFixture();
      const page = { schema_version: 1, after: 0, total: 1, next_after: null };
      const cases = {
        detail: { load: () => runAPI.get(d.run.id), value: d },
        list: {
          load: () => runAPI.list(),
          value: { ...page, limit: 20, through: 1, items: [d.run] },
        },
        events: {
          load: () => runAPI.events(d.run.id),
          value: {
            ...page,
            limit: 16,
            run_id: d.run.id,
            items: [
              {
                seq: 1,
                at: d.run.created_at,
                attempt: 0,
                generation: 0,
                type: "QUEUED",
                state: "QUEUED",
                reason: null,
              },
            ],
          },
        },
        error: {
          load: () => runAPI.get(d.run.id),
          value: {
            code: "RUN_BUSY",
            message: "Offline run storage admission is busy.",
          },
        },
      };
      const { load, value } = cases[kind];
      const exact = new Uint8Array(limit).fill(32);
      exact.set(new TextEncoder().encode(JSON.stringify(value)));
      const status = kind === "error" ? 429 : 200;
      const declared = mode === "declared";
      const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        new Response(exact, {
          status,
          headers: declared ? { "Content-Length": String(limit) } : {},
        }),
      );
      if (kind === "error") {
        await expect(load()).rejects.toMatchObject({ code: "RUN_BUSY" });
      } else {
        await expect(load()).resolves.toEqual(value);
      }
      const cancel = vi.fn();
      const chunks = [exact, new Uint8Array([32])];
      const pull = vi.fn(
        (controller: ReadableStreamDefaultController<Uint8Array>) => {
          const next = chunks.shift();
          if (next) controller.enqueue(next);
          else controller.close();
        },
      );
      // No speculative pulls: declared overflow must fail before the first read.
      const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
      fetcher.mockResolvedValueOnce(
        new Response(stream, {
          status,
          headers: declared ? { "Content-Length": String(limit + 1) } : {},
        }),
      );
      await expect(load()).rejects.toMatchObject({
        code: "RUN_CLIENT_INVALID",
      });
      expect(pull).toHaveBeenCalledTimes(declared ? 0 : 2);
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );
}

it("the longest normal trace ends at 14, below the 16-slot storage cap", () => {
  // Grammar reachability is not a claim that a competing worker was run.
  expect(levels).toHaveLength(16);
  expect(levels[13].length).toBeGreaterThan(0);
  expect(
    levels[13].every((node) => node.count === 14 && node.attempt === 3),
  ).toBe(true);
  expect(levels[13].flatMap(successors)).toEqual([]);
  expect(levels.slice(14)).toEqual([[], []]);
});
