import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AosError } from "./errors.ts";
import { gitOrEmpty } from "./git.ts";

export interface AosPaths {
  readonly root: string;
  readonly projects: string;
  readonly secrets: string;
  readonly secretsEnv: string;
  /** One cached GitHub installation token per repository, shared by concurrent aos sessions. */
  readonly githubTokens: string;
  /** Per-launch runtime directories, removed when the launch ends. */
  readonly run: string;
  /** One JSON registry file per project (by git-common-dir hash) of aos-leased worktrees. */
  readonly worktrees: string;
  /** Private git directories of aos worktree sessions, one folder per project. Never mounted whole. */
  readonly gitdirs: string;
  /** The treehouse pool root for aos worktrees, kept apart from the user's own pool. */
  readonly treehouse: string;
  /** One pre-commit cache folder per project, mounted into containers only. */
  readonly preCommitCache: string;
  /** Linux developer tools installed by agents, separated by the image toolchain. */
  readonly developerTools: string;
  /** One file per project that pins the GitHub repository aos may mint tokens for. */
  readonly githubRepos: string;
  /** User-owned binaries aos manages itself (vendored treehouse), resolved by absolute path. */
  readonly bin: string;
}

export interface ProjectLocation {
  readonly name: string;
  /** Directory name inside the container: basename plus a short hash of the host path. */
  readonly sandboxName: string;
  /** Real path of the project's git repository root on the host. */
  readonly root: string;
  /** Path of the working directory relative to the project root, POSIX separators, "" at the root. */
  readonly subdir: string;
}

export function aosRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.AOS_ROOT?.trim();
  if (!configured) return join(homedir(), "AgenticOS");
  if (configured === "~" || configured.startsWith("~/")) {
    return join(homedir(), configured.slice(1));
  }
  return resolve(configured);
}

export function aosPaths(root: string): AosPaths {
  const secrets = join(root, "secrets");
  return {
    root,
    projects: join(root, "projects"),
    secrets,
    secretsEnv: join(secrets, "env"),
    githubTokens: join(secrets, "github-tokens"),
    run: join(root, "state", "run"),
    worktrees: join(root, "state", "worktrees"),
    gitdirs: join(root, "state", "gitdirs"),
    treehouse: join(root, "state", "treehouse"),
    preCommitCache: join(root, "state", "pre-commit"),
    developerTools: join(root, "state", "developer-tools"),
    githubRepos: join(root, "state", "github-repos"),
    bin: join(root, "bin"),
  };
}

/** Refuses to run before `aos init` has created the secrets directory. */
export function assertInitialised(paths: AosPaths): void {
  if (!existsSync(paths.secrets)) throw new AosError(`${paths.secrets} does not exist. Run "aos init" first.`);
}

/**
 * Canonical spelling of `path`: through its existing ancestors, so symlinked spellings of the
 * same directory are still caught even when the tail does not exist yet.
 */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const missing: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Refuses private state paths inside a project mount (the checkout, a linked worktree's shared
 * Git directory) that a session mounts read-write: a nested state root (AOS_ROOT under the
 * project), or a private child such as secrets/run/gitdirs symlinked into the project, would be
 * exposed through that mount and defeat the dedicated private mounts. Every path is canonicalized
 * through its existing ancestors, so symlinked spellings of the same directory are still caught.
 *
 * Overlap is refused in both directions: a mount that is itself inside a private state directory
 * (for example a project folder below a symlinked `secrets/`) exposes that state just as surely.
 * {@link options.allowedUnder} exempts mounts strictly below an allowed root (the `projects/`
 * folder) only for a state path that is a strict ancestor of that root; private state keeps
 * priority, and callers pass only the private directories in `reversePaths` when the state root
 * itself must not be reverse-checked (leased worktrees live under it).
 */
export function assertStateOutsideProjectMounts(
  statePaths: readonly string[],
  mountRoots: readonly string[],
  options: { readonly allowedUnder?: readonly string[]; readonly reversePaths?: readonly string[] } = {},
): void {
  const roots = mountRoots.map(canonicalPath);
  const allowed = (options.allowedUnder ?? []).map(canonicalPath);
  const reverse = new Set((options.reversePaths ?? statePaths).map(canonicalPath));
  for (const statePath of statePaths) {
    const resolved = canonicalPath(statePath);
    for (const root of roots) {
      if (resolved === root || resolved.startsWith(root + sep)) {
        throw new AosError(
          `The aos state path ${statePath} is inside a project checkout or mounted Git directory (${root}) that a session mounts read-write: the agent could reach it through that mount, including secrets. Point the state root (AOS_ROOT) and its directories outside the project mounts.`,
        );
      }
      if (reverse.has(resolved) && (root === resolved || root.startsWith(resolved + sep))) {
        const exempt = allowed.some((allowedRoot) => root.startsWith(allowedRoot + sep) && allowedRoot.startsWith(resolved + sep) && allowedRoot !== resolved);
        if (!exempt) {
          throw new AosError(
            `The project path ${root} is inside the aos state path ${statePath}: an agent mounted there could reach private aos state, including secrets. Point the state root (AOS_ROOT) and its directories outside the project mounts, or use a project folder outside ${statePath}.`,
          );
        }
      }
    }
  }
}

/**
 * Refuses a resolved project root that is the home folder or an ancestor of it. A committed home
 * repository would otherwise be leased for a worktree (which writes a branch into it) and its tracked
 * home files exposed to the agent; the state-mount check cannot see that once a worktree is leased.
 */
export function assertProjectOutsideHome(root: string, home: string = homedir()): void {
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    // Fall back to the plain path.
  }
  if (root === "/" || root === realHome || realHome.startsWith(root + sep)) {
    throw new AosError(
      `The project ${root} is your home folder or a folder above it, so aos will not launch there: an agent would get access to your home directory. Make a project folder inside your home folder, go into it, and run the command again.`,
    );
  }
}

export function locateProject(cwd: string): ProjectLocation {
  const here = realpathOrThrow(cwd, `Current directory ${cwd} does not exist.`);
  const root = gitRoot(here);
  if (root.includes(":") || root.includes(",")) {
    throw new AosError(`Project path ${root} contains ":" or ",", which Docker bind mounts cannot express.`);
  }
  assertGitMetadataMountable(root);
  const name = basename(root);
  return {
    name,
    sandboxName: sandboxName(name, root),
    root,
    subdir: relative(root, here).split(sep).join("/"),
  };
}

/**
 * `aos <agent> --here` mounts `root` and, when `root/.git` is a gitdir file, the directory two levels above the
 * gitdir it names at its host path. For a linked worktree with an absolute gitdir that second mount is exactly the
 * main repository's git directory; for any other gitdir file (such as `--separate-git-dir`) it can be an arbitrary
 * ancestor like the home directory, so only linked worktrees are accepted.
 * A relative gitdir resolves against the container path of `root` instead, and a submodule's `core.worktree`
 * points git back at the host path of `root`, so git fails inside the container for both.
 */
export function assertGitMetadataMountable(root: string): void {
  const dotGit = join(root, ".git");
  const entry = lstatSync(dotGit, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    throw new AosError(`${dotGit} is a symlink, and the sandbox would mount whatever it points at. Replace it with the real .git directory or file.`);
  }
  if (entry?.isFile() !== true) return;
  const superproject = gitOrEmpty(root, "rev-parse", "--show-superproject-working-tree");
  if (superproject !== "") {
    throw new AosError(
      `${root} is a git submodule, and git cannot reach its repository from inside the container. Run aos from the superproject ${superproject} instead.`,
    );
  }
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? "";
  if (!isAbsolute(gitdir)) {
    throw new AosError(
      `${root} has a .git file with a relative gitdir path, which does not resolve inside the container. Run aos from the main checkout, or run "git worktree repair" with worktree.useRelativePaths unset.`,
    );
  }
  if (gitdir.includes(":") || gitdir.includes(",")) {
    throw new AosError(`Git directory ${gitdir} contains ":" or ",", which Docker bind mounts cannot express.`);
  }
  const mounted = resolve(gitdir, "..", "..");
  const commonDir = gitOrEmpty(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (basename(dirname(gitdir)) !== "worktrees" || commonDir === "" || realpathSync(mounted) !== realpathSync(commonDir)) {
    throw new AosError(
      `${root} keeps its git directory at ${gitdir}, outside the project, and is not a linked worktree, so the sandbox would have to mount ${mounted}. Run aos from a checkout whose .git is a directory, or from a linked worktree.`,
    );
  }
}

/**
 * Host path of the shared git directory a `--here` launch mounts at that same path for a linked worktree, or
 * undefined when `root/.git` is a directory (a main checkout keeps its git directory inside the project mount).
 */
export function sharedGitDirMount(root: string): string | undefined {
  const dotGit = join(root, ".git");
  if (lstatSync(dotGit, { throwIfNoEntry: false })?.isFile() !== true) return undefined;
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
  return gitdir === undefined ? undefined : resolve(gitdir, "..", "..");
}

/**
 * Container directory name for a project: its sanitised basename plus a short hash of the real host path,
 * so ~/a/app and ~/b/app get different container paths and never share agent history or trust entries.
 */
export function sandboxName(name: string, root: string): string {
  const slug = name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "project";
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return `${slug}-${hash}`;
}

/**
 * Real path of the repository's shared git directory, the same for the main checkout and every
 * linked worktree. A stable identity for "this repository" independent of which worktree aos runs
 * from, used to key the aos worktree registry and the container path of a leased worktree.
 */
export function gitCommonDir(root: string): string {
  const common = gitOrEmpty(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (common === "") throw new AosError(`Could not resolve the git directory for ${root}.`);
  return realpathOrThrow(common, `Git directory ${common} does not exist.`);
}

function gitRoot(dir: string): string {
  const top = gitOrEmpty(dir, "rev-parse", "--show-toplevel");
  if (top === "") {
    throw new AosError(
      `${dir} is not inside a git repository. Run "aos <agent>" here to make one with a first commit, or run "git init" and make a first commit yourself, then run the command again.`,
    );
  }
  return realpathOrThrow(top, `Git repository root ${top} does not exist.`);
}

function realpathOrThrow(path: string, message: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw new AosError(message);
  }
}
