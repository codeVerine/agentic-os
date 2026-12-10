import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentName } from "./agents.ts";
import { AosError } from "./errors.ts";
import { dockerEndpointId, survivingWorktreeContainers } from "./docker.ts";
import { checkoutNewBranch, currentBranch, deleteBranch, git, gitOrEmpty } from "./git.ts";
import { assertGitMetadataMountable, type AosPaths, gitCommonDir, type ProjectLocation, sandboxName } from "./paths.ts";
import { projectKey, readRegistry, type WorktreeRecord, withRegistryLock } from "./registry.ts";
import { detectResumeIntent, extractExplicitSessionId, findWorktreeForSession, mostRecentlyUsed } from "./resume.ts";
import {
  createSessionGitDir,
  HOST_REMOTE_NAME,
  removeSessionGitDir,
  type SessionGit,
  sessionGitDirExists,
  sessionGitPaths,
} from "./sessiongit.ts";
import { assertTreehouseInstalled, leaseWorktree, liveHolderPid, returnWorktree, treehouseStatus } from "./treehouse.ts";

/** A lease `resolveWorktreeTarget` created for this launch, present only on the fresh-lease path. */
export interface FreshLease {
  readonly id: string;
  readonly leaseId: string;
  readonly poolRoot: string;
}

export interface WorktreeTarget {
  readonly hostRoot: string;
  readonly sandboxName: string;
  readonly branch: string | undefined;
  /** Directory the agent starts in, relative to `hostRoot`, POSIX separators, "" at the root. */
  readonly subdir: string;
  /** The worktree session's private git directory; absent when the agent runs in the project's own checkout. */
  readonly session?: SessionGit;
  /** Set only when this launch leased the worktree itself, so a setup failure before the agent starts can roll it back. */
  readonly freshLease?: FreshLease;
}

/**
 * Resolves where an `aos <agent>` launch should run: an existing worktree when the agent's own
 * args ask to resume or continue and one exists for this project, this checkout itself when an
 * explicit session id ran here rather than in an aos worktree, otherwise a freshly leased one.
 * Callers pass `--here` launches around this entirely; see launch.ts.
 */
export async function resolveWorktreeTarget(
  agentName: AgentName,
  agentArgs: readonly string[],
  project: ProjectLocation,
  paths: AosPaths,
  agentStateDir: string,
): Promise<WorktreeTarget> {
  assertTreehouseInstalled(agentName);
  const key = projectKey(project.root);

  if (detectResumeIntent(agentName, agentArgs)) {
    const records = readRegistry(paths, key);
    const explicitId = extractExplicitSessionId(agentName, agentArgs);
    let picked: WorktreeRecord | undefined;

    if (explicitId) {
      const found = await findWorktreeForSession(agentName, explicitId, agentStateDir, records, project.sandboxName);
      if (found.kind === "unsupported") {
        console.error(
          `aos: can't map a ${agentName} session id to a worktree automatically (no reliable per-session host index for ${agentName}); using the most recently used ${agentName} worktree for this project instead.`,
        );
        picked = mostRecentlyUsed(records, agentName);
      } else if (found.kind === "worktree") {
        picked = found.record;
      } else if (found.kind === "main-checkout") {
        console.error(`aos: ${agentName} session "${explicitId}" ran in ${project.root} itself, not in an aos worktree; resuming it there.`);
        return { hostRoot: project.root, sandboxName: project.sandboxName, branch: undefined, subdir: project.subdir };
      } else {
        console.error(`aos: no aos worktree for this project has a ${agentName} session "${explicitId}"; leasing a new worktree.`);
      }
    } else {
      picked = mostRecentlyUsed(records, agentName);
    }

    if (picked) {
      const claim = await claimWorktree(paths, key, picked.id, project.root);
      if (claim.kind === "claimed") {
        const { record } = claim;
        const session = await ensureSessionGitDir(paths, key, record, project.root);
        return {
          hostRoot: record.worktreePath,
          sandboxName: record.sandboxName,
          branch: record.branch,
          subdir: record.subdir ?? "",
          session,
        };
      }
      console.error(
        claim.kind === "ended"
          ? `aos: the treehouse lease of that ${agentName} worktree ended outside aos, so its folder may belong to another session now; leasing a new one.`
          : `aos: the worktree for that ${agentName} session is gone from disk; leasing a new one.`,
      );
    } else if (!explicitId) console.error(`aos: no existing ${agentName} worktree found for this project yet; leasing a new one.`);
  }

  if (dockerEndpointId() === undefined) {
    throw new AosError(
      "Could not establish the Docker endpoint identity (docker context inspect failed), so aos cannot record which daemon this worktree's containers will run on. Fix the Docker CLI/context configuration and retry.",
    );
  }
  const holder = `aos-${process.pid}`;
  mkdirSync(paths.treehouse, { recursive: true });
  const lease = leaseWorktree(project.root, holder, paths.treehouse);
  const id = newId();
  const branch = `aos/${agentName}/${id}`;
  const session = sessionGitPaths(paths, key, id);
  let branchCreated = false;
  try {
    const baseRev = git(project.root, "rev-parse", "HEAD");
    checkoutNewBranch(lease.path, branch, baseRev);
    branchCreated = true;
    assertGitMetadataMountable(lease.path);
    createSessionGitDir({ mainRoot: project.root, commonDir: gitCommonDir(project.root), worktreePath: lease.path, session, branch, baseRev });
    const record: WorktreeRecord = {
      id,
      agent: agentName,
      branch,
      worktreePath: lease.path,
      sandboxName: sandboxName(project.name, `${key}::${branch}`),
      subdir: project.subdir,
      poolRoot: paths.treehouse,
      importedTip: baseRev,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      leaseId: lease.leaseId,
      dockerEndpoint: dockerEndpointId(),
      activePid: process.pid,
    };
    await withRegistryLock(paths, key, (records) => ({ records: [...records, record], value: undefined }));
    return {
      hostRoot: record.worktreePath,
      sandboxName: record.sandboxName,
      branch: record.branch,
      subdir: project.subdir,
      session,
      freshLease: { id, leaseId: lease.leaseId, poolRoot: paths.treehouse },
    };
  } catch (error) {
    removeSessionGitDir(session);
    releaseUnregisteredLease(project.root, lease, paths.treehouse, branchCreated ? branch : undefined);
    throw error;
  }
}

type Claim = { readonly kind: "claimed"; readonly record: WorktreeRecord } | { readonly kind: "ended" } | { readonly kind: "gone" };

/**
 * Checks that a recorded worktree is free and still this session's, and marks it in use by this process,
 * all under the registry lock so two resumes (or a resume and `aos worktree rm`) never both take it.
 * Throws when another aos process runs in it, or when treehouse cannot confirm that the lease and the
 * branch checked out are the ones aos recorded: guessing could put an old conversation into the files
 * of whichever session treehouse gave the folder to since.
 */
async function claimWorktree(paths: AosPaths, key: string, id: string, projectRoot: string): Promise<Claim> {
  return withRegistryLock(paths, key, (records): { records: WorktreeRecord[]; value: Claim } => {
    const record = records.find((r) => r.id === id);
    if (!record || !existsSync(record.worktreePath)) return { records, value: { kind: "gone" } };
    const status = treehouseStatus(projectRoot, [record.poolRoot]);
    const pid = liveHolderPid(record, status);
    if (pid !== undefined) {
      throw new AosError(
        `The ${record.agent} worktree ${record.id} (${record.branch}) is in use by running aos process ${pid}. Exit that session first, or start a new one without a resume flag.`,
      );
    }
    const cannotVerify = (why: string): AosError =>
      new AosError(`Cannot resume ${record.branch}: ${why}, so aos cannot verify that ${record.worktreePath} is still its worktree. Fix that, or start a new session without a resume flag.`);
    if (status === undefined) throw cannotVerify("treehouse status is unavailable");
    const entry = status.find((e) => e.path === record.worktreePath);
    if (entry === undefined) throw cannotVerify("treehouse does not list that folder in this project's pool");
    if (entry.lease_id !== record.leaseId) return { records, value: { kind: "ended" } };
    // Upgrade a legacy record before checking or launching on it: resolve the identity this
    // process will actually use (pinned) and persist it, or refuse as unknown.
    if (record.dockerEndpoint === undefined) {
      const resolvedEndpoint = dockerEndpointId();
      if (resolvedEndpoint === undefined) {
        throw cannotVerify("Docker state for containers of this worktree could not be confirmed (no endpoint was recorded with the lease and the current Docker identity could not be established)");
      }
      record.dockerEndpoint = resolvedEndpoint;
    }
    const survivors = survivingWorktreeContainers(record.id, record.dockerEndpoint);
    if (survivors === undefined) throw cannotVerify("Docker state for containers of this worktree could not be confirmed (the Docker endpoint recorded with the lease is changed or unreachable)");
    if (survivors.length > 0) throw cannotVerify(`container(s) ${survivors.join(", ")} from an earlier launch are still running against this worktree`);
    const branch = currentBranch(record.worktreePath);
    if (branch !== record.branch) {
      throw cannotVerify(`the folder is not on its branch (${branch === "" ? "a detached HEAD" : branch} is checked out there)`);
    }
    record.lastUsedAt = new Date().toISOString();
    record.activePid = process.pid;
    return { records, value: { kind: "claimed", record } };
  });
}

/**
 * The container directory the agent starts in: the launch directory's counterpart inside the
 * mounted checkout, or its root when that subdirectory does not exist there (an untracked or
 * ignored directory, or one newer than the worktree's commit).
 */
export function containerWorkdir(sandboxProjectRoot: string, hostRoot: string, subdir: string): string {
  if (!subdir) return sandboxProjectRoot;
  if (statSync(join(hostRoot, subdir), { throwIfNoEntry: false })?.isDirectory()) return `${sandboxProjectRoot}/${subdir}`;
  console.error(`aos: ${subdir} does not exist in ${hostRoot}; starting the agent at the worktree root instead.`);
  return sandboxProjectRoot;
}

/**
 * The session's private git directory for a resumed worktree. A record from before private git
 * directories has none yet, so one is made from the branch's current tip on the Mac, which is also what
 * the session's imports then continue from.
 */
async function ensureSessionGitDir(paths: AosPaths, key: string, record: WorktreeRecord, projectRoot: string): Promise<SessionGit> {
  const session = sessionGitPaths(paths, key, record.id);
  if (sessionGitDirExists(session)) {
    if (!existsSync(session.gitFile)) writeFileSync(session.gitFile, `gitdir: ${session.gitDir}\n`);
    const target = record.importBranch ?? record.branch;
    const hostTip = gitOrEmpty(projectRoot, "rev-parse", "--verify", "--quiet", `refs/heads/${target}`);
    if (record.importedTip !== undefined && hostTip !== "" && hostTip !== record.importedTip) {
      console.error(
        `aos: ${target} has commits made on the Mac since the session's last import. They are in the session as ${HOST_REMOTE_NAME}/${target}; session commits that do not include them are imported as ${target}-<n>.`,
      );
    }
    return session;
  }
  const commonDir = gitCommonDir(projectRoot);
  const tip = git(projectRoot, "rev-parse", "--verify", `refs/heads/${record.branch}`);
  createSessionGitDir({ mainRoot: projectRoot, commonDir, worktreePath: record.worktreePath, session, branch: record.branch, baseRev: tip });
  await withRegistryLock(paths, key, (records) => {
    const stored = records.find((r) => r.id === record.id);
    if (stored) stored.importedTip = tip;
    return { records, value: undefined };
  });
  console.error(`aos: ${record.branch} now runs with a private git directory, started from its current commit ${tip.slice(0, 7)}.`);
  return session;
}

/**
 * Undoes a lease this launch created when later setup failed before the agent started, mirroring
 * normal worktree removal under the registry lock: verify the recorded lease is still the fresh
 * one, return it first, and only then remove the private git directory, delete the branch, and
 * drop the record. A failed return therefore retains the record (and gitdir) for a later
 * `aos worktree rm` instead of orphaning the pool slot. A target without `freshLease` (a claimed
 * or existing worktree) is left untouched, so a failed resume never returns a lease that predates
 * the launch. Failures are reported, never thrown, so they cannot mask the setup error that
 * triggered the rollback.
 */
export async function rollbackFreshWorktree(paths: AosPaths, key: string, mainRoot: string, target: WorktreeTarget): Promise<void> {
  const fresh = target.freshLease;
  if (!fresh || !target.branch || !target.session) return;
  const { session, branch } = target;
  try {
    await withRegistryLock(paths, key, (records) => {
      const record = records.find((r) => r.id === fresh.id);
      if (!record) return { records, value: undefined };
      if (record.leaseId !== fresh.leaseId || record.worktreePath !== target.hostRoot) {
        console.error(`aos: cleanup after a failed launch: registry record ${fresh.id} no longer matches the fresh lease; leaving it alone`);
        return { records, value: undefined };
      }
      // A container from this launch may still be writing to the worktree (for example the Docker
      // CLI disconnected during start and removal failed): return nothing until it is confirmed
      // gone, or unconfirmed. Throwing retains the record for a later retry.
      const survivors = survivingWorktreeContainers(fresh.id, record.dockerEndpoint);
      if (survivors === undefined) throw new Error(`Docker state for containers of worktree ${fresh.id} could not be confirmed (endpoint changed or unreachable); lease retained`);
      if (survivors.length > 0) throw new Error(`container(s) ${survivors.join(", ")} from this launch are still running against worktree ${fresh.id}`);
      returnWorktree(record.worktreePath, fresh.leaseId, fresh.poolRoot);
      try {
        removeSessionGitDir(session);
      } catch (error) {
        console.error(`aos: cleanup after a failed launch: ${(error as Error).message}`);
      }
      try {
        deleteBranch(mainRoot, branch, true);
      } catch (error) {
        console.error(`aos: cleanup after a failed launch: ${(error as Error).message}`);
      }
      return { records: records.filter((r) => r.id !== fresh.id), value: undefined };
    });
  } catch (error) {
    console.error(`aos: cleanup after a failed launch: ${(error as Error).message}`);
  }
}

/** Undoes a lease whose setup failed before it was registered, so the pool never leaks it. */
function releaseUnregisteredLease(mainRoot: string, lease: { path: string; leaseId: string }, poolRoot: string, branch: string | undefined): void {
  const steps = [() => returnWorktree(lease.path, lease.leaseId, poolRoot)];
  if (branch) steps.push(() => deleteBranch(mainRoot, branch, true));
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      console.error(`aos: cleanup after a failed launch: ${(error as Error).message}`);
    }
  }
}

function newId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}
