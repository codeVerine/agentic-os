import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentPin, AgentSpec } from "./agents.ts";
import { AGENT_PINS_FILE, DOCKER_CONTEXT_DIR } from "./docker.ts";
import { AosError } from "./errors.ts";
import { hostToolEnv } from "./hostenv.ts";

export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const ARTIFACT_URL = /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~%+-]+)+$/;
export const SHA512 = /^[0-9a-f]{128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates one lock entry. Throws AosError naming `where` and the problem. */
export function validatePin(value: unknown, where: string): AgentPin {
  if (!isPlainObject(value)) throw new AosError(`${where}: must be a JSON object.`);
  for (const key of Object.keys(value)) {
    if (key !== "version" && key !== "artifacts") throw new AosError(`${where}: unexpected key "${key}".`);
  }
  const version = value.version;
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new AosError(`${where}: "${String(version)}" is not a version.`);
  }
  if (value.artifacts === undefined) return { version };
  if (!isPlainObject(value.artifacts)) throw new AosError(`${where}: artifacts must hold amd64 and arm64.`);
  const artifacts: Record<string, unknown> = value.artifacts;
  for (const key of Object.keys(artifacts)) {
    if (key !== "amd64" && key !== "arm64") throw new AosError(`${where}: unexpected artifact "${key}".`);
  }
  const readArtifact = (arch: string): { url: string; sha512: string } => {
    const artifact = artifacts[arch];
    if (!isPlainObject(artifact)) throw new AosError(`${where}: artifacts must hold amd64 and arm64.`);
    for (const key of Object.keys(artifact)) {
      if (key !== "url" && key !== "sha512") throw new AosError(`${where}: ${arch} artifact has unexpected key "${key}".`);
    }
    const { url, sha512 } = artifact;
    if (typeof url !== "string" || !ARTIFACT_URL.test(url)) throw new AosError(`${where}: ${arch} url "${String(url)}" is not an https URL.`);
    if (typeof sha512 !== "string" || !SHA512.test(sha512)) throw new AosError(`${where}: ${arch} sha512 "${String(sha512)}" is not a SHA-512.`);
    return { url, sha512 };
  };
  return { version, artifacts: { amd64: readArtifact("amd64"), arm64: readArtifact("arm64") } };
}

/** All pins of docker/agents.lock.json, validated. */
export function readAgentPins(dockerDir: string = DOCKER_CONTEXT_DIR): ReadonlyMap<string, AgentPin> {
  const path = join(dockerDir, AGENT_PINS_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new AosError(`${path} is missing or unreadable (${(error as Error).message}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new AosError(`${path} is not valid JSON (${(error as Error).message}).`);
  }
  if (!isPlainObject(parsed)) throw new AosError(`${path} must hold a JSON object.`);
  const pins = new Map<string, AgentPin>();
  for (const [name, value] of Object.entries(parsed)) pins.set(name, validatePin(value, `${path}: ${name}`));
  return pins;
}

/** The pin for `spec`, of the kind its install needs. */
export function pinFor(spec: AgentSpec, pins: ReadonlyMap<string, AgentPin>, dockerDir: string = DOCKER_CONTEXT_DIR): AgentPin {
  const path = join(dockerDir, AGENT_PINS_FILE);
  const pin = pins.get(spec.name);
  if (!pin) throw new AosError(`${spec.name} has no pin in ${path}. Add one (README, "Adding an agent").`);
  const kind = spec.image.install.kind;
  const hasArtifacts = "artifacts" in pin;
  if ((kind === "npm" && hasArtifacts) || (kind === "archive" && !hasArtifacts)) {
    throw new AosError(`${path}: ${spec.name} needs a ${kind} pin.`);
  }
  return pin;
}

/** Writes the pins sorted by name, two-space JSON, trailing newline, through writeFileSync like today. */
export function writeAgentPins(pins: ReadonlyMap<string, AgentPin>, dockerDir: string = DOCKER_CONTEXT_DIR): void {
  const path = join(dockerDir, AGENT_PINS_FILE);
  const sorted: Record<string, AgentPin> = {};
  for (const name of [...pins.keys()].sort()) sorted[name] = pins.get(name)!;
  writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
}

export interface VersionCheck {
  readonly name: string;
  /** npm package name, or "release archive". */
  readonly source: string;
  readonly current: AgentPin;
  readonly latest: AgentPin | undefined;
  readonly updateAvailable: boolean;
}

/**
 * Latest published version of each pinned agent (undefined when offline). npm agents are looked up via the
 * host's npm: `--global` and `cwd: "/"` keep it away from the current project's `.npmrc` and `package.json`.
 * Archive agents read their release manifest over HTTPS only.
 */
export function checkLatestVersions(specs: readonly AgentSpec[], pins: ReadonlyMap<string, AgentPin>, env: NodeJS.ProcessEnv): VersionCheck[] {
  return specs.map((spec) => {
    const current = pinFor(spec, pins);
    const install = spec.image.install;
    if (install.kind === "archive") {
      const fetched = install.latest((url) => fetchText(url, env));
      let latest: AgentPin | undefined;
      if (fetched !== undefined) {
        try {
          latest = validatePin(fetched, spec.name);
        } catch {
          latest = undefined;
        }
      }
      return {
        name: spec.name,
        source: "release archive",
        current,
        latest,
        updateAvailable: latest !== undefined && JSON.stringify(latest) !== JSON.stringify(current),
      };
    }
    const result = spawnSync("npm", ["view", "--global", "--no-json", `${install.package}@latest`, "version"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: "/",
      env: npmLookupEnv(env),
    });
    const output = result.error || result.status !== 0 ? "" : result.stdout.trim();
    const latest: AgentPin | undefined = VERSION.test(output) ? { version: output } : undefined;
    return {
      name: spec.name,
      source: install.package,
      current,
      latest,
      updateAvailable: latest !== undefined && JSON.stringify(latest) !== JSON.stringify(current),
    };
  });
}

export function formatUpdatePlan(checks: readonly VersionCheck[]): string {
  return checks
    .map((check) => {
      if (check.latest === undefined) return `${check.name} (${check.source}): ${check.current.version} (could not check latest: offline?)`;
      if (!check.updateAvailable) return `${check.name} (${check.source}): ${check.current.version} (up to date)`;
      return `${check.name} (${check.source}): ${check.current.version} -> ${check.latest.version}`;
    })
    .join("\n");
}

/**
 * Applies `updates`, then runs `build`. A failed or thrown build restores the previous lock file: the image
 * labels carry a hash of the generated Dockerfile, so new pins without a matching image would make every
 * launch refuse the image that still works. A lock file edited during the build is left as it is.
 */
export function updateAgentPins(updates: ReadonlyMap<string, AgentPin>, build: () => number, dockerDir: string = DOCKER_CONTEXT_DIR): number {
  const path = join(dockerDir, AGENT_PINS_FILE);
  const clean = new Map<string, AgentPin>();
  for (const [name, pin] of updates) {
    if (!VERSION.test(pin.version)) throw new AosError(`Refusing to pin ${name} to "${pin.version}": not a version.`);
    clean.set(name, validatePin(pin, `${path}: ${name}`));
  }
  const previous = readFileSync(path, "utf8");
  const merged = new Map(readAgentPins(dockerDir));
  for (const [name, pin] of clean) merged.set(name, pin);
  writeAgentPins(merged, dockerDir);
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

/** curl GET over HTTPS only, host proxy and CA settings, 20 s limit. undefined on any failure. */
export function fetchText(url: string, env: NodeJS.ProcessEnv): string | undefined {
  const result = spawnSync("curl", ["-q", "-fsSL", "--proto", "=https", "--proto-redir", "=https", "--max-time", "20", url], {
    encoding: "utf8",
    cwd: "/",
    env: hostToolEnv("curl", env),
  });
  return !result.error && result.status === 0 ? result.stdout : undefined;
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
