import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { AosError } from "./errors.ts";
import { hostToolEnv } from "./hostenv.ts";

const DOCKER_DIR = fileURLToPath(new URL("../docker", import.meta.url));

export interface AgentCliPin {
  readonly pkg: string;
  readonly version: string;
}

/** Agent CLIs whose versions docker/Dockerfile pins. The Dockerfile is the only record of the versions. */
export const AGENT_CLI_PACKAGES: readonly string[] = [
  "@anthropic-ai/claude-code",
  "@openai/codex",
  "opencode-ai",
  "@earendil-works/pi-coding-agent",
];

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function pinPattern(pkg: string): RegExp {
  return new RegExp(`(${escapeRegExp(pkg)})@([^\\s\\\\]+)`);
}

/** The versions docker/Dockerfile pins now. */
export function readDockerfilePins(dockerDir: string = DOCKER_DIR): AgentCliPin[] {
  const path = join(dockerDir, "Dockerfile");
  const content = readFileSync(path, "utf8");
  return AGENT_CLI_PACKAGES.map((pkg) => {
    const version = pinPattern(pkg).exec(content)?.[2];
    if (!version) throw new AosError(`${pkg} is not pinned in ${path}; update the Dockerfile by hand.`);
    return { pkg, version };
  });
}

export interface VersionCheck {
  readonly pin: AgentCliPin;
  readonly latest: string | undefined;
  readonly updateAvailable: boolean;
}

/**
 * Latest published version of each pinned package via the host's npm (undefined when offline or when npm
 * answers with something that is not a plain version). npm sees the user's registry, auth, CA and proxy
 * settings. `--global` and `cwd: "/"` keep it away from the current project's `.npmrc` and `package.json`: they
 * may be agent-written, and npm expands `${VAR}` in `.npmrc`, so a registry URL there could carry a host
 * credential to any server. `--no-json` keeps a user `json=true` from changing the output.
 */
export function checkLatestVersions(pins: readonly AgentCliPin[], env: NodeJS.ProcessEnv): VersionCheck[] {
  const npmEnv = npmLookupEnv(env);
  return pins.map((pin) => {
    const result = spawnSync("npm", ["view", "--global", "--no-json", `${pin.pkg}@latest`, "version"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: "/",
      env: npmEnv,
    });
    const output = result.error || result.status !== 0 ? "" : result.stdout.trim();
    const latest = VERSION.test(output) ? output : undefined;
    return { pin, latest, updateAvailable: latest !== undefined && latest !== pin.version };
  });
}

export function formatUpdatePlan(checks: readonly VersionCheck[]): string {
  return checks
    .map((check) => {
      if (check.latest === undefined) return `${check.pin.pkg}: ${check.pin.version} (could not check latest: npm offline?)`;
      if (!check.updateAvailable) return `${check.pin.pkg}: ${check.pin.version} (up to date)`;
      return `${check.pin.pkg}: ${check.pin.version} -> ${check.latest}`;
    })
    .join("\n");
}

/**
 * Rewrites the pinned versions in docker/Dockerfile. Only touches the `pkg@version` tokens of
 * the global npm install, so agent renames still fail loudly instead of silently not updating.
 */
export function applyDockerfilePins(updates: ReadonlyMap<string, string>, dockerDir: string = DOCKER_DIR): void {
  const path = join(dockerDir, "Dockerfile");
  let content = readFileSync(path, "utf8");
  for (const [pkg, version] of updates) {
    if (!VERSION.test(version)) throw new AosError(`Refusing to pin ${pkg} to "${version}": not a version.`);
    const pattern = pinPattern(pkg);
    if (!pattern.test(content)) throw new AosError(`${pkg} is not pinned in ${path}; update the Dockerfile by hand.`);
    content = content.replace(pattern, `$1@${version}`);
  }
  writeFileSync(path, content);
}

/**
 * Applies `updates`, then runs `build`. A failed or thrown build restores the previous Dockerfile: the image
 * labels carry a hash of docker/, so new pins without a matching image would make every launch refuse the
 * image that still works. A Dockerfile edited during the build is left as it is, so that edit is not lost.
 */
export function updateDockerfilePins(updates: ReadonlyMap<string, string>, build: () => number, dockerDir: string = DOCKER_DIR): number {
  const path = join(dockerDir, "Dockerfile");
  const previous = readFileSync(path, "utf8");
  applyDockerfilePins(updates, dockerDir);
  const written = readFileSync(path, "utf8");
  let status: number | undefined;
  try {
    status = build();
    return status;
  } finally {
    if (status !== 0 && readFileSync(path, "utf8") === written) {
      writeFileSync(path, previous);
      console.error(`aos: the image build failed, so ${path} keeps its previous pins.`);
    } else if (status !== 0) {
      console.error(`aos: the image build failed and ${path} changed during the build, so it was not rolled back. Restore its pins by hand.`);
    }
  }
}

/**
 * The npm environment with the directory of the Node running aos first on PATH, so `npm` (and its
 * `#!/usr/bin/env node`) come from the installation the caller already selected. Version managers such as asdf
 * pick Node by directory, and from "/" their shims find none. Without an npm next to that Node, PATH falls through
 * to the user's own `npm`.
 */
export function npmLookupEnv(hostEnv: NodeJS.ProcessEnv, nodePath: string = process.execPath): Record<string, string> {
  const env = hostToolEnv("npm", hostEnv);
  env.PATH = [dirname(nodePath), env.PATH].filter(Boolean).join(delimiter);
  return env;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function confirmPrompt(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    // Closing the input (EOF/Ctrl-D) settles as "no" instead of leaving the promise unsettled.
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (value: boolean): void => {
        if (!settled) {
          settled = true;
          resolve(value);
        }
      };
      rl.on("close", () => done(false));
      rl.question(`${question} [y/N] `, (answer) => {
        const normalized = answer.trim().toLowerCase();
        done(normalized === "y" || normalized === "yes");
      });
    });
  } finally {
    rl.close();
  }
}
