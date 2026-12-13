import { posix } from "node:path";
import type { DefaultsFile } from "./defaults.ts";
import { SANDBOX_HOME } from "./docker.ts";
import { AosError } from "./errors.ts";
import type { HostReuse } from "./hostReuseSpec.ts";
import { agy } from "./agents/agy.ts";
import { claude } from "./agents/claude.ts";
import { codex } from "./agents/codex.ts";
import { commandCode } from "./agents/command-code.ts";
import { opencode } from "./agents/opencode.ts";
import { pi } from "./agents/pi.ts";

/** An agent's name as typed in `aos <agent>`; also its secrets directory, secrets section and branch segment. */
export type AgentName = string;

/** A directory under secrets/<agent>/ mounted into the container at `sandboxPath`. */
export interface StateMount {
  readonly subdir: string;
  readonly sandboxPath: string;
}

export interface ArchiveArtifact {
  readonly url: string;
  readonly sha512: string;
}
export interface NpmPin {
  readonly version: string;
}
export interface ArchivePin {
  readonly version: string;
  readonly artifacts: { readonly amd64: ArchiveArtifact; readonly arm64: ArchiveArtifact };
}
export type AgentPin = NpmPin | ArchivePin;

export type AgentInstall =
  | { readonly kind: "npm"; readonly package: string }
  | {
      readonly kind: "archive";
      /** File inside the .tar.gz that is the agent's executable. */
      readonly member: string;
      /** The newest release for both architectures, or undefined when it cannot be found. */
      readonly latest: (fetchText: (url: string) => string | undefined) => ArchivePin | undefined;
    };

export interface AgentImage {
  /** Built into the image when `aos image build` has no --agents and no earlier image to copy the list from. */
  readonly default: boolean;
  readonly install: AgentInstall;
  /** ENV entries the image sets for this agent, such as switching off its own update check. */
  readonly env: Readonly<Record<string, string>>;
  /** Files from docker/ copied to /usr/local/lib/aos/ in the image. */
  readonly files: readonly string[];
  /** Single-line shell commands run as root in the final image after the agent is installed. */
  readonly rootSetup: readonly string[];
}

export interface AgentResume {
  /** Whether the agent's own args ask it to resume or continue a prior conversation. */
  readonly detect: (args: readonly string[]) => boolean;
  /** The session id named on the args, if any. */
  readonly explicitSessionId: (args: readonly string[]) => string | undefined;
  /**
   * The host-side trace (a directory name or a recorded cwd) of the container directory a session ran in.
   * Absent when the agent keeps no reliable per-session index on the host.
   */
  readonly sessionContainerDir?: (agentStateDir: string, sessionId: string) => Promise<string | undefined>;
}

export interface AgentSpec {
  readonly name: AgentName;
  /** Executable of the agent CLI inside the aos-dev image. */
  readonly command: string;
  /** Args put before the user's args on `aos <agent>` launches only. */
  readonly launchArgs: readonly string[];
  readonly image: AgentImage;
  readonly stateMounts: readonly StateMount[];
  /**
   * Sandbox directories inside the shared state that hold per-process runtime
   * files (pids, sockets). Each launch mounts fresh empty ones over them so
   * concurrent containers never see each other's pids from another namespace.
   */
  readonly launchScopedDirs: readonly string[];
  /** Non-secret environment that points the agent at its mounted state. */
  readonly configEnv: Readonly<Record<string, string>>;
  /** Shell command run in the container before the agent starts, only for `aos <agent>` launches. */
  readonly launchSetup?: string;
  /** Environment for `aos <agent>` launches only, on top of configEnv. */
  readonly launchEnv: Readonly<Record<string, string>>;
  /** Marks the project trusted in the agent's state, given the project root in the container. */
  readonly trustProject?: (agentDir: string, sandboxProjectRoot: string) => Promise<void>;
  /**
   * Full-autonomy defaults for agents whose config has no lower layer than the
   * user's own file: aos fills these keys into that file when they are absent, and
   * never changes a key the user set. Codex needs none, its defaults live in the
   * image's /etc/codex/config.toml, below the user's config.toml.
   */
  readonly autonomyDefaults: readonly DefaultsFile[];
  /** Keys from the shared secrets env file this agent can use. */
  readonly envKeys: readonly string[];
  /** Files under secrets/<agent>/ that exist once the agent's own login has completed. */
  readonly loginFiles: readonly string[];
  /** Agent subcommand that starts its login flow; extra `aos secrets login` args are appended. */
  readonly loginCommand: readonly string[];
  /** Appended to loginCommand when `aos secrets login` gets no extra args. */
  readonly loginDefaultArgs: readonly string[];
  readonly loginHint: string;
  readonly resume: AgentResume;
  /** How `aos host import` reuses the Mac install and config of this agent. Absent when not supported. */
  readonly hostReuse?: HostReuse;
}

const NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const COMMAND_RE = /^[a-z][a-z0-9-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VALUE_RE = /^[A-Za-z0-9_.:/=,+-]*$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const MEMBER_RE = /^[A-Za-z0-9._-]+$/;

/** Names that are aos commands, so no agent may use them. Keep in step with the `switch` in src/cli.ts. */
export const RESERVED_AGENT_NAMES: readonly string[] = ["doctor", "github", "guard", "help", "host", "image", "init", "secrets", "treehouse", "worktree"];

/** Every agent aos knows, in the order help text, doctor and the image list them. */
export const AGENT_SPECS: readonly AgentSpec[] = [claude, codex, opencode, pi, commandCode, agy];
assertValidAgentSpecs(AGENT_SPECS);

export const AGENT_NAMES: readonly AgentName[] = AGENT_SPECS.map((spec) => spec.name);

export function isAgentName(value: string): boolean {
  return AGENT_NAMES.includes(value);
}

export function agentSpec(name: string): AgentSpec {
  const spec = AGENT_SPECS.find((candidate) => candidate.name === name);
  if (!spec) throw new AosError(`Unknown agent "${name}". Expected one of: ${AGENT_NAMES.join(", ")}.`);
  return spec;
}

function segmentsOk(path: string): boolean {
  return path.split("/").every((seg) => SEGMENT_RE.test(seg) && seg !== "." && seg !== "..");
}

/**
 * Validates every spec value that reaches the generated Dockerfile or a host write, so a spec
 * cannot change the Dockerfile's structure or make aos write through an agent-swappable folder.
 * Throws AosError with the agent name and the rule for the first violation.
 */
export function assertValidAgentSpecs(specs: readonly AgentSpec[]): void {
  const names = new Set<string>();
  const commands = new Set<string>();
  for (const spec of specs) {
    const fail = (rule: string): never => {
      throw new AosError(`Agent "${spec.name}": ${rule}`);
    };
    if (!NAME_RE.test(spec.name) || spec.name.length > 32) fail(`name "${spec.name}" must match ${NAME_RE} and be at most 32 characters`);
    if (names.has(spec.name)) fail(`duplicate agent name "${spec.name}"`);
    names.add(spec.name);
    if (commands.has(spec.command)) fail(`duplicate command "${spec.command}"`);
    commands.add(spec.command);
    if (RESERVED_AGENT_NAMES.includes(spec.name)) fail(`name "${spec.name}" is reserved for an aos command`);
    if (!COMMAND_RE.test(spec.command)) fail(`command "${spec.command}" must match ${COMMAND_RE}`);
    for (const key of [...spec.envKeys, ...Object.keys(spec.configEnv), ...Object.keys(spec.launchEnv), ...Object.keys(spec.image.env)]) {
      if (!ENV_KEY_RE.test(key)) fail(`env key "${key}" must match ${ENV_KEY_RE}`);
    }
    for (const [key, value] of Object.entries(spec.image.env)) {
      if (!ENV_VALUE_RE.test(value)) fail(`image env ${key} value "${value}" must match ${ENV_VALUE_RE}`);
    }
    const homePrefix = `${SANDBOX_HOME}/`;
    for (const mount of spec.stateMounts) {
      if (!mount.sandboxPath.startsWith(homePrefix) || !segmentsOk(mount.sandboxPath.slice(homePrefix.length))) {
        fail(`state mount "${mount.sandboxPath}" must be under ${homePrefix} with plain path segments`);
      }
      if (mount.subdir !== "" && !segmentsOk(mount.subdir)) fail(`state mount subdir "${mount.subdir}" must have plain path segments`);
    }
    for (const defaults of spec.autonomyDefaults) {
      const dir = posix.dirname(defaults.file);
      const dirKey = dir === "." ? "" : dir;
      const bad =
        defaults.file.startsWith("/") ||
        defaults.file.split("/").some((seg) => seg === "." || seg === "..") ||
        !spec.stateMounts.some((mount) => mount.subdir === dirKey);
      if (bad) fail(`autonomy file "${defaults.file}" must sit directly in one of its state mount roots`);
    }
    if (spec.loginFiles.length === 0) fail(`loginFiles must not be empty`);
    if (spec.image.install.kind === "npm") {
      if (!PACKAGE_RE.test(spec.image.install.package)) fail(`package "${spec.image.install.package}" is not a plain npm package name`);
    } else if (!MEMBER_RE.test(spec.image.install.member)) {
      fail(`archive member "${spec.image.install.member}" must be a plain file name`);
    }
    for (const file of spec.image.files) {
      if (!MEMBER_RE.test(file)) fail(`image file "${file}" must be a plain file name`);
    }
    for (const line of spec.image.rootSetup) {
      if (line.includes("\n") || line.includes("\r")) fail(`root setup line must be a single line`);
    }
  }
}
