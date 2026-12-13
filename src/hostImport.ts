import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { AgentPin, AgentSpec } from "./agents.ts";
import { DOCKER_CONTEXT_DIR, imageConfig, hostIds, acquireImageBuildLock, releaseImageBuildLock } from "./docker.ts";
import { AosError } from "./errors.ts";
import { readTextFileInside, writePrivateFileAtomic } from "./fsutil.ts";
import type { HostContext, HostItem, HostPathRewrite } from "./hostReuseSpec.ts";
import { hostToolEnv } from "./hostenv.ts";
import { buildAgentImage } from "./image.ts";
import { confirmPrompt, npmLookupEnv, readAgentPins, writeAgentPins } from "./imageUpdate.ts";
import { assertInitialised, canonicalPath, type AosPaths } from "./paths.ts";
import { hasLiveSessionMarker, withStateLock as withSecretsStateLock } from "./sessionLock.ts";

export const CONTAINER_HOST = "host.docker.internal";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ITEM_FILES = 2000;
export const MAX_ITEM_BYTES = 100 * 1024 * 1024;
export const EXCLUDED_NAMES: readonly string[] = ["node_modules", ".git", ".DS_Store"];
const VERSION_IN_OUTPUT = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1"]);

export interface PlannedFile {
  readonly source: string;
  readonly realSource: string;
  readonly target: string;
  /** Bytes to write. Empty for deferred credential files, whose bytes are read only after the login answer. */
  readonly content: Buffer;
  readonly executable: boolean;
  readonly mergeKeys?: readonly string[];
  /** Credential files are read from the Mac only when they are actually copied. */
  readonly deferred?: boolean;
  readonly size?: number;
}

export interface PlannedItem {
  readonly item: HostItem;
  readonly source: string;
  readonly files: readonly PlannedFile[];
  readonly changes: readonly string[];
  /** Host paths left in the copy. Counted for the preview; the values are never printed. */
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
  /** True while a live session (launch or login) marker exists for this state root. */
  readonly sessionsRunning: () => boolean;
  /** Runs `run` under the exclusive state lock shared with live sessions. */
  readonly withStateLock: <T>(run: () => Promise<T> | T) => Promise<T>;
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

/** Escapes control characters so a planted file name cannot forge preview lines. */
export function displayPath(path: string): string {
  return path.replace(/[\u0000-\u001f\u007f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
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

/**
 * Rewrites the host part of loopback URLs, parsing the authority (userinfo, host, port)
 * instead of matching raw text. Handles escaped slashes (`http:\/\/host`) found in JSON
 * files that keep their original serialization, and any scheme/host casing.
 */
function rewriteUrls(text: string, addChange: (line: string) => void): string {
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (const match of text.matchAll(/\b(https?|wss?):/gid)) {
    const scheme = match[1]!;
    const afterScheme = match.index + match[0].length;
    let authorityStart: number;
    let escaped: boolean;
    if (text.startsWith("//", afterScheme)) {
      authorityStart = afterScheme + 2;
      escaped = false;
    } else if (text.startsWith("\\/\\/", afterScheme)) {
      authorityStart = afterScheme + 4;
      escaped = true;
    } else {
      continue;
    }
    let authorityEnd = authorityStart;
    while (authorityEnd < text.length) {
      const ch = text[authorityEnd]!;
      if (/\s/.test(ch) || ch === '"' || ch === "'" || ch === "<" || ch === ">" || ch === "`") break;
      if (escaped ? ch === "\\" : ch === "/" || ch === "?" || ch === "#") break;
      authorityEnd++;
    }
    if (authorityEnd === authorityStart) continue;
    const authority = text.slice(authorityStart, authorityEnd);
    const at = authority.lastIndexOf("@");
    const hostPortStart = authorityStart + (at >= 0 ? at + 1 : 0);
    const hostPort = text.slice(hostPortStart, authorityEnd);
    let hostText: string;
    let hostStart: number;
    let hostEnd: number;
    if (hostPort.startsWith("[")) {
      const close = hostPort.indexOf("]");
      if (close < 0) continue;
      hostText = hostPort.slice(1, close);
      hostStart = hostPortStart;
      hostEnd = hostPortStart + close + 1;
      if (!LOOPBACK_HOSTS.has(hostText.toLowerCase())) continue;
      edits.push({ start: hostStart, end: hostEnd, replacement: CONTAINER_HOST });
      addChange(`${scheme}://[${hostText}] -> ${scheme}://${CONTAINER_HOST}`);
    } else {
      const colon = hostPort.indexOf(":");
      hostText = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
      hostStart = hostPortStart;
      hostEnd = hostStart + hostText.length;
      if (!LOOPBACK_HOSTS.has(hostText.toLowerCase())) continue;
      edits.push({ start: hostStart, end: hostEnd, replacement: CONTAINER_HOST });
      addChange(`${scheme}://${hostText} -> ${scheme}://${CONTAINER_HOST}`);
    }
  }
  let out = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

function normalizePrefix(from: string): string {
  return from.length > 1 ? from.replace(/\/+$/, "") : from;
}

/**
 * Rewrites agent-directory prefixes by path components. A value that is itself a path
 * (starts with "/") is rewritten only at its start, so a spaced directory name earlier
 * in the value cannot make a later substring look like the start of a new path. Other
 * values (commands, assignments) are scanned token by token, respecting quotes.
 */
function rewritePaths(value: string, rewrites: readonly HostPathRewrite[], addChange: (line: string) => void): string {
  const sorted = [...rewrites]
    .map((r) => ({ from: normalizePrefix(r.from), to: r.to }))
    .sort((a, b) => b.from.length - a.from.length);
  let out = value;
  if (out.startsWith("/")) {
    for (const rewrite of sorted) {
      if (out.startsWith(rewrite.from) && (out.length === rewrite.from.length || out[rewrite.from.length] === "/")) {
        out = rewrite.to + out.slice(rewrite.from.length);
        addChange(`${rewrite.from} -> ${rewrite.to}`);
      }
    }
    return out;
  }
  for (const rewrite of sorted) {
    const edits: { start: number; end: number; replacement: string }[] = [];
    for (const match of out.matchAll(/"([^"\\]|\\.)*"|'[^']*'|\S+/g)) {
      const token = match[0];
      let start = 0;
      const eq = token.indexOf("=");
      const firstSlash = token.indexOf("/");
      const firstQuote = token.search(/["']/);
      if (eq > 0 && (firstSlash === -1 || eq < firstSlash) && (firstQuote === -1 || eq < firstQuote)) start = eq + 1;
      while (start < token.length && "\"'([{<".includes(token[start]!)) start++;
      let end = token.length;
      while (end > start && ",;:)]}\"'".includes(token[end - 1]!)) end--;
      const core = token.slice(start, end);
      if (core.startsWith(rewrite.from) && (core.length === rewrite.from.length || core[rewrite.from.length] === "/")) {
        edits.push({ start: match.index + start, end: match.index + start + rewrite.from.length, replacement: rewrite.to });
      }
    }
    if (edits.length > 0) {
      addChange(`${rewrite.from} -> ${rewrite.to}`);
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
      }
    }
  }
  return out;
}

function collectHostPaths(text: string, hostHome: string, into: Set<string>): void {
  const homePattern = new RegExp(escapeRegExp(hostHome) + "/[^\\s\"'`,;)\\]}]*", "g");
  for (const pattern of [homePattern, /\/opt\/homebrew\/[^\s\"'`,;)\]}]*/g]) {
    for (const match of text.matchAll(pattern)) into.add(match[0]);
  }
}

function walkJsonStrings(value: unknown, visit: (text: string) => string): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = visit(value);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const result = walkJsonStrings(entry, visit);
      changed ||= result.changed;
      return result.value;
    });
    return { value: next, changed };
  }
  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(value)) {
      const result = walkJsonStrings(entry, visit);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

export function rewriteForContainer(
  text: string,
  rewrites: readonly HostPathRewrite[],
  hostHome: string,
  format: "json" | "toml" | "text" = "text",
): RewriteResult {
  const changes: string[] = [];
  const seenChanges = new Set<string>();
  const addChange = (line: string) => {
    if (!seenChanges.has(line)) {
      seenChanges.add(line);
      changes.push(line);
    }
  };
  const hostPaths = new Set<string>();
  if (format === "json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new AosError("not valid JSON");
    }
    const walked = walkJsonStrings(parsed, (value) => {
      const out = rewritePaths(rewriteUrls(value, addChange), rewrites, addChange);
      collectHostPaths(out, hostHome, hostPaths);
      return out;
    });
    if (!walked.changed) {
      collectHostPaths(text, hostHome, hostPaths);
      return { text, changes, hostPaths: [...hostPaths].sort() };
    }
    const out = `${JSON.stringify(walked.value, null, 2)}\n`;
    return { text: out, changes, hostPaths: [...hostPaths].sort() };
  }
  if (format === "toml") {
    const out = rewriteTomlStrings(text, rewrites, addChange);
    collectHostPaths(out, hostHome, hostPaths);
    return { text: out, changes, hostPaths: [...hostPaths].sort() };
  }
  const out = rewritePaths(rewriteUrls(text, addChange), rewrites, addChange);
  collectHostPaths(out, hostHome, hostPaths);
  return { text: out, changes, hostPaths: [...hostPaths].sort() };
}

/** Strips // and block comments and trailing commas from JSONC, respecting strings. */
export function stripJsonc(text: string): string {
  let stripped = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      stripped += ch;
      if (ch === "\\") stripped += text[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      stripped += ch;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      if (i < text.length) stripped += "\n";
    } else if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else {
      stripped += ch;
    }
  }
  let out = "";
  inString = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i]!;
    if (inString) {
      out += ch;
      if (ch === "\\") out += stripped[++i] ?? "";
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /[\s]/.test(stripped[j]!)) j++;
      if (stripped[j] === "]" || stripped[j] === "}") continue;
    }
    out += ch;
  }
  return out;
}

/** Decodes TOML basic-string escapes, including \uXXXX and \UXXXXXXXX forms. */
function decodeTomlBasic(content: string): string {
  let out = "";
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const esc = content[++i];
    if (esc === undefined) {
      out += "\\";
      break;
    }
    switch (esc) {
      case "b": out += "\b"; break;
      case "t": out += "\t"; break;
      case "n": out += "\n"; break;
      case "f": out += "\f"; break;
      case "r": out += "\r"; break;
      case '"': out += '"'; break;
      case "\\": out += "\\"; break;
      case "\n":
        while (content[i + 1] === " " || content[i + 1] === "\t" || content[i + 1] === "\n" || content[i + 1] === "\r") i++;
        break;
      case "u":
      case "U": {
        const digits = esc === "u" ? 4 : 8;
        const hex = content.slice(i + 1, i + 1 + digits);
        if (!/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== digits) throw new AosError("invalid TOML escape");
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new AosError("invalid TOML escape");
        out += String.fromCodePoint(code);
        i += digits;
        break;
      }
      default:
        throw new AosError("invalid TOML escape");
    }
  }
  return out;
}

function encodeTomlBasic(value: string, multiline: boolean): string {
  if (!multiline) return JSON.stringify(value);
  const encoded = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `"""${encoded}"""`;
}

/** Rewrites URLs and paths inside decoded TOML string values (and string keys). */
function rewriteTomlStrings(
  text: string,
  rewrites: readonly HostPathRewrite[],
  addChange: (line: string) => void,
): string {
  let out = "";
  let i = 0;
  const rewriteValue = (decoded: string) => rewritePaths(rewriteUrls(decoded, addChange), rewrites, addChange);
  while (i < text.length) {
    const triple = text.slice(i, i + 3);
    if (triple === '"""' || triple === "'''") {
      const basic = triple[0] === '"';
      let j = i + 3;
      while (j < text.length) {
        if (basic && text[j] === "\\") { j += 2; continue; }
        if (text.startsWith(triple, j)) break;
        j++;
      }
      if (j >= text.length) { out += text.slice(i); break; }
      const raw = text.slice(i + 3, j);
      try {
        const decoded = basic ? decodeTomlBasic(raw) : raw;
        const rewritten = rewriteValue(decoded);
        out += rewritten === decoded ? text.slice(i, j + 3) : basic ? encodeTomlBasic(rewritten, true) : `${triple}${rewritten}${triple}`;
      } catch {
        out += text.slice(i, j + 3);
      }
      i = j + 3;
    } else if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) { out += text.slice(i); break; }
      const raw = text.slice(i + 1, j);
      try {
        const decoded = decodeTomlBasic(raw);
        const rewritten = rewriteValue(decoded);
        out += rewritten === decoded ? text.slice(i, j + 1) : encodeTomlBasic(rewritten, false);
      } catch {
        out += text.slice(i, j + 1);
      }
      i = j + 1;
    } else if (text[i] === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) { out += text.slice(i); break; }
      const raw = text.slice(i + 1, j);
      const rewritten = rewriteValue(raw);
      out += rewritten === raw || rewritten.includes("'") ? text.slice(i, j + 1) : `'${rewritten}'`;
      i = j + 1;
    } else if (text[i] === "#") {
      const j = text.indexOf("\n", i);
      const end = j < 0 ? text.length : j;
      out += text.slice(i, end);
      i = end;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

interface TomlScanState {
  multiline: string | null;
  depth: number;
}

function scanTomlLine(line: string, state: TomlScanState): void {
  let i = 0;
  while (i < line.length) {
    if (state.multiline !== null) {
      if (state.multiline === '"""') {
        if (line.startsWith('"""', i)) {
          state.multiline = null;
          i += 3;
          continue;
        }
        if (line[i] === "\\") i++;
      } else if (line.startsWith("'''", i)) {
        state.multiline = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const ch = line[i]!;
    if (ch === '"') {
      if (line.startsWith('"""', i)) {
        state.multiline = '"""';
        i += 3;
      } else {
        i++;
        while (i < line.length && line[i] !== '"') i += line[i] === "\\" ? 2 : 1;
        i++;
      }
    } else if (ch === "'") {
      if (line.startsWith("'''", i)) {
        state.multiline = "'''";
        i += 3;
      } else {
        i++;
        while (i < line.length && line[i] !== "'") i++;
        i++;
      }
    } else if (ch === "#") {
      break;
    } else if (ch === "[" || ch === "{") {
      state.depth++;
      i++;
    } else if (ch === "]" || ch === "}") {
      state.depth = Math.max(0, state.depth - 1);
      i++;
    } else {
      i++;
    }
  }
}

/** The decoded key segments of a TOML assignment line, or undefined when the line is not one. */
function parseTomlKey(line: string): string[] | undefined {
  const segments: string[] = [];
  let i = 0;
  const skipWs = () => {
    while (line[i] === " " || line[i] === "\t") i++;
  };
  skipWs();
  for (;;) {
    skipWs();
    const ch = line[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') j += line[j] === "\\" ? 2 : 1;
      if (j >= line.length) return undefined;
      const token = line.slice(i, j + 1);
      try {
        segments.push(decodeTomlBasic(token.slice(1, -1)));
      } catch {
        return undefined;
      }
      i = j + 1;
    } else if (ch === "'") {
      const j = line.indexOf("'", i + 1);
      if (j < 0) return undefined;
      segments.push(line.slice(i + 1, j));
      i = j + 1;
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(line.slice(i));
      if (match === null) return undefined;
      segments.push(match[0]);
      i += match[0].length;
    }
    skipWs();
    if (line[i] === ".") {
      i++;
      continue;
    }
    return line[i] === "=" ? segments : undefined;
  }
}

export function dropKeys(
  text: string,
  format: "json" | "jsonc" | "toml" | "text",
  keys: readonly string[],
): { text: string; dropped: string[] } {
  if (format === "text" || keys.length === 0) return { text, dropped: [] };
  if (format === "toml") {
    const dropped: string[] = [];
    const kept: string[] = [];
    let inTable = false;
    let dropping = false;
    const cont: TomlScanState = { multiline: null, depth: 0 };
    for (const line of text.split("\n")) {
      if (dropping || cont.multiline !== null || cont.depth > 0) {
        scanTomlLine(line, cont);
        if (!dropping) kept.push(line);
        if (cont.multiline === null && cont.depth === 0) dropping = false;
        continue;
      }
      if (!inTable && /^\s*\[\[?/.test(line)) {
        inTable = true;
        kept.push(line);
        continue;
      }
      const segments = inTable ? undefined : parseTomlKey(line);
      const key = segments?.length === 1 ? segments[0] : undefined;
      if (key !== undefined && keys.includes(key)) {
        if (!dropped.includes(key)) dropped.push(key);
        dropping = true;
        cont.multiline = null;
        cont.depth = 0;
        scanTomlLine(line, cont);
        if (cont.multiline === null && cont.depth === 0) dropping = false;
        continue;
      }
      kept.push(line);
      cont.multiline = null;
      cont.depth = 0;
      scanTomlLine(line, cont);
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

const SYMLINK_REASON = "is a symlink, so aos does not follow it; copy it by hand if you need it";

const HARDLINK_REASON = "has more than one hard link, so aos will not copy it";

/** Reads a regular file with a no-follow open and checks the opened file is the vetted one (same dev/ino). */
function readVettedFile(path: string): Buffer {
  const link = lstatSync(path);
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== link.dev || opened.ino !== link.ino) {
      throw new AosError(`${path} changed while aos was reading it.`);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function insideDir(childReal: string, dirReal: string): boolean {
  return childReal === dirReal || childReal.startsWith(dirReal + sep);
}

function planItem(
  spec: AgentSpec,
  item: HostItem,
  host: HostContext,
  paths: AosPaths,
  skipped: SkippedItem[],
  deferred: boolean,
  deniedRealPaths: ReadonlySet<string>,
): PlannedItem | undefined {
  const source = item.source(host);
  try {
    lstatSync(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  // Vet the whole path at and below the item root: no symlink anywhere on it.
  // Links above the root are resolved the same way on both sides of the check.
  const rootLex = item.root !== undefined ? item.root(host) : dirname(source);
  let rootStat;
  try {
    rootStat = lstatSync(rootLex);
  } catch {
    return undefined;
  }
  const displayFor = (_component: string): string => item.target;
  if (rootStat.isSymbolicLink()) {
    skipped.push({ source: item.target, reason: SYMLINK_REASON });
    return undefined;
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(rootLex);
  } catch {
    return undefined;
  }
  const relLex = relative(rootLex, source);
  if (relLex === ".." || relLex.startsWith(`..${sep}`)) {
    skipped.push({ source: item.target, reason: "is outside its config directory, so aos will not copy it" });
    return undefined;
  }
  let current = rootLex;
  for (const segment of relLex === "" ? [] : relLex.split(sep)) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) return undefined;
    if (stat.isSymbolicLink()) {
      skipped.push({ source: displayFor(current), reason: SYMLINK_REASON });
      return undefined;
    }
  }
  let realSource: string;
  try {
    realSource = realpathSync(source);
  } catch {
    return undefined;
  }
  if (realSource !== join(rootReal, relLex)) {
    skipped.push({ source: item.target, reason: SYMLINK_REASON });
    return undefined;
  }
  const aosReal = realRoot(paths);
  if (insideDir(realSource, aosReal)) {
    skipped.push({ source, reason: `it is inside AOS_ROOT (${paths.root}), so it is already aos state` });
    return undefined;
  }
  const followed = lstatSync(source);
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
    const walk = (dir: string, relBase: string): void => {
      if (overflow) return;
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (overflow) return;
        if (EXCLUDED_NAMES.includes(entry.name)) continue;
        const entryPath = join(dir, entry.name);
        const rel = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
        const entryLink = lstatSync(entryPath, { throwIfNoEntry: false });
        if (entryLink === undefined) continue;
        if (entryLink.isSymbolicLink()) {
          skipped.push({ source: `${item.target}/${rel}`, reason: SYMLINK_REASON });
          continue;
        }
        if (entryLink.isDirectory()) {
          let entryReal: string;
          try {
            entryReal = realpathSync(entryPath);
          } catch {
            continue;
          }
          if (insideDir(entryReal, aosReal)) {
            skipped.push({ source: `${item.target}/${rel}`, reason: `it is inside AOS_ROOT (${paths.root}), so it is already aos state` });
            continue;
          }
          walk(entryPath, rel);
        } else if (entryLink.isFile()) {
          if (entryLink.nlink > 1) {
            skipped.push({ source: `${item.target}/${rel}`, reason: HARDLINK_REASON });
            continue;
          }
          if (entryLink.size > MAX_FILE_BYTES) {
            skipped.push({ source: `${item.target}/${rel}`, reason: "larger than 10 MB" });
            continue;
          }
          const entryReal = realpathSync(entryPath);
          if (deniedRealPaths.has(entryReal) || !insideDir(entryReal, realSource)) {
            skipped.push({ source: `${item.target}/${rel}`, reason: "resolves outside the copied directory, so aos will not copy it" });
            continue;
          }
          totalBytes += entryLink.size;
          if (files.length + 1 > MAX_ITEM_FILES || totalBytes > MAX_ITEM_BYTES) {
            overflow = true;
            return;
          }
          const target = `${item.target}/${rel}`;
          assertSafeTarget(target);
          let content: Buffer;
          try {
            content = readVettedFile(entryPath);
          } catch {
            skipped.push({ source: `${item.target}/${rel}`, reason: "changed while aos was reading it, so aos will not copy it" });
            continue;
          }
          files.push({
            source: entryPath,
            realSource: entryReal,
            target,
            content,
            executable: (entryLink.mode & 0o100) !== 0,
            size: entryLink.size,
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
  if (followed.nlink > 1) {
    skipped.push({ source: item.target, reason: HARDLINK_REASON });
    return undefined;
  }
  if (followed.size > MAX_FILE_BYTES) {
    skipped.push({ source, reason: "larger than 10 MB" });
    return undefined;
  }
  assertSafeTarget(item.target);
  const executable = (followed.mode & 0o100) !== 0;
  const processing = item.rewrite === true || item.dropKeys !== undefined || item.jsonKeys !== undefined;
  if (deferred && !processing) {
    return {
      item,
      source,
      files: [{ source, realSource, target: item.target, content: Buffer.alloc(0), executable, deferred: true, size: followed.size }],
      changes: [],
      hostPaths: [],
    };
  }
  let bytes: Buffer;
  try {
    bytes = readVettedFile(source);
  } catch {
    skipped.push({ source: item.target, reason: "changed while aos was reading it, so aos will not copy it" });
    return undefined;
  }
  const changes: string[] = [];
  let hostPaths: readonly string[] = [];
  let content: Buffer = bytes;
  let mergeKeys: readonly string[] | undefined;
  if (processing) {
    let text = bytes.toString("utf8");
    if (item.format === "jsonc") text = stripJsonc(text);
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
      try {
        const result = rewriteForContainer(
          text,
          spec.hostReuse!.pathRewrites(host),
          host.home,
          item.format === "json" || item.format === "jsonc" ? "json" : item.format === "toml" ? "toml" : "text",
        );
        text = result.text;
        changes.push(...result.changes);
        hostPaths = result.hostPaths;
      } catch {
        skipped.push({ source, reason: "not valid JSON, so aos could not rewrite it for the container; copy it by hand" });
        return undefined;
      }
    }
    content = Buffer.from(text, "utf8");
  }
  return {
    item,
    source,
    files: [{ source, realSource, target: item.target, content, executable, mergeKeys, size: followed.size }],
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
  // Credential files must never ride along inside a config directory, whatever name they are reached by.
  const deniedRealPaths = new Set<string>();
  for (const item of reuse.credentials) {
    try {
      deniedRealPaths.add(realpathSync(item.source(host)));
    } catch {
      // Absent on this Mac.
    }
  }
  for (const item of reuse.config) {
    const planned = planItem(spec, item, host, paths, skipped, false, deniedRealPaths);
    if (planned !== undefined) config.push(planned);
  }
  for (const item of reuse.credentials) {
    const planned = planItem(spec, item, host, paths, skipped, true, deniedRealPaths);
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
  if (file.realSource !== file.source) parts.push(`link to ${displayPath(file.realSource)}`);
  return parts.length === 0 ? "" : `  (${parts.join("; ")})`;
}

function formatItems(items: readonly PlannedItem[]): string[] {
  const lines: string[] = [];
  for (const planned of items) {
    if (planned.item.kind === "dir") {
      lines.push(`  ${displayPath(planned.source)} -> ${displayPath(planned.item.target)}/  (${planned.files.length} ${planned.files.length === 1 ? "file" : "files"})`);
      const children = new Map<string, number>();
      for (const file of planned.files) {
        const rel = file.target.slice(planned.item.target.length + 1);
        const child = rel.split("/")[0]!;
        const key = rel.includes("/") ? `${child}/` : child;
        children.set(key, (children.get(key) ?? 0) + 1);
      }
      const names = [...children.keys()].sort();
      for (const name of names.slice(0, 30)) {
        const count = children.get(name)!;
        lines.push(name.endsWith("/") ? `    ${displayPath(name)} (${count} ${count === 1 ? "file" : "files"})` : `    ${displayPath(name)}`);
      }
      if (names.length > 30) lines.push(`    ... and ${names.length - 30} more`);
    } else {
      for (const file of planned.files) {
        lines.push(`  ${displayPath(planned.source)} -> ${displayPath(file.target)}${fileSuffix(planned, file)}`);
      }
    }
  }
  return lines;
}

export function formatAgentPlan(plan: AgentImportPlan, agentDir: string): string[] {
  const lines: string[] = [];
  const all = [...plan.config, ...plan.credentials];
  if (plan.config.length > 0) {
    lines.push(`Config to copy into ${displayPath(agentDir)}:`);
    lines.push(...formatItems(plan.config));
  }
  const changeLines: string[] = [];
  for (const planned of all) {
    for (const file of planned.files) {
      for (const change of planned.changes) changeLines.push(`  ${displayPath(file.target)}: ${displayPath(change)}`);
    }
  }
  if (changeLines.length > 0) {
    lines.push("Changes for the container:");
    lines.push(...changeLines);
  }
  const hostLines: string[] = [];
  for (const planned of all) {
    for (const file of planned.files) {
      if (planned.hostPaths.length > 0) {
        hostLines.push(`  ${displayPath(file.target)}: ${planned.hostPaths.length} host path${planned.hostPaths.length === 1 ? "" : "s"} left unchanged`);
      }
    }
  }
  if (hostLines.length > 0) {
    lines.push("Host paths that stay unchanged (they do not exist in the container):");
    lines.push(...hostLines);
  }
  if (plan.skipped.length > 0) {
    lines.push("Not copied:");
    for (const skipped of plan.skipped) lines.push(`  ${displayPath(skipped.source)}: ${displayPath(skipped.reason)}`);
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

/** Creates the agent state directories after consent, setting modes through no-follow directory handles. */
function ensureAgentDirsAfterConsent(paths: AosPaths, spec: AgentSpec): string {
  const agentDir = join(paths.secrets, spec.name);
  ensureDirInside(paths.secrets, agentDir);
  const dirs = [agentDir];
  for (const mount of spec.stateMounts) {
    if (mount.subdir === "") continue;
    const dir = join(agentDir, mount.subdir);
    ensureDirInside(paths.secrets, dir);
    dirs.push(dir);
  }
  for (const dir of dirs) {
    const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    try {
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  }
  return agentDir;
}

function readFileNoFollow(path: string): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new AosError(`${path} is not a regular file, so aos will not read it.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function fixModeNoFollow(path: string, mode: number): void {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new AosError(`${path} is not a regular file, so aos will not change its mode.`);
    fchmodSync(fd, mode);
  } finally {
    closeSync(fd);
  }
}

function readSourceBytes(file: PlannedFile): Buffer {
  const link = lstatSync(file.source, { throwIfNoEntry: false });
  if (link === undefined || link.isSymbolicLink() || !link.isFile()) {
    throw new AosError(`${file.source} is missing, a symlink, or not a regular file, so aos will not copy it.`);
  }
  if (link.nlink > 1) throw new AosError(`${file.source} has more than one hard link, so aos will not copy it.`);
  if (link.size > MAX_FILE_BYTES) throw new AosError(`${file.source} is larger than 10 MB, so aos will not copy it.`);
  return readVettedFile(file.source);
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

function finalBytesFor(file: PlannedFile, agentDir: string, dest: string): Buffer {
  const content = file.deferred === true ? readSourceBytes(file) : file.content;
  if (file.mergeKeys !== undefined) {
    return mergeJson(readTextFileInside(agentDir, dest), content, file.mergeKeys, dest);
  }
  return content;
}

export function applyAgentImport(
  files: readonly PlannedFile[],
  agentDir: string,
  backupDir: string,
  guard?: () => void,
): { written: number; backedUp: number } {
  for (const file of files) assertSafeTarget(file.target);
  // Validation pass: no writes until every target, merge source and backup slot is known good.
  for (const file of files) {
    const dest = join(agentDir, file.target);
    const backupDest = join(backupDir, file.target);
    checkComponentsInside(agentDir, dirname(dest));
    checkComponentsInside(agentDir, dirname(backupDest));
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new AosError(`${dest} is a symlink or not a regular file, so aos will not write through it. Remove it and run again.`);
    }
    const finalBytes = finalBytesFor(file, agentDir, dest);
    if (existing !== undefined && !readFileNoFollow(dest).equals(finalBytes) && lstatSync(backupDest, { throwIfNoEntry: false }) !== undefined) {
      throw new AosError(`${backupDest} already exists, so aos will not overwrite it. Remove the backup directory and run again.`);
    }
  }
  let written = 0;
  let backedUp = 0;
  for (const file of files) {
    guard?.();
    const dest = join(agentDir, file.target);
    const backupDest = join(backupDir, file.target);
    ensureDirInside(agentDir, dirname(dest));
    const finalBytes = finalBytesFor(file, agentDir, dest);
    const desiredMode = file.executable ? 0o700 : 0o600;
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new AosError(`${dest} is a symlink or not a regular file, so aos will not write through it. Remove it and run again.`);
      }
      if (readFileNoFollow(dest).equals(finalBytes)) {
        if ((existing.mode & 0o777) !== desiredMode) {
          fixModeNoFollow(dest, desiredMode);
          written++;
        }
        continue;
      }
    }
    // Stage the replacement beside the destination, copy the live bytes to the
    // backup slot, then publish with one atomic rename. The live name keeps the
    // old file until the rename, so an interruption never leaves it missing.
    const staged = `${dest}.aos-${randomBytes(8).toString("hex")}.tmp`;
    writePrivateFileAtomic(staged, finalBytes, desiredMode);
    let backedUpThisFile = false;
    try {
      if (existing !== undefined) {
        ensureDirInside(agentDir, dirname(backupDest));
        if (lstatSync(backupDest, { throwIfNoEntry: false }) !== undefined) {
          throw new AosError(`${backupDest} already exists, so aos will not overwrite it. Remove the backup directory and run again.`);
        }
        writePrivateFileAtomic(backupDest, readFileNoFollow(dest), existing.mode & 0o777);
        backedUpThisFile = true;
      }
      guard?.();
      renameSync(staged, dest);
    } catch (error) {
      rmSync(staged, { force: true });
      throw error;
    }
    if (backedUpThisFile) backedUp++;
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

/** Merges pin updates into the latest snapshot. Pure; callers hold the image writer lock. */
export function mergePins(current: ReadonlyMap<string, AgentPin>, updates: ReadonlyMap<string, AgentPin>): Map<string, AgentPin> {
  const merged = new Map(current);
  for (const [name, pin] of updates) merged.set(name, pin);
  return merged;
}

function assertStateOutsideDockerContext(paths: AosPaths): void {
  const root = canonicalPath(paths.root);
  const context = canonicalPath(DOCKER_CONTEXT_DIR);
  if (root === context || root.startsWith(context + sep)) {
    throw new AosError(
      `AOS_ROOT (${paths.root}) is inside the aos docker build context (${context}), so imported logins could be sent to the Docker daemon with the build. Point AOS_ROOT outside it and run again.`,
    );
  }
}

const SESSIONS_RUNNING_REASON =
  "an aos session is running, so aos will not write into its config while it could change files under it. Stop the session and run again.";

export async function runHostImport(options: HostImportOptions): Promise<number> {
  const { paths, host, specs, ask, log } = options;
  assertStateOutsideDockerContext(paths);
  assertInitialised(paths);
  log("Reuse the agents installed on this Mac.");
  log('Nothing is copied or changed until you answer "y". Every question defaults to No.');
  const pins = options.currentPins();
  const updates = new Map<string, AgentPin>();
  let importedAny = false;
  let loopbackRewritten = false;
  const stamp = `${backupStamp(options.now())}-${randomBytes(4).toString("hex")}`;

  for (const spec of specs) {
    const reuse = spec.hostReuse;
    if (reuse === undefined) {
      log(`${spec.name}: aos cannot import this agent's Mac setup yet.`);
      continue;
    }
    const agentDir = join(paths.secrets, spec.name);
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
    const guard = () => {
      if (options.sessionsRunning()) throw new AosError(`${spec.name}: ${SESSIONS_RUNNING_REASON}`);
    };
    const apply = async (items: readonly PlannedItem[]) => {
      // Hold the state lock for the whole write: a launch or login registering
      // during the import waits for it, and any live marker refuses the write.
      const result = await options.withStateLock(() => {
        if (options.sessionsRunning()) throw new AosError(`${spec.name}: ${SESSIONS_RUNNING_REASON}`);
        ensureAgentDirsAfterConsent(paths, spec);
        const files = items.flatMap((item) => item.files);
        return applyAgentImport(files, agentDir, backupDir, guard);
      });
      if (result.written > 0) log(`aos: copied ${result.written} files into ${displayPath(agentDir)}.`);
      else log(`aos: the ${spec.name} files in ${displayPath(agentDir)} are already up to date.`);
      if (result.backedUp > 0) log(`aos: saved ${result.backedUp} previous files in ${displayPath(backupDir)}.`);
      if (result.written > 0) importedAny = true;
      if (items.some((item) => item.changes.some((c) => c.includes(CONTAINER_HOST)))) loopbackRewritten = true;
    };

    if (hasGroup(plan.config)) {
      const question = `Copy the ${spec.name} config listed above? Changed files are moved to ${displayPath(backupDir)}/ first.`;
      if (await ask(question)) await apply(plan.config);
    }
    if (hasGroup(plan.credentials)) {
      const question = `Copy the ${spec.name} login files listed above? The Mac and the containers then share one login. If that login uses a refresh token, the side that refreshes first can sign the other side out. "aos secrets login ${spec.name}" gives the containers their own login.`;
      if (await ask(question)) await apply(plan.credentials);
    } else if (reuse.credentialHint !== undefined && (macVersion !== undefined || configFiles.length > 0)) {
      log(reuse.credentialHint);
    }
  }

  if (importedAny) {
    log(`aos: API keys that the Mac config reads from shell environment variables are not copied. Put them in ${displayPath(paths.secretsEnv)}.`);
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
    sessionsRunning: () => hasLiveSessionMarker(paths.secrets),
    withStateLock: (run) => withSecretsStateLock(paths.secrets, run),
    pinAndRebuild: (updates) => buildAgentImage(hostIds(), undefined, [], { pinUpdates: updates }),
    pinOnly: (updates) => {
      // Merge into the latest snapshot under the writer lock, so two pin-only
      // imports cannot each serialize a stale snapshot over the other.
      acquireImageBuildLock();
      try {
        writeAgentPins(mergePins(readAgentPins(), updates));
      } finally {
        releaseImageBuildLock();
      }
    },
    currentPins: () => readAgentPins(),
    now: () => new Date(),
    // The plan and the questions go to stderr together: confirmPrompt asks there,
    // and the CLI requires stderr to be a terminal before this flow starts.
    log: (line) => console.error(line),
  };
}
