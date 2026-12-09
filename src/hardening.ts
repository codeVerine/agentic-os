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
    if (!/^\d+(?:\.\d+)?[bkmg]?$/i.test(memory) || Number.parseFloat(memory) <= 0) {
      throw new AosError(`AOS_MEMORY must be a Docker memory size such as "8g" or "512m", got "${env.AOS_MEMORY}".`);
    }
    tuning.memory = memory;
  }
  const pids = env.AOS_PIDS_LIMIT?.trim();
  if (pids) {
    if (!/^[1-9]\d*$/.test(pids)) throw new AosError(`AOS_PIDS_LIMIT must be a positive whole number, got "${env.AOS_PIDS_LIMIT}".`);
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
