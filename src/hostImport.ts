import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants as signalConstants, homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { AgentPin, AgentSpec } from "./agents.ts";
import { DOCKER_CONTEXT_DIR, LAUNCH_LABEL, dockerSelectionArgs, dockerSync, imageConfig, hostIds } from "./docker.ts";
import { PROXY_ENV_NAMES, mountSpec } from "./container.ts";
import { AosError } from "./errors.ts";
import type { HostContext, HostItem, HostPathRewrite } from "./hostReuseSpec.ts";
import { hostToolEnv } from "./hostenv.ts";
import { assertImageReady, buildAgentImage } from "./image.ts";
import { confirmPrompt, npmLookupEnv, readAgentPins } from "./imageUpdate.ts";
import { assertInitialised, canonicalPath, type AosPaths } from "./paths.ts";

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
  /** Vetted root for deferred reads (lexical and real), rechecked at copy time. */
  readonly rootLex?: string;
  readonly rootReal?: string;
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
  /** Removes writer containers left behind by an earlier import whose host process died. */
  readonly sweepLeftoverWriters: () => void;
  /** Refuses (throws) when a running aos session mounts this agent's state tree. */
  readonly assertNoRunningSession: (agentDir: string) => void;
  /** Stages the files host-side and writes them into agent state (in a throwaway container). */
  readonly writeFiles: (files: readonly PlannedFile[], agentDir: string, backupDirRel: string) => Promise<{ written: number; backedUp: number }>;
  readonly pinAndRebuild: (updates: ReadonlyMap<string, AgentPin>) => Promise<number>;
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

interface CommandToken {
  readonly start: number;
  readonly text: string;
}

const COMMAND_INTERPRETERS = new Set(["bash", "sh", "zsh", "node", "deno", "bun", "python", "python3", "perl", "ruby"]);

/** Splits a command string on whitespace, respecting single and double quotes. */
function tokenizeCommand(value: string): { tokens: CommandToken[]; shellSyntax: boolean } {
  const tokens: CommandToken[] = [];
  let shellSyntax = false;
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[ \t]/.test(value[i]!)) i++;
    if (i >= value.length) break;
    const start = i;
    const first = value[i]!;
    if (first === '"' || first === "'") {
      i++;
      while (i < value.length && value[i] !== first) i += first === '"' && value[i] === "\\" ? 2 : 1;
      i++;
    } else {
      while (i < value.length && !/[ \t]/.test(value[i]!)) {
        if ("|&;<>$`\\\n".includes(value[i]!)) shellSyntax = true;
        i++;
      }
    }
    tokens.push({ start, text: value.slice(start, i) });
  }
  return { tokens, shellSyntax };
}

function stripTokenQuotes(text: string): string {
  return text.length >= 2 && (text.startsWith('"') || text.startsWith("'")) && text.endsWith(text[0]!) ? text.slice(1, -1) : text;
}

/** Index of the executable token in a simple command, or -1 when the value is a plain path. */
function commandExecutableIndex(tokens: readonly CommandToken[], asCommandField = false): number {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!.text)) i++;
  if (i >= tokens.length) return -1;
  const first = stripTokenQuotes(tokens[i]!.text);
  // A config field that is known to hold a command (a hook "command" key) is a
  // command whatever its first argument looks like.
  if (asCommandField) return i;
  const base = first.slice(first.lastIndexOf("/") + 1);
  if (base === "env") {
    let j = i + 1;
    while (j < tokens.length && tokens[j]!.text.startsWith("-")) j++;
    return j < tokens.length ? j : i;
  }
  if (COMMAND_INTERPRETERS.has(base) || !first.includes("/")) return i;
  if (first.startsWith("/")) {
    const next = tokens[i + 1];
    if (next !== undefined && (next.text.startsWith("-") || next.text.startsWith("/") || next.text.startsWith('"') || next.text.startsWith("'") || next.text.includes("/"))) {
      return i;
    }
  }
  return -1;
}

/**
 * Rewrites agent-directory prefixes by path components. A value that is itself a path
 * is rewritten only at its start. A command string is tokenized (whitespace, single
 * and double quotes) and its path tokens are rewritten; a command using other shell
 * syntax is left unchanged with a warning naming its key.
 */
function rewritePaths(
  value: string,
  rewrites: readonly HostPathRewrite[],
  addChange: (line: string) => void,
  keyPath: readonly string[] = [],
  asCommandField = false,
): string {
  const sorted = [...rewrites]
    .map((r) => ({ from: normalizePrefix(r.from), to: r.to }))
    .sort((a, b) => b.from.length - a.from.length);
  if (sorted.length === 0) return value;
  const containsFrom = sorted.some((r) => value.includes(r.from));
  const warnShellSyntax = () => {
    if (containsFrom) {
      addChange(
        `left a command with shell syntax unchanged${keyPath.length > 0 ? ` for ${keyPath.join(".")}` : ""}; rewrite its paths by hand`,
      );
    }
  };
  const rewriteToken = (out: string, token: CommandToken, rewrite: { from: string; to: string }): string => {
    const text = token.text;
    let start = 0;
    const eq = text.indexOf("=");
    const firstSlash = text.indexOf("/");
    const firstQuote = text.search(/["']/);
    if (eq > 0 && (firstSlash === -1 || eq < firstSlash) && (firstQuote === -1 || eq < firstQuote)) start = eq + 1;
    while (start < text.length && "\"'([{<".includes(text[start]!)) start++;
    let end = text.length;
    while (end > start && ",;:)]}\"'".includes(text[end - 1]!)) end--;
    const core = text.slice(start, end);
    if (core.startsWith(rewrite.from) && (core.length === rewrite.from.length || core[rewrite.from.length] === "/")) {
      return out.slice(0, token.start + start) + rewrite.to + out.slice(token.start + start + rewrite.from.length);
    }
    return out;
  };

  const { tokens, shellSyntax } = tokenizeCommand(value);
  if (value.startsWith("/")) {
    const execIndex = tokens.length > 1 ? commandExecutableIndex(tokens, asCommandField) : -1;
    if (execIndex >= 0) {
      if (shellSyntax) {
        warnShellSyntax();
        return value;
      }
      let out = value;
      // Rewrite from the last token backwards so earlier spans stay valid; each
      // token takes the first (longest) matching rewrite only.
      for (let i = tokens.length - 1; i >= execIndex; i--) {
        for (const rewrite of sorted) {
          const before = out;
          out = rewriteToken(out, tokens[i]!, rewrite);
          if (out !== before) {
            addChange(`${rewrite.from} -> ${rewrite.to}`);
            break;
          }
        }
      }
      return out;
    }
    let out = value;
    for (const rewrite of sorted) {
      if (out.startsWith(rewrite.from) && (out.length === rewrite.from.length || out[rewrite.from.length] === "/")) {
        out = rewrite.to + out.slice(rewrite.from.length);
        addChange(`${rewrite.from} -> ${rewrite.to}`);
      }
    }
    return out;
  }

  if (shellSyntax) {
    warnShellSyntax();
    return value;
  }
  let out = value;
  const changedFroms = new Set<string>();
  for (let i = tokens.length - 1; i >= 0; i--) {
    for (const rewrite of sorted) {
      const before = out;
      out = rewriteToken(out, tokens[i]!, rewrite);
      if (out !== before) {
        changedFroms.add(rewrite.from);
        break;
      }
    }
  }
  for (const rewrite of sorted) if (changedFroms.has(rewrite.from)) addChange(`${rewrite.from} -> ${rewrite.to}`);
  return out;
}

function collectHostPaths(text: string, hostHome: string, into: Set<string>): void {
  const homePattern = new RegExp(escapeRegExp(hostHome) + "/[^\\s\"'`,;)\\]}]*", "g");
  for (const pattern of [homePattern, /\/opt\/homebrew\/[^\s\"'`,;)\]}]*/g]) {
    for (const match of text.matchAll(pattern)) into.add(match[0]);
  }
}

function walkJsonStrings(
  value: unknown,
  visit: (text: string, keyPath: readonly string[]) => string,
  keyPath: readonly string[] = [],
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = visit(value, keyPath);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry, index) => {
      const result = walkJsonStrings(entry, visit, [...keyPath, String(index)]);
      changed ||= result.changed;
      return result.value;
    });
    return { value: next, changed };
  }
  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, entry] of Object.entries(value)) {
      const result = walkJsonStrings(entry, visit, [...keyPath, key]);
      changed ||= result.changed;
      next[key] = result.value;
    }
    return { value: next, changed };
  }
  return { value, changed: false };
}

/**
 * Rewrites one decoded config string. A command using shell syntax is left
 * byte-for-byte unchanged (before any URL rewriting) with a warning, so the
 * warning covers the whole value.
 */
function rewriteConfigString(
  value: string,
  rewrites: readonly HostPathRewrite[],
  addChange: (line: string) => void,
  keyPath: readonly string[],
): string {
  if (tokenizeCommand(value).shellSyntax && rewrites.some((r) => value.includes(normalizePrefix(r.from)))) {
    addChange(
      `left a command with shell syntax unchanged${keyPath.length > 0 ? ` for ${keyPath.join(".")}` : ""}; rewrite its paths by hand`,
    );
    return value;
  }
  return rewritePaths(rewriteUrls(value, addChange), rewrites, addChange, keyPath, keyPath[keyPath.length - 1] === "command");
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
    const walked = walkJsonStrings(parsed, (value, keyPath) => {
      const out = rewriteConfigString(value, rewrites, addChange, keyPath);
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
      case "\r": {
        // Line-ending backslash (LF or CRLF, optionally followed by spaces/tabs
        // before the newline): skip the newline and following whitespace.
        let j = i + 1;
        if (esc === "\r" && content[j] === "\n") j++;
        while (content[j] === " " || content[j] === "\t" || content[j] === "\n" || content[j] === "\r") j++;
        i = j - 1;
        break;
      }
      case " ":
      case "\t": {
        // Backslash, spaces/tabs, then a newline is also a line continuation.
        let j = i + 1;
        while (content[j] === " " || content[j] === "\t") j++;
        if (content[j] !== "\n" && content[j] !== "\r") throw new AosError("invalid TOML escape");
        if (content[j] === "\r" && content[j + 1] === "\n") j++;
        j++;
        while (content[j] === " " || content[j] === "\t" || content[j] === "\n" || content[j] === "\r") j++;
        i = j - 1;
        break;
      }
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

/** The top-level key whose value starts at `tokenStart`, for warnings. */
function tomlKeyBefore(text: string, tokenStart: number): string | undefined {
  const lineStart = text.lastIndexOf("\n", tokenStart - 1) + 1;
  const line = text.slice(lineStart, tokenStart);
  const eq = line.lastIndexOf("=");
  if (eq < 0) return undefined;
  return parseTomlKey(line.slice(0, eq + 1))?.[0];
}

/**
 * Rewrites URLs and paths in single-line TOML strings (decoded). Multi-line strings
 * are left unchanged: a loopback URL inside one is called out by key name instead
 * of being edited, so no TOML string form is half-handled.
 */
function rewriteTomlStrings(
  text: string,
  rewrites: readonly HostPathRewrite[],
  addChange: (line: string) => void,
): string {
  let out = "";
  let i = 0;
  const rewriteValue = (decoded: string, keyName: string | undefined) =>
    rewriteConfigString(decoded, rewrites, addChange, keyName !== undefined ? [keyName] : []);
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
      try {
        const raw = text.slice(i + 3, j);
        const decoded = basic ? decodeTomlBasic(raw) : raw;
        const probe: string[] = [];
        if (rewriteUrls(decoded, (line) => probe.push(line)) !== decoded) {
          const keyName = tomlKeyBefore(text, i);
          addChange(
            keyName !== undefined
              ? `left a loopback URL unchanged in the multiline string for ${keyName}; rewrite it by hand`
              : "left a loopback URL unchanged in a multiline string; rewrite it by hand",
          );
        }
      } catch {
        // An undecodable multiline string is copied unchanged.
      }
      out += text.slice(i, j + 3);
      i = j + 3;
    } else if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) { out += text.slice(i); break; }
      const raw = text.slice(i + 1, j);
      try {
        const decoded = decodeTomlBasic(raw);
        const rewritten = rewriteValue(decoded, tomlKeyBefore(text, i));
        out += rewritten === decoded ? text.slice(i, j + 1) : encodeTomlBasic(rewritten, false);
      } catch {
        out += text.slice(i, j + 1);
      }
      i = j + 1;
    } else if (text[i] === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) { out += text.slice(i); break; }
      const raw = text.slice(i + 1, j);
      const rewritten = rewriteValue(raw, tomlKeyBefore(text, i));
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
function readVettedFile(path: string, expected?: { readonly dev: number; readonly ino: number }): Buffer {
  const link = expected ?? lstatSync(path);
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
            content = readVettedFile(entryPath, entryLink);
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
      files: [{ source, realSource, target: item.target, content: Buffer.alloc(0), executable, deferred: true, size: followed.size, rootLex, rootReal }],
      changes: [],
      hostPaths: [],
    };
  }
  let bytes: Buffer;
  try {
    bytes = readVettedFile(source, followed);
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
      try {
        mkdirSync(current, { mode: 0o700 });
      } catch (mkdirError) {
        // A parallel `aos init` may have created it first: accept only a real directory.
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
        const raced = lstatSync(current);
        if (raced.isSymbolicLink() || !raced.isDirectory()) {
          throw new AosError(`${current} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
        }
      }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new AosError(`${current} is a symlink or not a directory, so aos will not write through it. Remove it and run again.`);
    }
  }
}

/**
 * The in-container writer. It runs as a short-lived script (the image's node) in a
 * throwaway container that mounts only the agent state directory read-write and
 * receives the whole batch on stdin as one newline-terminated JSON manifest of
 * {target, mode, contentBase64, mergeKeys?} entries. No file is ever staged on
 * disk on either side. The writer validates every relative target before
 * writing anything. The host keeps the writer's stdin open until the writer
 * finishes, so stdin closing early (the Docker client dying with its host,
 * SIGKILL included) aborts the batch between files; each file still lands by
 * fsync-then-rename, so no file is ever torn. A deadline equal to the host
 * timeout is the backstop for a writer stuck with stdin open.
 */
export const CONTAINER_WRITER_SCRIPT = `
import { closeSync, constants, fchmodSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, relative } from "node:path";
const [stateDir, timeoutArg] = process.argv.slice(1);
function fail(message) { process.stderr.write("aos-host-import-writer: " + message + "\\n"); process.exit(1); }
const timeoutMs = timeoutArg === undefined ? 600000 : Number(timeoutArg);
if (!stateDir || !Number.isFinite(timeoutMs) || timeoutMs <= 0) fail("the writer arguments are malformed");
const deadline = setTimeout(() => fail("timed out after " + timeoutMs + " ms, so aos stopped the copy"), timeoutMs);
let stdinEnded = false;
const noteStdinEnded = () => { stdinEnded = true; };
process.stdin.once("end", noteStdinEnded);
process.stdin.once("close", noteStdinEnded);
function isPlainObject(v) { return typeof v === "object" && v !== null && !Array.isArray(v); }
function safeTarget(t) {
  return typeof t === "string" && t !== "" && !t.startsWith("/") && !t.includes("\\\\") && !t.includes("\\0") && !t.includes("\\n") && !t.includes("\\r") && !t.split("/").includes("..");
}
function readNoFollow(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(path + " is not a regular file");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}
function fixMode(path, mode) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { fchmodSync(fd, mode); } finally { closeSync(fd); }
}
function writeComplete(path, bytes, mode) {
  const tmp = path + ".aos-" + randomBytes(8).toString("hex") + ".tmp";
  let fd;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
}
function checkComponentsInside(root, dir) {
  const rel = relative(root, dir);
  if (rel === "" || rel.startsWith("..")) return;
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) return;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(cur + " is a symlink or not a directory");
  }
}
function ensureInside(root, dir) {
  const rel = relative(root, dir);
  if (rel === "") return;
  if (rel.startsWith("..")) throw new Error(dir + " is outside the state directory");
  let cur = root;
  for (const seg of rel.split("/")) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st === undefined) { mkdirSync(cur, { mode: 0o700 }); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(cur + " is a symlink or not a directory");
  }
}
function mergeBytes(dest, content, mergeKeys) {
  let existing = {};
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (st !== undefined) {
    let parsed;
    try { parsed = JSON.parse(readNoFollow(dest).toString("utf8")); } catch { fail(dest + " is not a JSON object. Fix or remove it, then run again."); }
    if (!isPlainObject(parsed)) fail(dest + " is not a JSON object. Fix or remove it, then run again.");
    existing = parsed;
  }
  let imported;
  try { imported = JSON.parse(content.toString("utf8")); } catch { fail("the staged merge payload for " + dest + " is not valid JSON"); }
  const merged = { ...existing };
  for (const key of mergeKeys) {
    if (!(key in imported)) continue;
    merged[key] = isPlainObject(existing[key]) && isPlainObject(imported[key]) ? { ...existing[key], ...imported[key] } : imported[key];
  }
  return Buffer.from(JSON.stringify(merged, null, 2) + "\\n", "utf8");
}
const manifestChunks = [];
const manifestLine = await new Promise((resolve) => {
  const onData = (chunk) => {
    manifestChunks.push(chunk);
    if (chunk.includes(10)) {
      process.stdin.off("data", onData);
      process.stdin.pause();
      resolve(Buffer.concat(manifestChunks).toString("utf8").split(String.fromCharCode(10))[0]);
    }
  };
  process.stdin.on("data", onData);
  process.stdin.once("end", () => { process.stdin.off("data", onData); resolve(undefined); });
});
process.stdin.resume();
let manifest;
try { manifest = JSON.parse(manifestLine); } catch { fail("could not read the writer manifest from stdin"); }
if (!safeTarget(manifest.backupDir) || !Array.isArray(manifest.entries)) fail("the writer manifest is malformed");
const prepared = [];
for (const entry of manifest.entries) {
  if (!safeTarget(entry.target) || (entry.mode !== 384 && entry.mode !== 448) || typeof entry.contentBase64 !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.contentBase64) || entry.contentBase64.length % 4 !== 0) fail("unsafe entry in the writer manifest");
  const dest = join(stateDir, entry.target);
  const backupDest = join(stateDir, manifest.backupDir, entry.target);
  try {
    checkComponentsInside(stateDir, dirname(dest));
    checkComponentsInside(stateDir, dirname(backupDest));
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) throw new Error(dest + " is a symlink or not a regular file");
    const stagedBytes = Buffer.from(entry.contentBase64, "base64");
    const finalBytes = entry.mergeKeys ? mergeBytes(dest, stagedBytes, entry.mergeKeys) : stagedBytes;
    if (existing !== undefined && !readNoFollow(dest).equals(finalBytes) && lstatSync(backupDest, { throwIfNoEntry: false }) !== undefined) {
      throw new Error(backupDest + " already exists, so aos will not overwrite it");
    }
    prepared.push({ entry, dest, backupDest, finalBytes, existingMode: existing ? existing.mode & 0o777 : undefined });
  } catch (e) { fail(e.message); }
}
let written = 0;
let backedUp = 0;
function failIfStdinEnded() {
  if (stdinEnded) fail("stdin closed before the copy finished, so aos stopped the copy (after writing " + written + " file(s); earlier replacements stand and previous files are backed up in " + join(stateDir, manifest.backupDir) + ")");
}
await new Promise((resolve) => setImmediate(resolve));
failIfStdinEnded();
for (const item of prepared) {
  await new Promise((resolve) => setImmediate(resolve));
  failIfStdinEnded();
  const { entry, dest, backupDest, finalBytes } = item;
  try {
    ensureInside(stateDir, dirname(dest));
    const existing = lstatSync(dest, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (existing.isSymbolicLink() || !existing.isFile()) throw new Error(dest + " is a symlink or not a regular file");
      if (readNoFollow(dest).equals(finalBytes)) {
        if ((existing.mode & 0o777) !== entry.mode) { fixMode(dest, entry.mode); written++; }
        continue;
      }
    }
    let didBackup = false;
    if (existing !== undefined) {
      ensureInside(stateDir, dirname(backupDest));
      if (lstatSync(backupDest, { throwIfNoEntry: false }) !== undefined) throw new Error(backupDest + " already exists, so aos will not overwrite it");
      writeComplete(backupDest, readNoFollow(dest), item.existingMode);
      didBackup = true;
    }
    writeComplete(dest, finalBytes, entry.mode);
    if (didBackup) backedUp++;
    written++;
  } catch (e) { fail(e.message + " (after writing " + written + " file(s); earlier replacements stand and previous files are backed up in " + join(stateDir, manifest.backupDir) + ")"); }
}
// Pausing stdin releases the event loop so the writer can exit while the host still holds stdin open.
process.stdin.pause();
clearTimeout(deadline);
console.log(JSON.stringify({ written, backedUp }));
`.trim();

/** Re-reads a deferred credential file after consent, re-vetting containment below its root. */
function readDeferredSource(file: PlannedFile): Buffer {
  if (file.rootLex === undefined || file.rootReal === undefined) {
    throw new AosError(`${file.source} has no vetted root, so aos will not copy it.`);
  }
  const relLex = relative(file.rootLex, file.source);
  let current = file.rootLex;
  for (const segment of relLex === "" ? [] : relLex.split(sep)) {
    current = join(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined) throw new AosError(`${file.source} is missing, so aos will not copy it.`);
    if (stat.isSymbolicLink()) throw new AosError(`${file.source} is now behind a symlink, so aos will not copy it.`);
  }
  if (realpathSync(file.source) !== join(file.rootReal, relLex)) {
    throw new AosError(`${file.source} no longer resolves inside its vetted config directory, so aos will not copy it.`);
  }
  const fd = openSync(file.source, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new AosError(`${file.source} is not a regular file, so aos will not copy it.`);
    if (opened.nlink > 1) throw new AosError(`${file.source} has more than one hard link, so aos will not copy it.`);
    if (opened.size > MAX_FILE_BYTES) throw new AosError(`${file.source} is larger than 10 MB, so aos will not copy it.`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Builds the stdin manifest for the writer container: one JSON document of
 * {target, mode, contentBase64, mergeKeys?} entries, newline-terminated so the
 * writer can read it without waiting for stdin to close (the host holds stdin
 * open until the writer finishes). Contents travel only in this payload:
 * never on disk, never in argv or env, never in logs.
 */
export const MAX_MANIFEST_BYTES = 100 * 1024 * 1024;

export function buildWriterManifest(files: readonly PlannedFile[], backupDirRel: string, maxBytes: number = MAX_MANIFEST_BYTES): string {
  const totalBytes = files.reduce((sum, file) => sum + (file.deferred === true ? (file.size ?? 0) : file.content.length), 0);
  if (totalBytes > maxBytes) {
    throw new AosError(
      `These files total ${Math.round(totalBytes / 1024 / 1024)} MB of raw content, over the ${Math.round(maxBytes / 1024 / 1024)} MB limit for one agent's config or login batch, so nothing was written. Remove or copy the largest items by hand, then import again.`,
    );
  }
  const entries = files.map((file) => {
    const content = file.deferred === true ? readDeferredSource(file) : file.content;
    return {
      target: file.target,
      mode: file.executable ? 0o700 : 0o600,
      ...(file.mergeKeys !== undefined ? { mergeKeys: file.mergeKeys } : {}),
      contentBase64: content.toString("base64"),
    };
  });
  return JSON.stringify({ backupDir: backupDirRel, entries }) + "\n";
}

/** True only when Docker positively confirms the container is gone (a "no such object" inspect). */
export function isConfirmedGone(inspectOk: boolean, stderr: string): boolean {
  return !inspectOk && /no such (object|container)/i.test(stderr);
}

/** Pure mount check behind the running-session refusal: any overlap in either direction conflicts. */
export function mountsOverlapAgent(mountSources: readonly string[], agentDir: string): boolean {
  const realAgent = canonicalPath(agentDir);
  return mountSources.some((source) => {
    const real = canonicalPath(source);
    return real === realAgent || real.startsWith(realAgent + sep) || realAgent.startsWith(real + sep);
  });
}

/**
 * Refuses when a running aos container (launch or login, both labelled aos.launch)
 * mounts this agent's state tree. Any Docker failure also refuses: the write
 * container needs Docker anyway, so indeterminate state means no write.
 */
export function assertNoRunningSessionFor(agentDir: string): void {
  const listed = dockerSync(["ps", "-aq", "--filter", `label=${LAUNCH_LABEL}`]);
  if (!listed.ok) {
    throw new AosError(
      `aos could not check for running sessions (${listed.stderr || "docker failed"}), so it will not write into ${agentDir}. Fix Docker and run again.`,
    );
  }
  for (const id of listed.stdout.split("\n").filter(Boolean)) {
    const inspected = dockerSync(["inspect", id]);
    if (!inspected.ok) {
      throw new AosError(`aos could not inspect a running container (${inspected.stderr || "docker failed"}), so it will not write into ${agentDir}.`);
    }
    let sources: string[] = [];
    try {
      const parsed = JSON.parse(inspected.stdout) as { Mounts?: { Source?: unknown }[] }[];
      sources = (parsed[0]?.Mounts ?? []).flatMap((m) => (typeof m.Source === "string" ? [m.Source] : []));
    } catch {
      throw new AosError(`aos could not read a running container's mounts, so it will not write into ${agentDir}.`);
    }
    if (mountsOverlapAgent(sources, agentDir)) {
      throw new AosError(
        `An aos session for this agent is still running, so aos will not write into ${agentDir} while it could change files. Stop the session and run again.`,
      );
    }
  }
}

export const HOST_IMPORT_WRITER_PREFIX = "aos-host-import-";
const WRITER_NAME_PATTERN = /^aos-host-import-(\d+)-[0-9a-f]+$/;
/** Host-side cap on one writer run; the same value is passed to the writer as its deadline. */
export const WRITER_TIMEOUT_MS = 600_000;
const WRITER_MAX_OUTPUT = 10 * 1024 * 1024;

/**
 * Removes writer containers from earlier imports whose host died before it
 * could remove them itself (SIGKILL leaves no cleanup chance; the writer's
 * stdin-close abort and deadline cover most cases, this is the backstop).
 * Writers are named with their host pid: a writer whose pid is still alive
 * belongs to a concurrent import and is left alone. Best effort, because the
 * import fails later on its own Docker checks when Docker is unreachable.
 */
export function sweepLeftoverHostImportWriters(): void {
  const listed = dockerSync(["ps", "-a", "--filter", `name=^${HOST_IMPORT_WRITER_PREFIX}`, "--format", "{{.Names}}"]);
  if (!listed.ok) return;
  for (const raw of listed.stdout.split("\n")) {
    const name = raw.trim().replace(/^\//, "");
    if (!WRITER_NAME_PATTERN.test(name)) continue;
    const pid = Number(WRITER_NAME_PATTERN.exec(name)?.[1]);
    if (pid !== process.pid && pidIsAlive(pid)) continue;
    dockerSync(["rm", "-f", name]);
  }
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Runs the writer container as an async child in its own process group, so
 * signals reach this process while it waits (a synchronous spawn would block
 * the handlers). SIGINT/SIGTERM/SIGHUP are forwarded to the Docker client
 * group, escalated to SIGKILL after a bounded grace, and the named writer is
 * removed before exiting with 128+signal. The manifest is written but stdin
 * stays open until the client closes, so the writer aborting on stdin close
 * also covers this host dying outright (SIGKILL included): the orphaned
 * client sees its stdin end and closes the container's stdin. A timed-out or
 * killed Docker client alone does not prove the container stopped, so every
 * failure path removes the writer by name and confirms it is gone.
 */
async function runWriterInDocker(files: readonly PlannedFile[], agentDir: string, backupDirRel: string): Promise<{ written: number; backedUp: number }> {
  // The same validated image reference launches use: the immutable ID of the
  // image built from this aos version for this Mac user, never the mutable tag.
  const ready = assertImageReady(hostIds());
  const ids = hostIds();
  const name = `${HOST_IMPORT_WRITER_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`;
  const manifest = buildWriterManifest(files, backupDirRel);
  const args = [
    ...dockerSelectionArgs(),
    "run", "--rm", "-i", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    ...PROXY_ENV_NAMES.flatMap((proxyName) => ["--env", `${proxyName}=`]),
    "--name", name,
    "--user", `${ids.uid}:${ids.gid}`,
    "--mount", mountSpec({ hostPath: canonicalPath(agentDir), sandboxPath: "/state" }),
    "--entrypoint", "node",
    ready.id, "--input-type=module", "-e", CONTAINER_WRITER_SCRIPT, "/state", String(WRITER_TIMEOUT_MS),
  ];
  return await new Promise<{ written: number; backedUp: number }>((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
    let stdout = "";
    let stderr = "";
    let overflow = false;
    let cancelled: NodeJS.Signals | undefined;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
    };
    const forward = (signal: NodeJS.Signals): void => {
      cancelled ??= signal;
      killGroup(signal);
      killTimer ??= setTimeout(() => killGroup("SIGKILL"), 5_000);
    };
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGKILL");
    }, WRITER_TIMEOUT_MS);
    process.on("SIGINT", forward);
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    const cleanup = (): void => {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
      process.off("SIGHUP", forward);
      clearTimeout(killTimer);
      clearTimeout(timeoutTimer);
    };
    const collect = (chunk: Buffer, assign: (text: string) => void): void => {
      assign(chunk.toString("utf8"));
      if (stdout.length + stderr.length > WRITER_MAX_OUTPUT && !overflow) {
        overflow = true;
        killGroup("SIGKILL");
      }
    };
    child.stdout.on("data", (chunk: Buffer) => collect(chunk, (text) => { stdout += text; }));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, (text) => { stderr += text; }));
    // A broken pipe while writing is the close/error path's echo, not a failure of its own.
    child.stdin.on("error", () => {});
    child.stdin.write(manifest);
    child.on("error", (error) => {
      cleanup();
      reject(new AosError(`Writing the imported files into ${agentDir} failed: docker failed to start (${error.message})`));
    });
    child.on("close", (code, killedBy) => {
      cleanup();
      try {
        child.stdin.end();
      } catch {
        // Already gone.
      }
      const lastLine = stdout.trim().split("\n").filter(Boolean).pop() ?? "";
      if (cancelled !== undefined || timedOut || overflow || code !== 0 || killedBy !== null) {
        dockerSync(["rm", "-f", name]);
      }
      if (cancelled !== undefined) {
        process.exit(128 + (signalConstants.signals[cancelled] ?? 1));
      }
      if (timedOut || overflow || code !== 0 || killedBy !== null) {
        const inspected = dockerSync(["inspect", name]);
        const gone = isConfirmedGone(inspected.ok, inspected.stderr);
        const detailText = timedOut
          ? `timed out after ${WRITER_TIMEOUT_MS / 1000} seconds`
          : overflow
            ? "writer output exceeded 10 MB"
            : stderr.trim() || lastLine || killedBy || "docker failed";
        const detail = detailText.split("\n").slice(0, 3).join(" ");
        const cleanupNote = gone ? "" : ` The writer container ${name} could not be confirmed stopped; remove it by hand.`;
        reject(new AosError(`Writing the imported files into ${agentDir} failed: ${detail}${cleanupNote}`));
        return;
      }
      try {
        const parsed = JSON.parse(lastLine) as { written?: unknown; backedUp?: unknown };
        resolve({ written: typeof parsed.written === "number" ? parsed.written : 0, backedUp: typeof parsed.backedUp === "number" ? parsed.backedUp : 0 });
      } catch {
        reject(new AosError(`The writer container returned an unreadable result, so aos cannot confirm the copy into ${agentDir}.`));
      }
    });
  });
}
function backupStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function npmPackageOf(spec: AgentSpec): string | undefined {
  return spec.image.install.kind === "npm" ? spec.image.install.package : undefined;
}

/**
 * Refuses when the state root itself sits inside a git work tree: a project
 * folder like that can be bind-mounted by a session (possibly one already
 * running for another agent), exposing imported logins to that session.
 */
export interface GitProbeResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly failedToStart: boolean;
}

function defaultGitProbe(paths: AosPaths, flag: string): GitProbeResult {
  const result = spawnSync("git", ["-C", paths.root, "rev-parse", flag], { encoding: "utf8", timeout: 10_000 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", failedToStart: result.error !== undefined };
}

/**
 * Refuses when the state root is inside a git work tree OR its .git directory
 * (either can be bind-mounted by a session, possibly for another agent), and
 * fail-closed when git cannot establish that the root is outside both.
 */
export function assertStateRootOutsideGitTree(
  paths: AosPaths,
  probe: (flag: string) => GitProbeResult = (flag) => defaultGitProbe(paths, flag),
): void {
  for (const flag of ["--is-inside-work-tree", "--is-inside-git-dir"]) {
    const result = probe(flag);
    if (result.failedToStart) {
      throw new AosError(
        `aos could not tell whether AOS_ROOT (${paths.root}) is inside a git project folder or its .git directory because git could not be run. ` +
          `Install or fix git, or point AOS_ROOT outside any project folder, then run again.`,
      );
    }
    if (result.status === 0) {
      if (result.stdout.trim() === "true") {
        throw new AosError(
          `AOS_ROOT (${paths.root}) is inside a git project folder or its .git directory, so an agent session using that project could read imported logins from it. ` +
            `Keep the aos state root (default ~/AgenticOS) outside project folders, then run again.`,
        );
      }
      continue;
    }
    if (/not a git repository/.test(result.stderr)) continue;
    const detail = result.stderr.trim().split("\n")[0] ?? "";
    throw new AosError(
      `aos could not tell whether AOS_ROOT (${paths.root}) is inside a git project folder or its .git directory${detail !== "" ? ` (${detail})` : ""}. ` +
        `Fix the git directory there, or point AOS_ROOT outside any project folder, then run again.`,
    );
  }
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

export async function runHostImport(options: HostImportOptions): Promise<number> {
  const { paths, host, specs, ask, log } = options;
  options.sweepLeftoverWriters();
  assertStateOutsideDockerContext(paths);
  assertInitialised(paths);
  assertStateRootOutsideGitTree(paths);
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
    const apply = async (items: readonly PlannedItem[]) => {
      // The host only creates the mount root; every file write happens in the
      // throwaway writer container (see writeFiles), never on host paths here.
      options.assertNoRunningSession(agentDir);
      ensureDirInside(paths.secrets, agentDir);
      const files = items.flatMap((item) => item.files);
      const result = await options.writeFiles(files, agentDir, `.aos-backup/${stamp}`);
      if (result.written > 0) log(`aos: copied ${result.written} files into ${displayPath(agentDir)}.`);
      else log(`aos: the ${spec.name} files in ${displayPath(agentDir)} are already up to date.`);
      if (result.backedUp > 0) log(`aos: saved ${result.backedUp} previous files in ${displayPath(backupDir)}.`);
      if (result.written > 0) importedAny = true;
      if (items.some((item) => item.changes.some((c) => c.includes(CONTAINER_HOST)))) loopbackRewritten = true;
    };

    const canCopy = options.imageBuilt();
    if (!canCopy && (hasGroup(plan.config) || hasGroup(plan.credentials))) {
      log(
        `${spec.name}: the aos-dev image is not built yet, so aos cannot copy its files. Run "aos image build", then run "aos host import ${spec.name}" again.`,
      );
    }
    if (canCopy && hasGroup(plan.config)) {
      const question = `Copy the ${spec.name} config listed above? Changed files are first copied to ${displayPath(backupDir)}/, then replaced in place.`;
      if (await ask(question)) await apply(plan.config);
    }
    if (canCopy && hasGroup(plan.credentials)) {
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
    log(`aos: rebuilding aos-dev:local with the versions from this Mac: ${entries.join(", ")}.`);
    return options.pinAndRebuild(updates);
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
    sweepLeftoverWriters: () => sweepLeftoverHostImportWriters(),
    assertNoRunningSession: (agentDir) => assertNoRunningSessionFor(agentDir),
    writeFiles: async (files, agentDir, backupDirRel) => runWriterInDocker(files, agentDir, backupDirRel),
    pinAndRebuild: (updates) => buildAgentImage(hostIds(), undefined, [], { pinUpdates: updates }),
    currentPins: () => readAgentPins(),
    now: () => new Date(),
    // The plan and the questions go to stderr together: confirmPrompt asks there,
    // and the CLI requires stderr to be a terminal before this flow starts.
    log: (line) => console.error(line),
  };
}
