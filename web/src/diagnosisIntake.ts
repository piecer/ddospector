// Keep the normal CLI on fixed local paths even when the optional SDK is installed.
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
} from "node:fs";
import { digest, requireMatch, TrustError, type Read } from "./diagnosisTrust";

// Only fixed leaf names under the caller's trusted, quiescent working directory.
export function input(name: string, limit: number, optional: boolean = false) {
  let fd: number;
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  try {
    fd = openSync(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if (optional && (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const original = fstatSync(fd, { bigint: true });
    if (!original.isFile() || original.size > BigInt(limit)) throw Error();
    const bytes = new Uint8Array(Number(original.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) throw Error();
      offset += n;
    }
    const end = fstatSync(fd, { bigint: true });
    if (original.size !== end.size || original.ctimeNs !== end.ctimeNs) throw Error();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

// Each ID is an opaque, single component. Only the signed trust digest identifies a case.
export function validId(id: string) {
  return (
    typeof id === "string" &&
    id !== "" &&
    id !== "." &&
    id !== ".." &&
    !id.includes("/") &&
    !id.includes("\0") &&
    !id.includes("\uFFFD") &&
    Buffer.byteLength(id) <= 255 &&
    Buffer.from(id).toString() === id
  );
}

export function inboxIds(prefix: string) {
  requireMatch(lstatSync(prefix + "inbox").isDirectory(), "INBOX_ENTRY");
  const dir = opendirSync(prefix + "inbox");
  const ids: string[] = [];
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      requireMatch(ids.length < 16, "INBOX_LIMIT");
      requireMatch(
        validId(entry.name) &&
          entry.isDirectory() &&
          lstatSync(prefix + "inbox/" + entry.name).isDirectory(),
        "INBOX_ENTRY",
      );
      ids.push(entry.name);
    }
    return ids;
  } finally {
    dir.closeSync();
  }
}

export function indexCases(read: Read, ids: readonly string[]) {
  requireMatch(Array.isArray(ids) && ids.length <= 16, "INBOX_LIMIT");
  const folders = new Map<string, string>();
  // A reader may reuse its list buffer while opening the first case.
  const snapshot = Array.from({ length: ids.length }, (_, i) => ids[i]);
  requireMatch(
    snapshot.every(validId) && new Set(snapshot).size === snapshot.length,
    "INBOX_ENTRY",
  );
  for (const id of snapshot) {
    const path = `inbox/${id}`;
    const raw = read(`${path}/trust.json`, 8192);
    requireMatch(raw?.length, "INBOX_ENTRY");
    const pin = digest(raw);
    requireMatch(!folders.has(pin), "INBOX_DUPLICATE");
    folders.set(pin, path);
  }
  return folders;
}

export function discover(read: Read, prefix = "") {
  try {
    return indexCases(read, inboxIds(prefix));
  } catch (error) {
    if (error instanceof TrustError) throw error;
    throw new TrustError("INBOX_ENTRY");
  }
}
