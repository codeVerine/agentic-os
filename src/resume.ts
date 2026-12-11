import { agentSpec, type AgentName } from "./agents.ts";
import type { WorktreeRecord } from "./registry.ts";

/** Where an explicit session id's conversation lives, as far as aos can tell from the host. */
export type SessionLocation =
  | { readonly kind: "worktree"; readonly record: WorktreeRecord }
  | { readonly kind: "main-checkout" }
  | { readonly kind: "not-found" }
  | { readonly kind: "unsupported" };

/**
 * Whether this agent's own args ask it to resume or continue a prior conversation. Every agent
 * scopes that lookup to its current working directory, so landing the launch in the right
 * worktree is enough; aos does not need to parse or track individual session ids.
 */
export function detectResumeIntent(agent: AgentName, args: readonly string[]): boolean {
  return agentSpec(agent).resume.detect(args);
}

export function mostRecentlyUsed(records: readonly WorktreeRecord[], agent: AgentName): WorktreeRecord | undefined {
  return records.filter((r) => r.agent === agent).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))[0];
}

/** The session id named on an explicit resume/session argument, if any. */
export function extractExplicitSessionId(agent: AgentName, args: readonly string[]): string | undefined {
  return agentSpec(agent).resume.explicitSessionId(args);
}

/**
 * Finds which of this project's worktrees, or its own checkout (`mainSandboxName`, as used by
 * `--here` and by launches from before worktree support), holds a given session id, by searching that
 * agent's own history under its aos secrets/state directory on the host - the same place a launch
 * mounts into the container. Agents with no reliable per-session host index are reported as
 * unsupported rather than guessed at.
 */
export async function findWorktreeForSession(
  agent: AgentName,
  sessionId: string,
  agentStateDir: string,
  records: readonly WorktreeRecord[],
  mainSandboxName: string,
): Promise<SessionLocation> {
  const find = agentSpec(agent).resume.sessionContainerDir;
  if (!find) return { kind: "unsupported" };
  const containerDir = await find(agentStateDir, sessionId);
  if (containerDir === undefined) return { kind: "not-found" };
  const holds = (name: string): boolean => containerDir.includes(name.slice(-8));
  const record = records.find((r) => r.agent === agent && holds(r.sandboxName));
  if (record) return { kind: "worktree", record };
  return holds(mainSandboxName) ? { kind: "main-checkout" } : { kind: "not-found" };
}
