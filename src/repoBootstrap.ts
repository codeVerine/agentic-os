import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { AosError } from "./errors.ts";
import { spawnGit } from "./git.ts";
import { hostToolEnv } from "./hostenv.ts";
import { assertStateOutsideProjectMounts, canonicalPath, type AosPaths } from "./paths.ts";

/** Files larger than this are left out of the first commit. GitHub warns above 50 MiB per file. */
export const LARGE_FILE_BYTES = 50 * 1024 * 1024;
/** Only files up to this size are read to look for a private key. */
const KEY_SCAN_BYTES = 1024 * 1024;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const SECRET_NAMES = new Set([
  ".pypirc", ".netrc", ".git-credentials", ".htpasswd", "credentials.json",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
]);
const SECRET_SUFFIXES = [
  ".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".kdbx", ".tfstate", ".tfstate.backup",
];
/** Written only when the folder has no .gitignore at its root. No negation patterns, so it also works as a --exclude-from file. */
export const DEFAULT_GITIGNORE = [
  "# Created by aos with the first commit. Edit it as you need.",
  ".DS_Store",
  ".env",
  ".env.local",
  ".env.*.local",
  "node_modules/",
  "",
].join("\n");
const FIRST_COMMIT_MESSAGE = "Initial commit";
const EXCLUDE_HEADER = "# Left out of the first commit by aos (large or secret-looking files):";
/** At most this many left-out files are listed in the summary. */
const LEFT_OUT_LIST_LIMIT = 20;
/** Bound for one bootstrap git call; signing gets its own bound in makeFirstCommit. */
const GIT_TIMEOUT_MS = 120_000;

export type RepoState =
  | { readonly kind: "committed" }
  | { readonly kind: "no-repo"; readonly dir: string }
  | { readonly kind: "no-commits"; readonly dir: string };

export type LeftOutReason = "large" | "secret-name" | "private-key" | "nested-repo";

export interface LeftOut {
  /** Path relative to dir, POSIX separators, as `git ls-files -z` prints it. A nested repository ends in "/". */
  readonly path: string;
  readonly reason: LeftOutReason;
  /** Size in bytes, set only for reason "large". */
  readonly size?: number;
}

/** One approved file: its type and a fingerprint (sha256 of its bytes, or of its link target) at preview time. */
export interface PlannedFile {
  readonly path: string;
  readonly kind: "file" | "exec" | "link";
  readonly fingerprint: string;
  readonly size: number;
}

export interface FirstCommitPlan {
  readonly dir: string;
  /** True when aos must run `git init` (case B). */
  readonly initialise: boolean;
  /** Branch the first commit goes to. */
  readonly branch: string;
  /** True when aos writes DEFAULT_GITIGNORE to dir/.gitignore. */
  readonly gitignore: boolean;
  /** Paths to stage, relative to dir. Contains ".gitignore" when `gitignore` is true. */
  readonly include: readonly string[];
  /** Sum of the sizes of the regular files in `include`. */
  readonly includeBytes: number;
  readonly leftOut: readonly LeftOut[];
  /** Left-out paths that are already in the index (case C only). aos removes them from the index. */
  readonly unstage: readonly string[];
  /** Approved files with type and content fingerprint, used to bind the commit to the preview. */
  readonly includeFiles: readonly PlannedFile[];
  /**
   * Left-out (or superseded staged) paths whose sensitive bytes are already stored as objects in the
   * repository (case C only). Bootstrap refuses: the bytes would reach an agent through the object
   * store even though they are not in the commit.
   */
  readonly storeConflicts: readonly string[];
  /** Fingerprint of the real index file at preview time (case C only). */
  readonly indexFingerprint?: string;
}

export type GhStatus = { readonly kind: "missing" } | { readonly kind: "logged-out" } | { readonly kind: "ready"; readonly login: string };

export interface StepResult {
  readonly ok: boolean;
  /** Trimmed stderr, else stdout, else the spawn error message. "" when ok. */
  readonly detail: string;
}

export interface GhClient {
  status(): GhStatus;
  /** `gh repo create <slug> --private`. */
  createPrivateRepo(slug: string): StepResult;
  /** `git push -u origin <tip>:refs/heads/<branch>` in dir, with the origin URL forced to `url` and gh as the only credential helper. */
  push(dir: string, url: string, branch: string, tip: string): StepResult;
}

export interface EnsureRepoOptions {
  readonly cwd: string;
  /** Agent name, used only in messages ("aos claude --git-init"). */
  readonly agentName: string;
  /** The --git-init flag was given. */
  readonly gitInit: boolean;
  /** stdin and stderr are both TTYs. */
  readonly interactive: boolean;
  readonly paths: AosPaths;
  /** Asks a yes/no question. Must return false for anything except y or yes. */
  readonly confirm: (question: string) => Promise<boolean>;
  readonly gh: GhClient;
  /** Writes one line to the user (stderr). */
  readonly log: (line: string) => void;
  /** Home folder; tests override it. Default homedir(). */
  readonly home?: string;
}

function bootstrapEnv(dir: string): Record<string, string> {
  return { GIT_CEILING_DIRECTORIES: dirname(dir), GIT_LITERAL_PATHSPECS: "1" };
}

function runGit(
  dir: string,
  args: readonly string[],
  input?: string | Buffer,
): SpawnSyncReturns<string> {
  return spawnGit(["-C", dir, ...args], {
    encoding: "utf8",
    env: bootstrapEnv(dir),
    timeout: GIT_TIMEOUT_MS,
    ...(input === undefined ? {} : { input }),
  });
}

/** Trimmed stdout; throws AosError("git <args> failed in <dir>: <stderr>") on a non-zero status. */
function bgit(dir: string, args: readonly string[], input?: string): string {
  const result = runGit(dir, args, input);
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.error?.message || "";
    throw new AosError(`git ${args.join(" ")} failed in ${dir}: ${detail}`);
  }
  return result.stdout.trim();
}

/** Trimmed stdout, or "" on failure. */
function bgitOrEmpty(dir: string, args: readonly string[]): string {
  const result = runGit(dir, args);
  return result.status === 0 ? result.stdout.trim() : "";
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function inoOf(stat: { readonly dev: number; readonly ino: number }): string {
  return `${stat.dev}:${stat.ino}`;
}

/**
 * Verifies that `dir` really is the work tree of the repository whose git directory is the real
 * folder `dir/.git`, with no commondir/gitdir redirect and no symlink tricks, so bootstrap writes
 * cannot land in another repository. With `requireNoAlternates`, also refuses an object store that
 * borrows objects from elsewhere (`objects/info/alternates` entries). Returns the git directory.
 */
function verifyBoundRepo(dir: string, options: { readonly requireNoAlternates: boolean }): string {
  const dotGit = join(dir, ".git");
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (st?.isDirectory() !== true || st.isSymbolicLink()) {
    throw new AosError(`${dotGit} is not a real folder, so aos does not write to this repository. Make a first commit yourself, then run the command again.`);
  }
  const rev = (...args: string[]): string => {
    const result = spawnGit(["-C", dir, ...args]);
    if (result.status !== 0) {
      throw new AosError(`git could not verify the repository in ${dir}: ${(result.stderr || result.error?.message || "").trim()}`);
    }
    return result.stdout.trim();
  };
  const top = realpathSync(rev("rev-parse", "--show-toplevel"));
  if (top !== dir) {
    throw new AosError(`${dir} is redirected: git reports its work tree as ${top}, so aos does not make a first commit here. Run aos from ${top}, or make a first commit yourself.`);
  }
  const gitDir = realpathSync(rev("rev-parse", "--absolute-git-dir"));
  if (gitDir !== realpathSync(dotGit)) {
    throw new AosError(`${dotGit} is redirected to the git directory ${gitDir}, so aos does not make a first commit here. Make a first commit yourself, then run the command again.`);
  }
  const commonDir = realpathSync(rev("rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (commonDir !== gitDir) {
    throw new AosError(
      `${dotGit} is redirected to the shared git directory ${commonDir} (commondir), so aos does not make a first commit here: writes could reach that repository. Make a first commit yourself, then run the command again.`,
    );
  }
  const objects = join(gitDir, "objects");
  const ost = lstatSync(objects, { throwIfNoEntry: false });
  if (ost?.isDirectory() !== true || ost.isSymbolicLink()) {
    throw new AosError(`The git object store ${objects} is not a real folder, so aos does not make a first commit here.`);
  }
  if (options.requireNoAlternates) {
    const alternatesPath = join(objects, "info", "alternates");
    let text: string | undefined;
    try {
      text = readFileSync(alternatesPath, "utf8");
    } catch {
      text = undefined;
    }
    const entries = (text ?? "").split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    if (entries.length > 0) {
      throw new AosError(
        `${alternatesPath} borrows objects from ${entries[0]}, outside this repository, so aos does not make a first commit here: launching could mount that directory into the container. Remove the alternates entries (or make a first commit yourself), then run the command again.`,
      );
    }
  }
  return gitDir;
}

export function inspectRepoState(cwd: string): RepoState {
  let dir: string;
  try {
    dir = realpathSync(cwd);
  } catch {
    throw new AosError(`Current directory ${cwd} does not exist.`);
  }
  const top = spawnGit(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    if (top.stderr.includes("not a git repository")) return { kind: "no-repo", dir };
    throw new AosError(`git could not inspect ${dir}: ${top.stderr.trim()}`);
  }
  const root = realpathSync(top.stdout.trim());
  if (spawnGit(["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"]).status === 0) {
    return { kind: "committed" };
  }
  if (root !== dir) {
    throw new AosError(
      `${dir} is inside the git repository ${root}, which has no commits yet. Run aos from ${root} to make the first commit there, or make one yourself.`,
    );
  }
  if (lstatSync(join(root, ".git"), { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new AosError(
      `${root} has no commits yet, and its .git is not a folder, so aos does not make the first commit here. Make one yourself, then run the command again.`,
    );
  }
  verifyBoundRepo(dir, { requireNoAlternates: true });
  return { kind: "no-commits", dir };
}

export function assertBootstrapAllowed(dir: string, paths: AosPaths, home: string): void {
  let realHome = home;
  try {
    realHome = realpathSync(home);
  } catch {
    // Fall back to the plain path.
  }
  if (dir === "/" || dir === realHome || realHome.startsWith(dir + sep)) {
    throw new AosError(
      `aos does not make a git repository in ${dir}, because it is your home folder or a folder above it. Make a project folder, go into it, and run the command again.`,
    );
  }
  if (dir.includes(":") || dir.includes(",")) {
    throw new AosError(`Project path ${dir} contains ":" or ",", which Docker bind mounts cannot express.`);
  }
  const realRoot = canonicalPath(paths.root);
  const realProjects = canonicalPath(paths.projects);
  if (dir === realProjects || ((dir === realRoot || dir.startsWith(realRoot + sep)) && !dir.startsWith(realProjects + sep))) {
    throw new AosError(
      `aos does not make a git repository in ${dir}, because it is inside the aos state folder ${paths.root}. Use a folder under ${paths.projects} or any folder outside ${paths.root}.`,
    );
  }
  // Private state keeps priority over the projects/ exception, in both directions and with
  // symlinks resolved: a folder below a symlinked secrets dir, or a projects/ symlinked into
  // private state, is refused.
  assertStateOutsideProjectMounts(
    [paths.secrets, paths.run, paths.worktrees, paths.gitdirs, paths.githubRepos, paths.developerTools, paths.preCommitCache, paths.treehouse, paths.bin],
    [dir],
    { allowedUnder: [paths.projects] },
  );
  // A folder that contains the aos root (forward direction only; the root rule above covers
  // folders inside it with its own message).
  assertStateOutsideProjectMounts([paths.root], [dir], { reversePaths: [] });
}

function assertGitIdentity(dir: string): void {
  const name = bgitOrEmpty(dir, ["config", "user.name"]);
  const email = bgitOrEmpty(dir, ["config", "user.email"]);
  if (name === "" || email === "") {
    throw new AosError(
      'git needs your name and email for the first commit. Run: git config --global user.name "Your Name" && git config --global user.email "you@example.com", then run the command again.',
    );
  }
}

export function secretName(base: string): boolean {
  const name = base.toLowerCase();
  if (name === ".env" || (name.startsWith(".env.") && !/\.(?:example|sample|template|dist)$/.test(name))) return true;
  return SECRET_NAMES.has(name) || SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

function splitNul(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

function storeConflictMessage(dir: string, conflicts: readonly string[]): string {
  const list = conflicts.join(", ");
  const noun = conflicts.length === 1 ? "file is" : "files are";
  return (
    `aos cannot use ${dir} yet: ${list} ${noun} already stored in ${join(dir, ".git", "objects")} from an earlier staging, ` +
    `so the content would still reach an agent even though aos leaves it out of the first commit. ` +
    `Remove it from the index and delete the stored copy yourself (for example "git rm --cached <path>" and "git prune --expire now" in ${dir}), ` +
    `then run the command again. aos did not prune any objects for you.`
  );
}

function indexFingerprint(gitDir: string): string {
  const path = join(gitDir, "index");
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "absent";
  return sha256Hex(readFileSync(path));
}

export function planFirstCommit(state: { kind: "no-repo" | "no-commits"; dir: string }): FirstCommitPlan {
  const dir = state.dir;
  const scratch = mkdtempSync(join(tmpdir(), "aos-first-commit-"));
  try {
    const gitignore = lstatSync(join(dir, ".gitignore"), { throwIfNoEntry: false }) === undefined;
    let excludeArgs: string[] = [];
    if (gitignore) {
      const excludePath = join(scratch, "gitignore");
      writeFileSync(excludePath, DEFAULT_GITIGNORE);
      excludeArgs = [`--exclude-from=${excludePath}`];
    }
    let candidates: string[];
    let cached: Set<string>;
    const staged = new Map<string, string>();
    let gitDirReal: string | undefined;
    if (state.kind === "no-repo") {
      const probe = join(scratch, "probe.git");
      const init = spawnGit(["init", "-q", "--bare", probe]);
      if (init.status !== 0) {
        throw new AosError(`git init failed for ${dir}: ${init.stderr.trim() || init.error?.message || ""}`);
      }
      const listed = spawnGit(
        [`--git-dir=${probe}`, `--work-tree=${dir}`, "-C", dir, "ls-files", "-z", "--others", "--exclude-standard", ...excludeArgs],
        { encoding: "utf8", env: bootstrapEnv(dir) },
      );
      if (listed.status !== 0) {
        throw new AosError(`git ls-files failed in ${dir}: ${listed.stderr.trim() || listed.error?.message || ""}`);
      }
      candidates = splitNul(listed.stdout);
      cached = new Set<string>();
    } else {
      gitDirReal = verifyBoundRepo(dir, { requireNoAlternates: true });
      const listed = runGit(dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", ...excludeArgs]);
      if (listed.status !== 0) {
        throw new AosError(`git ls-files failed in ${dir}: ${listed.stderr.trim() || listed.error?.message || ""}`);
      }
      candidates = splitNul(listed.stdout);
      const cachedResult = runGit(dir, ["ls-files", "-z", "--cached"]);
      if (cachedResult.status !== 0) {
        throw new AosError(`git ls-files failed in ${dir}: ${cachedResult.stderr.trim() || cachedResult.error?.message || ""}`);
      }
      cached = new Set(splitNul(cachedResult.stdout));
      const stagedResult = runGit(dir, ["ls-files", "-z", "--stage", "--cached"]);
      if (stagedResult.status !== 0) {
        throw new AosError(`git ls-files failed in ${dir}: ${stagedResult.stderr.trim() || stagedResult.error?.message || ""}`);
      }
      for (const entry of splitNul(stagedResult.stdout)) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const match = /^\d+ ([0-9a-f]+) \d+$/.exec(entry.slice(0, tab));
        if (match?.[1]) staged.set(entry.slice(tab + 1), match[1]);
      }
    }

    const include: string[] = [];
    const includeFiles: PlannedFile[] = [];
    const leftOut: LeftOut[] = [];
    const blobByPath = new Map<string, string>();
    let includeBytes = 0;
    const objectFormat = state.kind === "no-commits" && bgitOrEmpty(dir, ["config", "--get", "extensions.objectformat"]).toLowerCase() === "sha256" ? "sha256" : "sha1";
    const blobHashOf = (bytes: Buffer): string => createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    const noteBlob = (path: string, bytes: Buffer): void => {
      if (bytes.length <= 64 * 1024 * 1024) blobByPath.set(path, blobHashOf(bytes));
    };
    for (const path of candidates) {
      if (path.endsWith("/")) {
        leftOut.push({ path, reason: "nested-repo" });
        continue;
      }
      const full = join(dir, path);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (secretName(basename(path))) {
        if (st?.isFile() && st.size <= 64 * 1024 * 1024) {
          try {
            noteBlob(path, readFileSync(full));
          } catch {
            // The staged-hash check below still applies.
          }
        }
        leftOut.push({ path, reason: "secret-name" });
        continue;
      }
      if (st?.isDirectory()) {
        leftOut.push({ path, reason: "nested-repo" });
        continue;
      }
      if (st?.isFile() && st.size > LARGE_FILE_BYTES) {
        leftOut.push({ path, reason: "large", size: st.size });
        continue;
      }
      if (st?.isSymbolicLink()) {
        let target = "";
        try {
          target = readlinkSync(full);
        } catch {
          target = "";
        }
        const bytes = Buffer.from(target, "utf8");
        include.push(path);
        includeFiles.push({ path, kind: "link", fingerprint: sha256Hex(bytes), size: bytes.length });
        continue;
      }
      if (st?.isFile()) {
        let bytes: Buffer | undefined;
        try {
          bytes = readFileSync(full);
        } catch {
          bytes = undefined;
        }
        if (bytes !== undefined && st.size <= KEY_SCAN_BYTES && PRIVATE_KEY.test(bytes.toString("latin1"))) {
          noteBlob(path, bytes);
          leftOut.push({ path, reason: "private-key" });
          continue;
        }
        include.push(path);
        if (bytes !== undefined) {
          noteBlob(path, bytes);
          includeFiles.push({ path, kind: (st.mode & 0o111) !== 0 ? "exec" : "file", fingerprint: sha256Hex(bytes), size: bytes.length });
        } else {
          includeFiles.push({ path, kind: "file", fingerprint: "", size: st.size });
        }
        includeBytes += st.size;
        continue;
      }
      // Missing or special file: include it in the preview; makeFirstCommit refuses the change.
      include.push(path);
      includeFiles.push({ path, kind: "file", fingerprint: "", size: 0 });
    }
    if (gitignore) {
      include.push(".gitignore");
      includeFiles.push({ path: ".gitignore", kind: "file", fingerprint: sha256Hex(Buffer.from(DEFAULT_GITIGNORE)), size: Buffer.byteLength(DEFAULT_GITIGNORE) });
      includeBytes += Buffer.byteLength(DEFAULT_GITIGNORE);
    }
    const unstage = leftOut.filter((entry) => cached.has(entry.path)).map((entry) => entry.path);

    const storeConflicts: string[] = [];
    if (state.kind === "no-commits" && gitDirReal !== undefined) {
      const catFile = (args: string[]) => spawnGit(["--git-dir", gitDirReal, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      const conflicts = new Set<string>();
      for (const entry of leftOut) {
        if (entry.reason === "nested-repo") continue;
        const hashes = new Set<string>();
        const stagedHash = staged.get(entry.path);
        if (stagedHash) hashes.add(stagedHash);
        const worktreeHash = blobByPath.get(entry.path);
        if (worktreeHash) hashes.add(worktreeHash);
        for (const hash of hashes) {
          if (catFile(["cat-file", "-e", hash]).status === 0) conflicts.add(entry.path);
        }
      }
      for (const plannedFile of includeFiles) {
        const stagedHash = staged.get(plannedFile.path);
        const worktreeHash = blobByPath.get(plannedFile.path);
        if (stagedHash === undefined || worktreeHash === undefined || stagedHash === worktreeHash) continue;
        const sizeResult = catFile(["cat-file", "-s", stagedHash]);
        const size = sizeResult.status === 0 ? Number.parseInt(sizeResult.stdout.trim(), 10) : Number.NaN;
        if (size > LARGE_FILE_BYTES) {
          conflicts.add(plannedFile.path);
        } else if (!Number.isNaN(size) && size <= KEY_SCAN_BYTES) {
          const content = catFile(["cat-file", "blob", stagedHash]);
          if (content.status === 0 && PRIVATE_KEY.test(content.stdout)) conflicts.add(plannedFile.path);
        }
      }
      storeConflicts.push(...conflicts);
    }

    let branch: string;
    if (state.kind === "no-repo") {
      branch = bgitOrEmpty(dir, ["config", "--get", "init.defaultBranch"]) || "main";
    } else {
      branch = bgitOrEmpty(dir, ["symbolic-ref", "--short", "HEAD"]) || "main";
    }
    return {
      dir,
      initialise: state.kind === "no-repo",
      branch,
      gitignore,
      include,
      includeBytes,
      leftOut,
      unstage,
      includeFiles,
      storeConflicts,
      ...(state.kind === "no-commits" && gitDirReal !== undefined ? { indexFingerprint: indexFingerprint(gitDirReal) } : {}),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Anchored, literal gitignore pattern for one path. */
export function excludeLine(path: string): string {
  return "/" + path.replace(/[\\*?[!#]/g, "\\$&").replace(/ $/, "\\ ");
}

function writeGitignoreExclusive(dir: string): string {
  const path = join(dir, ".gitignore");
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
  try {
    writeSync(fd, DEFAULT_GITIGNORE);
    return inoOf(fstatSync(fd));
  } finally {
    closeSync(fd);
  }
}

function appendExcludes(gitDir: string, leftOut: readonly LeftOut[]): void {
  if (leftOut.length === 0) return;
  const infoDir = join(gitDir, "info");
  const ist = lstatSync(infoDir, { throwIfNoEntry: false });
  if (ist !== undefined && (!ist.isDirectory() || ist.isSymbolicLink())) {
    throw new Error(`${infoDir} is not a real folder, so aos will not write the exclusion list there.`);
  }
  mkdirSync(infoDir, { recursive: true });
  const excludePath = join(infoDir, "exclude");
  const est = lstatSync(excludePath, { throwIfNoEntry: false });
  if (est !== undefined && !est.isFile()) {
    throw new Error(`${excludePath} is not a regular file, so aos will not write the exclusion list there.`);
  }
  const lines = ["", EXCLUDE_HEADER];
  for (const entry of leftOut) {
    if (entry.path.includes("\n") || entry.path.includes("\r")) continue;
    lines.push(excludeLine(entry.path));
  }
  const fd = openSync(excludePath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fd, lines.join("\n") + "\n");
  } finally {
    closeSync(fd);
  }
}

/** Verifies git really ignores every left-out path (a user `.gitignore` negation would override info/exclude). */
function assertExcludesEffective(gitDir: string, dir: string, leftOut: readonly LeftOut[]): void {
  const unprotected: string[] = [];
  const normal: string[] = [];
  for (const entry of leftOut) {
    if (entry.path.includes("\n") || entry.path.includes("\r")) unprotected.push(entry.path);
    else normal.push(entry.path);
  }
  if (normal.length > 0) {
    const result = spawnGit(["--git-dir", gitDir, "--work-tree", dir, "check-ignore", "-z", "--no-index", "--stdin"], {
      encoding: "utf8",
      input: normal.join("\0") + "\0",
      timeout: GIT_TIMEOUT_MS,
    });
    if (result.status !== 0 && result.status !== 1) {
      throw new Error(`git check-ignore failed in ${dir}: ${(result.stderr || result.error?.message || "").trim()}`);
    }
    const ignored = new Set(splitNul(result.stdout));
    for (const path of normal) {
      if (!ignored.has(path)) unprotected.push(path);
    }
  }
  if (unprotected.length > 0) {
    const list = unprotected.map((path) => (path.includes("\n") || path.includes("\r") ? JSON.stringify(path) : path)).join(", ");
    throw new Error(
      `aos cannot keep these files out of a later "git add -A": ${list}. ` +
        `A negation in .gitignore (or a line break in the name) overrides the exclusion list in .git/info/exclude. ` +
        `Fix .gitignore or remove/rename those files in ${dir}, then run the command again.`,
    );
  }
}

interface SigningPolicy {
  readonly sign: boolean;
  readonly format: string;
  readonly programKey: string;
  readonly program?: string;
  readonly key?: string;
}

/** Signing policy from trusted scopes only (global, then system); repository-local settings never select a program. */
function trustedSigningPolicy(dir: string): SigningPolicy {
  const get = (key: string): string => bgitOrEmpty(dir, ["config", "--global", "--get", key]) || bgitOrEmpty(dir, ["config", "--system", "--get", key]);
  const raw = get("commit.gpgsign").trim().toLowerCase();
  const format = get("gpg.format") || "openpgp";
  const programKey = format === "ssh" ? "gpg.ssh.program" : format === "x509" ? "gpg.x509.program" : "gpg.openpgp.program";
  const program = get(programKey) || get("gpg.program") || undefined;
  const key = get("user.signingkey") || undefined;
  return { sign: ["true", "1", "yes", "on", "if-possible"].includes(raw), format, programKey, program, key };
}

export function makeFirstCommit(plan: FirstCommitPlan, options: { readonly interactive?: boolean } = {}): string {
  const interactive = options.interactive ?? true;
  const dir = plan.dir;
  const dotGit = join(dir, ".git");
  let scratch: string | undefined;
  let ignoreIno: string | undefined;
  let claimIno: string | undefined;
  let installedIno: string | undefined;
  let published = false;
  try {
    if (plan.storeConflicts && plan.storeConflicts.length > 0) {
      throw new Error(storeConflictMessage(dir, plan.storeConflicts));
    }
    let realGitDir: string | undefined;
    if (!plan.initialise) {
      realGitDir = verifyBoundRepo(dir, { requireNoAlternates: true });
      if (plan.indexFingerprint !== undefined && indexFingerprint(realGitDir) !== plan.indexFingerprint) {
        throw new Error(`the git index in ${dir} changed since aos showed the preview, so aos will not commit a different set of files. Run the command again.`);
      }
    }

    // Re-read every approved file and bind the commit to exactly the bytes that were previewed.
    const plannedFiles = plan.includeFiles ?? plan.include.map((path) => ({ path, kind: "file" as const, fingerprint: "", size: 0 }));
    const entries: { path: string; mode: string; bytes: Buffer }[] = [];
    for (const plannedFile of plannedFiles) {
      const isCreatedGitignore = plannedFile.path === ".gitignore" && plan.gitignore;
      if (isCreatedGitignore) {
        entries.push({ path: plannedFile.path, mode: "100644", bytes: Buffer.from(DEFAULT_GITIGNORE) });
        continue;
      }
      const changed = (why: string): Error => new Error(`${plannedFile.path} changed since aos showed the preview (${why}), so aos will not commit it. Run the command again.`);
      if (secretName(basename(plannedFile.path))) throw changed("its name is now secret-looking");
      const full = join(dir, plannedFile.path);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined) throw changed("it no longer exists");
      let bytes: Buffer;
      let mode: string;
      if (st.isSymbolicLink()) {
        if (plannedFile.kind !== "link") throw changed("it is now a symbolic link");
        bytes = Buffer.from(readlinkSync(full), "utf8");
        mode = "120000";
      } else if (st.isFile()) {
        if (plannedFile.kind === "link") throw changed("it is no longer a symbolic link");
        const execNow = (st.mode & 0o111) !== 0;
        if (plannedFile.kind === "exec" && !execNow) throw changed("its executable bit changed");
        if (plannedFile.kind === "file" && execNow) throw changed("its executable bit changed");
        if (st.size > LARGE_FILE_BYTES) throw changed("it is now over 50 MiB");
        bytes = readFileSync(full);
        if (bytes.length <= KEY_SCAN_BYTES && PRIVATE_KEY.test(bytes.toString("latin1"))) throw changed("it now contains a private key");
        mode = execNow ? "100755" : "100644";
      } else {
        throw changed("it is no longer a regular file");
      }
      if (plannedFile.fingerprint !== "" && sha256Hex(bytes) !== plannedFile.fingerprint) throw changed("its content changed");
      entries.push({ path: plannedFile.path, mode, bytes });
    }

    // An isolated repository and index: nothing in the work tree or the real index is staged into the commit.
    scratch = mkdtempSync(join(tmpdir(), "aos-first-commit-"));
    const scratchGit = join(scratch, "repo.git");
    const init = spawnGit(["init", "-q", "--bare", "--template=", `--initial-branch=${plan.branch}`, scratchGit], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
    if (init.status !== 0) {
      throw new Error(`git init failed: ${(init.stderr || init.error?.message || "").trim()}`);
    }
    const targetGitDir = plan.initialise ? scratchGit : (realGitDir as string);
    if (plan.initialise) {
      const bare = spawnGit(["--git-dir", scratchGit, "config", "core.bare", "false"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      if (bare.status !== 0) throw new Error(`git config failed: ${(bare.stderr || bare.error?.message || "").trim()}`);
    }

    if (plan.gitignore) {
      ignoreIno = writeGitignoreExclusive(dir);
    }

    const indexInfoParts: string[] = [];
    for (const entry of entries) {
      const hashed = spawnGit(["--git-dir", targetGitDir, "hash-object", "-w", "--stdin", "-t", "blob"], {
        encoding: "utf8",
        input: entry.bytes,
        timeout: GIT_TIMEOUT_MS,
      });
      if (hashed.status !== 0) {
        throw new Error(`git hash-object failed for ${entry.path}: ${(hashed.stderr || hashed.error?.message || "").trim()}`);
      }
      indexInfoParts.push(`${entry.mode} ${hashed.stdout.trim()}\t${entry.path}\0`);
    }
    const indexFile = join(scratch, "index");
    const updateIndex = spawnGit(["--git-dir", targetGitDir, "update-index", "-z", "--index-info"], {
      encoding: "utf8",
      input: indexInfoParts.join(""),
      env: { GIT_INDEX_FILE: indexFile },
      timeout: GIT_TIMEOUT_MS,
    });
    if (updateIndex.status !== 0) {
      throw new Error(`git update-index failed: ${(updateIndex.stderr || updateIndex.error?.message || "").trim()}`);
    }
    const writeTree = spawnGit(["--git-dir", targetGitDir, "write-tree"], {
      encoding: "utf8",
      env: { GIT_INDEX_FILE: indexFile },
      timeout: GIT_TIMEOUT_MS,
    });
    if (writeTree.status !== 0) {
      throw new Error(`git write-tree failed: ${(writeTree.stderr || writeTree.error?.message || "").trim()}`);
    }
    const tree = writeTree.stdout.trim();

    const policy = trustedSigningPolicy(dir);
    const defaultProgram = policy.format === "ssh" ? "ssh-keygen" : policy.format === "x509" ? "gpgsm" : "gpg";
    const configArgs: string[] = policy.sign
      ? [
          "-c", `gpg.format=${policy.format}`,
          "-c", `${policy.programKey}=${policy.program ?? defaultProgram}`,
          "-c", `user.signingkey=${policy.key ?? ""}`,
        ]
      : ["-c", "commit.gpgsign=false"];
    const signArg = policy.sign ? `-S${policy.key ?? ""}` : "--no-gpg-sign";
    const committed = spawnGit([...configArgs, "--git-dir", targetGitDir, "commit-tree", tree, "-m", FIRST_COMMIT_MESSAGE, signArg], {
      encoding: "utf8",
      timeout: interactive ? 300_000 : 60_000,
      env: { GIT_TERMINAL_PROMPT: "0", ...(interactive ? {} : { GPG_TTY: "" }) },
    });
    if (committed.status !== 0) {
      const detail = (committed.stderr || committed.stdout || committed.error?.message || "").trim();
      if (policy.sign) {
        throw new Error(
          `aos could not sign the first commit${interactive ? "" : " in non-interactive mode"}: ${detail}. ` +
            `Unlock your signing key${interactive ? "" : ", or run aos interactively"}, then run the command again.`,
        );
      }
      throw new Error(`git commit-tree failed: ${detail}`);
    }
    const commitHash = committed.stdout.trim();

    const excludeGitDir = plan.initialise ? scratchGit : (realGitDir as string);
    appendExcludes(excludeGitDir, plan.leftOut);
    assertExcludesEffective(excludeGitDir, dir, plan.leftOut);

    if (plan.initialise) {
      const updateRef = spawnGit(["--git-dir", scratchGit, "update-ref", `refs/heads/${plan.branch}`, commitHash], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      if (updateRef.status !== 0) {
        throw new Error(`git update-ref failed: ${(updateRef.stderr || updateRef.error?.message || "").trim()}`);
      }
      copyFileSync(indexFile, join(scratchGit, "index"));
      if (lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined) {
        throw new Error(`${dotGit} appeared while aos was preparing the first commit. Run the command again.`);
      }
      mkdirSync(dotGit);
      claimIno = inoOf(lstatSync(dotGit));
      installedIno = inoOf(lstatSync(scratchGit));
      renameSync(scratchGit, dotGit);
      const top = spawnGit(["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      if (top.status !== 0 || realpathSync(top.stdout.trim()) !== dir) {
        throw new Error(`git init in ${dir} did not make ${dotGit} the repository.`);
      }
      published = true;
    } else {
      const boundGitDir = verifyBoundRepo(dir, { requireNoAlternates: true });
      if (plan.indexFingerprint !== undefined && indexFingerprint(boundGitDir) !== plan.indexFingerprint) {
        throw new Error(`the git index in ${dir} changed since aos showed the preview. Run the command again.`);
      }
      const headRef = spawnGit(["--git-dir", boundGitDir, "symbolic-ref", "-q", "HEAD"], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      if (headRef.status !== 0 || headRef.stdout.trim() !== `refs/heads/${plan.branch}`) {
        throw new Error(`HEAD in ${dir} changed since aos showed the preview. Run the command again.`);
      }
      const tmpIndex = join(boundGitDir, `index.aos-${process.pid}-${Date.now()}`);
      const fd = openSync(tmpIndex, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
      try {
        writeSync(fd, readFileSync(indexFile));
      } finally {
        closeSync(fd);
      }
      renameSync(tmpIndex, join(boundGitDir, "index"));
      const zero = "0".repeat(commitHash.length);
      const updateRef = spawnGit(["--git-dir", boundGitDir, "update-ref", `refs/heads/${plan.branch}`, commitHash, zero], { encoding: "utf8", timeout: GIT_TIMEOUT_MS });
      if (updateRef.status !== 0) {
        throw new Error(`git update-ref failed: ${(updateRef.stderr || updateRef.error?.message || "").trim()}`);
      }
      published = true;
    }
    return commitHash.slice(0, 7);
  } catch (error) {
    const reason = (error as Error).message;
    const removed: string[] = [];
    const left: string[] = [];
    if (ignoreIno !== undefined) {
      const st = lstatSync(join(dir, ".gitignore"), { throwIfNoEntry: false });
      if (st !== undefined && inoOf(st) === ignoreIno) {
        rmSync(join(dir, ".gitignore"), { force: true });
        removed.push(".gitignore");
      } else if (st !== undefined) {
        left.push(".gitignore (aos created it, but it changed afterwards, so aos left it in place)");
      }
    }
    if (!published && plan.initialise) {
      const expected = installedIno ?? claimIno;
      if (expected !== undefined) {
        const st = lstatSync(dotGit, { throwIfNoEntry: false });
        if (st !== undefined && inoOf(st) === expected) {
          rmSync(dotGit, { recursive: true, force: true });
          removed.push(".git folder");
        } else if (st !== undefined) {
          left.push(".git (it is not the folder aos created, so aos left it in place)");
        }
      }
    }
    const leftText = left.length > 0 ? ` aos left ${left.join(" and ")}. Check ${dir} before retrying.` : "";
    if (plan.initialise) {
      const removedText =
        removed.length > 0 ? `aos removed the ${removed.join(" and ")} it made, so the folder is as it was.` : `aos made no changes in ${dir}.`;
      throw new AosError(`could not make the first commit in ${dir}: ${reason}. ${removedText}${leftText}`);
    }
    const removedText = removed.length > 0 ? ` aos removed the ${removed.join(" and ")} it made.` : "";
    throw new AosError(`could not make the first commit in ${dir}: ${reason}. Run "git status" there: some files may be staged.${removedText}${leftText}`);
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

function formatMiB(n: number): string {
  return (n / 1024 / 1024).toFixed(1) + " MiB";
}

function reasonText(entry: LeftOut): string {
  switch (entry.reason) {
    case "secret-name":
      return "secret-looking name";
    case "private-key":
      return "contains a private key";
    case "large":
      return `large: ${formatMiB(entry.size ?? 0)}`;
    case "nested-repo":
      return "separate git repository";
  }
}

/** Returns the summary lines in section 7.1. */
export function describePlan(plan: FirstCommitPlan, kind: "no-repo" | "no-commits"): string[] {
  const lines: string[] = [];
  lines.push(kind === "no-repo" ? `aos: ${plan.dir} is not a git repository.` : `aos: ${plan.dir} is a git repository with no commits.`);
  lines.push(
    kind === "no-repo"
      ? `aos: to launch here, aos can run "git init" and make a first commit:`
      : `aos: to launch here, aos can make a first commit:`,
  );
  lines.push(`  branch      ${plan.branch}`);
  lines.push(`  files       ${plan.include.length} (${formatMiB(plan.includeBytes)})`);
  lines.push(
    plan.gitignore
      ? "  .gitignore  aos creates it (.DS_Store, .env, .env.local, .env.*.local, node_modules/)"
      : "  .gitignore  yours is used",
  );
  if (plan.leftOut.length > 0) {
    const noun = plan.leftOut.length === 1 ? "file" : "files";
    lines.push(`  left out    ${plan.leftOut.length} ${noun}, which aos adds to .git/info/exclude:`);
    for (const entry of plan.leftOut.slice(0, LEFT_OUT_LIST_LIMIT)) {
      lines.push(`                ${entry.path} (${reasonText(entry)})`);
    }
    if (plan.leftOut.length > LEFT_OUT_LIST_LIMIT) {
      lines.push(`                ... and ${plan.leftOut.length - LEFT_OUT_LIST_LIMIT} more (all listed in .git/info/exclude)`);
    }
  }
  return lines;
}

export function githubRepoName(dir: string): string | undefined {
  const name = basename(dir).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return name === "" || name === "." || name === ".." || name.length > 100 ? undefined : name;
}

export function hostGh(hostEnv: NodeJS.ProcessEnv): GhClient {
  const env = { ...hostToolEnv("gh", hostEnv), GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
  const run = (args: string[]) =>
    spawnSync("gh", args, { encoding: "utf8", timeout: 60_000, env, stdio: ["ignore", "pipe", "pipe"] });
  const toStep = (result: SpawnSyncReturns<string>): StepResult => ({
    ok: !result.error && result.status === 0,
    detail: (result.stderr || result.stdout || result.error?.message || "").trim(),
  });
  return {
    status(): GhStatus {
      const auth = run(["auth", "status", "--hostname", "github.com"]);
      if ((auth.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { kind: "missing" };
      if (auth.error || auth.status !== 0) return { kind: "logged-out" };
      const user = run(["api", "--hostname", "github.com", "user", "--jq", ".login"]);
      if (user.error || user.status !== 0) return { kind: "logged-out" };
      const login = (user.stdout ?? "").trim();
      if (/^[A-Za-z0-9-]+$/.test(login)) return { kind: "ready", login };
      return { kind: "logged-out" };
    },
    createPrivateRepo(slug: string): StepResult {
      return toStep(run(["repo", "create", slug, "--private"]));
    },
    push(dir: string, url: string, branch: string, tip: string): StepResult {
      const result = spawnGit(
        [
          "-C", dir,
          "-c", "credential.helper=",
          "-c", "credential.helper=!gh auth git-credential",
          "-c", `remote.origin.url=${url}`,
          "-c", `remote.origin.pushurl=${url}`,
          "push", "-q", "-u", "origin", `${tip}:refs/heads/${branch}`,
        ],
        { encoding: "utf8", timeout: 120_000, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(dir), GIT_TERMINAL_PROMPT: "0" } },
      );
      return toStep(result);
    },
  };
}

function lastLine(detail: string): string {
  const lines = detail.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return lines.at(-1) ?? "unknown error";
}

/** True when a url.<base>.pushInsteadOf rule in any scope would redirect `url`; unverifiable config also refuses. */
function pushRewriteMatches(dir: string, url: string): boolean {
  const result = runGit(dir, ["config", "--get-regexp", "^url\\..*\\.pushinsteadof$"]);
  if (result.status === 1) return false;
  if (result.status !== 0) return true;
  for (const line of result.stdout.split("\n")) {
    const separator = line.indexOf(" ");
    if (separator < 0) continue;
    const prefix = line.slice(separator + 1).trim();
    if (url.startsWith(prefix)) return true;
  }
  return false;
}

/** Reason the repository no longer matches the approved commit/branch, or undefined when it still does. */
function pushBindingBroken(dir: string, branch: string, tip: string): string | undefined {
  try {
    verifyBoundRepo(dir, { requireNoAlternates: false });
  } catch (error) {
    return (error as Error).message;
  }
  const headRef = runGit(dir, ["symbolic-ref", "-q", "HEAD"]);
  if (headRef.status !== 0 || headRef.stdout.trim() !== `refs/heads/${branch}`) return `HEAD is no longer on ${branch}`;
  for (const rev of ["HEAD", `refs/heads/${branch}`]) {
    const result = runGit(dir, ["rev-parse", "--verify", "--quiet", rev]);
    if (result.status !== 0 || result.stdout.trim() !== tip) return `${branch} no longer points at the approved commit`;
  }
  return undefined;
}

async function offerGithubRemote(plan: FirstCommitPlan, options: EnsureRepoOptions, tip: string): Promise<void> {
  const dir = plan.dir;
  const branch = plan.branch;
  const name = githubRepoName(dir);
  const hint = (slug: string | undefined): string =>
    `aos: the repository is local only. To put it on GitHub, create an empty repository there and run: git remote add origin https://github.com/${slug ?? "<owner>/<repo>"}.git && git push -u origin ${branch}`;
  try {
    if (!options.interactive) {
      options.log(hint(undefined));
      return;
    }
    const remotes = runGit(dir, ["remote"]);
    if (remotes.status !== 0) {
      options.log(`aos: could not list the remotes in ${dir}, so aos does not offer to create one.`);
      options.log(hint(undefined));
      return;
    }
    if (remotes.stdout.trim() !== "") {
      options.log(`aos: ${dir} already has a remote, so aos does not offer to create one. Push ${branch} when you are ready.`);
      return;
    }
    if (name === undefined) {
      options.log(`aos: the folder name "${basename(dir)}" is not a valid GitHub repository name, so aos does not offer to create one.`);
      options.log(hint(undefined));
      return;
    }
    const status = options.gh.status();
    if (status.kind === "missing") {
      options.log("aos: gh is not installed, so aos cannot offer to create a GitHub repository.");
      options.log(hint(undefined));
      return;
    }
    if (status.kind === "logged-out") {
      options.log('aos: gh is not logged in to github.com (run "gh auth login"), so aos cannot offer to create a GitHub repository.');
      options.log(hint(undefined));
      return;
    }
    const slug = `${status.login}/${name}`;
    const url = `https://github.com/${slug}.git`;
    if (pushRewriteMatches(dir, url)) {
      options.log(`aos: a git url rewrite (pushInsteadOf) would redirect ${url}, so aos cannot bind the push to ${slug} and does not offer to create it.`);
      options.log(hint(slug));
      return;
    }
    if (!(await options.confirm(`Create a private GitHub repository ${slug} and push ${branch} to it?`))) {
      options.log(hint(slug));
      return;
    }
    const broken = pushBindingBroken(dir, branch, tip);
    if (broken !== undefined) {
      options.log(`aos: the repository changed after you approved (${broken}), so aos does not create or push.`);
      options.log(hint(slug));
      return;
    }
    if (pushRewriteMatches(dir, url)) {
      options.log(`aos: a git url rewrite (pushInsteadOf) would redirect ${url}, so aos does not create or push.`);
      options.log(hint(slug));
      return;
    }
    const created = options.gh.createPrivateRepo(slug);
    if (!created.ok) {
      options.log(`aos: could not create the GitHub repository ${slug}: ${lastLine(created.detail)}. The repository stays local only.`);
      return;
    }
    const add = runGit(dir, ["remote", "add", "origin", url]);
    if (add.status !== 0) {
      const detail = (add.stderr || add.stdout || add.error?.message || "").trim();
      options.log(
        `aos: created https://github.com/${slug}, but could not add it as origin: ${lastLine(detail)}. Run "git remote add origin ${url} && git push -u origin ${branch}" in ${dir}.`,
      );
      return;
    }
    const originUrl = runGit(dir, ["remote", "get-url", "origin"]);
    const originPushUrl = runGit(dir, ["remote", "get-url", "--push", "origin"]);
    if (
      originUrl.status !== 0 || originUrl.stdout.trim() !== url ||
      originPushUrl.status !== 0 || originPushUrl.stdout.trim() !== url ||
      pushRewriteMatches(dir, url)
    ) {
      options.log(`aos: created https://github.com/${slug}, but origin does not point exactly at ${url}, so aos does not push. Check "git remote -v" in ${dir}.`);
      return;
    }
    const brokenAgain = pushBindingBroken(dir, branch, tip);
    if (brokenAgain !== undefined) {
      options.log(`aos: created https://github.com/${slug}, but the repository changed (${brokenAgain}), so aos does not push. Check ${dir}, then push when ready.`);
      return;
    }
    const pushed = options.gh.push(dir, url, branch, tip);
    if (!pushed.ok) {
      options.log(
        `aos: created https://github.com/${slug}, but could not push ${branch}: ${lastLine(pushed.detail)}. Run "git push -u origin ${branch}" in ${dir} to try again.`,
      );
      return;
    }
    options.log(`aos: pushed ${branch} to https://github.com/${slug} (private).`);
    options.log(`aos: to stop agents from force pushing or deleting branches there, run "aos github ruleset ${slug}".`);
  } catch (error) {
    // The remote offer is optional: a failed gh subprocess must not abort a launch the local commit already allows.
    options.log(`aos: the GitHub offer failed (${(error as Error).message}), so the repository stays local only.`);
    options.log(hint(undefined));
  }
}

export async function ensureCommittedRepo(options: EnsureRepoOptions): Promise<void> {
  const { paths, interactive, gitInit } = options;
  const state = inspectRepoState(options.cwd);
  if (state.kind === "committed") return;
  assertBootstrapAllowed(state.dir, paths, options.home ?? homedir());
  if (!gitInit && !interactive) {
    const action = state.kind === "no-repo" ? "run git init and make a first commit here" : "make the first commit";
    const noun = state.kind === "no-repo" ? "is not a git repository" : "is a git repository with no commits";
    throw new AosError(
      `${state.dir} ${noun}, and aos cannot ask before it makes one because this is not an interactive terminal. Run "aos ${options.agentName} --git-init" to ${action}, or make one yourself.`,
    );
  }
  assertGitIdentity(state.dir);
  const plan = planFirstCommit(state);
  if (plan.storeConflicts.length > 0) {
    throw new AosError(storeConflictMessage(plan.dir, plan.storeConflicts));
  }
  for (const line of describePlan(plan, state.kind)) options.log(line);
  if (!gitInit) {
    const question = state.kind === "no-repo" ? "Create the repository and make the first commit?" : "Make the first commit?";
    const ok = await options.confirm(question);
    if (!ok) {
      throw new AosError(`aos needs a git repository with at least one commit to launch ${options.agentName}. Nothing was changed in ${state.dir}.`);
    }
  }
  const short = makeFirstCommit(plan, { interactive });
  options.log(`aos: made the first commit ${short} on ${plan.branch} in ${plan.dir} (${plan.include.length} files).`);
  let tip: string;
  try {
    tip = bgit(plan.dir, ["rev-parse", "HEAD"]);
  } catch {
    options.log(`aos: could not read back the first commit in ${plan.dir}, so aos does not offer to create a GitHub repository.`);
    return;
  }
  await offerGithubRemote(plan, options, tip);
}
