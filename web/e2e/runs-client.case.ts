// A16: only the parser document is synthetic. No test API is exposed to Chromium.
import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { build } from "vite";
import * as client from "./fixtures/runs-client";
import { vectors } from "./runs-client-vectors";

const root = resolve(import.meta.dirname, "../..");
const output = process.env.A16_OUTPUT!;
const sha = (v: string | Buffer) => createHash("sha256").update(v).digest("hex");
declare global {
  interface Window { a16: typeof client }
}

async function bundle() {
  const result = await build({
    configFile: false, envDir: false, publicDir: false, logLevel: "error",
    build: { write: false, minify: false, lib: {
      entry: resolve(import.meta.dirname, "fixtures/runs-client.ts"),
      formats: ["iife"], name: "a16",
    } },
  });
  const built = Array.isArray(result) ? result[0] : result;
  if (!("output" in built) || built.output.length !== 1 || built.output[0].type !== "chunk")
    throw Error("expected one in-memory parser bundle");
  return built.output[0].code;
}

test("fresh offline bytes, independent receipts and view fences", async ({ page, context, browser }) => {
  const directory = realpathSync(process.env.A16_CAPTURE!);
  expect(relative(join(root, "implementation-evidence/cases"), directory)).toMatch(
    /^test_fresh_offline_client_wire-[a-f0-9]{32}\/aiddos-i0-[a-f0-9]{32}\/application-client-wire$/,
  );
  const { rows, sample, receipts } = vectors(root, directory);
  const code = await bundle();
  const documentURL = "http://127.0.0.1:39016/parser";
  const denied: string[] = [];
  page.on("pageerror", error => denied.push(error.name));
  await context.routeWebSocket("**/*", socket => { denied.push("socket"); socket.close(); });
  await context.route("**/*", async route => {
    const request = route.request();
    if (request.url() === documentURL && request.isNavigationRequest() && request.method() === "GET")
      return route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Offline parser</title>" });
    denied.push(request.method());
    await route.abort("blockedbyclient");
  });
  await page.goto(documentURL);
  await page.addScriptTag({ content: code });
  const results = [];
  for (let i = 0; i < rows.length; i += 80) {
    const batch = rows.slice(i, i + 80);
    const expected = batch.map(({ label, sha256, expected }) => ({ label, sha256, verdict: expected }));
    const node = await client.decode(batch);
    const chromium = await page.evaluate(input => window.a16.decode(input), batch);
    expect(node).toEqual(expected);
    expect(chromium).toEqual(expected);
    results.push(...node.map((n, j) => ({ node: n, chromium: chromium[j] })));
  }
  const observed = await client.transitions(sample, receipts);
  const chromiumObserved = await page.evaluate(({ sample, receipts }) =>
    window.a16.transitions(sample, receipts), { sample, receipts });
  expect(chromiumObserved).toEqual(observed);
  expect(observed).toMatchObject({
    staleList: true, requeue: true, receiptFences: true,
    matrix: { states: 137, tuples: 4480, accepted: 1430, rejected: 17339 },
  });
  expect(rows.some(r => r.label === "mutated:rehashed-catalog")).toBe(true);
  expect(rows.some(r => r.label === "receipt:unknown:root")).toBe(true);
  expect(rows.filter(r => r.label.startsWith("frozen:")).length).toBe(5259);
  const reloads: Partial<client.Receipts> = {};
  for (const stage of ["initial", "queued", "terminal"] as const) {
    const bytes = receipts[stage];
    await page.evaluate(({ stage, sample, receipts }) => window.a16.save(stage, sample, receipts),
      { stage, sample, receipts });
    await page.reload();
    await page.addScriptTag({ content: code });
    const restored = await page.evaluate(({ stage, sample, receipts }) =>
      window.a16.restore(stage, sample, receipts), { stage, sample, receipts });
    expect(restored).toBe(bytes);
    reloads[stage] = restored!;
  }
  expect(denied).toEqual([]);
  writeFileSync(join(output, "parity.json"), JSON.stringify({
    version: browser.version(), node: process.version, bundle: sha(code), denied,
    input: sha(readFileSync(join(directory, "wire.json"))), receipts, reloads,
    observed, chromiumObserved, results,
  }), { flag: "wx" });
});
