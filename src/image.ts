import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES, AGENT_SPECS, agentSpec, isAgentName, type AgentSpec } from "./agents.ts";
import { acquireImageBuildLock, AGENTS_LABEL, assertAllowedDockerBuildArgs, buildImage, CONTEXT_HASH_LABEL, contextHash, DOCKER_CONTEXT_DIR, imageConfig, imageInspection, imagePresent, imageProblem, IMAGE, isImageBuildLockHeld, parseAgentsLabel, releaseImageBuildLock, type HostIds, type ImageConfig } from "./docker.ts";
import { generateDockerfile, TEMPLATE_FILE } from "./dockerfile.ts";
import { AosError } from "./errors.ts";
import { readAgentPins, recoverInterruptedPinUpdate } from "./imageUpdate.ts";

const IMAGE_USAGE = "Usage: aos image build [--agents=<list>] [docker build args] | aos image update [--check] [--yes]";

function readTemplate(dockerDir: string = DOCKER_CONTEXT_DIR): string {
  const path = join(dockerDir, TEMPLATE_FILE);
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new AosError(`${path} is missing or unreadable (${(error as Error).message}).`);
  }
}

/** The selected specs in registry order. Unknown names throw (agentSpec). */
export function specsFor(names: readonly string[]): AgentSpec[] {
  const wanted = new Set(names.map((name) => agentSpec(name).name));
  return AGENT_SPECS.filter((spec) => wanted.has(spec.name));
}

/** The generated Dockerfile for these agents, from docker/Dockerfile.template and docker/agents.lock.json. */
export function dockerfileFor(names: readonly string[], dockerDir: string = DOCKER_CONTEXT_DIR): string {
  return generateDockerfile(readTemplate(dockerDir), specsFor(names), readAgentPins(dockerDir), dockerDir);
}

/** The context hash an image with these agents must carry, or undefined when a name is unknown. */
export function expectedImageHash(names: readonly string[], dockerDir: string = DOCKER_CONTEXT_DIR): string | undefined {
  if (names.some((name) => !isAgentName(name))) return undefined;
  return contextHash(dockerfileFor(names, dockerDir), dockerDir);
}

/** The labels `aos image build` stamps: aos.context-hash and aos.agents. Tests use it for fake images. */
export function imageLabels(names: readonly string[]): Record<string, string> {
  const hash = expectedImageHash(names);
  if (hash === undefined) throw new AosError(`Unknown agent in: ${names.join(", ")}.`);
  return {
    [CONTEXT_HASH_LABEL]: hash,
    [AGENTS_LABEL]: specsFor(names)
      .map((spec) => spec.name)
      .join(","),
  };
}

/** The `aos image build --agents=...` command that adds `name` to an image that has `current`. */
export function addAgentCommand(current: readonly string[], name: string): string {
  const all = AGENT_SPECS.filter((spec) => spec.name === name || current.includes(spec.name)).map((spec) => spec.name);
  return `aos image build --agents=${all.join(",")}`;
}

/** Why `spec` cannot run in an image with `imageAgents`, or undefined when it is there. */
export function missingAgentProblem(imageAgents: readonly string[], spec: AgentSpec): string | undefined {
  if (imageAgents.includes(spec.name)) return undefined;
  return `Agent ${spec.name} is not in image ${IMAGE} (it has: ${imageAgents.join(", ")}). Run "${addAgentCommand(imageAgents, spec.name)}" to add it.`;
}

export interface ReadyImage {
  readonly config: ImageConfig;
  /** The validated image's immutable ID: run this, not the mutable tag. */
  readonly id: string;
}

/**
 * Checks the image like the old assertImageMatchesHost, then (when `spec` is given) that the agent
 * is in it. Reads the ID and config in one inspect and returns the ID, so callers can run the exact
 * image that was validated.
 */
export function assertImageReady(ids: HostIds, spec?: AgentSpec): ReadyImage {
  const inspected = imageInspection();
  const problem = imageProblem(inspected?.config, ids, expectedImageHash);
  if (problem) throw new AosError(problem);
  const config = inspected!.config;
  if (spec) {
    const agents = parseAgentsLabel(config.Labels?.[AGENTS_LABEL]) ?? [];
    const missing = missingAgentProblem(agents, spec);
    if (missing) throw new AosError(missing);
  }
  return { config, id: inspected!.id };
}

/** Refuses to start when the validated image ID is no longer present (e.g. the tag was rebuilt and the old image pruned). */
export function assertImageStillAvailable(ready: ReadyImage): void {
  if (!imagePresent(ready.id)) {
    throw new AosError(`Image ${IMAGE} (${ready.id}) is no longer available; it was validated a moment ago but has since been removed. Run "aos image build" and launch again.`);
  }
}

/**
 * Splits `aos image build` args into the --agents value and the docker build args. Docker options
 * are allowlisted (see assertAllowedDockerBuildArgs): anything that could replace aos's
 * Dockerfile, contexts, labels, tag or stages is refused here, before any build starts.
 */
export function parseImageBuildArgs(args: readonly string[]): { readonly agents: string | undefined; readonly dockerArgs: string[] } {
  let agents: string | undefined;
  const dockerArgs: string[] = [];
  for (const arg of args) {
    if (arg.startsWith("--agents=")) {
      if (agents !== undefined) throw new AosError("Give --agents once.");
      agents = arg.slice("--agents=".length);
      if (agents === "") throw new AosError(IMAGE_USAGE);
    } else if (arg === "--agents") {
      throw new AosError(IMAGE_USAGE);
    } else {
      dockerArgs.push(arg);
    }
  }
  assertAllowedDockerBuildArgs(dockerArgs);
  return { agents, dockerArgs };
}

/** The agents to build (section 5.2). `dropped` lists names from the current image that aos no longer knows. */
export function resolveImageAgents(
  requested: string | undefined,
  current: readonly string[] | undefined,
): { readonly specs: AgentSpec[]; readonly dropped: string[] } {
  const dropped: string[] = [];
  let names: string[];
  if (requested !== undefined) {
    const parts = requested
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
    if (parts.length === 0) throw new AosError(IMAGE_USAGE);
    const selected = new Set<string>();
    for (const part of parts) {
      if (part === "default") {
        for (const spec of AGENT_SPECS) if (spec.image.default) selected.add(spec.name);
      } else if (part === "all") {
        for (const spec of AGENT_SPECS) selected.add(spec.name);
      } else {
        try {
          agentSpec(part);
        } catch {
          throw new AosError(
            `Unknown agent "${part}" in --agents. Expected agent names (${AGENT_NAMES.join(", ")}), "default" or "all".`,
          );
        }
        selected.add(part);
      }
    }
    names = [...selected];
  } else if (current !== undefined) {
    names = [];
    for (const name of current) {
      if (isAgentName(name)) names.push(name);
      else dropped.push(name);
    }
    if (names.length === 0) names = AGENT_SPECS.filter((spec) => spec.image.default).map((spec) => spec.name);
  } else {
    names = AGENT_SPECS.filter((spec) => spec.image.default).map((spec) => spec.name);
  }
  return { specs: AGENT_SPECS.filter((spec) => names.includes(spec.name)), dropped };
}

/**
 * Generates the Dockerfile, stamps the labels, and runs docker build under the image-build lock
 * (one pin snapshot for the whole build; plain builds serialize against updates). On success it
 * verifies the tag now carries exactly these labels before reporting success. Returns docker's
 * exit status.
 */
export async function buildAgentImage(
  ids: HostIds,
  specs: readonly AgentSpec[],
  dockerArgs: readonly string[],
  signal?: AbortSignal,
): Promise<number> {
  const outermost = !isImageBuildLockHeld();
  acquireImageBuildLock();
  try {
    // A plain build supersedes an interrupted update's journal; an update calling us from inside
    // its lock wrote that journal itself and must keep it until publication.
    if (outermost) recoverInterruptedPinUpdate();
    const dockerfile = generateDockerfile(readTemplate(), specs, readAgentPins(), DOCKER_CONTEXT_DIR);
    const labels: Record<string, string> = {
      [CONTEXT_HASH_LABEL]: contextHash(dockerfile),
      [AGENTS_LABEL]: specs.map((spec) => spec.name).join(","),
    };
    const status = await buildImage(ids, dockerfile, labels, dockerArgs, signal);
    if (status !== 0) return status;
    const config = imageConfig();
    if (config?.Labels?.[CONTEXT_HASH_LABEL] !== labels[CONTEXT_HASH_LABEL] || config?.Labels?.[AGENTS_LABEL] !== labels[AGENTS_LABEL]) {
      throw new AosError(
        `Image ${IMAGE} was built but does not carry the expected labels (${AGENTS_LABEL}=${labels[AGENTS_LABEL]}, ${CONTEXT_HASH_LABEL}=${labels[CONTEXT_HASH_LABEL]}); another process may have replaced it. Run "aos image build" again.`,
      );
    }
    return 0;
  } finally {
    releaseImageBuildLock();
  }
}
