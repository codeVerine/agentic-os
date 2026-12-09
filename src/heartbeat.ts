import { utimesSync } from "node:fs";

/**
 * Heartbeat writer for a launch container's watchdog, run as a child of the `aos` process:
 * `node heartbeat.js <file> <parentPid>`. A separate process so synchronous Docker calls in the
 * parent (which block its event loop) cannot stall the heartbeat. Bounded by the parent's
 * lifetime: it exits as soon as the parent pid is gone, so a killed host stops being touched
 * within one interval. Touch failures are printed one per line for the parent to surface.
 */
const file = process.argv[2];
const parentPid = Number(process.argv[3]);
if (!file || !Number.isInteger(parentPid) || parentPid <= 0) process.exit(2);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

for (;;) {
  try {
    process.kill(parentPid, 0);
  } catch {
    process.exit(0);
  }
  try {
    const now = new Date();
    utimesSync(file, now, now);
  } catch (error) {
    console.log(`heartbeat touch failed: ${(error as Error).message}`);
  }
  await sleep(5_000);
}
