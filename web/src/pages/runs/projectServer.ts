import { bounded, evidenceAPI } from "../evidence/client";
import { scenarioAPI } from "../scenarios/client";
import type { MatchRange } from "./capture";
import { canonical, utf8Length } from "../scenarios/json";
import { exact, integer } from "../scenarios/validation";
import { checkedProject, validName, maxRecords, maxScenarios, type Project, type ServerLink } from "./project";
import { rawJSON } from "./raw";
import { runAPI } from "./transport";
import { uuid } from "./wire";
import type { Summary } from "./types";

export type Binding = { id: string; revision: number };
export type ServerProject = Binding & { project: Project };
const root = "/api/v1/trial-projects";
const limit = 262144;
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("PROJECT_INVALID");
}
function read(bytes: Uint8Array, status: number) {
  const data = rawJSON(bytes, limit + 1024);
  if (status === 409 && exact(data, ["code", "message"])) {
    if (data.code === "PROJECT_FULL") throw Error("PROJECT_FULL");
    if (data.code === "PROJECT_CONFLICT") throw Error("PROJECT_CONFLICT");
  }
  check(status === 200);
  return data;
}
export function listServerProjects() {
  return bounded(root, {}, limit, (bytes, status) => {
    const data = read(bytes, status);
    check(exact(data, ["items"]) && Array.isArray(data.items) && data.items.length <= 32);
    const seen = new Set<string>();
    return data.items.map((item: unknown) => {
      check(exact(item, ["id", "revision", "name", "records", "scenarios"]));
      const { id, revision, name, records, scenarios } = item;
      check(uuid(id) && !seen.has(id) && integer(revision, 1, 2147483647));
      check(typeof name === "string" && validName(name));
      check(integer(records, 0, maxRecords) && integer(scenarios, 0, maxScenarios));
      seen.add(id);
      return { id, revision, name, records, scenarios };
    });
  });
}
async function detail(id: string, body?: string): Promise<ServerProject> {
  check(uuid(id));
  const init = body ? { method: "PUT", headers: { "Content-Type": "application/json" }, body } : {};
  return bounded(root + "/" + id, init, limit + 1024, async (bytes, status) => {
    const data = read(bytes, status);
    check(exact(data, ["id", "revision", "project"]) && data.id === id);
    check(integer(data.revision, 1, 2147483647));
    return { id, revision: data.revision, project: await checkedProject(data.project as Project) };
  });
}
export async function openServerProject(binding: Binding) {
  const result = await detail(binding.id);
  if (result.revision !== binding.revision) throw Error("PROJECT_CONFLICT");
  return result;
}
export async function saveServerProject({ id, revision }: Binding, project: Project) {
  await checkedProject(project);
  const body = canonical({ revision, project });
  check(utf8Length(body) <= limit);
  const received = await detail(id, body);
  check(received.revision === revision || received.revision === revision + 1);
  check(canonical(received.project) === canonical(project));
  const actual = await openServerProject(received);
  check(canonical(actual) === canonical(received));
  return actual;
}

// Read a stable Run window. Matching two captures never implies a verified verdict.
export async function linkedHistory(link: ServerLink, range: MatchRange) {
  const history = await scenarioAPI.history(link.id);
  const source = history.versions.find(v => v.id === link.id && v.version === link.version);
  const criteria = source?.definition.success_criteria;
  if (source?.digest !== link.digest || criteria?.minimum_delivery_pct !== range.minimum ||
      criteria.maximum_delivery_pct !== range.maximum) throw Error("PROJECT_CONFLICT");
  const runs: Summary[] = [];
  let after = 0, through: number | undefined;
  for (;;) {
    const page = await runAPI.list(after, 20, through);
    through = page.through;
    runs.push(...page.items);
    if (page.next_after === null) break;
    check(page.next_after > after && page.next_after <= through);
    after = page.next_after;
  }
  const evidence = await evidenceAPI.list();
  return runs.filter(r => r.scenario_id === link.id && r.scenario_version === link.version &&
    r.scenario_digest === link.digest).map(run => {
    const bundles = evidence.items.filter(item => item.run_id === run.id &&
      item.run_snapshot_digest === run.snapshot_digest);
    // A worker may have finished between the two reads. Never mix those snapshots.
    check(!bundles.length || (run.mode === "OFFLINE" && run.state === "SUCCEEDED"));
    return {run, bundles};
  });
}
