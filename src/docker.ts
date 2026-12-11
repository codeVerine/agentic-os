import { spawn, spawnSync } from "node:child_process";
import { constants as signalConstants } from "node:os";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AosError } from "./errors.ts";
import { acquireSyncFileLock } from "./fsutil.ts";

export const IMAGE = "aos-dev:local";
/** Home directory of the image's agent user, where agent state and project mounts are placed. */
export const SANDBOX_HOME = "/home/agent";
export const DOCKER_CONTEXT_DIR = fileURLToPath(new URL("../docker", import.meta.url));

export interface HostIds {
  readonly uid: number;
  readonly gid: number;
}

export function hostIds(): HostIds {
  if (!process.getuid || !process.getgid) throw new AosError("aos needs a POSIX host (macOS or Linux).");
  return { uid: process.getuid(), gid: process.getgid() };
}

export function dockerSync(args: readonly string[], timeoutMs: number = 30_000): { ok: boolean; stdout: string; stderr: string } {
  // Bounded so a stalled Docker client cannot block cleanup (or any caller) forever. SIGKILL, not
  // the default SIGTERM: a client that ignores SIGTERM would otherwise still be waited on.
  const result = spawnSync("docker", [...dockerSelection().args, ...args], { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL" });
  if (result.error) return { ok: false, stdout: "", stderr: result.error.message };
  return { ok: result.status === 0, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

export function dockerServerVersion(): { version?: string; error?: string } {
  const result = dockerSync(["version", "--format", "{{.Server.Version}}"]);
  return result.ok ? { version: result.stdout } : { error: result.stderr || "docker version failed" };
}

interface DockerSelection {
  /** Extra leading docker args pinning the resolved context, empty when DOCKER_HOST selects it. */
  readonly args: readonly string[];
  /** Verified identity of the selected daemon, or undefined when it could not be established. */
  readonly endpoint: string | undefined;
}

let resolvedSelection: { key: string; selection: DockerSelection } | undefined;

/**
 * The Docker selection for this process, resolved once and pinned: every dockerSync call passes
 * the same `--context`, so a context switch in another shell cannot separate the endpoint
 * recorded with a lease from the daemon a container actually launches on or is later checked
 * against. Keyed by the DOCKER_HOST/DOCKER_CONTEXT env values so changing them re-resolves.
 * A failed identity lookup yields endpoint undefined: never a match for a recorded endpoint.
 */
function dockerSelection(): DockerSelection {
  const key = `${process.env.DOCKER_HOST ?? ""}|${process.env.DOCKER_CONTEXT ?? ""}`;
  if (resolvedSelection?.key === key) return resolvedSelection.selection;
  let selection: DockerSelection;
  if (process.env.DOCKER_HOST) {
    selection = { args: [], endpoint: `DOCKER_HOST=${process.env.DOCKER_HOST}` };
  } else {
    const result = spawnSync("docker", ["context", "inspect", "--format", "{{.Name}}\t{{.Endpoints.docker.Host}}"], {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    const [name, host] = !result.error && result.status === 0 ? result.stdout.trim().split("\t") : [];
    selection = name && host ? { args: ["--context", name], endpoint: `context ${name} (${host})` } : { args: [], endpoint: undefined };
  }
  resolvedSelection = { key, selection };
  return selection;
}

/** The pinned selection's leading docker args, for subprocesses that spawn docker directly. */
export function dockerSelectionArgs(): readonly string[] {
  return dockerSelection().args;
}

/** Verified identity of this process's pinned Docker daemon, or undefined when unestablished. */
export function dockerEndpointId(): string | undefined {
  return dockerSelection().endpoint;
}

/** Where the docker CLI connects, for diagnostics: DOCKER_HOST or the current context's endpoint. */
export function dockerEndpoint(): string {
  return dockerEndpointId() ?? "default endpoint";
}

export const CONTEXT_HASH_LABEL = "aos.context-hash";
export const AGENTS_LABEL = "aos.agents";
export const AGENT_PINS_FILE = "agents.lock.json";

/**
 * Hash of the files in the image build context, stamped on the image so a stale build is detected.
 * Skips hidden files and editor backups, which docker/.dockerignore also keeps out of the build.
 */
export function contextHash(dockerfile: string, dir = DOCKER_CONTEXT_DIR): string {
  const hash = createHash("sha256");
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile() || entry.name.startsWith(".") || entry.name.endsWith("~") || entry.name === AGENT_PINS_FILE) continue;
    hash.update(`${entry.name}\0`).update(readFileSync(join(dir, entry.name))).update("\0");
  }
  hash.update("generated Dockerfile\0").update(dockerfile);
  return hash.digest("hex");
}

const AGENT_LABEL_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The agent names in an `aos.agents` label value, or undefined when it is missing or malformed. */
export function parseAgentsLabel(value: string | undefined): string[] | undefined {
  if (value === undefined || value === "") return undefined;
  const parts = value.split(",");
  return parts.every((part) => AGENT_LABEL_NAME.test(part)) ? parts : undefined;
}

export interface ImageConfig {
  readonly User?: string;
  readonly Labels?: Readonly<Record<string, string>> | null;
}

/** The image's configuration, or undefined when the image is not built. */
export function imageConfig(image = IMAGE): ImageConfig | undefined {
  const result = dockerSync(["image", "inspect", image, "--format", "{{json .Config}}"]);
  return result.ok ? (JSON.parse(result.stdout) as ImageConfig) : undefined;
}

export interface ImageInspection {
  /** Immutable image ID (`sha256:...`), safe to run even if the tag is later moved. */
  readonly id: string;
  readonly config: ImageConfig;
}

/**
 * The image's ID and configuration from one inspect call, so a launch can validate one image and
 * then run that same image by ID even if a concurrent build moves the tag in between.
 */
export function imageInspection(image = IMAGE): ImageInspection | undefined {
  const result = dockerSync(["image", "inspect", image, "--format", "{{json .}}"]);
  if (!result.ok) return undefined;
  try {
    const parsed = JSON.parse(result.stdout) as { Id?: unknown; Config?: ImageConfig };
    return typeof parsed.Id === "string" && parsed.Id !== "" ? { id: parsed.Id, config: parsed.Config ?? {} } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether an image ID is still present locally. */
export function imagePresent(id: string): boolean {
  const result = dockerSync(["image", "inspect", id, "--format", "{{.Id}}"]);
  return result.ok && result.stdout.trim() === id;
}

/**
 * The one lock serializing every writer of the local image tag on this host, in the temp dir:
 * one stable key for the fixed tag, so every checkout, context name, and connection form for the
 * same daemon (or another daemon publishing the same tag and pins) serializes on the same lock.
 */
export function imageBuildLockPath(): string {
  const key = createHash("sha256").update(`aos-image-build|${IMAGE}`).digest("hex").slice(0, 16);
  return join(tmpdir(), `aos-image-build-${key}.lock`);
}

/**
 * Canonical host identity of the pinned Docker daemon, from `dockerEndpointId`: the socket/URL
 * inside `context <name> (<host>)` or after `DOCKER_HOST=`, so different names or forms for the
 * same daemon agree. Undefined endpoint (unestablished) is its own key.
 */
export function daemonHostKey(): string {
  const id = dockerEndpointId();
  if (!id) return "default";
  if (id.startsWith("DOCKER_HOST=")) return id.slice("DOCKER_HOST=".length);
  const match = id.match(/\((.*)\)$/);
  return match ? match[1]! : id;
}

export type ImageLookup =
  | { readonly status: "ok"; readonly id: string; readonly config: ImageConfig }
  | { readonly status: "missing" }
  | { readonly status: "unavailable" };

/** Inspects an image, distinguishing absent from a daemon that could not be asked. */
export function lookupImage(image: string = IMAGE): ImageLookup {
  const result = dockerSync(["image", "inspect", image, "--format", "{{json .}}"]);
  if (!result.ok) return /No such (image|object)/.test(result.stderr) ? { status: "missing" } : { status: "unavailable" };
  try {
    const parsed = JSON.parse(result.stdout) as { Id?: unknown; Config?: ImageConfig };
    return typeof parsed.Id === "string" && parsed.Id !== ""
      ? { status: "ok", id: parsed.Id, config: parsed.Config ?? {} }
      : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

let imageBuildLockRelease: (() => void) | undefined;
let imageBuildLockDepth = 0;

/** Acquires the image-build lock (reentrant within this process, so an update can build inside it). */
export function acquireImageBuildLock(timeoutMs: number = 30 * 60_000): void {
  if (imageBuildLockDepth > 0) {
    imageBuildLockDepth++;
    return;
  }
  imageBuildLockRelease = acquireSyncFileLock(imageBuildLockPath(), timeoutMs);
  imageBuildLockDepth = 1;
}

export function releaseImageBuildLock(): void {
  if (imageBuildLockDepth === 0) return;
  imageBuildLockDepth--;
  if (imageBuildLockDepth === 0) {
    imageBuildLockRelease?.();
    imageBuildLockRelease = undefined;
  }
}

const ALLOWED_PROGRESS = new Set(["auto", "plain", "tty"]);
/** The docker build options a user may add: none may replace aos's Dockerfile, contexts, labels, tag or stages. */
export function assertAllowedDockerBuildArgs(args: readonly string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--progress") {
      const value = args[++i];
      if (value === undefined || !ALLOWED_PROGRESS.has(value)) throw new AosError(`--progress needs a value (auto, plain or tty).`);
      continue;
    }
    if (arg.startsWith("--progress=")) {
      if (!ALLOWED_PROGRESS.has(arg.slice("--progress=".length))) throw new AosError(`--progress needs a value (auto, plain or tty).`);
      continue;
    }
    if (arg === "--no-cache" || arg === "--pull" || arg === "-q" || arg === "--quiet") continue;
    throw new AosError(
      `aos image build does not allow docker build option "${arg}": aos controls the Dockerfile, build contexts, labels, image tag and stages. Allowed docker build options: --no-cache, --pull, -q/--quiet, --progress=<auto|plain|tty>.`,
    );
  }
}

/** Why the image cannot be used, with the fix, or undefined when it matches this host and aos version. */
export function imageProblem(
  config: ImageConfig | undefined,
  ids: HostIds,
  expectedHash: (agents: readonly string[]) => string | undefined,
  image = IMAGE,
): string | undefined {
  if (config === undefined) return `Image ${image} is not built. Run "aos image build" first.`;
  const user = config.User ?? "";
  if (user !== `${ids.uid}:${ids.gid}`) {
    return `Image ${image} runs as ${user || "root"}, but this Mac user is ${ids.uid}:${ids.gid}. Run "aos image build" again.`;
  }
  const agents = parseAgentsLabel(config.Labels?.[AGENTS_LABEL]);
  if (agents === undefined) {
    return `Image ${image} has no agent list, so an older aos built it. Run "aos image build" again.`;
  }
  const expected = expectedHash(agents);
  if (expected === undefined) {
    return `Image ${image} has agents this aos does not know (${agents.join(", ")}). Run "aos image build" again.`;
  }
  if (config.Labels?.[CONTEXT_HASH_LABEL] !== expected) {
    return `Image ${image} was built from a different version of aos's docker/ directory. Run "aos image build" again.`;
  }
  return undefined;
}

/**
 * Runs docker build with the generated Dockerfile on stdin, tagging `tag`, in its own process
 * group. A SIGINT/SIGTERM handled here (default death swallowed) is recorded, forwarded to the
 * whole build process group (the Docker CLI and its Buildx/plugin children, which a PID-only
 * signal may never reach), escalated to SIGKILL after a bounded grace period, and always resolves
 * 128+signal — even if the child then exits 0 — so a cancelled build is never published and the
 * caller's lock is held until the child has stopped. Extra args are re-checked here, so no caller
 * can smuggle in an option that replaces aos's inputs or output.
 */
export async function buildImage(
  ids: HostIds,
  dockerfile: string,
  labels: Readonly<Record<string, string>>,
  extraArgs: readonly string[],
  tag: string = IMAGE,
): Promise<number> {
  assertAllowedDockerBuildArgs(extraArgs);
  const args = [
    ...dockerSelection().args,
    "build",
    "--build-arg",
    `AGENT_UID=${ids.uid}`,
    "--build-arg",
    `AGENT_GID=${ids.gid}`,
    ...Object.entries(labels).flatMap(([key, value]) => ["--label", `${key}=${value}`]),
    "-t",
    tag,
    "-f",
    "-",
    ...extraArgs,
    DOCKER_CONTEXT_DIR,
  ];
  return await new Promise<number>((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "inherit", "inherit"], detached: true });
    let cancelled: NodeJS.Signals | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
    };
    const forward = (signal: NodeJS.Signals): void => {
      cancelled ??= signal;
      killGroup(signal);
      killTimer ??= setTimeout(() => killGroup("SIGKILL"), 5_000);
    };
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    const cleanup = (): void => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      if (killTimer) clearTimeout(killTimer);
    };
    child.stdin.on("error", () => {
      // The "error" handler below reports a failed start; a broken pipe while writing is its echo.
    });
    child.on("error", (error) => {
      cleanup();
      reject(new AosError(`docker build failed to start: ${error.message}`));
    });
    child.on("close", (code, killedBy) => {
      cleanup();
      if (cancelled) resolve(128 + (signalConstants.signals[cancelled] ?? 1));
      else if (code !== null) resolve(code);
      else resolve(128 + (killedBy ? (signalConstants.signals[killedBy] ?? 1) : 1));
    });
    child.stdin.end(dockerfile);
  });
}

/** Label on every container aos starts for a launch, holding that launch's random id. */
export const LAUNCH_LABEL = "aos.launch";

/**
 * Force-removes the launch's container, running or stopped. Synchronous so it can run in an exit handler.
 * Returns a problem naming the launch when Docker could not list or remove it, so a failed cleanup is
 * reported instead of silently leaving a container behind.
 */
export function removeLaunchContainers(launchId: string): string | undefined {
  const label = `${LAUNCH_LABEL}=${launchId}`;
  const found = dockerSync(["ps", "-aq", "--no-trunc", "--filter", `label=${label}`]);
  if (!found.ok) return `Could not remove the container for launch ${launchId}: docker ps failed (${found.stderr || "no error given"})`;
  const ids = found.stdout.split("\n").filter(Boolean);
  if (ids.length === 0) return undefined;
  const removed = dockerSync(["rm", "-f", ...ids]);
  return removed.ok ? undefined : `Could not remove the container for launch ${launchId}: docker rm failed (${removed.stderr || "no error given"})`;
}

/** Label holding the worktree registry id a launch writes to, so lease operations can find its containers. */
export const WORKTREE_LABEL = "aos.worktree";

/**
 * Names of containers belonging to a worktree (labelled at launch), in any state: a paused or
 * stopped-but-present container can still resume writing, so existence alone blocks reuse.
 * Returns undefined when the state is unknown: Docker could not be queried, the recorded
 * launching endpoint no longer matches the current one (the container may live on that
 * daemon), or no endpoint was ever recorded for the lease (a missing endpoint never
 * falls back to trusting the current daemon's empty result).
 */
export function survivingWorktreeContainers(worktreeId: string, expectedEndpoint?: string): string[] | undefined {
  if (expectedEndpoint === undefined || dockerEndpointId() !== expectedEndpoint) return undefined;
  const result = dockerSync(["ps", "-a", "--filter", `label=${WORKTREE_LABEL}=${worktreeId}`, "--format", "{{.Names}}"]);
  return result.ok ? result.stdout.split("\n").filter(Boolean) : undefined;
}

/**
 * Running containers carrying the launch label. A live launch keeps one while its agent runs, so Doctor
 * only reports these; a running container whose host aos died is stopped by its liveness watchdog.
 */
export function runningLaunchContainers(): string[] {
  const result = dockerSync(["ps", "-aq", "--no-trunc", "--filter", `label=${LAUNCH_LABEL}`, "--filter", "status=running"]);
  return result.ok ? result.stdout.split("\n").filter(Boolean) : [];
}

/**
 * Stopped containers left behind by launches that could not clean up: those carrying the launch label, and
 * those Sandcastle started from the aos image (`sandcastle-*`) before aos ran containers itself.
 */
export function leftoverContainers(image = IMAGE): string[] {
  const stopped = ["--filter", "status=exited", "--filter", "status=dead"];
  const ids = new Set<string>();
  for (const filters of [["--filter", `label=${LAUNCH_LABEL}`], ["--filter", `ancestor=${image}`, "--filter", "name=^sandcastle-"]]) {
    const result = dockerSync(["ps", "-aq", "--no-trunc", ...filters, ...stopped]);
    if (result.ok) for (const id of result.stdout.split("\n").filter(Boolean)) ids.add(id);
  }
  return [...ids];
}

/** Removes the given containers; `removed` counts those docker confirmed, `error` is docker's stderr when any failed. */
export function removeContainers(ids: readonly string[]): { removed: number; error?: string } {
  if (ids.length === 0) return { removed: 0 };
  const result = dockerSync(["rm", ...ids]);
  const removed = result.stdout.split("\n").filter(Boolean).length;
  return result.ok ? { removed } : { removed, error: result.stderr };
}
