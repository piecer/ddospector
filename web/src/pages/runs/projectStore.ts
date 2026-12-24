// Explicit local persistence only. The transaction checks the exact last opened value
// before replacing or deleting a project, including when two tabs are open.
import { decodeProject } from "./project";
export type Stored = { key: string; raw: string };
const storeName = "projects";
const limit = 20;

function transact<T>(
  mode: IDBTransactionMode,
  start: (
    store: IDBObjectStore,
    finish: (value: T) => void,
    fail: (reason: string) => void,
  ) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let stopped = false,
      db: IDBDatabase | undefined,
      tx: IDBTransaction | undefined;
    const fail = (reason = "STORAGE") => {
      if (stopped) return;
      stopped = true;
      try {
        tx?.abort();
      } catch {
        /* Already finished. */
      }
      db?.close();
      reject(Error(reason));
    };
    const opening = indexedDB.open("ddospector-offline-trials-v1", 1);
    opening.onupgradeneeded = () => {
      if (stopped) opening.transaction?.abort();
      else opening.result.createObjectStore(storeName);
    };
    opening.onblocked = opening.onerror = () => fail();
    opening.onsuccess = () => {
      db = opening.result;
      if (stopped) {
        db.close();
        return;
      }
      try {
        let result: T,
          finished = false;
        tx = db.transaction(storeName, mode);
        tx.onabort = tx.onerror = () => fail();
        tx.oncomplete = () => {
          db?.close();
          if (!finished) return fail();
          stopped = true;
          resolve(result);
        };
        start(
          tx.objectStore(storeName),
          (value) => {
            result = value;
            finished = true;
          },
          fail,
        );
      } catch {
        fail();
      }
    };
  });
}

export async function listProjects() {
  const rows = await transact<Stored[]>("readonly", (store, finish, fail) => {
    const rows: Stored[] = [];
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const item = cursor.result;
      if (!item) return finish(rows);
      if (rows.length >= limit || typeof item.key !== "string" || typeof item.value !== "string")
        return fail("STORAGE");
      rows.push({ key: item.key, raw: item.value });
      item.continue();
    };
  });
  return Promise.all(
    rows.map(async (row) => {
      try {
        return { ...row, project: await decodeProject(row.raw) };
      } catch {
        return { ...row, project: null };
      }
    }),
  );
}

// Verify an already decoded row at the moment of opening, not only at list time.
export function isCurrent(row: Stored) {
  return transact<boolean>("readonly", (store, finish) => {
    const get = store.get(row.key);
    get.onsuccess = () => finish(get.result === row.raw);
  });
}

export function saveProject(previous: Stored | null, raw: string) {
  const key =
    previous?.key ??
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (v) =>
      v.toString(16).padStart(2, "0"),
    ).join("");
  return transact<Stored>("readwrite", (store, finish, fail) => {
    const get = store.get(key);
    get.onsuccess = () => {
      if (get.result !== previous?.raw) return fail("CONFLICT");
      const count = store.count();
      count.onsuccess = () => {
        if (!previous && count.result >= limit) return fail("FULL");
        // Queue the read while the transaction is active. An abort after put must
        // reject the whole transaction, never issue a new read on an inactive one.
        store.put(raw, key);
        const read = store.get(key);
        read.onsuccess = () => (read.result === raw ? finish({ key, raw }) : fail("STORAGE"));
      };
    };
  });
}

export function removeProject(previous: Stored) {
  return transact<void>("readwrite", (store, finish, fail) => {
    const get = store.get(previous.key);
    get.onsuccess = () => {
      if (get.result !== previous.raw) return fail("CONFLICT");
      const remove = store.delete(previous.key);
      remove.onsuccess = () => finish();
    };
  });
}
