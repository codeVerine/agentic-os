import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentSpec } from "./agents.ts";
import { attach, execArgs, type Mount, newLaunchId, sessionEnv, setGitIdentity, startContainer, writeEnvFile } from "./container.ts";
import { applyDefaults } from "./defaults.ts";
import { assertImageMatchesHost, hostIds, IMAGE, removeLaunchContainers, SANDBOX_HOME } from "./docker.ts";
import { AosError } from "./errors.ts";
import { cleanupOnExit } from "./exit.ts";
import { gitOrEmpty, safeDirectoryEnv } from "./git.ts";
import { prepareGithubAccess } from "./github.ts";
import { sandboxTuning } from "./hardening.ts";
import { hookRunnerProblems } from "./hookrunners.ts";
import { terminalEnv } from "./hostenv.ts";
import {
  type AosPaths,
  assertInitialised,
  gitCommonDir,
  locateProject,
  type ProjectLocation,
  sharedGitDirMount,
} from "./paths.ts";
import { projectKey } from "./registry.ts";
import { ensureAgentStateDirs, readSecretsEnv, selectAgentEnv } from "./secrets.ts";
import {
  describeImport,
  HOST_REMOTE_NAME,
  readSessionHeadBranch,
  readSessionTip,
  type SessionGit,
  sessionGitMounts,
  syncSession,
  watchForChange,
} from "./sessiongit.ts";
import { containerWorkdir, resolveWorktreeTarget } from "./worktree.ts";

const SANDBOX_PROJECTS_DIR = `${SANDBOX_HOME}/projects`;
/** Container path of the launch's GitHub token spool directory. */
const CONTAINER_SPOOL_DIR = "/mnt/aos-github";

export interface LaunchOptions {
  readonly paths: AosPaths;
  readonly cwd: string;
  /** The host environment aos was started with, before it was scrubbed. */
  readonly hostEnv: NodeJS.ProcessEnv;
}

export async function launchAgent(spec: AgentSpec, rawArgs: readonly string[], options: LaunchOptions): Promise<number> {
  const { paths } = options;
  const here = rawArgs.includes("--here");
  const agentArgs = rawArgs.filter((arg) => arg !== "--here");
  const project = locateProject(options.cwd);
  assertCommittedGitRepo(project);
  assertInitialised(paths);
  const ids = hostIds();
  const image = assertImageMatchesHost(ids);
  const toolchain = image.Labels?.["aos.npm-toolchain"];
  if (!toolchain || !/^linux-(?:amd64|arm64)-bookworm-node\d+\.\d+\.\d+$/.test(toolchain)) {
    throw new AosError(`Image ${IMAGE} has no valid aos.npm-toolchain label. Run "aos image build" again.`);
  }
  const developerTools = join(paths.developerTools, toolchain);
  mkdirSync(developerTools, { recursive: true });
  mkdirSync(join(developerTools, "bin"), { recursive: true });

  const agentDir = ensureAgentStateDirs(paths.secrets, spec);
  for (const defaults of spec.autonomyDefaults) applyDefaults(agentDir, defaults);
  const secrets = readSecretsEnv(paths.secretsEnv);

  const target = here
    ? { hostRoot: project.root, sandboxName: project.sandboxName, branch: undefined, subdir: project.subdir }
    : await resolveWorktreeTarget(spec.name, agentArgs, project, paths, agentDir);
  if (here) {
    console.error(
      `aos: --here runs ${spec.name} in your own checkout with read-write access to your real .git: ` +
        `an agent's config, hooks, refs or remote changes run on the Mac on your next git command. ` +
        `Use "aos ${spec.name}" (worktree mode) for anything you would not run on the Mac directly.`,
    );
  }

  // Agents key transcripts, trust and memory by working directory, so every project gets its own container path.
  const sandboxProjectRoot = `${SANDBOX_PROJECTS_DIR}/${target.sandboxName}`;
  await spec.trustProject?.(agentDir, sandboxProjectRoot);
  const workdir = containerWorkdir(sandboxProjectRoot, target.hostRoot, target.subdir);
  const setup = spec.launchSetup ? `${spec.launchSetup} && ` : "";
  const { session } = target;
  const key = projectKey(project.root);
  const commonDir = gitCommonDir(project.root);
  if (session) {
    const problems = hookRunnerProblems({ commonDir, worktreePath: target.hostRoot, sessionHooksDir: join(session.gitDir, "hooks") });
    for (const problem of problems) console.error(`aos: ${problem}`);
  }
  // A worktree session mounts its own git directory instead of the shared one, so that is what git must trust.
  const sharedGitDir = sharedGitDirMount(target.hostRoot);
  const safeDirectories = session
    ? [sandboxProjectRoot, session.gitDir]
    : sharedGitDir === undefined
      ? [sandboxProjectRoot]
      : [sandboxProjectRoot, sharedGitDir];
  // The session's git directory has a `host` remote for the repository's own branches; fetching it gives the
  // agent the Mac's local and unpushed branches as host/<branch> before it starts.
  const fetchHost = session ? `(git fetch -q ${HOST_REMOTE_NAME} >/dev/null 2>&1 || true) && ` : "";
  const argv = ["sh", "-c", `cd "$1" && shift && ${fetchHost}${setup}exec "$@"`, "aos", workdir, spec.command, ...agentArgs];

  mkdirSync(paths.run, { recursive: true });
  // Private to the Mac user and never mounted whole: only its launch-scoped subdirectories reach the container.
  const runDir = mkdtempSync(join(paths.run, `${spec.name}-`));
  const spoolDir = mkdtempSync(join(paths.run, "github-"));
  const launchId = newLaunchId();
  const containerName = `aos-${spec.name}-${launchId}`;
  const finish = cleanupOnExit(() => {
    removeLaunchContainers(launchId);
    rmSync(runDir, { recursive: true, force: true });
    rmSync(spoolDir, { recursive: true, force: true });
  });
  const launchScopedMounts = spec.launchScopedDirs.map((sandboxPath) => {
    const hostPath = join(runDir, basename(sandboxPath));
    mkdirSync(hostPath);
    return { hostPath, sandboxPath };
  });

  const github = prepareGithubAccess({
    secrets,
    repoRoot: target.hostRoot,
    pinFile: join(paths.githubRepos, `${key}.json`),
    spoolDir,
    containerSpoolDir: CONTAINER_SPOOL_DIR,
    tokensDir: paths.githubTokens,
    notify: (message) => console.error(`aos: ${message}`),
  });

  const preCommitCache = join(paths.preCommitCache, key);
  mkdirSync(preCommitCache, { recursive: true });

  const mounts: Mount[] = [
    ...(session
      ? sessionGitMounts(commonDir, session, target.hostRoot, sandboxProjectRoot)
      : [
          { hostPath: target.hostRoot, sandboxPath: sandboxProjectRoot },
          // A linked worktree's .git file names its git directory inside the shared one by host path.
          ...(sharedGitDir === undefined ? [] : [{ hostPath: sharedGitDir, sandboxPath: sharedGitDir }]),
        ]),
    { hostPath: preCommitCache, sandboxPath: `${SANDBOX_HOME}/.cache/pre-commit` },
    // Never mount a path inside this agent-writable directory on its own (the image links ~/.local/bin to its
    // bin instead): an agent can swap that path for a symlink, and Docker follows it on the Mac at the next launch.
    { hostPath: developerTools, sandboxPath: `${SANDBOX_HOME}/.local/share/aos-tools` },
    ...spec.stateMounts.map((mount) => ({
      hostPath: mount.subdir ? join(agentDir, mount.subdir) : agentDir,
      sandboxPath: mount.sandboxPath,
    })),
    ...launchScopedMounts,
    { hostPath: spoolDir, sandboxPath: CONTAINER_SPOOL_DIR },
  ];
  const tuning = sandboxTuning(options.hostEnv);
  const identity = { name: gitOrEmpty(project.root, "config", "user.name"), email: gitOrEmpty(project.root, "config", "user.email") };

  const sync =
    session && target.branch
      ? startSessionSync({ paths, key, commonDir, worktreePath: target.hostRoot, session, branch: target.branch, scratchDir: runDir })
      : undefined;
  try {
    startContainer({ launchId, name: containerName, image: IMAGE, ids, workdir: sandboxProjectRoot, mounts, tuning });
    setGitIdentity(containerName, identity);
    const envFile = join(runDir, "session.env");
    writeEnvFile(
      envFile,
      sessionEnv({
        terminal: terminalEnv(options.hostEnv),
        config: spec.configEnv,
        launch: spec.launchEnv,
        secrets: selectAgentEnv(spec, secrets),
        locked: { ...github.env, ...safeDirectoryEnv(safeDirectories) },
      }),
    );
    return await attach(execArgs(containerName, envFile, argv, process.stdin.isTTY === true));
  } finally {
    await sync?.finish();
    github.stop();
    finish();
  }
}

interface SessionSyncOptions {
  readonly paths: AosPaths;
  readonly key: string;
  readonly commonDir: string;
  readonly worktreePath: string;
  readonly session: SessionGit;
  /** The session branch the agent's commits go to. */
  readonly branch: string;
  readonly scratchDir: string;
}

/**
 * Imports the session branch into the repository about a second after each agent commit, and once more
 * when the session ends. Nothing is printed while the agent's terminal is up; what went wrong or was
 * left behind is reported when the session is over.
 */
function startSessionSync(options: SessionSyncOptions): { finish: () => Promise<void> } {
  const { session, branch } = options;
  let lastError: string | undefined;
  let divertedNote: string | undefined;
  const importNow = async (): Promise<void> => {
    try {
      const { outcome } = await syncSession(options);
      lastError = undefined;
      if (outcome.kind === "imported" && outcome.diverged) divertedNote = describeImport(outcome, branch);
    } catch (error) {
      lastError = (error as Error).message;
    }
  };
  const live = watchForChange({ read: () => readSessionTip(session, branch), run: importNow });
  return {
    finish: async () => {
      await live.stop();
      await importNow();
      if (lastError) {
        console.error(`aos: could not import the session's commits: ${lastError}`);
        console.error(`aos: they are safe in ${session.gitDir}. Run "aos worktree merge ${session.id}" to import and merge them.`);
      }
      if (divertedNote) console.error(`aos: ${divertedNote}`);
      const head = readSessionHeadBranch(session);
      if (head !== "" && head !== branch) {
        console.error(`aos: the session ended on branch ${head}; only ${branch} was imported, so commits on ${head} stay in the session.`);
      }
    },
  };
}

function assertCommittedGitRepo(project: ProjectLocation): void {
  if (gitOrEmpty(project.root, "rev-parse", "--verify", "--quiet", "HEAD") === "") {
    throw new AosError(`Project ${project.name} has no commits yet. aos needs one: make a first commit in ${project.root}.`);
  }
}
