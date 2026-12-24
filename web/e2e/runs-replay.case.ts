// A04: the launcher owns the loopback listener, PostgreSQL, and a fresh output directory.
import { expect, test, type Locator, type Request } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "../src/pages/scenarios/json";
import { parseReceipt, RECEIPT_KEY } from "../src/pages/runs/receipt";
import type { Detail } from "../src/pages/runs/types";
import { afterRecovery } from "./runs-pipeline";

const output = process.env.I3_WEB_OUTPUT!;
const origin = process.env.I3_WEB_ORIGIN!;
const runs = "/api/v1/offline-runs";
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const save = (name: string, bytes: Buffer | string) =>
  writeFileSync(join(output, name), bytes, { flag: "wx" });

async function activate(button: Locator) {
  await button.evaluate(el => el.addEventListener("click", event => {
    if (event.isTrusted) el.setAttribute("data-a04-click", "");
  }, { capture: true, once: true }));
  await button.click();
}

test("lost creation response, reload and receipt-bound recovery", async ({
  page, context, request, browser,
}) => {
  const { order, source, scenario, owner } = JSON.parse(
    readFileSync(join(output, "seed.json"), "utf8"),
  );
  expect(origin).toBe("http://127.0.0.1:5175");
  expect(owner).toBe(process.env.A04_OWNER);
  expect(Buffer.byteLength(canonical(scenario))).toBe(8192);
  const readFirst = order === "read-first";
  const direct = order === "direct";
  const ko = source === "corrupt";
  const label = (en: string, kr: string) => ko ? kr : en;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const receipt = () => page.evaluate(key => sessionStorage.getItem(key), RECEIPT_KEY);
  const retry = button(label("Retry identical saved request", "동일한 저장 요청 재시도"));
  const start = button(label("Start OFFLINE preparation", "OFFLINE 준비 시작"));
  const submitted = button(label("View submitted run", "제출한 실행 보기"));
  const errors: string[] = [], posts: Buffer[] = [], sequence: string[] = [];
  let original: Promise<Buffer> | undefined;
  let explicit = false;
  let pageBound = false;
  let saved: string | null = null;
  let lookup = "";
  let runPath = "";
  const failures: string[] = [];
  const listUrl = `${origin}${runs}?after=0&limit=20`;
  const listResponses = new Set<Request>();
  const delivered = new Map<Request, number>();
  const postRequests: Request[] = [];
  const ended = new Map<Request, string | null>();
  const retired: { url: string; status: number }[] = [];
  let listAborts = 0;
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", r => {
    if (r.url() === listUrl && r.status() === 200) listResponses.add(r.request());
    if (r.url().startsWith(origin + runs + "/") || r.url() === origin + runs)
      delivered.set(r.request(), r.status());
  });
  page.on("requestfinished", r => {
    if (r.method() === "POST" && r.url() === origin + runs) ended.set(r, null);
  });
  page.on("requestfailed", r => {
    if (r.method() === "POST" && r.url() === origin + runs)
      ended.set(r, r.failure()?.errorText ?? "unknown");
    // A list stream can be retired after its 200 headers. It is not a recovery read.
    if (r.method() === "GET" && listResponses.has(r) && r.failure()?.errorText === "net::ERR_ABORTED") {
      listAborts++;
    } else if (r.method() === "GET" && delivered.has(r) && r.failure()?.errorText === "net::ERR_ABORTED" &&
        (r.url() === origin + lookup || r.url() === origin + runPath)) {
      // Require the actual fetch clone and UI settlement below, not just headers.
      retired.push({ url: r.url(), status: delivered.get(r)! });
    } else if (!direct && explicit && r === postRequests[1] && delivered.get(r) === 200 &&
        ended.get(r) === "net::ERR_ABORTED") {
      // Only the explicit replay can retire after its 200. Its browser bytes,
      // original acknowledgement, checkpoint and follow-up GET must all agree.
      retired.push({ url: r.url(), status: 200 });
    } else if (r.url().startsWith(origin + runs)) {
      failures.push(r.method() + " " + r.url().slice(origin.length));
    }
  });
  await context.routeWebSocket("**/*", socket => {
    errors.push("socket");
    socket.close();
  });
  await page.addInitScript(lang => localStorage.setItem("aegis.locale", lang), ko ? "ko" : "en");
  // Observe storage synchronously at dispatch: Playwright may see the route a task later.
  await page.addInitScript(({ prefix, key }) => {
    const send = window.fetch;
    const reads: Array<{ path: string; saved: string | null }> = [];
    const bodies: Array<{ url: string; status: number; data: number[] }> = [];
    Object.defineProperty(window, "a04Bodies", { value: bodies });
    Object.defineProperty(window, "a04DetailReads", { value: reads });
    window.fetch = async (input, options) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes("/")) {
        reads.push({ path, saved: sessionStorage.getItem(key) });
      }
      const response = await send.call(window, input, options);
      if ((path.startsWith(prefix) && options?.method === "GET") ||
          (path === prefix.slice(0, -1) && options?.method === "POST")) {
        const data = Array.from(new Uint8Array(await response.clone().arrayBuffer()));
        bodies.push({ url: response.url, status: response.status, data });
      }
      return response;
    };
  }, { prefix: runs + "/", key: RECEIPT_KEY });
  await context.route("**/*", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname + url.search;
    try {
      expect(url.origin).toBe(origin);
      if (req.method() === "POST") {
        expect(pageBound).toBe(true);
        expect(path).toBe(runs);
        const headers = { ...req.headers(), "x-a04-owner": owner };
        const raw = req.postDataBuffer()!;
        posts.push(raw);
        postRequests.push(req);
        const text = await receipt();
        const held = await parseReceipt(text!);
        expect(held.checkpoint).toBeNull();
        expect(held.request.scenario_digest).toBe(scenario.digest);
        expect(held.request.scenario_id).toBe(scenario.id);
        expect(held.request.scenario_version).toBe(scenario.version);
        expect(held.request_digest).toBe(sha(raw));
        expect(raw.equals(Buffer.from(canonical(held.request)))).toBe(true);
        if (posts.length === 1) {
          expect(await start.evaluate(el => el.hasAttribute("data-a04-click"))).toBe(true);
          saved = text;
          lookup = `${runs}/by-request/${held.request.request_id}`;
          save("receipt.json", saved!);
          save("request.body", raw);
          // Forward once over HTTP. Dropping the browser hop must not cancel the API hop.
          original = request.fetch(req, { headers, maxRedirects: 0, maxRetries: 0 }).then(async response => {
            expect(response.status()).toBe(202);
            const bytes = await response.body();
            save("original.body", bytes);
            runPath = `${runs}/${(JSON.parse(bytes.toString()) as Detail).run.id}`;
            return bytes;
          });
          // This deliberately outlives the aborted browser request in the read-first case.
          void original.catch(error => errors.push(String(error)));
          if (readFirst) {
            await expect.poll(() => existsSync(join(output, "captured")), {
              intervals: [10, 20, 30], timeout: 3000,
            }).toBe(true);
          } else await original;
          sequence.push("lost-post");
          return await route.abort("failed");
        }
        expect(explicit && !direct && posts.length === 2).toBe(true);
        expect(await retry.evaluate(el => el.hasAttribute("data-a04-click"))).toBe(true);
        expect(text).toBe(saved);
        expect(raw.equals(posts[0])).toBe(true);
        sequence.push("explicit-replay");
        const response = await route.fetch({ headers, maxRedirects: 0, maxRetries: 0 });
        expect(response.status()).toBe(200);
        const bytes = await response.body();
        expect(bytes.equals((await original)!)).toBe(true);
        save("replay.body", bytes);
        return await route.fulfill({ response });
      }
      expect(req.method()).toBe("GET");
      if (path === lookup || path === runPath) {
        const text = await receipt();
        if (path === runPath) {
          const reads = await page.evaluate(() => Reflect.get(window, "a04DetailReads"));
          expect(reads, "checkpoint at detail GET dispatch").toEqual([{ path, saved: text }]);
          const pinned = await parseReceipt(text!);
          expect(pinned.request_digest).toBe(sha(posts[0]));
          expect(`${runs}/${pinned.checkpoint?.run.id}`).toBe(runPath);
          save("dispatch.json", JSON.stringify(reads));
        }
        const response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
        const bytes = await response.body();
        expect(await receipt()).toBe(text);
        if (path === lookup) {
          expect(text).toBe(saved);
          expect(response.status()).toBe(readFirst ? 404 : 200);
          save("lookup.body", bytes);
          sequence.push(`lookup-${response.status()}`);
          if (readFirst) expect(JSON.parse(bytes.toString()).code).toBe("RUN_NOT_FOUND");
          else expect(bytes.equals((await original)!)).toBe(true);
          // A delivered GET 200 resolves the slot. Lose it only in the explicit replay case.
          if (order === "commit-first") return await route.abort("failed");
        } else {
          expect(explicit && !direct).toBe(true);
          expect(response.status()).toBe(200);
          expect(bytes.equals((await original)!)).toBe(true);
          save("checkpoint.json", text!);
          save("detail.body", bytes);
          sequence.push("detail-200");
        }
        return await route.fulfill({ response });
      }
      if (path.startsWith(runs)) expect(req.url()).toBe(listUrl);
      return await route.continue();
    } catch (error) {
      errors.push(String(error));
      await route.abort("blockedbyclient").catch(() => {});
    }
  });
  try {
    const pageResponse = await page.goto("/runs");
    expect(pageResponse?.headers()["x-replay-owner"]).toBe(owner);
    pageBound = true;
    await page.getByLabel(label("Saved scenario", "저장된 시나리오"), { exact: true })
      .selectOption(scenario.id);
    await expect(page.getByLabel(label("Scenario version", "시나리오 버전"), { exact: true }))
      .toHaveValue("2");
    await activate(start);
    await expect(retry).toBeEnabled();
    expect(saved).not.toBeNull();
    expect(await receipt()).toBe(saved);
    expect(sequence).toEqual(["lost-post"]);
    pageBound = false;
    const reload = await page.reload();
    expect(reload?.headers()["x-replay-owner"]).toBe(owner);
    pageBound = true;
    if (!direct) {
      await expect(retry).toBeEnabled();
      await expect(start).toBeDisabled();
      expect(await receipt()).toBe(saved);
      expect(sequence).toEqual(["lost-post", readFirst ? "lookup-404" : "lookup-200"]);
      if (readFirst) await expect(page.getByText(/No such offline run or request\.|해당 실행 또는 요청이 없습니다/)).toBeVisible();
      await original;
      explicit = true;
      await activate(retry);
    }
    await expect(submitted).toBeVisible();
    expect(await receipt()).toBeNull();
    expect(sequence).toEqual(["lost-post", readFirst ? "lookup-404" : "lookup-200",
      ...(direct ? [] : ["explicit-replay", "detail-200"])]);
    expect(postRequests).toHaveLength(direct ? 1 : 2);
    await expect.poll(() => postRequests.every(r => ended.has(r))).toBe(true);
    expect(ended.size).toBe(postRequests.length);
    expect(ended.get(postRequests[0])).toBe("net::ERR_FAILED");
    expect(delivered.has(postRequests[0])).toBe(false);
    if (!direct) {
      expect(delivered.get(postRequests[1])).toBe(200);
      expect([null, "net::ERR_ABORTED"]).toContain(ended.get(postRequests[1]));
    }
    expect(failures).toEqual([`POST ${runs}`, ...(order === "commit-first" ? [`GET ${lookup}`] : [])]);
    const received = await page.evaluate(() => Reflect.get(window, "a04Bodies"));
    const expected = [
      ...(order === "commit-first" ? [] : [{ url: origin + lookup, status: readFirst ? 404 : 200,
        data: Array.from(readFileSync(join(output, "lookup.body"))) }]),
      ...(direct ? [] : [{ url: origin + runs, status: 200,
        data: Array.from(readFileSync(join(output, "replay.body"))) },
      { url: origin + runPath, status: 200,
        data: Array.from(readFileSync(join(output, "detail.body"))) }]),
    ];
    expect(received).toEqual(expected);
    for (const row of retired) expect(expected).toContainEqual(expect.objectContaining(row));
    const postEvents = postRequests.map(r => ({ status: delivered.get(r) ?? null, error: ended.get(r) }));
    save("delivery.json", JSON.stringify({ received, retired, postEvents }));
    expect(posts).toHaveLength(direct ? 1 : 2);
    expect(errors).toEqual([]);
    if (process.env.A18_PIPELINE === "1") {
      save("replay.json", JSON.stringify({ order, source, sequence, errors,
        version: browser.version(), posts: posts.map(sha) }));
      // Register the read-only route last; keep the origin guard throughout handoff.
      await afterRecovery(page, context);
      expect(errors).toEqual([]);
    }
  } finally {
    save("browser.json", JSON.stringify({ order, source, sequence, errors, failures, listAborts, retired,
      version: browser.version(), posts: posts.map(sha) }));
  }
});
