import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { hasLiveSessionMarker, registerLiveSession, withStateLock } from "../src/sessionLock.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "aos-session-lock-")));
after(() => rmSync(base, { recursive: true, force: true }));

describe("live session markers", () => {
  test("a registered marker is live and disappears on unregister", async () => {
    const secrets = join(base, "one", "secrets");
    mkdirSync(secrets, { recursive: true });
    assert.equal(hasLiveSessionMarker(secrets), false);
    const unregister = await registerLiveSession(secrets);
    assert.equal(hasLiveSessionMarker(secrets), true);
    unregister();
    assert.equal(hasLiveSessionMarker(secrets), false);
  });

  test("a marker whose pid is dead is stale", async () => {
    const secrets = join(base, "two", "secrets");
    mkdirSync(secrets, { recursive: true });
    const unregister = await registerLiveSession(secrets);
    unregister();
    // Write a marker for a pid that cannot be alive on this machine.
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update(secrets).digest("hex").slice(0, 16);
    const dir = join(tmpdir(), `aos-live-sessions-${key}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "4194303-dead.json"), JSON.stringify({ pid: 4194303, startedAt: new Date().toISOString() }));
    assert.equal(hasLiveSessionMarker(secrets), false);
  });

  test("registration waits while the state lock is held, then proceeds", async () => {
    const secrets = join(base, "three", "secrets");
    mkdirSync(secrets, { recursive: true });
    let release!: () => void;
    const held = withStateLock(secrets, () => new Promise<void>((resolve) => { release = resolve; }));
    await new Promise((r) => setTimeout(r, 50));
    let registered = false;
    const pending = registerLiveSession(secrets).then((unregister) => {
      registered = true;
      return unregister;
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(registered, false);
    release();
    const unregister = await pending;
    assert.equal(registered, true);
    assert.equal(hasLiveSessionMarker(secrets), true);
    unregister();
    await held;
  });
});
