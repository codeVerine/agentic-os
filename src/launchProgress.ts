import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export const LAUNCH_PHASES = ["checks", "image", "state", "worktree", "heartbeat", "github", "mounts", "container", "git", "launch"] as const;
export type LaunchPhase = (typeof LAUNCH_PHASES)[number];

export type ProgressMessage =
  | { readonly type: "phase"; readonly phase: LaunchPhase }
  | { readonly type: "note"; readonly stream: "stdout" | "stderr"; readonly text: string; readonly seq?: number }
  | { readonly type: "suspend" }
  | { readonly type: "resume" }
  | { readonly type: "stop" };

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const FRAME_INTERVAL_MS = 100;
export const MESSAGE_INTERVAL_MS = 3_000;
/** The child draws nothing until this delay ends, so a launch that fails at once shows no flash. */
export const START_DELAY_MS = 250;
/** Time `stop()` waits for the child to confirm its final clear before it kills the child. */
export const STOP_TIMEOUT_MS = 2_000;
/** Carriage return plus "erase entire line". */
export const CLEAR_LINE = "\r\x1b[2K";

export const PHASE_MESSAGES: Readonly<Record<LaunchPhase, readonly string[]>> = {
  checks: ["checking the project", "reading the aos settings"],
  image: ["checking the aos-dev image", "connecting to Docker"],
  state: ["loading agent state", "applying the agent defaults"],
  worktree: ["preparing the worktree", "leasing a worktree from the treehouse pool", "setting up the private git directory"],
  heartbeat: ["starting the liveness heartbeat"],
  github: ["preparing GitHub access", "checking the GitHub repository pin"],
  mounts: ["mounting the workspace", "preparing the shared caches"],
  container: ["starting the container", "applying the container hardening", "waiting for Docker"],
  git: ["setting up git in the container"],
  launch: ["launching the agent", "writing the session environment"],
};

export interface SpinnerState {
  readonly phase: LaunchPhase;
  readonly startedAt: number;
  readonly phaseStartedAt: number;
  readonly now: number;
  readonly frame: number;
  readonly columns: number;
}

/** The status line text, with no control characters. */
export function spinnerLine(state: SpinnerState): string {
  const messages = PHASE_MESSAGES[state.phase];
  const message = messages[Math.floor((state.now - state.phaseStartedAt) / MESSAGE_INTERVAL_MS) % messages.length];
  const seconds = Math.floor((state.now - state.startedAt) / 1000);
  const frame = SPINNER_FRAMES[state.frame % SPINNER_FRAMES.length];
  const line = `${frame} aos: ${message} (${seconds}s)`;
  const max = Math.max(0, state.columns - 1);
  return Array.from(line).length > max ? Array.from(line).slice(0, max).join("") : line;
}

/** The message for a raw stdin line, or undefined when the line is not a valid ProgressMessage. */
export function parseProgressMessage(line: string): ProgressMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.type === "phase" && typeof record.phase === "string" && (LAUNCH_PHASES as readonly string[]).includes(record.phase)) {
    return { type: "phase", phase: record.phase as LaunchPhase };
  }
  if (record.type === "stop") return { type: "stop" };
  if (record.type === "suspend") return { type: "suspend" };
  if (record.type === "resume") return { type: "resume" };
  if (
    record.type === "note" &&
    (record.stream === "stdout" || record.stream === "stderr") &&
    typeof record.text === "string" &&
    (record.seq === undefined || (typeof record.seq === "number" && Number.isInteger(record.seq) && record.seq >= 0))
  ) {
    return record.seq === undefined
      ? { type: "note", stream: record.stream, text: record.text }
      : { type: "note", stream: record.stream, text: record.text, seq: record.seq };
  }
  return undefined;
}

/** True only when both streams are terminals and the terminal can erase a line. */
export function progressEnabled(
  stdout: { readonly isTTY?: boolean },
  stderr: { readonly isTTY?: boolean },
  env: NodeJS.ProcessEnv,
): boolean {
  return stdout.isTTY === true && stderr.isTTY === true && env.TERM !== "dumb";
}

export interface LaunchProgress {
  /** Moves the status line to `phase`. Never throws. A no-op once stopped. */
  phase(phase: LaunchPhase): void;
  /**
   * Prints a diagnostic to stderr and resolves only after the child confirms printing it
   * (or it was written direct after a bounded wait). For warnings that must not be lost.
   */
  say(text: string): Promise<void>;
  /**
   * After exit-time resource cleanup has run, flush notes buffered during a draining
   * stop. A no-op unless the exit guard already restored direct output. Cleanup code
   * calls this last; the exit guard itself never writes to the terminal.
   */
  flushAfterCleanup(): void;
  /**
   * Runs an interactive step (a prompt, its output, user typing) with the spinner fully
   * quiet: rendering stops and the line clears first, output during the step goes direct,
   * and the spinner resumes in the same phase afterwards. Bounded if the child stalls.
   */
  runInteractive<T>(step: () => Promise<T>): Promise<T>;
  /**
   * Lets the child clear its line and confirm it will write nothing more, restores direct
   * terminal output, then prints anything buffered during the drain. Idempotent (later calls
   * return the first call's promise). Never rejects, and never waits without a bound.
   */
  stop(): Promise<void>;
}

export interface LaunchProgressOptions {
  /** Overrides the TTY check; tests set it to true with piped streams. */
  readonly enabled?: boolean;
  /** The host environment, for the TERM check. Default: process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Overrides the spinner child module; tests use fake children that misbehave on purpose. */
  readonly spinnerPath?: string;
}

const SPINNER_MODULE =
  [new URL("./launchSpinner.ts", import.meta.url), new URL("./launchSpinner.js", import.meta.url)]
    .map((url) => fileURLToPath(url))
    .find((path) => existsSync(path)) ?? fileURLToPath(new URL("./launchSpinner.js", import.meta.url));

const NOOP_PROGRESS: LaunchProgress = {
  phase() {},
  say: (text) => {
    process.stderr.write(text.endsWith("\n") ? text : text + "\n");
    return Promise.resolve();
  },
  flushAfterCleanup() {},
  runInteractive: async (step) => step(),
  stop: () => Promise.resolve(),
};

type Write = typeof process.stderr.write;

interface PendingNote {
  readonly seq: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  readonly done?: () => void;
}

export function startLaunchProgress(options: LaunchProgressOptions = {}): LaunchProgress {
  const enabled =
    options.enabled ?? progressEnabled(process.stdout, process.stderr, options.env ?? process.env);
  if (!enabled) return NOOP_PROGRESS;
  try {
    // fd 3 is the child's confirmation channel: one "note:<seq>" per printed diagnostic and a
    // final "stopped" once the child has cleared its line and latched rendering off. The child
    // inherits stdout/stderr; only confirmations come back through fd 3.
    const child = spawn(process.execPath, [options.spinnerPath ?? SPINNER_MODULE], {
      stdio: ["pipe", "inherit", "inherit", "pipe"],
      env: {},
    });
    // The child must never keep an idle parent alive (finding: natural exit without stop()).
    // Explicit shutdown is still bounded by timers in stop(), which do keep the loop alive.
    child.unref();
    const unrefStream = (stream: unknown): void => {
      (stream as { unref?: () => void } | null)?.unref?.();
    };
    unrefStream(child.stdin);
    const ackStream = child.stdio[3];
    unrefStream(ackStream);

    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    const originalFor = (stream: "stdout" | "stderr"): Write => (stream === "stdout" ? originalStdoutWrite : originalStderrWrite);

    let alive = true;
    let ackReceived = false;
    let draining = false;
    let suspended = false;
    let suspending = false;
    let resolveSuspended: () => void = () => {};
    let resolveAck: () => void = () => {};
    const ackPromise = new Promise<void>((resolve) => {
      resolveAck = resolve;
    });
    // Process exit and status-channel closure are different events: Node can deliver `exit`
    // before the last fd-3 bytes reach the data handler. `exited` waits for both (bounded),
    // so ackReceived is accurate before anything is replayed or classified.
    const rawExited = new Promise<void>((resolve) => {
      const done = (): void => {
        alive = false;
        // Enter buffering at first observation of renderer exit, before the ack drain
        // finishes: a diagnostic in that interval must not print direct on the stale row.
        if (!ackReceived) draining = true;
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);
    });
    const statusClosed = new Promise<void>((resolve) => {
      if (!ackStream) {
        resolve();
        return;
      }
      ackStream.once("end", resolve);
      ackStream.once("close", resolve);
    });
    const exited = (async () => {
      await rawExited;
      // Bounded wait for the status channel to drain; unref'd and cancelled on closure so a
      // fast CLI failure never leaves a stray one-second timer holding the prompt.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000);
        timer.unref();
        void statusClosed.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      onChildGone();
    })();
    child.stdin?.on("error", () => {
      alive = false;
    });

    const pending = new Map<number, PendingNote>();
    let noteSeq = 0;

    // Write one pending note direct and settle its writer. Diagnostics are never dropped
    // on failure paths: unconfirmed text is always flushed through here.
    const flushNote = (seq: number): void => {
      const note = pending.get(seq);
      if (!note) return;
      pending.delete(seq);
      try {
        Reflect.apply(originalFor(note.stream), process[note.stream], [note.text]);
      } catch {
        // Best effort: the terminal may be gone; the launch must not fail or hang here.
      }
      if (note.done) process.nextTick(note.done);
    };

    const flushPending = (): void => {
      for (const note of [...pending.values()]) flushNote(note.seq);
    };

    // Unexpected child death: keep output buffered (draining) instead of restoring direct
    // writes onto the stale frame row. stop() owns the handoff: clear, then flush in order.
    function onChildGone(): void {
      if (ackReceived) {
        flushPending();
        return;
      }
      if (draining) return;
      draining = true;
    }

    if (ackStream) {
      let buffer = "";
      ackStream.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "stopped") {
            ackReceived = true;
            resolveAck();
          } else if (line === "suspended") {
            resolveSuspended();
          } else if (line.startsWith("note:")) {
            const seq = Number(line.slice("note:".length));
            const note = pending.get(seq);
            if (note) {
              pending.delete(seq);
              if (note.done) queueMicrotask(note.done);
            }
          }
        }
      });
    }

    const exitedWithin = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        void exited.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const waitAck = (ms: number): Promise<"ack" | "exited" | "timeout"> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), ms);
        void ackPromise.then(() => {
          clearTimeout(timer);
          resolve("ack");
        });
        void exited.then(() => {
          clearTimeout(timer);
          resolve("exited");
        });
      });

    const send = (message: ProgressMessage, onError?: () => void): boolean => {
      if (!alive || child.stdin === null || child.stdin.writableEnded) return false;
      try {
        child.stdin.write(JSON.stringify(message) + "\n", (error) => {
          if (error) onError?.();
        });
        return true;
      } catch {
        onError?.();
        return false;
      }
    };

    const redirect = (stream: "stdout" | "stderr", original: Write): Write =>
      ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown): boolean => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        const done =
          typeof encodingOrCallback === "function"
            ? (encodingOrCallback as () => void)
            : typeof callback === "function"
              ? (callback as () => void)
              : undefined;
        const direct = (): boolean =>
          Reflect.apply(original, process[stream], [chunk, encodingOrCallback, callback]) as boolean;
        // While suspended for an interactive step, output goes direct (spinner is quiet).
        if (suspended && !suspending) return direct();
        // Once stopping, the child will not print again: buffer in order and print direct
        // after its final clear (stop() flushes). The write callback fires now; the text is
        // held in pending, not lost.
        if (draining || ackReceived || suspending) {
          const seq = ++noteSeq;
          pending.set(seq, { seq, stream, text });
          if (done) process.nextTick(done);
          return true;
        }
        if (!alive) return direct();
        const seq = ++noteSeq;
        pending.set(seq, { seq, stream, text, done });
        // A pipe write is not delivery: the child confirms each note on fd 3 after printing.
        // Until then the note stays pending and is printed direct if the child fails.
        const delivered = send({ type: "note", stream, text, seq }, () => flushNote(seq));
        if (!delivered) {
          pending.delete(seq);
          return direct();
        }
        return true;
      }) as Write;
    process.stdout.write = redirect("stdout", originalStdoutWrite);
    process.stderr.write = redirect("stderr", originalStderrWrite);

    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      process.stdout.write = originalStdoutWrite;
      process.stderr.write = originalStderrWrite;
    };

    // Runs before any later exit listener (registered in startLaunchProgress, before
    // cleanupOnExit). This guard never writes to the terminal: a write here could block
    // on a paused terminal ahead of resource cleanup.
    // - Stop already draining (or child dead and buffering): restore direct output so
    //   cleanup diagnostics print, and preserve pending notes in the map. The launch
    //   cleanup callback flushes them via flushAfterCleanup() after resources are done.
    // - Otherwise keep output redirected so later exit diagnostics reach the child in
    //   order, and tell the child to stop (it clears, drains queued notes, and exits at
    //   stdin EOF when this process dies).
    let guardRestored = false;
    const guardOnExit = (): void => {
      try {
        if (ackReceived) return;
        if (!alive || draining) {
          guardRestored = true;
          restore();
          return;
        }
        send({ type: "stop" });
      } catch {
        // Must never throw: a throwing exit listener would skip the launch cleanup registered after it.
      }
    };
    process.once("exit", guardOnExit);

    const suspendLocal = async (): Promise<void> => {
      if (ackReceived || suspended || suspending) return;
      suspending = true;
      const suspendedAck = new Promise<void>((resolve) => {
        resolveSuspended = resolve;
      });
      send({ type: "suspend" });
      const outcome = await new Promise<"ack" | "exited" | "timeout">((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), STOP_TIMEOUT_MS);
        void suspendedAck.then(() => {
          clearTimeout(timer);
          resolve("ack");
        });
        void exited.then(() => {
          clearTimeout(timer);
          resolve("exited");
        });
      });
      suspending = false;
      suspended = true;
      if (outcome === "ack") flushPending();
      else if (outcome === "timeout") {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    const resumeLocal = (): void => {
      if (!suspended && !suspending) return;
      suspended = false;
      suspending = false;
      if (ackReceived) return;
      if (!alive) {
        restore();
        flushPending();
        return;
      }
      send({ type: "resume" });
    };

    let stopping: Promise<void> | undefined;
    return {
      phase(phase: LaunchPhase): void {
        if (!draining) send({ type: "phase", phase });
      },
      say: (text) =>
        new Promise<void>((resolve) => {
          const line = text.endsWith("\n") ? text : text + "\n";
          if (!alive || draining || ackReceived) {
            try {
              Reflect.apply(originalStderrWrite, process.stderr, [line]);
            } catch {
              // Best effort.
            }
            resolve();
            return;
          }
          const seq = ++noteSeq;
          pending.set(seq, { seq, stream: "stderr", text: line, done: resolve });
          setTimeout(() => flushNote(seq), STOP_TIMEOUT_MS);
          if (!send({ type: "note", stream: "stderr", text: line, seq }, () => flushNote(seq))) flushNote(seq);
        }),
      async runInteractive<T>(step: () => Promise<T>): Promise<T> {
        await suspendLocal();
        try {
          return await step();
        } finally {
          resumeLocal();
        }
      },
      flushAfterCleanup(): void {
        if (!guardRestored) return;
        restore();
        flushPending();
      },
      stop: () =>
        (stopping ??= (async () => {
          // Buffer new diagnostics instead of restoring first: output printed in the gap
          // would land on the spinner row and the child's later clear would erase the
          // wrong row. Buffered notes flush after the child's confirmed clear.
          draining = true;
          send({ type: "stop" });
          try {
            child.stdin?.end();
          } catch {
            /* the child also ends on its own when aos exits */
          }
          const outcome = await waitAck(STOP_TIMEOUT_MS);
          if (outcome === "ack") {
            // The child has cleared its line and latched rendering off, so it cannot write
            // again. Restore and flush; reap it briefly without blocking the handoff.
            restore();
            flushPending();
            if (!(await exitedWithin(1_000))) {
              try {
                child.kill("SIGKILL");
              } catch {
                /* already gone */
              }
            }
          } else if (outcome === "exited") {
            // Child died without confirming its clear: clear any stale frame once, then
            // flush pending diagnostics beneath it, in order. This path runs only after
            // resource cleanup (launch.ts finally) or before attach, never in an exit hook.
            restore();
            try {
              Reflect.apply(originalStderrWrite, process.stderr, [CLEAR_LINE]);
            } catch {
              // Best effort.
            }
            flushPending();
          } else {
            // Timeout: kill the child and wait (bounded) for confirmed exit as proof it
            // cannot write again. Then clear any stale frame and flush every pending
            // diagnostic direct: setup diagnostics are never dropped. This branch is
            // reached only before attach or after launch cleanup has already run.
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
            await exitedWithin(1_000);
            restore();
            try {
              Reflect.apply(originalStderrWrite, process.stderr, [CLEAR_LINE]);
            } catch {
              // Best effort.
            }
            flushPending();
          }
          process.off("exit", guardOnExit);
        })()),
    };
  } catch {
    return NOOP_PROGRESS;
  }
}
