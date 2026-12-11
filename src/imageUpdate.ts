import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { constants as signalConstants } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentPin, AgentSpec } from "./agents.ts";
import { acquireImageBuildLock, AGENT_PINS_FILE, DOCKER_CONTEXT_DIR, releaseImageBuildLock } from "./docker.ts";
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

/** Writes a file by staging beside it and renaming, so a reader never sees a partial file. */
function writeTextAtomic(path: string, text: string): void {
  const staging = `${path}.aos-${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(staging, text, { mode: 0o644, flag: "wx" });
    renameSync(staging, path);
  } catch (error) {
    rmSync(staging, { force: true });
    throw error;
  }
}

/** The lock file text for `pins`: sorted by name, two-space JSON, trailing newline. */
function serializePins(pins: ReadonlyMap<string, AgentPin>): string {
  const sorted: Record<string, AgentPin> = {};
  for (const name of [...pins.keys()].sort()) sorted[name] = pins.get(name)!;
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/** Writes the pins sorted by name, atomically, under the image-build lock. */
export function writeAgentPins(pins: ReadonlyMap<string, AgentPin>, dockerDir: string = DOCKER_CONTEXT_DIR): void {
  acquireImageBuildLock();
  try {
    writeTextAtomic(join(dockerDir, AGENT_PINS_FILE), serializePins(pins));
  } finally {
    releaseImageBuildLock();
  }
}

/** Hidden journal recording an interrupted pin update's previous and next lock texts. */
function pinsJournalPath(dockerDir: string): string {
  return join(dockerDir, ".agents.lock.aos-journal");
}

/**
 * Clears a journal left by an interrupted update. The lock file itself is written atomically and
 * only after a successful build, so it always holds a complete pin set; an image built from the
 * unpublished pins simply fails its label check until the next build, which rebuilds from the lock.
 */
export function recoverInterruptedPinUpdate(dockerDir: string = DOCKER_CONTEXT_DIR): void {
  rmSync(pinsJournalPath(dockerDir), { force: true });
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
 * Builds with `updates` applied, then publishes the new pins. The build runs first from a pin
 * snapshot held in memory (the lock file still holds the previous pins, and a journal records
 * both texts in case the process dies), and the new lock text is written atomically only after
 * the build succeeds, so the previous pins and image stay active and matching until then. The
 * whole operation holds the image-build lock, serializing it against plain builds and other
 * updates. SIGINT/SIGTERM abort the build via `signal`, skip publication, and set the process
 * exit code to 128+signal so the command still reports the interruption. A lock file edited during the build is never overwritten.
 */
export async function updateAgentPins(
  updates: ReadonlyMap<string, AgentPin>,
  build: (signal: AbortSignal) => number | Promise<number>,
  dockerDir: string = DOCKER_CONTEXT_DIR,
): Promise<number> {
  const path = join(dockerDir, AGENT_PINS_FILE);
  const clean = new Map<string, AgentPin>();
  for (const [name, pin] of updates) {
    if (!VERSION.test(pin.version)) throw new AosError(`Refusing to pin ${name} to "${pin.version}": not a version.`);
    clean.set(name, validatePin(pin, `${path}: ${name}`));
  }
  acquireImageBuildLock();
  const controller = new AbortController();
  let caughtSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    caughtSignal = signal;
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    recoverInterruptedPinUpdate(dockerDir);
    const previous = readFileSync(path, "utf8");
    const merged = new Map(readAgentPins(dockerDir));
    for (const [name, pin] of clean) merged.set(name, pin);
    const next = serializePins(merged);
    writeTextAtomic(pinsJournalPath(dockerDir), JSON.stringify({ previous, next }));
    let status: number | undefined;
    let thrown: unknown;
    let didThrow = false;
    try {
      status = await build(controller.signal);
    } catch (error) {
      didThrow = true;
      thrown = error;
    }
    const edited = !existsSync(path) || readFileSync(path, "utf8") !== previous;
    rmSync(pinsJournalPath(dockerDir), { force: true });
    if (didThrow) {
      if (edited) console.error(`aos: ${path} changed during the build, so that edit was kept.`);
      throw thrown;
    }
    if (status !== 0) {
      console.error(
        edited
          ? `aos: the image build failed and ${path} changed during the build, so that edit was kept. Restore its pins by hand if needed.`
          : `aos: the image build failed, so ${path} keeps its previous pins.`,
      );
      return status ?? 1;
    }
    if (edited) {
      throw new AosError(`${path} changed during the build, so the new pins were not published. Run "aos image build" to rebuild from the pins now in ${path}.`);
    }
    writeTextAtomic(path, next);
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    releaseImageBuildLock();
    if (caughtSignal) process.exitCode = 128 + (signalConstants.signals[caughtSignal] ?? 1);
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
