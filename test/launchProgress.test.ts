import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import {
  CLEAR_LINE,
  LAUNCH_PHASES,
  parseProgressMessage,
  PHASE_MESSAGES,
  progressEnabled,
  SPINNER_FRAMES,
  spinnerLine,
  startLaunchProgress,
} from "../src/launchProgress.ts";

const spinnerPath = fileURLToPath(new URL("../src/launchSpinner.ts", import.meta.url));
const progressModule = new URL("../src/launchProgress.ts", import.meta.url).href;
const exitModule = new URL("../src/exit.ts", import.meta.url).href;

const fakeDir = mkdtempSync(join(tmpdir(), "aos-spinner-fakes-"));
after(() => rmSync(fakeDir, { recursive: true, force: true }));
const writeFake = (name: string, body: string): string => {
  const path = join(fakeDir, name);
  writeFileSync(path, body);
  return path;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (check: () => boolean, timeoutMs: number, what: string): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
};
const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;
const tailAfterClear = (text: string): string => {
  const index = text.lastIndexOf(CLEAR_LINE);
  return index === -1 ? text : text.slice(index + CLEAR_LINE.length);
};
const assertNoFrames = (text: string): void => {
  for (const frame of SPINNER_FRAMES) assert.ok(!text.includes(frame), `unexpected spinner frame ${frame} in ${JSON.stringify(text)}`);
};

function runScript(script: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
}

interface SpawnedSpinner {
  readonly child: ChildProcess;
  stdout: string;
  stderr: string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnSpinner(): SpawnedSpinner {
  const child = spawn(process.execPath, [spinnerPath], { stdio: ["pipe", "pipe", "pipe"] });
  const joined = { stdout: "", stderr: "" };
  child.stdout?.on("data", (chunk: Buffer) => {
    joined.stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    joined.stderr += chunk.toString("utf8");
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return {
    child,
    get stdout() {
      return joined.stdout;
    },
    get stderr() {
      return joined.stderr;
    },
    exited,
  };
}

async function waitForExit(run: SpawnedSpinner, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return Promise.race([
    run.exited,
    sleep(timeoutMs).then(() => {
      run.child.kill("SIGKILL");
      throw new Error(`spinner child did not exit within ${timeoutMs}ms`);
    }),
  ]);
}

describe("launch progress pure parts", () => {
  test("phase catalog covers every phase with short ASCII messages", () => {
    let total = 0;
    for (const phase of LAUNCH_PHASES) {
      const messages = PHASE_MESSAGES[phase];
      assert.ok(messages.length > 0, `no messages for ${phase}`);
      total += messages.length;
      for (const message of messages) {
        assert.match(message, /^[\x20-\x7e]*$/);
        assert.ok(!message.includes("—"));
        assert.ok(message.length <= 50, message);
      }
    }
    assert.ok(total >= 10 && total <= 20, `total ${total}`);
  });

  test("spinnerLine renders frame, message and elapsed seconds", () => {
    const now = 10_000;
    const line = spinnerLine({ phase: "container", startedAt: now - 7_400, phaseStartedAt: now, now, frame: 2, columns: 80 });
    assert.equal(line, "⠹ aos: starting the container (7s)");
  });

  test("spinnerLine rotates messages every MESSAGE_INTERVAL_MS and wraps", () => {
    const now = 20_000;
    const base = { phase: "container" as const, startedAt: 0, now, frame: 0, columns: 80 };
    assert.match(spinnerLine({ ...base, phaseStartedAt: now - 3_000 }), /applying the container hardening/);
    assert.match(spinnerLine({ ...base, phaseStartedAt: now - 9_000 }), /starting the container/);
  });

  test("spinnerLine truncates to columns - 1 code points", () => {
    const line = spinnerLine({ phase: "container", startedAt: 0, phaseStartedAt: 0, now: 0, frame: 0, columns: 10 });
    assert.equal(Array.from(line).length, 9);
  });

  test("launch stops the spinner before writing the credentials file", () => {
    const launch = readFileSync(fileURLToPath(new URL("../src/launch.ts", import.meta.url)), "utf8");
    const body = launch.slice(launch.indexOf("async function runLaunch"));
    assert.ok(body.indexOf("await progress.stop()") < body.indexOf("writeEnvFile("));
    const finallyBlock = body.slice(body.indexOf("} finally {"));
    assert.ok(finallyBlock.indexOf("heartbeatChild?.kill()") < finallyBlock.indexOf("release?.()"));
    assert.ok(finallyBlock.indexOf("rmSync(envFile") < finallyBlock.indexOf("release?.()"));
    const finallyOnly = finallyBlock.slice(0, finallyBlock.indexOf("if (failure !== undefined)"));
    assert.ok(!finallyOnly.includes("progress.stop()"), "spinner shutdown must not start in the cleanup path");
    const afterFinally = body.slice(body.indexOf("} finally {"));
    assert.ok(afterFinally.indexOf("rollbackFreshWorktree") < afterFinally.indexOf("await progress.stop()"), "rollback must finish before spinner stop");
    assert.ok(body.indexOf("progress.say(") > body.indexOf("resolveWorktreeTarget"), "--here warning keeps its original emission point via say()");
    assert.ok(body.indexOf("rmSync(spoolDir") < body.indexOf("progress.flushAfterCleanup()"), "pending notes flush only after exit cleanup resources");
  });

  test("parseProgressMessage accepts valid messages and rejects invalid ones", () => {
    assert.deepEqual(parseProgressMessage('{"type":"phase","phase":"container"}'), { type: "phase", phase: "container" });
    assert.deepEqual(parseProgressMessage('{"type":"note","stream":"stderr","text":"aos: hello\\n"}'), {
      type: "note",
      stream: "stderr",
      text: "aos: hello\n",
    });
    assert.deepEqual(parseProgressMessage('{"type":"note","stream":"stdout","text":"x","seq":3}'), {
      type: "note",
      stream: "stdout",
      text: "x",
      seq: 3,
    });
    assert.deepEqual(parseProgressMessage('{"type":"stop"}'), { type: "stop" });
    assert.deepEqual(parseProgressMessage('{"type":"suspend"}'), { type: "suspend" });
    assert.deepEqual(parseProgressMessage('{"type":"resume"}'), { type: "resume" });
    for (const line of [
      "not json",
      "null",
      "[]",
      '{"type":"phase","phase":"nope"}',
      '{"type":"note","stream":"fd3","text":"x"}',
      '{"type":"note","stream":"stderr","text":5}',
      '{"type":"note","stream":"stderr","text":"x","seq":-1}',
    ]) {
      assert.equal(parseProgressMessage(line), undefined, line);
    }
  });

  test("progressEnabled requires both TTYs and a non-dumb TERM", () => {
    assert.equal(progressEnabled({ isTTY: true }, { isTTY: true }, { TERM: "xterm-256color" }), true);
    assert.equal(progressEnabled({ isTTY: false }, { isTTY: true }, { TERM: "xterm-256color" }), false);
    assert.equal(progressEnabled({ isTTY: true }, { isTTY: false }, { TERM: "xterm-256color" }), false);
    assert.equal(progressEnabled({}, { isTTY: true }, { TERM: "xterm-256color" }), false);
    assert.equal(progressEnabled({ isTTY: true }, { isTTY: true }, { TERM: "dumb" }), false);
  });

  test("disabled controller leaves streams untouched and stop resolves", async () => {
    const before = process.stderr.write;
    const progress = startLaunchProgress({ enabled: false });
    assert.equal(process.stderr.write, before);
    await progress.stop();
    assert.equal(process.stderr.write, before);
  });

  test("disabled say() writes direct to stderr", async () => {
    const progress = startLaunchProgress({ enabled: false });
    const original = process.stderr.write;
    let captured = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stderr.write;
    try {
      await progress.say("aos: here warning");
    } finally {
      process.stderr.write = original;
    }
    assert.equal(captured, "aos: here warning\n");
  });
});

describe("launch spinner child", () => {
  test("draws the phase, prints notes on their streams, and clears the line on EOF", async () => {
    const run = spawnSpinner();
    run.child.stdin?.write(JSON.stringify({ type: "phase", phase: "container" }) + "\n");
    await sleep(600);
    run.child.stdin?.write(JSON.stringify({ type: "note", stream: "stderr", text: "aos: hello\n" }) + "\n");
    run.child.stdin?.write(JSON.stringify({ type: "note", stream: "stdout", text: "out\n" }) + "\n");
    run.child.stdin?.end();
    const { code } = await waitForExit(run, 5_000);
    assert.equal(code, 0);
    assert.match(run.stderr, /aos: starting the container/);
    assert.ok(run.stderr.includes("aos: hello\n"));
    assert.ok(run.stderr.endsWith(CLEAR_LINE), JSON.stringify(run.stderr.slice(-40)));
    assert.equal(run.stdout, "out\n");
  });

  test("stops drawing on SIGINT and exits on stdin EOF", async () => {
    const run = spawnSpinner();
    await sleep(400);
    run.child.kill("SIGINT");
    await sleep(300);
    assert.equal(run.child.exitCode, null);
    assert.equal(run.child.signalCode, null);
    run.child.stdin?.end();
    const { code } = await waitForExit(run, 5_000);
    assert.equal(code, 0);
  });

  // Resize policy: erase only the spinner row. Predicting rewrap rows would erase real
  // output above the frame on a non-reflowing terminal.
  test("SIGWINCH redraws without ever erasing above the spinner row", async () => {
    const run = spawnSpinner();
    run.child.stdin?.write(JSON.stringify({ type: "phase", phase: "container" }) + "\n");
    await waitFor(() => run.stderr.includes("aos: starting the container"), 5_000, "spinner frame");
    run.child.kill("SIGWINCH");
    await sleep(350);
    run.child.stdin?.end();
    const { code } = await waitForExit(run, 5_000);
    assert.equal(code, 0);
    assert.ok(!run.stderr.includes("\x1b[1A"), JSON.stringify(run.stderr.slice(-120)));
    assert.ok(run.stderr.endsWith(CLEAR_LINE));
  });

  test("draws nothing when stdin ends within the start delay", async () => {
    const run = spawnSpinner();
    run.child.stdin?.end();
    const { code } = await waitForExit(run, 5_000);
    assert.equal(code, 0);
    assert.equal(run.stderr, "");
  });
});

describe("launch progress controller", () => {
  test("keeps drawing while the parent event loop is blocked by a synchronous call", () => {
    const result = runScript(
      [
        `import { spawnSync } from "node:child_process";`,
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true });`,
        `p.phase("image");`,
        `spawnSync("sleep", ["1.5"]);`,
        `console.error("aos: hello");`,
        `await p.stop();`,
        `console.error("after");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(occurrences(result.stderr, "aos: checking the aos-dev image") >= 5, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: hello\n"), 1);
    assert.ok(result.stderr.endsWith(CLEAR_LINE + "after\n"), JSON.stringify(result.stderr.slice(-60)));
    assertNoFrames(tailAfterClear(result.stderr));
  });

  test("exit without stop clears the line and the child exits with the parent", async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
          `const p = startLaunchProgress({ enabled: true });`,
          `p.phase("container");`,
          `await new Promise((resolve) => setTimeout(resolve, 400));`,
          `process.exitCode = 3;`,
        ].join("\n"),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const started = Date.now();
    const { code, closedWithin3s } = await new Promise<{ code: number | null; closedWithin3s: boolean }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`stderr pipe did not close within 3s; stderr so far: ${JSON.stringify(stderr)}`));
      }, 3_000);
      child.once("error", reject);
      child.once("close", (closeCode) => {
        clearTimeout(timer);
        resolve({ code: closeCode, closedWithin3s: Date.now() - started < 3_000 });
      });
    });
    assert.equal(closedWithin3s, true);
    assert.equal(code, 3);
    assert.ok(stderr.endsWith(CLEAR_LINE), JSON.stringify(stderr.slice(-40)));
  });

  test("on SIGTERM the spinner clears before the exit cleanup prints", () => {
    const result = runScript(
      [
        `import { cleanupOnExit } from ${JSON.stringify(exitModule)};`,
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true });`,
        `p.phase("container");`,
        `cleanupOnExit(() => console.error("aos: cleanup ran"));`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `process.kill(process.pid, "SIGTERM");`,
        `setTimeout(() => {}, 10_000);`,
      ].join("\n"),
    );
    assert.equal(result.status, 143, result.stderr);
    assert.ok(result.stderr.endsWith(CLEAR_LINE + "aos: cleanup ran\n"), JSON.stringify(result.stderr.slice(-80)));
  });

  test("calls after stop are harmless", () => {
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true });`,
        `await p.stop();`,
        `p.phase("image");`,
        `await p.stop();`,
        `console.error("late");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stderr.endsWith("late\n"), JSON.stringify(result.stderr.slice(-40)));
    assertNoFrames(tailAfterClear(result.stderr));
  });

  // Regression: a child that never stops on EOF (e.g. blocked writing to a paused terminal)
  // must not hang stop(), and its pending diagnostics must still print direct (never dropped).
  // The launch stops the spinner before the env file exists, so this bounded wait cannot
  // extend the credentials file lifetime.
  test("stop is bounded when the child ignores EOF and never confirms", () => {
    const fake = writeFake("never-stops.mjs", "setInterval(() => {}, 1000);\n");
    const started = Date.now();
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `p.phase("container");`,
        `console.error("aos: pending warning");`,
        `await p.stop();`,
        `console.error("after-stop");`,
      ].join("\n"),
    );
    assert.ok(Date.now() - started < 10_000, `stop took ${Date.now() - started}ms`);
    assert.equal(result.status, 0, result.stderr);
    // Timeout path: diagnostics are never dropped; they flush direct after the clear.
    assert.equal(occurrences(result.stderr, "aos: pending warning"), 1, result.stderr);
    assert.ok(result.stderr.lastIndexOf(CLEAR_LINE) < result.stderr.indexOf("aos: pending warning"), JSON.stringify(result.stderr.slice(-80)));
    assert.ok(result.stderr.endsWith("after-stop\n"), JSON.stringify(result.stderr.slice(-60)));
  });

  // Regression: a warning sent to a child that dies before confirming must be printed
  // direct, not silently dropped with the pipe write.
  test("a warning pending when the child dies is printed direct exactly once", () => {
    const fake = writeFake("dies.mjs", "setTimeout(() => process.exit(1), 300);\n");
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `p.phase("container");`,
        `console.error("aos: critical warning");`,
        `await new Promise((resolve) => setTimeout(resolve, 700));`,
        `await p.stop();`,
        `console.error("done");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: critical warning"), 1, result.stderr);
    assert.ok(result.stderr.endsWith("done\n"));
  });

  // Unexpected child death: later diagnostics still print (any frame left is cosmetic).
  test("unexpected child death after a frame clears it before later diagnostics", () => {
    const fake = writeFake(
      "crash-after-frame.mjs",
      `import { writeSync } from "node:fs";\ntry { writeSync(2, ${JSON.stringify(CLEAR_LINE + "⠹ aos: starting the container (0s)")}); } catch {}\nprocess.exit(1);\n`,
    );
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `await new Promise((resolve) => setTimeout(resolve, 600));`,
        `console.error("aos: after crash");`,
        `await p.stop();`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /starting the container/);
    assert.equal(occurrences(result.stderr, "aos: after crash"), 1, result.stderr);
    assert.ok(result.stderr.lastIndexOf(CLEAR_LINE) > result.stderr.indexOf("starting the container"), "clear precedes the first post-crash diagnostic");
    assert.ok(result.stderr.lastIndexOf(CLEAR_LINE) < result.stderr.indexOf("aos: after crash"), JSON.stringify(result.stderr));
    assert.ok(result.stderr.endsWith("aos: after crash\n"), JSON.stringify(result.stderr.slice(-60)));
  });

  // Regression: a diagnostic logged while stop() is draining must print after the child's
  // final clear, not joined onto the spinner row.
  test("a warning during a delayed stop prints after the final clear", () => {
    const fake = writeFake(
      "delayed-ack.mjs",
      [
        `import { writeSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `try { writeSync(2, "⠹ aos: starting the container (0s)"); } catch {}`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.includes('"stop"')) return;`,
        `  setTimeout(() => {`,
        `    try { writeSync(2, ${JSON.stringify(CLEAR_LINE)}); } catch {}`,
        `    try { writeSync(3, "stopped\\n"); } catch {}`,
        `    process.exit(0);`,
        `  }, 800);`,
        `});`,
        `setInterval(() => {}, 1000);`,
        ``,
      ].join("\n"),
    );
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `await new Promise((resolve) => setTimeout(resolve, 600));`,
        `const stopping = p.stop();`,
        `await new Promise((resolve) => setTimeout(resolve, 100));`,
        `console.error("aos: heartbeat warning");`,
        `await stopping;`,
        `console.error("aos: after attach");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stderr.includes("(0s)aos: heartbeat warning"), result.stderr);
    const tail = tailAfterClear(result.stderr);
    assert.ok(tail.startsWith("aos: heartbeat warning\naos: after attach\n"), JSON.stringify(tail));
  });

  // Regression: SIGTERM to the whole foreground group (parent + spinner child) clears the
  // frame before the exit-cleanup diagnostic prints.
  test("a process-group SIGTERM clears the frame before cleanup prints", async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { cleanupOnExit } from ${JSON.stringify(exitModule)};`,
          `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
          `const p = startLaunchProgress({ enabled: true });`,
          `p.phase("container");`,
          `cleanupOnExit(() => console.error("aos: cleanup ran"));`,
          `await new Promise((resolve) => setTimeout(resolve, 10_000));`,
        ].join("\n"),
      ],
      { stdio: ["pipe", "pipe", "pipe"], detached: true },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    try {
      await waitFor(() => stderr.includes("aos: starting the container"), 5_000, "spinner frame");
      process.kill(-(child.pid ?? 0), "SIGTERM");
      const code = await Promise.race([
        new Promise<number | null>((resolve) => child.once("close", (closeCode) => resolve(closeCode))),
        sleep(5_000).then(() => {
          throw new Error(`group-killed script did not exit; stderr: ${JSON.stringify(stderr.slice(-200))}`);
        }),
      ]);
      assert.equal(code, 143);
    } finally {
      try {
        process.kill(-(child.pid ?? 0), "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    assert.ok(stderr.endsWith("aos: cleanup ran\n"), JSON.stringify(stderr.slice(-80)));
    assert.ok(stderr.lastIndexOf(CLEAR_LINE) < stderr.indexOf("aos: cleanup ran"), JSON.stringify(stderr.slice(-120)));
    assertNoFrames(tailAfterClear(stderr));
  });

  // Regression: SIGKILL to the parent only; the spinner child gets stdin EOF, clears its
  // line as its last output, and exits (the stderr pipe closing proves the last part).
  test("parent SIGKILL: the child clears on EOF as its last output and exits", async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
          `const p = startLaunchProgress({ enabled: true });`,
          `p.phase("container");`,
          `await new Promise((resolve) => setTimeout(resolve, 10_000));`,
        ].join("\n"),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    await waitFor(() => stderr.includes("aos: starting the container"), 5_000, "spinner frame");
    child.kill("SIGKILL");
    const { signal } = await Promise.race([
      closed,
      sleep(3_000).then(() => {
        throw new Error(`stderr pipe did not close within 3s; stderr tail: ${JSON.stringify(stderr.slice(-120))}`);
      }),
    ]);
    assert.equal(signal, "SIGKILL");
    assert.ok(stderr.endsWith(CLEAR_LINE), JSON.stringify(stderr.slice(-60)));
    assert.equal(tailAfterClear(stderr), "");
  });

  // Regression: exit event can beat unread ack bytes. A child that prints a note, acks it,
  // stops, and exits at once must not have the note replayed by the parent.
  test("exit with unread acknowledgements does not replay a printed note", () => {
    const fake = writeFake(
      "print-ack-stop-exit.mjs",
      [
        `import { writeSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  let msg; try { msg = JSON.parse(line); } catch { return; }`,
        `  if (msg.type === "note") {`,
        `    try { writeSync(2, msg.text); } catch {}`,
        `    try { writeSync(3, "note:" + msg.seq + "\\n"); } catch {}`,
        `  } else if (msg.type === "stop") {`,
        `    try { writeSync(2, ${JSON.stringify(CLEAR_LINE)}); } catch {}`,
        `    try { writeSync(3, "stopped\\n"); } catch {}`,
        `    process.exit(0);`,
        `  }`,
        `});`,
        ``,
      ].join("\n"),
    );
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `console.error("aos: printed warning");`,
        `await p.stop();`,
        `console.error("done");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: printed warning"), 1, result.stderr);
    assert.ok(result.stderr.endsWith("done\n"));
  });

  // Regression: SIGTERM during a delayed stop must not strand the exit-cleanup diagnostic
  // in the pending map behind an ended stdin pipe.
  test("a signal during stop still prints the exit cleanup diagnostic", () => {
    const fake = writeFake(
      "delayed-ack-signal.mjs",
      [
        `import { writeSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `try { writeSync(2, "⠹ aos: starting the container (0s)"); } catch {}`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.includes('"stop"')) return;`,
        `  setTimeout(() => { try { writeSync(3, "stopped\\n"); } catch {} process.exit(0); }, 800);`,
        `});`,
        `setInterval(() => {}, 1000);`,
        ``,
      ].join("\n"),
    );
    const result = runScript(
      [
        `import { cleanupOnExit } from ${JSON.stringify(exitModule)};`,
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `cleanupOnExit(() => { console.error("aos: could not remove the container"); p.flushAfterCleanup(); });`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `const stopping = p.stop();`,
        `await new Promise((resolve) => setTimeout(resolve, 100));`,
        `console.error("aos: pending during drain");`,
        `process.kill(process.pid, "SIGTERM");`,
        `await stopping;`,
      ].join("\n"),
    );
    assert.equal(result.status, 143, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: could not remove the container"), 1, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: pending during drain"), 1, result.stderr);
  });

  // Regression: the exit guard must not write pending notes before resource cleanup.
  // The script replaces stderr.write with a recorder before starting progress (simulating
  // the terminal write call): cleanup must be recorded before any pending-note write,
  // so a paused/blocking terminal write cannot delay cleanup ahead of it.
  test("signal during stop: cleanup runs before pending notes are written", () => {
    const fake = writeFake(
      "delayed-ack-order.mjs",
      [
        `import { writeSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `createInterface({ input: process.stdin }).on("line", (line) => {`,
        `  if (!line.includes('"stop"')) return;`,
        `  setTimeout(() => { try { writeSync(3, "stopped\\n"); } catch {} process.exit(0); }, 800);`,
        `});`,
        `setInterval(() => {}, 1000);`,
        ``,
      ].join("\n"),
    );
    const record = join(fakeDir, "order.log");
    const result = runScript(
      [
        `import { appendFileSync, writeFileSync } from "node:fs";`,
        `import { cleanupOnExit } from ${JSON.stringify(exitModule)};`,
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const record = ${JSON.stringify(record)};`,
        `writeFileSync(record, "");`,
        `process.stderr.write = (chunk, enc, cb) => { appendFileSync(record, "W:" + String(chunk)); const done = typeof enc === "function" ? enc : cb; if (typeof done === "function") done(); return true; };`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `cleanupOnExit(() => { appendFileSync(record, "cleanup\\n"); console.error("aos: cleanup ran"); p.flushAfterCleanup(); });`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `const stopping = p.stop();`,
        `await new Promise((resolve) => setTimeout(resolve, 100));`,
        `console.error("aos: pending during drain");`,
        `process.kill(process.pid, "SIGTERM");`,
        `await stopping;`,
      ].join("\n"),
    );
    assert.equal(result.status, 143, result.stderr);
    const order = readFileSync(record, "utf8");
    assert.ok(order.indexOf("cleanup") < order.indexOf("W:aos: pending during drain"), JSON.stringify(order));
    assert.equal(occurrences(order, "aos: pending during drain"), 1, order);
  });

  // A warning queued ahead of the stop message drains through the child on parent exit.
  test("a queued critical warning drains to the terminal on forced parent exit", () => {
    const fake = writeFake(
      "drain-on-close.mjs",
      [
        `import { writeSync } from "node:fs";`,
        `import { createInterface } from "node:readline";`,
        `const queued = [];`,
        `const rl = createInterface({ input: process.stdin });`,
        `rl.on("line", (line) => {`,
        `  let msg; try { msg = JSON.parse(line); } catch { return; }`,
        `  if (msg.type === "note") queued.push(msg.text);`,
        `});`,
        `rl.on("close", () => {`,
        `  try { writeSync(2, queued.join("")); } catch {}`,
        `  process.exit(0);`,
        `});`,
        `setInterval(() => {}, 1000);`,
        ``,
      ].join("\n"),
    );
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `console.error("aos: critical queued warning");`,
        `process.kill(process.pid, "SIGTERM");`,
        `setTimeout(() => {}, 10_000);`,
      ].join("\n"),
    );
    assert.equal(result.signal, "SIGTERM", result.stderr);
    assert.equal(occurrences(result.stderr, "aos: critical queued warning"), 1, result.stderr);
  });

  // Renderer stalls after drawing and never confirms: stop stays bounded, clears the stale
  // frame, and flushes the pending heartbeat warning on its own row (never dropped).
  test("a renderer stalled after drawing times out without joined fallback output", () => {
    const fake = writeFake(
      "stalls-after-frame.mjs",
      `import { writeSync } from "node:fs";\ntry { writeSync(2, "⠹ aos: starting the container (0s)"); } catch {}\nsetInterval(() => {}, 1000);\n`,
    );
    const started = Date.now();
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true, spinnerPath: ${JSON.stringify(fake)} });`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `const stopping = p.stop();`,
        `await new Promise((resolve) => setTimeout(resolve, 100));`,
        `console.error("aos: heartbeat warning");`,
        `await stopping;`,
        `console.error("after-stop");`,
      ].join("\n"),
    );
    assert.ok(Date.now() - started < 10_000, `stop took ${Date.now() - started}ms`);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stderr.includes("(0s)aos: heartbeat warning"), result.stderr);
    assert.equal(occurrences(result.stderr, "aos: heartbeat warning"), 1, result.stderr);
    assert.ok(tailAfterClear(result.stderr).startsWith("aos: heartbeat warning\nafter-stop\n"), JSON.stringify(tailAfterClear(result.stderr)));
    assert.ok(result.stderr.endsWith("after-stop\n"), JSON.stringify(result.stderr.slice(-60)));
  });

  // Suspend/resume ordering: the line clears before interactive output, nothing draws
  // while the step runs, and the spinner resumes in the same phase afterwards.
  test("runInteractive quiets the spinner during the step and resumes after", () => {
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true });`,
        `p.phase("container");`,
        `await new Promise((resolve) => setTimeout(resolve, 600));`,
        `await p.runInteractive(async () => {`,
        `  console.error("aos: prompt line");`,
        `  await new Promise((resolve) => setTimeout(resolve, 450));`,
        `  console.error("aos: answer handled");`,
        `});`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `await p.stop();`,
        `console.error("done");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: prompt line\n"), 1, result.stderr);
    const promptAt = result.stderr.indexOf("aos: prompt line");
    assert.ok(result.stderr.slice(0, promptAt).endsWith(CLEAR_LINE), "line cleared immediately before prompt output");
    const duringStep = result.stderr.slice(promptAt, result.stderr.indexOf("aos: answer handled"));
    assert.ok(!duringStep.includes("starting the container"), `no frame drawn during step: ${JSON.stringify(duringStep)}`);
    assert.ok(result.stderr.lastIndexOf("aos: starting the container") > result.stderr.indexOf("aos: answer handled"), "spinner resumes in same phase after step");
    assert.ok(result.stderr.endsWith(CLEAR_LINE + "done\n"), JSON.stringify(result.stderr.slice(-60)));
  });

  // say() resolves only after the child confirms the warning was printed.
  test("say() prints through the spinner and spinner resumes after it", () => {
    const result = runScript(
      [
        `import { startLaunchProgress } from ${JSON.stringify(progressModule)};`,
        `const p = startLaunchProgress({ enabled: true });`,
        `p.phase("container");`,
        `await new Promise((resolve) => setTimeout(resolve, 400));`,
        `await p.say("aos: here warning");`,
        `await new Promise((resolve) => setTimeout(resolve, 300));`,
        `await p.stop();`,
        `console.error("done");`,
      ].join("\n"),
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(occurrences(result.stderr, "aos: here warning\n"), 1, result.stderr);
    assert.ok(result.stderr.lastIndexOf(CLEAR_LINE) > result.stderr.indexOf("aos: here warning"), "spinner resumes after the warning");
    assert.ok(result.stderr.endsWith(CLEAR_LINE + "done\n"), JSON.stringify(result.stderr.slice(-60)));
  });
});
