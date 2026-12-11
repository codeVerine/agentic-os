import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES, AGENT_SPECS, agentSpec, isAgentName, type AgentSpec } from "./agents.ts";
import { AGENTS_LABEL, buildImage, CONTEXT_HASH_LABEL, contextHash, DOCKER_CONTEXT_DIR, imageConfig, imageProblem, IMAGE, parseAgentsLabel, type HostIds, type ImageConfig } from "./docker.ts";
import { generateDockerfile, TEMPLATE_FILE } from "./dockerfile.ts";
import { AosError } from "./errors.ts";
import { readAgentPins } from "./imageUpdate.ts";

const IMAGE_USAGE = "Usage: aos image build [--agents=<list>] [docker build args] | aos image update [--check] [--yes]";

function readTemplate(): string {
  return readFileSync(join(DOCKER_CONTEXT_DIR, TEMPLATE_FILE), "utf8");
}

/** The selected specs in registry order. Unknown names throw (agentSpec). */
export function specsFor(names: readonly string[]): AgentSpec[] {
  const wanted = new Set(names.map((name) => agentSpec(name).name));
  return AGENT_SPECS.filter((spec) => wanted.has(spec.name));
}

/** The generated Dockerfile for these agents, from docker/Dockerfile.template and docker/agents.lock.json. */
export function dockerfileFor(names: readonly string[]): string {
  return generateDockerfile(readTemplate(), specsFor(names), readAgentPins(), DOCKER_CONTEXT_DIR);
}

/** The context hash an image with these agents must carry, or undefined when a name is unknown. */
export function expectedImageHash(names: readonly string[]): string | undefined {
  if (names.some((name) => !isAgentName(name))) return undefined;
  return contextHash(dockerfileFor(names));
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

/** Checks the image like the old assertImageMatchesHost, then (when `spec` is given) that the agent is in it. */
export function assertImageReady(ids: HostIds, spec?: AgentSpec): ImageConfig {
  const config = imageConfig();
  const problem = imageProblem(config, ids, expectedImageHash);
  if (problem) throw new AosError(problem);
  if (spec && config) {
    const agents = parseAgentsLabel(config.Labels?.[AGENTS_LABEL]) ?? [];
    const missing = missingAgentProblem(agents, spec);
    if (missing) throw new AosError(missing);
  }
  return config!;
}

/** Splits `aos image build` args into the --agents value and the docker build args. */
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
    } else if (arg === "-f" || arg === "--file" || arg.startsWith("-f=") || arg.startsWith("--file=")) {
      throw new AosError("aos generates the Dockerfile from docker/Dockerfile.template, so -f/--file is not supported.");
    } else {
      dockerArgs.push(arg);
    }
  }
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

/** Generates the Dockerfile, stamps the labels, and runs docker build. Returns docker's exit status. */
export function buildAgentImage(ids: HostIds, specs: readonly AgentSpec[], dockerArgs: readonly string[]): number {
  const dockerfile = generateDockerfile(readTemplate(), specs, readAgentPins(), DOCKER_CONTEXT_DIR);
  const labels: Record<string, string> = {
    [CONTEXT_HASH_LABEL]: contextHash(dockerfile),
    [AGENTS_LABEL]: specs.map((spec) => spec.name).join(","),
  };
  return buildImage(ids, dockerfile, labels, dockerArgs);
}
