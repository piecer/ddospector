// Publish a complete immutable result on a local POSIX filesystem. No stale lock ownership.
import {
  constants,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
  linkSync,
  unlinkSync,
  realpathSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { requireMatch, TrustError } from "./diagnosisTrust";

export function checkOutput(output: string) {
  try {
    const root = realpathSync(output);
    const dir = lstatSync(root);
    const source = resolve();
    requireMatch(
      root === output &&
        root !== sep &&
        source !== sep &&
        dir.isDirectory() &&
        (dir.mode & 0o077) === 0 &&
        dir.uid === process.getuid?.() &&
        !(root + sep).startsWith(source + sep) &&
        !(source + sep).startsWith(root + sep),
    );
  } catch {
    throw new TrustError("OUTPUT_DIR");
  }
}

function verifyExisting(target: string, body: Buffer) {
  try {
    const current = openSync(
      target,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = fstatSync(current);
      requireMatch(
        stat.isFile() &&
          stat.uid === process.getuid?.() &&
          (stat.mode & 0o7777) === 0o600 &&
          stat.size === body.length &&
          readFileSync(current).equals(body),
      );
      fsyncSync(current);
    } finally {
      closeSync(current);
    }
  } catch {
    throw new TrustError("RESULT_CONFLICT");
  }
}

function install(target: string, tmp: string, body: Buffer) {
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      requireMatch((fstatSync(fd).mode & 0o7777) === 0o600, "PUBLICATION_IO");
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // link is atomic and fails rather than replacing a concurrent winner.
    try {
      linkSync(tmp, target);
      return "PUBLISHED";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      verifyExisting(target, body);
      return "REUSED";
    }
  } finally {
    unlinkSync(tmp);
  }
}

export function publish(root: string, id: string, body: Buffer) {
  const target = join(root, id + ".json");
  try {
    const dir = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // Never trust a filename as proof; a retry replays the signed inputs first.
      let state: string;
      if (lstatSync(target, { throwIfNoEntry: false })) {
        verifyExisting(target, body);
        state = "REUSED";
      } else state = install(target, join(root, `.pending-${randomUUID()}`), body);
      fsyncSync(dir);
      return state;
    } finally {
      closeSync(dir);
    }
  } catch (error) {
    if (error instanceof TrustError) throw error;
    throw new TrustError("PUBLICATION_IO");
  }
}
