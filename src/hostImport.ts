import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { AgentPin, AgentSpec } from "./agents.ts";
import { imageConfig, hostIds } from "./docker.ts";
import { AosError } from "./errors.ts";
import { readTextFileInside, writePrivateFileAtomic } from "./fsutil.ts";
import type { HostContext, HostItem, HostPathRewrite } from "./hostReuseSpec.ts";
import { hostToolEnv } from "./hostenv.ts";
import { buildAgentImage } from "./image.ts";
import { confirmPrompt, npmLookupEnv, readAgentPins, writeAgentPins } from "./imageUpdate.ts";
import { assertInitialised, type AosPaths } from "./paths.ts";
import { ensureAgentStateDirs } from "./secrets.ts";

export const CONTAINER_HOST = "host.docker.internal";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ITEM_FILES = 2000;
export const MAX_ITEM_BYTES = 100 * 1024 * 1024;
export const EXCLUDED_NAMES: readonly string[] = ["node_modules", ".git", ".DS_Store"];
const VERSION_IN_OUTPUT = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
const LOOPBACK_URL = /\b(https?|wss?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/"'\s?#]|$)/g;

export interface PlannedFile {
  readonly source: string;
  readonly realSource: string;
  readonly target: string;
  readonly content: Buffer;
  readonly executable: boolean;
  readonly mergeKeys?: readonly string[];
}

export interface PlannedItem {
  readonly item: HostItem;
  readonly source: string;
  readonly files: readonly PlannedFile[];
  readonly changes: readonly string[];
  readonly hostPaths: readonly string[];
}

export interface SkippedItem {
  readonly source: string;
  readonly reason: string;
}

export interface AgentImportPlan {
  readonly agent: string;
  readonly config: readonly PlannedItem[];
  readonly credentials: readonly PlannedItem[];
  readonly skipped: readonly SkippedItem[];
}

export interface RewriteResult {
  readonly text: string;
  readonly changes: readonly string[];
  readonly hostPaths: readonly string[];
}

export interface HostImportOptions {
  readonly paths: AosPaths;
  readonly host: HostContext;
  readonly specs: readonly AgentSpec[];
  readonly ask: (question: string) => Promise<boolean>;
  readonly hostVersion: (spec: AgentSpec) => string | undefined;
  readonly npmHasVersion: (pkg: string, version: string) => boolean | undefined;
  readonly imageBuilt: () => boolean;
  readonly pinAndRebuild: (updates: ReadonlyMap<string, AgentPin>) => Promise<number>;
  readonly pinOnly: (updates: ReadonlyMap<string, AgentPin>) => void;
  readonly currentPins: () => ReadonlyMap<string, AgentPin>;
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseHostVersion(stdout: string): string | undefined {
  return VERSION_IN_OUTPUT.exec(stdout)?.[0];
}

export function readHostVersion(spec: AgentSpec, hostEnv: NodeJS.ProcessEnv): string | undefined {
  const reuse = spec.hostReuse;
  if (reuse === undefined) return undefined;
  const result = spawnSync(reuse.versionArgs[0]!, reuse.versionArgs.slice(1), {
    cwd: "/",
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...hostToolEnv("agent", hostEnv),
      DISABLE_AUTOUPDATER: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      PI_SKIP_VERSION_CHECK: "1",
    },
  });
  if (result.error || result.status !== 0) return undefined;
  return parseHostVersion(result.stdout);
}

export function npmHasVersion(pkg: string, version: string, hostEnv: NodeJS.ProcessEnv): boolean | undefined {
  const result = spawnSync("npm", ["view", "--global", "--no-json", `${pkg}@${version}`, "version"], {
    encoding: "utf8",
    timeout: 20_000,
    cwd: "/",
    env: npmLookupEnv(hostEnv),
  });
  if (result.error) return undefined;
  if (result.status === 0) return result.stdout.trim() === version;
  return `${result.stdout}\n${result.stderr}`.includes("E404") ? false : undefined;
}

export function rewriteForContainer(text: string, rewrites: readonly HostPathRewrite[], hostHome: string): RewriteResult {
  const changes: string[] = [];
  const seenChanges = new Set<string>();
  const addChange = (line: string) => {
    if (!seenChanges.has(line)) {
      seenChanges.add(line);
      changes.push(line);
    }
  };
  let out = text.replace(LOOPBACK_URL, (_match, scheme: string, host: string) => {
    addChange(`${scheme}://${host} -> ${scheme}://${CONTAINER_HOST}`);
    return `${scheme}://${CONTAINER_HOST}`;
  });
  for (const rewrite of [...rewrites].sort((a, b) => b.from.length - a.from.length)) {
    const pattern = new RegExp(`${escapeRegExp(rewrite.from)}(?=[/"'\\s,;)\\]}]|$)`, "g");
    let matched = false;
    out = out.replace(pattern, () => {
      matched = true;
      return rewrite.to;
    });
    if (matched) addChange(`${rewrite.from} -> ${rewrite.to}`);
  }
  const hostPaths = new Set<string>();
  const homePattern = new RegExp(escapeRegExp(hostHome) + "/[^\\s\"'`,;)\\]}]*", "g");
  for (const pattern of [homePattern, /\/opt\/homebrew\/[^\s\"'`,;)\]}]*/g]) {
    for (const match of out.matchAll(pattern)) hostPaths.add(match[0]);
  }
  return { text: out, changes, hostPaths: [...hostPaths].sort() };
}

export function dropKeys(
  text: string,
  format: "json" | "toml" | "text",
  keys: readonly string[],
): { text: string; dropped: string[] } {
  if (format === "text" || keys.length === 0) return { text, dropped: [] };
  if (format === "toml") {
    // shortcut: only single-line top-level values are removed; upgrade to a TOML parser if a dropped key ever needs multi-line values.
    const dropped: string[] = [];
    const kept: string[] = [];
    let inTable = false;
    for (const line of text.split("\n")) {
      if (/^\s*\[/.test(line)) inTable = true;
      const key = inTable ? undefined : keys.find((k) => new RegExp(`^\\s*${escapeRegExp(k)}\\s*=`).test(line));
      if (key !== undefined) {
        if (!dropped.includes(key)) dropped.push(key);
      } else {
        kept.push(line);
      }
    }
    return { text: kept.join("\n"), dropped };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AosError("not valid JSON");
  }
  const dropped: string[] = [];
  for (const dotted of keys) {
    const parts = dotted.split(".");
    let current: unknown = value;
    for (const part of parts.slice(0, -1)) {
      current = isPlainObject(current) ? current[part] : undefined;
    }
    const last = parts[parts.length - 1]!;
    if (isPlainObject(current) && last in current) {
      delete current[last];
      dropped.push(dotted);
    }
  }
  return dropped.length === 0 ? { text, dropped } : { text: `${JSON.stringify(value, null, 2)}\n`, dropped };
}

export function assertSafeTarget(target: string): void {
  const bad =
    target === "" ||
    target.startsWith("/") ||
    target.includes("\\") ||
    target.includes("\0") ||
    target.includes("\n") ||
    target.includes("\r") ||
    target.split("/").includes("..");
  if (bad) throw new AosError(`Unsafe copy target "${target}".`);
}

function realRoot(paths: AosPaths): string {
  try {
    return realpathSync(paths.root);
  } catch {
    return paths.root;
  }
}

function planItem(
  spec: AgentSpec,
  item: HostItem,
  host: HostContext,
  paths: AosPaths,
  skipped: SkippedItem[],
): PlannedItem | undefined {
  const source = item.source(host);
  let linkStat;
  try {
    linkStat = lstatSync(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  void linkStat;
  let realSource: string;
  try {
    realSource = realpathSync(source);
  } catch {
    return undefined;
  }
  const rootReal = realRoot(paths);
  if (realSource === rootReal || realSource.startsWith(rootReal + sep)) {
    skipped.push({ source, reason: `it is inside AOS_ROOT (${paths.root}), so it is already aos state` });
    return undefined;
  }
  let followed;
  try {
    followed = statSync(source);
  } catch {
    return undefined;
  }
  if (item.kind === "file" && followed.isDirectory()) {
    skipped.push({ source, reason: "expected a file" });
    return undefined;
  }
  if (item.kind === "dir" && !followed.isDirectory()) {
    skipped.push({ source, reason: "expected a directory" });
    return undefined;
  }

  if (item.kind === "dir") {
    const files: PlannedFile[] = [];
    let totalBytes = 0;
    let overflow = false;
    const visitedDirs = new Set<string>();
    const walk = (dir: string, relBase: string): void => {
      if (overflow) return;
      let realDir: string;
      try {
        realDir = realpathSync(dir);
      } catch {
        return;
      }
      if (visitedDirs.has(realDir)) return;
      visitedDirs.add(realDir);
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (overflow) return;
        if (EXCLUDED_NAMES.includes(entry.name)) continue;
        const entryPath = join(dir, entry.name);
        const rel = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
        let entryStat;
        try {
          entryStat = statSync(entryPath);
        } catch {
          continue;
        }
        if (entryStat.isDirectory()) {
          walk(entryPath, rel);
        } else if (entryStat.isFile()) {
          if (entryStat.size > MAX_FILE_BYTES) {
            skipped.push({ source: entryPath, reason: "larger than 10 MB" });
            continue;
          }
          totalBytes += entryStat.size;
          if (files.length + 1 > MAX_ITEM_FILES || totalBytes > MAX_ITEM_BYTES) {
            overflow = true;
            return;
          }
          const target = `${item.target}/${rel}`;
          assertSafeTarget(target);
          files.push({
            source: entryPath,
            realSource: realpathSync(entryPath),
            target,
            content: readFileSync(entryPath),
            executable: (entryStat.mode & 0o100) !== 0,
          });
        }
      }
    };
    walk(source, "");
    if (overflow) {
      skipped.push({ source, reason: "more than 2000 files or 100 MB; copy it by hand" });
      return undefined;
    }
    if (files.length === 0) return undefined;
    return { item, source, files, changes: [], hostPaths: [] };
  }

  if (!followed.isFile()) {
    skipped.push({ source, reason: "not a regular file" });
    return undefined;
  }
  if (followed.size > MAX_FILE_BYTES) {
    skipped.push({ source, reason: "larger than 10 MB" });
    return undefined;
  }
  const bytes = readFileSync(source);
  const changes: string[] = [];
  let hostPaths: readonly string[] = [];
  let content: Buffer = bytes;
  let mergeKeys: readonly string[] | undefined;
  if (item.rewrite === true || item.dropKeys !== undefined || item.jsonKeys !== undefined) {
    let text = bytes.toString("utf8");
    if (item.jsonKeys !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        skipped.push({ source, reason: `not valid JSON, so aos could not copy ${item.jsonKeys.join(", ")}; copy it by hand` });
        return undefined;
      }
      if (!isPlainObject(parsed)) {
        skipped.push({ source, reason: "not a JSON object, so aos cannot copy the selected keys; copy it by hand" });
        return undefined;
      }
      const selected: Record<string, unknown> = {};
      for (const key of item.jsonKeys) if (key in parsed) selected[key] = parsed[key];
      if (Object.keys(selected).length === 0) return undefined;
      mergeKeys = item.jsonKeys;
      text = `${JSON.stringify(selected, null, 2)}\n`;
    }
    if (item.dropKeys !== undefined) {
      try {
        const result = dropKeys(text, item.format ?? "text", item.dropKeys);
        text = result.text;
        for (const key of result.dropped) changes.push(`removed ${key} (aos sessions keep full autonomy)`);
      } catch {
        skipped.push({
          source,
          reason: `not valid JSON, so aos could not remove ${item.dropKeys.join(", ")}; copy it by hand`,
        });
        return undefined;
      }
    }
    if (item.rewrite === true) {
      const result = rewriteForContainer(text, spec.hostReuse!.pathRewrites(host), host.home);
      text = result.text;
      changes.push(...result.changes);
      hostPaths = result.hostPaths;
    }
    content = Buffer.from(text, "utf8");
  }
  assertSafeTarget(item.target);
  return {
    item,
    source,
    files: [{ source, realSource, target: item.target, content, executable: (followed.mode & 0o100) !== 0, mergeKeys }],
    changes,
    hostPaths,
  };
}

export function planAgentImport(spec: AgentSpec, host: HostContext, paths: AosPaths): AgentImportPlan {
  const config: PlannedItem[] = [];
  const credentials: PlannedItem[] = [];
  const skipped: SkippedItem[] = [];
  const reuse = spec.hostReuse;
  if (reuse === undefined) return { agent: spec.name, config, credentials, skipped };
  for (const item of reuse.config) {
    const planned = planItem(spec, item, host, paths, skipped);
    if (planned !== undefined) config.push(planned);
  }
  for (const item of reuse.credentials) {
    const planned = planItem(spec, item, host, paths, skipped);
    if (planned !== undefined) credentials.push(planned);
  }
  for (const notImported of reuse.notImported ?? []) {
    const source = notImported.source(host);
    try {
      lstatSync(source);
      skipped.push({ source, reason: notImported.reason });
    } catch {
      // Absent is the normal case.
    }
  }
  return { agent: spec.name, config, credentials, skipped };
}

function fileSuffix(planned: PlannedItem, file: PlannedFile): string {
  const parts: string[] = [];
  if (file.mergeKeys !== undefined) {
    parts.push(`only ${file.mergeKeys.join(", ")}, merged into the existing file`);
  }
  if (planned.item.mayHoldSecrets === true) parts.push("can hold API keys");
  if (file.realSource !== file.source) parts.push(`link to ${file.realSource}`);
  return parts.length === 0 ? "" : `  (${parts.join("; ")})`;
}

function formatItems(items: readonly PlannedItem[]): string[] {
  const lines: string[] = [];
  for (const planned of items) {
    if (planned.item.kind === "dir") {
      lines.push(`  ${planned.source} -> ${planned.item.target}/  (${planned.files.length} ${planned.files.length === 1 ? "file" : "files"})`);
      const children = new Map<string, number>();
      for (const file of planned.files) {
        const rel = file.target.slice(planned.item.target.length + 1);
        const child = rel.split("/")[0]!;
        const isDirChild = rel.includes("/");
        const key = isDirChild ? `${child}/` : child;
        children.set(key, (children.get(key) ?? 0) + 1);
      }
      const names = [...children.keys()].sort();
      for (const name of names.slice(0, 30)) {
        const count = children.get(name)!;
        lines.push(name.endsWith("/") ? `    ${name} (${count} ${count === 1 ? "file" : "files"})` : `    ${name}`);
      }
      if (names.length > 30) lines.push(`    ... and ${names.length - 30} more`);
    } else {
      for (const file of planned.files) {
        lines.push(`  ${planned.source} -> ${file.target}${fileSuffix(planned, file)}`);
      }
    }
  }
  return lines;
}

export function formatAgentPlan(plan: AgentImportPlan, agentDir: string): string[] {
  const lines: string[] = [];
  const all = [...plan.config, ...plan.credentials];
  if (plan.config.length > 0) {
    lines.push(`Config to copy into ${agentDir}:`);
    lines.push(...formatItems(plan.config));
  }
  const changeLines: string[] = [];
  for (const planned of all) {
    for (const file of planned.files) {
      for (const change of planned.changes) changeLines.push(`  ${file.target}: ${change}`);
    }
  }
  if (changeLines.length > 0) {
    lines.push("Changes for the container:");
    lines.push(...changeLines);
  }
  const hostLines: string[] = [];
  for (const planned of all) {
    for (const file of planned.files) {
      for (const hostPath of planned.hostPaths.slice(0, 10)) hostLines.push(`  ${file.target}: ${hostPath}`);
      if (planned.hostPaths.length > 10) hostLines.push(`  ${file.target}: ... and ${planned.hostPaths.length - 10} more`);
    }
  }
  if (hostLines.length > 0) {
    lines.push("Host paths that stay unchanged (they do not exist in the container):");
    lines.push(...hostLines);
  }
  if (plan.skipped.length > 0) {
    lines.push("Not copied:");
    for (const skipped of plan.skipped) lines.push(`  ${skipped.source}: ${skipped.reason}`);
  }
  if (plan.credentials.length > 0) {
    lines.push("Login files (credentials) to copy:");
    lines.push(...formatItems(plan.credentials));
  }
  return lines;
}

export function ensureDirInside(root: string, dir: string): void {
  let rootStat;
  try {
    rootStat = lstatSync(root);
  } catch {
    throw new AosError(`${root} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new AosError(`${root} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
  }
  const rel = relative(root, dir);
  if (rel === "") return;
  if (rel.startsWith("..") || rel === "..") {
    throw new AosError(`${dir} is outside ${root}, so aos will not write through it.`);
  }
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(current, { mode: 0o700 });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new AosError(`${current} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
    }
  }
}

function checkComponentsInside(root: string, dir: string): void {
  const rel = relative(root, dir);
  if (rel === "" || rel.startsWith("..")) return;
  let current = root;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new AosError(`${current} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
    }
  }
}

function mergeJson(existingText: string | undefined, content: Buffer, mergeKeys: readonly string[], dest: string): Buffer {
  let existing: Record<string, unknown> = {};
  if (existingText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingText);
    } catch {
      throw new AosError(`${dest} is not a JSON object. Fix or remove it, then run again.`);
    }
    if (!isPlainObject(parsed)) throw new AosError(`${dest} is not a JSON object. Fix or remove it, then run again.`);
    existing = parsed;
  }
  const imported = JSON.parse(content.toString("utf8")) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...existing };
  for (const key of mergeKeys) {
    if (!(key in imported)) continue;
    merged[key] =
      isPlainObject(existing[key]) && isPlainObject(imported[key]) ? { ...existing[key], ...imported[key] } : imported[key];
  }
  return Buffer.from(`${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

export function applyAgentImport(
  files: readonly PlannedFile[],
  agentDir: string,
  backupDir: string,
): { written: number; backedUp: number } {
  for (const file of files) assertSafeTarget(file.target);
  // Validation pass: no writes until every target and merge source is known good.
  for (const file of files) {
    const dest = join(agentDir, file.target);
    checkComponentsInside(agentDir, dirname(dest));
    checkComponentsInside(agentDir, dirname(join(backupDir, file.target)));
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new AosError(`${dest} is a symlink or not a regular file, so aos will not write through it. Remove it and run again.`);
      }
    }
    if (file.mergeKeys !== undefined && existing !== undefined) {
      mergeJson(readTextFileInside(agentDir, dest), file.content, file.mergeKeys, dest);
    }
  }
  let written = 0;
  let backedUp = 0;
  for (const file of files) {
    const dest = join(agentDir, file.target);
    ensureDirInside(agentDir, dirname(dest));
    const finalBytes =
      file.mergeKeys !== undefined
        ? mergeJson(readTextFileInside(agentDir, dest), file.content, file.mergeKeys, dest)
        : file.content;
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (readFileSync(dest).equals(finalBytes)) continue;
      const backupDest = join(backupDir, file.target);
      ensureDirInside(agentDir, dirname(backupDest));
      renameSync(dest, backupDest);
      backedUp++;
    }
    writePrivateFileAtomic(dest, finalBytes, file.executable ? 0o700 : 0o600);
    written++;
  }
  return { written, backedUp };
}

function backupStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function npmPackageOf(spec: AgentSpec): string | undefined {
  return spec.image.install.kind === "npm" ? spec.image.install.package : undefined;
}

export async function runHostImport(options: HostImportOptions): Promise<number> {
  const { paths, host, specs, ask, log } = options;
  assertInitialised(paths);
  log("Reuse the agents installed on this Mac.");
  log('Nothing is copied or changed until you answer "y". Every question defaults to No.');
  const pins = options.currentPins();
  const updates = new Map<string, AgentPin>();
  let importedAny = false;
  let loopbackRewritten = false;
  const stamp = backupStamp(options.now());

  for (const spec of specs) {
    const reuse = spec.hostReuse;
    if (reuse === undefined) {
      log(`${spec.name}: aos cannot import this agent's Mac setup yet.`);
      continue;
    }
    const agentDir = ensureAgentStateDirs(paths.secrets, spec);
    const macVersion = options.hostVersion(spec);
    const pkg = npmPackageOf(spec);
    const imageVersion = pins.get(spec.name)?.version;
    const plan = planAgentImport(spec, host, paths);
    const configFiles = plan.config.flatMap((item) => item.files);
    const hasGroup = (items: readonly PlannedItem[]) => items.some((item) => item.files.length > 0);
    if (macVersion === undefined && !hasGroup(plan.config) && !hasGroup(plan.credentials) && plan.skipped.length === 0) {
      log(`${spec.name}: nothing found on this Mac.`);
      continue;
    }
    log(`== ${spec.name} ==`);
    if (macVersion === undefined) {
      log(`Version on this Mac: not found (no "${reuse.versionArgs[0]}" on PATH, or it printed no version).`);
    } else if (imageVersion !== undefined && imageVersion === macVersion) {
      log(`Version on this Mac: ${macVersion} (the image has the same version).`);
    } else if (imageVersion !== undefined) {
      log(`Version on this Mac: ${macVersion}. Version in the image: ${imageVersion}.`);
    } else {
      log(`Version on this Mac: ${macVersion}.`);
    }

    if (pkg !== undefined && macVersion !== undefined && imageVersion !== undefined && macVersion !== imageVersion) {
      const published = options.npmHasVersion(pkg, macVersion);
      if (published === false) {
        log(`${spec.name}: version ${macVersion} on this Mac is not published on npm as ${pkg}, so the image keeps ${imageVersion}.`);
      } else if (published === undefined) {
        log(`${spec.name}: could not check npm for ${pkg}@${macVersion} (offline?), so the image keeps ${imageVersion}.`);
      } else if (await ask(`Pin ${spec.name} to ${macVersion}, the version on this Mac, in the aos-dev image?`)) {
        updates.set(spec.name, { version: macVersion });
      }
    }

    for (const line of formatAgentPlan(plan, agentDir)) log(line);

    const backupDir = join(agentDir, ".aos-backup", stamp);
    const apply = (items: readonly PlannedItem[]) => {
      const files = items.flatMap((item) => item.files);
      const result = applyAgentImport(files, agentDir, backupDir);
      if (result.written > 0) log(`aos: copied ${result.written} files into ${agentDir}.`);
      else log(`aos: the ${spec.name} files in ${agentDir} are already up to date.`);
      if (result.backedUp > 0) log(`aos: saved ${result.backedUp} previous files in ${backupDir}.`);
      if (result.written > 0) importedAny = true;
      if (items.some((item) => item.changes.some((c) => c.includes(CONTAINER_HOST)))) loopbackRewritten = true;
    };

    if (hasGroup(plan.config)) {
      const question = `Copy the ${spec.name} config listed above? Changed files are moved to ${join(agentDir, ".aos-backup", stamp)}/ first.`;
      if (await ask(question)) apply(plan.config);
    }
    if (hasGroup(plan.credentials)) {
      const question = `Copy the ${spec.name} login files listed above? The Mac and the containers then share one login. If that login uses a refresh token, the side that refreshes first can sign the other side out. "aos secrets login ${spec.name}" gives the containers their own login.`;
      if (await ask(question)) apply(plan.credentials);
    } else if (reuse.credentialHint !== undefined && (macVersion !== undefined || configFiles.length > 0)) {
      log(reuse.credentialHint);
    }
  }

  if (importedAny) {
    log(`aos: API keys that the Mac config reads from shell environment variables are not copied. Put them in ${paths.secretsEnv}.`);
    log("aos: running aos sessions keep their old config. Start new sessions to use the imported config.");
  }
  if (loopbackRewritten && host.env.AOS_NETWORK?.trim()) {
    log("aos: AOS_NETWORK is set. That network must reach host.docker.internal, or the rewritten provider URLs fail.");
  }
  if (updates.size > 0) {
    const byName = new Map(specs.map((spec) => [spec.name, spec]));
    const entries = [...updates.entries()].map(([name, pin]) => `${npmPackageOf(byName.get(name)!)}@${pin.version}`);
    if (options.imageBuilt()) {
      log(`aos: rebuilding aos-dev:local with the versions from this Mac: ${entries.join(", ")}.`);
      return options.pinAndRebuild(updates);
    }
    options.pinOnly(updates);
    log(`aos: pinned ${entries.join(", ")} in docker/agents.lock.json. Run "aos image build" before the next launch.`);
  }
  return 0;
}

export function hostImportDeps(paths: AosPaths, hostEnv: NodeJS.ProcessEnv): Omit<HostImportOptions, "specs"> {
  return {
    paths,
    host: { home: homedir(), env: hostEnv },
    ask: confirmPrompt,
    hostVersion: (spec) => readHostVersion(spec, hostEnv),
    npmHasVersion: (pkg, version) => npmHasVersion(pkg, version, hostEnv),
    imageBuilt: () => imageConfig() !== undefined,
    pinAndRebuild: (updates) => buildAgentImage(hostIds(), undefined, [], { pinUpdates: updates }),
    pinOnly: (updates) => {
      const merged = new Map(readAgentPins());
      for (const [name, pin] of updates) merged.set(name, pin);
      writeAgentPins(merged);
    },
    currentPins: () => readAgentPins(),
    now: () => new Date(),
    log: (line) => console.log(line),
  };
}
