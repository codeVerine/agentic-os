import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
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

  test("parseProgressMessage accepts valid messages and rejects invalid ones", () => {
    assert.deepEqual(parseProgressMessage('{"type":"phase","phase":"container"}'), { type: "phase", phase: "container" });
    assert.deepEqual(parseProgressMessage('{"type":"note","stream":"stderr","text":"aos: hello\\n"}'), {
      type: "note",
      stream: "stderr",
      text: "aos: hello\n",
    });
    for (const line of [
      "not json",
      "null",
      "[]",
      '{"type":"phase","phase":"nope"}',
      '{"type":"note","stream":"fd3","text":"x"}',
      '{"type":"note","stream":"stderr","text":5}',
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

  test("ignores SIGINT and exits on stdin EOF", async () => {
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
          // process.exit, not exitCode: a ref'd spinner child keeps a natural exit alive, and real aos always stops the spinner first.
          `process.exit(3);`,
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
});
