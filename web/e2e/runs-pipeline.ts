// A18: observe actual fetch responses, including repeated requests to the same URL.
import { expect, type Page, type BrowserContext, type Locator, type Request } from "@playwright/test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { monitor } from "./fixtures/runs-recovery-storage";
import { canonical, parseJSON } from "../src/pages/scenarios/json";
import { term } from "../src/pages/runs/labels";
import { RECEIPT_KEY } from "../src/pages/runs/receipt";
import type { Detail, EventPage, RunPage } from "../src/pages/runs/types";

const out = process.env.I3_WEB_OUTPUT!;
const origin = process.env.I3_WEB_ORIGIN!;
const runs = "/api/v1/offline-runs";
const list = runs + "?after=0&limit=20";
const path = (d: Detail) => `${runs}/${d.run.id}`;
const events = (d: Detail) => path(d) + "/events?after=0&limit=16";
const save = (name: string, text: string) => writeFileSync(join(out, name), text, { flag: "wx" });

type Sample = { method: string; path: string; status: number; raw: string };
type Negative = { label: "stale" | "foreign" | "invalid"; path: string; raw: string };
declare global {
  interface Window {
    pipeline: { samples: Sample[]; sources: Sample[]; gate?: "hold" | "drop" | "ack" | "late";
      releaseAck?: () => void; releaseLate?: () => void; consumed?: () => boolean;
      inject?: Negative; negatives: (Negative & { index: number })[];
      release?: () => void; dropped?: boolean; click?: string; guard?: AbortController };
  }
}

function observe(prefix: string) {
  if (location.pathname !== "/runs") return;
  const state: Window["pipeline"] = window.pipeline = { samples: [], sources: [], negatives: [] };
  const send = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    const response = await send(input, init);
    if (url.pathname.startsWith("/api/v1/scenarios") && response.url === url.href) {
      state.sources.push({ path: url.pathname + url.search, method: init?.method ?? "GET",
        status: response.status, raw: await response.clone().text() });
    }
    if (!url.pathname.startsWith(prefix)) return response;
    if (response.url !== url.href || response.headers.get("cache-control") !== "no-store") {
      window.recoveryProbe.violations.push("unexpected response origin or cache policy");
    }
    const bytes = await response.clone().arrayBuffer();
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const method = init?.method ?? "GET";
    state.samples.push({ method, path: url.pathname + url.search, status: response.status, raw });
    // Only the consumer gets the negative. Preserve the unmodified HTTP sample above.
    if (state.inject && method === "GET" && url.pathname + url.search === state.inject.path) {
      const input = state.inject;
      delete state.inject;
      state.negatives.push({ ...input, index: state.samples.length - 1 });
      return new Response(input.raw, { headers: { "Content-Type": "application/json" } });
    }
    // The fault is only on the browser's delivery path, after the actual HTTP read.
    if (state.gate === "ack" && method === "POST" && url.pathname === prefix) {
      delete state.gate;
      await new Promise<void>(resolve => { state.releaseAck = resolve; });
      return response;
    }
    if (state.gate && method === "GET" && /^\/[a-f0-9-]{36}$/.test(url.pathname.slice(prefix.length))) {
      const gate = state.gate;
      delete state.gate;
      if (gate === "drop") {
        state.dropped = true;
        throw new TypeError("Test-only withheld detail");
      }
      if (gate === "late") {
        await new Promise<void>(resolve => { state.releaseLate = resolve; });
        // Transport releases its reader after decoding. An aborted read cannot count.
        delete state.releaseLate;
        state.consumed = () => response.bodyUsed && response.body?.locked === false && !init?.signal?.aborted;
      } else if (gate === "hold") {
        await new Promise<void>(resolve => { state.release = resolve; });
      } else window.recoveryProbe.violations.push("expected a submission ACK");
    }
    return response;
  };
}

export class Pipeline {
  readonly errors: string[] = [];
  private readonly sourceHeaders = new Set<Request>();
  private sourceAborts = 0;
  readonly posts: string[] = [];
  private permit?: string;
  readonly seed = JSON.parse(readFileSync(join(out, "seed.json"), "utf8"));
  readonly lang = this.seed.source === "corrupt" ? "ko" : "en";
  constructor(readonly page: Page, readonly context: BrowserContext) {}
  text(en: string, ko: string) { return this.lang === "ko" ? ko : en; }
  button(en: string, ko = en, tab = this.page) {
    return tab.getByRole("button", { name: this.text(en, ko), exact: true });
  }
  get submitted() { return this.button("View submitted run", "제출한 실행 보기"); }
  get cancel() { return this.button("Cancel OFFLINE run", "OFFLINE 실행 취소"); }
  get start() { return this.button("Start OFFLINE preparation", "OFFLINE 준비 시작"); }
  async install(resumed: boolean) {
    expect(this.seed.owner).toBe(process.env.A04_OWNER);
    expect(origin).toBe("http://127.0.0.1:5175");
    const args = { key: RECEIPT_KEY, foreign: "" };
    await this.context.addInitScript(lang => {
      if (location.pathname === "/runs") localStorage.setItem("aegis.locale", lang);
    }, this.lang);
    await this.context.addInitScript(monitor, args);
    // Both wrappers delegate to the native fetch, regardless of init script order.
    await this.context.addInitScript(observe, runs);
    if (resumed) {
      await this.page.evaluate(monitor, args);
      await this.page.evaluate(observe, runs);
    }
    this.context.on("weberror", () => this.errors.push("page error"));
    this.context.on("requestfailed", r => {
      // Chromium can retire an already consumed source stream. Each document
      // separately requires the completed clone and the matching rendered state.
      if (this.sourceHeaders.has(r) && r.failure()?.errorText === "net::ERR_ABORTED") this.sourceAborts++;
      else this.errors.push(r.method() + " " + new URL(r.url()).pathname);
    });
    this.context.on("response", r => {
      if (r.request().method() === "GET" && (
        (r.url() === origin + "/api/v1/scenarios?offset=0&limit=20" && [200, 503].includes(r.status())) ||
        (r.url() === origin + "/api/v1/scenarios/" + this.seed.scenario.id && r.status() === 200)
      )) this.sourceHeaders.add(r.request());
      if (r.status() >= 300 && r.status() < 400) this.errors.push("redirect");
    });
    if (!resumed) await this.context.routeWebSocket("**/*", socket => { this.errors.push("socket"); socket.close(); });
    await this.context.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      try {
        expect(url.origin).toBe(origin);
        if (req.method() === "GET") return await route.continue();
        const permit = this.permit;
        this.permit = undefined;
        if (!permit || req.method() !== "POST" || req.url() !== origin + permit || req.frame() !== this.page.mainFrame())
          throw Error("unexpected mutation");
        expect(await this.page.evaluate(() => window.pipeline.click)).toBe(permit);
        this.posts.push(permit);
        await route.continue({ headers: { ...req.headers(), "x-a04-owner": this.seed.owner } });
      } catch (error) {
        this.errors.push(String(error));
        await route.abort("blockedbyclient").catch(() => {});
      }
    });
  }
  async mutate(button: Locator, url: string) {
    await button.evaluate((el, url) => {
      delete window.pipeline.click;
      el.addEventListener("click", event => {
        if (event.isTrusted) window.pipeline.click = url;
      }, { capture: true, once: true });
    }, url);
    this.permit = url;
    await button.click();
    await expect.poll(() => this.permit === undefined).toBe(true);
  }
  async receipt(tab = this.page) { return tab.evaluate(() => window.recoveryProbe.value()); }
  async record(name: string, tab = this.page) {
    const record = await tab.evaluate(() => {
      const { value, operations, dispatches, violations } = window.recoveryProbe;
      return { saved: value(), changes: operations.filter(x => x.op !== "read"),
        dispatches: dispatches.map(({ at, ...d }) => ({ ...d, atUs: Math.round(at * 1000) })),
        violations, samples: window.pipeline.samples, sources: window.pipeline.sources,
        late: window.pipeline.releaseLate ? "held" : window.pipeline.consumed?.() ? "consumed" : null,
        negatives: window.pipeline.negatives, dropped: !!window.pipeline.dropped };
    });
    save(name + ".json", JSON.stringify(record));
    expect(record.violations).toEqual([]);
    expect(this.errors).toEqual([]);
    return record;
  }
  async sample(url: string, index: number, tab = this.page) {
    const read = () => tab.evaluate(({ url, index }) =>
      window.pipeline.samples.filter(s => s.path === url)[index], { url, index });
    await expect.poll(async () => !!await read()).toBe(true);
    const s = await read();
    expect(s.status).toBe(url === runs ? 202 : 200);
    expect(s.raw).toBe(canonical(parseJSON(s.raw)));
    return s.raw;
  }
  async checkView(d: Detail, tab = this.page, stale = false) {
    const run = d.run;
    const panel = tab.locator(".panel").filter({ has: tab.getByRole("heading", {
      name: this.text("Run details", "실행 상세"), exact: true,
    }) });
    await expect(panel.locator(".runs-summary h3")).toHaveText(term(this.lang, run.state));
    await expect(panel.locator("p.runs-identity").first()).toHaveText(run.id);
    await expect(panel.getByText(run.request_id, { exact: true })).toBeVisible();
    await expect(panel.locator("dl.detail-list").getByText(run.snapshot_digest, { exact: true })).toBeVisible();
    await expect(panel.locator(".runs-progress strong")).toHaveText([
      `${run.attempt} / 3`, `${run.generation}`, `${run.event_count} / 16`,
    ]);
    await expect(panel.getByText(/Observations are not proof|관찰은 원래 제출 의도/)).toBeVisible();
    const badge = panel.locator(".runs-summary").getByText(this.text("Stale", "오래됨"), { exact: true });
    if (stale) {
      await expect(badge).toBeVisible();
      await expect(panel.getByText(/Last verified data retained|마지막 검증 데이터를 보존/)).toBeVisible();
    } else await expect(badge).toHaveCount(0);
    const raw = await panel.locator("pre").textContent();
    expect(parseJSON(raw!)).toEqual(d);
    if (run.state === "SUCCEEDED") {
      expect(d.result?.evaluation).toBe("NOT_EVALUATED");
      expect(d.result?.measurements).toBeNull();
      expect(d.result?.defense_verdict).toBeNull();
      const result = panel.locator("section p.runs-identity");
      await expect(result).toBeVisible();
      await expect(result).toHaveText(d.result!.digest);
      await expect(panel.getByText(/Defense not evaluated; measurements null|방어 미평가; 측정값 null/)).toBeVisible();
    } else expect(d.result).toBeNull();
    if (run.state !== "QUEUED")
      await expect(this.button("Cancel OFFLINE run", "OFFLINE 실행 취소", tab)).toBeDisabled();
    return canonical(parseJSON(raw!));
  }
  async timeline(d: Detail, tab = this.page) {
    const count = d.run.event_count;
    const items = tab.locator(".runs-timeline li");
    await expect(items).toHaveCount(count);
    const raw = await tab.evaluate(key => window.pipeline.samples.filter(s => s.path === key).at(-1)?.raw, events(d));
    const page = parseJSON(raw!) as EventPage;
    expect(page.run_id).toBe(d.run.id);
    expect(page.items).toHaveLength(count);
    for (const [i, event] of page.items.entries()) {
      const row = items.nth(i);
      await expect(row.locator("strong")).toHaveText(`${i + 1}. ${term(this.lang, event.type)}`);
      await expect(row.locator("time")).toHaveText(event.at);
      await expect(row.locator("small")).toContainText(event.state);
      await expect(row.locator("small")).toContainText(`${event.attempt} / ${event.generation}`);
      if (event.reason) await expect(row.locator("p")).toContainText(`(${event.reason})`);
    }
    return raw;
  }
  async sourceAbsent(tab = this.page) {
    await expect(tab.getByText(this.lang === "ko" ? /시나리오 원본을 사용할 수 없습니다/ : /No saved scenarios/)).toBeVisible();
    await expect(this.button("Start OFFLINE preparation", "OFFLINE 준비 시작", tab)).toBeDisabled();
  }
  async reopen(terminal: Detail, label: "reload" | "cold") {
    const tab = label === "reload" ? this.page : await this.context.newPage();
    const response = label === "reload" ? await tab.reload() : await tab.goto(origin + "/runs");
    expect(response?.headers()["x-replay-owner"]).toBe(this.seed.owner);
    await this.sourceAbsent(tab);
    const listing = parseJSON(await this.sample(list, 0, tab)) as RunPage;
    expect(listing.items).toContainEqual(terminal.run);
    // The earlier history can predate a poll. A fresh document must render
    // every terminal row, including the withdrawn sibling, before selection.
    const rows = tab.locator(".runs-table tbody tr");
    await expect(rows).toHaveCount(listing.items.length);
    for (const run of listing.items) {
      const row = rows.filter({ has: this.button(run.id, run.id, tab) });
      await expect(row.locator("td:nth-child(2) small")).toHaveText(run.state);
      await expect(row.locator("time")).toHaveText(run.created_at);
      await expect(row.locator("td:nth-child(3) small")).toHaveText(`${run.event_count} ${this.text("events", "이벤트")}`);
    }
    if (label === "reload") await tab.locator(".runs-table").screenshot({ path: join(out, "history.png") });
    await expect(tab.locator(".runs-summary")).toHaveCount(0);
    await expect(this.button("View submitted run", "제출한 실행 보기", tab)).toHaveCount(0);
    await expect(this.button("Retry saved request read", "저장된 요청 읽기 재시도", tab)).toHaveCount(0);
    await this.button(terminal.run.id, terminal.run.id, tab).click();
    const bytes = await this.sample(path(terminal), 0, tab);
    expect(bytes).toBe(canonical(terminal));
    save(label + ".body", bytes);
    save(label + ".dom", await this.checkView(terminal, tab));
    await this.timeline(terminal, tab);
    const proof = await this.record(label, tab);
    expect(proof.sources).toHaveLength(1);
    expect(proof.sources[0].status).toBe(this.lang === "ko" ? 503 : 200);
    const source = parseJSON(proof.sources[0].raw) as { code?: string; items?: unknown[] };
    if (this.lang === "ko") expect(source.code).toBe("SCENARIO_STATE_CORRUPT");
    else expect(source.items).toEqual([]);
    expect(proof.saved).toBeNull();
    expect(proof.changes).toEqual([]);
    expect(proof.dispatches.map(d => d.path)).toEqual([list, path(terminal), events(terminal)]);
    if (tab !== this.page) await tab.close();
  }
  async finish(queued: Detail, cancel = false) {
    const page = this.page;
    save("queued.dom", await this.checkView(queued));
    await this.timeline(queued);
    expect(await this.receipt()).toBeNull();
    // Exercise a slow checkpoint as well as the immediate one. A further poll
    // after the barrier is still required before cancel in both locales.
    if (cancel && this.lang === "ko") expect(await this.sample(path(queued), 2)).toBe(canonical(queued));
    const before = await this.record("queued");
    const first = before.samples.find(s => s.path === path(queued));
    expect(first?.raw).toBe(canonical(queued));
    save("queued.body", first!.raw);
    // A separate process owns admission: never trigger work over HTTP or from the page.
    save("queued.id", queued.run.id);
    save("queued.ready", "");
    await expect.poll(() => existsSync(join(out, "queued.checked"))).toBe(true);
    let terminal: Detail;
    if (cancel) {
      await expect.poll(() => page.evaluate(key => window.pipeline.samples.filter(s => s.path === key).length,
        path(queued))).toBeGreaterThan(before.samples.filter(s => s.path === path(queued)).length);
      await this.mutate(this.cancel, path(queued) + "/cancel");
      terminal = parseJSON(await this.sample(path(queued) + "/cancel", 0)) as Detail;
      expect(terminal.run.state).toBe("CANCELLED");
    } else {
      // No refresh or verifier GET here: the selected view must learn completion by polling.
      await expect(page.locator(".runs-summary")).toContainText("SUCCEEDED");
      const sample = await page.evaluate(key => window.pipeline.samples.filter(s => s.path === key).at(-1), path(queued));
      terminal = parseJSON(sample!.raw) as Detail;
      expect(terminal.run.state).toBe("SUCCEEDED");
    }
    expect(terminal.run.id).toBe(queued.run.id);
    expect(terminal.snapshot).toEqual(queued.snapshot);
    save("terminal.dom", await this.checkView(terminal));
    await this.timeline(terminal);
    await page.locator(".runs-summary").evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await page.screenshot({ path: join(out, "terminal.png") });
    const complete = await this.record("terminal");
    expect(complete.changes).toEqual(before.changes);
    expect(complete.saved).toBeNull();
    save("terminal.id", terminal.run.id);
    save("terminal.ready", "");
    await expect.poll(() => existsSync(join(out, "terminal.checked"))).toBe(true);
    await this.reopen(terminal, "reload");
    await this.reopen(terminal, "cold");
    expect(this.errors).toEqual([]);
    save("pipeline.json", JSON.stringify({ posts: this.posts, errors: this.errors, lang: this.lang,
      sourceAborts: this.sourceAborts }));
  }
}

export async function afterRecovery(page: Page, context: BrowserContext) {
  const ui = new Pipeline(page, context);
  await ui.install(true);
  await ui.sourceAbsent();
  save("recovered.ready", "");
  await expect.poll(() => existsSync(join(out, "recovered.checked"))).toBe(true);
  await ui.submitted.click();
  const queued = parseJSON(readFileSync(join(out, "original.body"), "utf8")) as Detail;
  expect(await ui.sample(path(queued), 0)).toBe(canonical(queued));
  await ui.finish(queued);
  expect(ui.posts).toEqual([]);
}
