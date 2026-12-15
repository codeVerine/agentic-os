import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { lockPathForFile, withFileLock, withSyncFileLock, writePrivateFileAtomic } from "../src/fsutil.ts";
import { fileMode } from "./helpers.ts";

describe("withFileLock", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-fsutil-")));
  after(() => rmSync(base, { recursive: true, force: true }));

  test("a holder still running past the stale age keeps its lock", async () => {
    const lock = join(base, "slow.lock");
    const events: string[] = [];
    const holder = withFileLock(
      lock,
      async () => {
        events.push("holder in");
        await sleep(700);
        events.push("holder out");
      },
      200,
    );
    await sleep(100);
    const contender = withFileLock(lock, async () => void events.push("contender in"), 200);
    await Promise.all([holder, contender]);
    assert.deepEqual(events, ["holder in", "holder out", "contender in"]);
  });

  test("a lock left behind by a holder that died is taken over after the stale age", async () => {
    const lock = join(base, "abandoned.lock");
    writeFileSync(lock, "dead-holder");
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lock, longAgo, longAgo);
    assert.equal(await withFileLock(lock, async () => "taken", 200), "taken");
  });
});

describe("withSyncFileLock", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-sync-lock-")));
  after(() => rmSync(base, { recursive: true, force: true }));

  test("runs under the lock and releases it", () => {
    const lock = join(base, "held.lock");
    assert.equal(withSyncFileLock(lock, () => 42), 42);
    assert.equal(withSyncFileLock(lock, () => 43), 43);
  });

  test("a lock left by a dead pid is taken over", () => {
    const lock = join(base, "dead.lock");
    writeFileSync(lock, "999999 deadbeef");
    assert.equal(withSyncFileLock(lock, () => "taken", 2000), "taken");
  });

  test("a fifo, directory, or dangling symlink at the lock path is refused, not waited on", () => {
    const fifoLock = join(base, "fifo.lock");
    execFileSync("mkfifo", [fifoLock]);
    assert.throws(() => withSyncFileLock(fifoLock, () => 1, 2000), /not a regular lock file/);

    const dirLock = join(base, "dir.lock");
    mkdirSync(dirLock);
    assert.throws(() => withSyncFileLock(dirLock, () => 1, 2000), /not a regular lock file/);

    const linkLock = join(base, "link.lock");
    symlinkSync(join(base, "nowhere"), linkLock);
    assert.throws(() => withSyncFileLock(linkLock, () => 1, 2000), /not a regular lock file/);
  });

  test("lockPathForFile is stable and sits in the temp dir, not beside the file", () => {
    const file = join(base, "secrets", "agy", "settings.json");
    assert.equal(lockPathForFile(file), lockPathForFile(file));
    assert.ok(lockPathForFile(file).startsWith(tmpdir()));
    assert.notEqual(lockPathForFile(file), `${file}.lock`);
  });
});

describe("writePrivateFileAtomic", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-fsutil-write-")));
  after(() => rmSync(base, { recursive: true, force: true }));

  test("writes bytes with the requested mode and defaults to 0600", () => {
    const bytesFile = join(base, "bytes.bin");
    writePrivateFileAtomic(bytesFile, new Uint8Array([0, 1, 2]), 0o700);
    assert.deepEqual([...readFileSync(bytesFile)], [0, 1, 2]);
    assert.equal(fileMode(bytesFile), 0o700);
    const textFile = join(base, "text.txt");
    writePrivateFileAtomic(textFile, "hi");
    assert.equal(fileMode(textFile), 0o600);
  });
});
