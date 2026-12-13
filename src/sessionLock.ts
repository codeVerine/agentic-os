import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withFileLock } from "./fsutil.ts";

/**
 * Writer exclusion for one AOS_ROOT state tree, shared by `aos host import` and every
 * live session. A launch or login registers a live-session marker (pid + start time)
 * under the state lock and removes it on exit; the import takes the same lock for its
 * whole write and refuses while any live marker exists. Because registration happens
 * under the lock, a launch or login that starts during an import waits for the lock
 * instead of racing the writer. Markers whose pid is dead are stale and are removed
 * on sight. All state sits in the per-user temp dir, never inside the state tree.
 */
function keyFor(secretsDir: string): string {
  return createHash("sha256").update(resolve(secretsDir)).digest("hex").slice(0, 16);
}

export function stateLockPath(secretsDir: string): string {
  return join(tmpdir(), `aos-state-lock-${keyFor(secretsDir)}.lock`);
}

function markerDir(secretsDir: string): string {
  return join(tmpdir(), `aos-live-sessions-${keyFor(secretsDir)}`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when a live session marker exists for this state root. Stale markers are removed. */
export function hasLiveSessionMarker(secretsDir: string): boolean {
  let names: string[];
  try {
    names = readdirSync(markerDir(secretsDir));
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const path = join(markerDir(secretsDir), name);
    let pid: unknown;
    try {
      pid = (JSON.parse(readFileSync(path, "utf8")) as { pid?: unknown }).pid;
    } catch {
      continue;
    }
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) {
      rmSync(path, { force: true });
      continue;
    }
    return true;
  }
  return false;
}

/** Runs `run` under the exclusive state lock for `secretsDir`. */
export async function withStateLock<T>(secretsDir: string, run: () => Promise<T> | T): Promise<T> {
  return withFileLock(stateLockPath(secretsDir), async () => await run());
}

/**
 * Registers a live session for `secretsDir` under the state lock (waiting for any
 * running import to finish) and returns the unregister function.
 */
export async function registerLiveSession(secretsDir: string): Promise<() => void> {
  const dir = markerDir(secretsDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, `${process.pid}-${randomBytes(6).toString("hex")}.json`);
  await withStateLock(secretsDir, () => {
    writeFileSync(marker, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, { flag: "wx", mode: 0o600 });
  });
  let removed = false;
  return () => {
    if (!removed) {
      removed = true;
      rmSync(marker, { force: true });
    }
  };
}

/** Runs a live session (launch or login) with its marker registered for the whole run. */
export async function withLiveSession<T>(secretsDir: string, run: () => Promise<T> | T): Promise<T> {
  const unregister = await registerLiveSession(secretsDir);
  try {
    return await run();
  } finally {
    unregister();
  }
}
