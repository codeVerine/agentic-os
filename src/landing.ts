import { git, gitOrEmpty } from "./git.ts";

export interface LandingRisk {
  readonly path: string;
  readonly reason: string;
}

const HOOK_SCRIPT = "hook script (runs on the Mac)";
const HOOK_MANAGER = "hook-manager config (runs its commands on the Mac)";
const PACKAGE_MANAGER = "package-manager config (can run code on the next install or package-manager command)";

const BASENAME_RULES: ReadonlyMap<string, string> = new Map([
  [".pre-commit-config.yaml", "hook-manager config (runs its hooks on the Mac)"],
  [".gitattributes", "binds filters/diffs/drivers to file content (runs approved programs on agent files)"],
  ["package.json", "install scripts (review the \"scripts\" section before install)"],
  [".npmrc", PACKAGE_MANAGER],
  [".yarnrc", PACKAGE_MANAGER],
  [".yarnrc.yml", PACKAGE_MANAGER],
  [".pnpmfile.cjs", PACKAGE_MANAGER],
]);

const LEFTHOOK_CONFIG = /^\.?lefthook(?:-local)?\.(?:ya?ml|json|toml)$/;

const HOOK_DIRS: ReadonlyMap<string, string> = new Map([
  [".husky", HOOK_SCRIPT],
  [".githooks", HOOK_SCRIPT],
  [".lefthook", HOOK_MANAGER],
]);

/**
 * Why `path` (repo-relative, POSIX) will execute on the Mac after merge, or undefined when inert.
 * `hooksPath` is the main checkout's in-tree `core.hooksPath`, when it has one.
 */
export function classifyLandingPath(path: string, hooksPath?: string): string | undefined {
  // Matched case-insensitively: on a default macOS checkout `.HUSKY/pre-commit` is written into `.husky/`.
  const lower = path.toLowerCase();
  const parts = lower.split("/");
  const base = parts[parts.length - 1] ?? lower;
  const direct = BASENAME_RULES.get(base);
  if (direct) return direct;
  if (LEFTHOOK_CONFIG.test(base)) return HOOK_MANAGER;
  for (const part of parts) {
    const reason = HOOK_DIRS.get(part);
    if (reason) return reason;
  }
  const hooksDir = hooksPath?.toLowerCase();
  if (hooksDir && (lower === hooksDir || lower.startsWith(`${hooksDir}/`))) return `${HOOK_SCRIPT}, in core.hooksPath`;
  return undefined;
}

/** The main checkout's `core.hooksPath` when it names a directory inside the repository, normalized for matching. */
function inTreeHooksPath(mainRoot: string): string | undefined {
  const value = gitOrEmpty(mainRoot, "config", "--local", "--get", "core.hooksPath").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!value || value.startsWith("/") || value.startsWith("~") || value.split("/").includes("..")) return undefined;
  return value;
}

/** Files changed on `branch` since it diverged from HEAD, with their landing risk. */
export function landingReview(mainRoot: string, branch: string): { readonly changed: number; readonly risks: readonly LandingRisk[] } {
  const base = git(mainRoot, "merge-base", "HEAD", branch).split("\n")[0]?.trim() ?? "";
  if (!base) return { changed: 0, risks: [] };
  const names = git(mainRoot, "diff", "--name-only", "-z", base, branch)
    .split("\0")
    .map((n) => n.trim())
    .filter(Boolean);
  const hooksPath = inTreeHooksPath(mainRoot);
  const risks: LandingRisk[] = [];
  for (const path of names) {
    const reason = classifyLandingPath(path, hooksPath);
    if (reason) risks.push({ path, reason });
  }
  return { changed: names.length, risks };
}

/** One grouped review block for `merge`, printed before the merge runs. Empty when nothing risky changed. */
export function formatLandingReview(branch: string, review: { readonly changed: number; readonly risks: readonly LandingRisk[] }): string {
  if (review.risks.length === 0) return "";
  const lines = [
    `aos: landing review for ${branch} (${review.changed} file${review.changed === 1 ? "" : "s"} changed):`,
    "aos: these files will run on the Mac after merge — review them before pushing or installing:",
  ];
  for (const risk of review.risks) lines.push(`aos:   ${risk.path} — ${risk.reason}`);
  return lines.join("\n");
}
