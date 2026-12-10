import { utimesSync } from "node:fs";

/**
 * Heartbeat writer for a launch container's watchdog, run as a child of the `aos` process:
 * `node heartbeat.js <file> [intervalMs]`. A separate process so synchronous Docker calls in the
 * parent (which block its event loop) cannot stall the heartbeat. Its lifetime is tied to the
 * parent through the stdin pipe: the parent never writes, and EOF (the parent exiting for any
 * reason, SIGKILL included) exits the writer at once, with no PID number to be reused. Prints
 * `ready` after its first successful touch; touch failures are printed one per line for the
 * parent to surface.
 */
const file = process.argv[2];
const intervalMs = Number(process.argv[3] ?? 5_000);
if (!file || !Number.isFinite(intervalMs) || intervalMs <= 0) process.exit(2);

process.stdin.resume();
process.stdin.once("end", () => process.exit(0));
process.stdin.once("close", () => process.exit(0));

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let ready = false;
for (;;) {
  try {
    const now = new Date();
    utimesSync(file, now, now);
    if (!ready) {
      ready = true;
      console.log("ready");
    }
  } catch (error) {
    console.log(`heartbeat touch failed: ${(error as Error).message}`);
  }
  await sleep(intervalMs);
}
