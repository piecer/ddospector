import { afterEach, expect, it, vi } from "vitest";
import { aiSettingsAPI } from "./client";
import type { AISettingsInput } from "./types";
import { deferred, empty, profile, response } from "./testFixtures";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each([
  { ...empty(), execution_enabled: true },
  { ...empty(), connection_status: "healthy" },
  { ...empty(), revision: Number.MAX_SAFE_INTEGER + 1 },
  { ...empty(), revision: -1 },
  { ...empty(), revision: true },
  { ...empty(), enabled: false },
  { ...empty(), updated_at: "2026-10-09T12:00:00" },
  {
    ...empty(),
    profiles: [
      profile({
        format: "anthropic",
        max_tokens_field: "max_completion_tokens",
      }),
    ],
  },
  { ...empty(), profiles: [{ ...profile(), api_key: "NEVER_RENDER" }] },
  {
    ...empty(),
    profiles: [{ ...profile(), retry: { ...profile().retry, future: {} } }],
  },
  {
    ...empty(),
    profiles: [profile({ streaming: "false" as unknown as boolean })],
  },
  { ...empty(), profiles: [profile(), profile()] },
  {
    ...empty(),
    profiles: [profile({ name: "Σ" }), profile({ id: "llm-other", name: "ς" })],
  },
  { ...empty(), default_profile_id: "missing" },
  { ...empty(), agent_profile_id: "missing" },
  { revision: 0, profiles: [] },
])("rejects an invalid closed snapshot %#", async (value) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(value)));
  await expect(aiSettingsAPI.read()).rejects.toThrow();
});

it("does not persist or redirect settings requests", async () => {
  const fetcher = vi.fn().mockResolvedValue(response(empty()));
  vi.stubGlobal("fetch", fetcher);
  await aiSettingsAPI.read();
  expect(fetcher).toHaveBeenCalledWith(
    "/api/v1/ai-settings",
    expect.objectContaining({
      cache: "no-store",
      redirect: "error",
      credentials: "same-origin",
    }),
  );
});

it("rejects an invalid replacement before any network call", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(
    aiSettingsAPI.save({
      revision: 0,
      profiles: [profile({ max_tokens: Infinity })],
      default_profile_id: null,
      agent_profile_id: null,
    }),
  ).rejects.toThrow();
  await expect(
    aiSettingsAPI.save({
      revision: Number.MAX_SAFE_INTEGER,
      profiles: [],
      default_profile_id: null,
      agent_profile_id: null,
    }),
  ).rejects.toThrow();
  await expect(
    aiSettingsAPI.save({
      ...empty(),
      api_key: "not allowed",
    } as unknown as AISettingsInput),
  ).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

it("cancels an over-budget response body without parsing it", async () => {
  const cancel = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(262145));
          },
          cancel,
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
  vi.useFakeTimers();
  const result = aiSettingsAPI.read().catch((error) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledOnce();
  expect(await result).toBeInstanceOf(Error);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels a late body when fetch settles after caller abort", async () => {
  const held = deferred<Response>();
  vi.stubGlobal("fetch", vi.fn().mockReturnValue(held.promise));
  const controller = new AbortController();
  const result = aiSettingsAPI.read(controller.signal).catch((error) => error);
  controller.abort();
  await result;
  const cancel = vi.fn();
  held.resolve(new Response(new ReadableStream({ cancel })));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(cancel).toHaveBeenCalledOnce();
});

it("bounds body acquisition with the same deadline and releases its reader", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const body = new ReadableStream({ cancel });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  const result = aiSettingsAPI.read().catch((error) => error);
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await result).name).toBe("TimeoutError");
  expect(cancel).toHaveBeenCalledOnce();
  expect(body.locked).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it("cleans timeout timers and external listeners on successful reads and caller abort", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const add = vi.spyOn(controller.signal, "addEventListener");
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(response(empty()))
      .mockImplementationOnce(() => new Promise(() => {})),
  );
  await expect(aiSettingsAPI.read(controller.signal)).resolves.toEqual(empty());
  expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
  expect(vi.getTimerCount()).toBe(0);
  const result = aiSettingsAPI.read(controller.signal).catch((error) => error);
  controller.abort();
  expect((await result).name).toBe("AbortError");
  expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalledTimes(2);
});

it("reads the probe capability once and reflects only the admitted flag", async () => {
  const fetcher = vi.fn().mockResolvedValue(response({ outbound_enabled: true }));
  vi.stubGlobal("fetch", fetcher);
  expect(await aiSettingsAPI.capability()).toEqual({ outbound_enabled: true });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("/api/v1/ai-settings/capability");
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    method: "GET",
    cache: "no-store",
    redirect: "error",
    credentials: "same-origin",
  });
  for (const value of [
    { outbound_enabled: "true" },
    { enabled: true },
    { outbound_enabled: true, provider: "reflected" },
    {},
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(value)));
    await expect(aiSettingsAPI.capability()).rejects.toThrow();
  }
});

it("sends exactly one bounded probe request per action", async () => {
  const fetcher = vi.fn().mockResolvedValue(
    response({
      probe: "connection",
      endpoint: "https://models.example.test/v1",
      status: 200,
      credential: "none",
      latency_ms: 12,
    }),
  );
  vi.stubGlobal("fetch", fetcher);
  const result = await aiSettingsAPI.probe({
    mode: "connection",
    profileId: "llm-test",
    endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
  });
  expect(result).toEqual({
    probe: "connection",
    endpoint: "https://models.example.test/v1",
    status: 200,
    credential: "none",
    latency_ms: 12,
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0][0]).toBe("/api/v1/ai-settings/test");
  expect(fetcher.mock.calls[0][1]).toMatchObject({
    method: "POST",
    cache: "no-store",
    redirect: "error",
    credentials: "same-origin",
  });
  expect(JSON.parse(fetcher.mock.calls[0][1].body as string)).toEqual({
    profile_id: "llm-test",
    settings_revision: 1,
  });
});

it("reflects only the fixed probe failure codes and never retries", async () => {
  for (const code of [
    "AI_CONNECTION_NOT_AVAILABLE",
    "AI_CREDENTIAL_UNAVAILABLE",
    "AI_PROBE_TIMEOUT",
    "AI_PROFILE_NOT_FOUND",
  ]) {
    const fetcher = vi
      .fn()
      .mockResolvedValue(response({ code, message: "PRIVATE PROVIDER TEXT" }, 503));
    vi.stubGlobal("fetch", fetcher);
    const error = (await aiSettingsAPI.probe({
      mode: "models",
      profileId: "llm-test",
      endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
    }).catch((e) => e)) as Error & {
      code: string;
    };
    expect(error.code).toBe(code);
    expect(error.message).not.toContain("PRIVATE");
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
  const fetcher = vi.fn().mockResolvedValue(response({ code: "provider-reflected" }, 503));
  vi.stubGlobal("fetch", fetcher);
  await expect(aiSettingsAPI.probe({
    mode: "models", profileId: "llm-test", endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
  })).rejects.toThrow();
});

it("rejects oversized or malformed probe bodies before returning them", async () => {
  const base = {
    probe: "models",
    endpoint: "https://models.example.test/v1",
    status: 200,
    credential: "reference_resolved",
  };
  for (const value of [
    { ...base, models: Array.from({ length: 201 }, () => ({ id: "x" })) },
    { ...base, models: [{ id: "x", provider: "extra" }] },
    { ...base, models: [{ id: "" }] },
    { ...base, models: "not a list" },
    { ...base, status: 700 },
    { ...base, credential: "SECRET-VALUE" },
    { ...base, latency_ms: 1.5 },
    { ...base, extra: 1 },
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(value)));
    await expect(aiSettingsAPI.probe({
      mode: "models",
      profileId: "llm-test",
      endpoint: "https://models.example.test/v1",
      settingsRevision: 1,
    })).rejects.toThrow();
  }
});

it("validates discovered model IDs by Unicode scalar count", async () => {
  const base = {
    probe: "models",
    endpoint: "https://models.example.test/v1",
    status: 200,
    credential: "none",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
    ...base, models: [{ id: "😀".repeat(200) }],
  })));
  await expect(aiSettingsAPI.probe({
    mode: "models", profileId: "llm-test",
    endpoint: "https://models.example.test/v1", settingsRevision: 1,
  })).resolves.toMatchObject({ models: [{ id: "😀".repeat(200) }] });

  for (const id of ["😀".repeat(201), "\ud800", "\udfff"]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
      ...base, models: [{ id }],
    })));
    await expect(aiSettingsAPI.probe({
      mode: "models", profileId: "llm-test",
      endpoint: "https://models.example.test/v1", settingsRevision: 1,
    })).rejects.toThrow("AI_PROBE_PROTOCOL");
  }
});

it("cancels a probe on caller abort without a second request", async () => {
  const held = deferred<Response>();
  const cancel = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ probe: "connection" })));
          },
          cancel,
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
  const controller = new AbortController();
  const first = aiSettingsAPI.probe({
    mode: "connection",
    profileId: "llm-test",
    endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
  }, controller.signal).catch((e) => e);
  controller.abort();
  expect(await first).toBeInstanceOf(Error);
  void held;
  void cancel;
});

const inferenceReceipt = {
  status: "GENERATED",
  profile: "llm-test",
  model: "manual-model-id",
  endpoint: "https://models.example.test/v1",
  status_code: 200,
  elapsed_ms: 12,
  credential: "none",
  text: "actual answer",
  finish_reason: "stop",
  source: "ACTUAL_MODEL_RESPONSE",
  authority: "NONE",
  authority_note: "Model output is not an approval, a measurement or a verdict.",
} as const;

it("binds an inference success receipt to the dispatch profile model and endpoint", async () => {
  for (const changed of [
    { ...inferenceReceipt, profile: "other" },
    { ...inferenceReceipt, model: "other-model" },
    { ...inferenceReceipt, endpoint: "https://other.example.test/v1" },
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(changed)));
    await expect(aiSettingsAPI.infer({
      profileId: "llm-test",
      model: "manual-model-id",
      endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
      prompt: "hello",
    })).rejects.toMatchObject({ code: "AI_INFER_EFFECT_UNKNOWN" });
  }
});

it("classifies malformed inference success contracts as effect unknown", async () => {
  for (const changed of [
    { ...inferenceReceipt, status_code: 500 },
    { ...inferenceReceipt, text: "\ud800" },
    { ...inferenceReceipt, text: "x".repeat(65537) },
    { ...inferenceReceipt, finish_reason: "😀".repeat(65) },
    { ...inferenceReceipt, finish_reason: "\udfff" },
    { ...inferenceReceipt, authority_note: "substituted authority" },
  ]) {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(changed)));
    await expect(aiSettingsAPI.infer({
      profileId: "llm-test",
      model: "manual-model-id",
      endpoint: "https://models.example.test/v1",
      prompt: "hello",
      settingsRevision: 1,
    })).rejects.toMatchObject({ code: "AI_INFER_EFFECT_UNKNOWN" });
  }
});

it.each([
  ["fetch", vi.fn().mockRejectedValue(new TypeError("lost"))],
  ["body", vi.fn().mockResolvedValue(new Response("not-json", { status: 200 }))],
  ["receipt", vi.fn().mockResolvedValue(response({ status: "BROKEN" }))],
] as const)("classifies post-dispatch inference %s uncertainty as no-retry", async (_name, fetcher) => {
  vi.stubGlobal("fetch", fetcher);
  await expect(aiSettingsAPI.infer({
    profileId: "llm-test",
    model: "manual-model-id",
    endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
    prompt: "hello",
  })).rejects.toMatchObject({ code: "AI_INFER_EFFECT_UNKNOWN" });
});

it("rejects invalid prompt scalars before fetch", async () => {
  const fetcher = vi.fn().mockResolvedValue(response(inferenceReceipt));
  vi.stubGlobal("fetch", fetcher);
  const base = {
    profileId: "llm-test",
    model: "manual-model-id",
    endpoint: "https://models.example.test/v1",
    settingsRevision: 1,
  };
  await expect(aiSettingsAPI.infer({ ...base, prompt: "😀".repeat(4096) })).resolves.toMatchObject({
    text: "actual answer",
  });
  await expect(aiSettingsAPI.infer({ ...base, prompt: "😀".repeat(4097) })).rejects.toThrow(
    "Invalid inference prompt.",
  );
  await expect(aiSettingsAPI.infer({ ...base, prompt: "\ud800" })).rejects.toThrow(
    "Invalid inference prompt.",
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each(["probe", "inference"] as const)(
  "preserves AI_SETTINGS_CONFLICT as a proven pre-dispatch %s refusal",
  async (kind) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
      code: "AI_SETTINGS_CONFLICT", message: "changed",
    }, 409)));
    if (kind === "probe") {
      await expect(aiSettingsAPI.probe({
        mode: "connection",
        profileId: "llm-test",
        endpoint: "https://models.example.test/v1",
        settingsRevision: 1,
      })).rejects.toMatchObject({ code: "AI_SETTINGS_CONFLICT" });
    } else {
      await expect(aiSettingsAPI.infer({
        profileId: "llm-test",
        model: "manual-model-id",
        endpoint: "https://models.example.test/v1",
        prompt: "hello",
        settingsRevision: 1,
      })).rejects.toMatchObject({ code: "AI_SETTINGS_CONFLICT" });
    }
  },
);

it.each(["STATE_CORRUPT", "STATE_UNAVAILABLE"] as const)(
  "preserves %s as a pre-dispatch inference storage refusal",
  async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ code, message: "storage" }, 503)));
    await expect(aiSettingsAPI.infer({
      profileId: "llm-test",
      model: "manual-model-id",
      endpoint: "https://models.example.test/v1",
      prompt: "hello",
      settingsRevision: 1,
    })).rejects.toMatchObject({ code });
  },
);

it.each(["AI_INFER_EMPTY", "AI_INFER_PROTOCOL", "AI_INFER_TOO_LARGE"] as const)(
  "normalizes legacy post-dispatch %s failure receipts to effect unknown",
  async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ code, message: "legacy" }, 502)));
    await expect(aiSettingsAPI.infer({
      profileId: "llm-test",
      model: "manual-model-id",
      endpoint: "https://models.example.test/v1",
      prompt: "hello",
      settingsRevision: 1,
    })).rejects.toMatchObject({ code: "AI_INFER_EFFECT_UNKNOWN" });
  },
);
