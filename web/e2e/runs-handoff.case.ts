import { test, expect, type Page, type TestInfo } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeResponse, bodyLimit, type Context } from "../src/pages/runs/client";
import type { Detail, EventPage, RunPage } from "../src/pages/runs/types";
import { RECEIPT_KEY } from "../src/pages/runs/receipt";
import { term } from "../src/pages/runs/labels";

const api = "/api/v1/offline-runs";
const origin = process.env.I3_WEB_ORIGIN!;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Witness = { id: string; request: string; detail: string; events: string };
type Reference = { list: string; rows: Witness[] };
type RecordRow = { path: string; source: "ui" | "lookup-control"; sha256: string; bytes: number; context: Context };

// CDP can discard a body after the UI consumes its stream. Observe a clone at
// fetch completion, never replace the response or send a substitute request.
type Sample = { url: string; status: number; cache: string | null; data: number[] };
type ObservedWindow = Window & { handoffSamples: Map<string, Sample> };
function captureReads(prefix: string) {
  const samples = new Map<string, Sample>();
  (window as unknown as ObservedWindow).handoffSamples = samples;
  const send = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const response = await send(...args);
    const url = new URL(response.url);
    if (url.origin === location.origin && url.pathname.startsWith(prefix)) {
      const copy = response.clone();
      void copy.arrayBuffer().then(buffer => {
        if (!samples.has(url.href)) samples.set(url.href, {
          url: url.href, status: copy.status, cache: copy.headers.get("cache-control"),
          data: Array.from(new Uint8Array(buffer)),
        });
      }).catch(error => {
        // React development mode may cancel an initial effect before remount.
        if (error.name !== "AbortError") throw error;
      });
    }
    return response;
  };
}

async function verify(page: Page, response: import("@playwright/test").Response, context: Context,
  expected: string, log: RecordRow[], info: TestInfo) {
  expect(response.request().method()).toBe("GET");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  const url = new URL(response.url());
  const path = url.pathname + url.search;
  const captured = await page.waitForFunction(key =>
    (window as unknown as ObservedWindow).handoffSamples.get(key), url.href);
  const sample = await captured.jsonValue();
  await captured.dispose();
  if (!sample) throw Error("Missing completed browser response");
  expect(sample.url).toBe(url.href);
  expect(sample.status).toBe(context.status);
  expect(sample.cache).toBe("no-store");
  const bytes = Buffer.from(sample.data);
  expect(bytes.length).toBeLessThanOrEqual(bodyLimit(context));
  writeFileSync(info.outputPath(`${context.kind}-${log.length}.body`), bytes, { flag: "wx" });
  expect(sha(bytes), path).toBe(expected);
  const value = await decodeResponse(bytes, context);
  const chromium = await page.evaluate(async ({ raw, ctx }) => {
    const module = "/src/pages/runs/client.ts";
    const { decodeResponse } = await import(/* @vite-ignore */ module);
    const data = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
      .map(n => n.toString(16).padStart(2, "0")).join("");
    return { hash, value: await decodeResponse(data, ctx) };
  }, { raw: bytes.toString("base64"), ctx: context });
  expect(chromium).toStrictEqual({ hash: expected, value });
  log.push({ path, source: context.kind === "request" ? "lookup-control" : "ui",
    sha256: expected, bytes: bytes.length, context });
  return value;
}

for (const lang of ["en", "ko"] as const) for (const width of [1440, 1024, 390]) {
  test(`recovered history ${lang} ${width}`, async ({ context, page, browser }, info) => {
    const ref: Reference = JSON.parse(readFileSync(join(process.env.I3_WEB_OUTPUT!, "reference.json"), "utf8"));
    expect(ref.rows).toHaveLength(3);
    const ko = lang === "ko";
    const denied: string[] = [], errors: string[] = [], requests: string[] = [];
    const log: RecordRow[] = [];
    const wait = (path: string) => page.waitForResponse(r => r.url() === origin + path && r.status() === 200);
    // The Vite client attempts its local socket even with HMR disabled. Close it
    // without connecting; any other socket remains a failure. Never log tokens.
    let blockedViteSockets = 0;
    await context.routeWebSocket("**/*", socket => {
      const url = new URL(socket.url());
      if (url.origin === origin.replace("http:", "ws:") && url.pathname === "/" &&
          url.searchParams.has("token")) blockedViteSockets++;
      else denied.push("unexpected socket");
      socket.close();
    });
    await context.route("**/*", route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== origin || request.method() !== "GET") {
        denied.push(`${request.method()} ${url.pathname}`);
        return route.abort("blockedbyclient");
      }
      if (url.pathname.startsWith("/api/")) requests.push(url.pathname + url.search);
      return route.continue();
    });
    page.on("response", response => {
      if (response.headers()["x-handoff-denied"] === "redirect" ||
          (response.status() >= 300 && response.status() < 400)) denied.push("redirect");
    });
    page.on("pageerror", error => errors.push(error.name));
    await page.addInitScript(captureReads, api);
    await page.addInitScript(language => localStorage.setItem("aegis.locale", language), lang);
    await page.setViewportSize({ width, height: width === 390 ? 664 : 900 });
    try {
      const listPath = `${api}?after=0&limit=20`;
      const [response] = await Promise.all([wait(listPath), page.goto("/runs")]);
      const list = await verify(page, response, { method: "GET", kind: "list", status: 200,
        after: 0, limit: 20 }, ref.list, log, info) as RunPage;
      expect(list.items.map(row => row.id)).toEqual(ref.rows.map(w => w.id));
      await expect(page.locator("html")).toHaveAttribute("lang", lang);
      await expect(page.getByRole("button", { name: ko ? "실행 시작" : "Start run", exact: true })).toBeDisabled();
      await expect(page.getByRole("heading", { name: ko ? "방어 판정 없음" : "No defense verdict" })).toBeVisible();
      await expect(page.locator(".runs-table tbody tr")).toHaveCount(3);
      expect(await page.evaluate(key => sessionStorage.getItem(key), RECEIPT_KEY)).toBeNull();
      for (const [index, witness] of ref.rows.entries()) {
        const row = page.locator(".runs-table tbody tr").nth(index);
        const button = row.getByRole("button", { name: witness.id, exact: true });
        await expect(row.locator("td").nth(1).locator("small")).toHaveText(list.items[index].state);
        const path = `${api}/${witness.id}`;
        await button.focus();
        await expect(button).toBeFocused();
        const [detailResponse, eventResponse] = await Promise.all([
          wait(path), wait(`${path}/events?after=0&limit=16`), page.keyboard.press("Enter"),
        ]);
        const read = { method: "GET", status: 200, id: witness.id } as const;
        const detail = await verify(page, detailResponse, { ...read, kind: "detail" },
          witness.detail, log, info) as Detail;
        const events = await verify(page, eventResponse, { ...read, kind: "events", after: 0, limit: 16 },
          witness.events, log, info) as EventPage;
        const run = detail.run;
        expect(run).toStrictEqual(list.items[index]);
        expect(events.items).toHaveLength(run.event_count);
        expect(run.request_id).toBe(witness.request);
        const panel = page.locator(".panel").filter({ has: page.getByRole("heading", {
          name: ko ? "실행 상세" : "Run details", exact: true,
        }) });
        await expect(panel.locator(".runs-summary")).toContainText(run.state);
        await expect(panel.locator(".runs-summary h3")).toHaveText(term(lang, run.state));
        await expect(panel.locator("p.runs-identity").first()).toHaveText(run.id);
        await expect(panel.getByText(run.request_id, { exact: true })).toBeVisible();
        await expect(panel.getByText(run.snapshot_digest, { exact: true })).toBeVisible();
        await expect(panel.locator(".runs-progress strong")).toHaveText([
          `${run.attempt} / 3`, `${run.generation}`, `${run.event_count} / 16`,
        ]);
        const timeline = panel.locator(".runs-timeline li");
        await expect(timeline).toHaveCount(events.items.length);
        for (const [i, event] of events.items.entries()) {
          const item = timeline.nth(i);
          await expect(item.locator("strong")).toHaveText(`${event.seq}. ${term(lang, event.type)}`);
          await expect(item.locator("time")).toHaveText(event.at);
          await expect(item.locator("small")).toContainText(event.state);
          await expect(item.locator("small")).toContainText(`${event.attempt} / ${event.generation}`);
          if (event.reason) {
            const reason = event.reason === "LEASE_EXPIRED"
              ? (ko ? "임대 만료" : "Lease expired")
              : (ko ? "게시 권한 철회" : "Publication authority revoked");
            await expect(item.locator("p")).toHaveText(`${reason} (${event.reason})`);
          } else await expect(item.locator("p")).toHaveCount(0);
        }
        if (run.state === "CANCELLED" || run.state === "SUCCEEDED") {
          await expect(panel.getByRole("button", { name: ko ? "OFFLINE 실행 취소" : "Cancel OFFLINE run" })).toBeDisabled();
        }
        if (index === 2) {
          expect(detail.result?.defense_verdict).toBeNull();
          expect(detail.result?.measurements).toBeNull();
          await expect(panel.getByText(ko ? /방어 미평가; 측정값 null/ : /Defense not evaluated; measurements null/)).toBeVisible();
          await expect(panel.getByText(detail.result!.digest, { exact: true })).toBeVisible();
        } else expect(detail.result).toBeNull();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (index !== 1) {
          // A tall element screenshot can paste the sticky header over off-screen rows.
          // Check the actual viewport, including clipping and occlusion of visible text.
          const probes = [
            ["progress", panel.locator(".runs-progress")],
            ["request", panel.getByText(run.request_id, { exact: true })],
            ["snapshot", panel.getByText(run.snapshot_digest, { exact: true })],
            ["outcome", index === 0 ? timeline.last() : panel.getByText(detail.result!.digest, { exact: true })],
          ] as const;
          for (const [name, target] of probes) {
            await target.evaluate(e => e.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }));
            await expect(target).toBeVisible();
            const visibility = await target.evaluate(element => {
              const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
              let node: Node | null, checked = 0, hidden = 0;
              while ((node = walker.nextNode())) {
                const text = node.textContent ?? "";
                for (let n = 0; n < text.length; n++) {
                  if (!text[n].trim()) continue;
                  const range = document.createRange();
                  range.setStart(node, n); range.setEnd(node, n + 1);
                  const r = range.getBoundingClientRect();
                  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                  if (!r.width || !r.height || !hit || !node.parentElement?.contains(hit)) hidden++;
                  checked++;
                }
              }
              return { checked, hidden };
            });
            expect(visibility.checked).toBeGreaterThan(0);
            expect(visibility.hidden, name).toBe(0);
            if (name === "progress" || name === "outcome") {
              await page.screenshot({ path: info.outputPath(`row-${index}-${name}.png`), animations: "disabled" });
            }
          }
        }
        const close = panel.getByRole("button", { name: ko ? "상세 닫기" : "Close details" });
        await close.press("Enter");
        await expect(button).toBeFocused();
        await expect(panel).toHaveCount(0);
      }
      // Ordinary history reads never consume a saved submission. Issue separate lookup controls.
      expect(requests.some(p => p.startsWith(`${api}/by-request/`))).toBe(false);
      expect(await page.evaluate(key => sessionStorage.getItem(key), RECEIPT_KEY)).toBeNull();
      for (const witness of ref.rows) {
        const path = `${api}/by-request/${witness.request}`;
        const [lookup] = await Promise.all([wait(path), page.evaluate(async url => {
          const response = await fetch(url, { cache: "no-store", redirect: "error" });
          await response.arrayBuffer();
        }, path)]);
        await verify(page, lookup, { kind: "request", method: "GET", status: 200, id: witness.request },
          witness.detail, log, info);
      }
      expect(log).toHaveLength(10);
      const allowed = new Set(["/api/v1/workspace", "/api/v1/scenarios?offset=0&limit=20",
        ...log.map(entry => entry.path)]);
      expect(requests.filter(path => !allowed.has(path))).toEqual([]);
      expect(requests.filter(path => path.startsWith(`${api}/by-request/`)))
        .toEqual(ref.rows.map(row => `${api}/by-request/${row.request}`));
      expect(denied).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      writeFileSync(info.outputPath("observed.json"), JSON.stringify({ lang, width,
        version: browser.version(), blockedViteSockets, denied, errors, requests, log }, null, 2));
    }
  });
}
