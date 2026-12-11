import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { AosError } from "./errors.ts";
import { spawnGit } from "./git.ts";
import { assertProjectOutsideHome, canonicalPath, type AosPaths } from "./paths.ts";

export const LARGE_FILE_BYTES = 50 * 1024 * 1024;
const KEY_SCAN_BYTES = 1024 * 1024;
const LIST_MAX_BYTES = 64 * 1024 * 1024;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const SECRET_NAMES = new Set([".pypirc", ".netrc", ".git-credentials", ".credentials.json", ".htpasswd", "credentials.json", "auth.json",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]);
const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".ppk", ".kdbx", ".tfstate", ".tfstate.backup"];
export const DEFAULT_EXCLUDES = [".DS_Store", ".env", ".env.local", ".env.*.local", "node_modules/"];
const LEFT_OUT_LIST_LIMIT = 20;

export type RepoState = { readonly kind: "committed" } | { readonly kind: "bootstrap"; readonly dir: string };
export type LeftOutReason = "large" | "secret-name" | "private-key" | "unreadable" | "nested-repo";
export interface LeftOut { readonly path: string; readonly reason: LeftOutReason; readonly size?: number }
export interface UserGitSettings {
  readonly name: string;
  readonly email: string;
  readonly branch: string;
  /** Absolute paths, or undefined when not set. Plain data files: git reads patterns from them. */
  readonly excludesFile: string | undefined;
  readonly attributesFile: string | undefined;
  /** Validated init formats from the user's config, passed explicitly to the isolated init. */
  readonly objectFormat: string | undefined;
  readonly refStorage: string | undefined;
  /** The user's config asks for signed commits. The first commit is never signed. */
  readonly wantsSigning: boolean;
}
export interface FirstCommitPlan {
  readonly dir: string;
  readonly settings: UserGitSettings;
  readonly include: readonly string[];
  readonly includeBytes: number;
  readonly leftOut: readonly LeftOut[];
}
export interface EnsureRepoOptions {
  readonly cwd: string;
  readonly agentName: string;
  readonly gitInit: boolean;
  readonly interactive: boolean;
  readonly paths: AosPaths;
  readonly confirm: (question: string) => Promise<boolean>;
  readonly log: (line: string) => void;
  readonly home?: string;
}

interface IsoOptions { readonly gitDir?: string; readonly input?: string; readonly env?: Record<string, string>; readonly maxBuffer?: number }

// Every bootstrap git call runs with no system or global config, so no program from any config can run.
function isoGit(dir: string, settings: Pick<UserGitSettings, "excludesFile" | "attributesFile">, args: readonly string[], options: IsoOptions = {}) {
  const config = [
    ...(settings.excludesFile === undefined ? [] : ["-c", `core.excludesFile=${settings.excludesFile}`]),
    ...(settings.attributesFile === undefined ? [] : ["-c", `core.attributesFile=${settings.attributesFile}`]),
    "-c", "commit.gpgSign=false",
    "-c", "gc.auto=0",
  ];
  const location = options.gitDir === undefined ? [] : [`--git-dir=${options.gitDir}`, `--work-tree=${dir}`];
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CEILING_DIRECTORIES: dirname(dir), GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", ...options.env };
  return spawnGit([...location, "-C", dir, ...config, ...args], {
    encoding: "utf8",
    env,
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
  });
}

function isoGitOk(dir: string, settings: UserGitSettings, args: readonly string[], options: IsoOptions = {}): string {
  const result = isoGit(dir, settings, args, options);
  if (result.error !== undefined || result.status !== 0) {
    throw new AosError(`git ${args[0]} failed in ${dir}: ${(result.stderr || result.error?.message || result.stdout || "").trim()}`);
  }
  return result.stdout.trim();
}

function pickFormat(value: string, allowed: readonly string[]): string | undefined { return allowed.includes(value) ? value : undefined; }

function readUserGitSettings(dir: string): UserGitSettings {
  const read = (...args: string[]) => {
    const r = spawnGit(["-C", dir, "config", ...args], { encoding: "utf8", env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const configuredBranch = read("--get", "init.defaultBranch");
  const branch = configuredBranch !== "" && spawnGit(["check-ref-format", "--branch", configuredBranch]).status === 0 ? configuredBranch : "main";
  const signing = spawnGit(["-C", dir, "config", "--type=bool", "--get", "commit.gpgSign"], { encoding: "utf8", env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
  const wantsSigning = signing.status === 0 ? signing.stdout.trim() === "true" : !(signing.status === 1 && signing.stderr.trim() === "");
  return {
    name: read("--get", "user.name"),
    email: read("--get", "user.email"),
    branch,
    excludesFile: read("--path", "--get", "core.excludesFile") || undefined,
    attributesFile: read("--path", "--get", "core.attributesFile") || undefined,
    objectFormat: pickFormat(read("--get", "init.defaultObjectFormat"), ["sha1", "sha256"]),
    refStorage: pickFormat(read("--get", "init.defaultRefStorage"), ["files", "reftable"]),
    wantsSigning,
  };
}

export function inspectRepoState(cwd: string): RepoState {
  let dir: string;
  try { dir = realpathSync(cwd); } catch { throw new AosError(`Current directory ${cwd} does not exist.`); }
  if (lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined) {
    // Accept HEAD only when discovery actually used this local .git; an invalid local entry
    // (for example an empty folder) must not fall back to a committed parent repository.
    const localTop = spawnGit(["-C", dir, "rev-parse", "--show-toplevel"]);
    const usedLocal = localTop.status === 0 && realpathSync(localTop.stdout.trim()) === dir;
    if (usedLocal && spawnGit(["-C", dir, "rev-parse", "--verify", "--quiet", "HEAD"]).status === 0) return { kind: "committed" };
    throw new AosError(`${dir} has a .git with no commits. aos sets up only folders that have no .git. Make the first commit yourself (git add -A && git commit -m "Initial commit"), then run the command again.`);
  }
  const top = spawnGit(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (top.status === 0) {
    const root = realpathSync(top.stdout.trim());
    if (spawnGit(["-C", root, "rev-parse", "--verify", "--quiet", "HEAD"]).status === 0) return { kind: "committed" };
    throw new AosError(`${dir} is inside the git repository ${root}, which has no commits yet. Make the first commit in ${root} yourself, then run the command again.`);
  }
  if (top.stderr.includes("not a git repository")) return { kind: "bootstrap", dir };
  throw new AosError(`git could not inspect ${dir}: ${top.stderr.trim()}`);
}

export function assertBootstrapAllowed(dir: string, paths: AosPaths, home: string): void {
  assertProjectOutsideHome(dir, home);
  if (dir.includes(":") || dir.includes(",")) {
    throw new AosError(`Project path ${dir} contains ":" or ",", which Docker bind mounts cannot express.`);
  }
  const privateDirs = [paths.secrets, paths.run, paths.gitdirs, paths.worktrees, paths.githubRepos, join(paths.root, "state")];
  try {
    for (const name of readdirSync(paths.secrets)) privateDirs.push(join(paths.secrets, name));
  } catch { /* No secrets folder to list; the folder itself is still checked below. */ }
  for (const candidate of privateDirs) {
    const p = canonicalPath(candidate);
    if (dir === p || dir.startsWith(p + sep) || p.startsWith(dir + sep)) {
      throw new AosError(`aos does not make a git repository in ${dir}, because it overlaps the private aos state folder ${p}. Use a project folder outside it.`);
    }
  }
}

export function secretName(base: string): boolean {
  const name = base.toLowerCase();
  if (name === ".env" || (name.startsWith(".env.") && !/\.(?:example|sample|template|dist)$/.test(name))) return true;
  return SECRET_NAMES.has(name) || SECRET_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** Anchored, literal gitignore pattern for one path. */
export function excludeLine(path: string): string {
  return "/" + path.replace(/[\\*?[!#]/g, "\\$&").replace(/ $/, "\\ ");
}

/** Attribute values for paths, in batches bounded by count and bytes so output stays under spawnSync's buffer. */
function checkAttrs(dir: string, settings: UserGitSettings, probe: string, paths: readonly string[]): Map<string, Map<string, string>> {
  const found = new Map<string, Map<string, string>>();
  let batch: string[] = [];
  let batchBytes = 0;
  const flush = (): void => {
    if (batch.length === 0) return;
    const result = isoGit(dir, settings, ["check-attr", "-z", "--stdin", "filter", "working-tree-encoding"], { gitDir: probe, input: batch.join("\0") + "\0" });
    if (result.error !== undefined || result.status !== 0) throw new AosError(`git check-attr failed in ${dir}: ${(result.stderr || result.error?.message || "").trim()}`);
    const tokens = (result.stdout ?? "").split("\0");
    if (tokens.at(-1) === "") tokens.pop();
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const path = tokens[i] ?? ""; const attr = tokens[i + 1] ?? ""; const value = tokens[i + 2] ?? "";
      if (value === "unspecified" || value === "unset") continue;
      let entry = found.get(path);
      if (entry === undefined) { entry = new Map(); found.set(path, entry); }
      entry.set(attr, value);
    }
    batch = [];
    batchBytes = 0;
  };
  for (const path of paths) {
    const bytes = Buffer.byteLength(path, "utf8") + 1;
    if (batch.length > 0 && (batch.length >= 4000 || batchBytes + bytes > 256 * 1024)) flush();
    batch.push(path);
    batchBytes += bytes;
  }
  flush();
  return found;
}

export function planFirstCommit(dir: string, settings: UserGitSettings): FirstCommitPlan {
  const scratch = mkdtempSync(join(tmpdir(), "aos-first-commit-"));
  try {
    const probe = join(scratch, "probe.git");
    isoGitOk(scratch, settings, ["init", "-q", "--bare", "--template=", probe]);
    mkdirSync(join(probe, "info"));
    writeFileSync(join(probe, "info", "exclude"), DEFAULT_EXCLUDES.join("\n") + "\n");
    const list = isoGit(dir, settings, ["ls-files", "-z", "--others", "--exclude-standard"], { gitDir: probe, maxBuffer: LIST_MAX_BYTES });
    if ((list.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") throw new AosError(`${dir} has too many files for aos to list (more than 64 MiB of file names). Make the first commit yourself, then run the command again.`);
    if (list.error !== undefined || list.status !== 0) {
      throw new AosError(`git ls-files failed in ${dir}: ${(list.stderr || list.error?.message || "").trim()}`);
    }
    const candidates = (list.stdout ?? "").split("\0").filter((entry) => entry !== "");
    const attrsByPath = checkAttrs(dir, settings, probe, candidates);
    const include: string[] = [];
    const leftOut: LeftOut[] = [];
    let includeBytes = 0;
    for (const path of candidates) {
      const full = join(dir, path);
      if (path.endsWith("/")) { leftOut.push({ path, reason: "nested-repo" }); continue; }
      if (secretName(basename(path))) { leftOut.push({ path, reason: "secret-name" }); continue; }
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (st === undefined) { leftOut.push({ path, reason: "unreadable" }); continue; }
      if (st.isFile() && st.size > LARGE_FILE_BYTES) { leftOut.push({ path, reason: "large", size: st.size }); continue; }
      if (st.isFile()) {
        // Encoded files skip the raw scan here; their actual staged blobs are checked below.
        const encoded = attrsByPath.get(path)?.has("working-tree-encoding") === true;
        if (!encoded && st.size <= KEY_SCAN_BYTES) {
          let text: string;
          try { text = readFileSync(full, "latin1"); } catch { leftOut.push({ path, reason: "unreadable" }); continue; }
          if (PRIVATE_KEY.test(text)) { leftOut.push({ path, reason: "private-key" }); continue; }
        } else {
          try { accessSync(full, constants.R_OK); } catch { leftOut.push({ path, reason: "unreadable" }); continue; }
        }
      }
      include.push(path);
      if (st.isFile()) includeBytes += st.size;
    }
    const filtered = include.filter((path) => attrsByPath.get(path)?.has("filter"));
    if (filtered.length > 0) throw new AosError(`Some files in ${dir} use a git filter (for example Git LFS): ${filtered.slice(0, 5).join(", ")}. aos makes the first commit without your git config, so it cannot apply the filter. Make the first commit yourself, then run the command again.`);
    // Stage encoded files into the probe and check the exact blobs git would store (size and key scan).
    const encoded = include.filter((path) => attrsByPath.get(path)?.has("working-tree-encoding"));
    if (encoded.length > 0) {
      isoGitOk(dir, settings, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { gitDir: probe, input: encoded.join("\0") });
      // Resolve object IDs from the index; paths are never parsed as revisions (`:0:x` would mean stage 0 of x).
      const stagedIds = new Map<string, string>();
      const stageList = isoGit(dir, settings, ["ls-files", "--stage", "-z"], { gitDir: probe, maxBuffer: LIST_MAX_BYTES });
      if (stageList.error !== undefined || stageList.status !== 0) throw new AosError(`git ls-files failed in ${dir}: ${(stageList.stderr || stageList.error?.message || "").trim()}`);
      for (const entry of (stageList.stdout ?? "").split("\0")) {
        const tab = entry.indexOf("\t"); const oid = tab > 0 ? entry.slice(0, tab).split(" ")[1] : undefined;
        if (oid) stagedIds.set(entry.slice(tab + 1), oid);
      }
      for (const path of encoded) {
        const oid = stagedIds.get(path);
        if (oid === undefined) throw new AosError(`git cat-file failed in ${dir}: no staged blob for ${path}`);
        const sizeResult = isoGit(dir, settings, ["cat-file", "-s", oid], { gitDir: probe, maxBuffer: LIST_MAX_BYTES });
        const blobSize = Number.parseInt((sizeResult.stdout ?? "").trim(), 10);
        if (sizeResult.error !== undefined || sizeResult.status !== 0 || Number.isNaN(blobSize)) throw new AosError(`git cat-file failed in ${dir}: ${(sizeResult.stderr || sizeResult.error?.message || "").trim()}`);
        if (blobSize > LARGE_FILE_BYTES) throw new AosError(`${path} in ${dir} becomes a ${(blobSize / 1024 / 1024).toFixed(1)} MiB blob after git applies its encoding conversion, over the 50 MiB limit aos commits. aos will not make the first commit here. Make the first commit yourself, then run the command again.`);
        const content = isoGit(dir, settings, ["cat-file", "blob", oid], { gitDir: probe, maxBuffer: LIST_MAX_BYTES });
        if (content.error !== undefined || content.status !== 0) throw new AosError(`git cat-file failed in ${dir}: ${(content.stderr || content.error?.message || "").trim()}`);
        if (PRIVATE_KEY.test(content.stdout)) throw new AosError(`${path} in ${dir} contains a private key after git applies its encoding conversion, so aos will not make the first commit here. Make the first commit yourself, then run the command again.`);
        includeBytes += blobSize - (lstatSync(join(dir, path), { throwIfNoEntry: false })?.size ?? blobSize);
      }
    }
    return { dir, settings, include, includeBytes, leftOut };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function excludeFileText(leftOut: readonly LeftOut[]): string {
  const lines = ["# Written by aos with the first commit.", ...DEFAULT_EXCLUDES];
  if (leftOut.length > 0) {
    lines.push("# Left out of the first commit by aos (large, secret-looking or unreadable files):");
    for (const entry of leftOut) if (!entry.path.includes("\n") && !entry.path.includes("\r")) lines.push(excludeLine(entry.path));
  }
  return lines.join("\n") + "\n";
}

export function makeFirstCommit(plan: FirstCommitPlan): string {
  const { dir, settings } = plan;
  const dotGit = join(dir, ".git");
  try {
    mkdirSync(dotGit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new AosError(`${dir}/.git appeared while aos was asking. aos changed nothing. Run the command again.`);
    }
    throw error;
  }
  try {
    isoGitOk(dir, settings, [
      "init", "-q", "--template=", `--initial-branch=${settings.branch}`,
      ...(settings.objectFormat === undefined ? [] : [`--object-format=${settings.objectFormat}`]),
      ...(settings.refStorage === undefined ? [] : [`--ref-format=${settings.refStorage}`]),
    ]);
    mkdirSync(join(dotGit, "info"));
    writeFileSync(join(dotGit, "info", "exclude"), excludeFileText(plan.leftOut), { flag: "wx" });
    const at = { gitDir: dotGit };
    if (plan.include.length > 0) {
      isoGitOk(dir, settings, ["add", "--pathspec-from-file=-", "--pathspec-file-nul"], { ...at, input: plan.include.join("\0") });
    }
    const who = { GIT_AUTHOR_NAME: settings.name, GIT_AUTHOR_EMAIL: settings.email, GIT_COMMITTER_NAME: settings.name, GIT_COMMITTER_EMAIL: settings.email };
    isoGitOk(dir, settings, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "Initial commit"], { ...at, env: who });
    return isoGitOk(dir, settings, ["rev-parse", "--short", "HEAD"], at);
  } catch (error) {
    rmSync(dotGit, { recursive: true, force: true });
    throw new AosError(`could not make the first commit in ${dir}: ${(error as Error).message}. aos removed the .git folder it made, so the folder is as it was.`);
  }
}

const REASON_TEXT: Record<string, string> = { "secret-name": "secret-looking name", "private-key": "contains a private key", unreadable: "could not be read", "nested-repo": "separate git repository" };
function reasonText(entry: LeftOut): string { return entry.reason === "large" ? `large: ${(((entry.size ?? 0) / 1024 / 1024)).toFixed(1)} MiB` : (REASON_TEXT[entry.reason] ?? entry.reason); }

/** Returns the summary lines (block S). */
export function describePlan(plan: FirstCommitPlan): string[] {
  const line = (label: string, value: string) => `  ${label.padEnd(12)}${value}`;
  const lines = [
    `aos: ${plan.dir} is not a git repository.`,
    `aos: to launch here, aos can run "git init" and make a first commit:`,
    line("branch", plan.settings.branch),
    line("files", `${plan.include.length} (${(plan.includeBytes / 1024 / 1024).toFixed(1)} MiB)`),
    line("ignored", ".DS_Store, .env, .env.local, .env.*.local, node_modules/, and your own ignore rules"),
  ];
  if (plan.leftOut.length > 0) {
    lines.push(line("left out", `${plan.leftOut.length} ${plan.leftOut.length === 1 ? "file" : "files"}, also written to .git/info/exclude:`));
    for (const entry of plan.leftOut.slice(0, LEFT_OUT_LIST_LIMIT)) lines.push(`                ${entry.path} (${reasonText(entry)})`);
    if (plan.leftOut.length > LEFT_OUT_LIST_LIMIT) lines.push(`                ... and ${plan.leftOut.length - LEFT_OUT_LIST_LIMIT} more (all listed in .git/info/exclude)`);
  }
  if (plan.settings.wantsSigning) lines.push(line("signing", "your git config asks for signed commits; aos makes this first commit unsigned"));
  return lines;
}

export function githubRepoName(dir: string): string | undefined {
  const name = basename(dir).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return name === "" || name === "." || name === ".." || name.length > 100 ? undefined : name;
}

function githubHint(dir: string, branch: string): string[] {
  return [`aos: the repository is local only. To create a private GitHub repository and push to it, run this in ${dir}:`, `aos:   gh repo create ${githubRepoName(dir) ?? "<name>"} --private --source . --push`];
}

export async function ensureCommittedRepo(options: EnsureRepoOptions): Promise<void> {
  const { paths, interactive, gitInit } = options;
  const state = inspectRepoState(options.cwd);
  if (state.kind === "committed") return;
  const dir = state.dir;
  assertBootstrapAllowed(dir, paths, options.home ?? homedir());
  if (!gitInit && !interactive) {
    throw new AosError(`${dir} is not a git repository, and aos cannot ask before it makes one because this is not an interactive terminal. Run "aos ${options.agentName} --git-init" to run git init and make a first commit here, or make one yourself.`);
  }
  const settings = readUserGitSettings(dir);
  if (settings.name === "" || settings.email === "") {
    throw new AosError('git needs your name and email for the first commit. Run: git config --global user.name "Your Name" && git config --global user.email "you@example.com", then run the command again.');
  }
  const plan = planFirstCommit(dir, settings);
  for (const line of describePlan(plan)) options.log(line);
  if (!gitInit && !(await options.confirm("Create the repository and make the first commit?"))) {
    throw new AosError(`aos needs a git repository with at least one commit to launch ${options.agentName}. Nothing was changed in ${dir}.`);
  }
  const short = makeFirstCommit(plan);
  options.log(`aos: made the first commit ${short} on ${settings.branch} in ${dir} (${plan.include.length} files).`);
  if (settings.wantsSigning) options.log(`aos: the first commit is not signed. To sign it, run "git commit --amend --no-edit -S" in ${dir}.`);
  for (const line of githubHint(dir, settings.branch)) options.log(line);
}
