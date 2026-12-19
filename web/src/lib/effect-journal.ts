export type EffectKind =
  | "live"
  | "live-retirement"
  | "mcp-connect"
  | "mcp-tool"
  | "ai-inference";
export type EffectEntry = Readonly<{
  lifecycle_id: string;
  kind: EffectKind;
  status: "pending" | "success" | "error";
  snapshot: unknown;
  result?: unknown;
  error?: string;
}>;
export type JournalSnapshot = Readonly<Record<EffectKind, EffectEntry | null> & {
  history: readonly EffectEntry[];
}>;

const emptySnapshot = (): JournalSnapshot => Object.freeze({
  live: null,
  "live-retirement": null,
  "mcp-connect": null,
  "mcp-tool": null,
  "ai-inference": null,
  history: Object.freeze([]),
});

// Related actions share a dispatch fence, not a receipt. Check synchronously
// even if the component began awaiting a confirmation before the fence existed.
const fenceGroup: Record<EffectKind, string> = {
  live: "live",
  "live-retirement": "live",
  "mcp-connect": "mcp",
  "mcp-tool": "mcp",
  "ai-inference": "ai",
};

class EffectJournal {
  private state: JournalSnapshot = emptySnapshot();
  private listeners = new Set<() => void>();
  private sequence = 0;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.state;
  snapshot = () => this.state;

  private publish(entry: EffectEntry) {
    const immutableEntry = this.immutable(entry);
    const previous = this.state.history.findIndex(
      (item) => item.lifecycle_id === immutableEntry.lifecycle_id,
    );
    const history = previous < 0
      ? [...this.state.history, immutableEntry]
      : this.state.history.map((item, index) => index === previous ? immutableEntry : item);
    this.state = Object.freeze({
      ...this.state,
      [entry.kind]: immutableEntry,
      history: Object.freeze(history),
    });
    this.listeners.forEach((listener) => listener());
  }

  private immutable<T>(value: T): T {
    const clone = structuredClone(value);
    const freeze = (item: unknown): void => {
      if (typeof item !== "object" || item === null || Object.isFrozen(item)) return;
      Object.freeze(item);
      Object.values(item).forEach(freeze);
    };
    freeze(clone);
    return clone;
  }

  async dispatch<T>(kind: EffectKind, snapshot: unknown, work: () => Promise<T>): Promise<T> {
    for (const entry of this.state.history) {
      if (fenceGroup[entry.kind] !== fenceGroup[kind]) continue;
      if (entry.status === "pending") throw new Error("EFFECT_ALREADY_PENDING");
      if (entry.status === "error" &&
          (entry.error?.includes("EFFECT_UNKNOWN") || entry.error === "RETIREMENT_UNCERTAIN"))
        throw new Error("EFFECT_RECONCILIATION_REQUIRED");
    }
    const lifecycleId = `effect-${++this.sequence}`;
    const immutableSnapshot = this.immutable(snapshot);
    this.publish({
      lifecycle_id: lifecycleId,
      kind,
      status: "pending",
      snapshot: immutableSnapshot,
    });
    try {
      const result = await work();
      this.publish({
        lifecycle_id: lifecycleId,
        kind,
        status: "success",
        snapshot: immutableSnapshot,
        result: this.immutable(result),
      });
      return result;
    } catch (failure) {
      const error = failure instanceof Error ? failure.message : "EFFECT_UNKNOWN";
      this.publish({
        lifecycle_id: lifecycleId,
        kind,
        status: "error",
        snapshot: immutableSnapshot,
        error,
      });
      throw failure;
    }
  }

  resetForTest() {
    this.state = emptySnapshot();
    this.sequence = 0;
    this.listeners.forEach((listener) => listener());
  }
}

export const effectJournal = new EffectJournal();
