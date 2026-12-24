// Real development E2E only. Follow the acknowledged S01 update through the
// same browser session. The campaign below is a setup draft, not a Run.
import { expect, type APIRequestContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";
import type { ScenarioVersion } from "../src/pages/scenarios/types";
import { observeBrowserJSON } from "./fixtures/runs-browser-json";

async function show(page: Page, route: string) {
  await page.keyboard.press("Control+k");
  const field = page.getByRole("textbox", { name: /Find a page|메뉴 찾기/ });
  await expect(field).toBeFocused();
  await page.keyboard.type(route);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/${route}$`));
}

async function enter(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 100; i++) {
    if (await target.evaluate(el => document.activeElement === el)) {
      await page.keyboard.press("Enter");
      return;
    }
    await page.keyboard.press("Tab");
  }
  throw Error(`Keyboard did not reach ${target}`);
}

async function locked(button: Locator, reason?: string) {
  await expect(button).toBeVisible();
  await expect(button).toBeDisabled();
  if (reason) await expect(button).toHaveAccessibleDescription(reason);
  await button.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
  expect(await button.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el instanceof HTMLButtonElement && el.disabled &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) &&
      document.documentElement.scrollWidth <= innerWidth;
  })).toBe(true);
}

export async function verifyLocks(page: Page, request: APIRequestContext, info: TestInfo,
  locale: "en" | "ko", versions: ScenarioVersion[]) {
  const c = (en: string, ko: string) => locale === "ko" ? ko : en;
  const current = versions[1];
  const name = `Draft ${randomUUID()}`;
  const setup = await request.post("/api/v1/campaigns", { data: {
    name, objective: "OFFLINE display check only", target_id: current.definition.target_id,
    profile_id: current.definition.profile_id,
  } });
  expect(setup.status()).toBe(201);
  const draft = await setup.json();
  expect(draft).toMatchObject({ name, status: "draft" });
  const workspace = async () => {
    const result = await request.get("/api/v1/workspace");
    expect(result.status()).toBe(200);
    return result.json();
  };
  const initial = await workspace();
  expect(initial.campaigns).toContainEqual(draft);
  expect(initial.capabilities).toMatchObject({ live_execution: false, mcp_connect: false });
  expect(initial.agent_profile.execution_enabled).toBe(false);
  const denied: string[] = [], reads: string[] = [], widths: number[] = [];
  const origin = new URL(page.url()).origin;
  expect(origin).toBe("http://127.0.0.1:5175");
  // The spec's one allowed PUT has already been consumed. Keep its guard installed.
  page.on("request", req => {
    const url = new URL(req.url());
    if (url.origin !== origin || req.method() !== "GET") denied.push(req.method() + " " + url.pathname);
    if (url.pathname.startsWith("/api/")) reads.push(url.pathname);
  });
  const button = (en: string, ko = en) => page.getByRole("button", { name: c(en, ko), exact: true });
  const capture = async (what: string) => {
    const path = info.outputPath(`a19-${locale}-${what}.png`);
    await page.screenshot({ path });
    await info.attach(what, { path, contentType: "image/png" });
  };
  // Reload to hydrate the actual draft in the workspace before navigating.
  await page.reload();
  const card = page.locator(".scenario-list article").filter({ hasText: current.definition.name });
  await expect(card).toContainText(current.id);
  await expect(card).toContainText(current.definition.policy_version);
  const body = await observeBrowserJSON(page, ["GET /api/v1/offline-runs?after=0&limit=20"]);
  const storage = page.waitForResponse(r => new URL(r.url()).pathname === "/api/v1/offline-runs" && r.status() === 503);
  await show(page, "runs");
  expect(await body(await storage)).toEqual({ code: "RUN_DB_NOT_CONFIGURED", message: "Offline run storage is not configured." });
  await expect(page.getByText(c("Run history is unavailable, not empty.", "실행 이력을 사용할 수 없습니다. 빈 이력이 아닙니다."), { exact: false })).toBeVisible();
  const select = page.getByLabel(c("Saved scenario", "저장된 시나리오"), { exact: true });
  await expect(select.locator(`option[value="${current.id}"]`)).toHaveCount(1);
  await select.selectOption(current.id);
  const version = page.getByLabel(c("Scenario version", "시나리오 버전"), { exact: true });
  await expect(version).toHaveValue("2");
  for (const expected of versions) {
    await version.selectOption(String(expected.version));
    await expect(page.locator(".runs-form .runs-identity")).toContainText(expected.digest);
    await expect(button("Start OFFLINE preparation", "OFFLINE 준비 시작")).toBeDisabled();
  }
  const sizes = [[1440, 1000], [1024, 900], [390, 844], [780, 380]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await locked(button("Start run", "실행 시작"), c(
      "Live execution is disabled on the server. Campaign drafts do not start runs.",
      "서버에서 라이브 실행이 비활성화되어 있습니다. 캠페인 초안은 실행되지 않습니다."));
    await capture(`runs-${width}`);
  }
  const ready = page.waitForResponse(r => r.url() === origin + "/api/v1/chat/runtime" && r.status() === 200);
  await show(page, "agent");
  await ready;
  await enter(page, page.locator("details.chat-assignment > summary"));
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await locked(button("Run agent", "에이전트 실행"));
    await locked(button("Connect MCP", "MCP 연결"));
    await capture(`agent-${width}`);
  }
  await show(page, "campaigns");
  const trigger = button(name);
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await enter(page, trigger);
    const dialog = page.getByRole("dialog", { name: c("Campaign draft details", "캠페인 초안 상세") });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(draft.id, { exact: true })).toBeVisible();
    await locked(dialog.getByRole("button", { name: c("Start run", "실행 시작"), exact: true }), c(
      "This draft grants no execution authority. The server does not allow live runs.",
      "이 초안은 실행을 승인하지 않습니다. 서버에서 라이브 실행을 허용하지 않습니다."));
    await capture(`campaign-${width}`);
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    await expect(trigger).toBeFocused();
    widths.push(width);
  }
  const history = await request.get(`/api/v1/scenarios/${current.id}`);
  expect(history.status()).toBe(200);
  expect((await history.json()).versions).toEqual(versions);
  expect(await workspace()).toEqual(initial);
  expect(denied).toEqual([]);
  expect(reads).toContain(`/api/v1/scenarios/${current.id}`);
  await info.attach("a19-locks", { contentType: "application/json", body: JSON.stringify({
    locale, widths, reads, denied, scenario: current.id, digests: versions.map(r => r.digest), campaign: draft.id,
  }) });
}
