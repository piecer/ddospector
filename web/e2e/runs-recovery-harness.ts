// A17 controls transport scheduling, not the application, controller or decoder.
import { expect, test as base, type Page, type Route } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { build } from "vite";
import type { Detail, EventPage, Request as Intent, RunEvent } from "../src/pages/runs/types";
import { workspaceFixture } from "../src/test/fixtures";
import { vectors } from "./runs-client-vectors";
import { monitor, type Fault, type Operation } from "./fixtures/runs-recovery-storage";

const root = resolve(import.meta.dirname, "../..");
const origin = "http://127.0.0.1:39017";
const key = "aiddos.s02.pending.v1";
export const runs = "/api/v1/offline-runs";
const scenarios = "/api/v1/scenarios";
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
export function encode(value: unknown): string {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
export function receipt(d: Detail, pinned = false) {
  const { mode, request_id, scenario_id, scenario_version, scenario_digest } = d.run;
  const request = { mode, request_id, scenario_id, scenario_version, scenario_digest };
  const checkpoint = pinned ? { run: d.run, source_revision: d.snapshot.source_revision,
    result_digest: d.result?.digest ?? null } : null;
  return encode({ schema_version: 1, request, request_digest: sha(encode(request)), checkpoint });
}

// Build the real application once per worker, without trusting stale dist files.
async function inputs() {
  const source = realpathSync(process.env.A16_CAPTURE!);
  expect(relative(join(root, "implementation-evidence/cases"), source)).toMatch(
    /^test_fresh_offline_client_wire-[a-f0-9]{32}\/aiddos-i0-[a-f0-9]{32}\/application-client-wire$/,
  );
  const { sample, receipts, rows } = vectors(root, source);
  const body = (label: string) => JSON.parse(Buffer.from(
    rows.find(r => r.label === "http:" + label)!.base64, "base64").toString());
  const registry = join(source, "draft.json.scenarios.json");
  expect(realpathSync(registry)).toBe(registry);
  const { versions } = JSON.parse(readFileSync(registry, "utf8")).scenarios[0];
  expect(versions).toHaveLength(2);
  expect(versions[1]).toEqual(sample.queued.snapshot.scenario);
  expect(receipt(sample.queued)).toBe(receipts.initial);
  expect(receipt(sample.queued, true)).toBe(receipts.queued);
  const result = await build({ root: join(root, "web"), configFile: false, envDir: false,
    logLevel: "error", publicDir: false, build: { write: false } });
  const built = Array.isArray(result) ? result[0] : result;
  if (!("output" in built)) throw Error("No application bundle");
  const files = new Map<string, Buffer>();
  for (const part of built.output)
    files.set("/" + part.fileName, Buffer.from(part.type === "chunk" ? part.code : part.source));
  expect(files.has("/index.html")).toBe(true);
  return { files, sample, receipts, versions, body, wire: sha(readFileSync(join(source, "wire.json"))) };
}
export type Data = Awaited<ReturnType<typeof inputs>>;
export type Language = "en" | "ko";
type Answer = { status: number; data: unknown } | "drop";
function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
type Step = { path: string; method: string; answer: (body: string | null) => Answer | Promise<Answer> };
export const ok = (data: unknown, status = 200): Answer => ({ data, status });
export const detail = (d: Detail) => runs + "/" + d.run.id;
export const lookup = (d: Detail) => runs + "/by-request/" + d.run.request_id;
export function submitted(d: Detail, raw: string | null): Detail {
  const request = JSON.parse(raw!) as Intent;
  const next = { ...d, run: { ...d.run, request_id: request.request_id } };
  expect(request.request_id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  expect(raw).toBe(encode(JSON.parse(receipt(next)).request));
  return next;
}

// Only synthesize timelines for the specific replay states exercised here.
function events(d: Detail, data: Data) {
  const r = d.run;
  if (r.state === "SUCCEEDED") return data.body("history");
  const items: RunEvent[] = [{ seq: 1, type: "QUEUED", state: "QUEUED", at: r.created_at,
    attempt: 0, generation: 0, reason: null }];
  if (r.started_at) items.push({ seq: 2, state: "RUNNING", type: "CLAIMED", at: r.started_at,
    attempt: 1, generation: 1, reason: null });
  if (r.state === "RUNNING" && r.event_count === 3)
    items.push({ seq: 3, state: r.state, type: "SNAPSHOT_VERIFIED", at: r.updated_at,
      attempt: r.attempt, generation: r.generation, reason: null });
  if (r.cancel_requested_at) items.push({ seq: items.length + 1, type: r.state, state: r.state,
    at: r.cancel_requested_at, generation: r.generation, attempt: r.attempt,
    reason: r.state === "CANCELLED" ? "BEFORE_CLAIM" : null });
  expect(items).toHaveLength(r.event_count);
  return { schema_version: 1, run_id: r.id, after: 0, limit: 16, total: items.length, items, next_after: null };
}

export class Recovery {
  // A19 supplies captured pages; A17 retains its controlled timelines.
  timeline?: (d: Detail) => EventPage;
  readonly requests: { method: string; path: string; body: string | null; status?: number; hash?: string }[] = [];
  readonly errors: string[] = [];
  readonly steps: Step[] = [];
  readonly snapshots: unknown[] = [];
  private readonly blocked = new Set<() => void>();
  private readonly pending = new Set<Promise<void>>();
  private readonly observed = new Map<string, Detail>();
  sourceAvailable = true;
  listError = false;
  eventError = false;
  list: Detail[];
  locale: Language = "en";
  constructor(readonly page: Page, readonly data: Data) {
    this.list = [data.sample.queued, data.sample.other];
  }
  get sample() { return this.data.sample; }
  get receipts() { return this.data.receipts; }
  text(en: string, ko: string) { return this.locale === "en" ? en : ko; }
  button(en: string, ko = en) {
    return this.page.getByRole("button", { name: this.text(en, ko), exact: true });
  }
  get start() { return this.button("Start OFFLINE preparation", "OFFLINE 준비 시작"); }
  get retry() { return this.button("Retry run read", "실행 읽기 재시도"); }
  get recover() { return this.button("Retry saved request read", "저장된 요청 읽기 재시도"); }
  get replay() { return this.button("Retry identical saved request", "동일한 저장 요청 재시도"); }
  get recheck() { return this.button("Recheck recovery storage", "복구 저장소 다시 확인"); }
  get cancel() { return this.button("Cancel OFFLINE run", "OFFLINE 실행 취소"); }
  get verified() { return this.button("View submitted run", "제출한 실행 보기"); }
  get posts() { return this.requests.filter(r => r.method === "POST"); }
  get calls() { return this.requests.filter(r => r.path.startsWith(runs) && !r.path.includes("?")); }
  get eventReads() { return this.requests.filter(r => r.path.includes("/events?")); }
  get missing() { return ok(this.data.body("missing"), 404); }
  respond(path: string, answer: Answer | Step["answer"], method = "GET") {
    this.steps.push({ path, method, answer: typeof answer === "function" ? answer : () => answer });
  }
  hold(path: string, method = "GET") {
    const gate = barrier<Answer>();
    const arrived = barrier<string | null>();
    const drop = () => gate.resolve("drop");
    this.blocked.add(drop);
    this.respond(path, async raw => {
      arrived.resolve(raw);
      try { return await gate.promise; } finally { this.blocked.delete(drop); }
    }, method);
    return { arrived: arrived.promise, release: gate.resolve };
  }
  dispatch(route: Route) {
    const task = this.intercept(route);
    this.pending.add(task);
    return task.finally(() => this.pending.delete(task));
  }
  async intercept(route: Route) {
    const req = route.request(), url = new URL(req.url());
    const path = url.pathname + url.search, method = req.method(), body = req.postData();
    try {
      if (url.origin !== origin) throw Error("Outside controlled origin");
      if (req.isNavigationRequest() && method === "GET" && path === "/seed")
        return await route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Setup</title>" });
      if (method === "GET" && path === "/favicon.svg") return await route.fulfill({ status: 204 });
      const asset = this.data.files.get(path === "/runs" ? "/index.html" : path);
      if (method === "GET" && asset) return await route.fulfill({ body: asset,
        contentType: path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html" });
      const row: Recovery["requests"][number] = { method, path, body };
      this.requests.push(row);
      const send = async (answer: Answer) => {
        if (answer === "drop") { row.status = 0; return await route.abort("failed"); }
        const raw = encode(answer.data);
        row.status = answer.status;
        row.hash = sha(raw);
        await route.fulfill({ status: answer.status, body: raw, contentType: "application/json" });
      };
      const { versions } = this.data;
      if (method === "GET") {
        if (path === "/api/v1/workspace") return await send(ok(workspaceFixture()));
        if (path === `${scenarios}?offset=0&limit=20`)
          return await send(this.sourceAvailable ? ok({ revision: 2, total: 1, offset: 0,
            limit: 20, items: [versions[1]], execution_enabled: false }) : ok(this.data.body("bad-source"), 503));
        if (path === `${scenarios}/${versions[1].id}`)
          return await send(ok({ revision: 2, scenario_id: versions[1].id, versions, execution_enabled: false }));
        if (path === `${runs}?after=0&limit=20`) return await send(this.listError
          ? ok(this.data.body("unavailable"), 503) : ok({ schema_version: 1, after: 0,
            limit: 20, next_after: this.list.length > 20 ? 20 : null,
            through: this.list.length, total: this.list.length,
            items: this.list.slice(0, 20).map(d => d.run) }));
        for (const d of this.observed.values()) if (path === `${detail(d)}/events?after=0&limit=16`)
          return await send(this.eventError ? ok(this.data.body("unavailable"), 503)
            : ok(this.timeline ? this.timeline(d) : events(d, this.data)));
      }
      const step = this.steps.shift();
      expect([method, path]).toEqual([step?.method, step?.path]);
      const answer = await step!.answer(body);
      if (answer !== "drop" && answer.status < 300) {
        const d = answer.data as Detail;
        if (d.run?.id) this.observed.set(d.run.id, d);
      }
      return await send(answer);
    } catch (error) {
      this.errors.push(String(error));
      await route.abort("blockedbyclient").catch(() => {});
    }
  }
  async open(locale: Language, initial: string | null = null, readFault?: Fault | "disabled") {
    this.locale = locale;
    const { page } = this;
    const epoch = Date.UTC(2025, 0, 1);
    await page.clock.install({ time: epoch });
    await page.clock.pauseAt(epoch + 60_000);
    // Seed once, not from an init script: navigation timing is not available
    // reliably before the app and must never recreate a cleared receipt.
    await page.goto(origin + "/seed");
    await page.evaluate(({ locale, key, initial }) => {
      localStorage.setItem("aegis.locale", locale);
      if (initial !== null) sessionStorage.setItem(key, initial);
    }, { locale, key, initial });
    await page.addInitScript(monitor, { key, foreign: receipt(this.sample.other), readFault });
    await page.goto(origin + "/runs");
    await this.ready();
  }
  async ready() {
    await expect(this.page.locator("html")).toHaveAttribute("lang", this.locale);
    await expect(this.page.locator(".runs-table tbody tr")).toHaveCount(Math.min(20, this.list.length));
    await expect(this.button("Start run", "실행 시작")).toBeDisabled();
  }
  async selectVersion() {
    await this.page.getByLabel(this.text("Saved scenario", "저장된 시나리오"), { exact: true })
      .selectOption(this.sample.queued.run.scenario_id);
    const version = this.page.getByLabel(this.text("Scenario version", "시나리오 버전"), { exact: true });
    await expect(version).toHaveValue("2");
    await version.selectOption("1");
    await expect(version).toHaveValue("1");
    await version.selectOption("2");
  }
  async state(d: Detail) {
    await expect(this.page.locator(".runs-summary")).toContainText(d.run.state);
    await expect(this.retry).toBeEnabled();
    await expect(this.page.locator(".runs-timeline li")).toHaveCount(d.run.event_count);
    const full = this.page.locator(".runs-page pre[aria-label]").last();
    expect(JSON.parse((await full.textContent())!)).toEqual(d);
  }
  async fault(op: Operation, effect: Fault) {
    await this.page.evaluate(f => { window.recoveryProbe.fault = f; }, { op, effect });
  }
  async snapshot(label: string, layout?: unknown) {
    const row = await this.page.evaluate(() => {
      const { value, operations, dispatches, fault, violations, deniedReads } = window.recoveryProbe;
      return { saved: value(), operations, dispatches, fault, violations, deniedReads,
        state: document.querySelector(".runs-summary")?.textContent,
        warnings: [...document.querySelectorAll(".runs-page .notice-warning")].map(n => n.textContent),
        focus: document.activeElement?.getAttribute("class"), locale: document.documentElement.lang };
    });
    this.snapshots.push({ label, ...row, layout });
    expect(row.violations).toEqual([]);
    return { ...row, changes: row.operations.filter(op => op.op !== "read") };
  }
  async reload() {
    const prior = await this.snapshot("before reload");
    await this.page.reload();
    await this.ready();
    const after = await this.snapshot("reloaded");
    expect(after.operations[0].before).toBe(prior.saved);
  }
  async finish() {
    // Never silently satisfy a pending route or swallow a late request.
    const blocked = this.blocked.size;
    for (const drop of this.blocked) drop();
    await Promise.all(this.pending);
    const end = await this.snapshot("end");
    expect(this.steps).toEqual([]);
    expect(blocked).toBe(0);
    expect(end.fault).toBeUndefined();
    expect(this.requests.every(r => r.status !== undefined)).toBe(true);
    expect(this.errors).toEqual([]);
  }
}

export const test = base.extend<{ ui: Recovery }, { data: Data }>({
  data: [async ({ browserName }, use) => {
    expect(browserName).toBe("chromium");
    await use(await inputs());
  }, { scope: "worker" }],
  ui: async ({ page, context, data, browser }, use, info) => {
    const ui = new Recovery(page, data);
    page.on("pageerror", e => ui.errors.push(e.name));
    await context.routeWebSocket("**/*", ws => { ui.errors.push("websocket"); ws.close(); });
    await context.route("**/*", route => ui.dispatch(route));
    try { await use(ui); await ui.finish(); }
    finally {
      writeFileSync(join(process.env.A17_OUTPUT!, `${info.testId}.json`), JSON.stringify({
        scope: "controlled-browser-not-server", title: info.title, version: browser.version(),
        wire: data.wire, assets: Object.fromEntries([...data.files].map(([k, v]) => [k, sha(v)])),
        requests: ui.requests, snapshots: ui.snapshots, errors: ui.errors,
      }), { flag: "wx" });
    }
  },
});
