// Both the displayed priorities and the downloaded JSON consume this filtered projection.
import type { gapChanges } from "./ReviewGapChanges";
import type { HistoryCase } from "./reviewFile";

export type FileChecks = { fingerprint: boolean; receipt: boolean };
export type Changes = ReadonlyMap<HistoryCase, ReturnType<typeof gapChanges>>;
type Target = { cases: Set<number>; continuing: Set<number>; added: Set<number> };

// Match reasons inside each reviewed case before grouping by phase and source.
// A case may have both a continuing and a new reason but counts only once for reach.
export function priorities(changes: Changes, matches: (row: HistoryCase) => boolean) {
  const targets = new Map<string, Target>();
  const previous = new Map<string, Set<number>>();
  const withheld: number[] = [];
  const details = [];
  for (const [row, delta] of changes) {
    if (!delta || !matches(row)) continue;
    const reference = { current: row.current, previous: row.previous };
    if (delta.withheld) {
      details.push({ ...reference, comparison_blockers: row.blockers });
      withheld.push(row.current);
      continue;
    }
    const { continuing, added, absent } = delta;
    details.push({ ...reference, continuing, added, absent });
    for (const kind of ["continuing", "added", "absent"] as const) {
      for (const code of delta[kind]) {
        const key = code.slice(0, code.lastIndexOf(":"));
        if (kind === "absent") {
          if (!previous.has(key)) previous.set(key, new Set());
          previous.get(key)!.add(row.current);
          continue;
        }
        if (!targets.has(key))
          targets.set(key, { cases: new Set(), continuing: new Set(), added: new Set() });
        const target = targets.get(key)!;
        target.cases.add(row.current);
        target[kind].add(row.current);
      }
    }
  }
  // Stable ties retain the first occurrence in the filtered review order.
  const ranked = [...targets].sort(
    ([, a], [, b]) => b.cases.size - a.cases.size || b.continuing.size - a.continuing.size,
  );
  if (!ranked.length && !previous.size && !withheld.length) return null;
  return {
    ranked: ranked.map(([source, target], index) => ({
      rank: index + 1,
      source,
      cases: [...target.cases],
      continuing: [...target.continuing],
      added: [...target.added],
    })),
    previous_only: [...previous].map(([source, ids]) => ({ source, cases: [...ids] })),
    withheld,
    details,
  };
}
