// Resolve only complete local exports. Folder names are neither identities nor report fields.
import { lstatSync, opendirSync } from "node:fs";
import { digest, requireMatch, TrustError, type Read } from "./diagnosisTrust";

export function discover(read: Read, prefix = "") {
  try {
    return indexInbox(read, prefix);
  } catch (error) {
    if (error instanceof TrustError) throw error;
    throw new TrustError("INBOX_ENTRY");
  }
}

function indexInbox(read: Read, prefix: string) {
  const folders = new Map<string, string>();
  requireMatch(lstatSync(prefix + "inbox").isDirectory(), "INBOX_ENTRY");
  const dir = opendirSync(prefix + "inbox");
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      requireMatch(folders.size < 16, "INBOX_LIMIT");
      // Reject lossy names rather than accidentally reading a different child.
      requireMatch(!entry.name.includes("\uFFFD"), "INBOX_ENTRY");
      const path = `inbox/${entry.name}`;
      requireMatch(entry.isDirectory() && lstatSync(prefix + path).isDirectory(), "INBOX_ENTRY");
      const raw = read(`${path}/trust.json`, 8192);
      requireMatch(raw?.length, "INBOX_ENTRY");
      const pin = digest(raw);
      requireMatch(!folders.has(pin), "INBOX_DUPLICATE");
      folders.set(pin, path);
    }
  } finally {
    dir.closeSync();
  }
  return folders;
}
