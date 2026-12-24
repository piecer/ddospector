// Independent finite path enumeration, not the shipped successors or reachability tables.
import type { Checkpoint, Summary, State } from "../../src/pages/runs/types";
import { compareCheckpoint } from "../../src/pages/runs/checkpoint";
import { parseCheckpoint } from "../../src/pages/runs/receipt";

function id(r: Summary) {
  return [r.state, r.attempt, r.generation, r.event_count, r.failure_code].join(":");
}

export function checkpointCases(seed: Summary) {
  const nodes = new Map<string, Checkpoint>();
  const edges = new Set<string>();
  const delayed = new Set<string>();
  const visit = (r: Summary, step: number, path: string[]) => {
    const key = id(r);
    nodes.set(key, { run: r, source_revision: seed.scenario_version,
      result_digest: r.state === "SUCCEEDED" ? seed.snapshot_digest : null });
    const trace = [...path, key];
    for (const old of trace) edges.add(old + "/" + key);
    if (r.state === "CANCELLED" && path.at(-1)?.startsWith("CANCEL_REQUESTED:"))
      for (const old of path) delayed.add(old + "/" + key);
    const next = (state: State, reason: string | null = null, progress = step) => {
      const claim = state === "RUNNING" && r.state === "QUEUED";
      const release = r.state !== "QUEUED" && state !== "RUNNING" && state !== "CANCEL_REQUESTED";
      const terminal = !["RUNNING", "QUEUED", "CANCEL_REQUESTED"].includes(state);
      const at = state === "TIMED_OUT" ? seed.deadline_at : seed.created_at;
      visit({ ...r, state, attempt: r.attempt + Number(claim),
        generation: r.generation + Number(claim || release), event_count: r.event_count + 1,
        started_at: claim ? at : r.started_at, updated_at: at, failure_code: reason,
        finished_at: terminal ? at : null,
        cancel_requested_at: state === "CANCEL_REQUESTED" || state === "CANCELLED" ? at : null,
      }, progress, trace);
    };
    if (r.state === "CANCEL_REQUESTED") next("CANCELLED");
    if (r.state !== "QUEUED" && r.state !== "RUNNING") return;
    next("CANCELLED");
    next("TIMED_OUT", "DEADLINE_EXCEEDED");
    if (r.state === "QUEUED") {
      next("RUNNING", null, 0);
      return;
    }
    if (step === 2) next("SUCCEEDED");
    else next("RUNNING", null, step + 1);
    next("CANCEL_REQUESTED");
    for (const reason of ["SNAPSHOT_INVALID", "OFFLINE_PREPARATION_FAILED", "RESULT_LIMIT_EXCEEDED"])
      next("FAILED", reason);
    if (r.attempt < 3) next("QUEUED", null, 0);
    else next("FAILED", "RETRY_EXHAUSTED");
  };
  visit(seed, 0, []);

  // Partition only the source rows. Every row retains the entire destination set.
  const sources = new Map<string, [string, Checkpoint][]>();
  const late = new Map<string, Checkpoint>();
  for (const [key, checkpoint] of nodes) {
    const { run } = checkpoint;
    const family = run.failure_code === null ? run.state : `${run.state}:${run.failure_code}`;
    const group = sources.get(family) ?? [];
    group.push([key, checkpoint]);
    sources.set(family, group);
    if (run.state === "CANCELLED") {
      late.set(key, { ...checkpoint, run: { ...run,
        finished_at: seed.deadline_at, updated_at: seed.deadline_at } });
    }
  }

  function checkTransitions(from: string) {
    const group = sources.get(from);
    if (!group) throw Error("unknown checkpoint family: " + from);
    let accepted = 0, rejected = 0, lateAccepted = 0, lateRejected = 0;
    for (const [a, old] of group) for (const [b, candidate] of nodes) {
      const pair = a + "/" + b;
      const delayedFinish = late.get(b);
      if (delayedFinish && !old.run.finished_at) {
        const allowed = permits(old, delayedFinish);
        if (allowed !== delayed.has(pair)) throw Error("cancel intent disagreement: " + pair);
        if (allowed) lateAccepted++; else lateRejected++;
      }
      const allowed = permits(old, candidate);
      if (allowed !== edges.has(pair)) throw Error("checkpoint disagreement: " + pair);
      if (allowed) accepted++; else rejected++;
    }
    return { accepted, rejected, lateAccepted, lateRejected };
  }

  return {
    states: nodes.size,
    families: [...sources.keys()],
    checkTuples: () => checkTuples(seed, nodes),
    checkTransitions,
  };
}

function checkTuples(seed: Summary, nodes: ReadonlyMap<string, Checkpoint>) {
  // Sweep the full counter ranges, including tuples never reached by the DFS.
  const { request_id, mode, scenario_id, scenario_version, scenario_digest } = seed;
  const request = { request_id, mode, scenario_id, scenario_version, scenario_digest };
  const templates = new Map([...nodes.values()].map(c => [c.run.state + ":" + c.run.failure_code, c]));
  let tuples = 0;
  for (const c of templates.values()) {
    for (let attempt = 0; attempt <= 3; attempt++) {
      for (let generation = 0; generation <= 6; generation++) {
        for (let event_count = 1; event_count <= 16; event_count++) {
          const run = { ...c.run, attempt, generation, event_count,
            started_at: attempt === 0 ? null : seed.created_at };
          let valid = true;
          try { parseCheckpoint({ ...c, run }, request); }
          catch (e) {
            if (!(e instanceof Error && e.message === "Invalid run response.")) throw e;
            valid = false;
          }
          if (valid !== nodes.has(id(run))) throw Error("checkpoint tuple: " + id(run));
          tuples++;
        }
      }
    }
  }
  return tuples;
}

function permits(old: Checkpoint, next: Checkpoint) {
  try { compareCheckpoint(old, next); return true; }
  catch (e) {
    if (!(e instanceof Error && e.message === "Invalid run response.")) throw e;
    return false;
  }
}

// Keep the same full receipt for the Node and Chromium client probes.
export function checkpointMatrix(seed: Summary) {
  const matrix = checkpointCases(seed);
  const tuples = matrix.checkTuples();
  let accepted = 0, rejected = 0;
  for (const from of matrix.families) {
    const row = matrix.checkTransitions(from);
    accepted += row.accepted;
    rejected += row.rejected;
  }
  return { states: matrix.states, tuples, accepted, rejected };
}
