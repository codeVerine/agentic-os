import { createInterface } from "node:readline";
import {
  CLEAR_LINE,
  FRAME_INTERVAL_MS,
  type LaunchPhase,
  parseProgressMessage,
  SPINNER_FRAMES,
  spinnerLine,
  START_DELAY_MS,
} from "./launchProgress.ts";

/**
 * Launch spinner for the `aos` process, run as a child: `node launchSpinner.js`.
 * A separate process so synchronous Docker, git and treehouse calls in the parent (which block its
 * event loop) cannot stall the status line. The parent owns Ctrl-C: this child ignores SIGINT and
 * ends on stdin EOF (the parent exiting for any reason, SIGKILL included), clearing its line first.
 * Messages are JSON lines on stdin: phase changes, and notes (text the parent would have printed)
 * which are printed above a redrawn spinner line on the matching stream.
 */
const startedAt = Date.now();
let phase: LaunchPhase = "checks";
let phaseStartedAt = startedAt;
let frame = 0;
let visible = false;
let drawn = false;

process.on("SIGINT", () => {});
process.stdout.on("error", () => process.exit(0));
process.stderr.on("error", () => process.exit(0));

const write = (stream: "stdout" | "stderr", text: string): void => {
  try {
    process[stream].write(text);
  } catch {
    process.exit(0);
  }
};

const draw = (): void => {
  if (!visible) return;
  write(
    "stderr",
    CLEAR_LINE +
      spinnerLine({
        phase,
        startedAt,
        phaseStartedAt,
        now: Date.now(),
        frame,
        columns: process.stderr.columns ?? 80,
      }),
  );
  drawn = true;
};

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
  if (drawn) {
    write("stderr", CLEAR_LINE);
    drawn = false;
  }
  write(message.stream, message.text.endsWith("\n") ? message.text : message.text + "\n");
  draw();
});
lines.on("close", () => {
  clearTimeout(startTimer);
  clearInterval(frameTimer);
  if (drawn) write("stderr", CLEAR_LINE);
});
