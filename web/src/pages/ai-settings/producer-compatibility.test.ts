import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { aiSettingsAPI } from "./client";
import { profileIssue } from "./validation";
import type { AISettingsSnapshot } from "./types";

// Exact independent-review TestClient/server response bytes; never reconstructed.
// Original hashes and provenance are retained in fix-evidence.
afterEach(() => vi.unstubAllGlobals());
it.each([
  "numeric-tld",
  "hex-looking-host",
  "unicode-cyrillic-casefold",
  "unicode-latin-casefold",
])(
  "accepts the real producer's %s response without changing literals",
  async (id) => {
    const body = readFileSync(
      `${process.cwd()}/src/pages/ai-settings/test-data/${id}-put-response.json`,
      "utf8",
    );
    const expected = JSON.parse(body);
    const fetcher = vi.fn().mockImplementation(() => new Response(body));
    vi.stubGlobal("fetch", fetcher);
    const actual = await aiSettingsAPI.read();
    expect(actual).toEqual(expected);
    for (const profile of actual.profiles)
      expect(profileIssue(profile, actual.profiles, true)).toBeNull();
    expect(await aiSettingsAPI.read()).toEqual(expected);
    expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
      "/api/v1/ai-settings",
      "/api/v1/ai-settings",
    ]);
  },
);

it("keeps historical Unicode endpoint bytes readable but not current-write admissible", async () => {
  const historical: AISettingsSnapshot = {
    revision: 1,
    profiles: [{
      id: "legacy-unicode",
      name: "Legacy Unicode",
      format: "openai",
      model: "legacy-model",
      base_url: "https://예시.한국/모델",
      credential_env: "",
      rate_per_second: 0,
      rate_per_minute: 0,
      context_window_k: 0,
      streaming: true,
      max_tokens: 0,
      max_tokens_field: "",
      thinking_type: "",
      reasoning_effort: "",
      retry: {
        connect: { attempts: 0, interval_ms: 0 },
        empty: { attempts: 0, interval_ms: 0 },
        stream: { attempts: 0, interval_ms: 0 },
      },
    }],
    default_profile_id: null,
    agent_profile_id: null,
    updated_at: "2026-01-01T00:00:00Z",
    execution_enabled: false,
    connection_status: "not_tested",
  };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(historical))));
  const actual = await aiSettingsAPI.read();
  expect(actual).toEqual(historical);
  expect(profileIssue(actual.profiles[0], actual.profiles, true)).toBeNull();
  expect(profileIssue(actual.profiles[0], actual.profiles)).toBe("base_url");
});
