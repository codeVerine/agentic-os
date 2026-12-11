import { spawnSync } from "node:child_process";
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import {
  CLEAR_LINE,
  findTrustedPs,
  FRAME_INTERVAL_MS,
  type LaunchPhase,
  parseProgressMessage,
  SPINNER_FRAMES,
  spinnerLine,
  START_DELAY_MS,
} from "./launchProgress.ts";

/**
 * Launch spinner for the `aos` process, run as a child: `node launchSpinner.js`.
 * A separate process so synchronous Docker, git and treehouse calls in the parent (which block
 * its event loop) cannot stall the status line. It is the only renderer: the parent sends JSON
 * lines on stdin (phase, note, stop) and this child prints notes and draws the spinner on the
 * inherited stdout/stderr. Confirmations return on fd 3: "note:<seq>" after a note is printed
 * and a final "stopped" after the line is cleared and rendering is latched off, which is how
 * the parent knows this child can never write again. The parent ending stdin (its exit, for
 * any reason including SIGKILL) drains queued notes, clears the line, and ends the child.
 * SIGINT/SIGHUP/SIGTERM stop the frame timer at once; queued notes still drain and the line
 * is cleared at stdin EOF, so a signal to the whole foreground group clears before the shell
 * reclaims the terminal. All terminal writes are synchronous so ordering against the
 * confirmations above is exact.
 */
const startedAt = Date.now();
let phase: LaunchPhase = "checks";
let phaseStartedAt = startedAt;
let frame = 0;
let visible = false;
let drawn = false;
let stopping = false;
let stopped = false;
let muted = false;

const writeAll = (fd: number, text: string): void => {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset);
  }
};

const writeTerminal = (stream: "stdout" | "stderr", text: string): void => {
  try {
    writeAll(stream === "stdout" ? 1 : 2, text);
  } catch {
    // A closed terminal (EIO) or broken pipe: nothing more can be shown.
    process.exit(0);
  }
};

const ack = (line: string): void => {
  try {
    writeAll(3, line + "\n");
  } catch {
    // No fd 3 (spawned directly in tests) or the parent is gone; confirmations are best effort.
  }
};

const columns = (): number => process.stderr.columns ?? 80;

function clearFrame(): void {
  if (!drawn) return;
  // Single-row erase only, deliberately: predicting how many rows a resize rewrapped the
  // frame onto can erase a row of real output on a non-reflowing terminal. A fragment may
  // survive on a reflowing terminal; losing other content must not.
  writeTerminal("stderr", CLEAR_LINE);
  drawn = false;
}

/**
 * True when this child's process group is still the foreground group of its terminal,
 * checked with the trusted ps at the moment it matters (parent loss, SIGCONT). Any doubt
 * (no ps, unparseable, not a TTY parent process) is treated as not foreground by callers
 * that gate a clear on it.
 */
function stillForeground(): boolean {
  try {
    const ps = findTrustedPs();
    if (!ps) return false;
    const result = spawnSync(ps, ["-o", "tpgid=,pgid=", "-p", String(process.pid)], { encoding: "utf8", timeout: 2_000 });
    if (result.status !== 0 || typeof result.stdout !== "string") return false;
    const parts = result.stdout.trim().split(/\s+/);
    const tpgid = Number(parts[0]);
    const pgid = Number(parts[1]);
    return Number.isInteger(tpgid) && tpgid > 0 && tpgid === pgid;
  } catch {
    return false;
  }
}

/**
 * Final shutdown latch: clear the frame once, stop rendering, confirm on fd 3. Idempotent.
 * On the EOF path (parent gone) with a real TTY, clear only if this group is still the
 * foreground owner; if the shell already reclaimed the terminal, writing would erase its
 * new prompt, so leave the frame instead.
 */
function finish(fromEof: boolean): void {
  if (stopped) return;
  stopped = true;
  stopping = true;
  clearTimeout(startTimer);
  clearInterval(frameTimer);
  const mayClear = !fromEof || process.stderr.isTTY !== true || stillForeground();
  if (mayClear) {
    try {
      clearFrame();
    } catch {
      // writeTerminal already exits on failure; this guards only the bookkeeping above it.
    }
  } else {
    drawn = false;
    }
  ack("stopped");
}

function draw(): void {
  if (!visible || stopping || muted) return;
  const line = spinnerLine({ phase, startedAt, phaseStartedAt, now: Date.now(), frame, columns: columns() });
  writeTerminal("stderr", (drawn ? CLEAR_LINE : "") + line);
  drawn = true;
}

process.on("uncaughtException", () => {
  try {
    clearFrame();
  } catch {
    // Fall through to exit.
  }
  process.exit(1);
});

// Stop drawing at once, but let readline drain notes already queued on stdin; finish() runs
// on the stop message or at stdin EOF. SIGINT arrives with the whole foreground group, so the
// parent (or its death) is what closes stdin right behind it.
const beginShutdown = (): void => {
  stopping = true;
  clearTimeout(startTimer);
  clearInterval(frameTimer);
};
process.on("SIGINT", beginShutdown);
process.on("SIGHUP", beginShutdown);
process.on("SIGTERM", beginShutdown);
process.on("SIGWINCH", () => {
  if (!drawn || stopping) return;
  clearFrame();
  draw();
});
// Resuming a backgrounded job sends SIGCONT to the group: re-check foreground ownership and
// stay silent (no draws, no erases) while the shell owns the terminal.
process.on("SIGCONT", () => {
  muted = process.stderr.isTTY === true && !stillForeground();
});

const startTimer = setTimeout(() => {
  visible = true;
  draw();
}, START_DELAY_MS);
const frameTimer = setInterval(() => {
  frame = (frame + 1) % SPINNER_FRAMES.length;
  draw();
}, FRAME_INTERVAL_MS);

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  const message = parseProgressMessage(line);
  if (!message) return;
  if (message.type === "phase") {
    if (message.phase !== phase) {
      phase = message.phase;
      phaseStartedAt = Date.now();
    }
    draw();
    return;
  }
  if (message.type === "stop") {
    finish(false);
    return;
  }
  // note: clear the frame row, print the text above where the spinner resumes. In shutdown
  // (stopping after stop/signal) notes drain without redrawing the frame.
  clearFrame();
  writeTerminal(message.stream, message.text.endsWith("\n") ? message.text : message.text + "\n");
  if (message.seq !== undefined) ack(`note:${message.seq}`);
  draw();
});
lines.on("close", () => {
  // EOF means the parent is gone or stopping: queued lines above have already been handled,
  // so clear the frame and confirm. Do not process.exit here; with no open handles the
  // process ends by itself, after synchronous writes above have landed.
  finish(true);
});

