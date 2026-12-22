// A16: this module runs in Node and in a fresh, network-isolated Chromium page.
import { decodeResponse, type Context } from "../../src/pages/runs/client";
import { RunError } from "../../src/pages/runs/errors";
import { parseReceipt, RECEIPT_KEY } from "../../src/pages/runs/receipt";
import { ReceiptStore } from "../../src/pages/runs/storage";
import { RunObserver } from "../../src/pages/runs/observer";
import { RunsController } from "../../src/pages/runs/controller";
import { runAPI } from "../../src/pages/runs/transport";
import { parseDetail } from "../../src/pages/runs/wire";
import { checkpointMatrix } from "./runs-checkpoints";
import type { Detail, RunPage } from "../../src/pages/runs/types";
import { canonical, utf8Length } from "../../src/pages/scenarios/json";

export type Row = {
  label: string;
  base64: string;
  sha256: string;
  context: Context | null;
  expected: string;
};
export type Stage = "initial" | "queued" | "terminal";
export type Receipts = Record<Stage, string>;
type Bound = Sample & { changed: Detail; revision: Detail };
export type Sample = {
  queued: Detail;
  terminal: Detail;
  other: Detail;
  running: Detail;
  requeued: Detail;
  pending: Detail;
  stale: RunPage;
};

function check(ok: unknown, label: string) {
  if (!ok) throw Error(`A16: ${label}`);
}

export async function decode(rows: Row[]) {
  const results = [];
  for (const { label, base64, context } of rows) {
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const sha256 = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map(n => n.toString(16).padStart(2, "0")).join("");
    let verdict = "ACCEPT";
    try {
      if (context) {
        const value = await decodeResponse(bytes, context);
        if (label.startsWith("http:"))
          check(canonical(value) === new TextDecoder().decode(bytes), "changed native bytes: " + label);
      }
      else await parseReceipt(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    } catch (error) {
      if (error instanceof RunError) verdict = error.code;
      else if (error instanceof Error && ["Invalid run response.", "Invalid scenario response.",
        "Invalid scenario JSON."].includes(error.message)) verdict = "REJECT";
      else if (error instanceof TypeError && /encoded data|decod/i.test(error.message)) verdict = "REJECT";
      else throw Error(`Unexpected rejection for ${label}`, { cause: error });
    }
    results.push({ label, sha256, verdict });
  }
  return results;
}

export async function save(stage: Stage, sample: Sample, receipts: Receipts) {
  check(sessionStorage.length === 0, "clean origin");
  const store = new ReceiptStore(sessionStorage);
  await store.initialize();
  const { request } = await parseReceipt(receipts.initial);
  check(await store.reserve(request, sample.queued.snapshot.scenario), "reserve");
  check(sessionStorage.getItem(RECEIPT_KEY) === receipts.initial, "initial bytes");
  if (stage !== "initial") await store.accept(sample.queued, false);
  if (stage === "terminal") await store.accept(sample.terminal, false);
  check(sessionStorage.length === 1 && sessionStorage.getItem(RECEIPT_KEY) === receipts[stage], "saved bytes");
}

export async function restore(stage: Stage, sample: Bound, receipts: Receipts) {
  const store = new ReceiptStore(sessionStorage);
  await store.initialize();
  const text = sessionStorage.getItem(RECEIPT_KEY);
  check(store.original === null && text === receipts[stage] && canonical(store.receipt) === text, "reload");
  await reject(() => store.accept(sample.changed, true), "rehashed after reload");
  check(sessionStorage.getItem(RECEIPT_KEY) === text && !store.resolved, "changed storage");
  await store.accept(sample.terminal, true);
  check(store.canSubmit && sessionStorage.length === 0, "verified resolution");
  return text;
}

async function reject(work: () => Promise<unknown>, label: string) {
  try { await work(); }
  catch (e) {
    if (e instanceof Error && e.message === "Invalid run response.") return;
    throw e;
  }
  throw Error("unexpected acceptance: " + label);
}

async function memory(initial: string | null) {
  let text = initial;
  const writes: string[] = [];
  const store = new ReceiptStore({
    getItem: () => text,
    setItem: (_, v) => { text = v; writes.push(v); },
    removeItem: () => { text = null; writes.push("remove"); },
  });
  await store.initialize();
  check(!store.blocked && (initial === null || canonical(store.receipt) === initial), "restore control");
  return { store, writes, read: () => text };
}

// Force one response at settlement, not a second network call or a parser bypass.
async function dispatch(sample: Bound, saved: string, late: boolean, spoof: boolean, reply: Detail) {
  const { store, writes, read } = await memory(late ? null : saved);
  const controller = new RunsController(store);
  const list = spoof ? { ...sample.queued.run, request_id: sample.other.run.request_id } : null;
  const view = controller.select(sample.queued.run.id, list);
  const ids: string[] = [];
  const native = runAPI.get;
  try {
    runAPI.get = async id => {
      ids.push(id);
      if (late) {
        const { request } = await parseReceipt(saved);
        check(await store.reserve(request, sample.queued.snapshot.scenario), "late receipt");
      }
      return await parseDetail(reply);
    };
    await controller.read();
    check(ids.length === 1 && ids[0] === sample.queued.run.id, "selector");
    check(view.stale && view.detail === null && view.timer === null, "ordinary fallback");
    check(writes.length === Number(late) && read() === saved && !store.resolved, "dispatch storage");
    check(view.error === (spoof || late || reply === sample.terminal ? "RECOVERY_READ_REQUIRED" : "RUN_CLIENT_INVALID"), "settlement fence");
  } finally {
    controller.leave();
    runAPI.get = native;
  }
}

export async function transitions(sample: Bound, receipts: Receipts) {
  check(utf8Length(canonical(sample.queued.snapshot.scenario)) === 8192, "source");
  const lengths = Object.values(receipts).map(utf8Length);
  check(lengths.every(n => n <= 2048), "receipt limits");
  const { terminal, queued, changed, revision, other, running, requeued } = sample;
  const cold = await memory(null);
  for (const summary of [null, sample.stale.items[0]]) {
    const view = new RunObserver(queued.run.id, summary);
    await view.accept(terminal, cold.store);
    await view.accept(terminal, cold.store);
    for (const bad of [queued, other, revision, changed])
      await reject(() => view.accept(bad, cold.store), "terminal pin");
    check(canonical(view.detail) === canonical(terminal), "terminal regressed");
  }
  // No receipt means no remembered source. A valid alternate source is legal only
  // on a fresh direct lookup, never through an existing list or receipt commitment.
  await new RunObserver(queued.run.id).accept(changed, cold.store);
  const changedList = new RunObserver(queued.run.id, sample.stale.items[0]);
  await reject(() => changedList.accept(changed, cold.store), "source vs immutable list");
  await reject(() => changedList.accept(other, cold.store), "selector mismatch");
  const moving = new RunObserver(running.run.id);
  await moving.accept(running, cold.store);
  await moving.accept(requeued, cold.store);
  await moving.accept(requeued, cold.store);
  await reject(() => moving.accept(running, cold.store), "older after requeue");
  check(canonical(moving.detail) === canonical(requeued) && cold.writes.length === 0, "ordinary storage");
  const conflict = structuredClone(terminal);
  conflict.run.ordinal++;
  const wrong = structuredClone(terminal);
  wrong.run.id = other.run.id;
  const changedTerminal = structuredClone(terminal);
  changedTerminal.run.updated_at = changedTerminal.run.finished_at = terminal.run.started_at!;
  check(terminal.run.started_at !== terminal.run.finished_at, "timestamp control");
  for (const d of [changed, revision, conflict, wrong, changedTerminal]) await parseDetail(d);
  // Use a parseable equal-count conflict and an older observation independently.
  const older = structuredClone(requeued);
  older.run.updated_at = older.run.started_at!;
  check(older.run.updated_at !== requeued.run.updated_at, "changed requeue timestamp");
  await parseDetail(older);
  await reject(() => moving.accept(older, cold.store), "equal-count conflict");
  check(canonical(moving.detail) === canonical(requeued), "equal conflict published");
  // Requeue must also advance a saved checkpoint, not only the current view.
  const held = await memory(null);
  const { request } = await parseReceipt(receipts.initial);
  check(await held.store.reserve({ ...request, request_id: running.run.request_id },
    running.snapshot.scenario), "reserve requeue");
  await held.store.accept(running, false);
  await held.store.accept(requeued, false);
  await held.store.accept(requeued, false);
  const strongest = held.read()!;
  check(canonical((await parseReceipt(strongest)).checkpoint?.run) === canonical(requeued.run), "saved requeue");
  const reloaded = await memory(strongest);
  for (const bad of [running, older, sample.pending])
    await reject(() => reloaded.store.accept(bad, true), "held requeue");
  check(reloaded.writes.length === 0 && canonical(reloaded.store.receipt) === strongest, "lost requeue");
  // A saved checkpoint has no full snapshot. Challenge each pin independently.
  for (const pin of ["revision", "digest"]) {
    const receipt = structuredClone(await parseReceipt(receipts.queued));
    if (pin === "revision") receipt.checkpoint!.source_revision++;
    else receipt.checkpoint!.run.snapshot_digest = queued.run.scenario_digest;
    const text = canonical(receipt);
    check(text !== receipts.queued, "pin unchanged");
    const { store, read, writes } = await memory(text);
    await reject(() => store.accept(terminal, true), `isolated ${pin} pin`);
    check(read() === text && !writes.length && !store.resolved && canonical(store.receipt) === text,
      `lost ${pin} pin`);
  }
  for (const stage of ["initial", "queued", "terminal"] as const) {
    const saved = receipts[stage];
    const { store, writes, read } = await memory(saved);
    const invalid = [changed, other];
    if (stage !== "initial") invalid.push(revision, conflict, wrong);
    if (stage === "terminal") invalid.push(queued, changedTerminal);
    for (const bad of invalid) {
      await reject(() => store.accept(bad, true), stage + " commitment");
      check(canonical(store.receipt) === saved && read() === saved && writes.length === 0, "weaker mode");
    }
    await store.accept(terminal, false);
    check(read() === receipts.terminal && !store.resolved, "ACK must not clear");
    await store.accept(terminal, true);
    check(store.canSubmit && read() === null && writes.at(-1) === "remove", "authoritative GET");
  }
  const captured = await memory(receipts.initial);
  const old = captured.store.receipt;
  await captured.store.accept(terminal, true);
  await reject(() => new RunObserver(queued.run.id).accept(terminal, captured.store, old), "captured A");
  await dispatch(sample, receipts.initial, false, true, changed);
  await dispatch(sample, receipts.initial, false, false, terminal);
  await dispatch(sample, receipts.initial, true, false, terminal);
  await dispatch(sample, receipts.queued, false, false, changed);
  const malformed = structuredClone(terminal);
  malformed.run.attempt = 0;
  await dispatch(sample, receipts.queued, false, false, malformed);
  for (const [name, reply] of [["wrong acknowledgement", changed], ["malformed", malformed]] as const) {
    const { store, writes, read } = await memory(receipts.initial);
    const controller = new RunsController(store);
    const { create, get } = runAPI;
    const calls: string[] = [];
    try {
      runAPI.create = async request => { calls.push(canonical(request)); return reply; };
      runAPI.get = async () => { calls.push("GET"); return terminal; };
      await controller.replay();
      check(calls.length === 1 && calls[0] === canonical(store.receipt!.request), name);
      check(controller.error === "RUN_CLIENT_INVALID" && controller.createdId === null, name);
      check(read() === receipts.initial && writes.length === 0 && !store.resolved, name);
    } finally {
      runAPI.create = create;
      runAPI.get = get;
      controller.leave();
    }
  }
  return { lengths, staleList: true, requeue: true, receiptFences: true,
    matrix: checkpointMatrix(queued.run) };
}
