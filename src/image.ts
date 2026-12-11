import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AGENT_NAMES, AGENT_SPECS, agentSpec, isAgentName, type AgentPin, type AgentSpec } from "./agents.ts";
import { acquireImageBuildLock, AGENTS_LABEL, AGENT_PINS_FILE, assertAllowedDockerBuildArgs, buildImage, CONTEXT_HASH_LABEL, contextHash, daemonHostKey, dockerSync, DOCKER_CONTEXT_DIR, imageConfig, imageInspection, imagePresent, lookupImage, imageProblem, IMAGE, parseAgentsLabel, releaseImageBuildLock, type HostIds, type ImageConfig } from "./docker.ts";
import { generateDockerfile, TEMPLATE_FILE } from "./dockerfile.ts";
import { AosError } from "./errors.ts";
import { readAgentPins, serializePins, validatePin, VERSION, writePinsAtomic } from "./imageUpdate.ts";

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
export function assertImageReady(ids: HostIds, spec?: AgentSpec, dockerDir: string = DOCKER_CONTEXT_DIR): ReadyImage {
  const inspected = imageInspection();
  const problem = imageProblem(inspected?.config, ids, (agents) => expectedImageHash(agents, dockerDir));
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

/** Hidden journal recording an interrupted pin update: the previous lock text and image ID, and its candidate. */
function pinsJournalPath(dockerDir: string): string {
  return join(dockerDir, ".agents.lock.aos-journal");
}

interface PinJournal {
  readonly previous: string;
  readonly next: string;
  readonly previousId?: string;
  readonly candidateTag: string;
  readonly daemonHost: string;
  readonly hash: string;
  readonly agents: string;
  readonly phase: "building" | "verified";
  readonly candidateId?: string;
}

function removeImageTag(tag: string): void {
  dockerSync(["image", "rm", tag]);
}

function retagImage(id: string): boolean {
  return dockerSync(["tag", id, IMAGE]).ok;
}

/**
 * Conservatively settles a journaled pin update interrupted by a crash, under the image-build
 * lock. It never completes a publication; when in doubt it keeps the old pins, restores the old
 * image tag if the candidate was already retagged, preserves the journal for a later attempt on
 * the right daemon, and tells the user to rerun `aos image update`. Cases:
 * - journal for another daemon: preserve it untouched (that daemon's recovery comes first).
 * - pins already published (lock holds the new text): consistent, just clear the journal.
 * - lock file edited since: the edit wins, clear the journal.
 * - publication never reached the tag: drop the candidate tag and journal; old pair intact.
 * - candidate was retagged but pins were not published: retag the recorded previous image back
 *   (or remove the tag when there was none), so the old pair is consistent again.
 * - anything ambiguous (daemon unreachable, previous image gone): preserve or clear only as
 *   noted inline, and warn to rerun `aos image update`.
 */
function recoverJournal(dockerDir: string): void {
  const journalPath = pinsJournalPath(dockerDir);
  if (!existsSync(journalPath)) return;
  let journal: PinJournal;
  try {
    journal = JSON.parse(readFileSync(journalPath, "utf8")) as PinJournal;
  } catch {
    rmSync(journalPath, { force: true });
    return;
  }
  if (journal.daemonHost !== daemonHostKey()) {
    console.error(
      `aos: an interrupted image update belongs to another Docker daemon (${journal.daemonHost}); leaving it for recovery there. Run "aos image update" on that daemon to settle it.`,
    );
    return;
  }
  const lockPath = join(dockerDir, AGENT_PINS_FILE);
  let currentText: string;
  try {
    currentText = readFileSync(lockPath, "utf8");
  } catch {
    console.error(`aos: an interrupted image update could not be checked (${lockPath} unreadable); rerun "aos image update" to settle it.`);
    return;
  }
  if (currentText === journal.next || currentText !== journal.previous) {
    rmSync(journalPath, { force: true });
    return;
  }
  const current = lookupImage();
  if (current.status === "unavailable") {
    console.error(`aos: an interrupted image update could not be checked (Docker unavailable); its journal was kept. Rerun "aos image update" to settle it.`);
    return;
  }
  const retagged =
    current.status === "ok" &&
    ((journal.candidateId !== undefined && current.id === journal.candidateId) ||
      (journal.phase === "verified" &&
        current.config.Labels?.[CONTEXT_HASH_LABEL] === journal.hash &&
        current.config.Labels?.[AGENTS_LABEL] === journal.agents));
  if (!retagged) {
    removeImageTag(journal.candidateTag);
    rmSync(journalPath, { force: true });
    return;
  }
  // The candidate became the current tag but the new pins were never published: roll the tag back.
  if (journal.previousId !== undefined) {
    const previous = lookupImage(journal.previousId);
    if (previous.status === "unavailable") {
      console.error(`aos: an interrupted image update could not be rolled back (Docker unavailable); its journal was kept. Rerun "aos image update" to settle it.`);
      return;
    }
    if (previous.status === "missing") {
      console.error(`aos: an interrupted image update left the new image tagged with the old pins, and the previous image is gone. Rerun "aos image update" to rebuild a matching pair.`);
      removeImageTag(journal.candidateTag);
      rmSync(journalPath, { force: true });
      return;
    }
    retagImage(journal.previousId);
  } else {
    removeImageTag(IMAGE);
  }
  console.error(`aos: an interrupted image update was rolled back to the previous image and pins. Rerun "aos image update" to retry it.`);
  removeImageTag(journal.candidateTag);
  rmSync(journalPath, { force: true });
}

export interface BuildAgentImageOptions {
  /** New pins to publish together with the built image (an image update). Validated and merged here. */
  readonly pinUpdates?: ReadonlyMap<string, AgentPin>;
  readonly dockerDir?: string;
}

/**
 * The one image transaction, under the daemon-scoped image-build lock for its whole duration:
 * recover any interrupted update, snapshot the pins (applying `pinUpdates` in memory), resolve the
 * agent list from the current image inside the lock, generate the Dockerfile from that snapshot,
 * build it under a candidate tag, verify the candidate's labels, then publish by retagging the
 * candidate as the current image and (for an update) atomically writing the new pins, journaling
 * the verified candidate so a crash during publication is completed by the next build. Until
 * publication the previous image and pins stay active and matching; a failed or interrupted build
 * changes neither. Returns docker's exit status.
 */
export async function buildAgentImage(
  ids: HostIds,
  requested: string | undefined,
  dockerArgs: readonly string[],
  options: BuildAgentImageOptions = {},
): Promise<number> {
  const dockerDir = options.dockerDir ?? DOCKER_CONTEXT_DIR;
  const lockPath = join(dockerDir, AGENT_PINS_FILE);
  const journalPath = pinsJournalPath(dockerDir);
  acquireImageBuildLock();
  try {
    recoverJournal(dockerDir);
    const previousText = readFileSync(lockPath, "utf8");
    const snapshot = new Map(readAgentPins(dockerDir));
    const publishing = options.pinUpdates !== undefined;
    if (options.pinUpdates) {
      for (const [name, pin] of options.pinUpdates) {
        if (!VERSION.test(pin.version)) throw new AosError(`Refusing to pin ${name} to "${pin.version}": not a version.`);
        snapshot.set(name, validatePin(pin, `${lockPath}: ${name}`));
      }
    }
    const nextText = serializePins(snapshot);
    const currentAgents = parseAgentsLabel(imageConfig()?.Labels?.[AGENTS_LABEL]);
    const { specs, dropped } = resolveImageAgents(requested, currentAgents);
    for (const name of dropped) {
      console.error(`aos: the current image has agent "${name}", which this aos does not know; leaving it out.`);
    }
    console.error(`aos: building ${IMAGE} with agents: ${specs.map((spec) => spec.name).join(", ")}`);
    const dockerfile = generateDockerfile(readTemplate(dockerDir), specs, snapshot, dockerDir);
    const labels: Record<string, string> = {
      [CONTEXT_HASH_LABEL]: contextHash(dockerfile, dockerDir),
      [AGENTS_LABEL]: specs.map((spec) => spec.name).join(","),
    };
    const candidateTag = `aos-dev:candidate-${process.pid}-${randomBytes(4).toString("hex")}`;
    const before = lookupImage();
    const journal: PinJournal = {
      previous: previousText,
      next: nextText,
      previousId: before.status === "ok" ? before.id : undefined,
      candidateTag,
      daemonHost: daemonHostKey(),
      hash: labels[CONTEXT_HASH_LABEL]!,
      agents: labels[AGENTS_LABEL]!,
      phase: "building",
    };
    if (publishing) writePinsAtomic(journalPath, JSON.stringify(journal));
    const cleanupCandidate = (): void => {
      removeImageTag(candidateTag);
      if (publishing) rmSync(journalPath, { force: true });
    };
    let status: number;
    try {
      status = await buildImage(ids, dockerfile, labels, dockerArgs, candidateTag);
    } catch (error) {
      cleanupCandidate();
      throw error;
    }
    if (status !== 0) {
      cleanupCandidate();
      if (publishing && (!existsSync(lockPath) || readFileSync(lockPath, "utf8") !== previousText)) {
        console.error(`aos: the image build failed and ${lockPath} changed during the build, so that edit was kept.`);
      }
      return status;
    }
    const candidate = imageInspection(candidateTag);
    if (
      !candidate ||
      candidate.config.Labels?.[CONTEXT_HASH_LABEL] !== labels[CONTEXT_HASH_LABEL] ||
      candidate.config.Labels?.[AGENTS_LABEL] !== labels[AGENTS_LABEL]
    ) {
      cleanupCandidate();
      throw new AosError(
        `Candidate image ${candidateTag} does not carry the expected labels (${AGENTS_LABEL}=${labels[AGENTS_LABEL]}, ${CONTEXT_HASH_LABEL}=${labels[CONTEXT_HASH_LABEL]}); another process may have replaced it. Run "aos image build" again.`,
      );
    }
    if (!existsSync(lockPath) || readFileSync(lockPath, "utf8") !== previousText) {
      cleanupCandidate();
      throw new AosError(`${lockPath} changed during the build, so the new image was not published. Run "aos image build" to rebuild from the pins now in ${lockPath}.`);
    }
    if (publishing) {
      writePinsAtomic(journalPath, JSON.stringify({ ...journal, phase: "verified", candidateId: candidate.id }));
    }
    if (!retagImage(candidate.id)) {
      throw new AosError(`Docker built ${candidateTag} but could not tag it as ${IMAGE}; the previous image and pins are unchanged.`);
    }
    if (publishing) {
      writePinsAtomic(lockPath, nextText);
      rmSync(journalPath, { force: true });
    }
    removeImageTag(candidateTag);
    return 0;
  } finally {
    releaseImageBuildLock();
  }
}
