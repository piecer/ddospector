// Standalone S01 → Runs regression in the ordinary Playwright fixture. Only
// metadata is stored; the API process here has no execution or database setup.
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { definitionFixture } from "../src/pages/scenarios/testFixtures";
import type { ScenarioHistory, ScenarioReceipt } from "../src/pages/scenarios/types";
import { observeBrowserJSON } from "./fixtures/runs-browser-json";
import { verifyLocks } from "./runs-locks";

for (const locale of ["en", "ko"] as const) {
  test(`Runs library acknowledgement and original locks ${locale}`, async ({ page, request, baseURL }, info) => {
    expect(baseURL).toBe("http://127.0.0.1:5175");
    const c = (en: string, ko: string) => locale === "ko" ? ko : en;
    const tag = randomUUID();
    const endpoint = "/api/v1/scenarios";
    const target = async (kind: string, address: string) => {
      const result = await request.post("/api/v1/targets", { data: { name: `${kind} ${tag}`, kind, address } });
      expect(result.status()).toBe(201);
      return (await result.json()).id;
    };
    const definition = { ...definitionFixture(), name: `History ${tag}`,
      target_id: await target("DUT", "192.0.2.71"), sink_id: await target("SINK", "192.0.2.72") };
    const library = await request.get(endpoint);
    expect(library.status()).toBe(200);
    const initial = await request.post(endpoint, { data: { revision: (await library.json()).revision, definition } });
    expect(initial.status()).toBe(201);
    const first = await initial.json();
    expect(first).toMatchObject({ execution_enabled: false, scenario: { version: 1, definition } });
    const path = `${endpoint}/${first.scenario.id}`;
    const errors: string[] = [], writes: string[] = [];
    let allowSave = false;
    page.on("pageerror", e => errors.push(e.name));
    await page.route("**/*", route => {
      const r = route.request(), u = new URL(r.url());
      if (u.origin === baseURL) {
        if (r.method() === "GET") return route.continue();
        if (allowSave && u.pathname + u.search === path && r.method() === "PUT") {
          allowSave = false;
          writes.push(path);
          return route.continue();
        }
      }
      errors.push(`${r.method()} ${u.pathname}`);
      return route.abort("blockedbyclient");
    });
    await page.addInitScript(lang => localStorage.setItem("aegis.locale", lang), locale);
    await page.goto("/profiles");
    const trigger = page.locator(".scenario-list article").filter({ hasText: definition.name })
      .getByRole("button", { name: c("Scenario history", "시나리오 이력"), exact: true });
    await trigger.click();
    const history = page.getByRole("dialog", { name: c("Scenario history", "시나리오 이력") });
    await expect(history.getByText(first.scenario.digest, { exact: true })).toBeVisible();
    await history.getByRole("button", { name: c("Edit scenario", "시나리오 수정"), exact: true }).click();
    const editor = page.getByRole("dialog", { name: c("Edit scenario", "시나리오 수정") });
    const policy = editor.getByLabel(c("Policy version", "정책 버전"), { exact: true });
    const next = { ...definition, policy_version: "declared-2" };
    await policy.fill(next.policy_version);
    const body = await observeBrowserJSON(page, [`PUT ${path}`, `GET ${path}`]);
    const saved = page.waitForResponse(r => r.url() === baseURL + path && r.request().method() === "PUT");
    const readback = page.waitForResponse(r => r.url() === baseURL + path && r.request().method() === "GET");
    allowSave = true;
    await editor.getByRole("button", { name: c("Save new version", "새 버전 저장") }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    const second = await body<ScenarioReceipt>(response);
    expect(second).toMatchObject({ revision: first.revision + 1, execution_enabled: false,
      scenario: { id: first.scenario.id, version: 2, definition: next } });
    const versions = [first.scenario, second.scenario];
    const confirmed = await readback;
    expect(confirmed.status()).toBe(200);
    expect((await body<ScenarioHistory>(confirmed)).versions).toEqual(versions);
    await expect(editor).not.toBeVisible();
    await expect(page.getByText(c("Scenario saved and verified in immutable history. No execution was started.",
      "불변 이력에서 시나리오 저장을 확인했습니다. 실행은 시작되지 않았습니다."), { exact: true })).toBeVisible();
    await verifyLocks(page, request, info, locale, versions);
    expect(writes).toEqual([path]);
    expect(errors).toEqual([]);
  });
}
