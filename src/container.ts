import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { constants } from "node:os";
import { dockerSync, type HostIds, LAUNCH_LABEL, SANDBOX_HOME } from "./docker.ts";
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
}

export function newLaunchId(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Flags for every container aos runs the image in.
 *
 * - `--init`: the image's entrypoint never reaps orphaned processes, and their zombies count against the PID limit.
 * - `--cap-drop ALL`: the agent runs as the Mac's UID and needs no capability. Nothing runs as root in the
 *   container: every mount point already exists or is a directory Docker creates, so there is no root `chown` step.
 * - `--security-opt no-new-privileges`: no process can gain privileges through setuid or file capabilities.
 * - `--pids-limit`: see DEFAULT_PIDS_LIMIT.
 */
export function hardeningArgs(pidsLimit: number): string[] {
  return ["--init", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", String(pidsLimit)];
}

/**
 * `docker run` flags for an agent session. The container only idles (the image's entrypoint is
 * `sleep infinity`); the agent is started into it with `docker exec`, so no secret is ever part of
 * these arguments or of the container's configuration.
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

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Contents of a `docker exec --env-file`. Docker takes each value literally up to the end of its line,
 * so a value with a line break would split into a second variable and is refused instead.
 */
export function envFileText(env: Readonly<Record<string, string>>): string {
  return Object.entries(env)
    .map(([name, value]) => {
      if (!ENV_NAME.test(name)) throw new AosError(`"${name}" is not a valid environment variable name.`);
      if (/[\r\n\0]/.test(value)) throw new AosError(`The value of ${name} contains a line break, which aos cannot pass into the container.`);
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
    const child = spawn("docker", args, { stdio: "inherit" });
    child.on("error", (error) => reject(new AosError(`docker exec failed to start: ${error.message}`)));
    child.on("close", (code, signal) => resolve(exitCodeOf(code, signal)));
  });
}

/** A child's exit status as a shell reports it: its own code, or 128 plus the signal that ended it. */
export function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return signal === null ? 1 : 128 + (constants.signals[signal] ?? 0);
}
