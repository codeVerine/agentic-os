import { AosError } from "./errors.ts";

/**
 * Per-session resource and network settings for `docker run`. `AOS_NETWORK` (one network, or several
 * comma-separated) detaches sessions from the default bridge, which on Docker Desktop can reach the Mac's
 * localhost. `AOS_CPUS` and `AOS_MEMORY` are opt-in caps. The process limit is always on.
 */
export interface SandboxTuning {
  readonly network?: string | readonly string[];
  readonly cpus?: number;
  /** A `docker run --memory` value; swap is capped to the same value. */
  readonly memory?: string;
  readonly pidsLimit: number;
}

/**
 * A heavy session (headless Chromium plus 16 Node processes with worker threads) measured about 180 tasks,
 * and the Docker Desktop VM allows about 64k. 4096 leaves room for any real workload while a fork bomb in one
 * session stops long before it can starve the VM that every other session and container shares.
 */
export const DEFAULT_PIDS_LIMIT = 4096;

/**
 * Smallest accepted PID cap: the container's init, watchdog, the watchdog's stat/sleep subprocess,
 * and the agent itself, with minimal headroom. A smaller cap cannot even start the launch protocol.
 */
export const MIN_PIDS_LIMIT = 8;

/** Docker's minimum accepted `--memory` value: smaller caps are rejected by the daemon. */
export const MIN_MEMORY_BYTES = 6 * 1024 * 1024;

const MEMORY_UNITS: Record<string, number> = { b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/**
 * Converts a Docker memory size to bytes the way Docker's parser does (binary units, fractional
 * bytes truncated), or undefined when the result could not be a cap Docker accepts: under the
 * daemon minimum (a truncated zero would silently mean no cap at all) or beyond a safe integer.
 */
export function memoryBytes(memory: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([bkmg])?$/i.exec(memory.trim());
  if (!match) return undefined;
  const bytes = Math.floor(Number.parseFloat(match[1] ?? "") * MEMORY_UNITS[(match[2] ?? "b").toLowerCase()]!);
  return Number.isSafeInteger(bytes) && bytes >= MIN_MEMORY_BYTES ? bytes : undefined;
}

export function sandboxTuning(env: NodeJS.ProcessEnv = process.env): SandboxTuning {
  const tuning: { network?: string | readonly string[]; cpus?: number; memory?: string; pidsLimit: number } = {
    pidsLimit: DEFAULT_PIDS_LIMIT,
  };
  const network = env.AOS_NETWORK?.trim();
  if (network) {
    const networks = network
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean);
    if (networks.length === 0) throw new AosError(`AOS_NETWORK is blank. Set it to a Docker network, or unset it.`);
    tuning.network = networks.length === 1 ? networks[0] : networks;
  }
  const cpus = env.AOS_CPUS?.trim();
  if (cpus) {
    const value = Number(cpus);
    if (!Number.isFinite(value) || value <= 0) throw new AosError(`AOS_CPUS must be a positive number, got "${env.AOS_CPUS}".`);
    tuning.cpus = value;
  }
  const memory = env.AOS_MEMORY?.trim();
  if (memory) {
    if (memoryBytes(memory) === undefined) {
      throw new AosError(`AOS_MEMORY must be a Docker memory size of at least 6m such as "8g" or "512m", got "${env.AOS_MEMORY}".`);
    }
    tuning.memory = memory;
  }
  const pids = env.AOS_PIDS_LIMIT?.trim();
  if (pids) {
    if (!/^[1-9]\d*$/.test(pids) || Number(pids) < MIN_PIDS_LIMIT) {
      throw new AosError(`AOS_PIDS_LIMIT must be a whole number of at least ${MIN_PIDS_LIMIT} (init, watchdog, and agent processes), got "${env.AOS_PIDS_LIMIT}".`);
    }
    tuning.pidsLimit = Number(pids);
  }
  return tuning;
}

/** One-line summary for `aos doctor`. */
export function describeTuning(tuning: SandboxTuning): string {
  const parts: string[] = [];
  if (tuning.network !== undefined) parts.push(`network ${(Array.isArray(tuning.network) ? tuning.network : [tuning.network]).join(",")}`);
  if (tuning.cpus !== undefined) parts.push(`cpus ${tuning.cpus}`);
  if (tuning.memory !== undefined) parts.push(`memory ${tuning.memory}`);
  parts.push(`pids ${tuning.pidsLimit}${tuning.pidsLimit === DEFAULT_PIDS_LIMIT ? " (default)" : ""}`);
  return parts.join("; ");
}
