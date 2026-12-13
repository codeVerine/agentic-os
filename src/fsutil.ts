import { randomBytes, createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AosError } from "./errors.ts";

const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 60_000;
const LOCK_POLL_MS = 50;

/**
 * Writes a mode 0600 file through a sibling staging file and a rename, so a reader never sees a partial file.
 * The staging name is random and created exclusively, so a planted file or symlink under that name is never written through.
 */
export function writePrivateFileAtomic(path: string, content: string | Uint8Array, mode = 0o600): void {
  const staging = `${path}.aos-${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(staging, content, { mode, flag: "wx" });
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

/**
 * Reads a text file that must sit at `path` under `root` without any symlink on the way: the parent directory has to
 * resolve to its literal location under the real `root`, and the file itself is opened with O_NOFOLLOW.
 * Returns undefined when the file does not exist.
 */
export function readTextFileInside(root: string, path: string): string | undefined {
  let fd: number;
  try {
    const parent = dirname(path);
    if (realpathSync(parent) !== join(realpathSync(root), relative(root, parent))) {
      throw new AosError(`${parent} resolves outside ${root} through a symlink, so aos will not read ${path}. Remove the symlink.`);
    }
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new AosError(`${path} is a symlink, so aos will not read it. Replace it with a regular file.`);
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new AosError(`${path} is not a regular file.`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function assertPrivate(path: string, mode: number): void {
  const actual = statSync(path).mode & 0o777;
  if ((actual & 0o077) !== 0) {
    throw new AosError(
      `${path} is readable by other users (mode ${actual.toString(8)}). Run: chmod ${mode.toString(8)} ${path}`,
    );
  }
}

export function ensurePrivateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function lockOwner(lockPath: string): string | undefined {
  try {
    return readFileSync(lockPath, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Runs `run` while holding an exclusive lock file at `lockPath`, shared by every aos process on this Mac.
 * The holder refreshes the lock file while `run` is in flight, so a lock goes stale only once its holder
 * has stopped, and it is only released by the holder that wrote it, so a holder whose lock was broken
 * never removes its successor's.
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * A lock file for `filePath` in the user-private temp dir, keyed by the file's resolved path:
 * host-only state an agent container cannot reach, unlike a lock beside a file in a state mount.
 */
export function lockPathForFile(filePath: string): string {
  const key = createHash("sha256").update(resolve(filePath)).digest("hex");
  return join(tmpdir(), `aos-file-lock-${key}.lock`);
}

/**
 * Reads a lock owner without following symlinks or blocking on a fifo. Undefined when the lock
 * vanished; throws AosError when the path exists but is not a regular readable file.
 */
function readLockOwner(lockPath: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(lockPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new AosError(`${lockPath} exists but is not a regular lock file; remove it and retry.`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new AosError(`${lockPath} exists but is not a regular lock file; remove it and retry.`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Acquires an exclusive lock file at `lockPath` synchronously, returning its release function. For
 * short read-modify-write sections and for the image build: the holder is identified by pid, so a
 * lock left by a killed process is taken over instead of blocking forever, and no renewal is
 * needed while a build runs. Waits by polling without letting the event loop run. A lock path that
 * exists but is not a readable regular file (fifo, directory, symlink) is refused outright.
 */
export function acquireSyncFileLock(lockPath: string, timeoutMs: number = LOCK_TIMEOUT_MS): () => void {
  const token = `${process.pid} ${randomBytes(8).toString("hex")}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (Date.now() > deadline) throw new AosError(`Timed out waiting for another aos process to release ${lockPath}.`);
    try {
      writeFileSync(lockPath, token, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const owner = readLockOwner(lockPath);
    if (owner === undefined) continue; // Vanished between create and read; retry at once.
    const pid = Number(owner.split(" ")[0]);
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid)) {
      try {
        if (readLockOwner(lockPath) === owner) rmSync(lockPath, { force: true });
      } catch {
        // A successor took it first; the next round waits on theirs.
      }
      continue;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_POLL_MS);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (readLockOwner(lockPath) === token) rmSync(lockPath, { force: true });
    } catch {
      // Already gone, or replaced by a successor after we were taken for dead: never remove theirs.
    }
  };
}

/** Runs `run` under `acquireSyncFileLock`, releasing it afterwards whatever `run` does. */
export function withSyncFileLock<T>(lockPath: string, run: () => T, timeoutMs?: number): T {
  const release = acquireSyncFileLock(lockPath, timeoutMs);
  try {
    return run();
  } finally {
    release();
  }
}

export async function withFileLock<T>(lockPath: string, run: () => Promise<T>, staleMs: number = LOCK_STALE_MS): Promise<T> {
  const owner = randomBytes(16).toString("hex");
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      writeFileSync(lockPath, owner, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) unlinkSync(lockPath);
      } catch {
        // The holder released it between the checks; try to take it again.
      }
      if (Date.now() > deadline) throw new AosError(`Timed out waiting for another aos process to release ${lockPath}.`);
      await sleep(LOCK_POLL_MS);
    }
  }
  const renewal = setInterval(() => {
    try {
      if (lockOwner(lockPath) === owner) utimesSync(lockPath, new Date(), new Date());
    } catch {
      // Released or broken between the check and the touch; the finally below sorts out ownership.
    }
  }, staleMs / 3);
  renewal.unref();
  try {
    return await run();
  } finally {
    clearInterval(renewal);
    if (lockOwner(lockPath) === owner) rmSync(lockPath, { force: true });
  }
}
