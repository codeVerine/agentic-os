import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { AgentSpec } from "./agents.ts";
import {
  agentExecArgv,
  attach,
  execArgs,
  LIVENESS_DIR,
  type Mount,
  newLaunchId,
  SESSION_ENV_MOUNT,
  sessionEnv,
  setGitIdentity,
  startContainer,
  writeEnvFile,
} from "./container.ts";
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
import { containerWorkdir, resolveWorktreeTarget, rollbackFreshWorktree } from "./worktree.ts";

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
  // Validated before anything else: a tuning typo must fail before a worktree lease is taken.
  const tuning = sandboxTuning(options.hostEnv);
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

  const key = projectKey(project.root);
  let github: ReturnType<typeof prepareGithubAccess> | undefined;
  let sync: ReturnType<typeof startSessionSync> | undefined;
  let release: (() => void) | undefined;
  let envFile: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let exitCode = 0;
  let failure: unknown;
  try {
    // Agents key transcripts, trust and memory by working directory, so every project gets its own container path.
    const sandboxProjectRoot = `${SANDBOX_PROJECTS_DIR}/${target.sandboxName}`;
    await spec.trustProject?.(agentDir, sandboxProjectRoot);
    const workdir = containerWorkdir(sandboxProjectRoot, target.hostRoot, target.subdir);
    const setup = spec.launchSetup ? `${spec.launchSetup} && ` : "";
    const { session } = target;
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
    const argv = agentExecArgv(workdir, `${fetchHost}${setup}`, spec.command, agentArgs);

    mkdirSync(paths.run, { recursive: true });
    // Private to the Mac user and never mounted whole: only its launch-scoped subdirectories reach the container.
    const runDir = mkdtempSync(join(paths.run, `${spec.name}-`));
    const spoolDir = mkdtempSync(join(paths.run, "github-"));
    // The container's watchdog stops it when this heartbeat goes stale, tying its lifetime to this process.
    const livenessDir = join(runDir, "liveness");
    mkdirSync(livenessDir);
    const heartbeatFile = join(livenessDir, "alive");
    writeFileSync(heartbeatFile, "");
    heartbeat = setInterval(() => {
      try {
        utimesSync(heartbeatFile, new Date(), new Date());
      } catch {
        // The container is already gone; the watchdog will stop it.
      }
    }, 5_000);
    heartbeat.unref();
    const sessionEnvDir = join(runDir, "session-env");
    mkdirSync(sessionEnvDir);
    envFile = join(sessionEnvDir, "session.env");
    const launchId = newLaunchId();
    const containerName = `aos-${spec.name}-${launchId}`;
    release = cleanupOnExit(() => {
      const problem = removeLaunchContainers(launchId);
      if (problem) console.error(`aos: ${problem}`);
      rmSync(runDir, { recursive: true, force: true });
      rmSync(spoolDir, { recursive: true, force: true });
    });
    const launchScopedMounts = spec.launchScopedDirs.map((sandboxPath) => {
      const hostPath = join(runDir, basename(sandboxPath));
      mkdirSync(hostPath);
      return { hostPath, sandboxPath };
    });

    github = prepareGithubAccess({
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
      { hostPath: livenessDir, sandboxPath: LIVENESS_DIR, readonly: true },
      // Only the env file's own directory, so the exec wrapper can unlink the file before the agent starts.
      { hostPath: sessionEnvDir, sandboxPath: SESSION_ENV_MOUNT },
    ];
    const identity = { name: gitOrEmpty(project.root, "config", "user.name"), email: gitOrEmpty(project.root, "config", "user.email") };

    sync =
      session && target.branch
        ? startSessionSync({ paths, key, commonDir, worktreePath: target.hostRoot, session, branch: target.branch, scratchDir: runDir })
        : undefined;
    startContainer({ launchId, name: containerName, image: IMAGE, ids, workdir: sandboxProjectRoot, mounts, tuning });
    setGitIdentity(containerName, identity);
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
    exitCode = await attach(execArgs(containerName, envFile, argv, process.stdin.isTTY === true));
  } catch (error) {
    failure = error;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    // The exec wrapper normally unlinked session.env before the agent started; this covers an exec that
    // never started, and runs before the git sync so no path keeps plaintext keys on disk.
    if (envFile) rmSync(envFile, { force: true });
    await sync?.finish();
    github?.stop();
    release?.();
  }
  if (failure !== undefined) {
    // The agent never started (a started agent reports through its exit code, not a rejection), so a
    // lease taken for this launch is rolled back instead of leaked.
    await rollbackFreshWorktree(paths, key, project.root, target);
    throw failure;
  }
  return exitCode;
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
