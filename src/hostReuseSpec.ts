import { isAbsolute, join } from "node:path";

/** The Mac side of an import: the user's home and the user's original shell environment. */
export interface HostContext {
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

/** One file or directory that aos copies from the Mac into secrets/<agent>/. */
export interface HostItem {
  /** Absolute Mac path of the file or directory. */
  readonly source: (host: HostContext) => string;
  /** Lexical root the source is vetted against: no symlink is allowed at or below it. */
  readonly root?: (host: HostContext) => string;
  /** Destination relative to secrets/<agent>/, POSIX separators, no "..", no leading "/". */
  readonly target: string;
  readonly kind: "file" | "dir";
  /** Files only. "json" is needed for dropKeys and jsonKeys. Default "text". */
  readonly format?: "json" | "jsonc" | "toml" | "text";
  /** Files only. Apply the loopback URL and agent-directory path rewrites. Default false. */
  readonly rewrite?: boolean;
  /**
   * Files only. Keys removed from the copy so aos keeps its own full-autonomy value.
   * json: dotted paths ("permissions.defaultMode"). toml: top-level bare keys only.
   */
  readonly dropKeys?: readonly string[];
  /** json files only. Copy only these top-level keys and merge them into the existing target file. */
  readonly jsonKeys?: readonly string[];
  /** Shown as "(can hold API keys)" in the list of files. */
  readonly mayHoldSecrets?: boolean;
}

/** A Mac path prefix and the container path that replaces it in copied config files. */
export interface HostPathRewrite {
  readonly from: string;
  readonly to: string;
}

export interface HostReuse {
  /** argv run on the Mac to print the installed version. The first x.y.z in stdout is the version. */
  readonly versionArgs: readonly string[];
  readonly pathRewrites: (host: HostContext) => readonly HostPathRewrite[];
  readonly config: readonly HostItem[];
  /** Login files. aos asks for these in a separate question. */
  readonly credentials: readonly HostItem[];
  /** Printed when the agent is on the Mac but no credential file exists (for example a Keychain login). */
  readonly credentialHint?: string;
  /** Mac files aos never imports; when one exists it is listed under "Not copied" with the reason. */
  readonly notImported?: readonly { readonly source: (host: HostContext) => string; readonly reason: string }[];
}

/** `env[name]` when it is set to an absolute path, else `home/homeRelative`. */
export function envOrHome(host: HostContext, name: string, homeRelative: string): string {
  const value = host.env[name]?.trim();
  return value && isAbsolute(value) ? value : join(host.home, homeRelative);
}

type DirFn = (host: HostContext) => string;
type ItemOpts = Omit<HostItem, "source" | "target" | "kind">;

export function hostFile(dirFn: DirFn, rel: string, target?: string, opts: ItemOpts = {}): HostItem {
  return { kind: "file", source: (h) => join(dirFn(h), rel), root: dirFn, target: target ?? rel, ...opts };
}

export function hostDir(dirFn: DirFn, rel: string, target?: string, opts: ItemOpts = {}): HostItem {
  return { kind: "dir", source: (h) => join(dirFn(h), rel), root: dirFn, target: target ?? rel, ...opts };
}
