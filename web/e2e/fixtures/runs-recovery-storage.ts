// Install before the application. Only the single test tab's session key is faulted.
export type Fault = "before" | "after" | "silent" | "null" | "unknown" | "invalid" | "foreign";
export type Operation = "read" | "set" | "update" | "remove";
export type Entry = { op: Operation; fault?: Fault; before: string | null; after: string | null };
export type Dispatch = { method: string; path: string; body: string | null; at: number;
  saved: string | null; storageOperations: number; aborted: boolean };
export type Monitor = {
  value: () => string | null;
  replace: (s: string | null) => void;
  fault?: { op: Operation; effect: Fault };
  operations: Entry[];
  dispatches: Dispatch[];
  violations: string[];
  deniedReads: number;
};

declare global { interface Window { recoveryProbe: Monitor } }

export function monitor({ key, foreign, readFault }: {
  key: string; foreign: string; readFault?: Fault | "disabled";
}) {
  if (location.pathname !== "/runs") return;
  const storage = sessionStorage;
  const { getItem, setItem, removeItem } = Storage.prototype;
  const value = () => getItem.call(storage, key);
  const replace = (s: string | null) => s === null ? removeItem.call(storage, key) : setItem.call(storage, key, s);
  const probe: Monitor = window.recoveryProbe = {
    value, replace, operations: [], dispatches: [], violations: [], deniedReads: 0,
    fault: readFault && readFault !== "disabled" ? { op: "read", effect: readFault } : undefined,
  };
  if (readFault === "disabled") Object.defineProperty(window, "sessionStorage", {
    get() {
      probe.deniedReads++;
      throw new DOMException("storage disabled", "SecurityError");
    },
  });
  function operation(op: Operation, action: () => void) {
    const fault = probe.fault?.op === op ? probe.fault.effect : undefined;
    if (fault) probe.fault = undefined;
    const before = value();
    try {
      if (fault === "before") throw new DOMException("controlled before effect", "SecurityError");
      if (fault !== "silent") action();
      if (fault === "after") throw new DOMException("controlled after effect", "QuotaExceededError");
      if (fault === "null") replace(null);
      if (fault === "unknown") probe.fault = { op: "read", effect: "before" };
      if (fault === "invalid") replace("{");
      if (fault === "foreign") replace(foreign);
    } finally {
      probe.operations.push({ op, fault, before, after: value() });
    }
  }
  Storage.prototype.getItem = function (name) {
    if (this !== storage || name !== key) return getItem.call(this, name);
    let current: string | null = null;
    operation("read", () => { current = value(); });
    return current;
  };
  Storage.prototype.setItem = function (name, data) {
    if (this !== storage) return setItem.call(this, name, data);
    if (name !== key) { probe.violations.push("set"); throw Error("Unexpected session key"); }
    operation(JSON.parse(data).checkpoint === null ? "set" : "update", () => replace(data));
  };
  Storage.prototype.removeItem = function (name) {
    if (this !== storage) return removeItem.call(this, name);
    if (name !== key) { probe.violations.push("remove"); throw Error("Unexpected session key"); }
    operation("remove", () => replace(null));
  };
  const clear = Storage.prototype.clear;
  Storage.prototype.clear = function () {
    if (this !== storage) return clear.call(this);
    probe.violations.push("clear");
    throw Error("Unexpected session reset");
  };
  const original = window.fetch;
  window.fetch = function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.pathname.startsWith("/api/v1/offline-runs")) {
      const row = { method: init?.method ?? "GET", path: url.pathname + url.search,
        body: typeof init?.body === "string" ? init.body : null, at: performance.now(),
        saved: value(), storageOperations: probe.operations.length, aborted: false };
      probe.dispatches.push(row);
      init?.signal?.addEventListener("abort", () => { row.aborted = true; }, { once: true });
    }
    return original.call(window, input, init);
  };
}
