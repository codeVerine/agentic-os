import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { hostIds, IMAGE, removeLaunchContainers, SANDBOX_HOME } from "./docker.ts";
import { assertImageReady, assertImageStillAvailable } from "./image.ts";
import { AosError } from "./errors.ts";
import { cleanupOnExit } from "./exit.ts";
import { gitOrEmpty, safeDirectoryEnv } from "./git.ts";
import { prepareGithubAccess } from "./github.ts";
import { sandboxTuning } from "./hardening.ts";
import { hookRunnerProblems } from "./hookrunners.ts";
import { terminalEnv } from "./hostenv.ts";
import { confirmPrompt } from "./imageUpdate.ts";
import { type LaunchProgress, startLaunchProgress } from "./launchProgress.ts";
import {
  type AosPaths,
  assertInitialised,
  assertProjectOutsideHome,
  assertStateOutsideProjectMounts,
  gitCommonDir,
  locateProject,
  type ProjectLocation,
  sharedGitDirMount,
} from "./paths.ts";
import { projectKey } from "./registry.ts";
import { ensureCommittedRepo } from "./repoBootstrap.ts";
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
/** The heartbeat writer module, as .ts under src/ and as .js in the built dist/. */
const HEARTBEAT_MODULE =
  [new URL("./heartbeat.ts", import.meta.url), new URL("./heartbeat.js", import.meta.url)]
    .map((url) => fileURLToPath(url))
    .find((path) => existsSync(path)) ?? fileURLToPath(new URL("./heartbeat.js", import.meta.url));

export const GIT_INIT_FLAG = "--git-init";
/** aos's own launch flags, removed before the rest go to the agent CLI. */
export function splitLaunchFlags(rawArgs: readonly string[]): { here: boolean; gitInit: boolean; agentArgs: string[] } {
  // Only tokens before the `--` separator are aos's own flags; anything after it is agent data,
  // even when it spells `--here` or `--git-init`.
  let here = false;
  let gitInit = false;
  let afterSeparator = false;
  const agentArgs: string[] = [];
  for (const arg of rawArgs) {
    if (!afterSeparator && arg === "--") {
      afterSeparator = true;
      agentArgs.push(arg);
    } else if (!afterSeparator && arg === "--here") {
      here = true;
    } else if (!afterSeparator && arg === GIT_INIT_FLAG) {
      gitInit = true;
    } else {
      agentArgs.push(arg);
    }
  }
  return { here, gitInit, agentArgs };
}

/** Splits streamed text into complete lines, carrying a trailing partial line to the next chunk. */
export function splitLines(buffer: string, chunk: string): { lines: string[]; rest: string } {
  const parts = (buffer + chunk).split("\n");
  return { lines: parts.slice(0, -1), rest: parts.at(-1) ?? "" };
}

export interface LaunchOptions {
  readonly paths: AosPaths;
  readonly cwd: string;
  /** The host environment aos was started with, before it was scrubbed. */
  readonly hostEnv: NodeJS.ProcessEnv;
}

export async function launchAgent(spec: AgentSpec, rawArgs: readonly string[], options: LaunchOptions): Promise<number> {
  const progress = startLaunchProgress({ env: options.hostEnv });
  try {
    return await runLaunch(spec, rawArgs, options, progress);
  } finally {
    await progress.stop();
  }
}

async function runLaunch(spec: AgentSpec, rawArgs: readonly string[], options: LaunchOptions, progress: LaunchProgress): Promise<number> {
  const { paths } = options;
  // Validated before anything else: a tuning typo must fail before a worktree lease is taken.
  const tuning = sandboxTuning(options.hostEnv);
  const { here, gitInit, agentArgs } = splitLaunchFlags(rawArgs);
  assertInitialised(paths);
  progress.phase("image");
  const ids = hostIds();
  const ready = assertImageReady(ids, spec);
  const image = ready.config;
  const toolchain = image.Labels?.["aos.npm-toolchain"];
  if (!toolchain || !/^linux-(?:amd64|arm64)-bookworm-node\d+\.\d+\.\d+$/.test(toolchain)) {
    throw new AosError(`Image ${IMAGE} has no valid aos.npm-toolchain label. Run "aos image build" again.`);
  }
  const developerTools = join(paths.developerTools, toolchain);
  mkdirSync(developerTools, { recursive: true });
  mkdirSync(join(developerTools, "bin"), { recursive: true });
  progress.phase("checks");
  // The bootstrap prints a file summary and prompts on the terminal: run it with the
  // spinner fully quiet (line cleared, no redraws) and resume rendering afterwards.
  await progress.runInteractive(() =>
    ensureCommittedRepo({
      cwd: options.cwd,
      agentName: spec.name,
      gitInit,
      interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
      paths,
      confirm: confirmPrompt,
      log: (line) => console.error(line),
    }),
  );
  const project = locateProject(options.cwd);
  assertCommittedGitRepo(project);
  assertProjectOutsideHome(project.root);

  progress.phase("state");
  const agentDir = ensureAgentStateDirs(paths.secrets, spec);
  for (const defaults of spec.autonomyDefaults) applyDefaults(agentDir, defaults);
  const secrets = readSecretsEnv(paths.secretsEnv);

  if (!here) progress.phase("worktree");
  const target = here
    ? { hostRoot: project.root, sandboxName: project.sandboxName, branch: undefined, subdir: project.subdir }
    : await resolveWorktreeTarget(spec.name, agentArgs, project, paths, agentDir);
  if (here) {
    // Confirmed delivery: say() resolves only once the warning is on the terminal (or
    // written direct after a bounded wait), so it cannot be lost with the spinner.
    await progress.say(
      `aos: --here runs ${spec.name} in your own checkout with read-write access to your real .git: ` +
        `an agent's config, hooks, refs or remote changes run on the Mac on your next git command. ` +
        `Use "aos ${spec.name}" (worktree mode) for anything you would not run on the Mac directly.`,
    );
  }

  const key = projectKey(project.root);
  const launchId = newLaunchId();
  const containerName = `aos-${spec.name}-${launchId}`;
  let github: ReturnType<typeof prepareGithubAccess> | undefined;
  let sync: ReturnType<typeof startSessionSync> | undefined;
  let release: (() => void) | undefined;
  let envFile: string | undefined;
  let runDir: string | undefined;
  let spoolDir: string | undefined;
  let heartbeatChild: ChildProcess | undefined;
  let heartbeatFailures = 0;
  let heartbeatExpectedExit = false;
  let attachCalled = false;
  let attachRejected = false;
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
    assertStateOutsideProjectMounts([paths.root, paths.secrets, paths.run, paths.gitdirs], [
      target.hostRoot,
      ...(sharedGitDir === undefined ? [] : [sharedGitDir]),
    ]);
    const safeDirectories = session
      ? [sandboxProjectRoot, session.gitDir]
      : sharedGitDir === undefined
        ? [sandboxProjectRoot]
        : [sandboxProjectRoot, sharedGitDir];
    // The session's git directory has a `host` remote for the repository's own branches; fetching it gives the
    // agent the Mac's local and unpushed branches as host/<branch> before it starts.
    const fetchHost = session ? `(git fetch -q ${HOST_REMOTE_NAME} >/dev/null 2>&1 || true) && ` : "";
    const argv = agentExecArgv(workdir, `${fetchHost}${setup}`, spec.command, [...spec.launchArgs, ...agentArgs]);

    progress.phase("heartbeat");
    mkdirSync(paths.run, { recursive: true });
    // Private to the Mac user and never mounted whole: only its launch-scoped subdirectories reach the container.
    runDir = mkdtempSync(join(paths.run, `${spec.name}-`));
    // Registered as soon as the first run directory exists, so a failure creating anything later
    // still cleans up. Steps are independent and env-file removal comes before any Docker call.
    release = cleanupOnExit(() => {
      if (envFile) {
        try {
          rmSync(envFile, { force: true });
        } catch {
          // The run-directory removal below still retries it.
        }
      }
      try {
        const problem = removeLaunchContainers(launchId);
        if (problem) console.error(`aos: ${problem}`);
      } catch (error) {
        console.error(`aos: could not remove the container for launch ${launchId}: ${(error as Error).message}`);
      }
      if (runDir) {
        try {
          rmSync(runDir, { recursive: true, force: true });
        } catch {
          // Nothing else can be done during exit; the directory is inside the private run root.
        }
      }
      if (spoolDir) {
        try {
          rmSync(spoolDir, { recursive: true, force: true });
        } catch {
          // As above.
        }
      }
      // Last, after every resource step: flush diagnostics buffered during a draining
      // stop. No-op on the normal release() path (the exit guard did not restore).
      progress.flushAfterCleanup();
    });
    spoolDir = mkdtempSync(join(paths.run, "github-"));
    // The container's watchdog stops it when this heartbeat stops changing, tying its lifetime to
    // this process. A child process writes it, so synchronous Docker calls in this process (which
    // block the event loop) cannot stall it; its stdin pipe ties its lifetime to this process (EOF
    // on our death, including SIGKILL). The container starts only after the writer confirms a
    // first successful touch, so a writer that never works fails the launch here, not mid-session.
    const livenessDir = join(runDir, "liveness");
    mkdirSync(livenessDir);
    const heartbeatFile = join(livenessDir, "alive");
    writeFileSync(heartbeatFile, "");
    const heartbeatProcess = spawn(process.execPath, [HEARTBEAT_MODULE, heartbeatFile], { stdio: ["pipe", "pipe", "pipe"] });
    heartbeatChild = heartbeatProcess;
    let heartbeatSettled = false;
    let heartbeatStderr = "";
    let resolveHeartbeatReady: (() => void) | undefined;
    heartbeatProcess.stderr?.on("data", (chunk: Buffer) => {
      heartbeatStderr = (heartbeatStderr + chunk.toString("utf8")).slice(-500);
    });
    let heartbeatBuffer = "";
    heartbeatProcess.stdout?.on("data", (chunk: Buffer) => {
      const { lines, rest } = splitLines(heartbeatBuffer, chunk.toString("utf8"));
      heartbeatBuffer = rest;
      for (const line of lines) {
        if (line === "ready") {
          heartbeatSettled = true;
          resolveHeartbeatReady?.();
        } else if (line.startsWith("heartbeat touch failed")) {
          heartbeatFailures++;
          if (heartbeatFailures === 3) console.error(`aos: ${line}; the container will stop if heartbeat updates do not recover`);
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        heartbeatSettled = true;
        reject(new Error("heartbeat writer did not become ready within 10 seconds"));
      }, 10_000);
      const fail = (error: Error): void => {
        if (heartbeatSettled) return;
        heartbeatSettled = true;
        clearTimeout(timer);
        reject(error);
      };
      resolveHeartbeatReady = () => {
        clearTimeout(timer);
        resolve();
      };
      heartbeatProcess.once("error", (error) => {
        if (heartbeatSettled) {
          if (!heartbeatExpectedExit) console.error(`aos: heartbeat writer failed (${error.message})`);
        } else fail(error);
      });
      heartbeatProcess.once("exit", (code, signal) => {
        const detail = heartbeatStderr.trim().split("\n").at(-1) ?? "";
        const what = `heartbeat writer exited (${code ?? signal})${detail ? `: ${detail}` : ""}`;
        if (heartbeatSettled) {
          if (!heartbeatExpectedExit) console.error(`aos: ${what}; the container will stop if the heartbeat does not resume`);
        } else fail(new Error(`${what} before becoming ready`));
      });
    });
    const sessionEnvDir = join(runDir, "session-env");
    mkdirSync(sessionEnvDir);
    envFile = join(sessionEnvDir, "session.env");
    const runDirPath = runDir;
    const launchScopedMounts = spec.launchScopedDirs.map((sandboxPath) => {
      const hostPath = join(runDirPath, basename(sandboxPath));
      mkdirSync(hostPath);
      return { hostPath, sandboxPath };
    });

    progress.phase("github");
    github = prepareGithubAccess({
      secrets,
      repoRoot: target.hostRoot,
      pinFile: join(paths.githubRepos, `${key}.json`),
      spoolDir,
      containerSpoolDir: CONTAINER_SPOOL_DIR,
      tokensDir: paths.githubTokens,
      notify: (message) => console.error(`aos: ${message}`),
    });

    progress.phase("mounts");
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
    progress.phase("container");
    const worktreeId = target.session?.id ?? target.freshLease?.id;
    assertImageStillAvailable(ready);
    startContainer({
      launchId,
      name: containerName,
      image: ready.id,
      ids,
      workdir: sandboxProjectRoot,
      mounts,
      tuning,
      ...(worktreeId === undefined ? {} : { worktreeId }),
    });
    progress.phase("git");
    setGitIdentity(containerName, identity);
    progress.phase("launch");
    // Stop the spinner before the credentials file exists: shutdown (bounded, and never a
    // terminal write of our own) must not extend the file's lifetime or delay its removal
    // in the finally block below, where this same stop() is already settled.
    await progress.stop();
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
    attachCalled = true;
    try {
      exitCode = await attach(execArgs(containerName, envFile, argv, process.stdin.isTTY === true));
    } catch (error) {
      attachRejected = true;
      throw error;
    }
    if (!existsSync(join(sessionEnvDir, ".started"))) {
      // Diagnostic only: the marker sits in a mount the agent inherits, so its absence at exit
      // cannot establish that the agent never ran. The exit status is returned unchanged and
      // the rollback below never keys off this.
      console.error(`aos: docker exec exited ${exitCode} and no started marker was observed; if the agent ran, it may have removed the marker.`);
    }
  } catch (error) {
    failure = error;
  } finally {
    heartbeatExpectedExit = true;
    try {
      heartbeatChild?.kill();
    } catch {
      // The child also exits on its own once this process is gone.
    }
    // The exec wrapper normally unlinked session.env before the agent started; this covers an exec that
    // never started, and runs before the git sync so no path keeps plaintext keys on disk. Each step is
    // guarded so one failure cannot skip the rest. Heartbeat shutdown, env removal, and
    // container removal (release() below) all run before the spinner is stopped: cleanup
    // and lease rollback must never wait on spinner shutdown or terminal output.
    if (envFile) {
      try {
        rmSync(envFile, { force: true });
      } catch (error) {
        console.error(`aos: could not remove the session env file: ${(error as Error).message}`);
      }
    }
    try {
      await sync?.finish();
    } catch (error) {
      console.error(`aos: could not finish the git sync: ${(error as Error).message}`);
    }
    try {
      github?.stop();
    } catch {
      // The token refresher is best-effort at shutdown.
    }
    try {
      release?.();
    } catch {
      // Cleanup steps are already individually guarded.
    }
    // No spinner shutdown here: stop() is started only after lease rollback below, so
    // neither container cleanup nor rollback can wait on (or be blocked by) the spinner.
  }
  if (failure !== undefined) {
    // Roll back only on established pre-start failure: setup threw before attach was called, or
    // attach rejected because the Docker CLI never spawned. Missing-marker and other ambiguous
    // evidence never force-return a lease. A caught signal during setup exits through the
    // synchronous cleanup handler and cannot await this rollback; the retained record (with its
    // by-then-dead activePid) stays recoverable via resume or worktree rm, though prune still
    // requires the worktree clean and merged.
    if (!attachCalled || attachRejected) await rollbackFreshWorktree(paths, key, project.root, target);
    // After cleanup and rollback: now stop() may clear and flush pending diagnostics.
    await progress.stop();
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
