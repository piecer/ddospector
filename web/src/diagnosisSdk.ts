// This SDK is imported by a trusted application, never discovered in a data directory.
import { lstatSync, realpathSync } from "node:fs";
import { types } from "node:util";
import type { OfflineRequest, OfflineResult, OfflineSourceV1 } from "../offline-sdk.mjs";
import { canonical } from "./pages/scenarios/json";
export { encodeTelemetry } from "./pages/runs/telemetry";
import { createIngest } from "./diagnosisEngine";
import { evaluateCohort } from "./diagnosisCohort";
import { inboxIds, indexCases, input, validId } from "./diagnosisIntake";
import { fields, hash, requireMatch, type Read } from "./diagnosisTrust";

// Copy the operator's choices before invoking any adapter method.
function parseRequest(value: OfflineRequest): OfflineRequest {
  const { dataset, operation } = value;
  requireMatch(dataset === "SYNTHETIC" || dataset === "OBSERVATION");
  const keys = ["operation", "dataset"];
  if (operation === "score-cohort") {
    fields(value, [...keys, "cohort_sha256"]);
    return { dataset, operation, cohort_sha256: hash(value.cohort_sha256) };
  }
  if (operation === "check-binding") {
    fields(value, [...keys, "batch_sha256", "binding_sha256"]);
    return {
      dataset,
      operation,
      batch_sha256: hash(value.batch_sha256),
      binding_sha256: hash(value.binding_sha256),
    };
  }
  requireMatch(operation === "ingest");
  fields(value, [...keys, "batch_sha256"]);
  return { dataset, operation, batch_sha256: hash(value.batch_sha256) };
}

// Adapter exceptions may contain paths or sensitive records. Never forward their messages.
class SourceFailure extends Error {}
function fromSource<T>(method: () => T): T {
  try {
    const value = method();
    if (types.isPromise(value)) {
      // A mistaken async implementation must not leave a rejected promise unhandled.
      void value.catch(() => undefined);
      throw new SourceFailure();
    }
    return value;
  } catch {
    throw new SourceFailure();
  }
}

function sourceRead(source: OfflineSourceV1): Read {
  return (path, limit, optional) => {
    const [head, id, leaf] = path.split("/");
    const value = fromSource(() =>
      head === "inbox" ? source.readCase(id, leaf, limit) : source.readRoot(head, limit),
    );
    if (value === undefined && optional) return undefined;
    if (!types.isUint8Array(value) || value.byteLength > limit) throw new SourceFailure();
    // Do not retain an adapter's pooled backing store across awaits.
    return new Uint8Array(value);
  };
}

async function evaluate(source: OfflineSourceV1, request: OfflineRequest) {
  const read = sourceRead(source);
  const ingest = createIngest(read, (reader) =>
    indexCases(
      reader,
      fromSource(() => source.listCases()),
    ),
  );
  if (request.operation === "score-cohort")
    return evaluateCohort(read, request.cohort_sha256, request.dataset, ingest);
  const pin = request.operation === "check-binding" ? request.binding_sha256 : undefined;
  const result = await ingest(request.batch_sha256, request.dataset, pin);
  if (request.operation === "ingest") return result.queue;
  requireMatch(result.binding);
  return result.binding;
}

export async function runOffline(
  source: OfflineSourceV1,
  request: OfflineRequest,
): Promise<OfflineResult> {
  let checked: OfflineRequest;
  try {
    checked = parseRequest(request);
  } catch {
    return { exit: 2, output: "", error: "REQUEST" };
  }
  try {
    fromSource(() =>
      requireMatch(
        source.version === 1 &&
          typeof source.listCases === "function" &&
          typeof source.readRoot === "function" &&
          typeof source.readCase === "function",
      ),
    );
    const { exit, report } = await evaluate(source, checked);
    requireMatch(exit === 0 || exit === 1 || exit === 3);
    return { exit, output: canonical(report) + "\n" };
  } catch (error) {
    return {
      exit: 2,
      output: "",
      error: error instanceof SourceFailure ? "SOURCE" : "INVALID_INPUT",
    };
  }
}

// Dedicated immutable exports only. Never search the caller's cwd on a failed read.
const rootName =
  /^(review|binding|assets|changes|cohort|benchmark|truth)\.json$|^(assets|changes|truth)\.sig$/;
const caseName =
  /^(policy|change|trust|collection|ledger|ledger\.clock)\.json$|^(collection|ledger)\.sig$|^(before|after|followup)\.(clock\.json|(ingress|egress)\.pcap|(events|resources|service)\.csv)$/;

export function directorySource(root: string): OfflineSourceV1 {
  return fromSource(() => {
    requireMatch(
      typeof root === "string" &&
        root !== "/" &&
        realpathSync(root) === root &&
        lstatSync(root).isDirectory(),
    );
    const prefix = root + "/";
    return {
      version: 1 as const,
      listCases: () => fromSource(() => inboxIds(prefix)),
      readRoot: (name, limit) =>
        fromSource(() => {
          requireMatch(validId(name) && rootName.test(name));
          return input(prefix + name, limit, true);
        }),
      readCase: (id, name, limit) =>
        fromSource(() => {
          requireMatch(validId(id) && validId(name) && caseName.test(name));
          requireMatch(lstatSync(prefix + "inbox").isDirectory());
          const path = `${prefix}inbox/${id}`;
          requireMatch(lstatSync(path).isDirectory());
          return input(`${path}/${name}`, limit, true);
        }),
    };
  });
}
