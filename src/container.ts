import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dockerSelectionArgs, dockerSync, type HostIds, LAUNCH_LABEL, SANDBOX_HOME, WORKTREE_LABEL } from "./docker.ts";
import { AosError } from "./errors.ts";
import type { SandboxTuning } from "./hardening.ts";

export interface Mount {
  readonly hostPath: string;
  readonly sandboxPath: string;
  readonly readonly?: boolean;
}

export interface SessionContainer {
  /** Random id stamped on the container as the `aos.launch` label; cleanup finds the container by it. */
  readonly launchId: string;
  readonly name: string;
  readonly image: string;
  readonly ids: HostIds;
  readonly workdir: string;
  readonly mounts: readonly Mount[];
  readonly tuning: SandboxTuning;
  /** Registry id of the worktree this launch writes to, stamped as a label so later commands can
   * tell whether an earlier container for the same worktree is still running. Absent for --here. */
  readonly worktreeId?: string;
}

export function newLaunchId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Proxy variables the Docker CLI fills from its own config file (`proxies` in config.json, credentials
 * included) for every container it creates, unless the caller already set them. aos sets each one empty:
 * an explicit empty value wins over the CLI's, so no credential lands in the container's configuration.
 * A proxy the user wants an agent to use still arrives through the session env file.
 */
export const PROXY_ENV_NAMES = [
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "FTP_PROXY", "ftp_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy",
] as const;

/**
 * Flags for every container aos runs the image in.
 *
 * - `--init`: the image's entrypoint never reaps orphaned processes, and their zombies count against the PID limit.
 * - `--cap-drop ALL`: the agent runs as the Mac's UID and needs no capability. Nothing runs as root in the
 *   container: every mount point already exists or is a directory Docker creates, so there is no root `chown` step.
 * - `--security-opt no-new-privileges`: no process can gain privileges through setuid or file capabilities.
 * - `--pids-limit`: see DEFAULT_PIDS_LIMIT.
 * - empty proxy variables: see PROXY_ENV_NAMES.
 */
export function hardeningArgs(pidsLimit: number): string[] {
  return [
    "--init",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(pidsLimit),
    ...PROXY_ENV_NAMES.flatMap((name) => ["--env", `${name}=`]),
  ];
}

/** Container path of the host directory aos touches to prove the host launcher is still alive. */
export const LIVENESS_DIR = "/mnt/aos-liveness";
export const LIVENESS_FILE = `${LIVENESS_DIR}/alive`;
/** Seconds without a heartbeat touch before the watchdog stops the container. */
export const LIVENESS_STALE_SECONDS = 30;

/**
 * The container's main process: exits after more than `staleSeconds` of checks since the heartbeat
 * file's mtime last changed, so `--rm` removes the container. Ties the container's lifetime to the
 * host `aos` process: if aos is killed, the heartbeat stops changing and the container stops
 * instead of idling forever. Only equality of mtime readings inside the container is compared, so
 * host/VM wall-clock skew or clock steps cannot expire a fresh heartbeat or prolong a stale one,
 * and the threshold absorbs pauses where neither side ran. The heartbeat is on a read-only mount
 * and only aos touches it, so nothing in the container can keep it fresh.
 */
export function watchdogScript(file: string = LIVENESS_FILE, staleSeconds: number = LIVENESS_STALE_SECONDS, intervalSeconds: number = 5): string {
  return `f=${file}; last=; idle=0; while :; do m=$(stat -c %Y "$f" 2>/dev/null) || m=__stat_failed__; if [ "$m" != "__stat_failed__" ] && [ "$m" != "$last" ]; then last=$m; idle=0; fi; [ $idle -le ${staleSeconds} ] || break; sleep ${intervalSeconds}; idle=$((idle + ${intervalSeconds})); done`;
}

/** Container path of the directory holding only the session env file, mounted read-write so the exec wrapper can unlink it. */
export const SESSION_ENV_MOUNT = "/mnt/aos-session-env";
export const SESSION_ENV_FILE = `${SESSION_ENV_MOUNT}/session.env`;
/** Container path of the marker the exec wrapper touches once the agent is about to start. */
export const SESSION_ENV_STARTED_FILE = `${SESSION_ENV_MOUNT}/.started`;

/**
 * `docker run` flags for an agent session. The container's main process is the liveness watchdog (see
 * `watchdogScript`); the agent is started into it with `docker exec`, so no secret is ever part of
 * these arguments or of the container's configuration. The launch mounts a fresh heartbeat file at
 * LIVENESS_DIR, which aos touches while it runs.
 */
export function runArgs(container: SessionContainer): string[] {
  const { tuning } = container;
  const networks = tuning.network === undefined ? [] : typeof tuning.network === "string" ? [tuning.network] : tuning.network;
  return [
    "run",
    "-d",
    "--rm",
    "--name",
    container.name,
    "--label",
    `${LAUNCH_LABEL}=${container.launchId}`,
    ...(container.worktreeId === undefined ? [] : ["--label", `${WORKTREE_LABEL}=${container.worktreeId}`]),
    // The image's own entrypoint is an idle sleep for plain runs; select the shell explicitly so the
    // watchdog arguments after the image name replace it instead of appending to it.
    "--entrypoint",
    "/bin/sh",
    ...hardeningArgs(tuning.pidsLimit),
    ...(tuning.cpus === undefined ? [] : ["--cpus", String(tuning.cpus)]),
    ...(tuning.memory === undefined ? [] : ["--memory", tuning.memory, "--memory-swap", tuning.memory]),
    ...networks.flatMap((network) => ["--network", network]),
    "--user",
    `${container.ids.uid}:${container.ids.gid}`,
    "--env",
    `HOME=${SANDBOX_HOME}`,
    "--workdir",
    container.workdir,
    ...container.mounts.flatMap((mount) => ["--mount", mountSpec(mount)]),
    container.image,
    "-c",
    watchdogScript(),
  ];
}

/**
 * A `--mount` value. Unlike `-v`, `--mount` fails on a missing source instead of creating it on the Mac.
 * Docker parses the value as one CSV record, so a field holding a comma or quote is quoted.
 */
export function mountSpec(mount: Mount): string {
  for (const path of [mount.hostPath, mount.sandboxPath]) {
    if (/[\r\n]/.test(path)) throw new AosError(`Cannot mount ${JSON.stringify(path)}: the path contains a line break.`);
  }
  const fields = ["type=bind", `source=${mount.hostPath}`, `target=${mount.sandboxPath}`, ...(mount.readonly ? ["readonly"] : [])];
  return fields.map((field) => (/[",]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field)).join(",");
}

/** `docker exec` arguments that start `argv` in the session container with the environment in `envFile`. */
export function execArgs(name: string, envFile: string, argv: readonly string[], tty: boolean): string[] {
  return ["exec", tty ? "-it" : "-i", "--env-file", envFile, name, ...argv];
}

/**
 * The agent's `docker exec` argv: a wrapper that unlinks the session env file (already loaded into this
 * process's environment by Docker), changes into the workdir, runs any launch preparation, touches the
 * `.started` marker, and only then exec's the agent, so the plaintext keys exist on disk for seconds,
 * not the whole session, and the marker means preparation finished. The host treats the marker as
 * diagnostic evidence only: it sits in a mount the agent inherits, so its absence at exit establishes
 * nothing. `launchPrefix` is the optional `fetch && setup &&` chain.
 */
export function agentExecArgv(workdir: string, launchPrefix: string, command: string, args: readonly string[]): string[] {
  return [
    "sh",
    "-c",
    `rm -f "$1" && shift && cd "$1" && shift && ${launchPrefix}touch "${SESSION_ENV_STARTED_FILE}" && exec "$@"`,
    "aos",
    SESSION_ENV_FILE,
    workdir,
    command,
    ...args,
  ];
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Longest serialized env-file line Docker's parser accepts: its scanner's default 64 KiB token limit. */
export const MAX_ENV_LINE_BYTES = 64 * 1024;

/**
 * Contents of a `docker exec --env-file`. Docker takes each value literally up to the end of its line,
 * so a value with a line break would split into a second variable and is refused instead. A line over
 * Docker's scanner limit would make the whole exec fail with a generic error, so it is refused here,
 * naming only the variable.
 */
export function envFileText(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([name, value]) => {
      if (!ENV_NAME.test(name)) throw new AosError(`"${name}" is not a valid environment variable name.`);
      if (/[\r\n\0]/.test(value)) throw new AosError(`The value of ${name} contains a line break, which aos cannot pass into the container.`);
      // The newline must fit the scanner buffer too: a payload of exactly the limit leaves the
      // newline nowhere to go, and Docker rejects the token.
      if (Buffer.byteLength(`${name}=${value}`, "utf8") + 1 > MAX_ENV_LINE_BYTES) {
        throw new AosError(`The value of ${name} is too large for docker exec --env-file (one line over 64 KiB). Shorten it or split it across variables.`);
      }
      return `${name}=${value}\n`;
    })
    .join("");
}

/** Writes the session's environment to a new owner-only file; the caller removes it with its private directory. */
export function writeEnvFile(path: string, env: Readonly<Record<string, string>>): void {
  writeFileSync(path, envFileText(env), { mode: 0o600, flag: "wx" });
}

/** Sources that make up the environment handed to `docker exec --env-file`. */
export interface EnvSources {
  readonly terminal: Record<string, string>;
  readonly config: Record<string, string>;
  readonly launch: Record<string, string>;
  readonly secrets: Record<string, string>;
  readonly locked: Record<string, string>;
}

/**
 * Composes the exec environment. Docker keeps the container's HOME from `runArgs`, so no source here may
 * replace it, and aos-owned git and GitHub values win over anything a user put in config or secrets.
 */
export function sessionEnv(sources: EnvSources): Record<string, string> {
  const env: Record<string, string> = {};
  for (const source of [sources.terminal, sources.config, sources.launch, sources.secrets]) {
    for (const [name, value] of Object.entries(source)) {
      if (name === "HOME" || name in sources.locked) continue;
      env[name] = value;
    }
  }
  return { ...env, ...sources.locked };
}

export function startContainer(container: SessionContainer): void {
  const result = dockerSync(runArgs(container));
  if (!result.ok) throw new AosError(`Could not start the agent container: ${result.stderr || "docker run failed"}`);
}

/**
 * Gives the container's git the Mac's commit identity in the agent's global config, which lives only in the
 * container and which the agent may still change. Values go as arguments, never through a shell.
 */
export function setGitIdentity(name: string, identity: { readonly name: string; readonly email: string }): void {
  for (const [key, value] of [["user.name", identity.name], ["user.email", identity.email]] as const) {
    if (value === "") continue;
    const result = dockerSync(["exec", name, "git", "config", "--global", key, value]);
    if (!result.ok) throw new AosError(`Could not set ${key} in the agent container: ${result.stderr}`);
  }
}

/** Runs `docker exec` attached to this terminal and resolves with its exit code. */
export function attach(args: readonly string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", [...dockerSelectionArgs(), ...args], { stdio: "inherit" });
    child.on("error", (error) => reject(new AosError(`docker exec failed to start: ${error.message}`)));
    child.on("close", (code, signal) => resolve(exitCodeOf(code, signal)));
  });
}

/** A child's exit status as a shell reports it: its own code, or 128 plus the signal that ended it. */
export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return signal === null ? 1 : 128 + (constants.signals[signal] ?? 0);
}
