import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const LAUNCH_PHASES = ["checks", "image", "state", "worktree", "heartbeat", "github", "mounts", "container", "git", "launch"] as const;
export type LaunchPhase = (typeof LAUNCH_PHASES)[number];

export type ProgressMessage =
  | { readonly type: "phase"; readonly phase: LaunchPhase }
  | { readonly type: "note"; readonly stream: "stdout" | "stderr"; readonly text: string };

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
export const FRAME_INTERVAL_MS = 100;
export const MESSAGE_INTERVAL_MS = 3_000;
/** The child draws nothing until this delay ends, so a launch that fails at once shows no flash. */
export const START_DELAY_MS = 250;
/** Time `stop()` waits for the child to clear its line and exit before it kills the child. */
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
  if (
    record.type === "note" &&
    (record.stream === "stdout" || record.stream === "stderr") &&
    typeof record.text === "string"
  ) {
    return { type: "note", stream: record.stream, text: record.text };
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
   * Restores direct terminal output, lets the child clear its line, and waits for it to exit.
   * Idempotent (later calls return the first call's promise). Never rejects.
   */
  stop(): Promise<void>;
}

export interface LaunchProgressOptions {
  /** Overrides the TTY check; tests set it to true with piped streams. */
  readonly enabled?: boolean;
  /** The host environment, for the TERM check. Default: process.env. */
  readonly env?: NodeJS.ProcessEnv;
}

const SPINNER_MODULE =
  [new URL("./launchSpinner.ts", import.meta.url), new URL("./launchSpinner.js", import.meta.url)]
    .map((url) => fileURLToPath(url))
    .find((path) => existsSync(path)) ?? fileURLToPath(new URL("./launchSpinner.js", import.meta.url));

const NOOP_PROGRESS: LaunchProgress = {
  phase() {},
  stop: () => Promise.resolve(),
};

export function startLaunchProgress(options: LaunchProgressOptions = {}): LaunchProgress {
  const enabled = options.enabled ?? progressEnabled(process.stdout, process.stderr, options.env ?? process.env);
  if (!enabled) return NOOP_PROGRESS;
  try {
    const child = spawn(process.execPath, [SPINNER_MODULE], { stdio: ["pipe", "inherit", "inherit"], env: {} });
    let alive = true;
    const exited = new Promise<void>((resolve) => {
      const done = (): void => {
        alive = false;
        resolve();
      };
      child.once("exit", done);
      child.once("error", done);
    });
    child.stdin?.on("error", () => {
      alive = false;
    });

    const exitedWithin = (ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        void exited.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const send = (message: ProgressMessage): boolean => {
      if (!alive || child.stdin === null || child.stdin.writableEnded) return false;
      try {
        child.stdin.write(JSON.stringify(message) + "\n");
        return true;
      } catch {
        return false;
      }
    };

    const originalStdoutWrite = process.stdout.write;
    const originalStderrWrite = process.stderr.write;
    type Write = typeof process.stderr.write;
    const redirect = (stream: "stdout" | "stderr", original: Write): Write =>
      ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown): boolean => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        if (!send({ type: "note", stream, text })) {
          return Reflect.apply(original, process[stream], [chunk, encodingOrCallback, callback]) as boolean;
        }
        const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
        if (typeof done === "function") process.nextTick(done as () => void);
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

    const killAndClear = (): void => {
      try {
        restore();
        if (alive) {
          child.kill("SIGKILL");
          // shortcut: SIGKILL is queued, not awaited; a frame write already in flight can land after this clear. Upgrade only if users see leftovers.
          Reflect.apply(originalStderrWrite, process.stderr, [CLEAR_LINE]);
        }
      } catch {
        // Must never throw: a throwing exit listener would skip the launch cleanup registered after it.
      }
    };
    process.once("exit", killAndClear);

    let stopping: Promise<void> | undefined;
    return {
      phase(phase: LaunchPhase): void {
        send({ type: "phase", phase });
      },
      stop: () =>
        (stopping ??= (async () => {
          restore();
          try {
            child.stdin?.end();
          } catch {
            /* the child also ends on its own when aos exits */
          }
          if (!(await exitedWithin(STOP_TIMEOUT_MS))) {
            try {
              child.kill("SIGKILL");
            } catch {
              /* already gone */
            }
            await exitedWithin(1_000);
            try {
              process.stderr.write(CLEAR_LINE);
            } catch {
              /* best effort */
            }
          }
          process.off("exit", killAndClear);
        })()),
    };
  } catch {
    return NOOP_PROGRESS;
  }
}
