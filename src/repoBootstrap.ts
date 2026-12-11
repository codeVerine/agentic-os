import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { AosError } from "./errors.ts";
import { spawnGit } from "./git.ts";
import { hostToolEnv } from "./hostenv.ts";
import { assertStateOutsideProjectMounts, type AosPaths } from "./paths.ts";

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
  /** `git push -u origin <branch>` in dir, with gh as the only credential helper. */
  push(dir: string, branch: string): StepResult;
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

function runGit(dir: string, args: readonly string[], input?: string): SpawnSyncReturns<string> {
  return spawnGit(["-C", dir, ...args], { encoding: "utf8", env: bootstrapEnv(dir), ...(input === undefined ? {} : { input }) });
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
  assertStateOutsideProjectMounts([paths.root, paths.secrets, paths.run, paths.gitdirs], [dir]);
  const realOrFallback = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  const realRoot = realOrFallback(paths.root);
  const realProjects = realOrFallback(paths.projects);
  const insideRoot = dir === realRoot || dir.startsWith(realRoot + sep);
  if (insideRoot && !(dir.startsWith(realProjects + sep))) {
    throw new AosError(
      `aos does not make a git repository in ${dir}, because it is inside the aos state folder ${paths.root}. Use a folder under ${paths.projects} or any folder outside ${paths.root}.`,
    );
  }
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
    }

    const include: string[] = [];
    const leftOut: LeftOut[] = [];
    let includeBytes = 0;
    for (const path of candidates) {
      if (path.endsWith("/")) {
        leftOut.push({ path, reason: "nested-repo" });
        continue;
      }
      if (secretName(basename(path))) {
        leftOut.push({ path, reason: "secret-name" });
        continue;
      }
      const full = join(dir, path);
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st?.isDirectory()) {
        leftOut.push({ path, reason: "nested-repo" });
        continue;
      }
      if (st?.isFile() && st.size > LARGE_FILE_BYTES) {
        leftOut.push({ path, reason: "large", size: st.size });
        continue;
      }
      if (st?.isFile() && st.size <= KEY_SCAN_BYTES) {
        let containsKey = false;
        try {
          containsKey = PRIVATE_KEY.test(readFileSync(full, "latin1"));
        } catch {
          containsKey = false;
        }
        if (containsKey) {
          leftOut.push({ path, reason: "private-key" });
          continue;
        }
      }
      include.push(path);
      if (st?.isFile()) includeBytes += st.size;
    }
    if (gitignore) {
      include.push(".gitignore");
      includeBytes += Buffer.byteLength(DEFAULT_GITIGNORE);
    }
    const unstage = leftOut.filter((entry) => cached.has(entry.path)).map((entry) => entry.path);
    let branch: string;
    if (state.kind === "no-repo") {
      branch = bgitOrEmpty(dir, ["config", "--get", "init.defaultBranch"]) || "main";
    } else {
      branch = bgitOrEmpty(dir, ["symbolic-ref", "--short", "HEAD"]) || "main";
    }
    return { dir, initialise: state.kind === "no-repo", branch, gitignore, include, includeBytes, leftOut, unstage };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Anchored, literal gitignore pattern for one path. */
export function excludeLine(path: string): string {
  return "/" + path.replace(/[\\*?[!#]/g, "\\$&").replace(/ $/, "\\ ");
}

function appendExcludes(dotGit: string, leftOut: readonly LeftOut[]): void {
  if (leftOut.length === 0) return;
  mkdirSync(join(dotGit, "info"), { recursive: true });
  const lines = ["", EXCLUDE_HEADER];
  for (const entry of leftOut) {
    if (entry.path.includes("\n") || entry.path.includes("\r")) continue;
    lines.push(excludeLine(entry.path));
  }
  appendFileSync(join(dotGit, "info", "exclude"), lines.join("\n") + "\n");
}

export function makeFirstCommit(plan: FirstCommitPlan): string {
  const dotGit = join(plan.dir, ".git");
  let createdGit = false;
  let createdIgnore = false;
  try {
    if (plan.initialise) {
      if (lstatSync(dotGit, { throwIfNoEntry: false }) !== undefined) {
        throw new AosError(`${dotGit} appeared while aos was preparing the first commit. Run the command again.`);
      }
      bgit(plan.dir, ["init", "-q", `--initial-branch=${plan.branch}`]);
      createdGit = true;
      const top = realpathSync(bgit(plan.dir, ["rev-parse", "--show-toplevel"]));
      const gitDir = realpathSync(bgit(plan.dir, ["rev-parse", "--absolute-git-dir"]));
      if (top !== plan.dir || gitDir !== realpathSync(dotGit)) {
        throw new AosError(`git init in ${plan.dir} did not make ${dotGit} the repository.`);
      }
    }
    if (plan.gitignore) {
      writeFileSync(join(plan.dir, ".gitignore"), DEFAULT_GITIGNORE, { flag: "wx" });
      createdIgnore = true;
    }
    appendExcludes(dotGit, plan.leftOut);
    if (plan.unstage.length > 0) {
      bgit(plan.dir, ["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], plan.unstage.join("\0"));
    }
    if (plan.include.length > 0) {
      bgit(plan.dir, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], plan.include.join("\0"));
    }
    bgit(plan.dir, ["commit", "-q", "--allow-empty", "--no-verify", "-m", FIRST_COMMIT_MESSAGE]);
    return bgit(plan.dir, ["rev-parse", "--short", "HEAD"]);
  } catch (error) {
    if (createdIgnore) rmSync(join(plan.dir, ".gitignore"), { force: true });
    if (createdGit) rmSync(dotGit, { recursive: true, force: true });
    const reason = (error as Error).message;
    if (plan.initialise) {
      throw new AosError(
        `could not make the first commit in ${plan.dir}: ${reason}. aos removed the .git folder${createdIgnore ? " and .gitignore" : ""} it made, so the folder is as it was.`,
      );
    }
    throw new AosError(`could not make the first commit in ${plan.dir}: ${reason}. Run "git status" there: some files may be staged.`);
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
      const login = user.stdout.trim();
      if (!user.error && user.status === 0 && /^[A-Za-z0-9-]+$/.test(login)) return { kind: "ready", login };
      return { kind: "logged-out" };
    },
    createPrivateRepo(slug: string): StepResult {
      return toStep(run(["repo", "create", slug, "--private"]));
    },
    push(dir: string, branch: string): StepResult {
      const result = spawnGit(
        ["-C", dir, "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "-q", "-u", "origin", branch],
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

async function offerGithubRemote(plan: FirstCommitPlan, options: EnsureRepoOptions): Promise<void> {
  const dir = plan.dir;
  const branch = plan.branch;
  const name = githubRepoName(dir);
  const hint = (slug: string | undefined): string =>
    `aos: the repository is local only. To put it on GitHub, create an empty repository there and run: git remote add origin https://github.com/${slug ?? "<owner>/<repo>"}.git && git push -u origin ${branch}`;
  if (!options.interactive) {
    options.log(hint(undefined));
    return;
  }
  if (bgitOrEmpty(dir, ["remote"]) !== "") {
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
  if (!(await options.confirm(`Create a private GitHub repository ${slug} and push ${branch} to it?`))) {
    options.log(hint(slug));
    return;
  }
  const created = options.gh.createPrivateRepo(slug);
  if (!created.ok) {
    options.log(`aos: could not create the GitHub repository ${slug}: ${lastLine(created.detail)}. The repository stays local only.`);
    return;
  }
  const url = `https://github.com/${slug}.git`;
  const add = runGit(dir, ["remote", "add", "origin", url]);
  if (add.status !== 0) {
    const detail = (add.stderr || add.stdout || add.error?.message || "").trim();
    options.log(
      `aos: created https://github.com/${slug}, but could not add it as origin: ${lastLine(detail)}. Run "git remote add origin ${url} && git push -u origin ${branch}" in ${dir}.`,
    );
    return;
  }
  const pushed = options.gh.push(dir, branch);
  if (!pushed.ok) {
    options.log(
      `aos: created https://github.com/${slug}, but could not push ${branch}: ${lastLine(pushed.detail)}. Run "git push -u origin ${branch}" in ${dir} to try again.`,
    );
    return;
  }
  options.log(`aos: pushed ${branch} to https://github.com/${slug} (private).`);
  options.log(`aos: to stop agents from force pushing or deleting branches there, run "aos github ruleset ${slug}".`);
}

export async function ensureCommittedRepo(options: EnsureRepoOptions): Promise<void> {
  const { paths, interactive, gitInit } = options;
  const state = inspectRepoState(options.cwd);
  if (state.kind === "committed") return;
  assertBootstrapAllowed(state.dir, paths, options.home ?? homedir());
  assertGitIdentity(state.dir);
  if (!gitInit && !interactive) {
    const action = state.kind === "no-repo" ? "run git init and make a first commit here" : "make the first commit";
    const noun = state.kind === "no-repo" ? "is not a git repository" : "is a git repository with no commits";
    throw new AosError(
      `${state.dir} ${noun}, and aos cannot ask before it makes one because this is not an interactive terminal. Run "aos ${options.agentName} --git-init" to ${action}, or make one yourself.`,
    );
  }
  const plan = planFirstCommit(state);
  for (const line of describePlan(plan, state.kind)) options.log(line);
  if (!gitInit) {
    const question = state.kind === "no-repo" ? "Create the repository and make the first commit?" : "Make the first commit?";
    const ok = await options.confirm(question);
    if (!ok) {
      throw new AosError(`aos needs a git repository with at least one commit to launch ${options.agentName}. Nothing was changed in ${state.dir}.`);
    }
  }
  const short = makeFirstCommit(plan);
  options.log(`aos: made the first commit ${short} on ${plan.branch} in ${plan.dir} (${plan.include.length} files).`);
  await offerGithubRemote(plan, options);
}
