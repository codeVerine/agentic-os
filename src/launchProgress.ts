import { spawnSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

export const LAUNCH_PHASES = ["checks", "image", "state", "worktree", "heartbeat", "github", "mounts", "container", "git", "launch"] as const;
export type LaunchPhase = (typeof LAUNCH_PHASES)[number];

export type ProgressMessage =
  | { readonly type: "phase"; readonly phase: LaunchPhase }
  | { readonly type: "note"; readonly stream: "stdout" | "stderr"; readonly text: string; readonly seq?: number }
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

/**
 * Erase sequence for a frame drawn `previousLength` code points wide on a terminal now
 * `columns` wide. A resize can rewrap the old frame onto several rows, and one erase-line
 * only clears the row the cursor is on, so walk up erasing each row of the old frame.
 */
export function frameClearSequence(previousLength: number, columns: number): string {
  const width = Math.max(1, columns);
  const rows = previousLength <= 0 ? 1 : Math.ceil(previousLength / width);
  if (rows <= 1) return CLEAR_LINE;
  return CLEAR_LINE + "\x1b[1A\r\x1b[2K".repeat(rows - 1);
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

/** Parses `ps -o tpgid=,pgid=,tty=` output for one pid; undefined when it is not that shape. */
export function parsePsForeground(
  output: string,
): { readonly tpgid: number; readonly pgid: number; readonly tty: string } | undefined {
  const parts = output.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 3) return undefined;
  const tpgid = Number(parts[0]);
  const pgid = Number(parts[1]);
  const tty = parts[2];
  return tty !== undefined && Number.isInteger(tpgid) && Number.isInteger(pgid) ? { tpgid, pgid, tty } : undefined;
}

/**
 * True only when the process group is the foreground group of the controlling terminal named
 * `tty` and both outputs are that terminal. `?` (no controlling terminal) never qualifies.
 */
export function foregroundOwned(
  pids: { readonly tpgid: number; readonly pgid: number; readonly tty: string },
  stdoutTty: string | undefined,
  stderrTty: string | undefined,
): boolean {
  return (
    pids.tpgid > 0 &&
    pids.tpgid === pids.pgid &&
    pids.tty !== "?" &&
    stdoutTty === pids.tty &&
    stderrTty === pids.tty
  );
}

/**
 * The system ps by absolute path only. The CLI keeps the caller's PATH, which a project
 * directory can head, and this probe runs on the host before launch validation; a bare `ps`
 * must never be selected from that PATH. Undefined means: no probe, no spinner.
 */
export function findTrustedPs(): string | undefined {
  return ["/bin/ps", "/usr/bin/ps"].find((path) => existsSync(path));
}

const outputTtyName = (fd: number): string | undefined => {
  try {
    return basename(realpathSync(`/dev/fd/${fd}`));
  } catch {
    return undefined;
  }
};

/**
 * True only when this process runs in the foreground process group of its controlling
 * terminal and stdout and stderr are that same terminal. A background launch, or outputs
 * redirected to another terminal, must not erase rows in a terminal the launch does not own.
 * Fails closed: any doubt (no trusted ps, unparseable output, unknown tty) means no spinner
 * and unchanged output.
 */
export function ownsForegroundTerminal(): boolean {
  try {
    const ps = findTrustedPs();
    if (!ps) return false;
    const result = spawnSync(ps, ["-o", "tpgid=,pgid=,tty=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2_000 });
    if (result.status !== 0 || typeof result.stdout !== "string") return false;
    const pids = parsePsForeground(result.stdout);
    return pids !== undefined && foregroundOwned(pids, outputTtyName(1), outputTtyName(2));
  } catch {
    return false;
  }
}

export interface LaunchProgress {
  /** Moves the status line to `phase`. Never throws. A no-op once stopped. */
  phase(phase: LaunchPhase): void;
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
    options.enabled ?? (progressEnabled(process.stdout, process.stderr, options.env ?? process.env) && ownsForegroundTerminal());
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
    let parentCleared = false;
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
      await Promise.race([statusClosed, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      onChildGone();
    })();
    child.stdin?.on("error", () => {
      alive = false;
    });

    const pending = new Map<number, PendingNote>();
    let noteSeq = 0;

    // Drop pending notes without writing: used on the stop timeout path, where the child is
    // presumed blocked on the terminal and any write of ours could block the same way.
    const dropPending = (): void => {
      for (const note of pending.values()) {
        if (note.done) process.nextTick(note.done);
      }
      pending.clear();
    };

    const flushPending = (): void => {
      for (const note of [...pending.values()]) {
        pending.delete(note.seq);
        try {
          Reflect.apply(originalFor(note.stream), process[note.stream], [note.text]);
        } catch {
          // Best effort: the terminal may be gone; the launch must not fail or hang here.
        }
        if (note.done) process.nextTick(note.done);
      }
    };

    // Unexpected child death is not a confirmed clear: the child may have left a frame on the
    // row. Clear it once here (this runs as an event, never in an exit listener), then print
    // anything the child never confirmed. During stop() the stop path owns this instead.
    function onChildGone(): void {
      if (ackReceived || draining) {
        if (ackReceived) flushPending();
        return;
      }
      restore();
      if (!parentCleared) {
        parentCleared = true;
        try {
          Reflect.apply(originalStderrWrite, process.stderr, [CLEAR_LINE]);
        } catch {
          // Best effort only.
        }
      }
      flushPending();
    };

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
        // Once stopping, the child will not print again: buffer in order and print direct
        // after its final clear (stop() flushes). The write callback fires now; the text is
        // held in pending, not lost.
        if (draining || ackReceived) {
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
        const delivered = send({ type: "note", stream, text, seq }, () => {
          const note = pending.get(seq);
          if (!note) return;
          pending.delete(seq);
          try {
            Reflect.apply(originalFor(stream), process[stream], [text]);
          } catch {
            // Best effort.
          }
          if (note.done) process.nextTick(note.done);
        });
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
    // cleanupOnExit). Two cases:
    // - Stop already draining: stdin is ended and no stop continuation will run after
    //   process.exit(), so buffered notes would be stranded in the pending map. Restore
    //   direct output and flush them now so exit cleanup diagnostics print.
    // - Otherwise keep output redirected so later exit diagnostics reach the child in
    //   order, and tell the child to stop (it clears, drains queued notes, and exits at
    //   stdin EOF when this process dies). The child writes the clear itself, so no
    //   terminal write of ours can block the cleanup listeners registered after this one;
    //   the draining flush above is the deliberate exception, for notes that have no
    //   other path to the terminal.
    const guardOnExit = (): void => {
      try {
        if (ackReceived) return;
        if (!alive || draining) {
          restore();
          flushPending();
          return;
        }
        send({ type: "stop" });
      } catch {
        // Must never throw: a throwing exit listener would skip the launch cleanup registered after it.
      }
    };
    process.once("exit", guardOnExit);

    let stopping: Promise<void> | undefined;
    return {
      phase(phase: LaunchPhase): void {
        if (!draining) send({ type: "phase", phase });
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
            // Child died without confirming: not a confirmed clear, so clear once here
            // (a normal awaited path, never an exit listener), then flush.
            restore();
            if (!parentCleared) {
              parentCleared = true;
              try {
                Reflect.apply(originalStderrWrite, process.stderr, [CLEAR_LINE]);
              } catch {
                /* best effort */
              }
            }
            flushPending();
          } else {
            // Timeout: the child may be blocked writing to a paused terminal. Kill it,
            // wait (bounded) for confirmed exit as proof it cannot write again, and make
            // no terminal write of our own: replaying pending diagnostics here could
            // block on the same paused terminal and stall the cleanup that follows.
            // Those buffered diagnostics are dropped on this path only; the launch
            // cleanup in launch.ts's finally block runs before stop() is awaited there.
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
            await exitedWithin(1_000);
            restore();
            dropPending();
          }
          process.off("exit", guardOnExit);
        })()),
    };
  } catch {
    return NOOP_PROGRESS;
  }
}
